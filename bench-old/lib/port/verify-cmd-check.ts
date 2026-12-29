import type { CommandSpec, PortCommandsConfig, PortStructuredWarning } from './types';

export const VERIFY_NO_TESTS_CODE = 'PORT_VERIFY_NO_TESTS' as const;

export const VERIFY_NO_TESTS_MESSAGE =
  'commands.verify_cmd appears compile-only or typecheck-only and runs no runtime tests (and commands.smoke_cmd runs no tests). ' +
  'Runtime-broken slices can still be marked verified. Run your repository test or parity suite in commands.verify_cmd ' +
  '(or commands.smoke_cmd), or set commands.verify_skips_tests: true in .gstack/port.json to opt out intentionally.';

export type CommandKind = 'compile_only' | 'runs_tests' | 'plumbing' | 'other';

const POSIX_SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'ash']);

const PLUMBING_CMDS = new Set([
  'true', 'false', ':', 'exit', 'return', 'cd', 'pushd', 'popd', 'pwd',
  'set', 'unset', 'export', 'local', 'readonly', 'declare', 'typeset', 'umask',
  'echo', 'printf', 'tee', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg',
  'sed', 'awk', 'sort', 'uniq', 'wc', 'cut', 'tr', 'mkdir', 'rm', 'rmdir',
  'cp', 'mv', 'ln', 'touch', 'chmod', 'chown', 'ls', 'stat', 'sleep', 'date',
  'uname', 'which', 'dirname', 'basename', 'realpath', 'test', '[', '[[',
]);

const COMPILE_ONLY_BINS = new Set([
  'tsc', 'tsgo', 'vue-tsc', 'svelte-check', 'flow',
  'mypy', 'pyright', 'basedpyright', 'pyre', 'ty',
  'flake8', 'ruff', 'pylint', 'bandit', 'black', 'isort',
  'eslint', 'biome', 'oxlint', 'tslint', 'stylelint', 'prettier', 'dprint', 'jshint', 'standard',
  'rustc', 'clippy-driver', 'javac', 'gcc', 'g++', 'clang', 'clang++', 'clang-tidy', 'cppcheck',
  'staticcheck', 'golangci-lint', 'shellcheck', 'hadolint',
  'dialyzer', 'credo', 'rubocop', 'phpstan', 'psalm', 'ktlint', 'detekt', 'swiftlint',
  'cmake', 'msbuild',
]);

const TEST_RUNNER_BINS = new Set([
  'pytest', 'py.test', 'nosetests', 'nose2', 'behave',
  'jest', 'vitest', 'mocha', 'ava', 'tap', 'uvu', 'jasmine', 'karma',
  'playwright', 'cypress', 'rspec', 'minitest', 'phpunit', 'ctest',
  'bats', 'ktest', 'nextest', 'cargo-nextest', 'gotestsum', 'ginkgo',
]);

const COMPILE_SCRIPT_HEADS = new Set([
  'typecheck', 'type', 'types', 'tsc', 'lint', 'eslint', 'biome', 'oxlint',
  'format', 'fmt', 'prettier', 'clippy', 'mypy', 'pyright', 'vet', 'compile',
  'stylecheck', 'ruff', 'flake8', 'pylint', 'rubocop', 'checkstyle',
]);

const TEST_SCRIPT_WORDS = new Set([
  'test', 'tests', 'parity', 'spec', 'specs', 'e2e', 'unit', 'integration',
  'pytest', 'jest', 'vitest', 'mocha', 'rspec', 'phpunit', 'nextest',
]);

const BUILD_SCRIPT_WORDS = new Set(['build', 'check', 'compile', 'typecheck', 'types', 'lint', 'fmt', 'format']);

function cmdBasename(raw: string): string {
  const leaf = raw.replace(/\\/g, '/').split('/').pop() ?? raw;
  return leaf.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
}

function isEnvAssign(tok: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok);
}

function extractShellScript(argv: readonly string[]): string | null {
  if (argv.length < 2) return null;
  const base = cmdBasename(argv[0]!);
  if (base === 'cmd') {
    for (let i = 1; i < argv.length - 1; i += 1) {
      if (argv[i]!.toLowerCase() === '/c') return argv[i + 1]!;
    }
    return null;
  }
  if (!POSIX_SHELLS.has(base)) return null;
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === '--') break;
    if (a === '-c') return i + 1 < argv.length ? argv[i + 1]! : null;
    if (a === '-o') {
      i += 1;
      continue;
    }
    if (a.startsWith('-') && !a.startsWith('--') && a.length > 1) {
      for (let j = 1; j < a.length; j += 1) {
        const ch = a[j]!;
        if (ch === 'o') {
          i += 1;
        } else if (ch === 'c') {
          return i + 1 < argv.length ? argv[i + 1]! : null;
        }
      }
      continue;
    }
    if (!a.startsWith('-')) break;
  }
  return null;
}

function tokenizeShellSegments(script: string): string[][] {
  const segments: string[][] = [];
  let curSeg: string[] = [];
  let curTok = '';
  let inTok = false;
  let quote: "'" | '"' | null = null;
  const pushTok = (): void => {
    if (inTok) {
      curSeg.push(curTok);
      curTok = '';
      inTok = false;
    }
  };
  const pushSeg = (): void => {
    pushTok();
    if (curSeg.length > 0) {
      segments.push(curSeg);
      curSeg = [];
    }
  };

  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    const next = i + 1 < script.length ? script[i + 1]! : '';
    if (quote === "'") {
      if (ch === "'") quote = null;
      else curTok += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next) {
        curTok += next;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        curTok += ch;
      }
      continue;
    }
    if (ch === '\\' && next) {
      inTok = true;
      curTok += next;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inTok = true;
      quote = ch;
      continue;
    }
    if (ch === '#' && !inTok) {
      while (i < script.length && script[i] !== '\n') i += 1;
      pushSeg();
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      pushSeg();
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|') {
      pushSeg();
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      pushSeg();
      continue;
    }
    if (/\s/.test(ch)) {
      pushTok();
      continue;
    }
    inTok = true;
    curTok += ch;
  }
  pushSeg();
  return segments;
}

function stripRedirections(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (/^(?:\d*|&)?(?:>>?|<|<>)$/.test(t)) {
      i += 1;
      continue;
    }
    if (/^(?:\d*|&)?(?:>>?&\d*|>&-|<<?-?|<&\d*)$/.test(t) || /^(?:\d*|&)[><]/.test(t)) {
      continue;
    }
    out.push(t);
  }
  return out;
}

function unwrapPrefixTokens(raw: readonly string[]): string[] {
  let toks = stripRedirections(raw);
  for (let depth = 0; depth < 8 && toks.length > 0; depth += 1) {
    while (toks.length > 0 && (toks[0] === '!' || isEnvAssign(toks[0]!))) {
      toks = toks.slice(1);
    }
    if (toks.length === 0) break;
    const base = cmdBasename(toks[0]!);
    if (base === 'exec' || base === 'command' || base === 'time' || base === 'nohup' || base === 'xvfb-run') {
      let i = 1;
      while (i < toks.length && toks[i]!.startsWith('-')) {
        if (toks[i] === '--') { i += 1; break; }
        i += 1;
      }
      toks = toks.slice(i);
      continue;
    }
    if (base === 'env') {
      let i = 1;
      while (i < toks.length) {
        const a = toks[i]!;
        if (a === '--') { i += 1; break; }
        if (a === '-u' || a === '-C' || a === '--unset' || a === '--chdir') { i += 2; continue; }
        if (a.startsWith('-') || isEnvAssign(a)) { i += 1; continue; }
        break;
      }
      toks = toks.slice(i);
      continue;
    }
    if (base === 'nice' || base === 'stdbuf' || base === 'timeout') {
      let i = 1;
      const valFlags = base === 'nice'
        ? new Set(['-n', '--adjustment'])
        : base === 'stdbuf'
          ? new Set(['-i', '-o', '-e', '--input', '--output', '--error'])
          : new Set(['-k', '-s', '--kill-after', '--signal']);
      while (i < toks.length && toks[i]!.startsWith('-')) {
        if (toks[i] === '--') { i += 1; break; }
        i += valFlags.has(toks[i]!) ? 2 : 1;
      }
      if (base === 'timeout' && i < toks.length) i += 1;
      toks = toks.slice(i);
      continue;
    }
    if (base === 'npx' || base === 'bunx' || base === 'pnpx' || base === 'uvx') {
      let i = 1;
      while (i < toks.length && toks[i]!.startsWith('-')) {
        const a = toks[i]!;
        if (a === '--') { i += 1; break; }
        i += a === '-p' || a === '--package' || a === '--from' ? 2 : 1;
      }
      toks = toks.slice(i);
      continue;
    }
    if ((base === 'uv' || base === 'poetry' || base === 'pipenv' || base === 'pipx') && toks[1] === 'run') {
      let i = 2;
      while (i < toks.length && toks[i]!.startsWith('-')) {
        const a = toks[i]!;
        if (a === '--') { i += 1; break; }
        i += a === '--with' || a === '-w' || a === '--directory' || a === '--project' ? 2 : 1;
      }
      toks = toks.slice(i);
      continue;
    }
    if (base === 'bundle' && toks[1] === 'exec') {
      toks = toks.slice(2);
      continue;
    }
    break;
  }
  return toks;
}

export function extractCommandSegments(spec: CommandSpec, depth = 0): string[][] {
  if (depth > 4 || !spec.argv || spec.argv.length === 0) return [];
  const unwrapped = unwrapPrefixTokens(spec.argv);
  if (unwrapped.length === 0) return [];
  const script = extractShellScript(unwrapped);
  if (script !== null) {
    const out: string[][] = [];
    for (const seg of tokenizeShellSegments(script)) {
      const clean = unwrapPrefixTokens(seg);
      if (clean.length === 0) continue;
      if (extractShellScript(clean) !== null && depth < 4) {
        out.push(...extractCommandSegments({ argv: clean }, depth + 1));
      } else {
        out.push(clean);
      }
    }
    return out;
  }
  return [unwrapped];
}

function classifyScriptName(name: string): CommandKind {
  const lower = name.toLowerCase();
  const words = lower.split(/[:._/-]+/).filter(Boolean);
  if (words.length === 0) return 'other';
  const head = words[0]!;
  if (COMPILE_SCRIPT_HEADS.has(head)) {
    const hasNonTestSuiteWord = words.some((w) => w === 'parity' || w === 'e2e' || w === 'unit' || w === 'integration');
    return hasNonTestSuiteWord ? 'runs_tests' : 'compile_only';
  }
  if (words.some((w) => TEST_SCRIPT_WORDS.has(w))) return 'runs_tests';
  if (
    words.some((w) => BUILD_SCRIPT_WORDS.has(w)) &&
    words.every((w) => BUILD_SCRIPT_WORDS.has(w) || w === 'all' || w === 'prod' || w === 'dev' || w === 'only' || w === 'strict' || w === 'ci')
  ) {
    return 'compile_only';
  }
  return 'other';
}

function beforeDashDash(tokens: readonly string[]): readonly string[] {
  const idx = tokens.indexOf('--');
  return idx === -1 ? tokens : tokens.slice(0, idx);
}

function classifyScriptPath(rawPath: string): CommandKind {
  const norm = rawPath.replace(/\\/g, '/').toLowerCase();
  const base = cmdBasename(norm).replace(/\.(?:ts|tsx|js|jsx|mjs|cjs|py|sh|rb)$/, '');
  if (COMPILE_ONLY_BINS.has(base)) return 'compile_only';
  if (TEST_RUNNER_BINS.has(base)) return 'runs_tests';
  const parts = norm.split('/').filter(Boolean);
  const words = base.split(/[:._-]+/).filter(Boolean);
  if (words.length > 0 && COMPILE_SCRIPT_HEADS.has(words[0]!) && !words.includes('parity')) {
    return 'compile_only';
  }
  if (
    words.some((w) => w === 'test' || w === 'tests' || w === 'parity' || w === 'spec' || w === 'specs') ||
    parts.some((p) => p === 'test' || p === 'tests' || p === '__tests__' || p === 'parity')
  ) {
    return 'runs_tests';
  }
  return 'other';
}

function skipLeadingFlags(tokens: readonly string[], startIdx: number, valueFlags: ReadonlySet<string>): number {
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

function isFileLike(tok: string): boolean {
  return tok.includes('/') || tok.includes('\\') || /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(tok.toLowerCase());
}

function classifyJsRuntime(base: string, tokens: readonly string[]): CommandKind {
  if (base === 'bun') {
    const idx = skipLeadingFlags(tokens, 1, new Set(['--config', '-c', '--cwd', '--env-file', '--preload', '-r']));
    const sub = tokens[idx];
    if (!sub) return 'other';
    if (sub === 'test') return 'runs_tests';
    if (sub === 'build') return 'compile_only';
    if (sub === 'x') return classifyCommandTokens(unwrapPrefixTokens(['bunx', ...tokens.slice(idx + 1)]));
    if (sub === 'run') {
      const targetIdx = skipLeadingFlags(tokens, idx + 1, new Set(['--cwd', '--config', '-c']));
      const target = tokens[targetIdx];
      if (!target) return 'other';
      return isFileLike(target) ? classifyScriptPath(target) : classifyScriptName(target);
    }
    return isFileLike(sub) ? classifyScriptPath(sub) : classifyScriptName(sub);
  }
  if (base === 'npm' || base === 'pnpm' || base === 'yarn') {
    const idx = skipLeadingFlags(tokens, 1, new Set(['--prefix', '-C', '--dir', '--cwd', '--filter', '-F', '--workspace', '-w', '--loglevel']));
    const sub = tokens[idx];
    if (!sub) return 'other';
    if (sub === 'test' || sub === 't' || sub === 'tst') return 'runs_tests';
    if (sub === 'exec' || sub === 'dlx') {
      const innerIdx = skipLeadingFlags(tokens, idx + 1, new Set(['-p', '--package']));
      return classifyCommandTokens(unwrapPrefixTokens(tokens.slice(innerIdx)));
    }
    if (sub === 'run' || sub === 'run-script') {
      const targetIdx = skipLeadingFlags(tokens, idx + 1, new Set(['--prefix', '-C', '--workspace', '-w']));
      const target = tokens[targetIdx];
      return target ? classifyScriptName(target) : 'other';
    }
    return classifyScriptName(sub);
  }
  if (base === 'deno') {
    const sub = tokens[1];
    if (!sub) return 'other';
    if (sub === 'check' || sub === 'lint' || sub === 'fmt' || sub === 'compile' || sub === 'doc') return 'compile_only';
    if (sub === 'test' || sub === 'bench') return 'runs_tests';
    if (sub === 'task') {
      const targetIdx = skipLeadingFlags(tokens, 2, new Set(['--cwd', '--config', '-c']));
      return tokens[targetIdx] ? classifyScriptName(tokens[targetIdx]!) : 'other';
    }
    if (sub === 'run') {
      const targetIdx = skipLeadingFlags(tokens, 2, new Set(['--config', '-c', '--import-map']));
      return tokens[targetIdx] ? classifyScriptPath(tokens[targetIdx]!) : 'other';
    }
    return 'other';
  }
  // node, tsx, ts-node
  let i = 1;
  while (i < tokens.length && tokens[i]!.startsWith('-')) {
    const a = tokens[i]!;
    if (a === '--test') return 'runs_tests';
    if (a === '-c' || a === '--check') return 'compile_only';
    if (a === '-e' || a === '--eval' || a === '-p' || a === '--print') return 'other';
    if (a === '--') { i += 1; break; }
    i += a === '-r' || a === '--require' || a === '--import' || a === '--loader' ? 2 : 1;
  }
  return tokens[i] ? classifyScriptPath(tokens[i]!) : 'other';
}

function classifyToolSubcommand(base: string, tokens: readonly string[]): CommandKind {
  if (base === 'cargo') {
    let idx = 1;
    while (idx < tokens.length && (tokens[idx]!.startsWith('+') || tokens[idx]!.startsWith('-'))) {
      const a = tokens[idx]!;
      idx += a === '--manifest-path' || a === '--color' || a === '-Z' || a === '-C' ? 2 : 1;
    }
    const sub = tokens[idx];
    if (!sub) return 'other';
    if (['check', 'c', 'clippy', 'build', 'b', 'doc', 'fmt', 'rustc', 'metadata', 'tree', 'verify-project'].includes(sub)) return 'compile_only';
    if (sub === 'test' || sub === 't' || sub === 'nextest' || sub === 'bench') {
      return beforeDashDash(tokens.slice(idx + 1)).includes('--no-run') ? 'compile_only' : 'runs_tests';
    }
    return 'other';
  }
  if (base === 'go') {
    const idx = skipLeadingFlags(tokens, 1, new Set(['-C']));
    const sub = tokens[idx];
    if (!sub) return 'other';
    if (['vet', 'build', 'fmt', 'doc', 'list', 'generate', 'mod'].includes(sub)) return 'compile_only';
    if (sub === 'test') return beforeDashDash(tokens.slice(idx + 1)).includes('-c') ? 'compile_only' : 'runs_tests';
    return 'other';
  }
  if (base === 'python' || base === 'python3' || base === 'py') {
    let i = 1;
    while (i < tokens.length && tokens[i]!.startsWith('-')) {
      const a = tokens[i]!;
      if (a === '-m' && i + 1 < tokens.length) {
        const mod = tokens[i + 1]!.toLowerCase();
        if (['mypy', 'pyright', 'basedpyright', 'flake8', 'ruff', 'pylint', 'py_compile', 'compileall', 'bandit', 'black', 'isort'].includes(mod)) return 'compile_only';
        if (['pytest', 'unittest', 'doctest', 'nose', 'nose2', 'behave'].includes(mod)) {
          return mod === 'pytest' && beforeDashDash(tokens.slice(i + 2)).some((t) => t === '--collect-only' || t === '--co') ? 'compile_only' : 'runs_tests';
        }
        return 'other';
      }
      if (a === '-c') return 'other';
      i += a === '-W' || a === '-X' ? 2 : 1;
    }
    return tokens[i] ? classifyScriptPath(tokens[i]!) : 'other';
  }
  if (base === 'dotnet') {
    const sub = tokens[1];
    if (sub === 'build' || sub === 'format' || sub === 'restore') return 'compile_only';
    if (sub === 'test') return 'runs_tests';
    return 'other';
  }
  if (base === 'swift') return tokens[1] === 'build' ? 'compile_only' : tokens[1] === 'test' ? 'runs_tests' : 'other';
  if (base === 'mix') {
    const sub = tokens[1];
    if (sub === 'compile' || sub === 'format' || sub === 'credo' || sub === 'dialyzer' || sub === 'xref') return 'compile_only';
    if (sub === 'test') return 'runs_tests';
    return 'other';
  }
  if (base === 'zig') {
    const sub = tokens[1];
    if (sub === 'test') return 'runs_tests';
    if (sub === 'build') return tokens.slice(2).includes('test') ? 'runs_tests' : 'compile_only';
    if (sub && ['build-exe', 'build-lib', 'build-obj', 'ast-check', 'fmt'].includes(sub)) return 'compile_only';
    return 'other';
  }
  if (base === 'make' || base === 'gmake' || base === 'just') {
    const targets: string[] = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const a = tokens[i]!;
      if (a === '-f' || a === '-C' || a === '-j' || a === '-d' || a === '--justfile') { i += 1; continue; }
      if (a.startsWith('-') || isEnvAssign(a)) continue;
      targets.push(a);
    }
    if (targets.length === 0) return 'other';
    if (targets.some((t) => classifyScriptName(t) === 'runs_tests')) return 'runs_tests';
    if (targets.every((t) => classifyScriptName(t) === 'compile_only')) return 'compile_only';
    return 'other';
  }
  if (base === 'gstack-port') {
    return tokens[1] === 'parity' || tokens[1] === 'audit' ? 'runs_tests' : 'other';
  }
  return 'other';
}

export function classifyCommandTokens(tokens: readonly string[]): CommandKind {
  const clean = unwrapPrefixTokens(tokens);
  if (clean.length === 0) return 'plumbing';
  const base = cmdBasename(clean[0]!);
  if (PLUMBING_CMDS.has(base)) return 'plumbing';
  if (COMPILE_ONLY_BINS.has(base)) return 'compile_only';
  if (TEST_RUNNER_BINS.has(base)) {
    if ((base === 'pytest' || base === 'py.test') && beforeDashDash(clean.slice(1)).some((t) => t === '--collect-only' || t === '--co')) {
      return 'compile_only';
    }
    return 'runs_tests';
  }
  if (base === 'bun' || base === 'npm' || base === 'pnpm' || base === 'yarn' || base === 'deno' || base === 'node' || base === 'tsx' || base === 'ts-node') {
    return classifyJsRuntime(base, clean);
  }
  if (['cargo', 'go', 'python', 'python3', 'py', 'dotnet', 'swift', 'mix', 'zig', 'make', 'gmake', 'just', 'gstack-port'].includes(base)) {
    return classifyToolSubcommand(base, clean);
  }
  if (clean[0]!.includes('/') || clean[0]!.includes('\\')) {
    return classifyScriptPath(clean[0]!);
  }
  return 'other';
}

export function isCompileOnlyCommand(spec: CommandSpec): boolean {
  const segments = extractCommandSegments(spec);
  let sawCompileOnly = false;
  for (const seg of segments) {
    const kind = classifyCommandTokens(seg);
    if (kind === 'compile_only') sawCompileOnly = true;
    else if (kind !== 'plumbing') return false;
  }
  return sawCompileOnly;
}

export function commandRunsTests(spec: CommandSpec): boolean {
  return extractCommandSegments(spec).some((seg) => classifyCommandTokens(seg) === 'runs_tests');
}

function classifyDirectCompileOnlyTokens(tokens: readonly string[]): 'plumbing' | 'compile_only' | 'other' {
  const clean = unwrapPrefixTokens(tokens);
  if (clean.length === 0) return 'plumbing';
  const base = cmdBasename(clean[0]!);
  if (PLUMBING_CMDS.has(base)) return 'plumbing';
  if (COMPILE_ONLY_BINS.has(base)) return 'compile_only';
  if (TEST_RUNNER_BINS.has(base)) {
    return (base === 'pytest' || base === 'py.test') &&
      beforeDashDash(clean.slice(1)).some((t) => t === '--collect-only' || t === '--co')
      ? 'compile_only'
      : 'other';
  }
  if (base === 'bun') {
    const idx = skipLeadingFlags(clean, 1, new Set(['--config', '-c', '--cwd', '--env-file', '--preload', '-r']));
    const sub = clean[idx];
    if (sub === 'build') return 'compile_only';
    if (sub === 'x') return classifyDirectCompileOnlyTokens(unwrapPrefixTokens(['bunx', ...clean.slice(idx + 1)]));
    return 'other';
  }
  if (base === 'npm' || base === 'pnpm' || base === 'yarn') {
    const idx = skipLeadingFlags(clean, 1, new Set(['--prefix', '-C', '--dir', '--cwd', '--filter', '-F', '--workspace', '-w', '--loglevel']));
    const sub = clean[idx];
    if (sub === 'exec' || sub === 'dlx') {
      const innerIdx = skipLeadingFlags(clean, idx + 1, new Set(['-p', '--package']));
      return classifyDirectCompileOnlyTokens(unwrapPrefixTokens(clean.slice(innerIdx)));
    }
    return 'other';
  }
  if (base === 'deno') {
    const sub = clean[1];
    return sub && ['check', 'lint', 'fmt', 'compile', 'doc'].includes(sub) ? 'compile_only' : 'other';
  }
  if (base === 'node' || base === 'tsx' || base === 'ts-node') {
    let i = 1;
    while (i < clean.length && clean[i]!.startsWith('-')) {
      const a = clean[i]!;
      if (a === '-c' || a === '--check') return 'compile_only';
      if (a === '--test' || a === '-e' || a === '--eval' || a === '-p' || a === '--print' || a === '--') return 'other';
      i += a === '-r' || a === '--require' || a === '--import' || a === '--loader' ? 2 : 1;
    }
    return 'other';
  }
  if (base === 'python' || base === 'python3' || base === 'py') {
    let i = 1;
    while (i < clean.length && clean[i]!.startsWith('-')) {
      const a = clean[i]!;
      if (a === '-m' && i + 1 < clean.length) {
        const mod = clean[i + 1]!.toLowerCase();
        if (['mypy', 'pyright', 'basedpyright', 'flake8', 'ruff', 'pylint', 'py_compile', 'compileall', 'bandit', 'black', 'isort'].includes(mod)) {
          return 'compile_only';
        }
        if (mod === 'pytest' && beforeDashDash(clean.slice(i + 2)).some((t) => t === '--collect-only' || t === '--co')) {
          return 'compile_only';
        }
        return 'other';
      }
      if (a === '-c') return 'other';
      i += a === '-W' || a === '-X' ? 2 : 1;
    }
    return 'other';
  }
  if (['cargo', 'go', 'dotnet', 'swift', 'mix', 'zig'].includes(base)) {
    return classifyToolSubcommand(base, clean) === 'compile_only' ? 'compile_only' : 'other';
  }
  return 'other';
}

export function verifyCmdRequiresFullExit(spec: CommandSpec): boolean {
  let compileCount = 0;
  for (const seg of extractCommandSegments(spec)) {
    const kind = classifyDirectCompileOnlyTokens(seg);
    if (kind === 'plumbing') continue;
    if (kind !== 'compile_only') return true;
    compileCount += 1;
  }
  return compileCount !== 1;
}

export function formatStructuredWarning(warning: PortStructuredWarning): string {
  return `${warning.code}: ${warning.message}`;
}

export function checkVerifyCommandWarnings(commands: PortCommandsConfig | undefined): PortStructuredWarning[] {
  if (!commands?.verify_cmd || commands.verify_skips_tests === true) return [];
  if (!isCompileOnlyCommand(commands.verify_cmd)) return [];
  if (commands.smoke_cmd && commandRunsTests(commands.smoke_cmd)) return [];
  return [{ code: VERIFY_NO_TESTS_CODE, message: VERIFY_NO_TESTS_MESSAGE }];
}
