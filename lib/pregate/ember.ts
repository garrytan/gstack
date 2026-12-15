/**
 * Shared Ember CLI command parsing, classic-Ember package-scope detection, and
 * runner-input trust hashing. Kept in one module so lanes, workflows, summary,
 * and lib/checks stay in lockstep with zero circular imports.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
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

/** Whether a shell command invokes `ember test` or `ember exam` as a command (not inside filter args like `bun test -t "ember test"` or hyphenated binaries like `scripts/my-ember test`). */
export function isEmberTestCommand(cmd: string, depth = 0): boolean {
  if (depth > 2 || !/ember/i.test(cmd)) return false;
  const trimmed = cmd.trim();
  if (trimmed.length >= 2 && ((trimmed[0] === '"' && trimmed.at(-1) === '"') || (trimmed[0] === "'" && trimmed.at(-1) === "'"))) {
    if (isEmberTestCommand(trimmed.slice(1, -1), depth + 1)) return true;
  }
  for (const rawSeg of splitShellSegments(cmd)) {
    let seg = rawSeg.trim().replace(/^\(+\s*/, '').replace(/\s*\)+$/, '');
    if (!seg) continue;
    if (seg.length >= 2 && ((seg[0] === '"' && seg.at(-1) === '"') || (seg[0] === "'" && seg.at(-1) === "'"))) {
      if (isEmberTestCommand(seg.slice(1, -1), depth + 1)) return true;
    }
    let changed = true;
    while (changed) {
      changed = false;
      const envM = /^(?:[A-Za-z_]\w*=(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`]+)\s+|(?:cross-env|env|time|xvfb-run(?:\s+--?[\w-]+(?:=(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`]+))?)*)\s+)/.exec(seg);
      if (envM) { seg = seg.slice(envM[0].length); changed = true; continue; }
      const pmM = /^(?:npx|npm\s+exec|pnpm(?:\s+exec)?|yarn|bunx|bun\s+x)\s+/.exec(seg);
      if (pmM) {
        seg = seg.slice(pmM[0].length);
        changed = true;
        let flagM: RegExpExecArray | null;
        while ((flagM = /^(?:(?:-y|--yes|-s|--silent|exec|--)|(?:--filter|--cwd|-C)\s+\S+)\s+/.exec(seg)) !== null) {
          seg = seg.slice(flagM[0].length);
        }
      }
    }
    if (/^(?:node[ \t]+)?(?:[^\s"'`/]*\/)*ember[ \t]+(?:test|exam)(?=$|[\s"'`;|&)])/i.test(seg)) return true;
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
const ROOT_MARKERS = ['bun.lock', 'bun.lockb', 'bunfig.toml', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'npm-shrinkwrap.json'] as const;
const SKIP_WALK_DIRS = new Set(['.git', 'node_modules', '.gstack', '.hg', '.svn', 'target', '.venv', 'vendor', '.next', '.nuxt', '.cache']);
const MAX_PKG_WALK_DEPTH = 10;
const MAX_PKG_WALK_DIRS = 5_000;

function truthyRunnerDeps(pkg: PackageJson): string[] {
  return Object.entries(packageDeps(pkg))
    .filter(([name, value]) => RUNNER_DEP_RE.test(name) && Boolean(value))
    .map(([name]) => name)
    .sort();
}

function nestedPackageRunnerInputs(repoRoot: string): string[] {
  const results: string[] = [];
  const stack: Array<{ abs: string; rel: string; depth: number }> = [{ abs: repoRoot, rel: '', depth: 0 }];
  let visited = 0;
  while (stack.length && visited < MAX_PKG_WALK_DIRS) {
    const cur = stack.pop()!;
    visited++;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(cur.abs, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if ((entry.isFile() || entry.isSymbolicLink()) && entry.name === 'package.json' && cur.rel !== '') {
        const pkg = readPackageJson(repoRoot, cur.rel);
        if (!pkg) continue;
        const signals = truthyRunnerDeps(pkg);
        const script = isPlainObject(pkg.scripts) && typeof pkg.scripts.test === 'string' ? pkg.scripts.test : '';
        if (isEmberTestCommand(script)) signals.push('script=ember');
        if (/\bvitest\b/.test(script)) signals.push('script=vitest');
        if (/\bjest\b/.test(script)) signals.push('script=jest');
        if (signals.length) {
          const pm = typeof pkg.packageManager === 'string' ? /^(pnpm|yarn|bun|npm)@/.exec(pkg.packageManager)?.[1] : undefined;
          if (pm) signals.push(`pm=${pm}`);
          results.push(`pkg:${cur.rel}:${signals.join(',')}`);
        }
      } else if (!entry.isSymbolicLink() && entry.isDirectory() && !SKIP_WALK_DIRS.has(entry.name) && cur.depth < MAX_PKG_WALK_DEPTH) {
        const nextRel = cur.rel ? `${cur.rel}/${entry.name}` : entry.name;
        stack.push({ abs: path.join(cur.abs, entry.name), rel: nextRel, depth: cur.depth + 1 });
      }
    }
  }
  return results.sort();
}

/** With no declared runner, pregate picks one from root lockfiles, bunfig.toml, truthy runner/Ember deps, and nested monorepo package.json scopes, so trust covers all of them in lockstep with detectRunner and isClassicEmberScope. */
export function detectedRunnerInputs(root: string): string[] {
  const pkg = readPackageJson(root, '');
  const deps = pkg ? truthyRunnerDeps(pkg) : [];
  const markers = ROOT_MARKERS.filter(f => fs.existsSync(path.join(root, f)));
  const nested = nestedPackageRunnerInputs(root);
  return ['detected', ...markers, ...deps, ...nested];
}
