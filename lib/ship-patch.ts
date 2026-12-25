/**
 * ship-patch: which paths a branch touches, which of them are test code, and whether the branch's own added and
 * removed lines in a path are still the ones the documentation audit read once the base moved under it.
 */
import { spawnSync } from './spawn-sync';
import { matchesAny } from './ship-policy';

/** A branch patch at the audit (auditBase -> audited) and now (nowBase -> now); each base is that side's merge base. */
export interface PatchSides { auditBase: string; audited: string; nowBase: string; now: string }

function git(repoRoot: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): string | null {
  const r = spawnSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: repoRoot, encoding: 'utf8', input, env, timeout: 120_000, maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/** Every path the diff from..to touches (renames as a delete and an add); null when git cannot diff them. */
export function touchedPaths(repoRoot: string, from: string, to: string): Set<string> | null {
  const out = git(repoRoot, ['diff', '-z', '--name-only', '--no-renames', from, to]);
  return out === null ? null : new Set(out.split('\0').filter(Boolean));
}

/** Ids a generator derives from text on the base: a base edit changes them in every file the branch also regenerated. */
const GENERATED_IDS: ReadonlyArray<[RegExp, string]> = [[/(gstack shared preamble `)[0-9a-f]{12}(`)/g, '$1<id>$2'], [/^(# gstack shared preamble )[0-9a-f]{12}$/gm, '$1<id>']];
const maskIds = (text: string) => GENERATED_IDS.reduce((t, [re, to]) => t.replace(re, to), text);

/** The branch adds and removes the same lines in this path on both sides, wherever the base moved them. A binary path must match whole. */
export function samePatch(repoRoot: string, s: PatchSides, rel: string): boolean {
  const own = (from: string, to: string) => {
    const diff = git(repoRoot, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', '--full-index', '-U0', from, to, '--', rel]);
    if (!diff?.trim() || diff.includes('\uFFFD')) return null;
    if (/^GIT binary patch$/m.test(diff)) return diff;
    return maskIds(diff).split('\n').filter(l => /^([+-]|old mode|new mode|new file mode|deleted file mode)/.test(l)).join('\n');
  };
  const then = own(s.auditBase, s.audited);
  return then !== null && then === own(s.nowBase, s.now);
}

const TEST_CODE_EXTENSIONS = ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'rb', 'py', 'go', 'rs', 'java', 'kt', 'swift', 'dart', 'php', 'cs'];
const TEST_CODE_GLOBS: readonly string[] = [
  ...TEST_CODE_EXTENSIONS.flatMap(ext => [`**/*.test.${ext}`, `**/*.spec.${ext}`]),
  '**/*_test.go', '**/test_*.py', '**/*_test.py', '**/*_spec.rb', '**/*Test.java', '**/*Tests.swift',
];

/**
 * A test code file outside shared helpers and fixtures: `*.test.*`, `*.spec.*` and `*_test.go` anywhere, and the
 * name-only conventions (`test_*.py`, `*Test.java`, `*Tests.swift`, …) only under a test directory, since product
 * files can carry those names (`src/main/java/ABTest.java`). A path the base policy's `test_code` globs declare counts too
 * (GDScript's `tests/*_check.gd`, GST-1604), never one under `.gstack/` or `.github/`.
 */
export function isTestCode(rel: string, declared: readonly string[] = []): boolean {
  if (/(^|\/)(helpers|fixtures|__fixtures__|__snapshots__)\//.test(rel)) return false;
  if (!/^\.(gstack|github)\//.test(rel) && matchesAny(declared, rel)) return true;
  if (!matchesAny(TEST_CODE_GLOBS, rel)) return false;
  return /\.(test|spec)\.[^/]+$|_test\.go$/.test(rel) || /(^|\/)(test|tests|spec|__tests__|src\/test|[^/]+Tests)\//.test(rel);
}
