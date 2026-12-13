/**
 * ship-budget-cli — the commands of bin/gstack-ship-budget (docs/ship-budget.md):
 * start, check, settle, release, close and resume here; handoff, verify-handoff,
 * return and reconcile in lib/ship-handoff.ts. Every command returns its lines
 * and exit code: 0 continue or delegate, 3 stop (the next step does not start),
 * 2 usage or validation (stderr, with the code, the value and the repair).
 * GSTACK_RESULT is printed only on a stop, an incomplete close and a child's
 * return; the run's real terminal line stays /ship Step 22's.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resultLine } from './result-codes';
import { readRunRecord, thisRunOwner } from './ship-run-record';
import { endClosedRun } from './ship-run-live';
import { resolveStateRoot } from './state-root';
import { withFileLock } from './spend-ledger';
import {
  BudgetError, DEFAULT_TAIL, SUBAGENT_DEFAULT_CAP, DELEGATE_SEGMENT_CALL, DELEGATE_START_CALL, MAX_CHAIN_DEPTH, METER_CONTRACTS, SEGMENTS, SHIP_STEPS,
  aboveFloor, admits, applyCredits, applyReading, budgetError, canonicalStep, creditsUsed, nextShipStep, parseCredits, budgetLine, keepsSmallRun, labelScope, ledgerFileFor, loadCalibration, measureSettled, mintRunId, mutateLedger, newEpoch,
  parseNext, parseRecordBlock, parseStep, parseTokens, pointMarker, projector, readLedger, reserveIn, restoreRun, reviewPaths,
  runDirFor, settleIn, stepProjection, tally, unitConstants, unreservedDispatches, usageError, writeLedger, writeRecordBlock,
  type CostSnapshot, type Ledger, type MeterKind, type Next, type Note, type StopBoundary,
} from './ship-budget';
import { callLogFile, countLoggedCalls, loggedCallsLine, readCallLog } from './ship-call-log';
import { callsLine, countCalls } from './ship-calls';
import { callsSince, gitToplevel, runClock, STOP_FILE, TIME_LIMIT_MIN, timeStop } from './ship-clock';
import { claudeConfigDir, claudeCostSnapshot, loadMeterState, newMeterState, nonceSessions, readClaudeUsage, saveMeterState, sessionJournals } from './claude-usage';
import { attachBudgetDiag, buildCloseSummary, captureGitStart, closeCostEpoch, computeRunCost, evaluateCapCandidate, initCostBaseline, parseCostSnapshot, recordBudgetStop, updateCostLast, type PendingDiag } from './ship-budget-diag';

export type Opts = Record<string, string | true>;
export interface Outcome { stdout: string[]; exit: number }
export interface Ctx { env: NodeJS.ProcessEnv; cwd: string }

export function parseArgs(argv: string[], values: string[], flags: string[] = []): Opts {
  const out: Opts = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i]!.replace(/^--/, '');
    if (!argv[i]!.startsWith('--')) throw usageError(`unexpected argument '${argv[i]}'`);
    if (flags.includes(name)) { out[name] = true; continue; }
    if (!values.includes(name)) throw usageError(`unknown flag --${name}; valid: ${[...values, ...flags].map(v => '--' + v).join(' ')}`);
    const value = argv[++i];
    if (value === undefined) throw usageError(`--${name} needs a value`);
    out[name] = value;
  }
  return out;
}

export const str = (o: Opts, k: string) => (typeof o[k] === 'string' ? (o[k] as string) : undefined);
export const tokensOpt = (o: Opts, k: string) => (str(o, k) === undefined ? undefined : parseTokens(str(o, k), `--${k}`));
const creditsOpt = (o: Opts, k = 'credits') => { const v = str(o, k); return v === undefined || v === '' ? undefined : parseCredits(v, `--${k}`); };
const meterFile = (l: Ledger) => path.join(l.dir, 'claude-meter.json');
/** Whether this command took a fresh reading (Claude Code reads its journals on every command). */
const freshReading = (l: Ledger, o: Opts) => l.meter.contract.meter === 'claude' || str(o, 'reading') !== undefined;

/**
 * Take this command's reading under the run's meter contract; returns the
 * per-call charge when known. On Capy that charge is --reading minus a
 * --prior-reading taken in the previous call; a prior older than the run's last
 * reading spans several calls, so it is ignored (call unknown) with a note.
 */
export function readMeter(l: Ledger, o: Opts, requireReading: boolean, notes: string[] = [], snapOut?: { value: CostSnapshot | null; env?: NodeJS.ProcessEnv }): number | null {
  const credits = creditsOpt(o, 'credits');
  if (credits !== undefined) applyCredits(l, credits);
  const reading = tokensOpt(o, 'reading');
  const prior = tokensOpt(o, 'prior-reading');
  const meter = l.meter.contract.meter;
  if (meter !== 'capy') {
    if (reading !== undefined) applyReading(l, reading, 'flag');
    if (meter === 'estimate') return null;
    const state = loadMeterState(meterFile(l)) ?? newMeterState(l.meter.config_dir ?? claudeConfigDir(snapOut?.env), l.meter.sessions ?? []);
    const usage = readClaudeUsage(state);
    saveMeterState(meterFile(l), state);
    applyReading(l, usage.total, 'host');
    if (snapOut) snapOut.value = claudeCostSnapshot(state);
    return usage.lastCall;
  }
  if (reading === undefined) {
    if (requireReading && l.cap !== null && !l.parent_metered) throw budgetError('BUDGET_READING_MISSING', `run ${l.run} meter=capy unit=capy-tokens epoch=${l.meter.epoch}`);
    return null;
  }
  if (prior !== undefined && prior > reading) throw budgetError('BUDGET_READING_REJECTED', `--prior-reading ${prior} is above --reading ${reading}`);
  const last = l.meter.last;
  applyReading(l, reading, 'flag');
  if (snapOut) snapOut.value = parseCostSnapshot(snapOut.env?.GSTACK_SHIP_COST_JSON, reading);
  if (prior === undefined) return null;
  if (last !== null && prior < last) {
    notes.push(`CALL_UNKNOWN: --prior-reading ${prior} is older than the run's last reading ${last}; it spans several calls, so the per-call charge is unknown (pass the reading your previous call returned)`);
    return null;
  }
  (l.calls ??= []).push({ epoch: l.meter.epoch, value: reading - prior });
  return reading - prior;
}

/**
 * The dispatch program's reading from right before its readers started
 * (--dispatched-at, with --readers), paired with this command's --reading taken
 * after every reader settled. It is late when another command read the meter
 * after it: the interval then spans a later program, so it measures nothing.
 */
function dispatchedOpt(o: Opts, lastBefore: number | null): { at: number; readers?: number; late: boolean } | undefined {
  const at = tokensOpt(o, 'dispatched-at');
  const raw = str(o, 'readers');
  const readers = raw === undefined ? undefined : Number(raw);
  if (readers !== undefined && !(Number.isInteger(readers) && readers > 0)) throw usageError(`--readers '${raw}' is not a positive integer`);
  if (at === undefined) {
    if (readers !== undefined) throw usageError('--readers needs --dispatched-at <the reading taken right before the readers started>');
    return undefined;
  }
  const reading = tokensOpt(o, 'reading');
  if (reading === undefined) throw usageError('--dispatched-at needs --reading <the reading taken after every reader settled, in the same program>');
  if (at > reading) throw budgetError('BUDGET_READING_REJECTED', `--dispatched-at ${at} is above --reading ${reading}`);
  return { at, ...(readers !== undefined ? { readers } : {}), late: lastBefore !== null && lastBefore > at };
}

/** The stop block: STOP, the resumable RECOVER line and GSTACK_RESULT incomplete; a child also writes its return. */
export function stopLines(l: Ledger, f: { call: number | null; next: string; step: string; projected: number; reason: 'budget_exhausted' | 'context_threshold'; threshold?: number; completed?: boolean; observed?: boolean }): string[] {
  l.stopped = { at: new Date().toISOString(), reason: f.reason, step: f.step, next: f.next };
  const t = tally(l);
  const p = projector(l);
  const lines = [budgetLine(l, { ...f, verdict: 'stop' })];
  if (f.reason === 'budget_exhausted') {
    const step = canonicalStep(f.step);
    if (!step) throw usageError(`step '${f.step}' is not a ship step id; valid: ${SHIP_STEPS.join(', ')}`);
    const from = f.completed
      ? nextShipStep(step)
      : f.next === '-' ? null
      : (SHIP_STEPS as readonly string[]).includes(f.next) ? f.next
      : step;
    const remaining = from ? p.segment(from, '22') : 0;
    const afterStep = f.next.startsWith('dispatch:') ? nextShipStep(step) : null;
    const needed = f.next.startsWith('dispatch:')
      ? f.projected + (afterStep ? p.segment(afterStep, '22') : 0)
      : f.projected;
    const detail = l.mode === 'observe' || f.observed === true
      ? `observed used ${t.used} + unknown ${t.unknown} exceeded cap ${l.cap} ${f.completed ? `after Step ${step}` : f.next.startsWith('dispatch:') ? `before ${f.next}` : `before Step ${f.next}`}`
      : `next ${f.next} needs ${f.projected} + reserve ${p.reserve}`;
    lines.push(`STOP: reason=budget_exhausted spent=${t.used} reserved=${t.reserved} unknown=${t.unknown} admission_cap=${l.cap} next=${f.next} projected=${f.projected}`,
      resultLine('gstack-ship-budget', 'BUDGET_CAP_REACHED', detail));
    if (l.mode === 'observe') {
      lines.push(
        'ESTIMATE_REMAINING: unknown (observe mode has no per-step calibration; not projecting a token cap)',
        `RECOVER: inspect BUDGET_DIAG and ${path.join(l.dir, STOP_FILE)} first; fix any cause shown before retrying; if the owner authorizes raising the cap: /gstack-ship --resume ${l.record ?? '<record>'} --token-cap <owner-cap> (resume needs --approved-by <who> --words <owner's words>)`,
      );
    } else {
      const tailCost = from ? Math.max(remaining, needed) + p.reserve : 0;
      lines.push(`RECOVER: /gstack-ship --resume ${l.record ?? '<record>'} --token-cap ${t.used + t.reserved + t.unknown + tailCost}`);
    }
  } else {
    lines.push(`STOP: reason=context_threshold call=${f.call ?? 'unknown'} call_floor=${p.floor} above_floor=${aboveFloor(f.call, p.floor) ?? 'unknown'} threshold=${f.threshold ?? DELEGATE_SEGMENT_CALL} next=${f.next} (--delegate never)`,
      `RECOVER: /gstack-ship --resume ${l.record ?? '<record>'} in a fresh session`);
  }
  lines.push(`GSTACK_RESULT: skill=ship status=incomplete run=${l.dir}`);
  if (l.role === 'child' && l.parent) writeReturnFile(l.parent.return_file, [`RETURN: handoff=${l.parent.handoff_sha} status=incomplete steps=${l.parent.from}-${l.parent.to} next=${f.next}`, ...lines]);
  return lines;
}

export function writeReturnFile(file: string, lines: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
}

/**
 * Admission and the delegate rule for one boundary; reserves the admitted work
 * under a cap (a dispatch batch goes to admitBatch). The rule compares the call's context above the host floor (an
 * unknown charge delegates at a segment boundary, never at start). A light diff
 * whose segment costs less than a child keeps it (keepsSmallRun). A child
 * never stops on it: after a completed step it hands its remaining steps to a
 * grandchild, and before one, at the maximum depth or past its segment it
 * continues with a CONTEXT_HIGH note. Admission still stops anyone.
 */
export function decide(l: Ledger, step: string, next: Next, call: number | null, startThreshold = false, runtimeLines?: number): Outcome {
  if (l.mode === 'observe') return observed(l, step, next.kind === 'dispatch' ? `dispatch:${next.roles.join(',')}` : next.step, call);
  if (next.kind === 'dispatch') return admitBatch(l, step, next.roles, call, next.entries);
  const p = projector(l);
  const nextId = next.step;
  const { prior, tokens: projected } = p.project(next);
  if (!admits(tally(l), projected, p.reserve, l.cap)) {
    return { stdout: stopLines(l, { call, next: nextId, step, projected, reason: 'budget_exhausted' }), exit: 3 };
  }
  const threshold = startThreshold ? DELEGATE_START_CALL : DELEGATE_SEGMENT_CALL;
  const above = aboveFloor(call, p.floor);
  const boundary = (startThreshold ? next.step === '1' : next.step in SEGMENTS && next.step !== '1');
  const to = l.parent ? l.parent.to : SEGMENTS[next.step]!;
  const small = boundary && !startThreshold ? keepsSmallRun(loadCalibration(l.calibration), { runtimeLines, from: next.step, to, call }) : null;
  const wants = boundary && !small && (above === null ? !startThreshold && !l.parent_metered : above >= threshold);
  const depth = l.depth ?? (l.parent ? 1 : 0);
  const hold = !wants || !l.parent ? undefined
    : !l.steps_done?.length ? 'no step completed since verify-handoff'
    : depth >= MAX_CHAIN_DEPTH ? `chain depth ${depth} is the maximum`
    : l.delegate === 'never' ? '--delegate never'
    : SHIP_STEPS.indexOf(nextId as any) > SHIP_STEPS.indexOf(l.parent.to as any) ? `Step ${nextId} is past this child's Steps ${l.parent.from}-${l.parent.to}` : undefined;
  if (wants && !l.parent && l.delegate === 'never') {
    return { stdout: stopLines(l, { call, next: nextId, step, projected, reason: 'context_threshold', threshold }), exit: 3 };
  }
  if (wants && !hold) {
    return { stdout: [budgetLine(l, { call, next: nextId, projected, verdict: 'delegate' }),
      `DELEGATE: Steps ${next.step}-${to} go to a fresh ${l.parent ? `grandchild (chain depth ${depth + 1})` : 'child'}: gstack-ship-budget handoff --run ${l.run} --from ${next.step} --to ${to} --base origin/<base> (ship/sections/budget-handoff.md)`], exit: 0 };
  }
  const lines = [budgetLine(l, { call, next: nextId, projected, verdict: 'continue' }), ...(small ? [small] : [])];
  if (hold) lines.push(`CONTEXT_HIGH: call=${call ?? 'unknown'} call_floor=${p.floor} above_floor=${above ?? 'unknown'} threshold=${threshold} next=${nextId} depth=${depth}; continuing: ${hold}`);
  if (l.cap !== null) {
    const r = reserveIn(l, { kind: 'step', step, next: nextId, tokens: projected, prior });
    lines.push(`RESERVATION: id=${r.id} next=${nextId} tokens=${projected}`, `RESERVATION_ID: ${r.id}`);
  }
  return { stdout: lines, exit: 0 };
}

/** An observe run's verdict: continue, or the hard stop once used + unknown pass the cap. Nothing is reserved. */
function observed(l: Ledger, step: string, next: string, call: number | null, line?: string, completed = false): Outcome {
  const t = tally(l);
  const head = line ? [line] : [];
  if (l.cap !== null && t.used + t.unknown > l.cap) return { stdout: [...head, ...stopLines(l, { call, next, step, projected: 0, reason: 'budget_exhausted', completed, observed: true })], exit: 3 };
  return { stdout: [...head, budgetLine(l, { call, next, projected: 0, verdict: 'continue' })], exit: 0 };
}

/**
 * A dispatch batch: each reader is priced by projector().reader and the batch is
 * reserved as one sum. When it
 * does not fit, the largest prefix that does is admitted and ADMIT names the
 * rest; the reservation keeps them as `remaining` until a later check of the
 * same step requests them, and close flags any still left. Only a batch whose
 * first reader does not fit stops.
 */
function admitBatch(l: Ledger, step: string, roles: string[], call: number | null, entries?: string[]): Outcome {
  const p = projector(l);
  const prices = roles.map(p.reader);
  const cost = (k: number) => prices.slice(0, k).reduce((a, b) => a + b, 0);
  const sizes = (entries ?? roles).map(e => Number(/\*([1-8])$/.exec(e)?.[1] ?? 1));
  const cuts = new Set(sizes.map((_, i) => sizes.slice(0, i + 1).reduce((a, b) => a + b, 0)));
  const t = tally(l);
  let k = roles.length;
  while (k > 0 && (!cuts.has(k) || !admits(t, cost(k), p.reserve, l.cap))) k--;
  if (k === 0) return { stdout: stopLines(l, { call, next: `dispatch:${roles.join(',')}`, step, projected: cost(roles.length), reason: 'budget_exhausted' }), exit: 3 };
  const admitted = roles.slice(0, k), remaining = roles.slice(k), nextId = `dispatch:${admitted.join(',')}`;
  const lines = [budgetLine(l, { call, next: nextId, projected: cost(k), verdict: 'continue' })];
  const rest = entries ? entries.slice([...cuts].indexOf(k) + 1) : remaining;
  if (remaining.length) lines.push(`ADMIT: ${k} of ${roles.length} (remaining=${rest.join(',')}); dispatch these ${k} now and re-check --next dispatch:${rest.join(',')} after they settle`);
  if (l.cap === null) return { stdout: lines, exit: 0 };
  for (const role of roles) {
    const older = l.reservations.find(r => r.step === step && r.remaining?.includes(role));
    older?.remaining!.splice(older.remaining!.indexOf(role), 1);
  }
  const r = reserveIn(l, { kind: 'dispatch', step, next: nextId, tokens: cost(k), prior: p.project({ kind: 'dispatch', roles: admitted }).prior, roles: admitted, ...(remaining.length ? { remaining } : {}) });
  lines.push(`RESERVATION: id=${r.id} next=${nextId} tokens=${cost(k)}`, `RESERVATION_ID: ${r.id}`);
  return { stdout: lines, exit: 0 };
}

/** Bind the Claude Code session: --session <id>, or a nonce echoed once; zero or several matches refuse. */
function bindClaude(o: Opts, env: NodeJS.ProcessEnv): string[] {
  const dir = claudeConfigDir(env);
  const session = str(o, 'session');
  if (session) {
    if (sessionJournals(dir, session).length !== 1) throw budgetError('BUDGET_METER_UNAVAILABLE', `--session ${session}: ${sessionJournals(dir, session).length} journals under ${dir}/projects (need exactly one)`);
    return [session];
  }
  const nonce = str(o, 'nonce');
  if (!nonce) throw budgetError('BUDGET_METER_UNAVAILABLE', `meter=claude needs --session <id>, or echo GSTACK_BUDGET_NONCE=${crypto.randomBytes(8).toString('hex')} once and rerun with --nonce <that value>`);
  const found = nonceSessions(dir, nonce);
  if (found.length !== 1) throw budgetError('BUDGET_METER_UNAVAILABLE', `--nonce ${nonce}: ${found.length} journals under ${dir}/projects contain it (need exactly one)`);
  return found;
}

function pickMeter(o: Opts): MeterKind | undefined {
  const m = str(o, 'meter');
  if (m !== undefined && !['capy', 'claude', 'estimate'].includes(m)) throw usageError(`--meter '${m}' is not capy, claude or estimate`);
  if (m) return m as MeterKind;
  if (str(o, 'reading') !== undefined) return 'capy';
  if (str(o, 'session') || str(o, 'nonce')) return 'claude';
  return undefined;
}

export function cmdStart(argv: string[], ctx: Ctx): Outcome {
  const o = parseArgs(argv, ['token-cap', 'record', 'meter', 'reading', 'credits', 'prior-reading', 'session', 'nonce', 'reserve', 'delegate', 'calibration', 'ledger', 'call-floor', 'mode', 'meter-scope', 'reading-from', 'meter-source'], ['subagent']);
  const mode = str(o, 'mode') ?? 'admit';
  if (mode !== 'admit' && mode !== 'observe') throw usageError(`--mode '${mode}' is not admit or observe`);
  const scope = str(o, 'meter-scope');
  if (scope !== undefined && scope !== 'self' && scope !== 'tree') throw usageError(`--meter-scope '${scope}' is not self or tree`);
  const from = str(o, 'reading-from') ?? (ctx.env.GSTACK_SHIP_TASK_TITLE ? 'task' : undefined);
  if (from !== undefined && from !== 'this' && from !== 'own' && from !== 'task') throw usageError(`--reading-from '${from}' is not this, own or task`);
  const parentCounter = (o.subagent === true || ctx.env.GSTACK_SHIP_SUBAGENT === '1') && from === 'this';
  if (parentCounter && scope === 'self') throw budgetError('METER_SCOPE_PARENT', 'start --subagent --reading-from this --meter-scope self');
  const record = str(o, 'record');
  if (!record) throw usageError('start needs --record <invocation record path>');
  const rawCap = str(o, 'token-cap') ?? ctx.env.GSTACK_SHIP_TOKEN_CAP;
  const defaultCap = rawCap === undefined && mode === 'observe' && (from === 'task' || from === 'own' || (from === undefined && scope !== 'tree')) && tokensOpt(o, 'reading') !== undefined;
  const cap = defaultCap ? SUBAGENT_DEFAULT_CAP : rawCap === undefined || rawCap === 'none' ? null : parseTokens(rawCap, '--token-cap');
  const callFloor = tokensOpt(o, 'call-floor');
  const delegate = str(o, 'delegate') ?? 'auto';
  if (delegate !== 'auto' && delegate !== 'never') throw usageError(`--delegate '${delegate}' is not auto or never`);
  const recordLedger = () => {
    const block = parseRecordBlock(record);
    let file = block?.ledger && fs.existsSync(block.ledger) ? block.ledger : undefined;
    const named = file;
    for (const seen = new Set<string>(); file && !seen.has(file);) {
      seen.add(file);
      const up = readLedger(file);
      if (up.role !== 'child' || !up.parent || !fs.existsSync(up.parent.ledger)) break;
      file = up.parent.ledger;
    }
    return { file, child: file !== named ? named : undefined };
  };
  let child: string | undefined;
  let pendingDiag: PendingDiag | undefined;
  const begin = (prior: Ledger | undefined): Outcome => {
    const open = prior && !prior.closed_at ? prior : undefined;
    const newer = open && !open.stopped && !liveRecord(open, ctx.cwd) ? newerRun(open, ctx.cwd) : undefined;
    if (open && !newer) {
      const out = reattach(open, o, ctx, rawCap === undefined ? undefined : cap, scope === 'tree' || parentCounter, d => { pendingDiag = d; });
      if (child && open.record) writeRecordBlock(open.record, readLedger(child));
      return out;
    }
    const ledgerOpt = str(o, 'ledger');
    if (prior && ledgerOpt !== undefined && sameFile(ledgerOpt, prior.file)) throw usageError(`--ledger ${ledgerOpt} is the earlier run ${prior.run}'s ledger (${prior.file}); a new run never writes over it: pass a new path, or omit --ledger`);
    const meter = pickMeter(o);
    if (!meter) {
      if (cap !== null) throw budgetError('BUDGET_METER_UNAVAILABLE', 'tried --reading (absent), a Claude Code session (--session/--nonce absent) and --meter estimate (not passed)');
      return { stdout: ['BUDGET: unmetered admission_cap=none (no readable meter: --reading <n> on Capy, --session <id> on Claude Code)'], exit: 0 };
    }
    const superseded = newer ? [`SUPERSEDED: run ${open!.run} on this record ${newer} and stays as it was; this /ship is a new run whose cap and clock count from its own start (to continue that run instead: gstack-ship-budget resume --run ${open!.run})`] : [];
    const run = mintRunId();
    const dir = runDirFor(ctx.env, run);
    const owner = thisRunOwner(), checkout = gitToplevel(ctx.cwd);
    const cal = loadCalibration(str(o, 'calibration'));
    const contract = METER_CONTRACTS[meter];
    const paths = reviewPaths(ctx.cwd, ctx.env);
    const sessions = meter === 'claude' ? bindClaude(o, ctx.env) : undefined;
    const l: Ledger = {
      schema_version: 1, kind: 'gstack-ship-budget', run, dir, file: ledgerOpt ?? path.join(dir, 'budget.json'), record: path.resolve(record),
      created_at: new Date().toISOString(), cap, tail: tokensOpt(o, 'reserve') ?? DEFAULT_TAIL, ...(tokensOpt(o, 'reserve') !== undefined ? { tail_explicit: true } : {}),
      stop_overhead: unitConstants(cal, contract.unit).stop_overhead,
      delegate, role: 'parent', meter: { contract, epoch: 1, baseline: 0, last: null, ...(sessions ? { sessions, config_dir: claudeConfigDir(ctx.env) } : {}), ...(str(o, 'meter-source') ? { source: str(o, 'meter-source') } : {}) },
      epochs: [], carried_used: 0, estimate_used: 0, unknown: 0, next_id: 1, reservations: [], handoffs: [], cap_raises: [],
      marker: paths.marker, review_log: paths.reviewLog, ...(str(o, 'calibration') ? { calibration: path.resolve(str(o, 'calibration')!) } : {}),
      ...(callFloor !== undefined ? { call_floor: callFloor } : {}), ...(mode === 'observe' ? { mode } : {}),
      ...(scope === 'tree' || parentCounter ? { meter_scope: 'tree' as const } : {}),
      ...(checkout ? { checkout } : {}), ...(owner ? { owner } : {}),
    };
    if (meter === 'capy' && tokensOpt(o, 'reading') === undefined) throw budgetError('BUDGET_READING_MISSING', 'start --meter capy');
    if (meter === 'capy') l.meter.baseline = tokensOpt(o, 'reading')!;
    const snap: { value: CostSnapshot | null; env: NodeJS.ProcessEnv } = { value: null, env: ctx.env };
    const call = readMeter(l, o, true, [], snap);
    if (meter === 'claude') l.meter.baseline = l.meter.last ?? 0;
    l.git_start = gitStart;
    initCostBaseline(l, snap.value);
    const out = decide(l, '0.9', { kind: 'step', step: '1' }, call, true);
    writeLedger(l, ctx.env);
    pointMarker(l.marker, l);
    if (newer) { open!.superseded_by = run; writeLedger(open!, ctx.env); }
    const note = defaultCap ? [`BUDGET_DEFAULT_CAP: ${SUBAGENT_DEFAULT_CAP / 1e6}M (a /ship run metering its own counter; --token-cap <n> or none to change it)`] : [];
    return labelScope(l, { stdout: [...superseded, `BUDGET_RUN: id=${run} ledger=${l.file}`, ...note, ...out.stdout], exit: out.exit });
  };
  const gitStart = captureGitStart(ctx.cwd);
  for (let tries = 0; ; tries++) {
    const { file: priorFile, child: running } = recordLedger();
    child = running;
    if (!priorFile) return begin(undefined);
    const out = withFileLock(priorFile, () => { const prior = readLedger(priorFile); return prior.superseded_by && tries < 5 ? null : begin(prior); });
    if (out) {
      if (pendingDiag) return { ...out, stdout: attachBudgetDiag(pendingDiag.file, pendingDiag.snapshot, pendingDiag.stopId, pendingDiag.boundary, pendingDiag.step, pendingDiag.next, out.stdout, ctx) };
      return out;
    }
  }
}

const sameFile = (a: string, b: string) => {
  try {
    if (fs.realpathSync(a) === fs.realpathSync(b)) return true;
    const x = fs.statSync(a), y = fs.statSync(b);
    return x.ino !== 0 && x.dev === y.dev && x.ino === y.ino;
  } catch { return false; }
};

/**
 * Re-attach the record's open run instead of opening a new one (GST-4132): a stopped run exits 3 until resume lifts its stop, and any other
 * run is first checked against its limits at this start's reading (lapsed), so one already past its cap or 100 active minutes records that
 * stop and exits 3. A re-attached run keeps its own cap unless this start asks for a stricter one (asked: the cap it asked for), which
 * applies before that check; raising or removing a cap is resume's, with the owner's words.
 */
function reattach(l: Ledger, o: Opts, ctx: Ctx, asked: number | null | undefined, tree: boolean, onDiag?: (d: PendingDiag) => void): Outcome {
  if (tree) l.meter_scope = 'tree';
  const head = [`BUDGET_RUN: id=${l.run} ledger=${l.file}`];
  const stricter = asked !== undefined && asked !== null && (l.cap === null || asked < l.cap);
  const kept = stricter ? [`CAP: lowered admission_cap=${asked} (from ${l.cap ?? 'none'}: this start re-attached run ${l.run}, and a lower cap needs no owner's words)`]
    : asked !== undefined && asked !== l.cap ? [`CAP: kept admission_cap=${l.cap ?? 'none'} (this start re-attached run ${l.run}, so --token-cap ${asked ?? 'none'} does not apply; raising or removing a cap is gstack-ship-budget resume --record ${l.record} --token-cap <n> --approved-by <who> --words <their words>)`] : [];
  if (stricter) l.cap = asked;
  let out: Outcome;
  const noteDone = canonicalStep(l.notes?.at(-1)?.step);
  const stepDone = canonicalStep(l.steps_done?.at(-1));
  const doneStep = noteDone && stepDone
    ? ((SHIP_STEPS as readonly string[]).indexOf(stepDone) > (SHIP_STEPS as readonly string[]).indexOf(noteDone) ? stepDone : noteDone)
    : (noteDone ?? stepDone);
  const step = doneStep ?? '1';
  const next = doneStep ? (nextShipStep(doneStep) ?? '-') : '1';
  if (!l.stopped && lapsed(l, o, ctx.env)) {
    const snap: { value: CostSnapshot | null; env: NodeJS.ProcessEnv } = { value: null, env: ctx.env };
    try { readMeter(l, o, false, [], snap); } catch { /* as in lapsed */ }
    updateCostLast(l, snap.value);
    const t = tally(l);
    const overCap = l.cap !== null && t.used + t.unknown > l.cap;
    const stop = overCap
      ? stopLines(l, { call: null, next, step, projected: 0, reason: 'budget_exhausted', completed: doneStep !== null, observed: true })
      : timeStop(l, ctx.cwd, step, ctx.env) ?? [];
    if (overCap && l.mode === 'observe' && onDiag) {
      const stopId = recordBudgetStop(l, 'reattach', step, next);
      onDiag({ file: l.file, snapshot: structuredClone(l), stopId, boundary: 'reattach', step, next });
    }
    out = { stdout: [...head, ...stop, `RESUME: run ${l.run} on this record was past its limit, so this start recorded its stop instead of opening a new run; a new start never lifts a stop: gstack-ship-budget resume --record ${l.record} (a cap raise needs --token-cap <n> --approved-by <who> --words <their words>)`, ...kept], exit: 3 };
  } else {
    out = { stdout: [...head, budgetLine(l, { call: null, next: l.stopped?.next ?? next, projected: 0, verdict: l.stopped ? 'stop' : 'continue' }),
      ...(l.stopped ? [`STOP: reason=${l.stopped.reason} at Step ${l.stopped.step}; this record's run stopped, and a new start never lifts a stop: resume first (gstack-ship-budget resume --record ${l.record}; a cap raise needs --token-cap <n> --approved-by <who> --words <their words>)`] : []), ...kept], exit: l.stopped ? 3 : 0 };
  }
  writeLedger(l, ctx.env);
  if (stricter) pointMarker(l.marker, l);
  return labelScope(l, out);
}

/**
 * Why an open, unstopped ledger on the record belongs to an earlier /ship (GST-4109), or undefined for a rerun of the same start: it
 * went past its start (a note, a completed or settled step, a check's second reservation or a handoff), the checkout's /ship run
 * record opened after it started and has ended (its /ship passed preflight and finished, stopped or was abandoned; an open record is
 * this same /ship, whose rerun of start re-attaches), or it started over RESTART_MS ago. A new start never joins an earlier /ship: it mints its
 * own run and marks that ledger superseded_by it (so it stops holding gstack upgrades and writing the record), so the earlier run's
 * tokens and minutes never count against this run's cap and clock. A stopped ledger is never superseded: start re-attaches it and
 * exits 3, so only resume (with the owner's words for a cap raise) lifts a stop. Start decides and writes holding the earlier ledger's
 * lock (GST-4132), so a note on that run lands before the supersede (which then points the record at the new run) or after it (when the
 * superseded run writes no record); the state table is in docs/ship-budget.md. A record block that names a handoff child's ledger (the child
 * writes it while it runs) is followed to its root parent's ledger, the run start re-attaches or supersedes; a re-attach then points the
 * record back at that child, whose --record commands keep metering it until it returns.
 */
const RESTART_MS = 5 * 60_000;
/**
 * Whether the checkout's /ship run record is this ledger's and still open (that /ship is in progress, as after a compaction): the record
 * whose preflight bound this ledger (ship_run, lib/ship-run-live.ts bindPreflightLedger), or for an unbound ledger one that opened at or
 * after its start. While it is, start always re-attaches the run (GST-4132, reattach), whatever this start's --token-cap says. A /ship
 * that ended (its record finished, stopped, abandoned or removed) is superseded untouched: the thread's later counter is never charged to it.
 */
const liveRecord = (l: Ledger, cwd: string) => {
  const read = readRunRecord(gitToplevel(cwd) || cwd);
  return read.kind === 'record' && read.record.state === 'open' && (l.ship_run ? l.ship_run === read.record.run : Date.parse(read.record.started_at) >= Date.parse(l.created_at));
};
/** Whether an open, unstopped ledger is already past its cap at this start's reading, or past 100 active minutes: a stop its next note would record, since an observe run stops lazily. */
function lapsed(prior: Ledger, o: Opts, env: NodeJS.ProcessEnv): boolean {
  const trial = structuredClone(prior);
  try { readMeter(trial, o, false); } catch { /* a reading this ledger rejects leaves its cap at its last reading */ }
  const t = tally(trial);
  return (trial.cap !== null && t.used + t.unknown > trial.cap) || (trial.mode === 'observe' && runClock(trial, env).active > TIME_LIMIT_MIN);
}
function newerRun(l: Ledger, cwd: string): string | undefined {
  if (l.notes?.length || l.steps_done?.length || l.handoffs.length || l.reservations.length > 1 || l.reservations.some(r => r.state !== 'open')) return 'already ran past its start';
  const read = readRunRecord(gitToplevel(cwd) || cwd);
  if (read.kind === 'record' && read.record.state !== 'open' && Date.parse(read.record.started_at) >= Date.parse(l.created_at)) return `belongs to /ship run ${read.record.run}, which passed preflight and is ${read.record.state}`;
  if (Date.now() - Date.parse(l.created_at) > RESTART_MS) return `started over ${RESTART_MS / 60_000} minutes ago`;
  return undefined;
}

/**
 * check: read the meter, settle what is done (open step reservations, the
 * dispatches named by --returned, and on a step change every dispatch a
 * reviewer consumed), measure them, then admit the next step or dispatch.
 */
export function cmdCheck(argv: string[], ctx: Ctx): Outcome {
  const o = parseArgs(argv, ['run', 'record', 'step', 'next', 'reading', 'credits', 'prior-reading', 'returned', 'dispatched-at', 'readers', 'runtime-lines']);
  const runtimeRaw = str(o, 'runtime-lines');
  if (runtimeRaw !== undefined && !/^\d+$/.test(runtimeRaw)) throw usageError(`--runtime-lines '${runtimeRaw}' is not a line count; pass runtime_lines from gstack-review-plan --json`);
  const step = parseStep(str(o, 'step'));
  const next = parseNext(str(o, 'next'));
  const returned = (str(o, 'returned') ?? '').split(',').filter(Boolean);
  let pendingDiag: PendingDiag | undefined;
  const res = mutateLedger(ledgerFileFor({ run: str(o, 'run'), record: str(o, 'record') }, ctx.env), ctx.env, l => {
    if (l.closed_at) throw usageError(`run ${l.run} is closed`);
    if (l.stopped) return { stdout: [budgetLine(l, { call: null, next: l.stopped.next, projected: 0, verdict: 'stop' }), `STOP: reason=${l.stopped.reason} at Step ${l.stopped.step}; resume first: gstack-ship-budget resume --record ${l.record}`, `GSTACK_RESULT: skill=ship status=incomplete run=${l.dir}`], exit: 3 };
    const back = returned.map(id => l.reservations.find(r => r.id === id && r.kind === 'dispatch'));
    const bad = returned.filter((_, i) => !back[i]);
    if (bad.length) throw usageError(`--returned ${bad.join(',')} is not a dispatch reservation of run ${l.run}; fix: pass the RESERVATION ids check printed for the reviewers that came back`);
    if (str(o, 'dispatched-at') !== undefined && !back.length) throw usageError('--dispatched-at measures the reservations named by --returned; pass them, or use settle');
    const notes: string[] = [];
    const lastBefore = l.meter.last;
    const dispatched = dispatchedOpt(o, lastBefore);
    const snap: { value: CostSnapshot | null; env: NodeJS.ProcessEnv } = { value: null, env: ctx.env };
    const call = readMeter(l, o, true, notes, snap);
    updateCostLast(l, snap.value);
    const fresh = freshReading(l, o);
    for (const r of l.reservations) {
      const done = r.kind === 'step' ? r.state === 'open' : r.kind === 'dispatch' && (back.includes(r) || (next.kind === 'step' && r.state === 'consumed'));
      if (done) settleIn(l, r, back.includes(r) && fresh ? { reading: l.meter.last ?? undefined, dispatched } : {});
    }
    const drift = fresh ? measureSettled(l, next.kind === 'step') : [];
    if (l.parent && next.kind === 'step' && SHIP_STEPS.indexOf(step as any) >= SHIP_STEPS.indexOf(l.parent.from as any)) l.steps_done = [...new Set([...(l.steps_done ?? []), step])];
    const out = decide(l, step, next, call, false, runtimeRaw === undefined ? undefined : Number(runtimeRaw));
    const st = (l as Ledger).stopped;
    if (out.exit === 3 && l.mode === 'observe' && st?.reason === 'budget_exhausted') {
      pendingDiag = { file: l.file, snapshot: structuredClone(l), stopId: recordBudgetStop(l, 'note', step, st.next), boundary: 'note', step, next: st.next };
    }
    return { stdout: [...notes, ...drift, ...out.stdout], exit: out.exit };
  });
  return pendingDiag ? { ...res, stdout: attachBudgetDiag(pendingDiag.file, pendingDiag.snapshot, pendingDiag.stopId, pendingDiag.boundary, pendingDiag.step, pendingDiag.next, res.stdout, ctx) } : res;
}

export function cmdSettle(argv: string[], ctx: Ctx, release = false): Outcome {
  const o = parseArgs(argv, ['run', 'record', 'reservation', ...(release ? [] : ['reading', 'credits', 'dispatched-at', 'readers'])], release ? [] : ['unknown']);
  const id = str(o, 'reservation');
  if (!id) throw usageError(`${release ? 'release' : 'settle'} needs --reservation <id>`);
  return mutateLedger(ledgerFileFor({ run: str(o, 'run'), record: str(o, 'record') }, ctx.env), ctx.env, l => {
    const r = l.reservations.find(x => x.id === id);
    if (!r) throw usageError(`reservation ${id} is not in run ${l.run}`);
    if (release) { if (r.state === 'open') r.state = 'released'; return { stdout: [`RELEASED: id=${id} state=${r.state}`], exit: 0 }; }
    const dispatched = dispatchedOpt(o, l.meter.last);
    readMeter(l, o, false);
    const fresh = freshReading(l, o);
    settleIn(l, r, { unknown: o.unknown === true, cal: loadCalibration(l.calibration), reading: fresh ? l.meter.last ?? undefined : undefined, dispatched });
    return { stdout: [`SETTLED: id=${id} state=${r.state}`, ...(fresh ? measureSettled(l, false) : [])], exit: 0 };
  });
}

export function cmdClose(argv: string[], ctx: Ctx): Outcome {
  const o = parseArgs(argv, ['run', 'record', 'reading', 'credits', 'approved-by', 'words']);
  let checkout: string | undefined;
  const out = mutateLedger(ledgerFileFor({ run: str(o, 'run'), record: str(o, 'record') }, ctx.env), ctx.env, l => {
    checkout = l.checkout;
    const snap: { value: CostSnapshot | null; env: NodeJS.ProcessEnv } = { value: null, env: ctx.env };
    readMeter(l, o, false, [], snap);
    updateCostLast(l, snap.value);
    for (const r of l.reservations) if (r.kind === 'step' && r.state === 'open') settleIn(l, r);
    if (freshReading(l, o)) measureSettled(l);
    const t = tally(l);
    const open = l.reservations.filter(r => r.kind === 'dispatch' && r.state === 'consumed').length;
    const credits = creditsUsed(l);
    const lines = [`BUDGET_FINAL: used=${t.used}${credits === null ? '' : ` credits=${credits}`} reserved=${t.reserved} unknown=${t.unknown} admission_cap=${l.cap ?? 'none'} unit=${l.meter.contract.unit} meter=${l.meter.contract.meter} epoch=${l.meter.epoch} open_dispatches=${open}`];
    const sum = (kind: string, k: 'projected' | 'actual') => (l.samples ?? []).filter(s => s.kind === kind).reduce((n, s) => n + s[k], 0);
    const count = (kind: string) => (l.samples ?? []).filter(s => s.kind === kind).length;
    if (l.notes?.length) lines.push(`BUDGET_TIMELINE: ${l.notes.map(noteText).join('; ')}`);
    lines.push(`BUDGET_DRIFT: steps=${count('step')} step_projected=${sum('step', 'projected')} step_actual=${sum('step', 'actual')} dispatches=${count('dispatch')} dispatch_projected=${sum('dispatch', 'projected')} dispatch_actual=${sum('dispatch', 'actual')}`);
    const accepted = new Set((l as any).accepted_skips as string[] | undefined ?? []);
    const skipped = l.cap === null || l.mode === 'observe' ? [] : unreservedDispatches(l).filter(s => !accepted.has(s.started));
    const dropped = l.reservations.filter(r => r.remaining?.length && !accepted.has(r.id));
    if ((skipped.length || dropped.length) && str(o, 'approved-by') && str(o, 'words')) {
      (l as any).accepted_skips = [...accepted, ...skipped.map(s => s.started), ...dropped.map(r => r.id)];
      lines.push(`ACCEPTED: ${skipped.length} unreserved dispatches${dropped.length ? ` and ${dropped.length} unfinished batches` : ''} by ${str(o, 'approved-by')}: "${str(o, 'words')}"`);
    } else if (skipped.length || dropped.length) {
      for (const s of skipped) lines.push(resultLine('gstack-ship-budget', 'BUDGET_CHECK_SKIPPED', `role=${s.skill} step=${s.step} started=${s.started} spend=unknown`));
      for (const r of dropped) lines.push(`DROPPED: step=${r.step} reservation=${r.id} roles=${r.remaining!.join(',')} (ADMIT named them; no later check requested them)`);
      const reason = skipped.length ? 'budget_check_skipped' : 'batch_incomplete';
      l.stopped = { at: new Date().toISOString(), reason, step: '22', next: '22' };
      lines.push(`STOP: reason=${reason} dispatches=${skipped.length}${dropped.length ? ` unfinished_batches=${dropped.length}` : ''}; owner decision: accept ${skipped.length ? 'the unreserved spend' : 'the readers that never ran'} (close --record ${l.record} --approved-by <who> --words <their words>) or rerun them under reservations`,
        `GSTACK_RESULT: skill=ship status=incomplete run=${l.dir}`);
      return { stdout: lines, exit: 3 };
    }
    l.close_summary = buildCloseSummary(l, ctx.env);
    l.closed_at = new Date().toISOString();
    if (l.marker && !l.superseded_by) { try { fs.unlinkSync(l.marker); } catch {} }
    return { stdout: lines, exit: 0 };
  });
  const ended = out.exit === 0 && checkout ? endClosedRun(checkout, resolveStateRoot(ctx.env)) : null;
  return ended ? { ...out, stdout: [...out.stdout, ended] } : out;
}

const noteText = (n: Note) => `${n.step}${n.label ? `:${n.label}` : ''} used=${n.used}${n.credits === undefined ? '' : ` credits=${n.credits}`}${n.calls === undefined ? '' : ` calls=${n.calls}`}`
  + (n.readers ? ` readers=${n.readers.n} readers_tokens=${n.readers.tokens}${n.readers.credits === undefined ? '' : ` readers_credits=${n.readers.credits}`}` : '');

/**
 * note: record one program's readings (tokens and credits) and, when --dispatched-at
 * brackets them, the readers it dispatched; stop only once used + unknown pass the cap.
 * It reserves, admits and delegates nothing: ship/DRIVER.md's observe runs end every
 * program with it instead of a check at each boundary. It records the calls since the previous
 * note (lib/ship-clock.ts), and in observe mode past 100 minutes it prints STOP: past 100 minutes.
 */
export function cmdNote(argv: string[], ctx: Ctx): Outcome {
  const o = parseArgs(argv, ['run', 'record', 'step', 'label', 'reading', 'credits', 'dispatched-at', 'dispatched-credits', 'readers']);
  const raw = str(o, 'step');
  const step = parseStep(canonicalStep(raw) ?? raw);
  const label = str(o, 'label') ?? (step !== raw ? raw : undefined);
  const file = ledgerFileFor({ run: str(o, 'run'), record: str(o, 'record') }, ctx.env);
  let pendingDiag: PendingDiag | undefined;
  const res = mutateLedger(file, ctx.env, l => {
    if (l.closed_at) throw usageError(`run ${l.run} is closed`);
    if (l.stopped) return { stdout: [budgetLine(l, { call: null, next: l.stopped.next, projected: 0, verdict: 'stop' }), `STOP: reason=${l.stopped.reason} at Step ${l.stopped.step}; resume first: gstack-ship-budget resume --record ${l.record}`, `GSTACK_RESULT: skill=ship status=incomplete run=${l.dir}`], exit: 3 };
    if (l.meter.contract.meter === 'capy' && str(o, 'reading') === undefined) throw budgetError('BUDGET_READING_MISSING', `note --step ${step}: run ${l.run} meter=capy`);
    const dispatched = dispatchedOpt(o, null);
    const before = creditsOpt(o, 'dispatched-credits');
    if (before !== undefined && !dispatched) throw usageError('--dispatched-credits needs --dispatched-at <the token reading taken with it>');
    const creditsNow = creditsOpt(o, 'credits');
    if (!l.credits && before !== undefined && creditsNow !== undefined) applyCredits(l, before);
    const snap: { value: CostSnapshot | null; env: NodeJS.ProcessEnv } = { value: null, env: ctx.env };
    readMeter(l, o, true, [], snap);
    updateCostLast(l, snap.value);
    const credits = creditsUsed(l);
    const pm = snap.value?.panel_matched;
    const readers = dispatched && l.meter.last !== null ? { n: dispatched.readers ?? 1, tokens: l.meter.last - dispatched.at,
      ...(before !== undefined && creditsNow !== undefined && l.credits ? { credits: Math.round((l.credits.last - before) * 100) / 100 } : {}),
      ...(pm ? { matched_tokens: pm.tokens, matched_n: pm.n } : {}), ...(ctx.env.GSTACK_SHIP_NOTE_KEY?.trim() ? { key: ctx.env.GSTACK_SHIP_NOTE_KEY.trim() } : {}) } : undefined;
    const at = new Date().toISOString();
    const prev = l.notes?.at(-1)?.at;
    const calls = callsSince(ctx.env, prev ?? l.created_at, at, prev === undefined);
    const rc = computeRunCost(l);
    const n: Note = { step, ...(label ? { label } : {}), at, used: tally(l).used, ...(credits === null ? {} : { credits }), ...(readers ? { readers } : {}), ...(calls === null ? {} : { calls }),
      ...(rc.list_usd !== null ? { cost: { run_list_usd: rc.list_usd, ...(rc.cost_kind ? { cost_kind: rc.cost_kind } : {}) } } : {}) };
    (l.notes ??= []).push(n);
    const next = nextShipStep(step) ?? '-';
    const out = observed(l, step, next, null, `NOTE: ${noteText(n)}`, true);
    if (out.exit === 3 && l.mode === 'observe') {
      const stopId = recordBudgetStop(l, 'note', step, next);
      pendingDiag = { file: l.file, snapshot: structuredClone(l), stopId, boundary: 'note', step, next };
      return out;
    }
    const stop = out.exit === 0 ? timeStop(l, ctx.cwd, step, ctx.env) : null;
    return stop ? { stdout: [out.stdout[0]!, ...stop], exit: 3 } : out;
  });
  return pendingDiag ? { ...res, stdout: attachBudgetDiag(pendingDiag.file, pendingDiag.snapshot, pendingDiag.stopId, pendingDiag.boundary, pendingDiag.step, pendingDiag.next, res.stdout, ctx) } : res;
}

/** calls: count parent calls from the host's transcript items (lib/ship-calls.ts), or a run's from the call log (lib/ship-call-log.ts). */
export function cmdCalls(argv: string[], ctx: Ctx): Outcome {
  const o = parseArgs(argv, ['events', 'since', 'until', 'run', 'record', 'log']);
  const raw = str(o, 'events');
  if (!raw) {
    if (!str(o, 'run') && !str(o, 'record') && !str(o, 'log')) throw usageError('calls needs --events <file of the host\'s transcript items>, or --run <id>|--record <path> to read the call log');
    const l = str(o, 'run') || str(o, 'record') ? readLedger(ledgerFileFor({ run: str(o, 'run'), record: str(o, 'record') }, ctx.env)) : undefined;
    const log = str(o, 'log') ?? callLogFile(ctx.env);
    const c = countLoggedCalls(readCallLog(log), { since: str(o, 'since') ?? l?.created_at, until: str(o, 'until') ?? l?.closed_at });
    return { stdout: [c.calls ? loggedCallsLine(c) : `CALLS: unavailable source=log reason=no rows in the run window log=${log}`], exit: 0 };
  }
  const file = raw === '~' || raw.startsWith('~/') ? path.join(ctx.env.HOME || os.homedir(), raw.slice(1)) : raw;
  let doc: unknown;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e: any) { throw usageError(`calls --events ${file}: ${e.message}`); }
  const d = doc as { items?: unknown; cursor?: unknown };
  const items = Array.isArray(doc) ? doc : Array.isArray(d.items) ? d.items : undefined;
  if (!items) throw usageError(`calls --events ${file}: expected a JSON array of transcript items or { items: [...] }`);
  const c = countCalls(items, { since: str(o, 'since'), until: str(o, 'until') });
  return { stdout: [callsLine(c, typeof d.cursor === 'string' ? d.cursor : 'none')], exit: 0 };
}

/** resume: re-attach after a stop or a machine change; rebuild or restore a lost ledger; journal a cap raise. */
export function cmdResume(argv: string[], ctx: Ctx): Outcome {
  const o = parseArgs(argv, ['record', 'run', 'reading', 'credits', 'prior-reading', 'meter', 'session', 'nonce', 'token-cap', 'approved-by', 'words', 'meter-source'], ['rebuild-from-record']);
  const source = str(o, 'meter-source');
  const cap = str(o, 'token-cap');
  if (cap !== undefined && (!str(o, 'approved-by') || !str(o, 'words'))) throw usageError('resume --token-cap needs --approved-by <who> --words <the owner\'s words>; raising the cap is the owner\'s call');
  const lines: string[] = [];
  let file: string;
  const record = str(o, 'record');
  const block = record ? parseRecordBlock(record) : undefined;
  const run = str(o, 'run') ?? block?.run;
  file = block?.ledger ?? ledgerFileFor({ run }, ctx.env);
  if (!fs.existsSync(file) && run) {
    const restored = restoreRun(run, ctx.env);
    if (restored) { file = restored.ledger; lines.push(`RESTORED: ledger=${restored.ledger} record=${restored.record ?? 'none'} from=${restored.from}`); }
  }
  if (o['rebuild-from-record'] === true) {
    try { readLedger(file); } catch { rebuildLedger(file, record, ctx, o); lines.push(`REBUILT: ledger=${file} from=${record}`); }
  }
  const out = mutateLedger(file, ctx.env, l => {
    const meter = pickMeter(o) ?? l.meter.contract.meter;
    const successor = source !== undefined && source !== l.meter.source;
    if (successor && meter === 'capy' && str(o, 'reading') === undefined) throw budgetError('BUDGET_READING_MISSING', `resume --meter-source ${source}: a successor's counter needs --reading <its cost.tokens>, the new epoch's baseline`);
    if (meter === 'capy' && meter !== l.meter.contract.meter && str(o, 'reading') === undefined) throw budgetError('BUDGET_READING_MISSING', `resume --meter capy: run ${l.run} moves from meter=${l.meter.contract.meter} to capy, and the new epoch's baseline is --reading <cost.tokens>; without it the thread's whole counter would count as this run's use`);
    const resumeCredits = creditsOpt(o, 'credits');
    if (successor && l.credits && resumeCredits === undefined) throw budgetError('BUDGET_READING_MISSING', `resume --meter-source ${source}: run ${l.run} meters credits; pass --credits <its cost.credits>, the new epoch's baseline`);
    const open = successor ? l.handoffs.filter(h => !h.reconciled_at) : [];
    if (open.length) throw budgetError('BUDGET_READING_REJECTED', `resume --meter-source ${source}: handoff ${open.map(h => `${h.sha} (steps ${h.from}-${h.to})`).join(', ')} still runs on ${l.meter.source ?? 'the previous'} counter, which the new epoch cannot see; wait for its RETURN, reconcile it with a reading of that counter (${open.map(h => `gstack-ship-budget reconcile --run ${l.run} --return ${h.return_file} --reading <its cost.tokens>`).join('; ')}), then resume. A reconcile without --return writes the child off as interrupted, and its later spend is never charged`);
    const inFlight = successor ? l.reservations.filter(r => r.kind === 'dispatch' && (r.state === 'open' || r.state === 'consumed')) : [];
    if (inFlight.length) throw budgetError('BUDGET_READING_REJECTED', `resume --meter-source ${source}: dispatch reservation ${inFlight.map(r => `${r.id} (step ${r.step}, ${r.state})`).join(', ')} still has readers on ${l.meter.source ?? 'the previous'} counter, which the new epoch cannot see; wait for them to settle, settle each with a reading of that counter (${inFlight.map(r => `gstack-ship-budget settle --run ${l.run} --reservation ${r.id} --dispatched-at <its reading when the readers started> --reading <its cost.tokens>`).join('; ')}), then resume`);
    const snap: { value: CostSnapshot | null; env: NodeJS.ProcessEnv } = { value: null, env: ctx.env };
    if (meter !== l.meter.contract.meter || successor) {
      const previous = l.meter.source ?? 'unrecorded';
      const sessions = meter === 'claude' ? bindClaude(o, ctx.env) : undefined;
      closeCostEpoch(l);
      newEpoch(l, METER_CONTRACTS[meter], meter === 'capy' ? tokensOpt(o, 'reading') ?? 0 : 0,
        successor ? { source, ...(resumeCredits === undefined ? {} : { credits: resumeCredits }) } : undefined);
      if (sessions) { l.meter.sessions = sessions; l.meter.config_dir = claudeConfigDir(ctx.env); try { fs.unlinkSync(path.join(l.dir, 'claude-meter.json')); } catch {} }
      const call = readMeter(l, { ...o, ...(meter === 'capy' ? {} : { reading: undefined as any }) }, false, [], snap);
      if (meter === 'claude') { l.meter.baseline = l.meter.last ?? 0; }
      initCostBaseline(l, snap.value);
      void call;
      lines.push(`EPOCH: ${l.meter.epoch} meter=${meter} unit=${l.meter.contract.unit} carried_used=${l.carried_used}`
        + (successor ? `${l.credits?.carried === undefined ? '' : ` carried_credits=${l.credits.carried}`} source=${source} previous_source=${previous}` : ''));
    } else {
      readMeter(l, o, false, [], snap);
      updateCostLast(l, snap.value);
    }
    if (cap !== undefined) {
      const to = cap === 'none' ? null : parseTokens(cap, '--token-cap');
      l.cap_raises.push({ from: l.cap, to, by: str(o, 'approved-by')!, words: str(o, 'words')!, at: new Date().toISOString() });
      l.cap = to;
    }
    const was = l.stopped;
    delete l.stopped;
    l.resumed_at = new Date().toISOString();
    const taken = l.superseded_by ? supersedeSuccessor(l, ctx.env) : [];
    delete l.superseded_by;
    if (was?.reason === 'past_100_minutes') l.clock_from = new Date().toISOString();
    pointMarker(l.marker, l);
    return [...taken, `BUDGET_RUN: id=${l.run} ledger=${l.file}`, `RESUMED: from=${was ? `Step ${was.step} (${was.reason})` : 'running'}`, ...(was?.reason === 'past_100_minutes' ? [`CLOCK: restarted at ${l.clock_from} (the 100-minute limit counts from here)`] : []), budgetLine(l, { call: null, next: was?.next ?? '-', projected: 0, verdict: 'continue' })];
  });
  return { stdout: [...lines, ...out], exit: 0 };
}

/**
 * resume --run of a superseded run (GST-4132): follow superseded_by to the newest run in the chain and mark it superseded by the resumed
 * run, so that open ledger stops holding gstack upgrades and writing the record; a closed newest run is left as it was (a closed run in
 * the middle of the chain is walked past). A run the record block names is found at the ledger it names (a start --ledger path). Runs while the resumed
 * run's ledger is locked, before it points the record back at itself.
 */
function supersedeSuccessor(l: Ledger, env: NodeJS.ProcessEnv): string[] {
  const seen = new Set([l.run]);
  for (let id = l.superseded_by; id && !seen.has(id);) {
    seen.add(id);
    const block = l.record ? parseRecordBlock(l.record) : undefined;
    const file = block?.run === id && block.ledger ? block.ledger : ledgerFileFor({ run: id }, env);
    if (!fs.existsSync(file)) return [];
    const next = mutateLedger(file, env, n => {
      if (n.superseded_by) return n.superseded_by;
      if (n.closed_at) return null;
      n.superseded_by = l.run;
      return '';
    });
    if (next === null) return [];
    if (next === '') return [`SUPERSEDED: run ${id} superseded run ${l.run}, and this resume of ${l.run} supersedes it in turn: it stays as it was and no longer holds gstack upgrades (to continue it instead: gstack-ship-budget resume --run ${id})`];
    id = next;
  }
  return [];
}

/** Rebuild a ledger from the record's gstack-budget block; open reservations are charged as unknown. */
function rebuildLedger(file: string, record: string | undefined, ctx: Ctx, o: Opts): void {
  const b = record ? parseRecordBlock(record) : undefined;
  if (!b?.run || !b.meter || !(b.meter in METER_CONTRACTS)) throw budgetError('BUDGET_LEDGER_INVALID', `${record ?? '--record'}: no usable gstack-budget block to rebuild from`);
  const meter = b.meter as MeterKind;
  const reading = tokensOpt(o, 'reading');
  if (meter === 'capy' && reading === undefined) throw budgetError('BUDGET_READING_MISSING', 'resume --rebuild-from-record on meter=capy');
  const credits = creditsOpt(o, 'credits');
  if (b.credits !== undefined && credits === undefined) throw budgetError('BUDGET_READING_MISSING', `resume --rebuild-from-record: run ${b.run} metered credits (credits=${b.credits}); pass --credits <cost.credits>, the new epoch's baseline`);
  const num = (k: string) => Number(b[k] ?? 0) || 0;
  const l: Ledger = {
    schema_version: 1, kind: 'gstack-ship-budget', run: b.run, dir: path.dirname(file), file, record: path.resolve(record!),
    created_at: new Date().toISOString(), cap: b.cap === 'none' ? null : num('cap'), tail: num('tail') || DEFAULT_TAIL,
    stop_overhead: unitConstants(loadCalibration(), METER_CONTRACTS[meter].unit).stop_overhead, delegate: 'auto', role: b.role === 'child' ? 'child' : 'parent',
    meter: { contract: METER_CONTRACTS[meter], epoch: num('epoch') + 1, baseline: meter === 'capy' ? reading! : 0, last: meter === 'capy' ? reading! : null, ...(str(o, 'meter-source') ? { source: str(o, 'meter-source') } : {}) },
    ...(credits === undefined ? {} : { credits: { baseline: credits, last: credits, ...(b.credits === undefined ? {} : { carried: num('credits') }) } }),
    epochs: [], carried_used: num('used'), estimate_used: 0, unknown: num('unknown') + num('reserved'), next_id: 1, reservations: [], handoffs: [], cap_raises: [],
    ...(() => { try { return { marker: reviewPaths(ctx.cwd, ctx.env).marker, review_log: reviewPaths(ctx.cwd, ctx.env).reviewLog }; } catch { return {}; } })(),
    ...(b.mode === 'observe' ? { mode: 'observe' as const } : {}), ...(b.meter_scope === 'tree' ? { meter_scope: 'tree' as const } : {}),
  };
  if (meter === 'estimate') l.estimate_used = 0;
  fs.mkdirSync(l.dir, { recursive: true, mode: 0o700 });
  writeLedger(l, ctx.env);
}

export interface CapCheckOpts { step?: string; boundary: StopBoundary; reading?: number; credits?: number; allowEnvFallback?: boolean; phaseDir?: string; returnContinueLine?: boolean; checkTime?: { phase: string; cwd: string; label?: string; fallbackNext?: string } }

/** Read-only-unless-stopping cap guard (used by check-cap and runPhase); writes only on real state transitions. */
export function checkCapGuard(file: string, opts: CapCheckOpts, ctx: Ctx): Outcome & { closed?: boolean } {
  let pendingDiag: PendingDiag | undefined;
  const res = withFileLock(file, (): Outcome & { closed?: boolean } => {
    const l = readLedger(file);
    if (l.closed_at) return { stdout: [], exit: 0, closed: true };
    if (l.stopped) {
      const lead = !opts.returnContinueLine ? `STOP: run ${l.run} stopped (${l.stopped.reason}) at Step ${l.stopped.step}; nothing ran` : `STOP: reason=${l.stopped.reason} at Step ${l.stopped.step}`;
      const pre = !opts.returnContinueLine ? [] : [budgetLine(l, { call: null, next: l.stopped.next, projected: 0, verdict: 'stop' })];
      return labelScope(l, { stdout: [...pre, `${lead}; resume first: gstack-ship-budget resume --record ${l.record}`, `GSTACK_RESULT: skill=ship status=incomplete run=${l.dir}`], exit: 3 });
    }
    const phaseChanged = !!opts.phaseDir && l.phase_dir !== opts.phaseDir;
    if (phaseChanged) l.phase_dir = opts.phaseDir;
    const ev = evaluateCapCandidate(l, opts, ctx.env);
    if (!ev.over) {
      const nowMs = Date.now();
      const ct = opts.checkTime;
      if (ct && l.mode === 'observe' && runClock(l, ctx.env, nowMs).active > TIME_LIMIT_MIN) {
        ev.apply?.(l);
        const ts = timeStop(l, ct.cwd, ct.label ?? `Phase ${ct.phase}`, ctx.env, nowMs, ct.fallbackNext ?? `resume, then rerun Phase ${ct.phase}`);
        if (ts) { writeLedger(l, ctx.env); return labelScope(l, { stdout: [...(ev.warn ? [ev.warn] : []), ...ts], exit: 3 }); }
      }
      if (phaseChanged) writeLedger(l, ctx.env, { skipRecordBlock: true });
      return labelScope(l, { stdout: opts.returnContinueLine ? [...(ev.warn ? [ev.warn] : []), budgetLine(l, { call: null, next: opts.step ?? '-', projected: 0, verdict: 'continue' })] : [], exit: 0 });
    }
    ev.apply?.(l);
    const nDone = canonicalStep(l.notes?.at(-1)?.step), sDone = canonicalStep(l.steps_done?.at(-1));
    const done = nDone && sDone ? ((SHIP_STEPS as readonly string[]).indexOf(sDone) > (SHIP_STEPS as readonly string[]).indexOf(nDone) ? sDone : nDone) : (nDone ?? sDone);
    const opt = canonicalStep(opts.step), step = opt ?? done ?? '1', next = opt ?? (done ? (nextShipStep(done) ?? '-') : '1');
    const lines = stopLines(l, { call: null, next, step, projected: 0, reason: 'budget_exhausted', completed: false, observed: true });
    pendingDiag = { file: l.file, snapshot: structuredClone(l), stopId: recordBudgetStop(l, opts.boundary, step, next), boundary: opts.boundary, step, next };
    writeLedger(l, ctx.env);
    return labelScope(l, { stdout: [...(ev.warn ? [ev.warn] : []), ...lines], exit: 3 });
  });
  return pendingDiag ? { ...res, stdout: attachBudgetDiag(pendingDiag.file, pendingDiag.snapshot, pendingDiag.stopId, pendingDiag.boundary, pendingDiag.step, pendingDiag.next, res.stdout, ctx) } : res;
}

const VALID_BOUNDARIES: readonly StopBoundary[] = ['phase_start', 'phase_retry', 'pre_panel', 'note', 'reattach'];
export function cmdCheckCap(argv: string[], ctx: Ctx): Outcome {
  const o = parseArgs(argv, ['run', 'record', 'step', 'reading', 'credits', 'boundary']);
  const bRaw = str(o, 'boundary') ?? 'pre_panel', stepOpt = str(o, 'step');
  if (!(VALID_BOUNDARIES as readonly string[]).includes(bRaw)) throw usageError(`--boundary '${bRaw}' is not valid`);
  const file = ledgerFileFor({ run: str(o, 'run'), record: str(o, 'record') }, ctx.env);
  const res = checkCapGuard(file, { step: stepOpt, boundary: bRaw as StopBoundary, reading: tokensOpt(o, 'reading'), credits: creditsOpt(o, 'credits'), returnContinueLine: true, checkTime: { phase: stepOpt ?? '-', cwd: ctx.cwd, label: stepOpt ?? 'pre-panel', fallbackNext: stepOpt ? `resume, then continue Step ${stepOpt}` : 'resume, then continue' } }, ctx);
  if (res.closed) throw usageError(`run is closed (${file})`);
  return { stdout: res.stdout, exit: res.exit };
}

export { SHIP_STEPS, stepProjection, BudgetError };
