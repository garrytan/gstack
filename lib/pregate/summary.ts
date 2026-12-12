/**
 * Test-runner output summary parser shared by pregate lanes and gstack-checks
 * fallback runs: reports `executed` (actual passes + failures, excluding skips
 * and todos), `skipped`, and `failed` separately so all-skipped runs are
 * distinguished from executed runs while bare `# tests 0` stays zero-run.
 */
export interface RunnerSummary { executed: number | null; skipped: number | null; failed: number | null }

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

/** node --test: contiguous `#|ℹ` summary block starting at the last `tests N`; bare `# tests 0` (no breakdown lines) stays executed=0, skipped=0. */
function parseNode(output: string): RunnerSummary | null {
  const lines = output.split('\n');
  let idx = -1;
  let total = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:#|ℹ)\s*tests\s+(\d+)\s*$/.exec(lines[i]!);
    if (m) { idx = i; total = Number(m[1]); }
  }
  if (idx < 0) return null;
  const counts: Record<string, number> = {};
  for (let i = idx + 1; i < lines.length; i++) {
    const m = /^\s*(?:#|ℹ)\s*(suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+([\d.]+)/.exec(lines[i]!);
    if (!m) break;
    counts[m[1]!] = Number(m[2]);
  }
  if (!['pass', 'fail', 'cancelled', 'skipped', 'todo'].some(k => k in counts)) return { executed: total, skipped: 0, failed: 0 };
  const failed = (counts.fail ?? 0) + (counts.cancelled ?? 0);
  return { executed: (counts.pass ?? 0) + failed, skipped: (counts.skipped ?? 0) + (counts.todo ?? 0), failed };
}

/** bun test: summary counts directly above the last `Ran N tests across …` line (or standalone `N pass` / `N fail` / `N skip` / `N todo` lines). */
function parseBun(output: string): RunnerSummary | null {
  const lines = output.split('\n');
  let idx = -1;
  let ranTotal = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /Ran\s+(\d+)\s+tests?\s+across\b/.exec(lines[i]!);
    if (m) { idx = i; ranTotal = Number(m[1]); }
  }
  if (idx >= 0) {
    const counts: Record<string, number> = {};
    for (let i = idx - 1; i >= 0; i--) {
      const m = /^\s*(\d+)\s+(pass|fail|skip|todo)\b/.exec(lines[i]!);
      if (m) { counts[m[2]!] = Number(m[1]); continue; }
      if (/^\s*\d+\s+(?:errors?|filtered out|expect\(\)\s+calls?|snapshots?)\b/.test(lines[i]!)) continue;
      break;
    }
    if (Object.keys(counts).length) {
      const failed = counts.fail ?? 0;
      return { executed: (counts.pass ?? 0) + failed, skipped: (counts.skip ?? 0) + (counts.todo ?? 0), failed };
    }
    return { executed: ranTotal, skipped: 0, failed: 0 };
  }
  const passM = [...output.matchAll(/^\s*(\d+)\s+pass\s*$/gm)].pop();
  if (!passM) return null;
  const last = (w: string) => Number([...output.matchAll(new RegExp(`^\\s*(\\d+)\\s+${w}\\s*$`, 'gm'))].pop()?.[1] ?? 0);
  const failed = last('fail');
  return { executed: Number(passM[1]) + failed, skipped: last('skip') + last('todo'), failed };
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

/**
 * The runner's own summary line: bun, node --test, vitest, jest, pytest, bats, dart/flutter test,
 * cargo test, playwright test. Returns `executed` (actual passes + failures, excluding skips/todos)
 * and `skipped` separately; `executed: null` when not recognised. Colour codes are dropped and
 * a carriage return ends a line, so a coloured or redrawn verdict still reads.
 */
export function parseSummary(raw: string, runner = ''): RunnerSummary {
  const output = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '\n');
  if (/(?<![\w-])cargo\s+test(?![\w-])/.test(runner)) return parseCargo(output) ?? UNKNOWN_SUMMARY;
  if (/(?<![\w-])bats(?![\w-])/.test(runner)) { const b = parseBats(output); if (b) return b; }
  if (/(?<![\w-])playwright\s+test(?![\w-])/.test(runner)) { const p = parsePlaywright(output); if (p) return p; }
  const dartRun = /(?<![\w-])(?:dart|flutter)(?![\w-])/.test(runner);
  if (dartRun) { const d = parseDart(output); if (d) return d; }
  if (/(?<![\w-])bun\s+test(?![\w-])/.test(runner)) { const b = parseBun(output); if (b) return b; }
  const nodeOrBun = parseNode(output) ?? parseBun(output);
  if (nodeOrBun) return nodeOrBun;
  const jest = [...output.matchAll(/^\s*Tests:\s+([^\n]*\b\d+\s+total)\b/gm)].pop();
  if (jest) return parseCountTokens(jest[1]!) ?? { executed: 0, skipped: 0, failed: 0 };
  if (/^\s*Tests\s+no tests\s*$/im.test(output)) return { executed: 0, skipped: 0, failed: 0 };
  const vitest = [...output.matchAll(/^\s*Tests\s+((?:\d+\s+(?:failed|passed|skipped|todo)\b(?:\s*\|\s*)?)+)(?:\s*\(\d+\))?\s*$/gm)].pop();
  if (vitest) return parseCountTokens(vitest[1]!) ?? UNKNOWN_SUMMARY;
  const pytest = [...output.matchAll(/={2,}\s+([^=\n]+?)\s+in\s+[\d.]+s\b[^=\n]*={2,}/g)].pop();
  if (pytest) {
    const pt = /no tests ran/i.test(pytest[1]!) ? { executed: 0, skipped: 0, failed: 0 } : parseCountTokens(pytest[1]!);
    if (pt) return pt;
  }
  if (/no tests ran/i.test(output) || /No tests found/i.test(output)) return { executed: 0, skipped: 0, failed: 0 };
  const m = /(?:(\d+)\s+failed,?\s*)?(\d+)\s+passed/.exec(output);
  if (m) return { executed: Number(m[2]) + Number(m[1] ?? 0), skipped: Number(/(\d+)\s+skipped\b/.exec(output)?.[1] ?? 0), failed: Number(m[1] ?? 0) };
  return (dartRun ? null : parseDart(output)) ?? parseBats(output) ?? UNKNOWN_SUMMARY;
}
