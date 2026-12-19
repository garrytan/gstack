#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * mutation-report — the weekly, report-only mutation trial (docs/TESTING_INTERNALS.md#mutation-report).
 * StrykerJS plants small wrong edits (mutants) in the lib files with the most landings on main in the last
 * 30 days (a file no test imports, or with nothing to mutate, is listed and the next one takes its place) and runs the tests
 * that import each file; a mutant no test fails on "survived" and is listed in the report. Nothing here
 * gates a merge: the script exits 0 whatever it finds, and 1 only when it cannot run.
 *
 *   bun scripts/mutation-report.ts --throwaway-checkout --stryker-dir <dir> --out-dir <dir>
 *       [--files N | --only lib/<file>.ts] [--since-days N] [--file-budget-min N] [--concurrency N] [--summary-file <path>]
 *
 * Stryker mutates files IN PLACE (its sandbox copy cannot follow this repo's symlinked directories),
 * so the script refuses a dirty tree and needs --throwaway-checkout; it restores the tree with git after
 * every file. --stryker-dir holds the exact-pinned install below (npm install --prefix, never package.json).
 *
 * Before Stryker runs on a file, the selected tests must pass unedited; then a positive control plants a
 * throw at the top of the file and the same tests must fail with that throw's message. If they don't, the
 * tests never load the file in-process (for example they only spawn it), every mutant would show as a
 * false survivor, and the file is reported as "control survived" without a mutation run. Stryker runs
 * under `timeout`, which kills its whole process group at the file budget, and the report is rewritten
 * after every file so a job that hits its own limit still leaves the finished files.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { buildGraph, isTestFile, testsFor } from '../lib/pregate/import-graph';

export const STRYKER_PACKAGES = ['@stryker-mutator/core@10.1.1', '@hughescr/stryker-bun-runner@1.6.0'];
export const CONTROL_MESSAGE = 'mutation-report positive control';
export const CONTROL_LINE = `throw new Error('${CONTROL_MESSAGE}');\n`;
const CONTROL_MS = 10 * 60_000;
const FREE_TEST_TIMEOUT_MS = 30_000;
const MAX_TESTS = 20;
const SURVIVORS_SHOWN = 15;

export type FailureKind =
  | 'instrumentation_failure'
  | 'initial_timeout'
  | 'initial_assertion_failure'
  | 'runtime_timeout'
  | 'baseline_timeout'
  | 'baseline_failed'
  | 'control_timeout'
  | 'control_failed'
  | 'unreadable_report'
  | 'stryker_error';

export interface Churn { file: string; commits: number }
export interface Mutant { id?: string; mutatorName: string; replacement?: string; status: string; location: { start: { line: number; column: number } } }
export interface FileResult {
  file: string; commits: number; tests: string[]; testsFound: number; testSource: 'direct' | 'transitive' | 'none';
  outcome: 'scored' | 'no tests' | 'no mutants' | 'control survived' | 'unfinished' | 'failed';
  failureKind?: FailureKind;
  detail?: string; counts?: Record<string, number>; score?: number; survivors?: Mutant[]; minutes?: number;
}
export interface ReportSummary {
  usable: boolean;
  status: 'measured' | 'no usable measurement';
  totalFiles: number;
  scoredFiles: number;
  outcomeCounts: Record<string, number>;
  failureKindCounts: Record<string, number>;
}
export interface ReportMeta { sinceDays: number; head: string; packages: string[] }

/** Rank existing, non-test lib TypeScript files by landings in `git log --first-parent --format= --name-only` output. */
export function rankChurn(nameLog: string, exists: (file: string) => boolean, n: number): Churn[] {
  const counts = new Map<string, number>();
  for (const line of nameLog.split('\n')) {
    const f = line.trim();
    if (!/^lib\/.+\.ts$/.test(f) || f.endsWith('.d.ts') || isTestFile(f)) continue;
    counts.set(f, (counts.get(f) ?? 0) + 1);
  }
  return [...counts].filter(([f]) => exists(f)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n).map(([file, commits]) => ({ file, commits }));
}

export function plantControl(source: string): string { return CONTROL_LINE + source; }

/** Stryker's mutation score: detected (killed, timeout) over detected plus undetected (survived, no coverage). */
export function summarize(mutants: Mutant[]): { counts: Record<string, number>; score: number | undefined; survivors: Mutant[] } {
  const counts: Record<string, number> = {};
  for (const m of mutants) counts[m.status] = (counts[m.status] ?? 0) + 1;
  const detected = (counts.Killed ?? 0) + (counts.Timeout ?? 0);
  const undetected = (counts.Survived ?? 0) + (counts.NoCoverage ?? 0);
  const survivors = mutants.filter(m => m.status === 'Survived')
    .sort((a, b) => a.location.start.line - b.location.start.line || a.location.start.column - b.location.start.column);
  return { counts, score: detected + undetected ? detected / (detected + undetected) : undefined, survivors };
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const NODE_VERSION_LINE_RE = /^Node\.js v\d+\.\d+\.\d+$/;
const STRYKER_LOG_LINE_RE = /^\d{2}:\d{2}:\d{2}\s+\(\d+\)\s+(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\b/;

function isTimeoutError(err: Error | null | undefined): boolean {
  if (!err) return false;
  return (err as NodeJS.ErrnoException).code === 'ETIMEDOUT' || /\bETIMEDOUT\b/i.test(err.message);
}

/** Classify a Stryker failure or budget timeout from its cleaned log, exit status, and spawn error. */
export function classifyStrykerFailure(
  log: string,
  opts: { status: number | null; error?: Error | null; budgetMin: number },
): { outcome: 'failed' | 'unfinished'; failureKind: FailureKind; detail: string } {
  if (opts.status === 124 || opts.status === 137 || isTimeoutError(opts.error)) {
    return {
      outcome: 'unfinished',
      failureKind: 'runtime_timeout',
      detail: `runtime timeout: stopped at the ${opts.budgetMin}-minute file budget`,
    };
  }
  const clean = log.replace(ANSI_RE, '');
  if (/Initial test run timed out!|Dry run timed out:/i.test(clean)) {
    const bunTimeout = clean.match(/Dry run timed out:([^\n]+)/i)?.[1]?.trim();
    const configured = bunTimeout?.match(/bun\.timeout is (\d+ms)/i)?.[1];
    const killedAt = bunTimeout?.match(/at its (\d+ms) limit/i)?.[1];
    const detail = configured
      ? `initial test run timed out (bun.timeout ${configured}${killedAt ? `, killed at ${killedAt}` : ''})`
      : 'initial test run timed out';
    return { outcome: 'failed', failureKind: 'initial_timeout', detail };
  }
  if (/One or more tests failed in the initial test run:|There were failed tests in the initial test run/i.test(clean)) {
    const firstLine = clean.match(/One or more tests failed in the initial test run:\s*\n([^\n]+)/i)?.[1]?.trim();
    const failingTest = firstLine && !STRYKER_LOG_LINE_RE.test(firstLine) ? firstLine : undefined;
    const loc = clean.match(/\bat\s+[^\n]*\((?:[^\n()]*[\\/])?((?:test|design|browse|crew)\/[^:\s()]+:\d+)(?::\d+)?\)/)?.[1];
    const where = loc ? ` (${loc})` : '';
    return {
      outcome: 'failed',
      failureKind: 'initial_assertion_failure',
      detail: failingTest ? `initial test run failed${where}: ${failingTest}` : `initial test run failed${where}`,
    };
  }
  if (/ParseError:|Parse error in\s|\bERROR\s+(?:Instrumenter|MutantInstrumenterExecutor)\b/i.test(clean)
    || (!/DryRunExecutor/.test(clean) && /\bSyntaxError:/i.test(clean))) {
    const instrLine = clean.split('\n').map(l => l.trim()).find(l =>
      /ParseError:|Parse error in\s|\bSyntaxError:|\bERROR\s+(?:Instrumenter|MutantInstrumenterExecutor)\b/i.test(l),
    );
    return {
      outcome: 'failed',
      failureKind: 'instrumentation_failure',
      detail: instrLine ? `instrumentation failed: ${instrLine}` : 'instrumentation failed',
    };
  }
  const lines = clean.split('\n').map(l => l.trim()).filter(Boolean);
  let summaryLine = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (NODE_VERSION_LINE_RE.test(line)) continue;
    if (/^at\s+/.test(line) || line === '^' || line === '{' || line === '}' || /^innerError:/.test(line)) continue;
    summaryLine = line;
    break;
  }
  const prefix = opts.error ? `stryker ${opts.error.message}` : `stryker exit ${opts.status ?? 'unknown'}`;
  const suffix = opts.status === 0 && !opts.error
    ? (summaryLine ? `missing report file (${summaryLine})` : 'missing report file')
    : summaryLine;
  return {
    outcome: 'failed',
    failureKind: 'stryker_error',
    detail: suffix ? `${prefix}: ${suffix}` : prefix,
  };
}

export function summarizeReport(results: FileResult[]): ReportSummary {
  const outcomeCounts: Record<string, number> = {};
  const failureKindCounts: Record<string, number> = {};
  for (const r of results) {
    outcomeCounts[r.outcome] = (outcomeCounts[r.outcome] ?? 0) + 1;
    if (r.failureKind) failureKindCounts[r.failureKind] = (failureKindCounts[r.failureKind] ?? 0) + 1;
  }
  const scoredFiles = results.filter(r => r.outcome === 'scored' && typeof r.score === 'number').length;
  return {
    usable: scoredFiles > 0,
    status: scoredFiles > 0 ? 'measured' : 'no usable measurement',
    totalFiles: results.length,
    scoredFiles,
    outcomeCounts,
    failureKindCounts,
  };
}

export function buildReportJson(results: FileResult[], meta: ReportMeta) {
  return {
    head: meta.head,
    sinceDays: meta.sinceDays,
    packages: meta.packages,
    measurement: summarizeReport(results),
    results,
  };
}

function formatCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .filter(([, n]) => n > 0)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, n]) => `${n} ${k}`)
    .join(', ');
}

const cell = (s: string) => '`' + s.replace(/\s+/g, ' ').slice(0, 80).replace(/[^\x20-\x7e]/g, '?').replace(/[`|]/g, '?') + '`';

export function renderMarkdown(results: FileResult[], meta: ReportMeta): string {
  const report = summarizeReport(results);
  const outcomes = formatCounts(report.outcomeCounts);
  const failures = formatCounts(report.failureKindCounts);
  const parts = [outcomes, failures ? `failures: ${failures}` : ''].filter(Boolean).join('; ');
  const statusLine = report.usable
    ? `Status: **${report.status}** — ${report.scoredFiles} of ${report.totalFiles} files scored${parts ? ` (${parts})` : ''}.`
    : `Status: **${report.status}** — 0 of ${report.totalFiles} files scored (not a 0% mutation score${parts ? `; ${parts}` : ''}).`;
  const lines = [
    '## Mutation report (report-only)', '',
    statusLine, '',
    `The lib files with the most landings in the last ${meta.sinceDays} days at ${meta.head.slice(0, 12)}; ${meta.packages.join(', ')}. A file no test imports ("no tests") or with nothing to mutate ("no mutants") is listed and the next file takes its place; at most ${MAX_TESTS} test files run per file.`,
    'A survivor is a small wrong edit that every selected test still passed. Stryker\'s conventional score counts Timeout as detected, but a timeout is not proof that a named assertion noticed a missing save. Nothing here blocks a merge.', '',
    '| file | landings | tests | outcome | killed | survived | no coverage | timeout | score | minutes |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of results) {
    const c = r.counts ?? {};
    const n = (k: string) => (r.counts ? String(c[k] ?? 0) : '-');
    lines.push(`| ${cell(r.file)} | ${r.commits} | ${r.tests.length}${r.testsFound > r.tests.length ? ` of ${r.testsFound}` : ''} (${r.testSource}) | ${r.outcome}${r.detail ? ': ' + r.detail.replace(/[|\n]/g, ' ').slice(0, 120) : ''} | ${n('Killed')} | ${n('Survived')} | ${n('NoCoverage')} | ${n('Timeout')} | ${r.score === undefined ? '-' : (r.score * 100).toFixed(1) + '%'} | ${r.minutes ?? '-'} |`);
  }
  for (const r of results) {
    if (!r.survivors?.length) continue;
    lines.push('', `### Survivors in ${cell(r.file)} (${r.survivors.length}${r.survivors.length > SURVIVORS_SHOWN ? `, first ${SURVIVORS_SHOWN} by line` : ''})`, '');
    for (const m of r.survivors.slice(0, SURVIVORS_SHOWN))
      lines.push(`- line ${m.location.start.line}: ${m.mutatorName}${m.replacement === undefined ? '' : ' → ' + cell(m.replacement)}`);
  }
  return lines.join('\n') + '\n';
}

function fail(msg: string): never {
  process.stderr.write(`mutation-report: ${msg}\n`);
  process.exit(1);
}

function git(args: string[]): string {
  const r = spawnSync('git', args, { encoding: 'utf-8', timeout: 120_000, maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) fail(`git ${args[0]} failed: ${r.error?.message ?? (r.stderr ?? '').trim().slice(0, 300)}`);
  return r.stdout;
}

function restoreTree(): void {
  git(['checkout', '--', '.']);
  fs.rmSync('.stryker-tmp', { recursive: true, force: true });
  if (git(['status', '--porcelain', '--untracked-files=no']).trim()) fail('the tree is still dirty after restoring it; stopping');
}

function selectTests(graph: ReturnType<typeof buildGraph>, file: string): Pick<FileResult, 'tests' | 'testsFound' | 'testSource'> {
  const direct = [...new Set((graph.reverse.get(file) ?? []).map(e => e.from).filter(f => graph.tests.has(f) && f.startsWith('test/')))].sort();
  const found = direct.length ? direct : testsFor(graph, file).tests.filter(f => f.startsWith('test/')).sort();
  return { tests: found.slice(0, MAX_TESTS), testsFound: found.length, testSource: direct.length ? 'direct' : found.length ? 'transitive' : 'none' };
}

interface RunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

const MAX_CAPTURED_CHARS = 4 * 1024 * 1024;
let activeChild: ChildProcess | null = null;
let interruptedSignal: NodeJS.Signals | null = null;

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid && process.platform !== 'win32') {
    try { process.kill(-child.pid, signal); return; } catch {}
  }
  try { child.kill(signal); } catch {}
}

function appendCapped(acc: string, chunk: string): string {
  const next = acc + chunk;
  return next.length > MAX_CAPTURED_CHARS ? next.slice(next.length - MAX_CAPTURED_CHARS) : next;
}

function runCommand(cmd: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    activeChild = child;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killEscalation: ReturnType<typeof setTimeout> | undefined;
    const finish = (res: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      if (activeChild === child) activeChild = null;
      resolve(res);
    };
    child.stdout?.on('data', (d: Buffer | string) => { stdout = appendCapped(stdout, d.toString()); });
    child.stderr?.on('data', (d: Buffer | string) => { stderr = appendCapped(stderr, d.toString()); });
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      killEscalation = setTimeout(() => killProcessTree(child, 'SIGKILL'), 5_000);
    }, Math.max(1_000, timeoutMs));
    child.on('error', err => finish({ status: null, signal: null, stdout, stderr, error: err }));
    child.on('close', (status, signal) => {
      const error = timedOut ? Object.assign(new Error(`${cmd} timed out after ${timeoutMs}ms (ETIMEDOUT)`), { code: 'ETIMEDOUT' }) : undefined;
      finish({ status, signal, stdout, stderr, error });
    });
  });
}

/** Resolve GNU timeout/gtimeout when present, or fall back to running node directly under runCommand's process-group timeout. */
export function buildStrykerCommand(
  strykerBin: string,
  configFile: string,
  budgetS: number,
  which: (cmd: string) => string | null = cmd => Bun.which(cmd),
): { cmd: string; args: string[]; timeoutMs: number } {
  const timeoutBin = which('timeout') ?? which('gtimeout');
  if (timeoutBin) {
    return {
      cmd: timeoutBin,
      args: ['--kill-after=60', String(budgetS), 'node', strykerBin, 'run', configFile],
      timeoutMs: (budgetS + 120) * 1000,
    };
  }
  return {
    cmd: 'node',
    args: [strykerBin, 'run', configFile],
    timeoutMs: budgetS * 1000,
  };
}

function runTests(tests: string[], deadline: number): Promise<RunResult> {
  return runCommand(
    process.execPath,
    ['test', ...tests.map(t => './' + t), `--timeout=${FREE_TEST_TIMEOUT_MS}`],
    Math.max(1_000, Math.min(CONTROL_MS, deadline - Date.now())),
  );
}

async function mutateFile(c: Churn, sel: Pick<FileResult, 'tests' | 'testsFound' | 'testSource'>, o: { strykerDir: string; outDir: string; budgetMs: number; concurrency: number }): Promise<FileResult> {
  const started = Date.now();
  const deadline = started + o.budgetMs;
  const base: FileResult = { ...c, ...sel, outcome: 'failed' };
  const budgetMin = Math.round(o.budgetMs / 60_000);
  const baseline = await runTests(sel.tests, deadline);
  if (interruptedSignal) return { ...base, outcome: 'unfinished', detail: `interrupted by ${interruptedSignal}` };
  if (baseline.error) {
    return {
      ...base,
      outcome: 'unfinished',
      failureKind: isTimeoutError(baseline.error) ? 'baseline_timeout' : 'baseline_failed',
      detail: `the selected tests did not finish unedited: ${baseline.error.message}`,
    };
  }
  if (baseline.status !== 0) {
    return { ...base, failureKind: 'baseline_failed', detail: `the selected tests fail before any edit (exit ${baseline.status})` };
  }
  let control: RunResult;
  try {
    fs.writeFileSync(c.file, plantControl(fs.readFileSync(c.file, 'utf-8')));
    control = await runTests(sel.tests, deadline);
  } finally {
    restoreTree();
  }
  if (interruptedSignal) return { ...base, outcome: 'unfinished', detail: `interrupted by ${interruptedSignal}` };
  if (control.error) {
    return {
      ...base,
      failureKind: isTimeoutError(control.error) ? 'control_timeout' : 'control_failed',
      detail: `positive control did not finish: ${control.error.message}`,
    };
  }
  if (control.status === 0 || !`${control.stdout}${control.stderr}`.includes(CONTROL_MESSAGE))
    return { ...base, outcome: 'control survived', detail: 'the selected tests did not fail on the planted throw' };

  const slug = c.file.replace(/[^a-zA-Z0-9]+/g, '-');
  const reportFile = path.join(o.outDir, `${slug}.json`);
  const configFile = path.join(o.outDir, `${slug}.stryker.json`);
  fs.writeFileSync(configFile, JSON.stringify({
    appendPlugins: [path.join(o.strykerDir, 'node_modules/@hughescr/stryker-bun-runner/dist/index.js')],
    testRunner: 'bun', mutate: [c.file], inPlace: true, ignoreStatic: true,
    bun: { testFiles: sel.tests, timeout: 60_000 },
    reporters: ['progress-append-only', 'json'], jsonReporter: { fileName: reportFile },
    concurrency: o.concurrency, timeoutMS: 30_000, tempDirName: '.stryker-tmp',
  }, null, 2));
  const budgetS = Math.round((deadline - Date.now()) / 1000);
  if (budgetS < 60) {
    return { ...base, outcome: 'unfinished', failureKind: 'runtime_timeout', detail: `runtime timeout: the controls used the ${budgetMin}-minute file budget` };
  }
  const strykerCmd = buildStrykerCommand(
    path.join(o.strykerDir, 'node_modules/@stryker-mutator/core/bin/stryker.js'),
    configFile,
    budgetS,
  );
  let run: RunResult;
  try {
    run = await runCommand(strykerCmd.cmd, strykerCmd.args, strykerCmd.timeoutMs);
  } finally {
    restoreTree();
  }
  if (interruptedSignal) return { ...base, outcome: 'unfinished', detail: `interrupted by ${interruptedSignal}` };
  const strykerLog = (run.stdout ?? '') + (run.stderr ?? '');
  fs.writeFileSync(path.join(o.outDir, `${slug}.log`), strykerLog);
  const minutes = Math.round((Date.now() - started) / 60_000);
  if (run.status === 124 || run.status === 137 || run.error || run.status !== 0 || !fs.existsSync(reportFile)) {
    return { ...base, ...classifyStrykerFailure(strykerLog, { status: run.status, error: run.error, budgetMin }), minutes };
  }
  let mutants: Mutant[];
  try {
    mutants = Object.values((JSON.parse(fs.readFileSync(reportFile, 'utf-8')) as { files: Record<string, { mutants: Mutant[] }> }).files).flatMap(f => f.mutants);
  } catch (error) {
    return { ...base, failureKind: 'unreadable_report', detail: `unreadable Stryker report: ${String(error).slice(0, 120)}`, minutes };
  }
  if (!mutants.length) return { ...base, outcome: 'no mutants', detail: 'Stryker found nothing to mutate (a data-only file)', minutes };
  const summary = summarize(mutants);
  if (summary.score === undefined) return { ...base, outcome: 'no mutants', detail: 'Stryker found no scoreable mutants', minutes };
  return { ...base, outcome: 'scored', ...summary, minutes };
}

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const v = argv[i + 1];
  if (!v || v.startsWith('--')) fail(`${name} needs a value`);
  return v;
}

function intArg(argv: string[], name: string, fallback: number): number {
  const v = arg(argv, name);
  if (v === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(v)) fail(`${name} must be a positive integer`);
  return Number(v);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (!argv.includes('--throwaway-checkout')) fail('Stryker edits files in place; pass --throwaway-checkout and run only in a disposable checkout');
  const strykerDir = arg(argv, '--stryker-dir'), outDir = arg(argv, '--out-dir'), summaryFile = arg(argv, '--summary-file'), only = arg(argv, '--only');
  if (!strykerDir || !outDir) fail('--stryker-dir and --out-dir are required');
  const files = intArg(argv, '--files', 5), sinceDays = intArg(argv, '--since-days', 30);
  const budgetMs = intArg(argv, '--file-budget-min', 55) * 60_000, concurrency = intArg(argv, '--concurrency', 4);
  process.chdir(git(['rev-parse', '--show-toplevel']).trim());
  const dirty = git(['status', '--porcelain', '--untracked-files=no']).split('\n').filter(Boolean).map(l => l.slice(3));
  if (dirty.length) fail(`the checkout has uncommitted changes (${dirty.slice(0, 10).join(', ')}${dirty.length > 10 ? `, and ${dirty.length - 10} more` : ''}); use a clean disposable checkout`);
  const resolvedOut = path.resolve(outDir);
  const rel = path.relative(process.cwd(), resolvedOut);
  if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) fail('--out-dir must be outside the checkout');
  fs.mkdirSync(resolvedOut, { recursive: true });
  const head = git(['rev-parse', 'HEAD']).trim();
  const ranked = rankChurn(git(['log', '--first-parent', `--since=${sinceDays} days ago`, '--format=', '--name-only', 'HEAD', '--', 'lib']), f => fs.existsSync(f), Number.MAX_SAFE_INTEGER);
  const churn = only ? ranked.filter(c => c.file === only) : ranked;
  if (only && !churn.length) fail(`--only ${only} is not a lib file landed in the last ${sinceDays} days`);
  if (!churn.length) fail(`no lib files landed in the last ${sinceDays} days (is this a shallow clone?)`);
  const graph = buildGraph(process.cwd());
  const results: FileResult[] = [];
  const write = () => {
    const meta: ReportMeta = { sinceDays, head, packages: STRYKER_PACKAGES };
    const md = renderMarkdown(results, meta);
    fs.writeFileSync(path.join(resolvedOut, 'mutation-report.md'), md);
    fs.writeFileSync(path.join(resolvedOut, 'mutation-report.json'), JSON.stringify(buildReportJson(results, meta), null, 2));
    return md;
  };
  const onSignal = (sig: NodeJS.Signals) => {
    interruptedSignal = sig;
    if (activeChild) {
      const target = activeChild;
      killProcessTree(target, sig);
      setTimeout(() => killProcessTree(target, 'SIGKILL'), 2_000).unref();
      return;
    }
    restoreTree();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    for (const c of churn) {
      if (interruptedSignal) break;
      if (results.filter(r => r.outcome !== 'no tests' && r.outcome !== 'no mutants').length >= files) break;
      const sel = selectTests(graph, c.file);
      const r = sel.tests.length ? await mutateFile(c, sel, { strykerDir: path.resolve(strykerDir), outDir: resolvedOut, budgetMs, concurrency }) : { ...c, ...sel, outcome: 'no tests' as const };
      if (interruptedSignal) break;
      results.push(r);
      write();
      process.stdout.write(`MUTATION_FILE: file=${r.file} outcome=${r.outcome.replace(/ /g, '_')}${r.failureKind ? ` failure_kind=${r.failureKind}` : ''} tests=${r.tests.length} survived=${r.counts?.Survived ?? '-'} score=${r.score === undefined ? '-' : r.score.toFixed(3)}\n`);
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    restoreTree();
  }
  if (interruptedSignal) process.exit(interruptedSignal === 'SIGINT' ? 130 : 143);
  const md = write();
  if (summaryFile) fs.appendFileSync(summaryFile, md);
  process.stdout.write(md);
}

if (import.meta.main) {
  main().catch(err => {
    try { restoreTree(); } catch {}
    fail(err instanceof Error ? err.message : String(err));
  });
}
