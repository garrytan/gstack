/**
 * Static property-based testing (PBT) framework and runner detection.
 * Inspects repository manifests only; never executes repository code.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bunIsolationArgs } from './bun-isolation';

export type Ecosystem =
  | 'javascript'
  | 'python'
  | 'rust'
  | 'go'
  | 'jvm'
  | 'elixir'
  | 'ruby'
  | 'haskell';

export interface DetectedPbtLibrary {
  name: string;
  package: string;
  ecosystem: Ecosystem;
  manifest: string;
  versionSpec: string | null;
  builtin: boolean;
}

export interface DetectedRunner {
  ecosystem: Ecosystem;
  runner: string;
  command: string;
  argv: string[];
  source: string;
}

export interface PbtRecommendation {
  ecosystem: Ecosystem;
  library: string;
  installCommand: string;
}

export interface DetectPbtResult {
  repoRoot: string;
  ecosystems: Ecosystem[];
  installed: DetectedPbtLibrary[];
  runners: DetectedRunner[];
  suggestedRunner: string | null;
  recommendations: PbtRecommendation[];
}

function readTextIfExists(filePath: string): string | null {
  try {
    if (!fs.statSync(filePath).isFile()) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function stripHashComments(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if (ch === '\\' && inDouble) {
          i += 1;
          continue;
        }
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle) inDouble = !inDouble;
        else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
      }
      return line;
    })
    .join('\n');
}

function detectJs(
  root: string,
  ecosystems: Set<Ecosystem>,
  installed: DetectedPbtLibrary[],
  runners: DetectedRunner[],
): void {
  const pkgPath = path.join(root, 'package.json');
  const pkgText = readTextIfExists(pkgPath);
  if (pkgText === null) return;

  ecosystems.add('javascript');
  let pkg: Record<string, unknown> = {};
  try {
    pkg = JSON.parse(pkgText) as Record<string, unknown>;
  } catch {
    return;
  }

  const allDeps: Record<string, string> = {};
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const map = pkg[field];
    if (map && typeof map === 'object') {
      for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
        if (typeof v === 'string') allDeps[k] = v;
      }
    }
  }

  const jsPbtCatalog: Array<{ pkg: string; name: string }> = [
    { pkg: 'fast-check', name: 'fast-check' },
    { pkg: '@fast-check/vitest', name: '@fast-check/vitest' },
    { pkg: '@fast-check/jest', name: '@fast-check/jest' },
    { pkg: '@fast-check/ava', name: '@fast-check/ava' },
    { pkg: 'jsverify', name: 'jsverify' },
    { pkg: 'testcheck', name: 'testcheck' },
  ];

  for (const item of jsPbtCatalog) {
    if (item.pkg in allDeps) {
      installed.push({
        name: item.name,
        package: item.pkg,
        ecosystem: 'javascript',
        manifest: 'package.json',
        versionSpec: allDeps[item.pkg] ?? null,
        builtin: false,
      });
    }
  }

  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? (pkg.scripts as Record<string, unknown>) : {};
  const testScript = typeof scripts.test === 'string' ? scripts.test.trim() : '';
  const hasBun =
    fs.existsSync(path.join(root, 'bun.lock')) ||
    fs.existsSync(path.join(root, 'bun.lockb')) ||
    '@types/bun' in allDeps ||
    /\bbun\s+test\b/.test(testScript);
  const hasPnpm = fs.existsSync(path.join(root, 'pnpm-lock.yaml'));
  const hasYarn = fs.existsSync(path.join(root, 'yarn.lock'));

  if ('vitest' in allDeps) {
    const argv = hasBun ? ['bunx', 'vitest', 'run'] : hasPnpm ? ['pnpm', 'vitest', 'run'] : ['npx', 'vitest', 'run'];
    runners.push({ ecosystem: 'javascript', runner: 'vitest', command: argv.join(' '), argv, source: 'package.json' });
  } else if ('jest' in allDeps) {
    const argv = hasPnpm ? ['pnpm', 'jest'] : hasYarn ? ['yarn', 'jest'] : ['npx', 'jest'];
    runners.push({ ecosystem: 'javascript', runner: 'jest', command: argv.join(' '), argv, source: 'package.json' });
  } else if (hasBun) {
    runners.push({ ecosystem: 'javascript', runner: 'bun test', command: 'bun test', argv: ['bun', 'test'], source: 'bun.lock/package.json' });
  } else if ('mocha' in allDeps) {
    runners.push({ ecosystem: 'javascript', runner: 'mocha', command: 'npx mocha', argv: ['npx', 'mocha'], source: 'package.json' });
  } else if (testScript && !/^echo\b/i.test(testScript)) {
    const argv = hasPnpm ? ['pnpm', 'test'] : hasYarn ? ['yarn', 'test'] : ['npm', 'test'];
    runners.push({ ecosystem: 'javascript', runner: 'npm-script', command: argv.join(' '), argv, source: 'package.json' });
  } else {
    runners.push({ ecosystem: 'javascript', runner: 'node --test', command: 'node --test', argv: ['node', '--test'], source: 'package.json' });
  }
}

function matchPythonRequirement(uncommented: string, pkgName: string): string | null | undefined {
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reqLineRe = new RegExp(`^\\s*${escaped}(?:\\[[^\\]]+\\])?(?:\\s*([<>=!~^][^;#\\r\\n]*))?(?:\\s*;.*)?$`, 'im');
  const mLine = reqLineRe.exec(uncommented);
  if (mLine) return mLine[1]?.trim() ?? null;

  const tomlDoubleRe = new RegExp(`"${escaped}(?:\\[[^\\]]+\\])?(?:\\s*([<>=!~^][^";]*))?(?:\\s*;[^"]*)?\\s*"`, 'i');
  const mDouble = tomlDoubleRe.exec(uncommented);
  if (mDouble) return mDouble[1]?.trim() ?? null;

  const tomlSingleRe = new RegExp(`'${escaped}(?:\\[[^\\]]+\\])?(?:\\s*([<>=!~^][^';]*))?(?:\\s*;[^']*)?\\s*'`, 'i');
  const mSingle = tomlSingleRe.exec(uncommented);
  if (mSingle) return mSingle[1]?.trim() ?? null;

  const tomlKeyRe = new RegExp(`^\\s*${escaped}\\s*=\\s*(?:"([^"]+)"|\\{[^}]*version\\s*=\\s*"([^"]+)"|\\{)`, 'im');
  const mKey = tomlKeyRe.exec(uncommented);
  if (mKey) return (mKey[1] ?? mKey[2] ?? null);

  return undefined;
}

function detectPython(
  root: string,
  ecosystems: Set<Ecosystem>,
  installed: DetectedPbtLibrary[],
  runners: DetectedRunner[],
): void {
  const candidates = [
    'pyproject.toml',
    'requirements.txt',
    'requirements-dev.txt',
    'requirements-test.txt',
    'setup.cfg',
    'Pipfile',
  ];
  const texts: Array<{ file: string; content: string }> = [];
  for (const f of candidates) {
    const text = readTextIfExists(path.join(root, f));
    if (text !== null) texts.push({ file: f, content: stripHashComments(text) });
  }
  if (texts.length === 0) return;

  ecosystems.add('python');
  let foundHypothesis = false;
  let hasPytest = fs.existsSync(path.join(root, 'pytest.ini'));

  for (const { file, content } of texts) {
    if (!foundHypothesis) {
      const ver = matchPythonRequirement(content, 'hypothesis');
      if (ver !== undefined) {
        foundHypothesis = true;
        installed.push({
          name: 'hypothesis',
          package: 'hypothesis',
          ecosystem: 'python',
          manifest: file,
          versionSpec: ver,
          builtin: false,
        });
      }
    }
    if (
      matchPythonRequirement(content, 'pytest') !== undefined ||
      /^\[tool\.pytest(?:\.ini_options)?\]/m.test(content)
    ) {
      hasPytest = true;
    }
  }

  if (hasPytest) {
    runners.push({ ecosystem: 'python', runner: 'pytest', command: 'pytest', argv: ['pytest'], source: texts[0]!.file });
  } else {
    runners.push({
      ecosystem: 'python',
      runner: 'unittest',
      command: 'python3 -m unittest',
      argv: ['python3', '-m', 'unittest'],
      source: texts[0]!.file,
    });
  }
}

function detectRust(
  root: string,
  ecosystems: Set<Ecosystem>,
  installed: DetectedPbtLibrary[],
  runners: DetectedRunner[],
): void {
  const text = readTextIfExists(path.join(root, 'Cargo.toml'));
  if (text === null) return;

  ecosystems.add('rust');
  const clean = stripHashComments(text);
  const crates = ['proptest', 'quickcheck', 'bolero', 'arbtest'];
  for (const crate of crates) {
    const re = new RegExp(`^\\s*${crate}\\s*=\\s*(?:"([^"]+)"|\\{[^}]*version\\s*=\\s*"([^"]+)"|\\{)`, 'm');
    const m = re.exec(clean);
    if (m) {
      installed.push({
        name: crate,
        package: crate,
        ecosystem: 'rust',
        manifest: 'Cargo.toml',
        versionSpec: m[1] ?? m[2] ?? null,
        builtin: false,
      });
    }
  }
  runners.push({ ecosystem: 'rust', runner: 'cargo test', command: 'cargo test', argv: ['cargo', 'test'], source: 'Cargo.toml' });
}

function detectGo(
  root: string,
  ecosystems: Set<Ecosystem>,
  installed: DetectedPbtLibrary[],
  runners: DetectedRunner[],
): void {
  const text = readTextIfExists(path.join(root, 'go.mod'));
  if (text === null) return;

  ecosystems.add('go');
  const rapidMatch = /pgregory\.net\/rapid\s+(v[\w.-]+)/.exec(text);
  if (rapidMatch) {
    installed.push({
      name: 'rapid',
      package: 'pgregory.net/rapid',
      ecosystem: 'go',
      manifest: 'go.mod',
      versionSpec: rapidMatch[1] ?? null,
      builtin: false,
    });
  }
  const gopterMatch = /github\.com\/leanovate\/gopter\s+(v[\w.-]+)/.exec(text);
  if (gopterMatch) {
    installed.push({
      name: 'gopter',
      package: 'github.com/leanovate/gopter',
      ecosystem: 'go',
      manifest: 'go.mod',
      versionSpec: gopterMatch[1] ?? null,
      builtin: false,
    });
  }
  installed.push({
    name: 'testing/quick',
    package: 'testing/quick',
    ecosystem: 'go',
    manifest: 'go.mod',
    versionSpec: 'stdlib',
    builtin: true,
  });
  runners.push({ ecosystem: 'go', runner: 'go test', command: 'go test ./...', argv: ['go', 'test', './...'], source: 'go.mod' });
}

function detectOtherEcosystems(
  root: string,
  ecosystems: Set<Ecosystem>,
  installed: DetectedPbtLibrary[],
  runners: DetectedRunner[],
): void {
  const jvmFiles = ['pom.xml', 'build.gradle', 'build.gradle.kts'];
  for (const f of jvmFiles) {
    const text = readTextIfExists(path.join(root, f));
    if (text === null) continue;
    ecosystems.add('jvm');
    const checks: Array<{ re: RegExp; name: string; pkg: string }> = [
      { re: /net\.jqwik/i, name: 'jqwik', pkg: 'net.jqwik:jqwik' },
      { re: /junit-quickcheck/i, name: 'junit-quickcheck', pkg: 'com.pholser:junit-quickcheck-core' },
      { re: /kotest-property/i, name: 'kotest-property', pkg: 'io.kotest:kotest-property' },
      { re: /scalacheck/i, name: 'scalacheck', pkg: 'org.scalacheck:scalacheck' },
    ];
    for (const c of checks) {
      if (c.re.test(text) && !installed.some((x) => x.name === c.name)) {
        installed.push({ name: c.name, package: c.pkg, ecosystem: 'jvm', manifest: f, versionSpec: null, builtin: false });
      }
    }
    if (!runners.some((r) => r.ecosystem === 'jvm')) {
      const isGradle = f.startsWith('build.gradle');
      const argv = isGradle ? ['./gradlew', 'test'] : ['mvn', 'test'];
      runners.push({ ecosystem: 'jvm', runner: isGradle ? 'gradle' : 'maven', command: argv.join(' '), argv, source: f });
    }
  }

  const mixText = readTextIfExists(path.join(root, 'mix.exs'));
  if (mixText !== null) {
    ecosystems.add('elixir');
    const cleanMix = stripHashComments(mixText);
    for (const lib of ['stream_data', 'propcheck']) {
      if (new RegExp(`:?${lib}\\b`).test(cleanMix)) {
        installed.push({ name: lib, package: lib, ecosystem: 'elixir', manifest: 'mix.exs', versionSpec: null, builtin: false });
      }
    }
    runners.push({ ecosystem: 'elixir', runner: 'mix test', command: 'mix test', argv: ['mix', 'test'], source: 'mix.exs' });
  }

  const gemfile = readTextIfExists(path.join(root, 'Gemfile'));
  if (gemfile !== null) {
    ecosystems.add('ruby');
    const cleanGem = stripHashComments(gemfile);
    for (const lib of ['rantly', 'prop_check']) {
      if (new RegExp(`["']${lib}["']`).test(cleanGem)) {
        installed.push({ name: lib, package: lib, ecosystem: 'ruby', manifest: 'Gemfile', versionSpec: null, builtin: false });
      }
    }
    const isRspec = /["']rspec/i.test(cleanGem);
    const argv = isRspec ? ['bundle', 'exec', 'rspec'] : ['bundle', 'exec', 'rake', 'test'];
    runners.push({ ecosystem: 'ruby', runner: isRspec ? 'rspec' : 'rake test', command: argv.join(' '), argv, source: 'Gemfile' });
  }

  let cabalFile: string | null = null;
  try {
    cabalFile = fs.readdirSync(root).find((f) => f.endsWith('.cabal')) ?? null;
  } catch {
    cabalFile = null;
  }
  const haskellManifest = cabalFile ?? (fs.existsSync(path.join(root, 'package.yaml')) ? 'package.yaml' : null);
  if (haskellManifest) {
    const hsText = readTextIfExists(path.join(root, haskellManifest));
    if (hsText !== null) {
      ecosystems.add('haskell');
      for (const lib of ['QuickCheck', 'hedgehog']) {
        if (new RegExp(`\\b${lib}\\b`).test(hsText)) {
          installed.push({ name: lib, package: lib, ecosystem: 'haskell', manifest: haskellManifest, versionSpec: null, builtin: false });
        }
      }
      const isStack = fs.existsSync(path.join(root, 'stack.yaml'));
      const argv = isStack ? ['stack', 'test'] : ['cabal', 'test'];
      runners.push({ ecosystem: 'haskell', runner: argv.join(' '), command: argv.join(' '), argv, source: haskellManifest });
    }
  }
}

function buildRecommendations(
  root: string,
  ecosystems: readonly Ecosystem[],
  installed: readonly DetectedPbtLibrary[],
): PbtRecommendation[] {
  const recs: PbtRecommendation[] = [];
  const hasThirdParty = (eco: Ecosystem) => installed.some((l) => l.ecosystem === eco && !l.builtin);

  for (const eco of ecosystems) {
    if (hasThirdParty(eco)) continue;
    if (eco === 'javascript') {
      const hasBun = fs.existsSync(path.join(root, 'bun.lock')) || fs.existsSync(path.join(root, 'bun.lockb'));
      const hasPnpm = fs.existsSync(path.join(root, 'pnpm-lock.yaml'));
      const hasYarn = fs.existsSync(path.join(root, 'yarn.lock'));
      const installCommand = hasBun
        ? 'bun add -d fast-check'
        : hasPnpm
          ? 'pnpm add -D fast-check'
          : hasYarn
            ? 'yarn add -D fast-check'
            : 'npm install -D fast-check';
      recs.push({ ecosystem: eco, library: 'fast-check', installCommand });
    } else if (eco === 'python') {
      const hasUv = fs.existsSync(path.join(root, 'uv.lock'));
      recs.push({
        ecosystem: eco,
        library: 'hypothesis',
        installCommand: hasUv ? 'uv add --dev hypothesis' : 'pip install hypothesis',
      });
    } else if (eco === 'rust') {
      recs.push({ ecosystem: eco, library: 'proptest', installCommand: 'cargo add --dev proptest' });
    } else if (eco === 'go') {
      recs.push({ ecosystem: eco, library: 'pgregory.net/rapid', installCommand: 'go get pgregory.net/rapid' });
    } else if (eco === 'jvm') {
      recs.push({ ecosystem: eco, library: 'net.jqwik:jqwik', installCommand: 'Add net.jqwik:jqwik to test dependencies' });
    } else if (eco === 'elixir') {
      recs.push({ ecosystem: eco, library: 'stream_data', installCommand: 'Add {:stream_data, "~> 1.1", only: :test} to mix.exs' });
    } else if (eco === 'ruby') {
      recs.push({ ecosystem: eco, library: 'rantly', installCommand: 'bundle add rantly --group test' });
    } else if (eco === 'haskell') {
      recs.push({ ecosystem: eco, library: 'QuickCheck', installCommand: 'Add QuickCheck to test-suite build-depends' });
    }
  }
  return recs;
}

export function detectPbt(repoRoot: string): DetectPbtResult {
  const absRoot = path.resolve(repoRoot);
  if (!fs.existsSync(absRoot)) {
    throw new Error(`Repository path does not exist: ${repoRoot}`);
  }

  const ecosystems = new Set<Ecosystem>();
  const installed: DetectedPbtLibrary[] = [];
  const runners: DetectedRunner[] = [];

  detectJs(absRoot, ecosystems, installed, runners);
  detectPython(absRoot, ecosystems, installed, runners);
  detectRust(absRoot, ecosystems, installed, runners);
  detectGo(absRoot, ecosystems, installed, runners);
  detectOtherEcosystems(absRoot, ecosystems, installed, runners);

  const ecoList = [...ecosystems];
  const recommendations = buildRecommendations(absRoot, ecoList, installed);

  return {
    repoRoot: absRoot,
    ecosystems: ecoList,
    installed,
    runners,
    suggestedRunner: runners[0]?.command ?? null,
    recommendations,
  };
}

function localNodeBin(repoRoot: string, name: string): string | null {
  const rel = process.platform === 'win32'
    ? path.posix.join('node_modules/.bin', `${name}.cmd`)
    : path.posix.join('node_modules/.bin', name);
  return fs.existsSync(path.join(repoRoot, rel)) ? `./${rel}` : null;
}

function extractGoTestFunctions(filePath: string): string[] {
  const src = readTextIfExists(filePath);
  if (src === null) return [];
  const names: string[] = [];
  const re = /^func\s+(Test[A-Z0-9_][A-Za-z0-9_]*)\s*\(/gm;
  for (const m of src.matchAll(re)) {
    if (m[1]) names.push(m[1]);
  }
  return [...new Set(names)];
}

export function inferTestRunnerForFile(repoRoot: string, relFilePath: string): string[] {
  const norm = (process.platform === 'win32' ? relFilePath.replace(/\\/g, '/') : relFilePath).replace(/^\.\//, '');
  const ext = path.posix.extname(norm).toLowerCase();
  const detected = detectPbt(repoRoot);

  if (ext === '.py') {
    const py = detected.runners.find((r) => r.ecosystem === 'python');
    return py && py.runner === 'pytest' ? ['pytest', norm] : ['python3', '-m', 'unittest', norm];
  }

  if (ext === '.go') {
    const dir = path.posix.dirname(norm);
    const pkgTarget = dir === '.' ? './' : `./${dir}`;
    const names = extractGoTestFunctions(path.join(repoRoot, norm));
    if (names.length === 0) {
      throw new Error(
        `Cannot narrow Go tests for "${norm}" (no top-level Test* functions found). Pass an explicit --test-cmd such as "go test ${pkgTarget} -run ^TestMyProperty$".`,
      );
    }
    return ['go', 'test', pkgTarget, '-run', `^(${names.join('|')})$`];
  }

  if (ext === '.rs') {
    const m = /^tests\/([^/]+)\.rs$/.exec(norm);
    if (!m) {
      throw new Error(
        `Cannot narrow Rust tests for "${norm}" without running the entire Cargo suite. Place integration tests under tests/<name>.rs or pass an explicit --test-cmd such as "cargo test <test_name>".`,
      );
    }
    return ['cargo', 'test', '--test', m[1]!];
  }

  if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    const js = detected.runners.find((r) => r.ecosystem === 'javascript');
    const anchored = `./${norm}`;
    if (js && (js.runner === 'vitest' || js.runner === 'jest' || js.runner === 'mocha')) {
      const bin = localNodeBin(repoRoot, js.runner);
      if (!bin) {
        throw new Error(
          `Detected ${js.runner} in package.json, but ${path.posix.join('node_modules/.bin', js.runner)} is not installed locally. Install dependencies or pass --test-cmd explicitly.`,
        );
      }
      if (js.runner === 'vitest') return [bin, 'run', anchored];
      if (js.runner === 'jest') return [bin, '--runTestsByPath', anchored];
      return [bin, anchored];
    }
    if (js && js.runner === 'bun test') {
      return ['bun', ...bunIsolationArgs(), 'test', anchored];
    }
    if (js && js.runner === 'node --test') {
      return ['node', '--test', anchored];
    }
    return ext.endsWith('ts') || ext.endsWith('tsx')
      ? ['bun', ...bunIsolationArgs(), 'test', anchored]
      : ['node', '--test', anchored];
  }

  if (ext === '.exs' && detected.ecosystems.includes('elixir')) {
    return ['mix', 'test', norm];
  }
  if (norm.endsWith('_spec.rb') && detected.runners.some((r) => r.runner === 'rspec')) {
    return ['bundle', 'exec', 'rspec', norm];
  }

  throw new Error(
    `Cannot infer an isolated single-file test runner for "${norm}". Pass --test-cmd "<runner> ${norm}" or -- <argv...>.`,
  );
}
