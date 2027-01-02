/** Tests a job log says it ran and skipped, summed over every test command in the job. */
export interface TestCounts {
  ran: number;
  failed: number;
  /** Null when the log gives a total but not how many of it were skipped. `ran` then includes them. */
  skipped: number | null;
  runners: string[];
}

interface Summary {
  runner: string;
  ran: number;
  failed: number;
  skipped: number;
}

const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
const LOG_TIME_RE = /^\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/;

function named(line: string, word: string): number {
  return Number(new RegExp(`(\\d+) ${word}\\b`).exec(line)?.[1] ?? 0);
}

/** One-line summaries. Each runner prints a shape of its own, so no line counts twice. */
function summaryInLine(line: string): Summary | null {
  let m: RegExpExecArray | null;
  if (/^\s*Tests:?\s+.*\d+ (?:passed|failed|skipped|todo|pending)/.test(line)) {
    const failed = named(line, 'failed');
    return { runner: /^\s*Tests:/.test(line) ? 'jest' : 'vitest', ran: named(line, 'passed') + failed, failed, skipped: named(line, 'skipped') + named(line, 'todo') + named(line, 'pending') };
  }
  if (/^=*\s*(?:\d+ (?:passed|failed|skipped|errors?|xfailed|xpassed|deselected|warnings?|rerun)(?:, )?)+ in [\d.]+s/.test(line)) {
    const failed = named(line, 'failed') + named(line, 'errors?');
    return { runner: 'pytest', ran: named(line, 'passed') + failed + named(line, 'xfailed') + named(line, 'xpassed'), failed, skipped: named(line, 'skipped') + named(line, 'deselected') };
  }
  if ((m = /^\s*test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored;/.exec(line))) {
    return { runner: 'cargo', ran: Number(m[1]) + Number(m[2]), failed: Number(m[2]), skipped: Number(m[3]) };
  }
  if ((m = /^\s*Summary \[.*?\]\s+(\d+)(?:\/\d+)? tests? run:/.exec(line))) {
    return { runner: 'nextest', ran: Number(m[1]), failed: named(line, 'failed') + named(line, 'timed out'), skipped: named(line, 'skipped') };
  }
  if ((m = /^\s*(\d+) examples?, (\d+) failures?/.exec(line))) {
    const pending = named(line, 'pending');
    return { runner: 'rspec', ran: Number(m[1]) - pending, failed: Number(m[2]), skipped: pending };
  }
  if ((m = /^\s*(\d+) (?:runs|tests), \d+ assertions, (\d+) failures, (\d+) errors, (\d+) skips/.exec(line))) {
    return { runner: 'minitest', ran: Number(m[1]) - Number(m[4]), failed: Number(m[2]) + Number(m[3]), skipped: Number(m[4]) };
  }
  if ((m = /^(?:\[\w+\]\s+)?Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)\s*$/.exec(line))) {
    return { runner: 'maven', ran: Number(m[1]) - Number(m[4]), failed: Number(m[2]) + Number(m[3]), skipped: Number(m[4]) };
  }
  if ((m = /^\s*(?:Passed|Failed|Skipped)!\s+- Failed:\s+(\d+), Passed:\s+(\d+), Skipped:\s+(\d+)/.exec(line))) {
    return { runner: 'dotnet', ran: Number(m[1]) + Number(m[2]), failed: Number(m[1]), skipped: Number(m[3]) };
  }
  if ((m = /^OK \((\d+) tests?, \d+ assertions?\)/.exec(line))) return { runner: 'phpunit', ran: Number(m[1]), failed: 0, skipped: 0 };
  return null;
}

/** Runners that print passes, failures and skips on separate lines: the pattern, the runner and what the number counts. */
const SPLIT_LINES: Array<[RegExp, string, 'passed' | 'failed' | 'skipped']> = [
  [/^\s*(\d+) pass$/, 'bun', 'passed'],
  [/^\s*(\d+) fail$/, 'bun', 'failed'],
  [/^\s*(\d+) (?:skip|todo)$/, 'bun', 'skipped'],
  [/^\s*(\d+) passed \([\d.]+m?s?[^)]*\)$/, 'playwright', 'passed'],
  [/^ {2}(\d+) failed$/, 'playwright', 'failed'],
  [/^ {2}(\d+) flaky$/, 'playwright', 'passed'],
  [/^ {2}(\d+) (?:skipped|did not run)$/, 'playwright', 'skipped'],
  [/^\s*(\d+) passing \([\d.]+\w+\)$/, 'mocha', 'passed'],
  [/^\s*(\d+) failing$/, 'mocha', 'failed'],
  [/^\s*(\d+) pending$/, 'mocha', 'skipped'],
  [/^\s*(?:#|ℹ) pass (\d+)$/, 'node', 'passed'],
  [/^\s*(?:#|ℹ) fail (\d+)$/, 'node', 'failed'],
  [/^\s*(?:#|ℹ) (?:skipped|todo) (\d+)$/, 'node', 'skipped'],
];

/** Read test totals from a GitHub Actions job log. Null when no known test runner printed a summary. */
export function readTestCounts(log: string): TestCounts | null {
  const total = { ran: 0, failed: 0, skipped: 0 };
  const runners = new Set<string>();
  const goNamed = { passed: 0, failed: 0, skipped: 0 };
  const goPackages = { ran: 0, failed: 0, cached: 0 };
  let unittestRan: number | null = null;
  let bunTotal = 0;
  let bunNamed = 0;
  for (const raw of log.split('\n')) {
    const line = raw.replace(LOG_TIME_RE, '').replace(ANSI_RE, '').trimEnd();
    if (!line) continue;
    const summary = summaryInLine(line);
    if (summary) {
      runners.add(summary.runner);
      total.ran += summary.ran;
      total.failed += summary.failed;
      total.skipped += summary.skipped;
      continue;
    }
    const split = SPLIT_LINES.find(([re]) => re.test(line));
    if (split) {
      const n = Number(split[0].exec(line)![1]);
      runners.add(split[1]);
      if (split[1] === 'bun') bunNamed += n;
      if (split[2] !== 'skipped') total.ran += n;
      if (split[2] === 'failed') total.failed += n;
      if (split[2] === 'skipped') total.skipped += n;
      continue;
    }
    const bunRan = /^Ran (\d+) tests? across \d+ files?\./.exec(line);
    if (bunRan) { runners.add('bun'); bunTotal += Number(bunRan[1]); continue; }
    const goTest = /^--- (PASS|FAIL|SKIP): /.exec(line);
    if (goTest) { goNamed[goTest[1] === 'PASS' ? 'passed' : goTest[1] === 'FAIL' ? 'failed' : 'skipped']++; continue; }
    const goPackage = /^(ok|FAIL)\s+\S+\s+(?:([\d.]+s)|(\(cached\)))/.exec(line);
    if (goPackage) {
      if (goPackage[3]) goPackages.cached++;
      else goPackages.ran++;
      if (goPackage[1] === 'FAIL') goPackages.failed++;
      continue;
    }
    const unittest = /^Ran (\d+) tests? in [\d.]+s$/.exec(line);
    if (unittest) { unittestRan = Number(unittest[1]); continue; }
    const unittestEnd = unittestRan !== null ? /^(?:OK|FAILED)(?: \((.*)\))?$/.exec(line) : null;
    if (unittestEnd) {
      const of = (key: string) => Number(new RegExp(`${key}=(\\d+)`).exec(unittestEnd[1] ?? '')?.[1] ?? 0);
      runners.add('unittest');
      total.ran += unittestRan! - of('skipped');
      total.failed += of('failures') + of('errors');
      total.skipped += of('skipped');
      unittestRan = null;
    }
  }
  const goTests = goNamed.passed + goNamed.failed + goNamed.skipped;
  if (goTests > 0 || goPackages.ran + goPackages.cached > 0) {
    runners.add(goTests > 0 ? 'go' : 'go (packages)');
    total.ran += goTests > 0 ? goNamed.passed + goNamed.failed : goPackages.ran;
    total.failed += goTests > 0 ? goNamed.failed : goPackages.failed;
    total.skipped += goNamed.skipped + goPackages.cached;
  }
  // Bun's last line counts skipped tests too. It is all that's left when a wrapper hides the lines above it.
  const unnamed = Math.max(0, bunTotal - bunNamed);
  return runners.size === 0 ? null : {
    ran: total.ran + unnamed + (unnamed > 0 ? total.skipped : 0),
    failed: total.failed,
    skipped: unnamed > 0 ? null : total.skipped,
    runners: [...runners].sort(),
  };
}
