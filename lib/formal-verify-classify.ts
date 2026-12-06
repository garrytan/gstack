/**
 * Deterministic backend outcome classifiers and bounded counterexample extractors
 * for TLC, Lean 4, Z3, Kani, and custom adapters.
 * Zero external dependencies (Node/Bun builtins only).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  MAX_EXCERPT_CHARS,
  type CounterexampleReport,
  type ExecOutcome,
  type FormalToolName,
  type RunVerdict,
  type VacuityReport,
  type VacuityViolation,
  type VerificationStats,
} from './formal-verify-types';
import {
  checkKaniStaticVacuity,
  checkLeanStaticVacuity,
  checkZ3StaticVacuity,
  countZ3CheckSats,
  planLeanAxiomProbe,
  planZ3AssumptionProbes,
  scanLeanDeclarations,
} from './formal-verify-vacuity';

export interface ClassificationResult {
  verdict: RunVerdict;
  reasonCode: string | null;
  vacuity: VacuityReport;
  stats: VerificationStats | null;
  counterexample: CounterexampleReport;
  outputExcerpt: string;
  customToolVersion?: string | null;
}

export interface Z3AssumptionProbe {
  ran: boolean;
  status: 'consistent' | 'contradictory' | 'inconclusive';
}

const STANDARD_LEAN_AXIOMS = new Set(['propext', 'Classical.choice', 'Quot.sound']);
const VALID_VERDICTS = new Set<RunVerdict>(['PROVED', 'COUNTEREXAMPLE', 'TIMEOUT', 'TOOL_ERROR', 'UNAVAILABLE']);
const LEAN_ERROR_DIAG_RE = /^[^\r\n]+:\d+:\d+:\s*error:/im;

export function boundText(text: string, maxChars: number = MAX_EXCERPT_CHARS): { text: string; truncated: boolean } {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= maxChars) return { text: normalized, truncated: false };
  return { text: normalized.slice(0, maxChars).trimEnd() + '\n... [truncated]', truncated: true };
}

export function combineOutput(exec: ExecOutcome): string {
  return [exec.stdout.trim(), exec.stderr.trim()].filter(Boolean).join('\n');
}

function noCounterexample(): CounterexampleReport {
  return { present: false, summary: null, truncated: false };
}

function makeCounterexample(raw: string): CounterexampleReport {
  const b = boundText(raw);
  return { present: true, summary: b.text || '(no counterexample output captured)', truncated: b.truncated };
}

function timeoutResult(excerpt: string, assumption?: 'skipped'): ClassificationResult {
  return {
    verdict: 'TIMEOUT',
    reasonCode: 'TIMEOUT',
    vacuity: assumption ? { passed: false, violations: [], assumption_consistency: assumption } : { passed: false, violations: [] },
    stats: null,
    counterexample: noCounterexample(),
    outputExcerpt: excerpt,
  };
}

function incompleteExecResult(exec: ExecOutcome, excerpt: string, assumption?: 'skipped'): ClassificationResult | null {
  if (exec.timedOut) return timeoutResult(excerpt, assumption);
  if (exec.spawnError !== null) {
    const reasonCode = exec.spawnError.includes('SPAWN_OUTPUT_INCOMPLETE') ? 'SPAWN_OUTPUT_INCOMPLETE' : 'SPAWN_ERROR';
    const detail = exec.spawnError + (excerpt ? `\n${excerpt}` : '');
    return {
      verdict: 'TOOL_ERROR',
      reasonCode,
      vacuity: assumption ? { passed: false, violations: [], assumption_consistency: assumption } : { passed: false, violations: [] },
      stats: null,
      counterexample: noCounterexample(),
      outputExcerpt: boundText(detail).text,
    };
  }
  if (exec.signal !== null && exec.exitCode === null) {
    return {
      verdict: 'TOOL_ERROR',
      reasonCode: 'SIGNAL_TERMINATED',
      vacuity: assumption ? { passed: false, violations: [], assumption_consistency: assumption } : { passed: false, violations: [] },
      stats: null,
      counterexample: noCounterexample(),
      outputExcerpt: excerpt || `verifier terminated by signal ${exec.signal}`,
    };
  }
  return null;
}

function parseIntComma(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.replaceAll(',', ''));
  return Number.isFinite(n) ? n : undefined;
}

function parseTlcSummaryStats(text: string): VerificationStats | null {
  const stateMatches = [...text.matchAll(/^\s*([\d,]+)\s+states generated,\s+([\d,]+)\s+distinct states found(?:,\s+([\d,]+)\s+states left on queue)?/gim)];
  const lastStates = stateMatches.length > 0 ? stateMatches[stateMatches.length - 1] : undefined;
  const depthMatches = [...text.matchAll(/depth of the complete state graph search is\s+([\d,]+)/gi)];
  const lastDepth = depthMatches.length > 0 ? depthMatches[depthMatches.length - 1] : undefined;
  if (!lastStates && !lastDepth) return null;
  return {
    states_generated: parseIntComma(lastStates?.[1]),
    distinct_states: parseIntComma(lastStates?.[2]),
    states_left: parseIntComma(lastStates?.[3]),
    depth: parseIntComma(lastDepth?.[1]),
  };
}

export function classifyTlc(exec: ExecOutcome): ClassificationResult {
  const combined = combineOutput(exec);
  const excerpt = boundText(combined).text;
  const incomplete = incompleteExecResult(exec, excerpt);
  if (incomplete) return incomplete;

  const stats = parseTlcSummaryStats(combined);
  const hasViolationMsg = /Error:\s*(?:Invariant|Temporal properties|Deadlock|Action property|Behavior up to this point|Property|The first argument of Assert evaluated to FALSE)/i.test(combined);
  const isViolationExit = exec.exitCode !== null && [11, 12, 13, 14].includes(exec.exitCode);
  if (exec.exitCode !== 0 && ((exec.exitCode === 10 && !hasViolationMsg) || (/Error:\s*Assumption\b[^\r\n]*\bis false/i.test(combined) && !isViolationExit))) {
    return {
      verdict: 'TOOL_ERROR',
      reasonCode: 'TLC_ASSUMPTION_FAILED',
      vacuity: { passed: false, violations: [] },
      stats,
      counterexample: noCounterexample(),
      outputExcerpt: excerpt,
    };
  }

  const isCounterexample = isViolationExit || (exec.exitCode !== 0 && hasViolationMsg);
  if (isCounterexample) {
    const errIdx = combined.search(/Error:\s*(?:Invariant|Temporal properties|Deadlock|Action property|Behavior up to this point|Property|The first argument of Assert evaluated to FALSE)|^State 1:/im);
    return {
      verdict: 'COUNTEREXAMPLE',
      reasonCode: 'TLC_VIOLATION',
      vacuity: { passed: true, violations: [] },
      stats,
      counterexample: makeCounterexample(errIdx >= 0 ? combined.slice(errIdx) : combined),
      outputExcerpt: excerpt,
    };
  }

  const completionMatches = [...combined.matchAll(/^\s*Model checking completed\.\s*No error has been found\./gim)];
  const lastCompletion = completionMatches.length > 0 ? completionMatches[completionMatches.length - 1] : undefined;
  if (exec.exitCode === 0 && lastCompletion && lastCompletion.index !== undefined) {
    const afterCompletion = combined.slice(lastCompletion.index + lastCompletion[0].length);
    const summaryStats = parseTlcSummaryStats(afterCompletion);
    const violations: VacuityViolation[] = [];
    if (summaryStats?.states_generated === undefined || summaryStats?.distinct_states === undefined) {
      violations.push({
        code: 'TLC_MISSING_STATE_COUNTS',
        message: 'TLC reported completion without parseable post-summary state counts; refusing to certify PROVED',
      });
    } else {
      if (summaryStats.states_generated === 0) {
        violations.push({ code: 'TLC_ZERO_STATES_GENERATED', message: 'TLC generated 0 states; Init predicate is likely unsatisfiable (vacuous pass)' });
      }
      if (summaryStats.distinct_states === 0) {
        violations.push({ code: 'TLC_ZERO_DISTINCT_STATES', message: 'TLC explored 0 distinct states; invariants were never exercised (vacuous pass)' });
      }
    }
    if (/Finished computing initial states:\s*0\s+distinct\s+state/i.test(combined) && !violations.some((v) => v.code === 'TLC_ZERO_DISTINCT_STATES')) {
      violations.push({ code: 'TLC_ZERO_DISTINCT_STATES', message: 'TLC computed 0 distinct initial states; Init predicate is unsatisfiable' });
    }
    if (violations.length > 0) {
      return { verdict: 'TOOL_ERROR', reasonCode: 'VACUOUS_PROOF_REJECTED', vacuity: { passed: false, violations }, stats: summaryStats ?? stats, counterexample: noCounterexample(), outputExcerpt: excerpt };
    }
    return { verdict: 'PROVED', reasonCode: null, vacuity: { passed: true, violations: [] }, stats: summaryStats, counterexample: noCounterexample(), outputExcerpt: excerpt };
  }

  return {
    verdict: 'TOOL_ERROR',
    reasonCode: exec.spawnError ? 'SPAWN_ERROR' : 'TLC_ERROR',
    vacuity: { passed: false, violations: [] },
    stats,
    counterexample: noCounterexample(),
    outputExcerpt: excerpt,
  };
}

function collectLeanOutputAxiomViolations(
  text: string,
  allowedAxioms: ReadonlySet<string>,
  violations: VacuityViolation[],
): void {
  if (/(?:declaration\s+)?uses\s+'sorry'/i.test(text) && !violations.some((v) => v.code === 'LEAN_SORRY' || v.code === 'LEAN_SORRY_WARNING')) {
    violations.push({ code: 'LEAN_SORRY_WARNING', message: "Lean compiler reported declaration uses 'sorry'" });
  }
  for (const m of text.matchAll(/depends on axioms:\s*\[([^\]]+)\]/gi)) {
    for (const ax of m[1]!.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!STANDARD_LEAN_AXIOMS.has(ax) && !allowedAxioms.has(ax)) {
        if (!violations.some((v) => v.code === 'LEAN_UNALLOWLISTED_AXIOM' && v.detail === ax)) {
          violations.push({
            code: 'LEAN_UNALLOWLISTED_AXIOM',
            detail: ax,
            message: `Lean proof depends on unallowlisted axiom '${ax}'`,
          });
        }
      }
    }
  }
}

export interface LeanAxiomProbeResult {
  ran: boolean;
  ok: boolean;
  output: string;
  error?: string;
}

function missingLeanAxiomReports(output: string, targets: readonly string[]): string[] {
  const reported = new Set<string>();
  for (const m of output.matchAll(/^\s*(?:(?:[A-Za-z]:[\\/])?[^\r\n:]+:\d+:\d+:\s*info:\s*)?(?:'(.+?)'|(\S+))\s+(?:depends on axioms:\s*\[[^\]]*\]|does not depend on any axioms\b)/gim)) {
    const name = (m[1] ?? m[2] ?? '').replace(/^_root_\./, '');
    if (name) reported.add(name);
  }
  return targets.filter((t) => !reported.has(t.replace(/^_root_\./, '')));
}

function isSameLeanDiagnosticPath(diagFile: string, specPath: string, specCwd?: string): boolean {
  const isWin = /^[A-Za-z]:[\\/]/.test(diagFile) || /^[A-Za-z]:[\\/]/.test(specPath) || diagFile.includes('\\') || specPath.includes('\\');
  const pMod = isWin ? path.win32 : path.posix;
  const diagHasSep = diagFile.includes('/') || diagFile.includes('\\');
  const specHasSep = specPath.includes('/') || specPath.includes('\\');
  if (!diagHasSep && !specHasSep) {
    return isWin ? diagFile.toLowerCase() === specPath.toLowerCase() : diagFile === specPath;
  }
  const baseDir = specCwd ?? (specHasSep ? pMod.dirname(specPath) : '.');
  const resolvedDiag = pMod.isAbsolute(diagFile) ? pMod.normalize(diagFile) : pMod.resolve(baseDir, diagFile);
  const resolvedSpec = pMod.isAbsolute(specPath) ? pMod.normalize(specPath) : pMod.resolve(baseDir, specPath);
  if (!isWin) {
    try {
      if (fs.existsSync(resolvedDiag) && fs.existsSync(resolvedSpec)) {
        return fs.realpathSync(resolvedDiag) === fs.realpathSync(resolvedSpec);
      }
    } catch { /* fall through */ }
    return resolvedDiag === resolvedSpec;
  }
  return resolvedDiag.toLowerCase() === resolvedSpec.toLowerCase();
}

export function classifyLean(
  exec: ExecOutcome,
  specSrc: string,
  allowedAxioms: ReadonlySet<string>,
  axiomProbe?: LeanAxiomProbeResult,
  specPath?: string,
  specCwd?: string,
): ClassificationResult {
  const combined = combineOutput(exec);
  const excerpt = boundText(combined).text;
  const incomplete = incompleteExecResult(exec, excerpt);
  if (incomplete) return incomplete;

  const violations = checkLeanStaticVacuity(specSrc, allowedAxioms);
  collectLeanOutputAxiomViolations(combined, allowedAxioms, violations);
  if (axiomProbe?.ran) {
    collectLeanOutputAxiomViolations(axiomProbe.output, allowedAxioms, violations);
    if ((!axiomProbe.ok || LEAN_ERROR_DIAG_RE.test(axiomProbe.output)) && violations.length === 0) {
      violations.push({
        code: 'LEAN_AXIOM_PROBE_FAILED',
        message: axiomProbe.error ?? 'Lean #print axioms dependency probe failed; refusing to certify PROVED',
      });
    }
  }

  if (exec.exitCode === 0) {
    if (LEAN_ERROR_DIAG_RE.test(combined)) {
      return { verdict: 'TOOL_ERROR', reasonCode: 'LEAN_ERROR', vacuity: { passed: false, violations }, stats: null, counterexample: noCounterexample(), outputExcerpt: excerpt };
    }
    const probePlan = planLeanAxiomProbe(specSrc);
    if (violations.length === 0 && probePlan.uncoveredCount > 0) {
      violations.push({ code: 'LEAN_AXIOM_PROBE_FAILED', message: 'Lean spec has proof obligation(s) without #print axioms coverage; declare a named theorem or lemma' });
    }
    if (violations.length === 0) {
      if (!axiomProbe?.ran) {
        violations.push({ code: 'LEAN_AXIOM_PROBE_FAILED', message: 'Lean #print axioms dependency probe did not run; refusing to certify PROVED' });
      } else {
        const missing = missingLeanAxiomReports(axiomProbe.output, probePlan.targets);
        if (missing.length > 0) {
          violations.push({ code: 'LEAN_AXIOM_PROBE_FAILED', message: `Lean #print axioms probe did not report axioms for: ${missing.join(', ')}` });
        }
      }
    }
    if (violations.length > 0) {
      return { verdict: 'TOOL_ERROR', reasonCode: 'VACUOUS_PROOF_REJECTED', vacuity: { passed: false, violations }, stats: null, counterexample: noCounterexample(), outputExcerpt: excerpt };
    }
    return { verdict: 'PROVED', reasonCode: null, vacuity: { passed: true, violations: [] }, stats: null, counterexample: noCounterexample(), outputExcerpt: excerpt };
  }

  const isSyntaxOrEnvError =
    /(?:expected token|unexpected token|unexpected end of input|unknown command|unknown identifier|unknown constant|no such file|cannot find module|unknown module prefix|bad import|unknown package)/i.test(
      combined,
    );
  const isStrongProofFailure =
    /(?:unsolved goals|tactic\s+'[^']+'\s+failed|tactic\s+failed|evaluated that the proposition.*is false|omega could not prove|linarith failed|simp made no progress|declaration has metavariables|failed to prove)/i.test(
      combined,
    );
  const isTypeProofFailure =
    /(?:type mismatch|application type mismatch|could not synthesize|failed to synthesize)/i.test(combined);

  const scan = scanLeanDeclarations(specSrc);
  const errorLines: number[] = [];
  let hasForeignFileError = false;
  for (const m of combined.matchAll(/^((?:[A-Za-z]:[\\/])?[^\r\n:]+):(\d+):\d+:\s*error:/gim)) {
    const diagFile = m[1]!.trim();
    const ln = Number(m[2]);
    if (specPath && !isSameLeanDiagnosticPath(diagFile, specPath, specCwd)) {
      hasForeignFileError = true;
    } else if (Number.isFinite(ln)) {
      errorLines.push(ln);
    }
  }
  const inProofSpan = (ln: number) => scan.proofSpans.some((s) => ln >= s.startLine && ln <= s.endLine);
  const hasOutsideProofError = hasForeignFileError || (errorLines.length > 0 && errorLines.some((ln) => !inProofSpan(ln)));
  const hasInsideProofError = !hasForeignFileError && errorLines.length > 0 && errorLines.every((ln) => inProofSpan(ln));

  if (!isSyntaxOrEnvError && !hasOutsideProofError && scan.proofSpans.length > 0) {
    if (isStrongProofFailure || (isTypeProofFailure && hasInsideProofError)) {
      return {
        verdict: 'COUNTEREXAMPLE',
        reasonCode: 'PROOF_REJECTED',
        vacuity: { passed: violations.length === 0, violations },
        stats: null,
        counterexample: makeCounterexample(combined),
        outputExcerpt: excerpt,
      };
    }
  }

  return {
    verdict: 'TOOL_ERROR',
    reasonCode: hasOutsideProofError ? 'LEAN_TYPE_ERROR_OUTSIDE_PROOF' : 'LEAN_ERROR',
    vacuity: { passed: false, violations },
    stats: null,
    counterexample: noCounterexample(),
    outputExcerpt: excerpt,
  };
}

export function classifyZ3(
  exec: ExecOutcome,
  specSrc: string,
  assumptionProbe?: Z3AssumptionProbe,
): ClassificationResult {
  const combined = combineOutput(exec);
  const excerpt = boundText(combined).text;
  const incomplete = incompleteExecResult(exec, excerpt, 'skipped');
  if (incomplete) return incomplete;

  const staticViolations = checkZ3StaticVacuity(specSrc);
  if (staticViolations.some((v) => v.code === 'Z3_OUTPUT_SPOOF_COMMAND')) {
    return {
      verdict: 'TOOL_ERROR',
      reasonCode: 'VACUOUS_PROOF_REJECTED',
      vacuity: { passed: false, violations: staticViolations, assumption_consistency: 'skipped' },
      stats: null,
      counterexample: noCounterexample(),
      outputExcerpt: excerpt,
    };
  }

  const lines = exec.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (/\(error\s+"/i.test(combined)) {
    return {
      verdict: 'TOOL_ERROR',
      reasonCode: 'Z3_ERROR',
      vacuity: { passed: false, violations: staticViolations, assumption_consistency: 'skipped' },
      stats: null,
      counterexample: noCounterexample(),
      outputExcerpt: excerpt,
    };
  }
  if (lines.some((l) => l === 'timeout' || l === 'canceled')) {
    return { ...timeoutResult(excerpt, 'skipped'), reasonCode: 'Z3_TIMEOUT' };
  }
  if (staticViolations.length > 0) {
    return {
      verdict: 'TOOL_ERROR',
      reasonCode: 'VACUOUS_PROOF_REJECTED',
      vacuity: { passed: false, violations: staticViolations, assumption_consistency: 'skipped' },
      stats: null,
      counterexample: noCounterexample(),
      outputExcerpt: excerpt,
    };
  }
  if (exec.exitCode !== 0 || exec.spawnError) {
    return {
      verdict: 'TOOL_ERROR',
      reasonCode: exec.spawnError ? 'SPAWN_ERROR' : 'Z3_ERROR',
      vacuity: { passed: false, violations: [], assumption_consistency: 'skipped' },
      stats: null,
      counterexample: noCounterexample(),
      outputExcerpt: excerpt,
    };
  }

  const statusTokens = lines.filter((l) => l === 'sat' || l === 'unsat' || l === 'unknown');
  const expectedChecks = countZ3CheckSats(specSrc);
  if (expectedChecks > 0 && statusTokens.length !== expectedChecks) {
    return {
      verdict: 'TOOL_ERROR',
      reasonCode: 'Z3_RESULT_COUNT_MISMATCH',
      vacuity: { passed: false, violations: [], assumption_consistency: 'skipped' },
      stats: null,
      counterexample: noCounterexample(),
      outputExcerpt: excerpt,
    };
  }
  if (statusTokens.includes('sat')) {
    return {
      verdict: 'COUNTEREXAMPLE',
      reasonCode: 'Z3_SAT_COUNTEREXAMPLE',
      vacuity: { passed: true, violations: [], assumption_consistency: 'skipped' },
      stats: null,
      counterexample: makeCounterexample(combined),
      outputExcerpt: excerpt,
    };
  }
  if (statusTokens.includes('unknown')) {
    return {
      verdict: 'TOOL_ERROR',
      reasonCode: 'Z3_UNKNOWN',
      vacuity: { passed: false, violations: [], assumption_consistency: 'skipped' },
      stats: null,
      counterexample: noCounterexample(),
      outputExcerpt: excerpt,
    };
  }
  if (statusTokens.length > 0 && statusTokens.every((t) => t === 'unsat')) {
    const violations: VacuityViolation[] = [];
    const probePlan = planZ3AssumptionProbes(specSrc);
    if (assumptionProbe?.ran && assumptionProbe.status === 'contradictory') {
      violations.push({
        code: 'Z3_CONTRADICTORY_ASSUMPTIONS',
        message: 'Z3 base assumptions are unsatisfiable even without the negated property (vacuous unsat)',
      });
    } else if ((assumptionProbe?.ran && assumptionProbe.status === 'inconclusive') || probePlan.hasUnprobedScope) {
      violations.push({
        code: 'Z3_ASSUMPTION_PROBE_INCONCLUSIVE',
        message: probePlan.hasUnprobedScope
          ? 'Z3 multi-assertion query has no marked property/goal to isolate base assumptions; mark with ; @property, :named goal..., (not ...), or (push)/(pop)'
          : 'Z3 assumption-consistency probe did not return sat (inconclusive/timeout/error); refusing to certify PROVED',
      });
    }
    const consistency = assumptionProbe?.ran ? assumptionProbe.status : (probePlan.hasUnprobedScope ? 'inconclusive' : 'skipped');
    if (violations.length > 0) {
      return {
        verdict: 'TOOL_ERROR',
        reasonCode: 'VACUOUS_PROOF_REJECTED',
        vacuity: { passed: false, violations, assumption_consistency: consistency },
        stats: null,
        counterexample: noCounterexample(),
        outputExcerpt: excerpt,
      };
    }
    return {
      verdict: 'PROVED',
      reasonCode: null,
      vacuity: { passed: true, violations: [], assumption_consistency: consistency },
      stats: null,
      counterexample: noCounterexample(),
      outputExcerpt: excerpt,
    };
  }
  return {
    verdict: 'TOOL_ERROR',
    reasonCode: exec.spawnError ? 'SPAWN_ERROR' : 'Z3_ERROR',
    vacuity: { passed: false, violations: [], assumption_consistency: 'skipped' },
    stats: null,
    counterexample: noCounterexample(),
    outputExcerpt: excerpt,
  };
}

function isPureKaniUnwindFailure(combined: string): boolean {
  const failedDescs: string[] = [];
  for (const m of combined.matchAll(/^\s*Failed Checks:\s*(.+)$/gim)) {
    const desc = m[1]!.trim();
    if (desc) failedDescs.push(desc);
  }
  for (const m of combined.matchAll(/Status:\s*FAILURE[\s\S]{0,200}?Description:\s*"([^"]+)"/gi)) {
    const desc = m[1]!.trim();
    if (desc) failedDescs.push(desc);
  }
  return failedDescs.length > 0 && failedDescs.every((d) => /unwinding\s+assertion/i.test(d));
}

export function classifyKani(exec: ExecOutcome, specSrc: string): ClassificationResult {
  const combined = combineOutput(exec);
  const excerpt = boundText(combined).text;
  const incomplete = incompleteExecResult(exec, excerpt);
  if (incomplete) return incomplete;

  const failedMatches = [...combined.matchAll(/\*\*\s*(\d+)\s+of\s+(\d+)\s+failed/gi)];
  const checksFailed = failedMatches.length > 0 ? failedMatches.reduce((sum, m) => sum + Number(m[1]), 0) : undefined;
  const checksTotal = failedMatches.length > 0 ? failedMatches.reduce((sum, m) => sum + Number(m[2]), 0) : undefined;
  const harnessesMatch = combined.match(/Complete\s*-\s*(\d+)\s+successfully verified harnesses,\s*(\d+)\s+failures,\s*(\d+)\s+total/i);
  const harnessesFailed = harnessesMatch ? Number(harnessesMatch[2]) : undefined;
  const harnessesTotal = harnessesMatch ? Number(harnessesMatch[3]) : undefined;
  const stats: VerificationStats | null = failedMatches.length > 0 || harnessesMatch
    ? { checks_failed: checksFailed, checks_total: checksTotal, harnesses_checked: harnessesTotal }
    : null;

  if (
    /VERIFICATION:-\s*FAILED/i.test(combined) ||
    /Failed Checks:/i.test(combined) ||
    (checksFailed !== undefined && checksFailed > 0) ||
    (harnessesFailed !== undefined && harnessesFailed > 0)
  ) {
    if (isPureKaniUnwindFailure(combined)) {
      return {
        verdict: 'TOOL_ERROR',
        reasonCode: 'KANI_UNWIND_BOUND_EXCEEDED',
        vacuity: { passed: false, violations: [] },
        stats,
        counterexample: noCounterexample(),
        outputExcerpt: excerpt,
      };
    }
    const idx = combined.search(/Failed Checks:|VERIFICATION:-\s*FAILED/i);
    return {
      verdict: 'COUNTEREXAMPLE',
      reasonCode: 'KANI_FAILED',
      vacuity: { passed: true, violations: [] },
      stats,
      counterexample: makeCounterexample(idx >= 0 ? combined.slice(idx) : combined),
      outputExcerpt: excerpt,
    };
  }

  const violations = checkKaniStaticVacuity(specSrc);
  const blocks = /^Checking harness\s+/im.test(combined) ? combined.split(/(?=^Checking harness\s+)/im).filter((b) => /^Checking harness\s+/im.test(b)) : [combined];
  const anyZeroBlock = blocks.some((b) => /\*\*\s*0\s+of\s+0\s+failed/i.test(b));
  const anyUnreachableBlock = blocks.some((b) => /Status:\s*UNREACHABLE/i.test(b) && !/Status:\s*SUCCESS/i.test(b));
  if (/No harnesses\b|0\s+total\s+harnesses|0\s+harnesses/i.test(combined) || checksTotal === 0 || harnessesTotal === 0 || anyZeroBlock) {
    violations.push({ code: 'KANI_ZERO_CHECKS', message: 'Kani executed 0 checks/harnesses (vacuous verification)' });
  }
  if (anyUnreachableBlock) {
    violations.push({ code: 'KANI_UNREACHABLE_ASSERTIONS', message: 'A Kani harness had only UNREACHABLE assertions (vacuous verification)' });
  }

  if (exec.exitCode === 0 && /VERIFICATION:-\s*SUCCESSFUL/i.test(combined)) {
    const hasPositiveCounts = (checksTotal !== undefined && checksTotal > 0) || (harnessesTotal !== undefined && harnessesTotal > 0);
    if (!hasPositiveCounts && !violations.some((v) => v.code === 'KANI_ZERO_CHECKS')) {
      violations.push({
        code: 'KANI_MISSING_CHECK_COUNTS',
        message: 'Kani reported VERIFICATION:- SUCCESSFUL without parseable check or harness counts; refusing to certify PROVED',
      });
    }
    if (violations.length > 0) {
      return {
        verdict: 'TOOL_ERROR',
        reasonCode: 'VACUOUS_PROOF_REJECTED',
        vacuity: { passed: false, violations },
        stats,
        counterexample: noCounterexample(),
        outputExcerpt: excerpt,
      };
    }
    return {
      verdict: 'PROVED',
      reasonCode: null,
      vacuity: { passed: true, violations: [] },
      stats,
      counterexample: noCounterexample(),
      outputExcerpt: excerpt,
    };
  }

  return {
    verdict: 'TOOL_ERROR',
    reasonCode: exec.spawnError ? 'SPAWN_ERROR' : 'KANI_ERROR',
    vacuity: { passed: false, violations },
    stats,
    counterexample: noCounterexample(),
    outputExcerpt: excerpt,
  };
}

export function classifyCustom(exec: ExecOutcome): ClassificationResult {
  const combined = combineOutput(exec);
  const excerpt = boundText(combined).text;
  const incomplete = incompleteExecResult(exec, excerpt);
  if (incomplete) return incomplete;

  const trimmedOut = exec.stdout.trim();
  if (trimmedOut.startsWith('{') && trimmedOut.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmedOut) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'verdict')) {
        if (typeof parsed.verdict !== 'string' || !VALID_VERDICTS.has(parsed.verdict as RunVerdict)) {
          return {
            verdict: 'TOOL_ERROR',
            reasonCode: 'CUSTOM_INVALID_VERDICT',
            vacuity: { passed: false, violations: [] },
            stats: null,
            counterexample: noCounterexample(),
            outputExcerpt: excerpt,
            customToolVersion: typeof parsed.tool_version === 'string' ? parsed.tool_version : null,
          };
        }
        const rawVerdict = parsed.verdict as RunVerdict;
        const rawViolations = Array.isArray(parsed.vacuity_violations)
          ? parsed.vacuity_violations
              .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              .map((message): VacuityViolation => ({ code: 'CUSTOM_VACUITY_VIOLATION', message }))
          : [];
        const customToolVersion = typeof parsed.tool_version === 'string' ? parsed.tool_version : null;
        const ceText = typeof parsed.counterexample === 'string' && parsed.counterexample.trim() ? parsed.counterexample : null;
        if (rawVerdict === 'PROVED' && (exec.exitCode !== 0 || exec.spawnError !== null)) {
          return {
            verdict: 'TOOL_ERROR',
            reasonCode: 'CUSTOM_EXIT_MISMATCH',
            vacuity: { passed: false, violations: rawViolations },
            stats: null,
            counterexample: noCounterexample(),
            outputExcerpt: excerpt,
            customToolVersion,
          };
        }
        if (rawVerdict === 'PROVED' && rawViolations.length > 0) {
          return {
            verdict: 'TOOL_ERROR',
            reasonCode: 'VACUOUS_PROOF_REJECTED',
            vacuity: { passed: false, violations: rawViolations },
            stats: null,
            counterexample: noCounterexample(),
            outputExcerpt: excerpt,
            customToolVersion,
          };
        }
        return {
          verdict: rawVerdict,
          reasonCode: rawVerdict === 'PROVED' ? null : (typeof parsed.reason_code === 'string' ? parsed.reason_code : rawVerdict),
          vacuity: { passed: rawViolations.length === 0, violations: rawViolations },
          stats: null,
          counterexample: rawVerdict === 'COUNTEREXAMPLE' ? makeCounterexample(ceText ?? combined) : noCounterexample(),
          outputExcerpt: excerpt,
          customToolVersion,
        };
      }
    } catch {
      // fall through to exit-code contract
    }
  }

  if (exec.exitCode === 0) {
    return { verdict: 'PROVED', reasonCode: null, vacuity: { passed: true, violations: [] }, stats: null, counterexample: noCounterexample(), outputExcerpt: excerpt };
  }
  if (exec.exitCode === 1) {
    return { verdict: 'COUNTEREXAMPLE', reasonCode: 'CUSTOM_COUNTEREXAMPLE', vacuity: { passed: true, violations: [] }, stats: null, counterexample: makeCounterexample(combined), outputExcerpt: excerpt };
  }
  if (exec.exitCode === 124) return timeoutResult(excerpt);
  return {
    verdict: 'TOOL_ERROR',
    reasonCode: exec.spawnError ? 'SPAWN_ERROR' : 'CUSTOM_ERROR',
    vacuity: { passed: false, violations: [] },
    stats: null,
    counterexample: noCounterexample(),
    outputExcerpt: excerpt,
  };
}

export function classifyOutcome(
  tool: FormalToolName,
  exec: ExecOutcome,
  specSrc: string,
  opts: { allowedAxioms: ReadonlySet<string>; z3AssumptionProbe?: Z3AssumptionProbe; leanAxiomProbe?: LeanAxiomProbeResult; specPath?: string; specCwd?: string },
): ClassificationResult {
  const incomplete = incompleteExecResult(exec, boundText(combineOutput(exec)).text, tool === 'z3' ? 'skipped' : undefined);
  if (incomplete) return incomplete;
  if (tool === 'tlc') return classifyTlc(exec);
  if (tool === 'lean') return classifyLean(exec, specSrc, opts.allowedAxioms, opts.leanAxiomProbe, opts.specPath, opts.specCwd);
  if (tool === 'z3') return classifyZ3(exec, specSrc, opts.z3AssumptionProbe);
  if (tool === 'kani') return classifyKani(exec, specSrc);
  return classifyCustom(exec);
}
