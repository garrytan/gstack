/**
 * Test-runner output summary parser shared by pregate lanes and gstack-checks
 * fallback runs: reports `executed` (actual passes + failures, excluding skips
 * and todos), `skipped`, and `failed` separately so all-skipped runs are
 * distinguished from executed runs while bare `# tests 0` stays zero-run.
 */
import { isEmberTestCommand } from './ember';

export interface RunnerSummary { executed: number | null; skipped: number | null; failed: number | null }

/** Whether a parsed runner summary confirms at least one failing test. */
export function hasCountedFailure(summary: Pick<RunnerSummary, 'failed'>): boolean {
  return summary.failed !== null && summary.failed > 0;
}

/**
 * Sum parsed failure counts across chunks or run groups: exact total when every
 * run reported a summary, positive confirmed count when a failing run sits beside
 * an unknown-count run, and null only when no failure was confirmed and at least
 * one run had no recognized summary.
 */
export function sumFailedCounts(runs: readonly Pick<RunnerSummary, 'failed'>[]): number | null {
  let total = 0;
  let allKnown = true;
  for (const r of runs) {
    if (r.failed === null) { allKnown = false; continue; }
    total += r.failed;
  }
  return allKnown || total > 0 ? total : null;
}

const UNKNOWN_SUMMARY: RunnerSummary = { executed: null, skipped: null, failed: null };

/** bats: the pretty `N tests, M failures[, K skipped]` line or the TAP plan `1..N`. */
function parseBats(output: string): RunnerSummary | null {
  let m: RegExpExecArray | null;
  if ((m = /^\s*(\d+)\s+tests?,\s+(\d+)\s+failures?(?:,\s+(\d+)\s+skipped)?/m.exec(output))) {
    const skipped = Number(m[3] ?? 0);
    return { executed: Math.max(0, Number(m[1]) - skipped), skipped, failed: Number(m[2]) };
  }
  if ((m = /^1\.\.(\d+)\s*$/m.exec(output))) {
    const skipped = (output.match(/^ok\b[^\n]*#\s*skip\b/gim) ?? []).length;
    return { executed: Math.max(0, Number(m[1]) - skipped), skipped, failed: (output.match(/^not ok\b/gm) ?? []).length };
  }
  return null;
}

/** dart/flutter test: the last `+passed ~skipped -failed: …` verdict line (`All tests skipped.` is +0, so zero-run); progress lines carry no verdict. */
function parseDart(output: string): RunnerSummary | null {
  const d = [...output.matchAll(/\+(\d+)(?: ~(\d+))?(?: -(\d+))?: (?:All tests passed!|All tests skipped\.|Some tests failed\.)/g)].pop();
  return d ? { executed: Number(d[1]) + Number(d[3] ?? 0), skipped: Number(d[2] ?? 0), failed: Number(d[3] ?? 0) } : null;
}

/** cargo test: one `test result: ok|FAILED. N passed; M failed; K ignored; …` line per test binary, summed; ignored and filtered-out tests did not execute. */
function parseCargo(output: string): RunnerSummary | null {
  const lines = [...output.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed;(?: (\d+) ignored;)?/gm)];
  if (!lines.length) return null;
  const failed = lines.reduce((n, m) => n + Number(m[2]), 0);
  const skipped = lines.reduce((n, m) => n + Number(m[3] ?? 0), 0);
  return { executed: lines.reduce((n, m) => n + Number(m[1]), 0) + failed, skipped, failed };
}

/** playwright test: the last `N failed`, `N interrupted`, `N flaky`, `N passed` and `N skipped` lines; skipped tests did not execute. */
function parsePlaywright(output: string): RunnerSummary | null {
  if (!/^\s*\d+ (?:passed|failed|flaky|interrupted|skipped)\b/m.test(output)) return null;
  const count = (word: string) => Number([...output.matchAll(new RegExp(`^\\s*(\\d+) ${word}\\b`, 'gm'))].pop()?.[1] ?? 0);
  const failed = count('failed') + count('interrupted');
  return { executed: count('passed') + count('flaky') + failed, skipped: count('skipped'), failed };
}

/** node --test and Testem (ember test) TAP: sum every contiguous `#|ℹ` summary block starting at `tests N`; bare `# tests 0` stays executed=0, skipped=0. */
function parseNode(output: string): RunnerSummary | null {
  const lines = output.split('\n');
  let executed = 0;
  let skipped = 0;
  let failed = 0;
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    const head = /^\s*(?:#|ℹ)\s*tests\s+(\d+)\s*$/.exec(lines[i]!);
    if (!head) continue;
    found = true;
    const total = Number(head[1]);
    const counts: Record<string, number> = {};
    let j = i + 1;
    for (; j < lines.length; j++) {
      const m = /^\s*(?:#|ℹ)\s*(suites|pass|fail|cancelled|skipped|skip|todo|duration_ms)\s+([\d.]+)/.exec(lines[j]!);
      if (!m) break;
      const key = m[1] === 'skip' ? 'skipped' : m[1]!;
      counts[key] = Number(m[2]);
    }
    i = j - 1;
    if (!['pass', 'fail', 'cancelled', 'skipped', 'todo'].some(k => k in counts)) {
      executed += total;
    } else {
      const bFail = (counts.fail ?? 0) + (counts.cancelled ?? 0);
      executed += (counts.pass ?? 0) + bFail;
      skipped += (counts.skipped ?? 0) + (counts.todo ?? 0);
      failed += bFail;
    }
  }
  return found ? { executed, skipped, failed } : null;
}

/** bun test: sum counts directly above every `Ran N tests across …` line (or standalone `N pass` / `N fail` / `N skip` / `N todo` lines). */
function parseBun(output: string): RunnerSummary | null {
  const lines = output.split('\n');
  let executed = 0;
  let skipped = 0;
  let failed = 0;
  let blocks = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const ran = /Ran\s+(\d+)\s+tests?\s+across\b/.exec(lines[idx]!);
    if (!ran) continue;
    blocks++;
    const counts: Record<string, number> = {};
    for (let i = idx - 1; i >= 0; i--) {
      const m = /^\s*(\d+)\s+(pass|fail|skip|todo)\b/.exec(lines[i]!);
      if (m) { if (!(m[2]! in counts)) counts[m[2]!] = Number(m[1]); continue; }
      if (/^\s*(?:\d+\s+(?:errors?|filtered out|expect\(\)\s+calls?|snapshots?)\b|snapshots?[:\s])/i.test(lines[i]!)) continue;
      break;
    }
    if (Object.keys(counts).length) {
      const bFail = counts.fail ?? 0;
      executed += (counts.pass ?? 0) + bFail;
      skipped += (counts.skip ?? 0) + (counts.todo ?? 0);
      failed += bFail;
    } else {
      executed += Number(ran[1]);
    }
  }
  if (blocks) return { executed, skipped, failed };
  const passAll = [...output.matchAll(/^\s*(\d+)\s+pass\s*$/gm)];
  if (!passAll.length) return null;
  const sumWord = (w: string) => [...output.matchAll(new RegExp(`^\\s*(\\d+)\\s+${w}\\s*$`, 'gm'))].reduce((s, m) => s + Number(m[1]), 0);
  const f = sumWord('fail');
  return { executed: sumWord('pass') + f, skipped: sumWord('skip') + sumWord('todo'), failed: f };
}

function sumTokens(parts: readonly string[], emptyZero = false): RunnerSummary | null {
  let executed = 0;
  let skipped = 0;
  let failed = 0;
  let matched = false;
  for (const part of parts) {
    const one = /no tests ran/i.test(part) ? { executed: 0, skipped: 0, failed: 0 } : parseCountTokens(part) ?? (emptyZero ? { executed: 0, skipped: 0, failed: 0 } : null);
    if (!one || one.executed === null) continue;
    matched = true;
    executed += one.executed;
    skipped += one.skipped ?? 0;
    failed += one.failed ?? 0;
  }
  return matched ? { executed, skipped, failed } : null;
}

/** Tokenized summary counter shared by Jest (`Tests: ...`), Vitest (`Tests ...`), and pytest (`=== ... in Ns ===`). */
function parseCountTokens(text: string): RunnerSummary | null {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let saw = false;
  for (const [, n, k] of text.matchAll(/\b(\d+)\s+(passed|xpassed|failed|errors?|skipped|todo|pending|xfailed)\b/g)) {
    saw = true;
    if (k === 'passed' || k === 'xpassed' || k === 'xfailed') passed += Number(n);
    else if (k === 'failed' || k.startsWith('error')) failed += Number(n);
    else skipped += Number(n);
  }
  return saw ? { executed: passed + failed, skipped, failed } : null;
}

/** jest: `Tests: ... N total` lines. */
function parseJest(output: string): RunnerSummary | null {
  const jest = [...output.matchAll(/^\s*Tests:\s+([^\n]*\b\d+\s+total)\b/gm)].map(m => m[1]!);
  return jest.length ? (sumTokens(jest, true) ?? { executed: 0, skipped: 0, failed: 0 }) : null;
}

/** vitest: `Tests  N passed | ...` or `Tests  no tests`. */
function parseVitest(output: string): RunnerSummary | null {
  if (/^\s*Tests\s+no tests\s*$/im.test(output)) return { executed: 0, skipped: 0, failed: 0 };
  const vitest = [...output.matchAll(/^\s*Tests\s+((?:\d+\s+(?:failed|passed|skipped|todo)\b(?:\s*\|\s*)?)+)(?:\s*\(\d+\))?\s*$/gm)].map(m => m[1]!);
  return vitest.length ? sumTokens(vitest) : null;
}

/** pytest: standard `=== ... in Ns ===` and quiet (`pytest -q`) `N failed[, M passed] in Ns` summary lines. */
function parsePytest(output: string): RunnerSummary | null {
  const bordered = [...output.matchAll(/={2,}\s+([^=\n]+?)\s+in\s+[\d.]+s\b[^=\n]*={2,}/g)].map(m => m[1]!);
  const quiet = [...output.matchAll(/^\s*((?:\d+\s+(?:passed|xpassed|failed|errors?|skipped|todo|pending|xfailed|warnings?|deselected)\b[,\s]*)+)\s+in\s+[\d.]+s(?:\s*\([^)]*\))?\s*$/gm)].map(m => m[1]!);
  const parts = [...bordered, ...quiet];
  return parts.length ? sumTokens(parts) : null;
}

/** Combine recognized summaries from multiple explicitly invoked runners in one compound command. */
function combineSummaries(list: readonly RunnerSummary[]): RunnerSummary {
  return list.reduce(
    (acc, s) => ({
      executed: (acc.executed ?? 0) + (s.executed ?? 0),
      skipped: (acc.skipped ?? 0) + (s.skipped ?? 0),
      failed: (acc.failed ?? 0) + (s.failed ?? 0),
    }),
    { executed: 0, skipped: 0, failed: 0 },
  );
}

/**
 * The runner's own summary line: bun, node --test, vitest, jest, pytest, bats, dart/flutter test,
 * cargo test, playwright test. Returns `executed` (actual passes + failures, excluding skips/todos)
 * and `skipped` separately; `executed: null` when not recognised. Colour codes are dropped and
 * a carriage return ends a line, so a coloured or redrawn verdict still reads.
 */
export function parseSummary(raw: string, runner = ''): RunnerSummary {
  const output = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n');
  if (/(?<![\w-])cargo\s+test(?![\w-])/.test(runner)) return parseCargo(output) ?? UNKNOWN_SUMMARY;
  if (/(?<![\w-])bats(?![\w-])/.test(runner)) { const b = parseBats(output); if (b) return b; }
  if (/(?<![\w-])playwright\s+test(?![\w-])/.test(runner)) { const p = parsePlaywright(output); if (p) return p; }
  const dartRun = /(?<![\w-])(?:dart|flutter)(?![\w-])/.test(runner);
  if (dartRun) { const d = parseDart(output); if (d) return d; }
  const named = [
    [/(?<![\w-])bun\s+test(?![\w-])/.test(runner), parseBun],
    [/(?<![\w-])node\s+--test(?![\w-])/.test(runner) || isEmberTestCommand(runner), parseNode],
    [/(?<![\w-])pytest(?![\w-])/.test(runner), parsePytest],
    [/(?<![\w-])vitest(?![\w-])/.test(runner), parseVitest],
    [/(?<![\w-])jest(?![\w-])/.test(runner), parseJest],
  ].filter(([ok]) => ok) as Array<[boolean, (s: string) => RunnerSummary | null]>;
  if (named.length) {
    const matched = named.map(([, parse]) => parse(output)).filter((s): s is RunnerSummary => s !== null);
    if (matched.length === 1) return matched[0]!;
    if (matched.length > 1) return combineSummaries(matched);
  }
  const nodeOrBun = parseNode(output) ?? parseBun(output);
  if (nodeOrBun) return nodeOrBun;
  const jest = parseJest(output);
  if (jest) return jest;
  const vitest = parseVitest(output);
  if (vitest) return vitest;
  const pytest = parsePytest(output);
  if (pytest) return pytest;
  if (/no tests ran/i.test(output) || /No tests found/i.test(output)) return { executed: 0, skipped: 0, failed: 0 };
  const m = /(?:(\d+)\s+failed,?\s*)?(\d+)\s+passed/.exec(output);
  if (m) return { executed: Number(m[2]) + Number(m[1] ?? 0), skipped: Number(/(\d+)\s+skipped\b/.exec(output)?.[1] ?? 0), failed: Number(m[1] ?? 0) };
  return (dartRun ? null : parseDart(output)) ?? parseBats(output) ?? UNKNOWN_SUMMARY;
}
