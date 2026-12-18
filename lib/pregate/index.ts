/**
 * pregate — the cheap pre-gate (plan C8): the check registry, the two-stage
 * runner with separate clocks, the table, `pregate.json` and the publication
 * verdict. Stage 1 (mechanical preflight: regen, secrets, strays, literals,
 * …) is the two-minute promise and is timed per check; stage 2 (test
 * execution: lanes, …) has its own clock and is never folded into the first.
 * A failing check blocks; `.gstack/pregate.json` downgrades a named check to
 * warn except `secrets` and the required-lane verdicts; timeout or a missing
 * tool is `incomplete`, never `pass`. Tier 2 checks register here as they
 * land: `guards` (field wave CD1); ratchets, lint, links, hermetic, patches
 * and integrator later.
 */
import { spawnSync } from '../spawn-sync';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { isAuthoritativeForChannel, isLabOriginatedRecord, isLabSession, PROVENANCE_SPOOF_KEYS, stampToolProvenance } from '../lab-provenance';
import * as path from 'node:path';
import { ARTIFACT_SCHEMAS, checkSchema, type PregateException, type PregateFile, type PregateReceiptSubstitution, type PregateRemote, type ValidationError } from '../headless-artifacts';
import { wtreeFingerprint, type WtreeResult } from '../script-invocation';
import { resolveStateRoot } from '../state-root';
import { guardsCheck } from './checks/guards';
import { findCarry, importedTestLines, treeTwins } from '../ci-carry';
import { clearHint, fromRunProfiles, lanesCheck, parseRemoteReport, REMOTE_GATE_LANE, remoteReportProblem, treeMismatch } from './checks/lanes';
import { literalsCheck } from './checks/literals';
import { policyFloorCheck } from './checks/policy-floor';
import { regenCheck } from './checks/regen';
import { secretsCheck } from './checks/secrets';
import { straysCheck } from './checks/strays';
import { diffGuardCheck } from './checks/diff-guard';
import { timingCheck } from './checks/timing';
import { NON_DOWNGRADABLE, PREGATE_CONFIG_PATH, userPolicyAbsent } from './config';
import { sha256, withFingerprint } from './context';
import { baseBranchOf, baseMismatchFix, describeSubstitution, substituteStampOnlyTree } from './remote-receipt';
import { EXCEPTION_RECEIPT, exceptionProblem, exceptionSummary, flakyDecision, flakyRuns, parseCases, redRunChanged, type FailureDeps, type FlakyInput } from './flaky-exception';
import { buildRunCheck } from './run-check';
import { resolveBaseBranch } from '../ship-policy';
import { DEFAULT_MAX_AGE_HOURS, isAllowedReuseEvent, parseRunReceipt, parseRunRef, runChanged, runReceiptFields, skipRefusal, uncoveredFiles, verifyRun, type ApiJob, type ApiRun, type BaseMove, type RemoteGateRuns, type RunDeps, type RunEvidence, type RunProfile } from '../run-evidence';
import type { CheckDef, CheckResult, PregateContext, Stage } from './types';
import { displayNamePattern, workflowCallers } from './workflows';

export const CHECKS: readonly CheckDef[] = [regenCheck, secretsCheck, straysCheck, literalsCheck, policyFloorCheck, timingCheck, diffGuardCheck, guardsCheck, lanesCheck];
export const CHECK_IDS = CHECKS.map(c => c.id);
export const PREGATE_OUT_REL = '.gstack/tmp/pregate.json';
/** Where `--stage guards` (the pre-push housekeeping guards) writes by default, so it never replaces the full run's file. */
export const PREGATE_GUARDS_OUT_REL = '.gstack/tmp/pregate-guards.json';
/** The checks `--stage guards` runs: generated-file freshness and the repo's guards, each only for the files the diff touched. */
export const PREPUSH_CHECK_IDS = ['regen', 'guards'] as const;
export const PREGATE_TIER2 = ['ratchets', 'lint', 'links', 'hermetic', 'patches', 'integrator'] as const;

/** `guards` selects PREPUSH_CHECK_IDS (preflight checks): the pre-push run, docs/pregate.md#prepush. */
export interface RunOptions { stage: Stage | 'guards' | 'all'; only?: string[]; run?: string }

/** Apply the repo's `warn` downgrades: never `secrets`. `lanes` applies its own (a touched file with no lane, after the selected tests ran), so nothing it fails is downgraded here. */
export function applyDowngrades(ctx: PregateContext, result: CheckResult, def: CheckDef): CheckResult {
  if (result.status !== 'fail') return result;
  if (!def.downgradable || (NON_DOWNGRADABLE as readonly string[]).includes(def.id)) return result;
  if (!ctx.config.warn.includes(def.id)) return result;
  if (def.id === 'lanes') return result.code === 'PREGATE_LANE_FAILED' ? { ...result, detail: `${result.detail} (required lane; warn downgrade does not apply)` } : result;
  return { ...result, status: 'warn', detail: `${result.detail} (downgraded to warn by ${ctx.configLabel})` };
}

/**
 * The tests stage's automatic `--from-run` (GSTA-258): when the base branch declares run profiles and no run was named,
 * the newest verified CI run at HEAD's clean tree under each profile for this OS goes into `ctx.fromRun`, so the tree.json
 * files of every one of them count as passed and only the rest run (on a small machine, an all-covered selection records no remote gate
 * obligation). Returns the CI_CARRY line, or null when the base declares no profiles. Security scans, guards and the
 * preflight stage are never carried.
 */
export function autoCarry(ctx: PregateContext): string | null {
  if (ctx.fromRun || ctx.ciCarry === false || !Object.keys(ctx.config.run_profiles).length) return null;
  const none = (why: string) => `CI_CARRY: none (${why.length > 300 ? `${why.slice(0, 300)}…` : why})`;
  const tree = git(ctx.repoRoot, ['rev-parse', 'HEAD^{tree}']);
  if (!tree || ctx.wtree !== tree) return none(`dirty_tree: the working tree ${ctx.wtree.slice(0, 12)} is not HEAD's committed tree; only a clean, committed tree carries`);
  const check = buildRunCheck(ctx.repoRoot, null, ctx.allowRepoCommands, ctx.base);
  if ('error' in check) return none(`profiles_unavailable: ${check.error}`);
  const names = fromRunProfiles(ctx, check.profiles);
  if (!names.length) return none('no_profile: no base run profile for this OS covers a lane this machine runs');
  const wtree = () => { const fp = wtreeFingerprint({ cwd: ctx.repoRoot }); return 'tree' in fp ? fp.tree : null; };
  const refusals: string[] = [];
  const runs: Array<{ ref: string; profile: string }> = [];
  const receipts: string[] = [];
  for (const name of names) {
    const v = findCarry(check, { profiles: [name], head: ctx.head, tree, wtree, allowEventMismatch: true });
    if (!v.ok) { refusals.push(`${v.reason}: ${v.detail}`); continue; }
    runs.push({ ref: String(v.runs[0]!.run_id), profile: name });
    receipts.push(v.receipt);
  }
  if (!runs.length) return none(refusals.join(' | '));
  ctx.fromRun = { ref: (runs.find(r => check.gateRuns?.profiles.includes(r.profile)) ?? runs[0]!).ref, check, runs };
  return `CI_CARRY: accepted ${receipts.join(' + ')}`;
}

const git = (cwd: string, args: string[]): string | null => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? r.stdout.trim() || null : null;
};

export async function runPregate(ctx: PregateContext, o: RunOptions): Promise<PregateFile> {
  const selected = o.stage === 'guards' ? CHECKS.filter(c => (PREPUSH_CHECK_IDS as readonly string[]).includes(c.id)) : CHECKS.filter(c => (o.stage === 'all' || c.stage === o.stage) && (!o.only || o.only.includes(c.id)));
  if (selected.some(c => c.id === 'lanes')) { const line = autoCarry(ctx); if (line) ctx.progress(line); }
  const checks: CheckResult[] = [];
  const clocks: Record<Stage, number> = { preflight: 0, tests: 0 };
  for (const def of selected) {
    const started = Date.now();
    const result = applyDowngrades(ctx, await withFingerprint(ctx, def.id, def.stage, () => def.run(ctx)), def);
    clocks[def.stage] += Date.now() - started;
    checks.push({ ...result, stage: def.stage });
  }
  const tests = checks.filter(c => c.stage === 'tests');
  if (tests.length) ctx.progress(`PREGATE: tests ${verdictOf({ schema_version: 1, tree: ctx.wtree, checks: tests, requires_remote: tests.flatMap(c => c.remote ?? []) })} in ${(clocks.tests / 1000).toFixed(1)}s — ${tests.map(c => `${c.id}: ${c.detail ?? c.status}`).join('; ')}`);
  const remote: PregateRemote[] = checks.flatMap(c => c.remote ?? []).map(r => ({ ...r }));
  const file: PregateFile = {
    schema_version: 1, tree: ctx.wtree, head: ctx.head, base: `${ctx.baseRef}@${ctx.baseSha.slice(0, 12)}`, generated_at: new Date().toISOString(),
    policy: ctx.configLabel, ...(ctx.configDigest ? { policy_digest: ctx.configDigest } : {}), ...(ctx.absentUserPolicy ? { policy_user_path: ctx.absentUserPolicy } : {}), registry: ctx.registryLabel, run: o.run, scratch: ctx.scratch,
    stage1_ms: o.stage === 'tests' ? undefined : clocks.preflight, stage2_ms: o.stage === 'preflight' || o.stage === 'guards' ? undefined : clocks.tests,
    checks: checks.map(c => { const { remote: _r, logRange: _lr, unsupported: _u, unsupportedOnly: _uo, ...rest } = c; return rest; }),
    requires_remote: remote,
  };
  file.verdict = verdictOf(file);
  const gateLine = carryGate(ctx, file);
  if (gateLine) ctx.progress(gateLine);
  return file;
}

/**
 * After a verified run carried part of the tests stage, that run clears the remote gate obligation under `clear --run`'s
 * own checks (remote_gate_runs profiles, inventory coverage, skipped files). The obligation is checked as the carried
 * files plus the rest: without that, a remainder of only gate-skipped files (gstack's paid evals) is refused paid_only,
 * and the gate itself reports tests=0 for it, so nothing could ever clear it.
 */
function carryGate(ctx: PregateContext, file: PregateFile): string | null {
  const gate = file.requires_remote?.find(r => r.lane === REMOTE_GATE_LANE && !r.receipt);
  const carried = file.checks.find(c => c.id === 'lanes')?.from_run?.files;
  if (!gate || !carried?.length || !ctx.fromRun || !('inventory' in ctx.fromRun.check)) return null;
  const check = ctx.fromRun.check as RunCheck;
  if (!check.gateRuns) return null;
  const view: PregateFile = { ...file, requires_remote: file.requires_remote!.map(r => (r === gate ? { ...r, tests: [...new Set([...carried, ...r.tests])] } : r)) };
  const d = clearByRuns(view, REMOTE_GATE_LANE, [ctx.fromRun.ref], check, ctx.repoRoot, undefined, ctx.allowRepoCommands, ctx.base);
  if (!('receipt' in d)) return `CI_CARRY: ${REMOTE_GATE_LANE} stays uncleared (${d.message})`;
  clearObligation(file, REMOTE_GATE_LANE, d.receipt, 'ci-carry', d.substitution);
  return `CI_CARRY: cleared ${REMOTE_GATE_LANE} ${d.receipt}`;
}

/** `pass`, `warn`, `requires-remote`, `incomplete` or `fail`: the worst status across checks, with uncleared obligations counted. */
export function verdictOf(file: PregateFile): string {
  const statuses = new Set(file.checks.map(c => c.status));
  if (statuses.has('fail')) return 'fail';
  if (statuses.has('incomplete') || statuses.has('not_installed')) return 'incomplete';
  const uncleared = (file.requires_remote ?? []).filter(r => !r.receipt);
  if (uncleared.length) return `requires-remote (${uncleared.length} uncleared)`;
  if ((file.requires_remote ?? []).some(r => EXCEPTION_RECEIPT.test(r.receipt ?? ''))) return 'pass-with-exception';
  if (statuses.has('requires-remote')) return 'requires-remote cleared';
  if (statuses.has('warn')) return 'warn';
  return 'pass';
}

/** The table: one row per check with its stage, status, wall time and detail, then the stage clocks. */
export function renderTable(file: PregateFile, opts: { lines?: boolean } = { lines: true }): string {
  const rows = file.checks.map(c => `${c.stage === 'tests' ? 'tests    ' : 'preflight'}  ${c.id.padEnd(9)} ${c.status.padEnd(15)} ${String(c.ms ?? 0).padStart(7)} ms  ${c.detail ?? ''}${c.code && c.status !== 'pass' ? ` (${c.code})` : ''}`);
  const body = opts.lines ? file.checks.flatMap(c => (c.lines ?? []).map(l => `    ${c.id}: ${l}`).concat(c.fix && c.status !== 'pass' && c.status !== 'requires-remote' ? [`    ${c.id}: fix: ${c.fix}`] : [])) : [];
  const clocks = [
    file.stage1_ms !== undefined ? `stage 1 (mechanical preflight): ${file.stage1_ms} ms` : null,
    file.stage2_ms !== undefined ? `stage 2 (test execution): ${file.stage2_ms} ms` : null,
    file.scratch ? `scratch: ${file.scratch}` : null,
  ].filter(Boolean);
  const remote = (file.requires_remote ?? []).map(r => {
    const run = r.command ? `run ${r.command.length > 200 ? `${r.command.slice(0, 200)}… (full command in pregate.json)` : r.command}, then ` : '';
    return `requires-remote: ${r.lane} (${r.platform}) ${r.tests.length} test(s) — ${r.receipt ? `cleared by ${r.receipt}` : `uncleared; ${run}clear with ${clearHint(r.lane)}`}`;
  });
  return [
    `stage      check     status            time  detail`,
    ...rows, ...body, ...clocks, ...remote,
    `PREGATE: ${file.verdict} tree=${file.tree.slice(0, 12)} head=${(file.head ?? '').slice(0, 12)} checks=${file.checks.length} of ${CHECK_IDS.length}`,
  ].join('\n') + '\n';
}

/** Where a pregate record is mirrored by the tree it was recorded against: `<state root>/pregate/by-tree/<tree>.json`. */
export function pregateMirrorPath(tree: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateRoot(env), 'pregate', 'by-tree', `${tree}.json`);
}

/**
 * Why a by-tree pregate mirror cannot stand in for a checkout's own record,
 * or null. The mirror is keyed by tree alone, so any pregate run anywhere mints
 * one; the mirror must hold every tests-stage check (a `--only timing` or
 * preflight-only run is not evidence), be recorded against the same base, and
 * not come from `--policy-from head`.
 */
export function mirrorGap(file: PregateFile, base: string): string | null {
  const baseBranch = base.replace(/^origin\//, '');
  if (!(file.base ?? '').startsWith(`origin/${baseBranch}@`)) return `recorded against ${file.base ?? 'no base'}, not origin/${baseBranch}`;
  if (file.policy?.startsWith('head ')) return 'recorded under the unreviewed head policy';
  const missing = CHECKS.filter(c => c.stage === 'tests' && !file.checks.some(k => k.id === c.id)).map(c => c.id);
  return missing.length ? `a run without the tests stage (${missing.join(', ')})` : null;
}

/** Best-effort atomic publish of a pregate JSON payload to the shared by-tree mirror; returns true when published. */
export function mirrorPregateFile(tree: string, json: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isLabSession(env)) return false;
  if (!/^[0-9a-f]{12,128}$/.test(tree)) return false;
  try {
    const mirror = pregateMirrorPath(tree, env);
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    fs.writeFileSync(`${mirror}.${process.pid}.tmp`, json);
    fs.renameSync(`${mirror}.${process.pid}.tmp`, mirror);
    return true;
  } catch {
    return false;
  }
}

/**
 * Write the record, then mirror the same bytes under the state root by tree
 * (pregateMirrorPath), so a checkout that did not run the pregate (a lane
 * whose `--remote` run had to happen in a separate clone) can still find the
 * verdict for its tree through `gstack-ship-queue ready`. The mirror is best
 * effort: a failure to write it never fails the record.
 */
export function writePregateFile(repoRoot: string, rel: string, file: PregateFile, opts?: { mirror?: boolean; env?: NodeJS.ProcessEnv }): string {
  const env = opts?.env ?? process.env;
  const abs = path.isAbsolute(rel) ? rel : path.join(repoRoot, rel);
  if (!isLabSession(env) && !isAuthoritativeForChannel(file, env)) {
    throw new Error('refusing to write a lab-originated pregate record in a stable session');
  }
  if (isLabSession(env) && fs.existsSync(abs)) {
    const existing = readPregateFile(abs).file;
    if (existing && !isLabOriginatedRecord(existing)) {
      throw new Error(`refusing to overwrite existing stable pregate record at ${abs} from an experimental lab session`);
    }
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const errors: ValidationError[] = [];
  const plain = JSON.parse(JSON.stringify(file));
  for (const k of PROVENANCE_SPOOF_KEYS) delete plain[k];
  Object.assign(plain, stampToolProvenance(env));
  checkSchema(plain, ARTIFACT_SCHEMAS.pregate, '', errors, rel);
  if (errors.length) throw new Error(`pregate.json does not validate: ${errors.map(e => `${e.path}: ${e.message}`).join('; ')}`);
  const json = JSON.stringify(plain, null, 2) + '\n';
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, json);
    try {
      fs.renameSync(tmp, abs);
    } catch (e: any) {
      if (process.platform === 'win32' && (e?.code === 'EPERM' || e?.code === 'EBUSY')) {
        fs.writeFileSync(abs, json);
        try { fs.unlinkSync(tmp); } catch { /* best effort */ }
      } else {
        throw e;
      }
    }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw e;
  }
  if (opts?.mirror !== false) {
    mirrorPregateFile(file.tree, json, env);
  }
  return abs;
}

export function parsePregateJson(raw: string, source: string): { file: PregateFile | null; errors: ValidationError[] } {
  const errors: ValidationError[] = [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch (e: any) { return { file: null, errors: [{ code: 'ARTIFACT_INVALID_JSON', path: source, message: e.message }] }; }
  checkSchema(parsed, ARTIFACT_SCHEMAS.pregate, '', errors, source);
  return { file: errors.length ? null : (parsed as PregateFile), errors };
}

export function readPregateFile(file: string): { file: PregateFile | null; errors: ValidationError[] } {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e: any) { return { file: null, errors: [{ code: 'ARTIFACT_INVALID_JSON', path: file, message: e.message }] }; }
  return parsePregateJson(raw, file);
}

export interface Verification { ok: boolean; code?: 'PREGATE_STALE' | 'PREGATE_REMOTE_UNCLEARED' | 'PREGATE_INCOMPLETE' | 'PREGATE_ENVIRONMENT' | 'PREGATE_LANE_FAILED'; message: string; current: boolean; uncleared: PregateRemote[] }

/**
 * Publication check: the recorded tree must equal the tree now (results
 * current after final generation and stamping), no check may be fail or
 * incomplete, every requires-remote obligation needs its receipt, and the
 * record must hold every registered check (a `--only` or `--stage` run is
 * not a full pass). The
 * user-owned policy behind the run (or its absence, under the defaults) must
 * still hold, since it lives outside the tree.
 */
export function verifyPregate(repoRoot: string, file: PregateFile, treeNow: WtreeResult = wtreeFingerprint({ cwd: repoRoot }), base?: string, env: NodeJS.ProcessEnv = process.env): Verification {
  const uncleared = (file.requires_remote ?? []).filter(r => !r.receipt);
  if (!isAuthoritativeForChannel(file, env)) {
    return { ok: false, code: 'PREGATE_STALE', message: 'pregate.json was recorded in an experimental lab session and cannot certify a stable checkout; rerun gstack-pregate under stable gstack', current: false, uncleared };
  }
  const treeCurrent = 'tree' in treeNow && treeNow.tree === file.tree;
  if (!treeCurrent) return { ok: false, code: 'PREGATE_STALE', message: `pregate.json was recorded against tree ${file.tree.slice(0, 12)}; ${'tree' in treeNow ? `the tree is now ${treeNow.tree.slice(0, 12)}` : `the tree cannot be fingerprinted now (${treeNow.error})`}`, current: false, uncleared };
  const recordedBase = base === undefined ? null : baseBranchOf(file.base);
  const shipBase = base?.replace(/^origin\//, '');
  if (recordedBase && recordedBase !== shipBase) return { ok: false, code: 'PREGATE_STALE', message: `pregate.json was recorded against origin/${recordedBase}, but this ships against origin/${shipBase}; its checks and clears used origin/${recordedBase}'s policy and run profiles`, current: false, uncleared };
  const policyChange = userPolicyChange(file);
  if (policyChange) return { ok: false, code: 'PREGATE_STALE', message: policyChange, current: false, uncleared };
  const dgWaivedHead = file.checks.find(c => c.id === 'diff-guard')?.inputs?.trailers_head;
  if (dgWaivedHead) {
    const headNow = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', timeout: 10_000 }).stdout?.trim();
    if (headNow !== dgWaivedHead) return { ok: false, code: 'PREGATE_STALE', message: `diff-guard relied on a commit-trailer waiver at ${dgWaivedHead.slice(0, 12)}, but HEAD is now ${(headNow || 'unknown').slice(0, 12)}; rerun gstack-pregate`, current: false, uncleared };
  }
  const current = true;
  const failed = file.checks.filter(c => c.status === 'fail');
  if (failed.length) return { ok: false, code: 'PREGATE_LANE_FAILED', message: `${failed.length} check(s) failed: ${failed.map(c => c.id).join(', ')}`, current, uncleared };
  const incomplete = file.checks.filter(c => c.status === 'incomplete' || c.status === 'not_installed');
  // An environment cause is named apart from the diff: a lane waives it by kind, never by test name.
  const environment = incomplete.filter(c => c.cause === 'environment');
  if (environment.length === incomplete.length && environment.length) {
    const inferred = environment.filter(c => c.environment?.proof === 'output');
    const caveat = inferred.length ? `; ${inferred.map(c => c.id).join(', ')} inferred from output alone (no test was counted): confirm on another machine or with --remote before treating the diff as clear` : '';
    return { ok: false, code: 'PREGATE_ENVIRONMENT', message: `${environment.length} check(s) blocked by the environment (${[...new Set(environment.map(c => c.environment?.kind ?? 'unknown'))].join(', ')}), not by the diff: ${environment.map(c => `${c.id}: ${c.environment?.evidence ?? c.detail}`).join('; ')}${caveat}`, current, uncleared };
  }
  if (incomplete.length) return { ok: false, code: 'PREGATE_INCOMPLETE', message: `${incomplete.length} check(s) incomplete: ${incomplete.map(c => c.id).join(', ')}${environment.length ? ` (blocked by the environment: ${environment.map(c => `${c.id} ${c.environment?.kind}`).join(', ')})` : ''}`, current, uncleared };
  if (uncleared.length) return { ok: false, code: 'PREGATE_REMOTE_UNCLEARED', message: `${uncleared.length} requires-remote obligation(s) without a receipt: ${uncleared.map(r => r.lane).join(', ')}`, current, uncleared };
  // A receipt accepted from a stamp-only predecessor tree was accepted for one head tree; recorded for another, it clears nothing here.
  const misapplied = (file.requires_remote ?? []).filter(r => r.substitution && (r.substitution.accepted_for !== file.tree || !(r.receipt ?? '').includes(`tree=${r.substitution.gated_tree.slice(0, 12)} `)));
  if (misapplied.length) return { ok: false, code: 'PREGATE_REMOTE_UNCLEARED', message: `${misapplied.length} remote receipt(s) accepted for another tree or recorded against another gated tree: ${misapplied.map(r => `${r.lane} (accepted for ${r.substitution!.accepted_for.slice(0, 12)} from gated ${r.substitution!.gated_tree.slice(0, 12)}, pregate.json is ${file.tree.slice(0, 12)})`).join(', ')}; clear again`, current, uncleared: misapplied };
  // A run receipt was verified online at clear for its tree; offline it must still name this tree (or carry its substitution).
  const foreignRuns = (file.requires_remote ?? []).filter(r => { const run = parseRunReceipt(r.receipt ?? ''); return run && !r.substitution && run.tree !== file.tree.slice(0, 12); });
  if (foreignRuns.length) return { ok: false, code: 'PREGATE_REMOTE_UNCLEARED', message: `${foreignRuns.length} run receipt(s) verified for another tree: ${foreignRuns.map(r => `${r.lane} (${r.receipt})`).join(', ')}; clear again with runs on tree ${file.tree.slice(0, 12)}`, current, uncleared: foreignRuns };
  // A flaky exception was granted for one head, tree, run attempt and case list; recorded for another, or edited, it clears nothing.
  const exception = exceptionProblem(file);
  if (exception) return { ok: false, code: 'PREGATE_REMOTE_UNCLEARED', message: exception, current, uncleared: [] };
  const missing = CHECK_IDS.filter(id => !file.checks.some(c => c.id === id));
  if (missing.length) return { ok: false, code: 'PREGATE_INCOMPLETE', message: `pregate.json holds checks=${CHECK_IDS.length - missing.length} of ${CHECK_IDS.length} (missing: ${missing.join(', ')}); a --only or --stage run is not a full pass: run gstack-pregate --allow-repo-commands with neither at tree ${file.tree.slice(0, 12)}`, current, uncleared };
  const substituted = (file.requires_remote ?? []).filter(r => r.substitution).map(r => `${r.lane}: ${describeSubstitution(r.substitution!)}`);
  const excepted = exceptionSummary(file);
  return { ok: true, message: `pregate ${file.verdict} is current for tree ${file.tree.slice(0, 12)}${substituted.length ? `; ${substituted.join('; ')}` : ''}${excepted ? `; ${excepted}` : ''}`, current, uncleared };
}

/**
 * Why the user-owned policy a run recorded no longer holds, or null. Both paths come from the record, never the verifier's
 * environment: the policy file and its digest, or under the defaults the path that was looked for and absent.
 */
function userPolicyChange(file: PregateFile): string | null {
  const recorded = file.policy?.startsWith('user ') ? file.policy.slice('user '.length) : file.policy?.startsWith('head ') ? / over user (.+)$/.exec(file.policy)?.[1] ?? null : null;
  if (recorded) {
    if (!file.policy_digest) return `pregate.json names the user-owned policy ${recorded} without its digest; rerun gstack-pregate`;
    let text: string;
    try { text = fs.readFileSync(recorded, 'utf8'); } catch { return `the user-owned policy ${recorded} that pregate.json was recorded under is gone or unreadable; rerun gstack-pregate`; }
    return sha256(text) === file.policy_digest ? null : `the user-owned policy ${recorded} changed after pregate.json was recorded; rerun gstack-pregate`;
  }
  const absent = file.policy_user_path;
  if (!absent) return null;
  if (userPolicyAbsent(absent)) return null;
  let leaf: fs.Stats | undefined;
  try { leaf = fs.lstatSync(absent, { throwIfNoEntry: false }); } catch { leaf = undefined; }
  if (!leaf) return `cannot confirm ${absent} is still absent (a link on the way to it is dangling or unreadable); rerun gstack-pregate`;
  return `${absent} now holds a user-owned policy, and pregate.json was recorded under the defaults; rerun gstack-pregate`;
}

export interface ClearInput { runUrl?: string; runUrls?: string[]; bundleLane?: string; receiptPath?: string; runs?: string[]; evidence?: RunCheck; flaky?: FlakyInput; allowRepoCommands?: boolean; /** The branch whose run profiles `evidence` holds (gstack-pregate clear: the record's own); absent, origin/HEAD's. */ base?: string }
/** What a run clear needs: the base branch's run profiles, the verifier's dependencies, the clock, and the remote gate's inventory. */
export interface RunCheck { repo: string; deps: RunDeps; profiles: Record<string, RunProfile>; gateRuns: RemoteGateRuns | null; now: Date; unchanged?: (p: RunProfile, head?: string) => string | null; docsOnly?: (head: string) => boolean; dispatchable?: (p: RunProfile) => boolean; onlyBaseMoved?: (merge: string, head: string) => BaseMove; inventory: (command: string, tree: string, selected?: string[]) => string[] | { error: string }; failures?: FailureDeps }
export type ClearDecision = { receipt: string; attested: boolean; substitution?: PregateReceiptSubstitution; exception?: PregateException } | { refused: 'usage' | 'PREGATE_RECEIPT_INVALID'; message: string; fix?: string };

/**
 * What `clear` may record for one obligation. A `pregate.json/remote_gate`
 * obligation needs the gate's own report (`--receipt <file>` holding its
 * PREGATE_REMOTE: line), validated as `--remote` validates it against the
 * tested tree; a run URL is not checkable there. A report whose tree is a
 * stamp-only predecessor of pregate.json's tree in `repoRoot` (the gate ran
 * ahead of the stamp; lib/pregate/remote-receipt.ts) is accepted for this
 * tree and the substitution recorded; when any differing path is not a stamp,
 * the tree mismatch refuses as before. A `test_backend/<backend>` obligation
 * has no machine-checkable receipt, so its run URL is recorded as attested.
 * Platform lanes take a run URL or an evidence-bundle lane label. When the run
 * evidence is readable, a run URL must name a run of this repository whose
 * workflow file is the lane's own and that completed with success; a run of
 * another workflow, a red or unfinished run, an unreadable run or a URL that
 * is not an Actions run refuses (GSTA-203), and a green run is recorded as the
 * attempt URL it judged.
 *
 * `--run` (and `--run-url` on a lane the base branch profiles) goes to
 * clearByRuns, which accepts only verified Actions runs; a profiled lane
 * refuses `--bundle-lane`, and the remote gate clears by runs only when the
 * base declares remote_gate_runs. `flaky` (`--flaky-exception`) takes runs with failures the same way under an owner's
 * grant (lib/pregate/flaky-exception.ts).
 */
const expandRunRefs = (refs: readonly string[]): string[] => refs.flatMap(r => {
  const t = r.trim();
  const parts = t.split(/,(?=\s*(?:https?:\/\/|\d+(?:\s*,|\s*$)))/i).map(s => s.trim());
  return parts.length > 1 && (parts[0]!.search(/[?#]/) < 0 || /^https?:\/\//i.test(parts[1]!)) ? parts : [t];
});

/** Public-safe receipt reference for pregate.json: repo-relative inside repoRoot, basename outside (never a home directory path). */
function receiptRef(receiptPath: string, repoRoot: string): string {
  const abs = path.resolve(receiptPath);
  const rel = path.relative(path.resolve(repoRoot), abs);
  const safe = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : path.basename(abs);
  return (safe || 'receipt').replace(/\s+/g, '_');
}

export function clearDecision(file: PregateFile, lane: string, input: ClearInput, repoRoot: string): ClearDecision {
  const list = file.requires_remote ?? [];
  const target = list.find(r => r.lane === lane);
  if (!target) return { refused: 'usage', message: `no requires-remote obligation named ${lane}; obligations: ${list.map(r => r.lane).join(', ') || '(none)'}` };
  const rawRunUrls = [...(input.runUrls ?? []), ...(input.runUrl !== undefined ? [input.runUrl] : [])];
  if (input.flaky) {
    const cases = parseCases(input.flaky.cases);
    if (!Array.isArray(cases)) return cases;
    const refs = expandRunRefs([...(input.runs ?? []), ...rawRunUrls]);
    if (!refs.length) return { refused: 'usage', message: '--flaky-exception needs --run <id|url>: an exception reads GitHub Actions runs' };
    if (!input.flaky.pr) return { refused: 'usage', message: '--flaky-exception needs --pr <n>, the pull request the grant binds' };
    return clearByRuns(file, lane, refs, input.evidence, repoRoot, { ...input.flaky, cases }, input.allowRepoCommands, input.base);
  }
  const profiled = input.evidence && (lane === REMOTE_GATE_LANE ? input.evidence.gateRuns : input.evidence.profiles[lane]);
  if (input.runs?.length || (rawRunUrls.length && profiled)) return clearByRuns(file, lane, expandRunRefs([...(input.runs ?? []), ...rawRunUrls]), input.evidence, repoRoot, undefined, input.allowRepoCommands, input.base);
  if (input.bundleLane && profiled && lane !== REMOTE_GATE_LANE) return { refused: 'usage', message: `${lane} has a run profile on the base branch; clear it with --run <id|url>, which verifies the run` };
  if (target.lane === REMOTE_GATE_LANE) {
    if (!input.receiptPath) return { refused: 'usage', message: `${lane} clears only with --receipt <file> holding the remote gate's PREGATE_REMOTE: tree=… tests=… failed=… line (a run URL is not checkable); or rerun gstack-pregate --remote` };
    let text: string;
    try { text = fs.readFileSync(input.receiptPath, 'utf8'); }
    catch (e: any) { return { refused: 'PREGATE_RECEIPT_INVALID', message: `cannot read ${input.receiptPath}: ${e.message}` }; }
    const lanesRows = [...text.matchAll(/^(?:tests|preflight) +lanes +(\S+)/gm)].map(m => m[1]);
    if (/^ +lanes: +PREGATE_REMOTE: /m.test(text) && (!lanesRows.length || lanesRows.some(s => s !== 'requires-remote'))) return { refused: 'PREGATE_RECEIPT_INVALID', message: `${input.receiptPath} prints its PREGATE_REMOTE: line under a lanes check that is ${lanesRows.join(', ') || 'missing'}, not requires-remote, so the gate did not pass there; ${lane} stays uncleared` };
    const report = parseRemoteReport(text.replace(/^ +lanes: +(?=PREGATE_REMOTE: )/gm, ''));
    if (!report) return { refused: 'PREGATE_RECEIPT_INVALID', message: `${input.receiptPath} has no PREGATE_REMOTE: line; ${lane} stays uncleared` };
    const own = remoteReportProblem(report, report.tree);
    if (own) return { refused: 'PREGATE_RECEIPT_INVALID', message: `${own}; ${lane} stays uncleared` };
    const sub = treeSubstitution(file, report.tree, lane, repoRoot, input.allowRepoCommands);
    if ('refused' in sub) return sub;
    const substitution = sub.substitution;
    const problem = remoteReportProblem(report, substitution ? report.tree : file.tree);
    if (problem) return { refused: 'PREGATE_RECEIPT_INVALID', message: `${problem}; ${lane} stays uncleared` };
    const accepted = substitution ? ` accepted-for=${file.tree.slice(0, 12)} stamp-only=${substitution.files.length}` : '';
    return { receipt: `remote-gate tree=${report.tree.slice(0, 12)} tests=${report.tests}${accepted} receipt=${receiptRef(input.receiptPath, repoRoot)} sha256=${createHash('sha256').update(text).digest('hex').slice(0, 12)}`, attested: false, substitution };
  }
  if (input.receiptPath) return { refused: 'usage', message: `--receipt applies only to ${REMOTE_GATE_LANE}; clear ${lane} with --run-url <url>${target.workflow === 'test_backend' ? '' : ' or --bundle-lane <label>'}` };
  const expandedRunUrls = expandRunRefs(rawRunUrls);
  if (expandedRunUrls.length > 1) return { refused: 'usage', message: `${lane} accepts one --run-url; got ${expandedRunUrls.length}` };
  const singleRunUrl = expandedRunUrls[0];
  if (target.workflow === 'test_backend') {
    if (!singleRunUrl) return { refused: 'usage', message: `${lane} clears with --run-url <url>` };
    return { receipt: `attested:${singleRunUrl}`, attested: true };
  }
  if (singleRunUrl && input.evidence) return clearUnprofiledRunUrl(file, lane, target, singleRunUrl, input.evidence, repoRoot);
  const receipt = singleRunUrl ?? (input.bundleLane ? `bundle-lane:${input.bundleLane}` : undefined);
  if (!receipt) return { refused: 'usage', message: `${lane} clears with --run-url <url> or --bundle-lane <label>` };
  return { receipt, attested: false };
}

const DIRECT_SHADOW_EVENTS = ['push', 'workflow_dispatch'] as const;
const UNPROFILED_QUIET = ['success', 'skipped', 'neutral'];

function readRunTree(repoRoot: string, sha: string | undefined, deps: RunDeps): string | null {
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) return null;
  const local = git(repoRoot, ['rev-parse', '--verify', '--quiet', `${sha}^{tree}`]);
  if (local) return local;
  try { return deps.commitTree(sha); } catch { return null; }
}

const HTTP_404 = /\bHTTP 404\b|\b404\b.*Not Found/i;

function unprofiledStaleOrVeto(
  run: ApiRun, id: number, primaryWorkflow: string, secondaryWorkflows: string[], matchedJobs: ApiJob[],
  fileHead: string | undefined, fileTree: string, sameTreeShadow: boolean, evidence: RunCheck, repoRoot: string, at: string,
): { reason: string } | null {
  const completed = matchedJobs.map(j => j.completed_at).filter((t): t is string => !!t).sort().pop();
  const finishedAt = completed ?? run.updated_at;
  if (finishedAt !== undefined || sameTreeShadow) {
    const finished = Date.parse(finishedAt ?? '');
    if (!Number.isFinite(finished)) return { reason: `api_error — ${at} has no completion time` };
    if (evidence.now.getTime() - finished > DEFAULT_MAX_AGE_HOURS * 3600_000) {
      return { reason: `run_stale — ${at} finished ${finishedAt}, more than ${DEFAULT_MAX_AGE_HOURS} h before now` };
    }
  }
  const strictDeps: RunDeps = evidence.deps.ancestors ? evidence.deps : {
    ...evidence.deps,
    commitTree: sha => readRunTree(repoRoot, sha, evidence.deps),
    ancestors: (sha, max) => {
      const r = spawnSync('git', ['rev-list', `--max-count=${max}`, sha], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0 || r.error) throw new Error(`git rev-list failed for ${sha.slice(0, 12)}: ${(r.stderr || String(r.error ?? `exit ${r.status}`)).trim().slice(0, 200)}`);
      return (r.stdout ?? '').split('\n').filter(s => /^[0-9a-f]{40,64}$/.test(s));
    },
  };
  const twinRoots = [...new Set([fileHead, run.head_sha].filter((h): h is string => !!h && /^[0-9a-f]{40}$/.test(h)))];
  const twins: string[] = [];
  for (const rootHead of twinRoots) {
    try { twins.push(...treeTwins(strictDeps, rootHead, fileTree, true)); }
    catch (e: any) { return { reason: `api_error — reading same-tree ancestors of ${rootHead.slice(0, 12)} failed: ${String(e?.message ?? e).slice(0, 300)}` }; }
  }
  const heads = [...new Set([run.head_sha, ...(fileHead ? [fileHead] : []), ...twins].filter(h => /^[0-9a-f]{40}$/.test(h)))];
  const runAt = Date.parse(run.created_at ?? '');
  const isNewerOrUntimed = (r: ApiRun): boolean => {
    const candAt = Date.parse(r.run_started_at || r.created_at || '');
    if (!Number.isFinite(candAt) || !Number.isFinite(runAt)) return true;
    return candAt >= runAt;
  };
  const targets: Array<{ workflow: string; allow404: boolean }> = [{ workflow: primaryWorkflow, allow404: false }];
  for (const secondary of [...new Set(secondaryWorkflows)]) {
    if (secondary && secondary !== primaryWorkflow) targets.push({ workflow: secondary, allow404: true });
  }
  for (const { workflow, allow404 } of targets) {
    let seenOk = false;
    for (const head of heads) {
      let list: ApiRun[];
      try { list = evidence.deps.runsForHead(workflow, head); }
      catch (e: any) {
        const msg = String(e?.message ?? e);
        if (allow404 && !seenOk && HTTP_404.test(msg)) break;
        return { reason: `api_error — reading ${workflow} runs on ${head.slice(0, 12)} failed: ${msg.slice(0, 300)}` };
      }
      seenOk = true;
      const newer = list.filter(r =>
        !(r.id === id && r.run_attempt === run.run_attempt)
        && !(r.status === 'completed' && UNPROFILED_QUIET.includes(r.conclusion ?? ''))
        && isNewerOrUntimed(r),
      );
      if (newer.length) {
        return { reason: `newer_run_vetoes — newer run ${newer[0]!.id} of ${workflow} on ${head.slice(0, 12)} is ${newer[0]!.status === 'completed' ? newer[0]!.conclusion : newer[0]!.status}` };
      }
    }
  }
  return null;
}

function clearUnprofiledRunUrl(file: PregateFile, lane: string, target: PregateRemote, singleRunUrl: string, evidence: RunCheck, repoRoot: string): ClearDecision {
  const repo = evidence.repo;
  const invalid = (why: string, fix: string): ClearDecision => ({ refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=${why}; ${lane} stays uncleared`, fix });
  const id = parseRunRef(singleRunUrl.replace(/[?#].*$/, ''), repo);
  if (id === null) return invalid(`run_ref_invalid — ${JSON.stringify(singleRunUrl)} is not a run id or a run URL on ${repo}`, `pass the run's numeric id or https://github.com/${repo}/actions/runs/<id>`);
  let run: ApiRun | null;
  try { run = evidence.deps.run(id); }
  catch (e: any) { return invalid(`api_error — reading run ${id} failed: ${String(e?.message ?? e).slice(0, 300)}`, `check gh auth status and that gh can read ${repo}'s Actions runs, then rerun the same clear`); }
  const want = `.github/workflows/${target.workflow}`;
  const { dispatch, jobName, callers } = workflowCallers(repoRoot, file.tree, target.workflow, target.job);
  const runPath = run?.path;
  const caller = callers.find(c => runPath === `.github/workflows/${c.file}`);
  if (!run || (run.path !== want && !caller)) {
    const names = callers.map(c => c.file).join(', ');
    const dispatchable = dispatch ? [target.workflow] : callers.filter(c => c.dispatch).map(c => c.file);
    const start = dispatchable.length ? dispatchable.map(f => `gh workflow run ${f} --ref <branch>`).join(' or ')
      : callers.length ? `neither ${target.workflow} nor its callers have a workflow_dispatch trigger, so push a commit that starts ${callers.map(c => c.file).join(' or ')}`
      : `${target.workflow} has no workflow_dispatch trigger, so push a commit that starts it`;
    return invalid(`workflow_mismatch — run ${id} attempt ${run?.run_attempt ?? '?'} ran ${run?.path ?? 'an unknown workflow'}, not ${want}${callers.length ? ` or a workflow that calls it (${names})` : ''}`, `clear ${lane} with a run of its own workflow${callers.length ? ` or of a workflow that calls it (${names})` : ''}: ${start}, then gstack-pregate clear --remote ${lane} --run-url <that run's URL>`);
  }
  const runOf = caller ?? { file: target.workflow, dispatch };
  const at = `run ${id} attempt ${run.run_attempt} of ${runOf.file}`;
  const fresh = `${runOf.dispatch ? `gh workflow run ${runOf.file} --ref <branch>` : `push a commit that starts ${runOf.file}`} at ${file.head ? file.head.slice(0, 12) : 'the head'}, then gstack-pregate clear --remote ${lane} --run-url <that run's URL>`;
  if ((run.repository?.full_name ?? '').toLowerCase() !== repo.toLowerCase()) return invalid(`other_repository — ${at} belongs to ${run.repository?.full_name ?? 'an unknown repository'}, not ${repo}`, fresh);
  if ((run.head_repository?.full_name ?? '').toLowerCase() !== repo.toLowerCase()) return invalid(`fork_run — ${at} ran for ${run.head_repository?.full_name ?? 'an unknown repository'}, not ${repo}`, fresh);
  if (!isAllowedReuseEvent(run.event)) return invalid(`event_mismatch — ${at} is a ${run.event || '(missing)'} run, which never clears ${lane}`, fresh);
  const sameHead = !!file.head && run.head_sha === file.head;
  const tested = readRunTree(repoRoot, run.head_sha, evidence.deps);
  const sameTreeShadow = !sameHead && !!file.head && (DIRECT_SHADOW_EVENTS as readonly string[]).includes(run.event) && tested !== null && tested === file.tree;
  if (!sameHead && !sameTreeShadow) return invalid(`head_mismatch — ${at} ran at ${(run.head_sha ?? '').slice(0, 12)}, not pregate.json's head ${file.head ? file.head.slice(0, 12) : '(none recorded)'}, and a ${caller ? 'caller run' : 'run'} clears ${target.workflow} only at that exact head`, file.head ? fresh : `rerun gstack-pregate at the head, then ${fresh}`);
  if (caller && run.event === 'pull_request') return invalid(`merge_tested — ${at} is a pull_request run, which tested GitHub's merge of the head with its base, not the head itself`, fresh);
  if (tested !== file.tree) return invalid(`tree_mismatch — ${at} tested tree ${(tested ?? 'unreadable').slice(0, 12)} at its head, not pregate.json's tree ${file.tree.slice(0, 12)}`, `commit what pregate.json recorded, rerun gstack-pregate, then ${fresh}`);
  const green = `then gstack-pregate clear --remote ${lane} --run-url <the green run's URL>`;
  if (run.status !== 'completed') return invalid(`run_in_progress — run ${id} attempt ${run.run_attempt} is ${run.status}`, `wait for run ${id} to finish green (or rerun ${runOf.file} if it fails), ${green}`);
  if (run.conclusion !== 'success') return invalid(`run_not_success — run ${id} attempt ${run.run_attempt} concluded ${run.conclusion}`, `rerun ${runOf.file} (gh run rerun ${id}${runOf.dispatch ? `, or gh workflow run ${runOf.file} --ref <branch>` : ''}), ${green}`);
  let jobs: ApiJob[];
  try { jobs = evidence.deps.jobs(id, run.run_attempt); }
  catch (e: any) { return invalid(`api_error — reading run ${id}'s jobs failed: ${String(e?.message ?? e).slice(0, 300)}`, `check gh auth status and that gh can read ${repo}'s Actions runs, then rerun the same clear`); }
  let matchedJobs: ApiJob[];
  if (caller) {
    const named = caller.jobs.map(n => new RegExp(`^${displayNamePattern(n)}(?: \\([^)]*\\))? / ${displayNamePattern(jobName)}(?: \\([^)]*\\))?$`));
    matchedJobs = jobs.filter(j => named.some(re => re.test(j.name)));
    const runsCaller = `clear with a ${caller.file} run in which that job runs${caller.dispatch ? ` (gh workflow run ${caller.file} --ref <branch>)` : ''}, ${green}`;
    if (!matchedJobs.some(j => j.conclusion === 'success')) return invalid(`caller_job_skipped — run ${id} attempt ${run.run_attempt} of ${caller.file} has no successful job named ${caller.jobs.map(n => `"${n} / ${jobName}"`).join(' or ')}, so ${target.workflow} did not run in it`, runsCaller);
    const red = matchedJobs.find(j => j.conclusion !== 'success' && j.conclusion !== 'skipped');
    if (red) return invalid(`job_not_success — ${at}'s ${red.name} job concluded ${red.conclusion}`, runsCaller);
    const skipped = matchedJobs.find(j => j.conclusion === 'skipped');
    if (skipped) return invalid(`job_skipped — ${at}'s ${skipped.name} job was skipped; ${caller.file} clears ${lane} only when every called job passed`, runsCaller);
  } else {
    const own = jobs.filter(j => new RegExp(`^${displayNamePattern(jobName)}(?: \\([^)]*\\))?$`).test(j.name));
    matchedJobs = own;
    const runsIt = `clear with a ${target.workflow} run in which that job runs${dispatch ? ` (gh workflow run ${target.workflow} --ref <branch>)` : ''}, ${green}`;
    if (!jobName.replace(/\$\{\{.*?\}\}/g, '').trim()) return invalid(`job_missing — ${target.workflow}'s ${target.job} job is named only by an expression (${jobName}), so no job in ${at} can be matched to it`, `give the job a name with literal text, then ${runsIt}`);
    if (!own.length) return invalid(`job_missing — ${at} has no job named "${jobName}", so ${lane} did not run in it`, runsIt);
    const red = own.find(j => j.conclusion !== 'success' && j.conclusion !== 'skipped');
    if (red) return invalid(`job_not_success — ${at}'s ${red.name} job concluded ${red.conclusion}`, `rerun it (gh run rerun ${id} --failed${dispatch ? `, or gh workflow run ${target.workflow} --ref <branch>` : ''}), ${green}`);
    for (const j of own.filter(j => j.conclusion === 'skipped')) {
      if (sameTreeShadow) return invalid(`job_skipped — ${at}'s ${j.name} job was skipped; a same-tree run at another commit clears ${lane} only when every required job passed`, runsIt);
      const whys = Object.values(evidence.profiles).filter(p => p.workflow === target.workflow && p.skippable?.jobs.includes(j.name)).map(p => skipRefusal(evidence.deps, run, jobs, p, j.name, evidence.unchanged, at));
      if (!whys.includes(null)) return invalid(`job_skipped — ${whys[0] ?? `${at}'s ${j.name} job was skipped, and no run profile on the base branch names it skippable behind a gate`}`, runsIt);
    }
  }
  const secondaryWorkflows = [target.workflow, ...callers.map(c => c.file)].filter(w => w !== runOf.file);
  const staleOrVeto = unprofiledStaleOrVeto(run, id, runOf.file, secondaryWorkflows, matchedJobs, file.head, file.tree, sameTreeShadow, evidence, repoRoot, at);
  if (staleOrVeto) return invalid(staleOrVeto.reason, fresh);
  let moved: string | null;
  try { moved = runChanged(evidence.deps, id, run.run_attempt); }
  catch (e: any) { return invalid(`api_error — reading run ${id} again failed: ${String(e?.message ?? e).slice(0, 300)}`, `check gh auth status and that gh can read ${repo}'s Actions runs, then rerun the same clear`); }
  if (moved) return invalid(`run_changed — ${moved}`, `wait for run ${id} to finish green, ${green}`);
  return { receipt: `https://github.com/${repo}/actions/runs/${id}/attempts/${run.run_attempt}`, attested: false };
}

/** The stamp-only substitution that lets a receipt for `gatedTree` clear pregate.json's tree, none when the trees are equal, or the refusal. */
function treeSubstitution(file: PregateFile, gatedTree: string, lane: string, repoRoot: string, allowRepoCommands = false): { substitution?: PregateReceiptSubstitution } | Extract<ClearDecision, { refused: string }> {
  if (gatedTree === file.tree) return {};
  // The stamp rule is the ship's own base branch's policy (origin/HEAD, as regate reads it), never a branch the artifact names.
  const base = resolveBaseBranch(repoRoot);
  const recorded = baseBranchOf(file.base);
  if (recorded && recorded !== base) return { refused: 'PREGATE_RECEIPT_INVALID', message: `${treeMismatch(gatedTree, file.tree)}; pregate.json was recorded against origin/${recorded}, not this repository's base origin/${base}, so the stamp rule that would class the difference is not the base's; ${lane} stays uncleared`, fix: baseMismatchFix(repoRoot, base, recorded) };
  const s = substituteStampOnlyTree(repoRoot, base, gatedTree, file.tree, { allowRepoCommands, head: file.head });
  if ('problem' in s) return { refused: 'PREGATE_RECEIPT_INVALID', message: `${s.problem}; ${lane} stays uncleared`, fix: s.fix };
  return { substitution: s.substitution };
}

/**
 * `clear --run`: GitHub Actions runs as the obligation's evidence (lib/run-evidence.ts). The remote gate needs one
 * verified run per `remote_gate_runs` profile, all on one tree, whose tree.json file lists together cover every file
 * the gate's inventory command prints and every selected file except those its skipped command says the gate itself
 * does not run (never an inventory file); any other lane needs one verified run of the profile named after it. The run
 * tree must be pregate.json's tree or a stamp-only predecessor of it, exactly as a gate report's tree must.
 */
function clearByRuns(file: PregateFile, lane: string, refs: string[], check: RunCheck | undefined, repoRoot: string, flaky?: FlakyInput & { cases: string[] }, allowRepoCommands = false, profilesBase?: string): ClearDecision {
  if (!check) return { refused: 'usage', message: `--run needs the base branch's run_profiles; none could be read` };
  const isGate = lane === REMOTE_GATE_LANE;
  const platformLane = ['macos', 'windows'].includes((file.requires_remote ?? []).find(r => r.lane === lane)?.platform ?? '');
  const names = isGate ? check.gateRuns?.profiles ?? [] : check.profiles[lane] ? [lane] : [];
  if (!names.length) return { refused: 'usage', message: isGate ? `--run clears ${lane} only when the base branch's ${PREGATE_CONFIG_PATH} declares remote_gate_runs` : `--run clears ${lane} only when the base branch's ${PREGATE_CONFIG_PATH} declares a run_profiles entry named ${lane}` };
  if (refs.length !== names.length) return { refused: 'usage', message: `${lane} clears with exactly ${names.length} run(s), one per profile (${names.join(', ')}); got ${refs.length}` };
  const ids = refs.map(ref => parseRunRef(ref, check.repo) ?? ref);
  if (new Set(ids).size !== ids.length) return { refused: 'usage', message: `${lane} needs a different run for each profile; got ${refs.join(', ')}` };
  // The profiles are one base branch's (the record's own, for gstack-pregate clear); a pregate.json recorded against another base names another authority.
  const base = profilesBase ?? resolveBaseBranch(repoRoot);
  const recorded = baseBranchOf(file.base);
  if (recorded && recorded !== base) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=base_mismatch — pregate.json was recorded against origin/${recorded}, but run profiles come from origin/${base}; ${lane} stays uncleared`, fix: profilesBase ? `clear without --base, which reads the record's own base origin/${recorded}; or rerun gstack-pregate --base ${base}, then clear again` : baseMismatchFix(repoRoot, base, recorded) };
  let vetoHeads: string[] = file.head ? [file.head] : [];
  if (file.head && check.deps.ancestors) {
    try { vetoHeads = [...new Set([file.head, ...treeTwins(check.deps, file.head, file.tree, true)])]; }
    catch (e: any) { return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=api_error — reading same-tree ancestors of ${file.head.slice(0, 12)} failed: ${String(e?.message ?? e).slice(0, 300)}; ${lane} stays uncleared` }; }
  }
  const verdicts = new Map<string, ReturnType<typeof verifyRun>>();
  const verdict = (name: string, ref: string) => {
    const key = `${name}\0${ref}`;
    if (!verdicts.has(key)) verdicts.set(key, verifyRun(check.deps, { repo: check.repo, runRef: ref, profileName: name, profile: check.profiles[name]!, vetoHeads, now: check.now, unchanged: check.unchanged, onlyBaseMoved: check.onlyBaseMoved, gateSkipped: platformLane, allowEventMismatch: true }));
    return verdicts.get(key)!;
  };
  const missingProfile = names.find(name => !check.profiles[name]);
  if (missingProfile) return { refused: 'usage', message: `run profile ${missingProfile} is not declared` };
  // Every profile gets its own verified run; search the whole assignment so a run valid for two profiles cannot starve one.
  const assign = (i: number, used: Set<string>): RunEvidence[] | null => {
    if (i === names.length) return [];
    for (const ref of refs) {
      if (used.has(ref)) continue;
      const v = verdict(names[i]!, ref);
      if (!v.ok) continue;
      const rest = assign(i + 1, new Set([...used, ref]));
      if (rest) return [v.evidence, ...rest];
    }
    return null;
  };
  const red = flaky ? flakyRuns(lane, check, names, refs, file.head) : null;
  if (red && 'refused' in red) return red;
  const evidence = red ? red.evidence : assign(0, new Set());
  if (!evidence) {
    const failed = names.map(name => `${name}: ${refs.map(ref => { const v = verdict(name, ref); return v.ok ? `${ref} ok` : `${ref} reason=${v.reason} ${v.detail}`; }).join('; ')}`);
    return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=no_verified_run — no run per profile verifies (${failed.join(' | ')}); ${lane} stays uncleared` };
  }
  const trees = [...new Set(evidence.map(e => e.tree))];
  if (trees.length > 1) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=tree_mismatch — the runs tested different trees (${trees.map(t => t.slice(0, 12)).join(', ')}); ${lane} stays uncleared` };
  const off = red && evidence.find(e => e.head_sha !== file.head || e.tree !== file.tree);
  if (off) return { refused: 'PREGATE_RECEIPT_INVALID', message: `FLAKY_EXCEPTION: refused reason=head_mismatch — run ${off.run_id} attempt ${off.run_attempt} tested head ${off.head_sha.slice(0, 12)} tree ${off.tree.slice(0, 12)}, not pregate.json's head ${(file.head ?? '').slice(0, 12)} tree ${file.tree.slice(0, 12)}; an exception binds the exact head and tree, never a stamp-only predecessor; ${lane} stays uncleared` };
  const skippedAll = evidence.find(e => e.gate_skipped);
  if (skippedAll && !platformLane) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=gate_skipped_not_platform — run ${skippedAll.run_id} ran no tests because its gate skipped every job, and only a macOS or Windows lane clears that way, never ${lane}; ${lane} stays uncleared` };
  if (skippedAll && (skippedAll.head_sha !== file.head || skippedAll.tree !== file.tree)) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=gate_skipped_head_mismatch — run ${skippedAll.run_id} attempt ${skippedAll.run_attempt} skipped every job of ${skippedAll.profile} at head ${skippedAll.head_sha.slice(0, 12)}, not pregate.json's head ${(file.head ?? '').slice(0, 12)} tree ${file.tree.slice(0, 12)}; a run whose gate skipped every job clears only at the exact head and tree, never a stamp-only predecessor; ${lane} stays uncleared` };
  const sub = treeSubstitution(file, trees[0]!, lane, repoRoot, allowRepoCommands);
  if ('refused' in sub) return { ...sub, message: `REUSE: refused reason=tree_not_stamp_only — ${sub.message}` };
  const idle = evidence.filter(e => !e.gate_skipped && (e.tests ?? e.files.length) === 0);
  if (idle.length) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=no_tests — ${idle.map(e => `run ${e.run_id} (${e.profile})`).join(', ')} records no tests; ${lane} stays uncleared` };
  const required = new Set(file.requires_remote?.find(r => r.lane === lane)?.tests ?? []);
  let skippedCount = 0;
  if (isGate) {
    const listed = check.inventory(check.gateRuns!.inventory, file.tree);
    if ('error' in listed) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=inventory_failed — the remote gate's inventory command failed: ${listed.error}; ${lane} stays uncleared` };
    if (!listed.length) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=inventory_empty — the remote gate's inventory command listed no test files; ${lane} stays uncleared` };
    const skipCommand = check.gateRuns!.skipped;
    if (skipCommand && required.size) {
      const skipped = check.inventory(skipCommand, file.tree, [...required]);
      const noDeps = 'error' in skipped && /Cannot find (?:package|module) '/.test(skipped.error);
      if ('error' in skipped) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=skipped_failed — the remote gate's skipped command failed${noDeps ? ' because this checkout has no installed dependencies (install them, for example with bun install, then clear again)' : ''}: ${skipped.error}; ${lane} stays uncleared` };
      const inventory = new Set(listed);
      for (const f of skipped) if (!inventory.has(f) && required.delete(f)) skippedCount++;
      if (!required.size) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=paid_only — the remote gate skips every selected test file (${skippedCount}), so no selected test ran; like the gate's own tests=0 report, that never clears; ${lane} stays uncleared` };
    }
    for (const f of listed) required.add(f);
  }
  const missing = skippedAll ? [] : uncoveredFiles([...required], evidence);
  const imported = missing.length ? importedTestLines(repoRoot, missing, [...required]) : [];
  if (missing.length) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=${isGate ? 'inventory_uncovered' : 'tests_uncovered'} — ${missing.length} of the ${required.size} test file(s) ${lane} must cover appear in no run's tree.json (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''})${imported.length ? `; ${imported.join('; ')}` : ''}; ${lane} stays uncleared` };
  const granted = red ? flakyDecision(file, lane, check, red, flaky!, repoRoot) : null;
  if (granted && 'refused' in granted) return granted;
  for (const e of evidence) {
    let changed: string | null;
    try { changed = red?.red.some(r => r.evidence === e) ? redRunChanged(check.deps, e.run_id, e.run_attempt) : runChanged(check.deps, e.run_id, e.run_attempt); }
    catch (err: any) { changed = `reading run ${e.run_id} again failed: ${String(err?.message ?? err).slice(0, 200)}`; }
    if (changed) return { refused: 'PREGATE_RECEIPT_INVALID', message: `REUSE: refused reason=run_changed — ${changed}; ${lane} stays uncleared` };
  }
  const tests = evidence.reduce((n, e) => n + (e.tests ?? e.files.length), 0);
  const accepted = sub.substitution ? ` accepted-for=${file.tree.slice(0, 12)} stamp-only=${sub.substitution.files.length}` : '';
  const exception = granted?.exception;
  return { receipt: `${isGate ? 'remote-gate' : 'run'} tree=${trees[0]!.slice(0, 12)} tests=${tests}${skippedCount ? ` skipped=${skippedCount}` : ''}${skippedAll ? ` gate_skipped=${required.size}` : ''}${exception ? ` exception=${exception.grant} cases=${exception.cases.length}` : ''}${accepted} ${runReceiptFields(evidence, check.now)}`, attested: false, substitution: sub.substitution, ...(exception ? { exception } : {}) };
}

/** Record the receipt that clears one obligation (a run URL, an evidence-bundle lane label, or a remote gate report, with the stamp-only substitution when one was accepted). */
export function clearObligation(file: PregateFile, lane: string, receipt: string, by: string, substitution?: PregateReceiptSubstitution, exception?: PregateException): PregateFile {
  const list = file.requires_remote ?? [];
  const target = list.find(r => r.lane === lane);
  if (!target) throw new Error(`no requires-remote obligation named ${lane}; obligations: ${list.map(r => r.lane).join(', ') || '(none)'}`);
  target.receipt = receipt; target.cleared_by = by;
  if (substitution) target.substitution = substitution; else delete target.substitution;
  const exceptions = [...(file.exceptions ?? []).filter(e => e.lane !== lane), ...(exception ? [exception] : [])];
  if (exceptions.length) file.exceptions = exceptions; else delete file.exceptions;
  file.verdict = verdictOf(file);
  return file;
}

/**
 * A `--only` or `--stage preflight|tests` run keeps the checks it did not run from the record it replaces when that
 * record has the same head, tree, base commit, policy and registry (GST-2194), so a staged rerun neither drops an earlier
 * failure nor loses an earlier pass. Only `lanes` records requires-remote obligations, so the earlier obligations and
 * exceptions come along exactly when its `lanes` result does. Any other record keeps nothing, and verify then refuses
 * the partial record PREGATE_INCOMPLETE. Returns the PREGATE_MERGED line, or null when nothing was kept.
 */
export function mergeSameTreeChecks(prev: PregateFile | null, file: PregateFile, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!prev || !isAuthoritativeForChannel(prev, env) || prev.head !== file.head || prev.tree !== file.tree || prev.base !== file.base || prev.policy !== file.policy || prev.policy_digest !== file.policy_digest || prev.policy_user_path !== file.policy_user_path || prev.registry !== file.registry) return null;
  const ran = new Set(file.checks.map(c => c.id));
  const kept = prev.checks.filter(c => !ran.has(c.id) && CHECK_IDS.includes(c.id));
  if (!kept.length) return null;
  file.checks = [...file.checks, ...structuredClone(kept)].sort((a, b) => CHECK_IDS.indexOf(a.id) - CHECK_IDS.indexOf(b.id));
  if (kept.some(c => c.id === 'lanes')) {
    file.requires_remote = structuredClone(prev.requires_remote ?? []);
    if (prev.exceptions?.length) file.exceptions = structuredClone(prev.exceptions); else delete file.exceptions;
  }
  if (kept.some(c => c.stage === 'preflight')) file.stage1_ms ??= prev.stage1_ms;
  if (kept.some(c => c.stage === 'tests')) file.stage2_ms ??= prev.stage2_ms;
  file.verdict = verdictOf(file);
  return `PREGATE_MERGED: kept ${kept.map(c => `${c.id}=${c.status}`).join(',')} from the record at this tree ${file.tree.slice(0, 12)} and head ${(file.head ?? '').slice(0, 12)} (recorded ${prev.generated_at ?? 'earlier'}; docs/pregate.md#same-tree-checks)`;
}

/**
 * A rerun at the same tree keeps the clears its predecessor recorded (GST-1627): `gstack-ship-release accept` reruns the
 * pregate on the final tree after the lane cleared macos-named-regressions and windows-smoke from CI runs at that tree, and
 * a fresh record dropped them, so accept never passed. A receipt carries only into an uncleared obligation for the same
 * lane, platform, workflow, job and gate command whose tests the earlier one covered, at the same head, under the same policy source and base
 * branch (a base branch that moved between the runs keeps them: the policy label names the base commit, GST-1775), with its
 * flaky exception when it had one. A receipt accepted through a stamp-only substitution, or one from a run whose gate skipped every job
 * (gate_skipped=, GBRA-963), carries only while the base commit is
 * unchanged: the base's stamp rules decided it, and a moved base may have changed them. A record for another head or tree (a same-tree amend gets new clears,
 * since a receipt and its exception were vetted against the head they name), or a rerun with a failed or unfinished check (a remote gate
 * that timed out this time), keeps nothing. Returns one PREGATE_CLEAR_KEPT line per lane.
 */
export function keepSameTreeClears(prev: PregateFile | null, file: PregateFile, env: NodeJS.ProcessEnv = process.env): string[] {
  const source = (label: string | undefined) => (label ?? '').replace(/^(\S+?)@[0-9a-f]{7,40}(?=:|\s|$)/, '$1');
  if (!prev || !isAuthoritativeForChannel(prev, env) || prev.head !== file.head || prev.tree !== file.tree || source(prev.policy) !== source(file.policy) || prev.policy_digest !== file.policy_digest || baseBranchOf(prev.base) !== baseBranchOf(file.base)) return [];
  if (file.checks.some(c => c.status === 'fail' || c.status === 'incomplete' || c.status === 'not_installed')) return [];
  const kept: string[] = [];
  for (const r of file.requires_remote ?? []) {
    if (r.receipt) continue;
    const old = prev.requires_remote?.find(o => o.receipt && o.lane === r.lane && o.platform === r.platform && o.workflow === r.workflow && o.job === r.job && o.command === r.command && r.tests.every(t => o.tests.includes(t)));
    if (!old?.receipt || ((old.substitution || / gate_skipped=\d+ /.test(old.receipt)) && (prev.base !== file.base || prev.policy !== file.policy))) continue;
    clearObligation(file, r.lane, old.receipt, old.cleared_by ?? 'an earlier run at this tree', old.substitution, prev.exceptions?.find(e => e.lane === r.lane));
    kept.push(`PREGATE_CLEAR_KEPT: ${r.lane} receipt=${old.receipt} (recorded at this tree ${file.tree.slice(0, 12)}; docs/pregate.md#same-tree-clears)`);
  }
  return kept;
}
