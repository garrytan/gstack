/**
 * pregate/always-run — `.gstack/always-run.json` parsing and glob resolution (GST-98, GST-233).
 * Kept free of third-party package imports so `lib/test-impact/key.ts` can load cleanly from
 * a `git archive` temp directory containing only `lib/` and `scripts/` (no `node_modules`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { matchesAny } from '../ship-policy';

/** Whole-tree tests every selection that runs a test must include (GST-98). Kept out of pregate.json so older readers, which reject unknown keys, keep working. */
export const ALWAYS_RUN_PATH = '.gstack/always-run.json';

/** The `tests` globs of one `.gstack/always-run.json` text; `label` names the copy in errors. */
export function parseAlwaysRun(text: string, label: string = ALWAYS_RUN_PATH): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch (error) { throw new Error(`${label}: not valid JSON (${(error as Error).message})`); }
  const globs = (parsed as { tests?: unknown } | null)?.tests;
  if (!Array.isArray(globs) || globs.some(g => typeof g !== 'string' || !g)) throw new Error(`${label}: "tests" must be a list of non-empty glob strings`);
  return globs as string[];
}

/**
 * The tracked test files the `tests` globs in `.gstack/always-run.json` name, and the globs that name none. The globs are
 * the union of the working tree's list and `baseText`, the base branch's copy (GST-233): a branch can add entries but never
 * drop one main has. `baseOnly` lists the tests only the base list names. No file on either side: none.
 */
export function alwaysRunTests(repoRoot: string, testFiles: Iterable<string>, baseText: string | null = null): { tests: string[]; unmatched: string[]; baseOnly: string[] } {
  const file = path.join(repoRoot, ALWAYS_RUN_PATH);
  const own = fs.existsSync(file) ? parseAlwaysRun(fs.readFileSync(file, 'utf8')) : [];
  const base = baseText === null ? [] : parseAlwaysRun(baseText, `${ALWAYS_RUN_PATH} on the base branch`);
  const all = [...testFiles];
  const tests = new Set<string>();
  const ownTests = new Set<string>();
  const unmatched: string[] = [];
  for (const glob of [...new Set([...own, ...base])]) {
    const hits = all.filter(t => matchesAny([glob], t));
    if (!hits.length) unmatched.push(glob);
    for (const t of hits) { tests.add(t); if (own.includes(glob)) ownTests.add(t); }
  }
  return { tests: [...tests].sort(), unmatched, baseOnly: [...tests].filter(t => !ownTests.has(t)).sort() };
}
