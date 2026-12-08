import * as path from 'node:path';
import { classifyCommandTokens, extractCommandSegments } from './verify-cmd-check';

export type ParityRunnerKind =
  | 'bun'
  | 'cargo'
  | 'go'
  | 'pytest'
  | 'unittest'
  | 'jest'
  | 'vitest'
  | 'mocha'
  | 'unknown';

export interface ParityTestSummary {
  filesExecuted: string[];
  executedCases: number;
  passedCases: number;
  skippedCases: number;
  failedCases: number;
  structured: boolean;
}

export interface ParseParityTestSummaryOpts {
  commandSelectsFiles?: boolean;
  commandArgv?: readonly string[];
  allowStructuredMarker?: boolean;
}

export function parityCmdSelectsFiles(spec: { argv: readonly string[] }): boolean {
  return spec.argv.some((a) => a.includes('{file}') || a.includes('{files}'));
}

export function relativizeBatchForCmdCwd(
  batch: readonly string[],
  cwd: string | undefined,
): { cmdBatch: string[]; toRepoPath: (executedPath: string) => string } {
  const cmdCwd = cwd?.replace(/\\/g, '/').replace(/\/+$/, '');
  const cmdBatch = cmdCwd ? batch.map((f) => path.posix.relative(cmdCwd, f)) : [...batch];
  const repoPathOf = new Map<string, string>();
  for (let i = 0; i < cmdBatch.length; i += 1) {
    const c = cmdBatch[i]!;
    const orig = batch[i]!;
    repoPathOf.set(c, orig);
    repoPathOf.set(normHeader(c), orig);
  }
  return {
    cmdBatch,
    toRepoPath: (f: string) => repoPathOf.get(f) ?? repoPathOf.get(normHeader(f)) ?? f,
  };
}

const RUNNER_SIGNAL_RE =
  /(?:^test result:\s+\S+\.\s+\d+\s+passed;|^[ \t]*---\s+(?:PASS|SKIP|FAIL):\s+\S+|^(?:PASS|FAIL)\s+\S+\.[a-z0-9]+|^(?:ok|FAIL)\s+\S+\s+(?:\d+(?:\.\d+)?s|\[build failed\])|^\d+\s+(?:pass(?:ed|ing)?|skip(?:ped|ping)?|ignored|pending|todo|fail(?:ed|ing)?)\b|^Tests:?\s+\d+\s+(?:passed|failed|skipped|todo)|^=+\s+.*\d+\s+(?:passed|failed|skipped|xfailed|xpassed|deselected|errors?)|^\((?:pass|fail|skip|todo)\)\s|\bran\s+\d+\s+tests?\b)/im;

const STRICT_ZERO_TEST_RE =
  /\bran\s+0\s+tests?\b|\b0\s+tests?\s+ran\b|\bcollected\s+0\s+items?\b|\btests:\s+0\s+total\b|\bno\s+tests?\s+(?:found|ran|collected|to\s+run)\b/i;

const ZERO_TEST_RE =
  /\bran\s+0\s+tests?\b|\b0\s+tests?\s+ran\b|\brunning\s+0\s+tests?\b|\bcollected\s+0\s+items?\b|\btests:\s+0\s+total\b|\bno\s+tests?\s+(?:found|ran|collected|to\s+run)\b|\[no\s+test\s+files\]/i;

const RUNNER_BANNER_RE =
  /(?:^bun test v\d|^=+\s*test session starts\s*=+|^\s*Running\s+(?:(?:unittests|benches)\s+)?[^\s()]+\.rs\b|^[^\s:]+\.(?:test|spec)\.[a-z0-9]+:$)/im;

function emptySummary(): ParityTestSummary {
  return { filesExecuted: [], executedCases: 0, passedCases: 0, skippedCases: 0, failedCases: 0, structured: false };
}

function cmdBasename(raw: string): string {
  const leaf = raw.replace(/\\/g, '/').split('/').pop() ?? raw;
  return leaf.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
}

function skipCmdFlags(tokens: readonly string[], startIdx: number, valueFlags: ReadonlySet<string>): number {
  let i = startIdx;
  while (i < tokens.length) {
    const a = tokens[i]!;
    if (a === '--') return i + 1;
    if (a.startsWith('-')) {
      i += valueFlags.has(a) ? 2 : 1;
      continue;
    }
    break;
  }
  return i;
}

export function inferParityRunner(argv: readonly string[] | undefined): ParityRunnerKind {
  if (!argv || argv.length === 0) return 'unknown';
  const active = extractCommandSegments({ argv: [...argv] }).filter((seg) => classifyCommandTokens(seg) !== 'plumbing');
  if (active.length !== 1) return 'unknown';
  const toks = active[0]!;
  if (toks.length === 0) return 'unknown';
  const base = cmdBasename(toks[0]!);
  if (base === 'bun') {
    const idx = skipCmdFlags(toks, 1, new Set(['--config', '-c', '--cwd', '--env-file', '--preload', '-r']));
    return toks[idx] === 'test' ? 'bun' : 'unknown';
  }
  if (base === 'cargo') {
    let idx = 1;
    while (idx < toks.length && (toks[idx]!.startsWith('+') || toks[idx]!.startsWith('-'))) {
      const a = toks[idx]!;
      idx += a === '--manifest-path' || a === '--color' || a === '-Z' || a === '-C' ? 2 : 1;
    }
    const sub = toks[idx];
    return sub === 'test' || sub === 't' || sub === 'nextest' ? 'cargo' : 'unknown';
  }
  if (base === 'go') {
    const idx = skipCmdFlags(toks, 1, new Set(['-C']));
    return toks[idx] === 'test' ? 'go' : 'unknown';
  }
  if (base === 'pytest' || base === 'py.test') return 'pytest';
  if (base === 'jest') return 'jest';
  if (base === 'vitest') return 'vitest';
  if (base === 'mocha') return 'mocha';
  if (base === 'python' || base === 'python3' || base === 'py') {
    let i = 1;
    while (i < toks.length && toks[i]!.startsWith('-')) {
      const a = toks[i]!;
      if (a === '-m' && i + 1 < toks.length) {
        const mod = toks[i + 1]!.toLowerCase();
        if (mod === 'pytest') return 'pytest';
        if (mod === 'unittest') return 'unittest';
        return 'unknown';
      }
      if (a === '-c') return 'unknown';
      i += a === '-W' || a === '-X' ? 2 : 1;
    }
  }
  return 'unknown';
}

function detectObservedRunnerBanner(stdoutText: string, stderrText: string): ParityRunnerKind | null {
  const combined = stderrText ? stdoutText + '\n' + stderrText : stdoutText;
  if (/^bun test v\d/m.test(combined)) return 'bun';
  if (/^=+\s*test session starts\s*=+/im.test(combined)) return 'pytest';
  if (/^\s*Running\s+(?:(?:unittests|benches)\s+)?[^\s()]+\.rs\b/m.test(combined)) return 'cargo';
  return null;
}

function normHeader(s: string): string {
  return s.replace(/\\/g, '/').replace(/^\.\//, '');
}

function parseStrictNonNegInt(raw: unknown, fallback: number): number | null {
  if (raw === undefined) return fallback;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  return null;
}

function extractStructuredReport(
  stdoutText: string,
  stderrText: string,
  allowStructured: boolean,
  allowStructuredMarker: boolean,
): Record<string, unknown> | null {
  if (!allowStructured) return null;
  // Never let pure JSON stdout mask contradictory test-runner banners, signals, or zero-test output on stderr.
  if (stderrText && (RUNNER_SIGNAL_RE.test(stderrText) || ZERO_TEST_RE.test(stderrText) || RUNNER_BANNER_RE.test(stderrText))) {
    return null;
  }
  if (stdoutText.startsWith('{') && stdoutText.endsWith('}')) {
    try {
      const parsed = JSON.parse(stdoutText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not pure JSON.
    }
  }
  if (!allowStructuredMarker) return null;
  const combined = stderrText ? stdoutText + '\n' + stderrText : stdoutText;
  if (RUNNER_SIGNAL_RE.test(combined) || ZERO_TEST_RE.test(combined) || RUNNER_BANNER_RE.test(combined)) return null;
  for (const text of [stdoutText, stderrText]) {
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line.startsWith('PORT_PARITY_REPORT:')) continue;
      try {
        const parsed = JSON.parse(line.slice('PORT_PARITY_REPORT:'.length).trim());
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Ignore malformed marker.
      }
    }
  }
  return null;
}

function parseStructuredSummary(
  jsonObj: Record<string, unknown>,
  requestedFiles: readonly string[],
  allowSingleFileFallback: boolean,
): ParityTestSummary {
  const passed = parseStrictNonNegInt(jsonObj.passed_cases ?? jsonObj.passed, 0);
  const skipped = parseStrictNonNegInt(jsonObj.skipped_cases ?? jsonObj.skipped, 0);
  const failed = parseStrictNonNegInt(jsonObj.failed_cases ?? jsonObj.failed, 0);
  if (passed === null || skipped === null || failed === null) {
    return { filesExecuted: [], executedCases: 0, passedCases: 0, skippedCases: 0, failedCases: 1, structured: true };
  }
  const sum = passed + skipped + failed;
  const executed = parseStrictNonNegInt(jsonObj.executed_cases ?? jsonObj.executed, sum);
  if (executed === null || executed !== sum) {
    return { filesExecuted: [], executedCases: 0, passedCases: 0, skippedCases: 0, failedCases: 1, structured: true };
  }
  const filesExecuted = Array.isArray(jsonObj.files_executed)
    ? jsonObj.files_executed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : allowSingleFileFallback && requestedFiles.length <= 1
      ? [...requestedFiles]
      : [];
  return {
    filesExecuted,
    executedCases: executed,
    passedCases: passed,
    skippedCases: skipped,
    failedCases: failed,
    structured: true,
  };
}

interface CargoStreamScan {
  headers: Array<string | null>;
  results: Array<{ p: number; f: number; s: number }>;
  interleavedFiles: string[];
}

function scanCargoStream(stream: string): CargoStreamScan {
  const cargoLineRe = /^test result:\s+\S+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored/i;
  const runningRe = /^\s*Running\s+(?:(?:unittests|benches)\s+)?([^\s()]+\.rs)\b/;
  const docTestsRe = /^\s*Doc-tests\s+\S+/;
  const headers: Array<string | null> = [];
  const results: Array<{ p: number; f: number; s: number }> = [];
  const interleavedFiles = new Set<string>();
  let currentFile: string | null = null;
  for (const rawLine of stream.split(/\r?\n/)) {
    const rm = runningRe.exec(rawLine);
    if (rm) {
      currentFile = normHeader(rm[1]!);
      headers.push(currentFile);
      continue;
    }
    if (docTestsRe.test(rawLine)) {
      currentFile = null;
      headers.push(null);
      continue;
    }
    const cm = cargoLineRe.exec(rawLine.trim());
    if (cm) {
      const p = Number.parseInt(cm[1]!, 10);
      const f = Number.parseInt(cm[2]!, 10);
      const s = Number.parseInt(cm[3]!, 10);
      results.push({ p, f, s });
      if (currentFile && p + f + s > 0) interleavedFiles.add(currentFile);
      currentFile = null;
    }
  }
  return { headers, results, interleavedFiles: [...interleavedFiles] };
}

function parseCargoOutput(
  stdoutText: string,
  stderrText: string,
  requestedFiles: readonly string[],
  allowSingleFileFallback: boolean,
): ParityTestSummary | null {
  const outScan = scanCargoStream(stdoutText);
  const errScan = stderrText ? scanCargoStream(stderrText) : { headers: [], results: [], interleavedFiles: [] };
  const allResults = [...outScan.results, ...errScan.results];
  if (allResults.length === 0) {
    const combined = stderrText ? stdoutText + '\n' + stderrText : stdoutText;
    const nx = /^Summary\s+\[[^\]]+\]\s+(\d+)\s+tests?\s+run:\s+(\d+)\s+passed(?:,\s+(\d+)\s+failed)?(?:,\s+(\d+)\s+skipped)?/im.exec(combined);
    if (!nx) return null;
    const passed = Number.parseInt(nx[2]!, 10);
    const failed = nx[3] ? Number.parseInt(nx[3], 10) : 0;
    const skipped = nx[4] ? Number.parseInt(nx[4], 10) : 0;
    const executed = Math.max(Number.parseInt(nx[1]!, 10), passed + failed + skipped);
    return {
      filesExecuted: allowSingleFileFallback && requestedFiles.length <= 1 ? [...requestedFiles] : [],
      executedCases: executed,
      passedCases: passed,
      skippedCases: skipped,
      failedCases: failed,
      structured: false,
    };
  }

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const r of allResults) {
    passed += r.p;
    failed += r.f;
    skipped += r.s;
  }

  const sawHeader = outScan.headers.length > 0 || errScan.headers.length > 0;
  const executedFiles = new Set<string>();
  if (outScan.headers.length > 0 && outScan.results.length > 0) {
    for (const f of outScan.interleavedFiles) executedFiles.add(f);
  }
  if (errScan.headers.length > 0 && errScan.results.length > 0) {
    for (const f of errScan.interleavedFiles) executedFiles.add(f);
  }
  // Real Cargo writes Running/Doc-tests headers to stderr and test result lines to stdout in 1:1 order.
  if (errScan.headers.length > 0 && errScan.results.length === 0 && outScan.headers.length === 0 && outScan.results.length > 0) {
    if (errScan.headers.length === outScan.results.length) {
      for (let i = 0; i < outScan.results.length; i++) {
        const hdr = errScan.headers[i];
        const r = outScan.results[i]!;
        if (hdr && r.p + r.f + r.s > 0) executedFiles.add(hdr);
      }
    }
  } else if (outScan.headers.length > 0 && outScan.results.length === 0 && errScan.headers.length === 0 && errScan.results.length > 0) {
    if (outScan.headers.length === errScan.results.length) {
      for (let i = 0; i < errScan.results.length; i++) {
        const hdr = outScan.headers[i];
        const r = errScan.results[i]!;
        if (hdr && r.p + r.f + r.s > 0) executedFiles.add(hdr);
      }
    }
  }

  const filesExecuted = sawHeader
    ? [...executedFiles]
    : allowSingleFileFallback && requestedFiles.length <= 1
      ? [...requestedFiles]
      : [];
  return {
    filesExecuted,
    executedCases: passed + skipped + failed,
    passedCases: passed,
    skippedCases: skipped,
    failedCases: failed,
    structured: false,
  };
}

function collectExecutedFileHeaders(text: string, runner: ParityRunnerKind): string[] {
  const files = new Set<string>();
  if (runner === 'unknown' || runner === 'bun') {
    const allBunHeaders = new Set<string>();
    const bunFilesWithCases = new Set<string>();
    let sawAnyBunCase = false;
    const bunHeaderRe = /^([^\s:]+\.(?:test|spec)\.[a-z0-9]+):$/i;
    const bunCaseRe = /^(?:\((?:pass|fail|skip|todo)\)\s|[✓✗×✔✘]\s)/i;
    let activeBunFile: string | null = null;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      const bm = bunHeaderRe.exec(line);
      if (bm) {
        activeBunFile = normHeader(bm[1]!);
        allBunHeaders.add(activeBunFile);
        continue;
      }
      if (activeBunFile) {
        if (bunCaseRe.test(line)) {
          sawAnyBunCase = true;
          bunFilesWithCases.add(activeBunFile);
        } else if (/^\d+\s+(?:pass|fail|skip|todo)\b|^Ran\s+\d+\s+tests?\b/i.test(line)) {
          activeBunFile = null;
        }
      }
    }
    for (const f of sawAnyBunCase ? bunFilesWithCases : allBunHeaders) files.add(f);
  }
  if (runner === 'unknown' || runner === 'jest' || runner === 'vitest') {
    for (const m of text.matchAll(/^(?:PASS|FAIL)\s+([^\s()]+\.[a-z0-9]+)(?:\s|$)/gm)) {
      files.add(normHeader(m[1]!));
    }
  }
  if (runner === 'unknown' || runner === 'pytest') {
    for (const m of text.matchAll(/^([^\s:]+\.py)::/gm)) {
      files.add(normHeader(m[1]!));
    }
  }
  return [...files];
}

function summaryLineMatchesRunner(line: string, runner: ParityRunnerKind): boolean {
  if (/^(?:\((?:pass|fail|skip|todo)\)|[✓✗×✔✘]|ok\s+\d+|not\s+ok\s+\d+)/i.test(line)) return false;
  if (runner === 'bun') {
    return /^\d+\s+(?:pass|fail|skip|todo)\b/i.test(line);
  }
  if (runner === 'pytest') {
    return /^=+\s+.*\d+\s+(?:passed|failed|skipped|xfailed|xpassed|deselected|errors?)\b/i.test(line);
  }
  if (runner === 'jest' || runner === 'vitest') {
    return /^(?:tests?:\s+|tests\s+(?:\d+\s+(?:passed|failed|skipped|todo)\s*\|?\s*)+\(\d+\))/i.test(line);
  }
  if (runner === 'mocha') {
    return /^\d+\s+(?:passing|failing|pending)\b/i.test(line);
  }
  return /^(?:\d+\s+(?:pass(?:ed|ing)?|skip(?:ped|ping)?|ignored|pending|todo|fail(?:ed|ing)?)\b|tests?:\s+|tests\s+(?:\d+\s+(?:passed|failed|skipped|todo)\s*\|?\s*)+\(\d+\)|=+\s+.*\d+\s+(?:passed|failed|skipped|xfailed|xpassed|deselected|errors?)\b)/i.test(line);
}

function parseRunnerSummaryLines(
  text: string,
  resolvedFiles: string[],
  runner: ParityRunnerKind = 'unknown',
): ParityTestSummary | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const summaryLines = lines.filter((l) => summaryLineMatchesRunner(l, runner));
  if (runner === 'bun') {
    const hasBunFooter = lines.some(
      (l) => /^\d+\s+fail\b/i.test(l) || /^Ran\s+\d+\s+tests?\s+across\s+\d+\s+files?/i.test(l),
    );
    if (!hasBunFooter) return null;
  }
  if (summaryLines.length === 0) return null;
  const scope = summaryLines.join('\n');
  const passMatches = [...scope.matchAll(/\b(\d+)\s+pass(?:ed|ing)?\b/gi)];
  const skipMatches = [...scope.matchAll(/\b(\d+)\s+(?:skip(?:ped|ping)?|ignored|pending|todo|xfailed|deselected)\b/gi)];
  const failMatches = [...scope.matchAll(/\b(\d+)\s+(?:fail(?:ed|ing)?|xpassed|errors?)\b/gi)];
  if (passMatches.length === 0 && skipMatches.length === 0 && failMatches.length === 0) return null;
  const passed = passMatches.reduce((acc, m) => acc + Number.parseInt(m[1]!, 10), 0);
  const skipped = skipMatches.reduce((acc, m) => acc + Number.parseInt(m[1]!, 10), 0);
  const failed = failMatches.reduce((acc, m) => acc + Number.parseInt(m[1]!, 10), 0);
  return {
    filesExecuted: resolvedFiles,
    executedCases: passed + skipped + failed,
    passedCases: passed,
    skippedCases: skipped,
    failedCases: failed,
    structured: false,
  };
}

function parseUnittestOutput(
  text: string,
  exitCode: number | null,
  resolvedFiles: string[],
): ParityTestSummary | null {
  const ranMatch = /^Ran\s+([1-9]\d*)\s+tests?\b/im.exec(text);
  if (!ranMatch) return null;
  const count = Number.parseInt(ranMatch[1]!, 10);
  const afterRan = text.slice(ranMatch.index + ranMatch[0].length);
  const statusMatch = /^(OK|FAILED)(?:\s*\(([^)]*)\))?\s*$/m.exec(afterRan);
  if (!statusMatch) {
    if (exitCode === 0) {
      return { filesExecuted: [], executedCases: 0, passedCases: 0, skippedCases: 0, failedCases: 0, structured: false };
    }
    return { filesExecuted: resolvedFiles, executedCases: count, passedCases: 0, skippedCases: 0, failedCases: count, structured: false };
  }
  const status = statusMatch[1]!;
  const details = statusMatch[2]?.trim() ?? '';
  let skipped = 0;
  let failed = 0;
  let unknownDetail = false;
  if (details) {
    for (const part of details.split(',')) {
      const m = /^\s*([a-z][a-z\s_-]*?)\s*=\s*(\d+)\s*$/i.exec(part);
      if (!m) {
        unknownDetail = true;
        continue;
      }
      const key = m[1]!.trim().toLowerCase();
      const val = Number.parseInt(m[2]!, 10);
      if (key === 'skipped' || key === 'expected failures') skipped += val;
      else if (key === 'failures' || key === 'errors' || key === 'unexpected successes') failed += val;
      else unknownDetail = true;
    }
  }
  if (unknownDetail) {
    return { filesExecuted: [], executedCases: 0, passedCases: 0, skippedCases: skipped, failedCases: Math.max(failed, 1), structured: false };
  }
  if (status === 'FAILED' || exitCode !== 0) {
    const effectiveFailed = failed > 0 ? failed : Math.max(1, count - skipped);
    const passed = Math.max(0, count - skipped - effectiveFailed);
    return {
      filesExecuted: resolvedFiles,
      executedCases: Math.max(count, passed + skipped + effectiveFailed),
      passedCases: passed,
      skippedCases: skipped,
      failedCases: effectiveFailed,
      structured: false,
    };
  }
  const passed = Math.max(0, count - skipped - failed);
  return {
    filesExecuted: resolvedFiles,
    executedCases: Math.max(count, passed + skipped + failed),
    passedCases: passed,
    skippedCases: skipped,
    failedCases: failed,
    structured: false,
  };
}

function parseGoVerboseOutput(
  text: string,
  exitCode: number | null,
  resolvedFiles: string[],
): ParityTestSummary | null {
  const goVerbosePass = [...text.matchAll(/^[ \t]*---\s+PASS:\s+\S+/gm)].length;
  const goVerboseSkip = [...text.matchAll(/^[ \t]*---\s+SKIP:\s+\S+/gm)].length;
  const goVerboseFail = [...text.matchAll(/^[ \t]*---\s+FAIL:\s+\S+/gm)].length;
  if (goVerbosePass + goVerboseSkip + goVerboseFail === 0) return null;
  if (exitCode === 0 && !/^=== RUN\s+\S+/m.test(text)) return null;
  return {
    filesExecuted: resolvedFiles,
    executedCases: goVerbosePass + goVerboseSkip + goVerboseFail,
    passedCases: goVerbosePass,
    skippedCases: goVerboseSkip,
    failedCases: goVerboseFail,
    structured: false,
  };
}

function parseGoPkgFailOutput(
  text: string,
  exitCode: number | null,
  resolvedFiles: string[],
): ParityTestSummary | null {
  const goPkgFail = [...text.matchAll(/^FAIL[\t ]+\S+[\t ]+\d+(?:\.\d+)?s(?:\s|$)/gm)].length;
  if (exitCode !== 0 && goPkgFail > 0 && !/\[build failed\]/.test(text)) {
    return {
      filesExecuted: resolvedFiles,
      executedCases: goPkgFail,
      passedCases: 0,
      skippedCases: 0,
      failedCases: goPkgFail,
      structured: false,
    };
  }
  return null;
}

function parseJestPassFallback(
  text: string,
  exitCode: number | null,
  resolvedFiles: string[],
): ParityTestSummary | null {
  const jestPass = exitCode === 0 ? [...text.matchAll(/^\s*PASS\s+\S+/gm)].length : 0;
  if (jestPass === 0) return null;
  return {
    filesExecuted: resolvedFiles,
    executedCases: jestPass,
    passedCases: jestPass,
    skippedCases: 0,
    failedCases: 0,
    structured: false,
  };
}

export function parseParityTestSummary(
  stdoutRaw: Buffer,
  exitCode: number | null,
  requestedFiles: readonly string[],
  stderrRaw?: Buffer,
  opts?: ParseParityTestSummaryOpts,
): ParityTestSummary {
  const allowSingleFileFallback = opts?.commandSelectsFiles !== false;
  const stdoutText = stdoutRaw.toString('utf8').trim();
  const stderrText = stderrRaw ? stderrRaw.toString('utf8').trim() : '';
  const expectedRunner = inferParityRunner(opts?.commandArgv);
  const observedRunner = expectedRunner === 'unknown' ? detectObservedRunnerBanner(stdoutText, stderrText) : null;
  const effectiveRunner: ParityRunnerKind = expectedRunner !== 'unknown' ? expectedRunner : (observedRunner ?? 'unknown');

  const jsonObj = extractStructuredReport(
    stdoutText,
    stderrText,
    effectiveRunner === 'unknown',
    Boolean(opts?.allowStructuredMarker),
  );
  if (jsonObj) return parseStructuredSummary(jsonObj, requestedFiles, allowSingleFileFallback);

  const text = stderrText ? stdoutText + '\n' + stderrText : stdoutText;
  const fileHeaders = collectExecutedFileHeaders(text, effectiveRunner);
  const resolvedFiles =
    fileHeaders.length > 0 ? fileHeaders : allowSingleFileFallback && requestedFiles.length <= 1 ? [...requestedFiles] : [];

  if (effectiveRunner === 'go') {
    const goVerbose = parseGoVerboseOutput(text, exitCode, resolvedFiles);
    if (goVerbose) return goVerbose;
    if (STRICT_ZERO_TEST_RE.test(text)) return emptySummary();
    return parseGoPkgFailOutput(text, exitCode, resolvedFiles) ?? emptySummary();
  }
  if (STRICT_ZERO_TEST_RE.test(text)) return emptySummary();

  if (effectiveRunner === 'cargo') {
    return parseCargoOutput(stdoutText, stderrText, requestedFiles, allowSingleFileFallback) ?? emptySummary();
  }
  if (effectiveRunner === 'unittest') {
    if (ZERO_TEST_RE.test(text)) return emptySummary();
    return parseUnittestOutput(text, exitCode, resolvedFiles) ?? emptySummary();
  }
  if (effectiveRunner === 'bun' || effectiveRunner === 'pytest' || effectiveRunner === 'vitest' || effectiveRunner === 'mocha') {
    if (ZERO_TEST_RE.test(text)) return emptySummary();
    return parseRunnerSummaryLines(text, resolvedFiles, effectiveRunner) ?? emptySummary();
  }
  if (effectiveRunner === 'jest') {
    if (ZERO_TEST_RE.test(text)) return emptySummary();
    return parseRunnerSummaryLines(text, resolvedFiles, 'jest') ?? parseJestPassFallback(text, exitCode, resolvedFiles) ?? emptySummary();
  }

  // Unknown/custom wrapper: evaluate runner summaries together so spoofed Cargo/Go lines never override real runner skips/failures.
  const cargo = parseCargoOutput(stdoutText, stderrText, requestedFiles, allowSingleFileFallback);
  const goVerbose = parseGoVerboseOutput(text, exitCode, resolvedFiles);
  const runnerSummary = parseRunnerSummaryLines(text, resolvedFiles);
  const unittest = parseUnittestOutput(text, exitCode, resolvedFiles);
  const hasBunCaseLines = /^\((?:pass|fail|skip|todo)\)\s/m.test(text);

  if (cargo) {
    const unpairedRunningZero =
      /\brunning\s+0\s+tests?\b/i.test(text) &&
      !/^test result:\s+\S+\.\s+0\s+passed;\s+0\s+failed;\s+0\s+ignored/im.test(text);
    if (unpairedRunningZero || runnerSummary || unittest || goVerbose || hasBunCaseLines) {
      return runnerSummary && (runnerSummary.skippedCases > 0 || runnerSummary.failedCases > 0)
        ? runnerSummary
        : emptySummary();
    }
    return cargo;
  }
  if (goVerbose) {
    if (/\brunning\s+0\s+tests?\b/i.test(text) || runnerSummary || unittest || hasBunCaseLines) {
      return runnerSummary && (runnerSummary.skippedCases > 0 || runnerSummary.failedCases > 0)
        ? runnerSummary
        : emptySummary();
    }
    return goVerbose;
  }
  if (ZERO_TEST_RE.test(text)) return emptySummary();
  if (runnerSummary) return runnerSummary;
  const goPkgFail = parseGoPkgFailOutput(text, exitCode, resolvedFiles);
  if (goPkgFail) return goPkgFail;
  if (unittest) return unittest;
  if (!hasBunCaseLines) {
    const jestPass = parseJestPassFallback(text, exitCode, resolvedFiles);
    if (jestPass) return jestPass;
  }
  return emptySummary();
}
