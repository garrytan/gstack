import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import { ensureTmpExcluded } from '../restamp';
import { GENERATED_PATH, selectEntries } from '../regen';
import { wtreeFingerprint } from '../script-invocation';
import { matchesAny } from '../ship-policy';
import { testFileArgs } from '../test-paths';
import { PREGATE_CONFIG_PATH } from './config';
import { buildContext } from './context';
import { classifyEnvironment } from './environment';
import { ALWAYS_RUN_PATH, selectLanes } from './lane-selection';
import { launchRuntime } from './runtime';
import { hasCountedFailure, parseSummary } from './summary';
import { adapterFor, readFailureExcerpt, readRange, supervise } from './supervise';
import { argBudget, argChunks, planRuns } from './checks/lanes';
import { regenCheck } from './checks/regen';

export const EDIT_VERDICT_OUT_REL = '.gstack/tmp/edit-verdict.json';
export const DEFAULT_EDIT_BUDGET_S = 120;
export const EDIT_EXIT = { PASS_FOCUSED: 0, FAIL_FOCUSED: 1, USAGE_OR_PARSE_ERROR: 2, UNKNOWN_INCOMPLETE: 3, STALE_TREE: 4 } as const;
export type EditVerdictState = keyof typeof EDIT_EXIT;
export type UnknownReason = 'unmapped_files' | 'budget_exceeded' | 'deps_missing' | 'zero_tests_on_code_diff' | 'skipped_tests';
export type EditVerdictReason = 'ok' | 'docs_only' | 'guard_failed' | 'test_failed' | 'usage_error' | UnknownReason | 'tree_mutated' | 'tree_mismatch' | 'policy_unreadable';
export interface FocusedEditVerdictV1 { schema_version: 1; state: EditVerdictState; exit_code: 0 | 1 | 2 | 3 | 4; reason: EditVerdictReason; ship_gate: false; head: string; tree_sha: string; base: string; budget_s: number; elapsed_s: number; tests_ran: number; tests_selected: number; tests_failed: number; tests_skipped: number; tests_timed_out: number; unmapped: number; unmapped_files: string[]; selected_tests: string[]; guards_passed: number; guards_total: number; first_failure?: string; repro?: string }
export interface EditAdmissionOptions { currentHeadTree: string; currentWtree?: string; ciGreen?: { tree_sha: string }; targetedRun?: { tree_sha: string; passed_files: readonly string[]; failed: number; skipped?: number }; unmappedCoverage?: { tree_sha: string; file_to_tests: Record<string, readonly string[]>; passed_files: readonly string[]; failed: number; skipped?: number } }
export type AdmissionVerdict = { admitted: true; kind: 'PASS_FOCUSED' | 'TARGETED_MAPPED_BUDGET_GREEN' | 'EXPLICIT_COVERAGE_GREEN' | 'CI_GREEN'; exit_code: 0 } | { admitted: false; kind: 'STALE_TREE' | 'FAIL_FOCUSED' | 'UNKNOWN_INCOMPLETE'; reason: string; exit_code: 1 | 3 | 4 };
export interface RunEditCheckOptions { repoRoot: string; base: string; budgetS?: number; outFile?: string; env?: NodeJS.ProcessEnv; cores?: number }

const quote = (f: string) => `'${f.replace(/'/g, `'\\''`)}'`;
const cleanLine = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim().slice(0, 200);
const failLine = (log: string, s: number, e: number, out: string, exit: number | null) => cleanLine(readFailureExcerpt(log, s, e, 1)[0] ?? out.trim().split(/\r?\n/).find(Boolean) ?? `exit ${exit}`);
const gitHeadTree = (cwd: string, env?: NodeJS.ProcessEnv) => { const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], { cwd, env, encoding: 'utf8', timeout: 15_000 }); return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null; };
const writeVerdict = (outFile: string, v: FocusedEditVerdictV1) => { fs.mkdirSync(path.dirname(outFile), { recursive: true }); fs.writeFileSync(outFile, JSON.stringify(v, null, 2) + '\n'); return v; };
const isMissingDep = (outcome: string, exit: number | null, out: string) => outcome === 'spawn-failed' || exit === 127 || classifyEnvironment(out, exit)?.kind === 'missing-binary';
export const formatEditVerdictLine = (v: FocusedEditVerdictV1) => `EDIT_VERDICT: ${v.state} reason=${v.reason} tree=${v.tree_sha.slice(0, 12)} elapsed_s=${v.elapsed_s} tests=${v.tests_ran}/${v.tests_selected} unmapped=${v.unmapped} guards=${v.guards_passed}/${v.guards_total} ship_gate=no`;
export const makeEditVerdict = (state: EditVerdictState, reason: EditVerdictReason, p: Partial<FocusedEditVerdictV1> = {}): FocusedEditVerdictV1 => ({
  schema_version: 1, state, exit_code: EDIT_EXIT[state], reason, ship_gate: false, head: p.head ?? 'unknown', tree_sha: p.tree_sha ?? 'unknown', base: p.base ?? 'unknown', budget_s: p.budget_s ?? DEFAULT_EDIT_BUDGET_S, elapsed_s: p.elapsed_s ?? 0,
  tests_ran: p.tests_ran ?? 0, tests_selected: p.tests_selected ?? 0, tests_failed: p.tests_failed ?? 0, tests_skipped: p.tests_skipped ?? 0, tests_timed_out: p.tests_timed_out ?? 0, unmapped: p.unmapped ?? 0,
  unmapped_files: p.unmapped_files ?? [], selected_tests: p.selected_tests ?? [], guards_passed: p.guards_passed ?? 0, guards_total: p.guards_total ?? 0, ...(p.first_failure ? { first_failure: p.first_failure } : {}), ...(p.repro ? { repro: p.repro } : {}),
});
export function isForbiddenOutPath(repoRoot: string, outFile: string): boolean {
  const canon = (p: string) => { const a = path.resolve(p); try { return path.join(fs.realpathSync.native(path.dirname(a)), path.basename(a)); } catch { return a; } };
  return ['.gstack/tmp/pregate.json', '.gstack/tmp/pregate.lab.json', '.gstack/tmp/pregate-guards.json'].some(rel => canon(outFile) === canon(path.join(repoRoot, rel)));
}
export function evaluateEditAdmission(v: FocusedEditVerdictV1, opts: EditAdmissionOptions): AdmissionVerdict {
  if (!opts.currentHeadTree || (opts.currentWtree !== undefined && opts.currentWtree !== opts.currentHeadTree)) return { admitted: false, kind: 'STALE_TREE', reason: 'tree_mismatch', exit_code: 4 };
  if (opts.ciGreen?.tree_sha === opts.currentHeadTree) return { admitted: true, kind: 'CI_GREEN', exit_code: 0 };
  if (v.tree_sha !== opts.currentHeadTree) return { admitted: false, kind: 'STALE_TREE', reason: 'tree_mismatch', exit_code: 4 };
  if (v.state === 'PASS_FOCUSED' && v.exit_code === 0 && v.ship_gate === false && v.unmapped === 0 && !v.unmapped_files.length && !v.tests_failed && !v.tests_skipped && !v.tests_timed_out && v.tests_ran >= v.tests_selected && v.guards_passed === v.guards_total && (v.reason === 'docs_only' || v.tests_ran >= 1)) return { admitted: true, kind: 'PASS_FOCUSED', exit_code: 0 };
  if (v.state === 'FAIL_FOCUSED' || v.state === 'STALE_TREE') return { admitted: false, kind: v.state, reason: v.reason, exit_code: EDIT_EXIT[v.state] };
  const tr = opts.targetedRun, uc = opts.unmappedCoverage, guardsOk = v.guards_passed === v.guards_total && v.tests_failed === 0;
  if (v.state === 'UNKNOWN_INCOMPLETE' && guardsOk && v.reason === 'budget_exceeded' && v.unmapped === 0 && !v.unmapped_files.length && v.selected_tests.length > 0 && tr && tr.tree_sha === opts.currentHeadTree && tr.failed === 0 && !(tr.skipped ?? 0) && v.selected_tests.every(f => tr.passed_files.includes(f))) return { admitted: true, kind: 'TARGETED_MAPPED_BUDGET_GREEN', exit_code: 0 };
  if (v.state === 'UNKNOWN_INCOMPLETE' && guardsOk && (v.reason === 'unmapped_files' || v.unmapped > 0) && uc && uc.tree_sha === opts.currentHeadTree && uc.failed === 0 && !(uc.skipped ?? 0) && v.unmapped_files.length > 0 && v.unmapped_files.length === v.unmapped && v.unmapped_files.every(f => (uc.file_to_tests[f]?.length ?? 0) > 0 && uc.file_to_tests[f]!.every(t => uc.passed_files.includes(t))) && v.selected_tests.every(t => uc.passed_files.includes(t))) return { admitted: true, kind: 'EXPLICIT_COVERAGE_GREEN', exit_code: 0 };
  return { admitted: false, kind: 'UNKNOWN_INCOMPLETE', reason: v.reason, exit_code: 3 };
}
export function verifyEditVerdict(repoRoot: string, outFile = path.join(repoRoot, EDIT_VERDICT_OUT_REL), env: NodeJS.ProcessEnv = process.env): FocusedEditVerdictV1 {
  const headTree = gitHeadTree(repoRoot, env), wtree = wtreeFingerprint({ cwd: repoRoot, env });
  if (!headTree || 'error' in wtree) return makeEditVerdict('STALE_TREE', 'policy_unreadable');
  let parsed: FocusedEditVerdictV1 | null = null;
  try { parsed = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch { parsed = null; }
  if (!parsed || parsed.schema_version !== 1 || typeof parsed.tree_sha !== 'string' || !Array.isArray(parsed.unmapped_files) || !Array.isArray(parsed.selected_tests)) return makeEditVerdict('STALE_TREE', 'tree_mismatch', { tree_sha: wtree.tree });
  const res = evaluateEditAdmission(parsed, { currentHeadTree: headTree, currentWtree: wtree.tree });
  return res.admitted ? { ...parsed, ship_gate: false, exit_code: 0 } : { ...parsed, state: res.kind, exit_code: res.exit_code, reason: res.kind === 'STALE_TREE' ? 'tree_mismatch' : parsed.reason, ship_gate: false };
}
export async function runEditCheck(opts: RunEditCheckOptions): Promise<FocusedEditVerdictV1> {
  const started = Date.now(), budgetS = opts.budgetS ?? DEFAULT_EDIT_BUDGET_S, budgetMs = budgetS * 1000, deadline = started + budgetMs;
  const env = opts.env ?? process.env, outFile = opts.outFile ? path.resolve(opts.outFile) : path.join(opts.repoRoot, EDIT_VERDICT_OUT_REL);
  if (isForbiddenOutPath(opts.repoRoot, outFile)) return makeEditVerdict('USAGE_OR_PARSE_ERROR', 'usage_error', { budget_s: budgetS });
  ensureTmpExcluded(opts.repoRoot);
  const headTree = gitHeadTree(opts.repoRoot, env), elapsed = () => Math.round((Date.now() - started) / 100) / 10;
  const loaded = buildContext({ repoRoot: opts.repoRoot, base: opts.base, policyFrom: 'base', allowRepoCommands: true, timeoutMs: budgetMs, stallTimeoutMs: 0, env, cores: opts.cores, testBackend: 'local', progress: () => {} });
  if ('refused' in loaded || !headTree) return writeVerdict(outFile, makeEditVerdict('STALE_TREE', 'policy_unreadable', { base: opts.base, budget_s: budgetS, elapsed_s: elapsed(), tree_sha: headTree ?? 'unknown' }));
  const ctx = loaded.ctx, baseLabel = `${ctx.baseRef}@${ctx.baseSha.slice(0, 12)}`;
  if (ctx.wtree !== headTree) return writeVerdict(outFile, makeEditVerdict('STALE_TREE', 'tree_mismatch', { head: ctx.head, tree_sha: ctx.wtree, base: baseLabel, budget_s: budgetS, elapsed_s: elapsed() }));
  const sel = selectLanes(ctx), touchedPaths = ctx.touched.flatMap(t => (t.renamedFrom ? [t.path, t.renamedFrom] : [t.path]));
  const guards = ctx.config.guards.filter(g => touchedPaths.some(f => matchesAny(g.when, f))), regenTouched = selectEntries(ctx.registry, touchedPaths).length > 0;
  const guardsTotal = guards.length + (regenTouched ? 1 : 0), log = path.join(ctx.scratch, 'edit-check.log');
  fs.writeFileSync(log, '', { mode: 0o600 });
  const rt = launchRuntime(ctx.repoRoot, ctx.env), runEnv = { ...rt.env, CI: rt.env.CI ?? '1' };
  let guardsPassed = 0, testsRan = 0, casesExecuted = 0, testsFailed = 0, testsSkipped = 0, testsTimedOut = 0, guardFailed = false, depsMissing = Boolean(rt.refusal), budgetExceeded = false, zeroRun = false, firstFailure: string | undefined, repro: string | undefined;
  for (const g of guards) {
    if (depsMissing || guardFailed || budgetExceeded || Date.now() >= deadline) { if (!depsMissing && !guardFailed && Date.now() >= deadline) budgetExceeded = true; break; }
    const r = await supervise({ command: g.command, cwd: ctx.repoRoot, env: runEnv, log, deadline: g.timeout_s ? Math.min(deadline, Date.now() + g.timeout_s * 1000) : deadline, stallMs: 0, graceMs: 1_000, label: `guard ${g.id}`, progress: () => {} });
    const out = readRange(log, r.start, r.end);
    if (r.outcome === 'timeout' || r.outcome === 'stalled') { budgetExceeded = true; break; }
    if (isMissingDep(r.outcome, r.exit, out)) { depsMissing = true; break; }
    if (r.exit !== 0) { guardFailed = true; firstFailure = `guard ${g.id}: ${failLine(log, r.start, r.end, out, r.exit)}`; repro = g.command; break; }
    guardsPassed += 1;
  }
  if (!depsMissing && !guardFailed && !budgetExceeded && regenTouched) {
    const rr = Date.now() >= deadline ? null : await regenCheck.run({ ...ctx, env: runEnv, timeoutMs: Math.max(1_000, deadline - Date.now()) }), rd = rr?.detail ?? '';
    if (!rr || (rr.status === 'incomplete' && (Date.now() >= deadline || /timed?\s*out/i.test(rd)))) budgetExceeded = true;
    else if (rr.code === 'REGEN_DEPS_MISSING') depsMissing = true;
    else if (rr.status !== 'pass') { guardFailed = true; firstFailure = `guard regen: ${cleanLine(rd || 'stale generated output')}`; repro = rr.fix ?? 'gstack-regen --check'; }
    else guardsPassed += 1;
  }
  if (!depsMissing && !guardFailed && !budgetExceeded && sel.localTests.length > 0) {
    const plan = planRuns(ctx, sel.localTests), counter = { done: 0, total: sel.localTests.length };
    if (plan.missing.length) depsMissing = true;
    else if (plan.unclaimed.length) zeroRun = true;
    else for (const item of plan.groups.flatMap(g => { const s = g.files.filter(f => matchesAny(ctx.config.serial_patterns, g.cwd ? `${g.cwd}/${f}` : f)), u = g.files.filter(f => !s.includes(f)); return [...(u.length ? [u] : []), ...s.map(f => [f])].flatMap(b => { let at = 0; return argChunks(testFileArgs(g.runner, b), argBudget(g.runner, runEnv)).map(chunk => ({ g, chunk, part: b.slice(at, at += chunk.length) })); }); })) {
      if (Date.now() >= deadline) { budgetExceeded = true; testsTimedOut += sel.localTests.length - testsRan; break; }
      const before = counter.done, runCmd = item.g.runner.replace('{files}', () => item.chunk.map(quote).join(' '));
      const r = await supervise({ command: runCmd, cwd: path.join(ctx.repoRoot, item.g.cwd), env: runEnv, log, deadline, stallMs: 0, graceMs: 1_000, label: 'edit-check', files: item.part, adapter: adapterFor(item.g.runner), counter, progress: () => {} });
      const out = readRange(log, r.start, r.end), summary = parseSummary(out, item.g.runner);
      if (r.outcome === 'timeout' || r.outcome === 'stalled') { const doneNow = Math.min(item.part.length - 1, Math.max(0, counter.done - before - 1)); testsRan += doneNow; testsTimedOut += item.part.length - doneNow; budgetExceeded = true; break; }
      if (isMissingDep(r.outcome, r.exit, out) && !summary.executed) { depsMissing = true; break; }
      testsSkipped += summary.skipped ?? 0;
      if (r.exit !== 0 || hasCountedFailure(summary)) { testsFailed += Math.max(1, summary.failed ?? 0); firstFailure = failLine(log, r.start, r.end, out, r.exit); repro = item.g.cwd ? `(cd ${quote(item.g.cwd)} && ${runCmd})` : runCmd; break; }
      if (summary.executed && summary.executed > 0) { testsRan += item.part.length; casesExecuted += summary.executed; } else zeroRun = true;
    }
  }
  const afterW = wtreeFingerprint({ cwd: opts.repoRoot, env }), afterHead = gitHeadTree(opts.repoRoot, env), overBudget = budgetExceeded || testsTimedOut > 0 || guardsPassed < guardsTotal || Date.now() - started > budgetMs;
  const c = { head: ctx.head, tree_sha: ctx.wtree, base: baseLabel, budget_s: budgetS, elapsed_s: elapsed(), tests_ran: testsRan, tests_selected: sel.localTests.length, tests_failed: testsFailed, tests_skipped: testsSkipped, tests_timed_out: testsTimedOut, unmapped: sel.noLane.length, unmapped_files: sel.noLane, selected_tests: sel.localTests, guards_passed: guardsPassed, guards_total: guardsTotal, first_failure: firstFailure, repro };
  const nonCode = new Set([...sel.emptyLane, ...sel.inert, ...sel.stampOnly, ...sel.removed.map(r => r.file), PREGATE_CONFIG_PATH, GENERATED_PATH, ALWAYS_RUN_PATH]);
  const hasCodeDiff = ctx.touched.some(t => !nonCode.has(t.path));
  const [state, reason]: [EditVerdictState, EditVerdictReason] = ('error' in afterW || afterW.tree !== ctx.wtree) ? ['STALE_TREE', 'tree_mutated'] : (!afterHead || afterW.tree !== afterHead) ? ['STALE_TREE', 'tree_mismatch'] : (guardFailed || testsFailed > 0) ? ['FAIL_FOCUSED', guardFailed ? 'guard_failed' : 'test_failed'] : depsMissing ? ['UNKNOWN_INCOMPLETE', 'deps_missing'] : sel.noLane.length > 0 ? ['UNKNOWN_INCOMPLETE', 'unmapped_files'] : overBudget ? ['UNKNOWN_INCOMPLETE', 'budget_exceeded'] : (zeroRun || (hasCodeDiff && (!casesExecuted || !testsRan)) || testsRan < sel.localTests.length) ? ['UNKNOWN_INCOMPLETE', 'zero_tests_on_code_diff'] : testsSkipped > 0 ? ['UNKNOWN_INCOMPLETE', 'skipped_tests'] : ['PASS_FOCUSED', hasCodeDiff ? 'ok' : 'docs_only'];
  return writeVerdict(outFile, makeEditVerdict(state, reason, c));
}
