export interface ParityTestSummary {
  filesExecuted: string[];
  executedCases: number;
  passedCases: number;
  skippedCases: number;
  failedCases: number;
  structured: boolean;
}

const RUNNER_SIGNAL_RE =
  /(?:^test result:\s+\S+\.\s+\d+\s+passed;|^---\s+(?:PASS|SKIP|FAIL):\s+\S+|^(?:PASS|FAIL)\s+\S+\.[a-z0-9]+|^\d+\s+(?:pass(?:ed|ing)?|skip(?:ped|ping)?|ignored|pending|todo|fail(?:ed|ing)?)\b|^Tests:?\s+\d+\s+(?:passed|failed|skipped|todo)|^=+\s+.*\d+\s+(?:passed|failed|skipped|error)|^\((?:pass|fail|skip|todo)\)\s|\bran\s+\d+\s+tests?\b)/im;

const ZERO_TEST_RE =
  /\bran\s+0\s+tests?\b|\b0\s+tests?\s+ran\b|\brunning\s+0\s+tests?\b|\bcollected\s+0\s+items?\b|\bno\s+tests?\s+(?:found|ran|collected|to\s+run)\b|\[no\s+test\s+files\]/i;

function normHeader(s: string): string {
  return s.replace(/\\/g, '/').replace(/^\.\//, '');
}

function parseStrictNonNegInt(raw: unknown, fallback: number): number | null {
  if (raw === undefined) return fallback;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  return null;
}

function extractStructuredReport(stdoutText: string, stderrText: string): Record<string, unknown> | null {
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
  const combined = stderrText ? stdoutText + '\n' + stderrText : stdoutText;
  // Never allow an inline PORT_PARITY_REPORT marker to override real test runner output.
  if (RUNNER_SIGNAL_RE.test(combined) || ZERO_TEST_RE.test(combined)) return null;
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
    : requestedFiles.length <= 1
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

function parseCargoOutput(text: string, requestedFiles: readonly string[]): ParityTestSummary | null {
  const cargoLineRe = /^test result:\s+\S+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored/i;
  const runningRe = /^\s*Running\s+(?:unittests\s+)?([^\s()]+\.rs)\b/;
  let foundAny = false;
  let sawRunningHeader = false;
  let currentFile: string | null = null;
  const executedFiles = new Set<string>();
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const rm = runningRe.exec(rawLine);
    if (rm) {
      sawRunningHeader = true;
      currentFile = normHeader(rm[1]!);
      continue;
    }
    const cm = cargoLineRe.exec(rawLine.trim());
    if (cm) {
      foundAny = true;
      const p = Number.parseInt(cm[1]!, 10);
      const f = Number.parseInt(cm[2]!, 10);
      const s = Number.parseInt(cm[3]!, 10);
      passed += p;
      failed += f;
      skipped += s;
      if (currentFile && p + f + s > 0) executedFiles.add(currentFile);
      currentFile = null;
    }
  }
  if (!foundAny) return null;
  const filesExecuted = sawRunningHeader
    ? [...executedFiles]
    : requestedFiles.length <= 1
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

function collectExecutedFileHeaders(text: string): string[] {
  const files = new Set<string>();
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
  for (const m of text.matchAll(/^(?:PASS|FAIL)\s+([^\s()]+\.[a-z0-9]+)(?:\s|$)/gm)) {
    files.add(normHeader(m[1]!));
  }
  for (const m of text.matchAll(/^([^\s:]+\.py)::/gm)) {
    files.add(normHeader(m[1]!));
  }
  return [...files];
}

function parseRunnerSummaryLines(text: string, resolvedFiles: string[]): ParityTestSummary | null {
  const summaryLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        !/^(?:\((?:pass|fail|skip|todo)\)|[✓✗×✔✘]|ok\s+\d+|not\s+ok\s+\d+)/i.test(l) &&
        (/^(?:\d+\s+(?:pass(?:ed|ing)?|skip(?:ped|ping)?|ignored|pending|todo|fail(?:ed|ing)?)\b|tests?:\s+|tests\s+(?:\d+\s+(?:passed|failed|skipped|todo)\s*\|?\s*)+\(\d+\)|=+\s+.*\d+\s+(?:passed|failed|skipped|error))/i.test(l)),
    );
  if (summaryLines.length === 0) return null;
  const scope = summaryLines.join('\n');
  const passMatches = [...scope.matchAll(/\b(\d+)\s+pass(?:ed|ing)?\b/gi)];
  const skipMatches = [...scope.matchAll(/\b(\d+)\s+(?:skip(?:ped|ping)?|ignored|pending|todo)\b/gi)];
  const failMatches = [...scope.matchAll(/\b(\d+)\s+fail(?:ed|ing)?\b/gi)];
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

export function parseParityTestSummary(
  stdoutRaw: Buffer,
  exitCode: number | null,
  requestedFiles: readonly string[],
  stderrRaw?: Buffer,
): ParityTestSummary {
  const stdoutText = stdoutRaw.toString('utf8').trim();
  const stderrText = stderrRaw ? stderrRaw.toString('utf8').trim() : '';
  const jsonObj = extractStructuredReport(stdoutText, stderrText);
  if (jsonObj) return parseStructuredSummary(jsonObj, requestedFiles);

  const text = stderrText ? stdoutText + '\n' + stderrText : stdoutText;

  // 1. Cargo multi-binary format (pairs Running <file>.rs with each test result line).
  const cargo = parseCargoOutput(text, requestedFiles);
  if (cargo) return cargo;

  const fileHeaders = collectExecutedFileHeaders(text);
  const resolvedFiles =
    fileHeaders.length > 0 ? fileHeaders : requestedFiles.length <= 1 ? [...requestedFiles] : [];

  // 2. Go verbose case-level events (checked before generic text to avoid log-line interference).
  const goVerbosePass = [...text.matchAll(/^---\s+PASS:\s+\S+/gm)].length;
  const goVerboseSkip = [...text.matchAll(/^---\s+SKIP:\s+\S+/gm)].length;
  const goVerboseFail = [...text.matchAll(/^---\s+FAIL:\s+\S+/gm)].length;
  if (goVerbosePass + goVerboseSkip + goVerboseFail > 0) {
    return {
      filesExecuted: resolvedFiles,
      executedCases: goVerbosePass + goVerboseSkip + goVerboseFail,
      passedCases: goVerbosePass,
      skippedCases: goVerboseSkip,
      failedCases: goVerboseFail,
      structured: false,
    };
  }

  // 3. Explicit runner summary lines (Bun, Vitest, Jest, Pytest, Mocha).
  const counted = parseRunnerSummaryLines(text, resolvedFiles);
  if (counted) return counted;

  // 4. Explicit zero-test markers fail closed.
  if (ZERO_TEST_RE.test(text)) {
    return { filesExecuted: [], executedCases: 0, passedCases: 0, skippedCases: 0, failedCases: 0, structured: false };
  }

  // 5. Nonverbose Go FAIL (nonverbose Go ok lacks case-level pass/skip evidence so fails closed).
  const goPkgFail = [...text.matchAll(/^FAIL\s+\S+\s+(?:\d+(?:\.\d+)?s|\[build failed\])?/gm)].length;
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

  // 6. Python unittest / generic "Ran N tests" (N > 0).
  const ranMatch = /\bran\s+([1-9]\d*)\s+tests?\b/i.exec(text);
  if (ranMatch) {
    const count = Number.parseInt(ranMatch[1]!, 10);
    return {
      filesExecuted: resolvedFiles,
      executedCases: count,
      passedCases: exitCode === 0 ? count : 0,
      skippedCases: 0,
      failedCases: exitCode === 0 ? 0 : count,
      structured: false,
    };
  }

  // 7. Jest single-line PASS fallback.
  const jestPass = exitCode === 0 ? [...text.matchAll(/^\s*PASS\s+\S+/gm)].length : 0;
  if (jestPass > 0) {
    return {
      filesExecuted: resolvedFiles,
      executedCases: jestPass,
      passedCases: jestPass,
      skippedCases: 0,
      failedCases: 0,
      structured: false,
    };
  }

  return { filesExecuted: [], executedCases: 0, passedCases: 0, skippedCases: 0, failedCases: 0, structured: false };
}
