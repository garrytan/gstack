/**
 * Local-fallback helpers for gstack-checks when origin/<base> is unavailable
 * (offline or no remote). Kept alongside lib/checks.ts so lib/checks.ts stays
 * within the module-size ratchet.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Outcome, Verdict } from './checks';
import { classifyCommandEnvironment } from './pregate/environment';
import { isTestFile, listRepoFiles, readRepoFile } from './pregate/import-graph';
import { selectLanes } from './pregate/lane-selection';
import { detectRunner, hasUnmanagedJsScope, parseSummary, planRuns } from './pregate/checks/lanes';
import { hasCountedFailure } from './pregate/summary';
import { playwrightSpec } from './pregate/playwright-spec';
import { boundFailureLines, readFailureExcerpt, readRange, supervise } from './pregate/supervise';
import type { PregateContext, TouchedFile } from './pregate/types';

export interface LocalTestStep { command: string; body?: string }
export interface LocalTestRunner {
  command: string;
  source: string;
  body?: string;
  kind: 'manifest-script' | 'ecosystem-default';
  steps?: LocalTestStep[];
}
export interface LocalFallback {
  reason: string;
  testRunner: LocalTestRunner | null;
  extraRunners: string[];
}
export type LocalTestPlan =
  | { mode: 'fallback-only'; extraRunners: string[] }
  | { mode: 'pregate-only'; extraRunners: string[]; otherTouched?: TouchedFile[] }
  | { mode: 'both'; extraRunners: string[]; otherTouched: TouchedFile[] }
  | { mode: 'too-broad'; count: number; extraRunners: string[] }
  | { mode: 'unmapped-no-base'; extraRunners: string[] };

const TESTS = 'tests';
const MAX_LOCAL_TESTS = 300;
const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile'] as const;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export const isMakefileSource = (source?: string): boolean => source === 'GNUmakefile' || source === 'makefile' || source === 'Makefile';
export const invokesMake = (command?: string): boolean => !!command && /(?:^|[\s;&|(])(?:\S*\/)?g?make(?=$|[\s;&|)])/.test(command);

/** Highest-priority regular makefile on disk using GNU Make precedence while preserving exact on-disk filename casing. */
export function findMakefile(root: string): { name: string; text: string } | null {
  let entries: Set<string>;
  try { entries = new Set(fs.readdirSync(root)); } catch { return null; }
  for (const name of MAKEFILES) {
    if (!entries.has(name)) continue;
    const text = readRepoFile(root, name);
    if (text !== null) return { name, text };
  }
  return null;
}

export function makefileDigests(root: string): Array<[string, string]> {
  let entries: Set<string>;
  try { entries = new Set(fs.readdirSync(root)); } catch { return []; }
  const out: Array<[string, string]> = [];
  for (const name of MAKEFILES) {
    if (!entries.has(name)) continue;
    const text = readRepoFile(root, name);
    if (text !== null) out.push([name, sha256(text)]);
  }
  return out;
}

/** Targets declared as Make rules (never variable assignments, define blocks, .PHONY, pattern rules, comments, or recipes). */
export function makefileTargets(text: string): Set<string> {
  const targets = new Set<string>();
  let inDefine = false;
  for (const rawLine of text.split(/\r?\n/)) {
    if (inDefine) {
      if (/^[ \t]*endef(?:[ \t]|#|$)/.test(rawLine)) inDefine = false;
      continue;
    }
    if (/^(?:(?:export|override|private)[ \t]+)*define[ \t]/.test(rawLine)) { inDefine = true; continue; }
    if (!rawLine || rawLine[0] === '\t' || rawLine[0] === ' ' || rawLine[0] === '#') continue;
    const m = /^([A-Za-z0-9_.-]+(?:[ \t]+[A-Za-z0-9_.-]+)*)[ \t]*(?::(?![:=])|::(?!=))(.*)$/.exec(rawLine);
    if (!m) continue;
    const rhs = m[2]!.replace(/#.*$/, '');
    if (/^[ \t]*(?:export[ \t]+|override[ \t]+|private[ \t]+)?[A-Za-z0-9_.-]+[ \t]*(?:\+|:|\?|::|:::)?=/.test(rhs)) continue;
    for (const name of m[1]!.split(/[ \t]+/)) {
      if (name && !name.startsWith('.')) targets.add(name);
    }
  }
  return targets;
}

export function isGoZeroRun(raw: string, command: string): boolean {
  if (!/(?:^|[\s;&|(])go\s+test(?=$|[\s;&|)])/.test(command)) return false;
  const lines = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '\n').split('\n');
  const hasRanOk = lines.some(l => /^ok\s+\S+/.test(l) && !/\[no tests to run\]/.test(l));
  const hasNoTests = lines.some(l => /^\?\s+\S+.*\[no test files\]/.test(l) || /^ok\s+\S+.*\[no tests to run\]/.test(l) || /^testing: warning: no tests to run$/.test(l));
  return hasNoTests && !hasRanOk;
}

/** GNU/BSD Make explicit no-op when a non-phony target matches an existing file/directory or has no recipe. */
export function isMakeNoOp(raw: string, command: string): boolean {
  if (!invokesMake(command)) return false;
  const lines = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  const noOpLine = /^g?make(?:\[\d+\])?:\s*(?:[`'][^`']+[`']\s+is up to date\.|Nothing to be done for\s+[`'][^`']+[`']\.)$/;
  const dirLine = /^g?make(?:\[\d+\])?:\s*(?:Entering|Leaving) directory\b/;
  const pmEchoLine = /^(?:\$\s+|>\s+)/;
  return lines.some(l => noOpLine.test(l)) && lines.every(l => noOpLine.test(l) || dirLine.test(l) || pmEchoLine.test(l));
}

function ecosystemTestFile(runner: LocalTestRunner, file: string): boolean {
  if (runner.source === 'go.mod') return /_test\.go$/.test(file);
  if (runner.source === 'Cargo.toml') return /\.rs$/.test(file);
  if (runner.source === 'pyproject.toml') return /\.py$/.test(file);
  return false;
}

function ecosystemSourceFile(runner: LocalTestRunner, file: string): boolean {
  if (runner.source === 'go.mod') return /\.go$|(?:^|\/)go\.(?:mod|sum)$/.test(file);
  if (runner.source === 'Cargo.toml') return /\.rs$|(?:^|\/)Cargo\.(?:toml|lock)$/.test(file);
  if (runner.source === 'pyproject.toml') return /\.py$|(?:^|\/)pyproject\.toml$/.test(file);
  return false;
}

function sameEcosystemCommand(runner: LocalTestRunner, command: string): boolean {
  if (runner.source === 'go.mod') return /(?:^|[\s;&|(])go\s+test(?=$|[\s;&|)])/.test(command);
  if (runner.source === 'Cargo.toml') return /(?:^|[\s;&|(])cargo\s+test(?=$|[\s;&|)])/.test(command);
  if (runner.source === 'pyproject.toml') return /(?:^|[\s;&|(])(?:\S*\/)?pytest(?=$|[\s;&|)])/.test(command);
  return false;
}

function describeNestedJsRunner(root: string, file: string): string | null {
  const glimmer = /\.g[jt]s$/.test(file);
  let dir = path.posix.dirname(file);
  while (dir && dir !== '.') {
    const pkgText = readRepoFile(root, path.posix.join(dir, 'package.json'));
    if (pkgText !== null) {
      try {
        const pkg = JSON.parse(pkgText) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
        if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return null;
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };
        const script = typeof pkg.scripts?.test === 'string' ? pkg.scripts.test : '';
        const tool = deps.vitest || /\bvitest\b/.test(script) ? 'vitest run' : !glimmer && (deps.jest || /\bjest\b/.test(script)) ? 'jest' : null;
        if (tool) return `${tool} (${dir})`;
      } catch { /* unreadable nested package.json */ }
      return null;
    }
    const parent = path.posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Pure read-only description of per-file test runners outside an ecosystem fallback (never spawns subprocesses). */
function describeExtraRunners(ctx: PregateContext, runner: LocalTestRunner, files: readonly string[]): string[] {
  const out = new Set<string>();
  const unmanagedScope = new Map<string, boolean>();
  for (const f of files) {
    if (ecosystemTestFile(runner, f)) continue;
    if (/\.py$/.test(f)) out.add('python3 -m pytest {files}');
    else if (/\.rs$/.test(f)) out.add('cargo test');
    else if (/\.dart$/.test(f)) out.add('dart/flutter test {files}');
    else if (/\.(?:[cm]?[jt]sx?|gjs|gts)$/.test(f)) {
      if (/\.[cm]?[jt]sx?$/.test(f) && playwrightSpec(ctx.repoRoot, f)) out.add('playwright test {files}');
      else {
        const nested = describeNestedJsRunner(ctx.repoRoot, f);
        if (nested) out.add(nested);
        else if (!hasUnmanagedJsScope(ctx.repoRoot, path.posix.dirname(f), unmanagedScope)) {
          out.add(detectRunner(ctx, [f]) ?? 'detected js/ts runner');
        }
      }
    }
  }
  return [...out].filter(cmd => !sameEcosystemCommand(runner, cmd)).sort();
}

/**
 * Shared read-only planner used by load/detect/trust AND runTestsForLoaded so consent,
 * detect output, and execution bind to the same runners without spawning processes before consent.
 */
export function planLocalFallbackTests(ctx: PregateContext, runner: LocalTestRunner | null, allowProbe = false): LocalTestPlan {
  if (!runner) {
    if (ctx.baseRef === 'HEAD' && listRepoFiles(ctx.repoRoot).some(isTestFile)) {
      const sel = selectLanes(ctx);
      if (sel.localTests.length === 0 && sel.noLane.length === 0) return { mode: 'unmapped-no-base', extraRunners: [] };
    }
    return { mode: 'pregate-only', extraRunners: [] };
  }
  if (runner.kind !== 'ecosystem-default') return { mode: 'fallback-only', extraRunners: [] };
  const sel = selectLanes(ctx);
  if (sel.localTests.length > MAX_LOCAL_TESTS) return { mode: 'too-broad', count: sel.localTests.length, extraRunners: [] };
  if (sel.localTests.length === 0) return { mode: 'fallback-only', extraRunners: [] };
  const nonEcoTests = sel.localTests.filter(f => !ecosystemTestFile(runner, f));
  if (nonEcoTests.length > 0) {
    const hasEcoTouched = ctx.touched.some(f => ecosystemSourceFile(runner, f.path));
    const ecoNoLane = new Set(sel.noLane.filter(f => ecosystemSourceFile(runner, f)));
    const otherTouched = ctx.touched.filter(f => !(ecoNoLane.has(f.path) || ecosystemTestFile(runner, f.path)));
    const extraRunners = describeExtraRunners(ctx, runner, nonEcoTests);
    return hasEcoTouched
      ? { mode: 'both', extraRunners, otherTouched }
      : { mode: 'pregate-only', extraRunners, otherTouched };
  }
  if (allowProbe && sel.noLane.length === 0) {
    const plan = planRuns(ctx, sel.localTests);
    if (plan.unclaimed.length === 0 && plan.groups.length > 0 && plan.groups.every(g => sameEcosystemCommand(runner, g.runner))) {
      return { mode: 'pregate-only', extraRunners: [] };
    }
  }
  return { mode: 'fallback-only', extraRunners: [] };
}

const VERDICT_RANK: Record<Verdict, number> = {
  FAIL: 8,
  TIMEOUT: 7,
  INCOMPLETE: 6,
  ZERO_RUN: 5,
  ENV: 4,
  UNMAPPED: 3,
  TOO_BROAD: 2,
  DEFERRED: 1,
  PASS: 0,
};

export function mergeTestOutcomes(a: Outcome, b: Outcome, maxFailLines: number): Outcome {
  const rankA = VERDICT_RANK[a.verdict];
  const rankB = VERDICT_RANK[b.verdict];
  const ms = a.ms + b.ms;
  const notCovered = [...new Set([...(a.notCovered ?? []), ...(b.notCovered ?? [])])].sort();
  const unsupported = [...new Set([...(a.unsupported ?? []), ...(b.unsupported ?? [])])].sort();
  const nc = { ...(notCovered.length ? { notCovered } : {}), ...(unsupported.length ? { unsupported } : {}) };
  if (rankA === 0 && rankB === 0) {
    return { name: TESTS, verdict: 'PASS', ms, detail: a.detail === b.detail ? a.detail : `${a.detail}; ${b.detail}`, lines: [], ...(a.log ? { log: a.log } : b.log ? { log: b.log } : {}), ...nc };
  }
  if (a.verdict === 'DEFERRED' && b.verdict === 'DEFERRED') {
    return { name: TESTS, verdict: 'DEFERRED', ms, detail: a.detail === b.detail ? a.detail : `${a.detail}; ${b.detail}`, lines: boundFailureLines([...a.lines, ...b.lines], maxFailLines), ...nc };
  }
  if (a.verdict === 'PASS' && b.verdict === 'DEFERRED') {
    return { ...a, ms, detail: b.detail ? `${a.detail}; ${b.detail}` : a.detail, ...nc };
  }
  if (b.verdict === 'PASS' && a.verdict === 'DEFERRED') {
    return { ...b, ms, detail: a.detail ? `${b.detail}; ${a.detail}` : b.detail, ...nc };
  }
  const worst = rankA >= rankB ? a : b;
  const other = rankA >= rankB ? b : a;
  if (VERDICT_RANK[other.verdict] === 0) return { ...worst, ms, ...nc };
  const combinedLines = boundFailureLines([...worst.lines, ...other.lines], maxFailLines);
  const detail = other.detail && other.detail !== worst.detail ? `${worst.detail}; ${other.detail}` : worst.detail;
  return { ...worst, ms, detail, lines: combinedLines, ...nc };
}

async function runSingleFallbackStep(
  ctx: PregateContext,
  step: LocalTestStep,
  log: string,
  timeoutMs: number,
  maxFailLines: number,
): Promise<Outcome> {
  fs.writeFileSync(log, '', { mode: 0o600 });
  const r = await supervise({ command: step.command, cwd: ctx.repoRoot, env: { ...ctx.env, CI: ctx.env.CI ?? '1' }, log, deadline: Date.now() + timeoutMs, stallMs: ctx.stallTimeoutMs, label: TESTS, progress: () => {} });
  const raw = readRange(log, r.start, r.end);
  const effectiveCmd = step.body ?? step.command;
  const summary = parseSummary(raw, effectiveCmd);
  if (r.outcome === 'exited' && r.exit === 0) {
    if (hasCountedFailure(summary)) return { name: TESTS, ms: r.ms, log, verdict: 'FAIL', detail: `${summary.failed} failed of ${summary.executed ?? '?'} ran (runner exited 0)`, lines: readFailureExcerpt(log, r.start, r.end, maxFailLines) };
    if (summary.executed === 0 || isGoZeroRun(raw, effectiveCmd) || isMakeNoOp(raw, effectiveCmd)) {
      const detail = isMakeNoOp(raw, effectiveCmd)
        ? 'ZERO-RUN: make reported the target up to date with no recipe run'
        : summary.executed === 0 && summary.skipped
          ? `ZERO-RUN: the runner reported 0 tests (${summary.skipped} skipped, 0 executed)`
          : 'ZERO-RUN: the runner reported 0 tests';
      return { name: TESTS, ms: r.ms, log, verdict: 'ZERO_RUN', detail, lines: readFailureExcerpt(log, r.start, r.end, maxFailLines) };
    }
    const skipNote = summary.skipped ? `; ${summary.skipped} skipped` : '';
    return { name: TESTS, ms: r.ms, log, verdict: 'PASS', detail: summary.executed !== null ? `${summary.executed} tests ran, exit 0${skipNote}` : 'exit 0', lines: [] };
  }
  const base = { name: TESTS, ms: r.ms, log, lines: readFailureExcerpt(log, r.start, r.end, maxFailLines) };
  if (r.outcome === 'timeout' || r.outcome === 'stalled') return { ...base, verdict: 'TIMEOUT', detail: r.outcome === 'stalled' ? `no output for ${ctx.stallTimeoutMs / 1000} s` : `over ${timeoutMs / 1000} s` };
  if (r.outcome === 'spawn-failed') return { ...base, verdict: 'ENV', detail: r.error ?? 'could not start' };
  const rawTail = raw.trim().split('\n').slice(-25).join('\n');
  const missingPytest = summary.executed === null && step.command === 'python3 -m pytest' && /No module named ['"]?pytest['"]?/i.test(rawTail)
    ? { kind: 'missing-binary' as const, evidence: 'pytest module not importable by python3' }
    : null;
  const envCause = missingPytest ?? (summary.executed === null ? classifyCommandEnvironment(step.command, rawTail, r.exit, ctx.env) : null);
  const detail = r.exit === null ? `killed by ${r.signal ?? 'a signal'}` : `exit ${r.exit}`;
  return envCause ? { ...base, verdict: 'ENV', detail: `${envCause.kind}: ${envCause.evidence}` } : { ...base, verdict: 'FAIL', detail };
}

export async function runLocalFallbackTests(
  ctx: PregateContext,
  runner: LocalTestRunner,
  dir: string,
  timeoutMs: number,
  maxFailLines: number,
): Promise<Outcome> {
  const steps: LocalTestStep[] = runner.steps?.length ? runner.steps : [{ command: runner.command, ...(runner.body !== undefined ? { body: runner.body } : {}) }];
  const deadline = Date.now() + timeoutMs;
  let combined: Outcome | null = null;
  for (let i = 0; i < steps.length; i++) {
    const remaining = deadline - Date.now();
    const log = path.join(dir, i === 0 ? `${TESTS}.log` : `${TESTS}-${i + 1}.log`);
    const next: Outcome = remaining <= 0
      ? { name: TESTS, verdict: 'TIMEOUT', ms: 0, detail: "not started: the run's time budget ran out", lines: [] }
      : await runSingleFallbackStep(ctx, steps[i]!, log, remaining, maxFailLines);
    combined = combined ? mergeTestOutcomes(combined, next, maxFailLines) : next;
  }
  return combined!;
}

export function formatLocalRunner(runner: LocalTestRunner): string {
  if (runner.steps?.length) {
    return runner.steps.map(s => `${s.command}${s.body ? ` (runs: ${s.body})` : ''}`).join(' && ');
  }
  return `${runner.command}${runner.body ? ` (runs: ${runner.body})` : ''}`;
}
