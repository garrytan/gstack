/**
 * Shared Ember CLI command parsing, classic-Ember package-scope detection, and
 * runner-input trust hashing. Kept in one module so lanes, workflows, summary,
 * and lib/checks stay in lockstep with zero circular imports.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import { readRepoFile } from './import-graph';

/** Split a shell command on unquoted &&, ||, ;, |, and newlines in one linear pass. */
function splitShellSegments(cmd: string): string[] {
  const out: string[] = [];
  let start = 0;
  let quote = '';
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '\\') { i++; continue; }
    if (c === ';' || c === '\n') { out.push(cmd.slice(start, i)); start = i + 1; continue; }
    if (c === '&' && cmd[i + 1] === '&') { out.push(cmd.slice(start, i)); i++; start = i + 1; continue; }
    if (c === '|') {
      out.push(cmd.slice(start, i));
      if (cmd[i + 1] === '|') i++;
      start = i + 1;
    }
  }
  out.push(cmd.slice(start));
  return out;
}

/** Unwrap one outer quote pair ONLY when the opening quote closes at the final character. */
function unwrapSingleQuoted(s: string): string | null {
  if (s.length < 2) return null;
  const q = s[0]!;
  if ((q !== '"' && q !== "'") || s[s.length - 1] !== q) return null;
  for (let i = 1; i < s.length - 1; i++) {
    const c = s[i]!;
    if (c === '\\' && q === '"') { i++; continue; }
    if (c === q) return null;
  }
  return s.slice(1, -1);
}

/** Strip safe Node CLI flags (never -e/--eval/-p/--print) preceding a script path. */
function stripNodePrefix(seg: string): string {
  const m = /^(?:node[ \t]+)/i.exec(seg);
  if (!m) return seg;
  let rest = seg.slice(m[0].length);
  while (rest) {
    if (/^(?:-(?:e|p|c)|--(?:eval|print|check))(?=$|[\s=])/.test(rest)) return seg;
    const flagM = /^(?:--?[a-zA-Z0-9][\w-]*(?:=(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`]+))?)[ \t]+/.exec(rest);
    if (!flagM) break;
    rest = rest.slice(flagM[0].length);
  }
  return rest || seg;
}

/** Whether a shell command invokes `ember test` or `ember exam` as a command (not inside filter args like `bun test -t "ember test"` or hyphenated binaries like `scripts/my-ember test`). */
export function isEmberTestCommand(cmd: string, depth = 0): boolean {
  if (depth > 2 || !/ember/i.test(cmd)) return false;
  const trimmed = cmd.trim();
  const unwrappedCmd = unwrapSingleQuoted(trimmed);
  if (unwrappedCmd !== null && isEmberTestCommand(unwrappedCmd, depth + 1)) return true;
  for (const rawSeg of splitShellSegments(cmd)) {
    let seg = rawSeg.trim().replace(/^\(+\s*/, '').replace(/\s*\)+$/, '');
    if (!seg) continue;
    const unwrappedSeg = unwrapSingleQuoted(seg);
    if (unwrappedSeg !== null && isEmberTestCommand(unwrappedSeg, depth + 1)) return true;
    let changed = true;
    while (changed) {
      changed = false;
      const envM = /^(?:[A-Za-z_]\w*=(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`]+)\s+|(?:cross-env|env|time|xvfb-run(?:\s+--?[\w-]+(?:=(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`]+))?)*)\s+)/.exec(seg);
      if (envM) { seg = seg.slice(envM[0].length); changed = true; continue; }
      const pmM = /^(?:npx|npm\s+exec|pnpm(?:\s+exec)?|yarn(?:\s+workspace\s+\S+)?|bunx|bun\s+x)\s+/.exec(seg);
      if (pmM) {
        seg = seg.slice(pmM[0].length);
        changed = true;
        let flagM: RegExpExecArray | null;
        while ((flagM = /^(?:(?:-y|--yes|-s|--silent|exec|--)|(?:--filter|--cwd|--dir|-C|-F)(?:=|\s+)(?:"[^"\n]*"|'[^'\n]*'|\S+))\s+/.exec(seg)) !== null) {
          seg = seg.slice(flagM[0].length);
        }
      }
    }
    const candidate = stripNodePrefix(seg);
    if (/^(?:(?:"(?:[^"\n/]*\/)*ember"|'(?:[^'\n/]*\/)*ember'|(?:[^\s"'`/]*\/)*ember))[ \t]+(?:test|exam)(?=$|[\s"'`;|&)])/i.test(candidate)) return true;
    if (/^(?:[^\s"'`/]*\/)?(?:(?:ba|da|z)?sh\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*c\s+|concurrently\b)/i.test(seg)) {
      for (const q of seg.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)) {
        if (isEmberTestCommand((q[1] ?? q[2])!, depth + 1)) return true;
      }
    }
  }
  return false;
}

export type PackageJson = {
  packageManager?: string;
  devDependencies?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  scripts?: Record<string, unknown>;
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Read and parse `<dir>/package.json` safely, guarding against JSON `null`, arrays, primitives, and symlink escapes. */
export function readPackageJson(repoRoot: string, dir: string): PackageJson | null {
  try {
    const parsed: unknown = JSON.parse(readRepoFile(repoRoot, path.posix.join(dir, 'package.json')) ?? 'null');
    return isPlainObject(parsed) ? (parsed as PackageJson) : null;
  } catch {
    return null;
  }
}

/** Merged dependencies + devDependencies with plain-object guards (devDependencies overrides dependencies). */
export function packageDeps(pkg: PackageJson): Record<string, unknown> {
  return {
    ...(isPlainObject(pkg.dependencies) ? pkg.dependencies : {}),
    ...(isPlainObject(pkg.devDependencies) ? pkg.devDependencies : {}),
  };
}

export function hasVitestOrJest(pkg: PackageJson): boolean {
  const deps = packageDeps(pkg);
  return Boolean(deps.vitest || deps.jest);
}

export function hasClassicEmberDeps(pkg: PackageJson): boolean {
  const deps = packageDeps(pkg);
  const script = isPlainObject(pkg.scripts) && typeof pkg.scripts.test === 'string' ? pkg.scripts.test : '';
  return Boolean(deps['ember-qunit'] || deps['ember-cli'] || deps['ember-mocha'] || isEmberTestCommand(script));
}

/** Whether `dir` or an ancestor up to the repo root belongs to a classic Ember package without a nearer or co-located vitest/jest runner. */
export function isClassicEmberScope(repoRoot: string, dir: string, seen: Map<string, boolean>): boolean {
  const walked: string[] = [];
  let result = false;
  for (let d = dir.replace(/\\/g, '/').replace(/^\.\//, ''); ; d = path.posix.dirname(d)) {
    const rel = d === '.' || d === '/' ? '' : d;
    if (rel === '..' || rel.startsWith('../')) break;
    const cached = seen.get(rel);
    if (cached !== undefined) { result = cached; break; }
    walked.push(rel);
    const pkg = readPackageJson(repoRoot, rel);
    if (pkg) {
      if (hasVitestOrJest(pkg)) { result = false; break; }
      if (hasClassicEmberDeps(pkg)) { result = true; break; }
    }
    if (rel === '') break;
  }
  for (const w of walked) seen.set(w, result);
  return result;
}

const RUNNER_DEP_RE = /^(vitest|jest|mocha|ava|@playwright\/test|ember-qunit|ember-cli|ember-mocha)$/;
const PM_LOCKFILES = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'package-lock.json', 'npm-shrinkwrap.json'] as const;
const ROOT_MARKERS = ['bun.lock', 'bun.lockb', 'bunfig.toml', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'npm-shrinkwrap.json'] as const;
const PM_LOCKFILE_SET = new Set<string>(PM_LOCKFILES);
const SKIP_WALK_DIRS = new Set(['.git', 'node_modules', '.gstack', '.hg', '.svn', 'target', '.venv', 'vendor', '.next', '.nuxt', '.cache', 'tmp', 'dist', 'build', 'coverage', 'out']);
const MAX_PKG_WALK_DEPTH = 10;
const MAX_PKG_WALK_DIRS = 5_000;

function truthyRunnerDeps(pkg: PackageJson): string[] {
  return Object.entries(packageDeps(pkg))
    .filter(([name, value]) => RUNNER_DEP_RE.test(name) && Boolean(value))
    .map(([name]) => name)
    .sort();
}

function declaredPackageManager(pkg: PackageJson | null): string | undefined {
  if (!pkg || typeof pkg.packageManager !== 'string') return undefined;
  return /^(pnpm|yarn|bun|npm)@/.exec(pkg.packageManager)?.[1];
}

function enumerateNestedManifests(repoRoot: string): { pkgDirs: Set<string>; nestedLocks: Set<string>; truncated: boolean } {
  const pkgDirs = new Set<string>();
  const nestedLocks = new Set<string>();
  const gitRes = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!gitRes.error && gitRes.status === 0) {
    for (const raw of (gitRes.stdout ?? '').split('\0')) {
      if (!raw) continue;
      const p = raw.includes('\\') ? raw.replace(/\\/g, '/') : raw;
      const slash = p.lastIndexOf('/');
      if (slash < 0) continue;
      const dir = p.slice(0, slash);
      if (dir === 'node_modules' || dir.startsWith('node_modules/') || dir.includes('/node_modules/')) continue;
      const base = p.slice(slash + 1);
      if (base === 'package.json') pkgDirs.add(dir);
      else if (PM_LOCKFILE_SET.has(base) && fs.existsSync(path.join(repoRoot, p))) nestedLocks.add(p);
    }
    return { pkgDirs, nestedLocks, truncated: false };
  }

  // Fallback for non-git directories: deterministically sorted BFS skipping build/cache directories.
  const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: repoRoot, rel: '', depth: 0 }];
  let head = 0;
  let visited = 0;
  while (head < queue.length && visited < MAX_PKG_WALK_DIRS) {
    const cur = queue[head++]!;
    visited++;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(cur.abs, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (cur.rel !== '' && (entry.isFile() || entry.isSymbolicLink())) {
        if (entry.name === 'package.json') pkgDirs.add(cur.rel);
        else if (PM_LOCKFILE_SET.has(entry.name)) nestedLocks.add(`${cur.rel}/${entry.name}`);
      } else if (!entry.isSymbolicLink() && entry.isDirectory() && !SKIP_WALK_DIRS.has(entry.name) && cur.depth < MAX_PKG_WALK_DEPTH) {
        const nextRel = cur.rel ? `${cur.rel}/${entry.name}` : entry.name;
        queue.push({ abs: path.join(cur.abs, entry.name), rel: nextRel, depth: cur.depth + 1 });
      }
    }
  }
  return { pkgDirs, nestedLocks, truncated: head < queue.length };
}

function nestedPackageRunnerInputs(repoRoot: string): string[] {
  const { pkgDirs, nestedLocks, truncated } = enumerateNestedManifests(repoRoot);
  const results: string[] = [];
  const checkedAncestors = new Set<string>(['']);

  for (const dir of [...pkgDirs].sort()) {
    // Walk ancestor directories up to root to capture any intermediate packageManager or lockfile (even if gitignored)
    // along the exact chain packageManager() in lanes.ts consults.
    for (let d = dir; d && d !== '.'; d = path.posix.dirname(d)) {
      if (checkedAncestors.has(d)) break;
      checkedAncestors.add(d);
      if (!pkgDirs.has(d) && readPackageJson(repoRoot, d)) pkgDirs.add(d);
      for (const lf of PM_LOCKFILES) {
        if (fs.existsSync(path.join(repoRoot, d, lf))) nestedLocks.add(`${d}/${lf}`);
      }
    }
  }

  for (const dir of [...pkgDirs].sort()) {
    const pkg = readPackageJson(repoRoot, dir);
    if (!pkg) continue;
    const signals = truthyRunnerDeps(pkg);
    const script = isPlainObject(pkg.scripts) && typeof pkg.scripts.test === 'string' ? pkg.scripts.test : '';
    if (isEmberTestCommand(script)) signals.push('script=ember');
    if (/\bvitest\b/.test(script)) signals.push('script=vitest');
    if (/\bjest\b/.test(script)) signals.push('script=jest');
    const pm = declaredPackageManager(pkg);
    if (pm) signals.push(`pm=${pm}`);
    if (signals.length) results.push(`pkg:${dir}:${signals.join(',')}`);
  }

  for (const lock of [...nestedLocks].sort()) {
    results.push(`lock:${lock}`);
  }
  if (truncated) results.push('walk:truncated');
  return results;
}

/** With no declared runner, pregate picks one from root lockfiles, bunfig.toml, root/nested packageManager fields, truthy runner/Ember deps, and nested monorepo package.json scopes, so trust covers all of them in lockstep with detectRunner, packageManager, and isClassicEmberScope. */
export function detectedRunnerInputs(root: string): string[] {
  const pkg = readPackageJson(root, '');
  const deps = pkg ? truthyRunnerDeps(pkg) : [];
  const rootPm = declaredPackageManager(pkg);
  const markers = ROOT_MARKERS.filter(f => fs.existsSync(path.join(root, f)));
  const nested = nestedPackageRunnerInputs(root);
  return ['detected', ...markers, ...(rootPm ? [`pm=${rootPm}`] : []), ...deps, ...nested];
}
