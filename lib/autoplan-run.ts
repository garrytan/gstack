/**
 * autoplan-run — the unattended /autoplan loop as an explicit, durable state
 * machine (plan B2). The run directory the parent chose (`--out`) holds
 * `run.json` (the B0 manifest, extended with the runner's state), an
 * append-only `attempts.jsonl` journal (dispatch intent before anything
 * else, so a crash is reconcilable), `run.lock` (one writer at a time),
 * `spend.json` (lib/spend-ledger.ts) and every prompt, result and consensus
 * file. `next` prepares the current phase (snapshot, prompts), journals one
 * attempt per pending voice and stops with `awaiting_result`; `submit` binds
 * a reviewer's result (receipt, canonical findings, model family) exactly
 * once, settles its reservation and closes the phase through reconciliation
 * (lib/autoplan-gate.ts) when both voices are terminal; `resume` takes
 * ownership and marks attempts with intent but no terminal record
 * EXECUTION_UNKNOWN, never redispatching them on its own. Thin bin:
 * bin/gstack-autoplan.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { canonicalRows, parseReceipt, parseRecordFindings, parseReviewResult, type CanonicalFinding } from './autoplan-reconcile';
import { amendmentSteps, applyGuidance, closeDeferred, closePhase } from './autoplan-gate';
import { finishRun } from './autoplan-ceo-only';
import type { ShadowSwitch } from './autoplan-shadow';
import { GSTACK_VERSION } from './autoplan-migrate';
import { driftLine, normalizeFindingFile, reviewHash, scaffold, wrapBare } from './autoplan-plan-text';
import { PHASES, SNAPSHOT_TOOL, attemptFile, bindPromptResult, detectScope, driverFile, extractHeading, phaseOrder, reviewSkillFile, scopeLines, scopeSourceLabel, sectionLoadFor, snapshotTool, writePrompts, type Phase, type Scope, type ScopeFlags } from './autoplan-prompts';
import { recoverRevise } from './autoplan-revise';
import { autoplanGuardLine } from './autoplan-guard-status';
import { crossfireFamilyConflict, escalateCrossfirePlan, extractOriginalGoal, formatCrossfireCoverageLine, formatCrossfirePlanLine, isOffline, planCrossfire, seatsForCount, type AmbitionLevel, type CrossfireMode, type CrossfirePlan } from './autoplan-crossfire';
import { FILES, RunError, journal, now, pendingAmendments, readDecisions, readJournal, readState, seatState, seatsOf, syncSeatProjection, voiceTerminal, writeState, type AttemptState, type PhaseState, type RunState, type Voice, type VoiceState } from './autoplan-state';
import { checkPlanReality, checkRealityRows, PLAN_REALITY_CHECKER } from './plan-reality';
import type { RunStatus } from './headless-artifacts';
import { sha256File } from './headless-artifacts';
import { outsideConsent, readStoredCodexReviews } from './outside-consent';
import { familyConflict, modelFamily } from './outside-voice-runner';
import { SpendCapExceeded, release, renderSpend, reserve, settle, summarize, readLedger } from './spend-ledger';
import { DEFAULT_MAX_ROUNDS, attemptEstimate, overCap, resumeStop, roundCap, roundOf, roundsLine, stopForBudget, stopLines } from './autoplan-budget';
import { annotateConfirm, confirmBlock } from './autoplan-confirm';
import { ownerWordsLine, parseOwnerWords } from './autoplan-owner-text';
import { LEAN_SKIPPED, captureDraft, checkDraftReceipt, draftLine, leanLenses, leanLine, leanMode, leanPrompt, type AutoplanKind } from './autoplan-lean';
import { classifyPriorArtNeed, escalatePriorArtPlan, formatPriorArtLine } from './autoplan-prior-art';
import { formatPriorArtBudgetLine, formatPriorArtCheckLines, inspectPlanPriorArt, loadPriorArtRuntime } from './autoplan-prior-art-cli';

/** An unreadable run.lock younger than this is a lock some other gstack is still writing, never a stale one. */
const LOCK_WRITE_GRACE_MS = 30_000;

/**
 * Exclusive ownership for one command: a lock whose pid is alive is never stolen; a dead pid's lock is reclaimed.
 * `waitMs`: retry a live owner's lock for that long before RUN_LOCKED (the shadow's publishing step, lib/autoplan-shadow.ts).
 */
export function withRunLock<T>(out: string, fn: () => T, opts: { steal?: boolean; waitMs?: number } = {}): T {
  const waitUntil = Date.now() + (opts.waitMs ?? 0);
  fs.mkdirSync(out, { recursive: true });
  const lock = path.join(out, FILES.lock);
  const mine = JSON.stringify({ pid: process.pid, host: os.hostname(), at: now() });
  const staged = `${lock}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(staged, mine);
  for (let reclaims = 0; ;) {
    try {
      fs.linkSync(staged, lock);
      fs.unlinkSync(staged);
      break;
    } catch (e: any) {
      if (e.code !== 'EEXIST') { fs.rmSync(staged, { force: true }); throw e; }
      let owner: { pid?: number; host?: string; at?: string } = {};
      let unreadable = false;
      try { owner = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch { unreadable = true; }
      let alive = false;
      if (unreadable) {
        try { alive = Date.now() - fs.statSync(lock).mtimeMs < LOCK_WRITE_GRACE_MS; } catch { /* gone: retry the link */ }
      } else if (owner.host === os.hostname() && typeof owner.pid === 'number') {
        try { process.kill(owner.pid, 0); alive = true; } catch (k: any) { alive = k.code === 'EPERM'; }
      } else if (owner.host && owner.host !== os.hostname()) alive = !opts.steal;
      if (alive && Date.now() < waitUntil) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); continue; }
      if (alive) { fs.rmSync(staged, { force: true }); throw new RunError('RUN_LOCKED', unreadable ? `${lock} is being written by another command` : `pid ${owner.pid} on ${owner.host} since ${owner.at}`, 3); }
      try { fs.unlinkSync(lock); } catch { /* raced with its owner's exit */ }
      if (++reclaims > 50) { fs.rmSync(staged, { force: true }); throw new RunError('RUN_LOCKED', `could not reclaim ${lock}`, 3); }
    }
  }
  try { return fn(); } finally { try { if (fs.readFileSync(lock, 'utf8') === mine) fs.unlinkSync(lock); } catch { /* already gone */ } }
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------
export interface InitOptions { plan: string; out: string; cwd: string; scope?: ScopeFlags; ceoOnly?: boolean; shadow?: ShadowSwitch; planHeading?: string; outsideEnabled?: boolean; spendCap?: number | null; sessionKind?: string; deadlineMin?: number; light?: boolean; runId?: string; scaffold?: boolean; maxRounds?: number; carryForward?: boolean; carryCheckCapUsd?: number;
  /** R65 (lib/autoplan-lean.ts): --kind, --full and the draft's --base; a lean run is eng alone with one merged native reviewer. */
  kind?: AutoplanKind; full?: boolean; base?: string;
  /** Adaptive Crossfire controls (lib/autoplan-crossfire.ts). */
  ambition?: AmbitionLevel; crossfire?: CrossfireMode; crossfireExplicit?: boolean }

/** `lines` receives what init itself reports (SCAFFOLDED:). A plan with one section heading missing refuses, or with `scaffold` is reviewed from a scaffolded copy. */
export const defaultSessionKind = (): string => process.env.GSTACK_SESSION_KIND ?? 'unattended';

function probeDraftDiff(cwd: string, outDir: string, base?: string): { diffText?: string; changedFiles?: string[] } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-draft-'));
  try {
    const d = captureDraft(cwd, tmp, fs.existsSync(outDir) ? outDir : tmp, base);
    return d.sha256 ? { diffText: fs.readFileSync(path.join(tmp, 'draft.diff'), 'utf8'), changedFiles: d.files } : {};
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function precheckInitPriorArt(planText: string, sourcePlan: string, out: string, o: InitOptions, lean: ReturnType<typeof leanMode>): { priorArtRuntime: ReturnType<typeof loadPriorArtRuntime>; probe: { diffText?: string; changedFiles?: string[] } } {
  const priorArtRuntime = loadPriorArtRuntime(out);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-init-pre-'));
  let scope: Scope;
  try {
    const tmpActive = path.join(tmpDir, FILES.active);
    fs.writeFileSync(tmpActive, wrapBare(planText));
    scope = detectScope(tmpActive, o.cwd, o.scope ?? {}, sourcePlan);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  const probe = (lean || o.base) ? probeDraftDiff(o.cwd, out, lean ? lean.base : o.base) : {};
  const mAmb = scope.marker?.find(t => t.startsWith('--ambition='))?.slice(11) as AmbitionLevel | undefined;
  const mCf = scope.marker?.find(t => t.startsWith('--crossfire='))?.slice(12) as CrossfireMode | undefined;
  const cfMode: CrossfireMode = o.outsideEnabled === false ? 'off' : (o.crossfire ?? mCf ?? 'auto');
  const cf = planCrossfire({ planText, goalText: extractOriginalGoal(planText), diffText: probe.diffText, changedFiles: probe.changedFiles, mode: cfMode, ambitionFlag: o.ambition, ambitionMarker: mAmb, outsideEnabled: o.outsideEnabled, offline: isOffline(process.env), docsOnly: Boolean(scope.docs_only && o.ceoOnly) });
  const pa = classifyPriorArtNeed({ kind: o.kind, scope, crossfire: cf, planText, filesCount: probe.changedFiles?.length });
  const check = pa.required ? inspectPlanPriorArt(planText, pa) : undefined;
  if (check?.status === 'invalid' && pa.tier === 'deep') {
    throw new RunError('PRIOR_ART_CHECK_FAILED', `Phase 0.25 prior-art check failed (${check.issues.map(i => `${i.code}:${i.subject}`).join(', ')})`, 3, { lines: [formatPriorArtLine(pa), ...formatPriorArtCheckLines(check)] });
  }
  return { priorArtRuntime, probe };
}

function precheckOpenPhasePriorArt(state: RunState, cwd: string): void {
  if (!state.crossfire) return;
  const activeText = fs.readFileSync(state.active_plan, 'utf8');
  let cf = state.crossfire;
  let filesCount: number | undefined;
  if (state.lean) {
    const probe = probeDraftDiff(cwd, state.out, state.lean.base);
    filesCount = probe.changedFiles?.length;
    if (probe.diffText) {
      const esc = escalateCrossfirePlan(cf, { planText: activeText, diffText: probe.diffText, changedFiles: probe.changedFiles, outsideAllowed: cf.disabled_reason !== 'no_outside', offline: isOffline(process.env) });
      if (esc.escalated) cf = esc.plan;
    }
  }
  const pa = escalatePriorArtPlan(state.prior_art, classifyPriorArtNeed({ kind: state.lean?.kind, scope: state.scope, crossfire: cf, planText: activeText, filesCount }));
  const check = pa.required ? inspectPlanPriorArt(activeText, pa) : undefined;
  if (check?.status === 'invalid' && pa.tier === 'deep') {
    throw new RunError('PRIOR_ART_CHECK_FAILED', `Phase 0.25 prior-art check failed (${check.issues.map(i => `${i.code}:${i.subject}`).join(', ')})`, 3, { lines: [formatPriorArtLine(pa), ...formatPriorArtCheckLines(check)] });
  }
}

export function initRun(o: InitOptions, lines: string[] = []): RunState {
  const out = path.resolve(o.out);
  const input = path.resolve(o.plan);
  let source = input;
  if (!fs.existsSync(source)) throw new Error(`plan not found: ${source}`);
  let scaffolded = false;
  let stagedText: string | undefined;
  let scaffoldAdded: string | undefined;
  if (o.planHeading) {
    const section = extractHeading(fs.readFileSync(source, 'utf8'), o.planHeading);
    if (section === undefined) throw new Error(`heading ${JSON.stringify(o.planHeading)} not found in ${source}`);
    stagedText = section;
  } else {
    const diag = scaffold(fs.readFileSync(source, 'utf8'));
    if (diag.problem && (!o.scaffold || !diag.text)) throw new RunError('PLAN_SECTIONS_INVALID', `${source}: ${diag.problem}`, 3);
    if (diag.text) { stagedText = diag.text; scaffoldAdded = diag.added; scaffolded = true; }
  }
  const sessionKind = o.sessionKind ?? defaultSessionKind();
  const lean = leanMode({ kind: o.kind, full: o.full, ceoOnly: o.ceoOnly, base: o.base, sessionKind, env: process.env });
  const preText = stagedText ?? fs.readFileSync(source, 'utf8');
  const { priorArtRuntime, probe: initProbe } = precheckInitPriorArt(preText, input, out, o, lean);
  fs.mkdirSync(out, { recursive: true });
  if (stagedText !== undefined) {
    source = path.join(out, FILES.source);
    fs.writeFileSync(source, stagedText);
    if (scaffoldAdded) lines.push(`SCAFFOLDED: added "${scaffoldAdded}" (copy at ${source}; ${input} unchanged)`);
  }
  const active = path.join(out, FILES.active);
  const restore = path.join(out, FILES.restore);
  const init = snapshotTool(['init', source, active, restore], o.cwd);
  const scope = detectScope(active, o.cwd, o.scope ?? {}, input);
  const order: Phase[] = o.ceoOnly ? ['ceo'] : lean ? ['eng'] : phaseOrder(scope);
  const run = o.runId ?? `${path.basename(out)}-${Array.from(crypto.randomBytes(6), b => String.fromCharCode(97 + b % 26)).join('')}-${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}`;
  const offline = isOffline(process.env);
  const sourceText = fs.readFileSync(source, 'utf8');
  const markerFlags = scope.marker ? (() => { try { return { ambition: scope.marker.find(t => t.startsWith('--ambition='))?.slice(11) as AmbitionLevel | undefined, crossfire: scope.marker.find(t => t.startsWith('--crossfire='))?.slice(12) as CrossfireMode | undefined }; } catch { return {}; } })() : {};
  const cfMode: CrossfireMode = o.outsideEnabled === false ? 'off' : (o.crossfire ?? markerFlags.crossfire ?? 'auto');
  const cfExplicit = Boolean(o.crossfireExplicit || o.crossfire !== undefined || markerFlags.crossfire !== undefined);
  const consent = (o.outsideEnabled ?? true) && cfMode !== 'off' && cfMode !== '1' ? outsideConsent({ userInvoked: false }) : undefined;
  const consentMissing = consent && !consent.allowed ? consent.lines[0] : undefined;
  const initDiffText = !lean && o.base ? initProbe.diffText : undefined;
  const initChangedFiles = !lean && o.base ? initProbe.changedFiles : undefined;
  let crossfire: CrossfirePlan = planCrossfire({
    planText: sourceText, goalText: extractOriginalGoal(sourceText), diffText: initDiffText, changedFiles: initChangedFiles,
    mode: cfMode, ambitionFlag: o.ambition, ambitionMarker: markerFlags.ambition, outsideEnabled: o.outsideEnabled,
    offline, consentDeniedReason: consentMissing ? (offline ? 'offline' : 'consent_missing') : undefined, docsOnly: Boolean(scope.docs_only && o.ceoOnly),
  });
  if (!lean && !cfExplicit && crossfire.mode === 'auto' && !crossfire.disabled_reason && crossfire.planned_seats < 2 && (o.outsideEnabled ?? true) && !offline && !consentMissing) {
    crossfire = { ...crossfire, planned_seats: 2, seats: seatsForCount(2) };
    delete crossfire.disabled_reason;
  }
  const highRisk = crossfire.size_risk === 'high_risk_irreversible';
  const priorArt = classifyPriorArtNeed({ kind: o.kind, scope, crossfire, planText: sourceText, filesCount: initChangedFiles?.length });
  const priorArtCheck = priorArt.required ? inspectPlanPriorArt(sourceText, priorArt) : undefined;
  const outsideOn = crossfire.planned_seats >= 2 && (o.outsideEnabled ?? true) && !offline && !consentMissing;
  const phases: Record<string, PhaseState> = {};
  const why = (p: Phase) => scope.docs_only ? 'docs-only plan' : p === 'design' ? 'no UI scope detected' : 'no developer-facing scope detected';
  for (const p of PHASES) if (!order.includes(p)) phases[p] = { skipped: o.ceoOnly ? 'ceo-only run' : !lean ? why(p) : leanLenses(scope).includes(p) ? LEAN_SKIPPED : `${why(p)} (lean)`, native: { status: 'skipped' }, outside: { status: 'skipped' } };
  const state: RunState = {
    schema_version: 1, run, status: 'running', required_phases: order, phases, artifacts: {}, revision: 0, out,
    plan_source: init.sourcePlan, active_plan: init.activePlan, restore: init.restorePath, scope, phase_order: order,
    outside_enabled: outsideOn, attempt_counter: 0, spend_cap_usd: o.spendCap ?? null,
    ...(consentMissing ? { outside_not_run: { reason: offline ? 'offline' : 'consent_missing', detail: consentMissing } } : {}),
    session_kind: sessionKind, host: 'gstack-autoplan', max_rounds: o.maxRounds ?? (lean && !highRisk ? 1 : sessionKind === 'unattended' ? DEFAULT_MAX_ROUNDS : null), ...(o.maxRounds !== undefined ? { max_rounds_explicit: true } : {}), history: [], created_at: now(), updated_at: now(),
    deviations: [autoplanGuardLine(process.env, path.resolve(import.meta.dir, '..'))],
    ...(o.deadlineMin ? { deadline_at: new Date(Date.now() + o.deadlineMin * 60_000).toISOString() } : {}),
    ...(o.light ? { light: true } : {}),
    ...(o.ceoOnly ? { ceo_only: true } : {}), ...(o.shadow ? { shadow: o.shadow } : {}), gstack_version: GSTACK_VERSION, plan_input: input, scope_flags: { ...(o.scope ?? {}) },
    ...(o.planHeading ? { plan_heading: o.planHeading } : {}), ...(scaffolded ? { scaffolded: true } : {}),
    ...(o.carryForward === false || lean ? { carry_forward: false } : {}), ...(lean ? { lean } : {}), ...(o.carryCheckCapUsd !== undefined ? { carry_check_cap_usd: o.carryCheckCapUsd } : {}),
    crossfire, prior_art: priorArt, ...(priorArtRuntime ? { prior_art_runtime: priorArtRuntime } : {}), ...(priorArtCheck ? { prior_art_check: priorArtCheck } : {}), seat_models: {},
  };
  fs.writeFileSync(path.join(out, 'timing.json'), JSON.stringify({ schema_version: 1, run, phases: [], started_at: now(), session_kind: state.session_kind }, null, 2) + '\n');
  journal(out, { event: 'init', run, plan_source: source, scope, phase_order: order, ...(o.ceoOnly ? { ceo_only: true } : {}), ...(lean ? { lean } : {}), ...(o.shadow ? { shadow: o.shadow } : {}), ...(consentMissing ? { outside: 'not_run', reason: 'consent_missing' } : {}) });
  writeState(state);
  return state;
}

// ---------------------------------------------------------------------------
// next
// ---------------------------------------------------------------------------
export function currentPhase(state: RunState): Phase | undefined {
  return state.phase_order.find(p => !state.phases[p]?.closed_at);
}
export function voiceState(state: RunState, phase: Phase, voice: Voice): VoiceState {
  const ps = (state.phases[phase] ??= {});
  const existing = seatState(ps, voice);
  if (existing) return existing;
  const created: VoiceState = { status: 'pending' };
  if (ps.seats) { ps.seats[voice] = created; syncSeatProjection(ps); }
  else if (voice === 'native') ps.native = created;
  else if (voice === 'outside') ps.outside = created;
  else (ps.seats = { ...(ps.native ? { native: ps.native } : {}), ...(ps.outside ? { outside: ps.outside } : {}), [voice]: created });
  return created;
}
function promptFor(ps: PhaseState, voice: Voice): string {
  return ps.prompts?.seats?.[voice]?.prompt ?? (voice === 'native' ? ps.prompts!.native : ps.prompts!.outside);
}
function phaseSeatsComplete(ps: PhaseState | undefined): boolean {
  if (!ps || ps.native?.status !== 'completed') return false;
  return seatsOf(ps).every(s => s === 'native' || voiceTerminal(seatState(ps, s)));
}
const openAttempt = (v: VoiceState) => v.attempts?.find(a => a.state === 'dispatched' || a.state === 'execution_unknown');

export interface NextOptions {
  out: string; cwd: string; estimateUsd?: number; redispatch?: string[];
  /** `run`: a voice's priced reservation from its prompt (undefined when unpriced); `--estimate-usd` wins over it. */
  price?: (voice: Voice, promptFile: string) => number | undefined;
}
export interface NextResult { state: RunState; phase?: Phase; attempts: Array<{ attempt: string; voice: Voice; prompt: string; result: string; model_family: string; new: boolean }>; lines: string[] }

function openPhase(state: RunState, phase: Phase, cwd: string): void {
  const ps = (state.phases[phase] ??= {});
  if (ps.snapshot) return;
  precheckOpenPhasePriorArt(state, cwd);
  const methodology = snapshotTool(['methodology', phase, reviewSkillFile(phase), state.restore], cwd);
  const snap = snapshotTool(['create', phase, state.active_plan, state.restore, methodology.methodologyPath], cwd);
  // Every later phase reviews with its closed predecessors' consensus as data
  // (not only Eng): a DX or design reviewer who never saw the CEO consensus
  // re-raises what the CEO phase already reconciled (field gate rev 2).
  const prior: Array<{ phase: string; text: string }> = [];
  for (const p of state.phase_order) {
    if (p === phase) break;
    if (!state.phases[p]?.closed_at) continue;
    const file = path.join(state.out, `${p}-consensus.md`);
    if (!fs.existsSync(file)) throw new RunError('CONSENSUS_MISSING', `${p} closed without ${p}-consensus.md`, 3);
    prior.push({ phase: p, text: fs.readFileSync(file, 'utf8') });
  }
  const sections = sectionLoadFor(phase, state.scope, state.session_kind === 'unattended' || state.light ? 'light' : 'full');
  const decided = (state.gate_rev ?? 0) >= 1 ? readDecisions(state.out).filter(r => r.chosen != null && r.status !== 'pending')
    .map(r => `r${r.gate_rev} ${(r.label ?? r.id).toLowerCase()}${r.chosen} ${r.title}${r.chosen_text ? ` -> ${r.chosen_text}` : ''}`) : [];
  const confirm = confirmBlock(state, phase, snap.snapshotPath, roundOf(state, phase));
  const draft = state.lean ? captureDraft(cwd, path.dirname(snap.snapshotPath), state.out, state.lean.base) : undefined;
  if (draft?.sha256 && state.crossfire) {
    const diffPath = path.join(path.dirname(snap.snapshotPath), 'draft.diff');
    const diffText = fs.existsSync(diffPath) ? fs.readFileSync(diffPath, 'utf8') : '';
    const offline = isOffline(process.env);
    const consent = state.crossfire.disabled_reason === 'no_outside' || state.crossfire.mode === 'off' ? undefined : outsideConsent({ userInvoked: false });
    const consentDenied = consent && !consent.allowed ? (offline ? 'offline' : 'consent_missing') : undefined;
    const esc = escalateCrossfirePlan(state.crossfire, { planText: fs.readFileSync(state.active_plan, 'utf8'), diffText, changedFiles: draft.files, outsideAllowed: state.crossfire.disabled_reason !== 'no_outside', offline, consentDeniedReason: consentDenied });
    if (esc.escalated) {
      state.crossfire = esc.plan;
      state.prior_art = escalatePriorArtPlan(state.prior_art, classifyPriorArtNeed({ kind: state.lean?.kind, scope: state.scope, crossfire: esc.plan, planText: fs.readFileSync(state.active_plan, 'utf8'), filesCount: draft.files?.length }));
      if (esc.plan.planned_seats >= 2 && !consentDenied && !offline && esc.plan.disabled_reason !== 'no_outside') { state.outside_enabled = true; delete state.outside_not_run; }
      if (consentDenied && consent && !consent.allowed) state.outside_not_run = { reason: consentDenied, detail: consent.lines[0] };
      if (esc.plan.size_risk === 'high_risk_irreversible' && !state.max_rounds_explicit && state.max_rounds !== null && (state.max_rounds ?? 1) < 2) state.max_rounds = 2;
      journal(state.out, { event: 'crossfire_escalated', phase, size_risk: esc.plan.size_risk, planned_seats: esc.plan.planned_seats, risk_signals: esc.plan.risk_signals });
    }
  }
  const offlineNow = isOffline(process.env);
  const explicitOptOut = Boolean(state.crossfire && (state.crossfire.mode === 'off' || state.crossfire.disabled_reason === 'crossfire_off' || state.crossfire.disabled_reason === 'no_outside' || (state.scope.docs_only && state.ceo_only && state.crossfire.size_risk !== 'high_risk_irreversible')));
  if (state.crossfire && !explicitOptOut) {
    const cNow = outsideConsent({ userInvoked: false });
    if (!offlineNow && cNow.allowed && (state.crossfire.disabled_reason === 'offline' || state.crossfire.disabled_reason === 'consent_missing')) {
      const baseDesired = (state.crossfire.mode === '1' || state.crossfire.mode === '2' || state.crossfire.mode === '3') ? Number(state.crossfire.mode)
        : state.crossfire.size_risk === 'high_risk_irreversible' ? 3 : state.crossfire.size_risk === 'small_reversible' ? 1 : 2;
      const desired = !state.lean && state.crossfire.mode === 'auto' ? Math.max(2, baseDesired) : baseDesired;
      const { disabled_reason: _dr, ...restCf } = state.crossfire;
      state.crossfire = { ...restCf, planned_seats: desired, seats: seatsForCount(desired) };
      state.outside_enabled = desired >= 2;
      delete state.outside_not_run;
    } else if (!offlineNow && !cNow.allowed && (state.crossfire.planned_seats >= 2 || state.outside_enabled || state.crossfire.disabled_reason === 'offline')) {
      state.crossfire = { ...state.crossfire, planned_seats: 1, seats: seatsForCount(1), disabled_reason: 'consent_missing' };
      state.outside_enabled = false;
      state.outside_not_run = { reason: 'consent_missing', detail: cNow.lines[0] };
    } else if (offlineNow && (state.crossfire.planned_seats >= 2 || state.outside_enabled || state.crossfire.disabled_reason === 'consent_missing')) {
      state.crossfire = { ...state.crossfire, planned_seats: 1, seats: seatsForCount(1), disabled_reason: 'offline' };
      state.outside_enabled = false;
      state.outside_not_run = { reason: 'offline', detail: 'GSTACK_OFFLINE=1 disables external Crossfire seats' };
    }
  }
  const lean = draft ? leanPrompt(state, draft, path.dirname(snap.snapshotPath)) : undefined;
  if (state.crossfire) {
    const activeText = fs.readFileSync(state.active_plan, 'utf8');
    state.prior_art = escalatePriorArtPlan(state.prior_art, classifyPriorArtNeed({ kind: state.lean?.kind, scope: state.scope, crossfire: state.crossfire, planText: activeText, filesCount: draft?.files?.length }));
    state.prior_art_check = state.prior_art.required ? inspectPlanPriorArt(activeText, state.prior_art) : undefined;
    if (state.prior_art_check?.status === 'invalid' && state.prior_art.tier === 'deep') {
      throw new RunError('PRIOR_ART_CHECK_FAILED', `Phase 0.25 prior-art check failed (${state.prior_art_check.issues.map(i => `${i.code}:${i.subject}`).join(', ')})`, 3, { lines: [formatPriorArtLine(state.prior_art), ...formatPriorArtCheckLines(state.prior_art_check)] });
    }
  }
  const liveRt = loadPriorArtRuntime(state.out);
  if (liveRt) state.prior_art_runtime = liveRt;
  const prompts = writePrompts({ phase, snapshot: { nativePrompt: snap.nativePrompt, snapshotPath: snap.snapshotPath, sha256: snap.sha256 }, outDir: state.out, priorConsensus: prior, sections, decided, confirm: confirm?.text, lean, crossfire: state.crossfire, priorArt: state.prior_art, priorArtRuntime: state.prior_art_runtime, priorArtCheck: state.prior_art_check });
  if (confirm) ps.confirm = confirm.confirm;
  if (draft) ps.draft = draft; else delete ps.draft;
  ps.snapshot = snap.sha256; ps.snapshot_dir = path.dirname(snap.snapshotPath); ps.snapshot_path = snap.snapshotPath; ps.methodology = methodology.methodologyPath; ps.opened_at = now();
  ps.sections = { loaded: sections.loaded, skipped: sections.skipped, checklist: !!sections.checklist };
  const notRun = offlineNow
    ? { reason: 'offline', detail: 'GSTACK_OFFLINE=1 disables external Crossfire seats' }
    : (state.outside_not_run as { reason: string; detail: string } | undefined);
  const planned = offlineNow ? 1 : (state.crossfire?.planned_seats ?? (state.outside_enabled ? 2 : 1));
  const docsCeoOnly = phase === 'ceo' && state.scope.docs_only && state.crossfire?.size_risk !== 'high_risk_irreversible';
  const activeSeats = docsCeoOnly || offlineNow ? 1 : planned;
  const nativeState: VoiceState = { status: 'pending', attempts: [] };
  const outsideState: VoiceState = activeSeats >= 2 ? { status: 'pending', attempts: [] }
    : state.lean && !notRun && state.crossfire?.size_risk === 'small_reversible' && state.crossfire?.mode === 'auto'
      ? { status: 'disabled', outcome: 'not_run', reason: 'lean', detail: 'lean run (R65): one native reviewer; --full adds the outside voice' }
    : docsCeoOnly ? { status: 'disabled', outcome: 'not_run', reason: 'docs_only', detail: 'docs-only plan: CEO runs the native voice only; Eng keeps both voices' }
    : notRun ? { status: 'disabled', outcome: 'not_run', reason: notRun.reason, detail: notRun.detail }
    : state.crossfire?.disabled_reason ? { status: 'disabled', outcome: 'not_run', reason: state.crossfire.disabled_reason, detail: `crossfire ${state.crossfire.disabled_reason}` }
    : state.crossfire?.size_risk === 'small_reversible' ? { status: 'disabled', outcome: 'not_run', reason: 'crossfire_small_reversible', detail: 'Adaptive Crossfire: small reversible change runs 1 seat' }
    : { status: 'disabled' };
  ps.native = nativeState;
  ps.outside = outsideState;
  ps.seats = { native: nativeState, ...(activeSeats >= 2 ? { outside: outsideState } : {}), ...(activeSeats >= 3 ? { 'seat-2': { status: 'pending', attempts: [] } } : {}) };
  ps.prompts = prompts;
  const promptRel = Object.fromEntries(Object.entries(prompts).filter(([, p]) => typeof p === 'string').map(([k, p]) => [k, path.relative(state.out, p as string)]));
  if (prompts.seats?.['seat-2']) promptRel['seat-2'] = path.relative(state.out, prompts.seats['seat-2'].prompt);
  journal(state.out, { event: 'phase_opened', phase, snapshot: snap.sha256, ...(draft ? { draft } : {}), ...(state.crossfire ? { crossfire: { size_risk: state.crossfire.size_risk, ambition: state.crossfire.ambition, planned_seats: activeSeats } } : {}), prompts: promptRel });
}

/** The first next's price line: the most the review can reserve at this scope and round cap (a reservation total, not a spend ceiling). */
export function reviewEstimateLine(state: RunState, perVoiceUsd: number): string {
  const seatsCount = state.crossfire?.planned_seats ?? (state.outside_enabled ? 2 : 1);
  const voices = state.phase_order.map(p => (p === 'ceo' && state.scope.docs_only && state.crossfire?.size_risk !== 'high_risk_irreversible' ? 1 : seatsCount));
  const perRound = voices.reduce((a, b) => a + b, 0);
  const rounds = state.max_rounds ?? null;
  const per = perVoiceUsd > 0 ? perVoiceUsd.toFixed(2) : 'unknown';
  const attempts = rounds === null ? `${perRound} per round, rounds uncapped` : `<=${perRound * rounds}`;
  const total = rounds === null || perVoiceUsd <= 0 ? 'unknown' : `<=${(perRound * rounds * perVoiceUsd).toFixed(2)}`;
  return `REVIEW_ESTIMATE: phases=${state.phase_order.join(',')} voices=${voices.join('+')} rounds${rounds === null ? '=uncapped' : `<=${rounds}`} attempts${attempts.startsWith('<=') ? attempts : `=${attempts}`} per_voice=${per} reservations${total === 'unknown' ? '=unknown' : total} (a reservation total, not a spend ceiling; actual host spend stays unknown; round grants at the gate add more)`;
}

export function nextStep(o: NextOptions): NextResult {
  const state = readState(path.resolve(o.out));
  const lines: string[] = [];
  const result: NextResult = { state, attempts: [], lines };
  if (state.status === 'incomplete' && state.stop) { lines.push(...stopLines(state)); return result; }
  if (['gate_pending', 'complete', 'reviewed', 'incomplete', 'refused'].includes(state.status)) return result;
  if (state.deadline_at && Date.parse(state.deadline_at) < Date.now()) { state.status = 'interrupted'; writeState(state); lines.push(`DEADLINE: passed at ${state.deadline_at}`); return result; }
  const pending = pendingAmendments(state).map(a => a.decision);
  if (pending.length) {
    const each = pendingAmendments(state).map(a => `APPLY ${a.item ?? a.decision}: ${applyGuidance(a)}`).join('; ');
    throw new RunError('PLAN_AMEND_PENDING', `accepted at the gate but not in the plan: ${pending.join(', ')} (${each}); ${amendmentSteps(state, state.out)} (or --withdraw <id>)`, 3);
  }
  let phase = currentPhase(state);
  while (phase && !state.phases[phase]?.snapshot && overCap(state, phase)) {
    lines.push(...closeDeferred(state, phase, { reason: `round cap: round ${roundOf(state, phase)} would pass max ${roundCap(state, phase)}`, by: 'runner', cause: 'cap' }).lines);
    phase = currentPhase(state);
  }
  if (!phase) { lines.push(...finishRun(state)); writeState(state); return result; }
  const first = !state.phase_order.some(p => state.phases[p]?.snapshot);
  openPhase(state, phase, o.cwd);
  const ps = state.phases[phase]!;
  result.phase = phase;
  lines.push(`PHASE: ${phase} snapshot=${ps.snapshot} order=${state.phase_order.join(',')}`);
  const drift = driftLine(state, 'PLAN_CHANGED');
  if (drift) lines.push(drift);
  if (first) lines.push(...scopeLines(state.scope), ...(state.crossfire ? [formatCrossfirePlanLine(state.crossfire)] : []), ...(state.prior_art ? [formatPriorArtLine(state.prior_art)] : []), ...(state.prior_art_runtime ? [formatPriorArtBudgetLine(state.prior_art_runtime)] : []), ...(state.prior_art_check && state.prior_art_check.status !== 'missing' ? formatPriorArtCheckLines(state.prior_art_check) : []), ...(state.lean ? [leanLine(state)] : []), `DRIVER: ${driverFile()}`);
  if (ps.draft) lines.push(draftLine(ps.draft));
  if (ps.outside?.reason === 'consent_missing') lines.push(`OUTSIDE: ${phase} not_run reason=consent_missing`, String(ps.outside.detail));
  if (ps.outside?.reason === 'offline') lines.push(`OUTSIDE: ${phase} not_run reason=offline`, String(ps.outside.detail));
  if (ps.outside?.reason === 'lean') lines.push(`OUTSIDE: ${phase} not_run reason=lean (native voice only)`);
  if (ps.outside?.reason === 'docs_only') lines.push(`OUTSIDE: ${phase} not_run reason=docs_only (native voice only)`);
  if (ps.sections) lines.push(`Skipped sections: ${ps.sections.skipped.length ? ps.sections.skipped.join(',') : 'none'} (scope: ui=${state.scope.ui ? 'yes' : 'no'},dx=${state.scope.dx ? 'yes' : 'no'},source=${scopeSourceLabel(state.scope)}; checklist=${ps.sections.checklist ? 'loaded' : 'none'})`);
  const activeSeats = seatsOf(ps);
  if (o.estimateUsd !== undefined) state.estimate_usd = o.estimateUsd;
  const estimate = attemptEstimate(state, o.estimateUsd, process.env);
  const usdFor = (voice: Voice) => { const p = o.price?.(voice, promptFor(ps, voice)); return p === 0 ? 0 : (state.estimate_usd === undefined ? p : undefined) ?? estimate.usd; };
  if (estimate.line && activeSeats.some(voice => usdFor(voice) === estimate.usd)) lines.push(estimate.line);
  if (first) lines.push(reviewEstimateLine(state, estimate.usd));
  const fresh = activeSeats.filter(voice => { const v = voiceState(state, phase!, voice); const open = openAttempt(v); return !voiceTerminal(v) && (!open || (open.state === 'execution_unknown' && o.redispatch?.includes(open.attempt))); });
  const resultOf = (voice: Voice, attempt: string) => path.join(state.out, attemptFile(phase!, voice, attempt.slice(state.run.length + 1), 'md'));
  fresh.forEach((voice, i) => bindPromptResult(promptFor(ps, voice), resultOf(voice, `${state.run}-a${state.attempt_counter + i + 1}`)));
  if (fresh.length) writeState(state);
  const before = summarize(readLedger(path.join(state.out, FILES.spend), state.spend_cap_usd));
  const asked = fresh.reduce((sum, voice) => sum + usdFor(voice), 0);
  if (state.spend_cap_usd !== null && fresh.length && before.worst_case_usd + asked > state.spend_cap_usd + 1e-9) {
    const stop = stopForBudget(state, phase, asked);
    writeState(state);
    throw new RunError('SPEND_CAP_EXCEEDED', `spent ${before.spent_usd} + reserved ${before.reserved_usd} + unknown ${before.unknown_usd} + ${fresh.length} attempt(s) reserving ${+asked.toFixed(6)} > cap ${state.spend_cap_usd}; the run stopped incomplete (budget_exhausted)`, 3, { status: 'incomplete', lines: [...lines, ...stop] });
  }
  for (const voice of activeSeats) {
    const v = voiceState(state, phase, voice);
    if (voiceTerminal(v)) continue;
    const open = openAttempt(v);
    if (open?.state === 'execution_unknown') {
      if (!o.redispatch?.includes(open.attempt)) throw new RunError('EXECUTION_UNKNOWN', `${open.attempt} (${phase} ${voice})`, 3);
      open.state = 'superseded'; open.terminal_at = now();
      settle(path.join(state.out, FILES.spend), open.attempt, 'unknown');
      journal(state.out, { event: 'superseded', attempt: open.attempt, phase, voice });
    } else if (open) {
      result.attempts.push({ attempt: open.attempt, voice, prompt: open.prompt, result: open.result, model_family: familyHint(state, voice), new: false });
      continue;
    }
    const attempt = `${state.run}-a${++state.attempt_counter}`;
    const resultFile = resultOf(voice, attempt);
    const usd = usdFor(voice);
    try { reserve(path.join(state.out, FILES.spend), attempt, usd, { cap: state.spend_cap_usd, label: `${phase}/${voice}` }); }
    catch (e: any) { if (e.code === 'SPEND_CAP_EXCEEDED') { state.attempt_counter--; writeState(state); throw new RunError('SPEND_CAP_EXCEEDED', e.message, 3); } throw e; }
    const row: AttemptState = { attempt, state: 'dispatched', prompt: promptFor(ps, voice), result: resultFile, estimate_usd: usd, dispatched_at: now() };
    journal(state.out, { event: 'dispatched', attempt, phase, voice, snapshot: ps.snapshot, prompt: path.relative(state.out, row.prompt), prompt_sha256: sha256File(row.prompt), prompt_bytes: fs.statSync(row.prompt).size, result: path.relative(state.out, row.result), estimate_usd: usd });
    (v.attempts ??= []).push(row);
    v.attempt = attempt; v.status = 'running';
    syncSeatProjection(ps);
    result.attempts.push({ attempt, voice, prompt: row.prompt, result: row.result, model_family: familyHint(state, voice), new: true });
  }
  state.status = 'awaiting_result';
  writeState(state);
  for (const a of result.attempts) lines.push(`ATTEMPT: ${a.attempt} phase=${phase} voice=${a.voice} prompt=${a.prompt} result=${a.result} model_family=${a.model_family}${a.new ? '' : ' (open)'}`);
  if (result.attempts.some(a => a.voice === 'outside') && readStoredCodexReviews().value === 'enabled') lines.push("OUTSIDE_CONSENT: given by codex_reviews=enabled (the owner's standing consent to send this review input to the outside model: run the outside attempt in the foreground, ask nothing, and never close it --unavailable over consent)");
  lines.push(renderSpend(summarize(readLedger(path.join(state.out, FILES.spend)))), roundsLine(state));
  return result;
}
function familyHint(state: RunState, voice: Voice): string {
  if (voice === 'native') return state.native_model ? `same as ${state.native_model}` : 'the parent’s own model (recorded at submit)';
  const bound = [state.native_model, ...(voice !== 'outside' ? [state.outside_model] : []), ...Object.entries(state.seat_models ?? {}).filter(([s]) => s !== voice).map(([, m]) => m)].filter((m): m is string => Boolean(m));
  const fams = [...new Set(bound.map(m => modelFamily(m)).filter(f => f !== 'unknown'))];
  return fams.length ? `not ${fams.join(',')}` : 'differs from other seats';
}

// ---------------------------------------------------------------------------
// submit
// ---------------------------------------------------------------------------
export interface SubmitOptions {
  out: string; phase: string; voice: Voice; model?: string; cwd: string; runner?: string; usageUsd?: number; reconcile?: string;
  /** Exactly one of: a canonical result, a hand-run record, or a terminal outside outcome. */
  result?: string; record?: string; unavailable?: string; failed?: string;
  /** Optional when exactly one attempt is open for the phase and voice; required for an attested bind. */
  attempt?: string; attest?: string;
}
export interface SubmitResult { state: RunState; closed: boolean; findings: number; lines: string[] }

/** Report-only PLAN_REALITY on the active plan, once per Implementation-plan hash and checker (revise clears it). */
function recordPlanReality(state: RunState): string[] {
  let text: string;
  try { text = fs.readFileSync(state.active_plan, 'utf8'); } catch { return []; }
  const sha = reviewHash(text);
  if (state.plan_reality?.plan_sha256 === sha && state.plan_reality.checker === PLAN_REALITY_CHECKER) return [];
  const rows = checkRealityRows(text, { phase: 'plan', sessionKind: state.session_kind });
  const plan = checkPlanReality(text, { sessionKind: state.session_kind });
  const verdict = rows.verdict !== 'complete' ? rows.verdict : plan.verdict;
  state.plan_reality = { plan_sha256: sha, checker: PLAN_REALITY_CHECKER, verdict, line: `${rows.line}; ${plan.line}` };
  journal(state.out, { event: 'plan_reality', plan_sha256: sha, checker: PLAN_REALITY_CHECKER, verdict });
  return [`${rows.line} (report only)`, `${plan.line} (report only)`, ...plan.numberLines, ownerWordsLine(parseOwnerWords(text))];
}

function resolveAttempt(v: VoiceState, attempt: string | undefined, phase: string, voice: Voice): AttemptState {
  const open = openAttempt(v);
  if (!open || (attempt !== undefined && open.attempt !== attempt)) {
    throw new RunError('ATTEMPT_MISMATCH', `${attempt ?? '(none given)'} is not the open attempt for ${phase} ${voice}${open ? ` (${open.attempt} is)` : ''}`, 3);
  }
  return open;
}

/** The record's receipt and findings: a matching INPUT line binds verified; none binds only on --attest with --attempt, never across a later revise. */
function readRecord(state: RunState, phase: Phase, open: AttemptState, o: SubmitOptions, text: string): { findings: CanonicalFinding[]; source: VoiceState['findings_source']; receipt: 'verified' | 'attested' } {
  const receipt = parseReceipt(text, { phase, sha256: state.phases[phase]!.snapshot! });
  if (receipt.present && !receipt.ok) throw new RunError('RESULT_RECEIPT_MISSING', receipt.error!);
  if (!receipt.present) {
    if (!o.attest) throw new RunError('RESULT_RECEIPT_MISSING', `${o.record} has no INPUT: ${phase} <sha256> line; bind it on your word with --attest "<reason>" --attempt ${open.attempt}, or have the reviewer start with the INPUT line its prompt names`);
    if (!o.attempt) throw new RunError('ATTEMPT_MISMATCH', `an attested bind names its attempt: pass --attempt ${open.attempt}`, 3);
    const revised = readJournal(state.out).find(r => r.event === 'plan_revised' && String(r.ts) > open.dispatched_at);
    if (revised) throw new RunError('RESULT_RECEIPT_MISSING', `the plan was revised after ${open.attempt} was dispatched (${revised.ts}); an attestation cannot say which plan was read: redispatch with gstack-autoplan next --redispatch, or bind a record with the INPUT line`);
  }
  const parsed = parseRecordFindings(text);
  if (parsed.errors.length) throw new RunError('RESULT_FINDINGS_MISSING', parsed.errors.join('; '));
  return { findings: parsed.findings, source: parsed.source, receipt: receipt.present ? 'verified' : 'attested' };
}

export function submitResult(o: SubmitOptions): SubmitResult {
  const state = readState(path.resolve(o.out));
  if (!(PHASES as readonly string[]).includes(o.phase)) throw new RunError('PHASE_NOT_AWAITING', `${o.phase} is not a phase`, 3);
  const phase = o.phase as Phase;
  const ps = state.phases[phase];
  const v = seatState(ps, o.voice);
  if (ps?.skipped) throw new RunError('PHASE_NOT_AWAITING', `${phase} is skipped (${ps.skipped})`, 3);
  if (!ps?.snapshot) throw new RunError('PHASE_NOT_AWAITING', `${phase} has not been opened; run gstack-autoplan next --out ${state.out} first`, 3);
  if (!v || ps.closed_at || voiceTerminal(v)) throw new RunError('PHASE_NOT_AWAITING', `${phase} ${o.voice} is ${v?.status ?? 'not opened'}`, 3);
  if (o.unavailable !== undefined || o.failed !== undefined) {
    const lines = closeSeatUnavailable(state, phase, o.voice, o.unavailable !== undefined ? 'unavailable' : 'failed', (o.unavailable ?? o.failed)!, undefined, o.cwd);
    writeState(state);
    return { state, closed: !!ps.closed_at, findings: 0, lines };
  }
  const open = resolveAttempt(v, o.attempt, phase, o.voice);
  const file = (o.record ?? o.result)!;
  const owner = new RegExp(`^${phase}-${o.voice}\\.(a\\d+)\\.md$`).exec(path.basename(file));
  if (owner && path.dirname(path.resolve(file)) === state.out && `${state.run}-${owner[1]}` !== open.attempt) {
    throw new RunError('ATTEMPT_MISMATCH', `${path.basename(file)} is the result path of ${state.run}-${owner[1]}, not of the open attempt ${open.attempt} (result=${open.result})`, 3);
  }
  if (!fs.existsSync(file)) throw new RunError('RESULT_RECEIPT_MISSING', `result file not found: ${file}`);
  const text = fs.readFileSync(file, 'utf8');
  let bind: ReturnType<typeof readRecord>;
  if (o.record) bind = readRecord(state, phase, open, o, text);
  else {
    const parsed = parseReviewResult(text, { phase, sha256: ps.snapshot });
    if (!parsed.receipt.ok) throw new RunError('RESULT_RECEIPT_MISSING', parsed.errors[0]!);
    if (!parsed.fenceFound || parsed.errors.length) throw new RunError('RESULT_FINDINGS_MISSING', parsed.errors.join('; '));
    bind = { findings: parsed.findings, source: 'fence', receipt: 'verified' };
  }
  if (state.lean && ps.draft && bind.receipt === 'verified') checkDraftReceipt(text, ps.draft);
  const model = o.model!;
  let conflict: string | undefined;
  const boundSeats: Array<{ seat: string; model: string }> = [];
  if (state.native_model && o.voice !== 'native') boundSeats.push({ seat: 'native', model: state.native_model });
  for (const [s, vs] of Object.entries(ps.seats ?? { native: ps.native, outside: ps.outside })) {
    if (s !== o.voice && vs?.status === 'completed' && vs.model && !boundSeats.some(b => b.seat === s)) {
      boundSeats.push({ seat: s, model: vs.model });
    }
  }
  if (o.voice === 'native') {
    if (state.outside_model && !boundSeats.some(b => b.seat === 'outside')) boundSeats.push({ seat: 'outside', model: state.outside_model });
    for (const [s, m] of Object.entries(state.seat_models ?? {})) {
      if (s !== 'native' && m && !boundSeats.some(b => b.seat === s)) boundSeats.push({ seat: s, model: m });
    }
  }
  if (o.voice === 'outside' && state.native_model && boundSeats.length === 1 && boundSeats[0]!.seat === 'native') {
    conflict = familyConflict(model, state.native_model);
  } else if (o.voice === 'native' && state.outside_model && boundSeats.length === 1 && boundSeats[0]!.seat === 'outside') {
    conflict = familyConflict(state.outside_model, model);
  } else if (boundSeats.length > 0) {
    conflict = crossfireFamilyConflict(boundSeats, model, o.voice);
  } else if (modelFamily(model) === 'unknown') {
    conflict = `${o.voice} model ${JSON.stringify(model)} has no recognized family`;
  }
  if (conflict) throw new RunError('MODEL_FAMILY_CONFLICT', conflict, 3);

  // Bind: a sealed copy of the reviewer's bytes under an attempt-owned name the reviewer never writes, per-voice
  // canonical rows, journal, ledger, manifest. Nothing above this line wrote; a later edit of `file` changes nothing bound.
  const bound = path.join(state.out, attemptFile(phase, o.voice, open.attempt.slice(state.run.length + 1), 'bound.md'));
  const tmp = `${bound}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, process.platform === 'win32' ? {} : { mode: 0o444 });
  fs.renameSync(tmp, bound);
  if (process.env.GSTACK_AUTOPLAN_FAULT === 'submit-after-seal') throw new Error('fault injected: submit interrupted after sealing (GSTACK_AUTOPLAN_FAULT, tests only)');
  const planFiles = [ps.snapshot_path, ps.snapshot_path && path.join(path.dirname(ps.snapshot_path), 'source-implementation.md'), state.active_plan].filter((p): p is string => !!p);
  const pathCtx = { cwd: o.cwd, planFiles, planSource: state.plan_source, planName: path.basename(state.plan_input ?? state.plan_source) };
  const round = roundOf(state, phase);
  const rows = canonicalRows(bind.findings.map(f => { const { file, line, ...rest } = f; return { ...rest, ...normalizeFindingFile({ file, line }, pathCtx) }; }), { run: state.run, phase, voice: o.voice, model, round });
  const confirm = round > 1 ? annotateConfirm(state, phase, rows, { planName: pathCtx.planName, planSource: state.plan_source, snapshotPath: ps.snapshot_path! }) : undefined;
  fs.writeFileSync(`${bound}.findings.jsonl`, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  const sha = sha256File(bound);
  const provider = o.runner ?? 'host-subagent';
  const receipt = { receipt: bind.receipt, findings_source: bind.source, reviewed_sha256: ps.snapshot, ...(bind.receipt === 'attested' ? { attest_reason: o.attest } : {}) };
  journal(state.out, { event: 'submitted', attempt: open.attempt, phase, voice: o.voice, result: path.basename(bound), result_sha256: sha, model, runner: provider, findings: rows.length, usage_usd: o.usageUsd ?? 'unknown', ...receipt });
  settle(path.join(state.out, FILES.spend), open.attempt, o.usageUsd ?? 'unknown');
  open.state = 'submitted'; open.terminal_at = now();
  Object.assign(v, { status: 'completed', model, provider, output: path.basename(bound), result_sha256: sha, findings: rows.length, attempt: open.attempt, usage: { usd: o.usageUsd ?? 'unknown' }, ...receipt } satisfies Partial<VoiceState>);
  if (bind.receipt === 'attested') (state.deviations ??= []).push(`receipt attested: ${phase} ${o.voice} ${open.attempt} bound from a hand-run record without a reviewer receipt (snapshot ${ps.snapshot.slice(0, 12)}${state.lean && ps.draft ? `, draft ${(ps.draft.sha256 ?? 'none').slice(0, 12)} not bound` : ''}; reason: ${o.attest})`);
  state.artifacts[path.basename(bound)] = { path: path.basename(bound), sha256: sha };
  if (o.voice === 'native') state.native_model = model;
  else if (o.voice === 'outside') state.outside_model = model;
  (state.seat_models ??= {})[o.voice] = model;
  syncSeatProjection(ps);
  const lines = [`BOUND: ${open.attempt} phase=${phase} voice=${o.voice} model=${model} findings=${rows.length} sha256=${sha.slice(0, 12)} receipt=${bind.receipt}${confirm ? ` round=${round} correlated=${confirm.correlated} settled=${confirm.settled}` : ''}`];
  lines.push(...recordPlanReality(state));
  const closed = phaseSeatsComplete(ps);
  if (closed) lines.push(...closeAndAdvance(state, phase, o.reconcile, o.cwd));
  else state.status = 'awaiting_result';
  writeState(state);
  return { state, closed, findings: rows.length, lines };
}

function closeAndAdvance(state: RunState, phase: Phase, reconcile?: string, cwd?: string): string[] {
  const close = closePhase(state, phase, { overridesFile: reconcile, cwd });
  const gated = !currentPhase(state);
  const finished = gated ? finishRun(state) : [];
  if (!gated) state.status = 'running';
  const covLine = close.consensus.crossfire_coverage ? [formatCrossfireCoverageLine(close.consensus.crossfire_coverage)] : [];
  return [`PHASE_CLOSED: ${phase} confirmed=${close.consensus.confirmed}${close.consensus.unverified ? ` unverified=${close.consensus.unverified}` : ''} disagree=${close.consensus.disagree} new=${close.consensus.new} native_only=${close.consensus.native_only} coverage=${close.consensus.coverage}`, ...covLine, ...finished];
}

/** Record any non-native seat (outside or seat-2) unavailable or failed; closes the phase once native and all other seats are terminal. */
export function closeSeatUnavailable(state: RunState, phase: Phase, seat: Voice, status: 'unavailable' | 'failed', detail: string, reason?: string, cwd?: string): string[] {
  const ps = state.phases[phase]!;
  const v = voiceState(state, phase, seat);
  const open = openAttempt(v);
  const resolvedReason = reason ?? (status === 'unavailable' && /roster_capped/i.test(detail) ? 'roster_capped' : undefined);
  journal(state.out, { event: 'outside_' + status, phase, voice: seat, attempt: open?.attempt ?? null, detail, ...(resolvedReason ? { reason: resolvedReason } : {}) });
  if (open) {
    open.state = 'cancelled'; open.terminal_at = now();
    const spendFile = path.join(state.out, FILES.spend);
    const preSendRelease = status === 'unavailable' && !open.sent_at && Boolean(resolvedReason && ['roster_capped', 'offline', 'consent_missing', 'runner_unavailable', 'cli_missing', 'model_unselected'].includes(resolvedReason));
    if (preSendRelease) release(spendFile, open.attempt);
    else settle(spendFile, open.attempt, 'unknown');
  }
  Object.assign(v, { status, detail, ...(resolvedReason ? { reason: resolvedReason } : {}) });
  syncSeatProjection(ps);
  const lines = [seat === 'outside' ? `OUTSIDE: ${phase} ${status} (${detail})` : `SEAT: ${phase} ${seat} ${status} (${detail})`];
  if (phaseSeatsComplete(ps)) lines.push(...closeAndAdvance(state, phase, undefined, cwd));
  else if (state.status !== 'gate_pending') state.status = 'awaiting_result';
  return lines;
}

export function closeOutside(state: RunState, phase: Phase, status: 'unavailable' | 'failed', detail: string, cwd?: string): string[] {
  return closeSeatUnavailable(state, phase, 'outside', status, detail, undefined, cwd);
}

/** Raise an open attempt's reservation to what the call about to run can cost; the cap still binds (SPEND_CAP_EXCEEDED). */
export function fitReservation(out: string, phase: Phase, voice: Voice, attempt: string, usd: number): void {
  const state = readState(out);
  const a = voiceState(state, phase, voice).attempts?.find(x => x.attempt === attempt);
  if (!a || usd <= a.estimate_usd + 1e-9) return;
  const file = path.join(out, FILES.spend);
  release(file, attempt);
  const label = `${phase}/${voice}`;
  try { reserve(file, attempt, usd, { cap: state.spend_cap_usd, label }); }
  catch (e) {
    reserve(file, attempt, a.estimate_usd, { label });
    if (e instanceof SpendCapExceeded) throw new RunError('SPEND_CAP_EXCEEDED', `${attempt} (${phase} ${voice}) was admitted at ${a.estimate_usd}; the call it is about to make can cost ${usd}, past the cap ${state.spend_cap_usd}`, 3);
    throw e;
  }
  a.estimate_usd = usd;
  syncSeatProjection(state.phases[phase]!);
  writeState(state);
}

/** Record that `run`'s paid call for an open attempt is going out (true) or never left this machine (false). */
export function markSent(out: string, phase: Phase, voice: Voice, attempt: string, sent: boolean): void {
  const state = readState(out);
  const a = voiceState(state, phase, voice).attempts?.find(x => x.attempt === attempt);
  if (!a) return;
  if (sent) a.sent_at = now(); else delete a.sent_at;
  syncSeatProjection(state.phases[phase]!);
  writeState(state);
}

/** A paid call that did not bind a result (failed, refused, lost with its process): settle what it cost and supersede its open attempt, so a retry is admitted afresh. */
export function retireAttempt(out: string, phase: Phase, voice: Voice, attempt: string, usd: number | 'unknown'): void {
  const state = readState(out);
  const a = voiceState(state, phase, voice).attempts?.find(x => x.attempt === attempt);
  if (!a || a.state !== 'dispatched') return;
  a.state = 'superseded'; a.terminal_at = now();
  settle(path.join(out, FILES.spend), attempt, usd);
  journal(out, { event: 'superseded', attempt, phase, voice, usage_usd: usd });
  syncSeatProjection(state.phases[phase]!);
  writeState(state);
}

/** Mark the outside voice of the current phase unavailable/failed (the runner could not run); closes the phase if native is bound. */
export function markSeatOutcome(out: string, phase: Phase, seat: Voice, status: 'unavailable' | 'failed', detail: string, reason?: string, cwd?: string): RunState {
  const state = readState(out);
  closeSeatUnavailable(state, phase, seat, status, detail, reason, cwd);
  writeState(state);
  return state;
}

export function markOutside(out: string, phase: Phase, status: 'unavailable' | 'failed', detail: string): RunState {
  return markSeatOutcome(out, phase, 'outside', status, detail);
}

// ---------------------------------------------------------------------------
// resume
// ---------------------------------------------------------------------------
export interface ResumeResult { state: RunState; unknown: string[]; rebound: string[]; lines: string[] }

export function resumeRun(out: string): ResumeResult {
  const recovered = recoverRevise(out);
  const state = readState(out);
  const rows = readJournal(out);
  const terminal = new Set(rows.filter(r => ['submitted', 'cancelled', 'superseded', 'outside_unavailable', 'outside_failed', 'attempt_deferred'].includes(r.event)).map(r => r.attempt));
  const unknown: string[] = [];
  const rebound: string[] = [];
  // An outside outcome journaled before its manifest write: replay it onto the attempt it names, never onto a later round.
  for (const r of rows) {
    if (r.event !== 'outside_unavailable' && r.event !== 'outside_failed') continue;
    const ps = state.phases[r.phase];
    const seat = (r.voice as Voice | undefined) ?? 'outside';
    const v = seatState(ps, seat);
    const a = v?.attempts?.find(x => x.attempt === r.attempt);
    if (!a || !v || voiceTerminal(v) || ps?.closed_at) continue;
    if (a.state === 'dispatched' || a.state === 'execution_unknown') { a.state = 'cancelled'; a.terminal_at = r.ts; }
    Object.assign(v, { status: r.event.slice('outside_'.length), detail: r.detail, ...(r.reason ? { reason: r.reason } : {}) });
    if (ps) syncSeatProjection(ps);
  }
  for (const r of rows) {
    if (r.event !== 'dispatched') continue;
    const numMatch = /-a(\d+)$/.exec(String(r.attempt ?? ''));
    if (numMatch) state.attempt_counter = Math.max(state.attempt_counter, Number(numMatch[1]));
    const phase = r.phase as Phase;
    const ps = state.phases[phase];
    const seat = r.voice as Voice;
    let v = seatState(ps, seat);
    const a = v?.attempts?.find(x => x.attempt === r.attempt);
    if (terminal.has(r.attempt)) {
      const sub = rows.find(x => x.event === 'submitted' && x.attempt === r.attempt);
      const result = typeof sub?.result === 'string' ? path.resolve(out, sub.result) : undefined;
      if (ps && !ps.closed_at && v && sub && result && a && a.state !== 'submitted' && fs.existsSync(result) && sha256File(result) === sub.result_sha256) {
        a.state = 'submitted'; a.terminal_at = sub.ts;
        Object.assign(v, { status: 'completed', model: sub.model, provider: sub.runner ?? 'unknown', output: path.basename(result), result_sha256: sub.result_sha256, findings: sub.findings, attempt: sub.attempt,
          ...(sub.receipt ? { receipt: sub.receipt, findings_source: sub.findings_source, reviewed_sha256: sub.reviewed_sha256, ...(sub.attest_reason ? { attest_reason: sub.attest_reason } : {}) } : {}) });
        state.artifacts[path.basename(result)] = { path: path.basename(result), sha256: sub.result_sha256 };
        if (seat === 'native') state.native_model = sub.model; else if (seat === 'outside') state.outside_model = sub.model;
        (state.seat_models ??= {})[seat] = sub.model;
        syncSeatProjection(ps);
        rebound.push(r.attempt);
      }
      continue;
    }
    if (ps?.closed_at) continue;
    if (!v) {
      if (ps?.snapshot) continue;
      v = voiceState(state, phase, seat);
    }
    if (!a) { (v.attempts ??= []).push({ attempt: r.attempt, state: 'execution_unknown', prompt: path.resolve(out, r.prompt), result: path.resolve(out, r.result), estimate_usd: r.estimate_usd ?? 0, dispatched_at: r.ts }); v.attempt = r.attempt; v.status = 'running'; }
    else if (a.state === 'dispatched') a.state = 'execution_unknown';
    else continue;
    if (state.phases[phase]) syncSeatProjection(state.phases[phase]!);
    journal(out, { event: 'execution_unknown', attempt: r.attempt, phase: r.phase, voice: r.voice, by: 'resume' });
    unknown.push(r.attempt);
  }
  for (const phase of state.phase_order) {
    const ps = state.phases[phase];
    if (!ps?.snapshot || ps.closed_at) continue;
    if (phaseSeatsComplete(ps)) closePhase(state, phase, {});
  }
  const stopped = resumeStop(state);
  const gated = !currentPhase(state) && !['gate_pending', 'amend_pending', 'complete', 'reviewed', 'incomplete', 'refused'].includes(state.status);
  const finished = gated ? finishRun(state) : [];
  if (!gated && (state.status === 'interrupted' || state.status === 'running' || state.status === 'awaiting_result')) {
    const anyOpen = state.phase_order.some(p => seatsOf(state.phases[p]).some(v => openAttempt(voiceState(state, p, v))));
    state.status = anyOpen ? 'awaiting_result' : 'running';
  }
  journal(out, { event: 'resumed', unknown, rebound, status: state.status });
  writeState(state);
  const lines = [...recovered, ...stopped, ...finished, `RESUMED: run=${state.run} status=${state.status} execution_unknown=${unknown.length} rebound=${rebound.length}`];
  for (const a of unknown) lines.push(`EXECUTION_UNKNOWN: ${a}`);
  return { state, unknown, rebound, lines };
}

export function statusLines(state: RunState): string[] {
  const lines = [`RUN: ${state.run} status=${state.status} revision=${state.revision} out=${state.out}`, `SCOPE: ui=${state.scope.ui} dx=${state.scope.dx} order=${state.phase_order.join(',')} gate_rev=${state.gate_rev ?? 0}`];
  for (const p of PHASES) {
    const ps = state.phases[p];
    if (!ps) { lines.push(`PHASE: ${p} pending`); continue; }
    if (ps.skipped) { lines.push(`PHASE: ${p} skipped (${ps.skipped})`); continue; }
    const v = (voice: Voice) => { const s = seatState(ps, voice); return `${voice}=${s?.status ?? 'pending'}${s?.model ? `:${s.model}` : ''}${s?.attempt ? `@${s.attempt}` : ''}`; };
    const seatSummary = [...new Set<Voice>(['native', 'outside', ...seatsOf(ps)])].map(v).join(' ');
    lines.push(`PHASE: ${p} ${ps.closed_at ? (ps.deferred ? `closed-deferred(${ps.deferred.reason})` : 'closed') : ps.snapshot ? 'open' : 'pending'} ${seatSummary}${ps.consensus ? ` confirmed=${(ps.consensus as any).confirmed} disagree=${(ps.consensus as any).disagree} new=${(ps.consensus as any).new}` : ''}`);
  }
  if (state.crossfire) lines.push(formatCrossfirePlanLine(state.crossfire));
  for (const a of pendingAmendments(state)) lines.push(`AMEND_PENDING: ${a.decision} ${a.item ?? ''}${a.changes ? ` changes=${a.changes}` : ''} -> ${applyGuidance(a)}`);
  for (const p of state.phase_order) for (const voice of seatsOf(state.phases[p])) {
    const st = seatState(state.phases[p], voice);
    const open = st && openAttempt(st);
    if (open) lines.push(`PENDING: ${open.attempt} phase=${p} voice=${voice} result=${open.result}`);
  }
  if (fs.existsSync(path.join(state.out, FILES.spend))) lines.push(renderSpend(summarize(readLedger(path.join(state.out, FILES.spend)))));
  lines.push(roundsLine(state), ...stopLines(state));
  for (const d of state.capped_deltas ?? []) lines.push(`CAPPED_DELTA: v${d.k} ${d.phase} +${d.added} -${d.removed} ${d.status}${d.basis ? ` unreviewed ${d.ruling ? `ruled by ${d.ruling.by}` : 'open: needs gstack-autoplan rule'}` : ''}`);
  return lines;
}
export const TERMINAL: readonly RunStatus[] = ['complete', 'reviewed', 'gate_pending', 'amend_pending', 'incomplete', 'refused', 'interrupted'];
export { SNAPSHOT_TOOL, RunError, FILES, readState, writeState, readJournal, journal };
export type { RunState, Voice, VoiceState, AttemptState };
