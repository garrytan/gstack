/**
 * land.docs_only_skip (R81; docs/pregate.md#docs-only). Its own module: lib/land-merged-checks.ts is imported by
 * lib/ship-policy.ts, which lib/docs-only.ts imports, so the classifier cannot be imported there.
 */
import { spawnSync } from 'node:child_process';
import { classifyDocsOnly, directoryReaders, readDiff, readRepoDocs, referencesTo } from './docs-only';

/**
 * Whether landing `pin` onto `base` changes human documentation only: lib/docs-only.ts says so of the pin's change since
 * its merge base with `base`, and no non-docs file at `base` names a changed path or reads its directory without doing so
 * at the pin (a reader the base gained after the pin branched). `tests`: the docs_only.tests that stand in for a reader.
 */
export function docsOnlyOnto(root: string, base: string, pin: string): { ok: true; files: number; tests: string[] } | { ok: false; why: string } {
  try {
    const mb = spawnSync('git', ['merge-base', base, pin], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    if (mb.status !== 0) return { ok: false, why: `no merge base with ${base}` };
    const from = mb.stdout.trim();
    const r = classifyDocsOnly({ root, base: from, head: pin, policyRef: base });
    if (!r.docsOnly) return { ok: false, why: `${r.refusals[0]!.path}: ${r.refusals[0]!.reason}` };
    const changed = readDiff(root, from, pin).flatMap(e => [e.path, ...(e.from ? [e.from] : [])]);
    const repo = readRepoDocs(root, base);
    if ('error' in repo) return { ok: false, why: repo.error };
    const untied = { ...repo, tests: [] };
    const atPin = new Set(changed.flatMap(p => directoryReaders(root, p, untied, pin)));
    const read = changed.find(p => referencesTo(root, p, base, repo).length || directoryReaders(root, p, untied, base).some(f => !atPin.has(f)));
    return read ? { ok: false, why: `${read}: a file at ${base} reads it` } : { ok: true, files: r.files.length, tests: r.tests.filter(t => repo.tests.includes(t)) };
  } catch (e) { return { ok: false, why: `the change could not be read (${(e as Error).message.split('\n')[0]!.slice(0, 160)})` }; }
}

/**
 * The merged checks for `pin`: land.merged_checks without the commands land.docs_only_skip names when docsOnlyOnto
 * calls the landing human docs only (R81; docs/pregate.md#docs-only). Any git or classifier failure keeps every check.
 */
export function mergedChecksFor(root: string, land: { merged_checks?: string[]; docs_only_skip?: string[] } | null | undefined, base: string, pin: string): string[] {
  const checks = land?.merged_checks ?? [];
  const skip = land?.docs_only_skip ?? [];
  return skip.length && docsOnlyOnto(root, base, pin).ok ? checks.filter(c => !skip.includes(c)) : checks;
}
