/**
 * Provider CLIs baked into the CI image must be pinned to EXACT versions.
 *
 * The PTY harness (test/helpers/claude-pty-runner.ts) screen-scrapes the
 * claude CLI's TUI — trust dialog, input-prompt ready marker, spinner glyphs.
 * The image used to install `npm i -g @anthropic-ai/claude-code` UNPINNED and
 * rebuild weekly "to pick up CLI updates", while bun sat carefully pinned at
 * 1.3.13 two RUN lines above — the exact drift class the bun pin exists for.
 * Receipts: TUI drift broke the harness three separate times (welcome-screen
 * wedge vs CLI 2.1.233, skillify HOME discovery on 2.1.237, guard/freeze
 * hooks on 2.1.162), each debugged as a "flake" before being traced to an
 * unpinned weekly-latest CLI.
 *
 * This tripwire fails the free suite when any globally-installed npm package
 * in Dockerfile.ci lacks an exact `@X.Y.Z` pin. Bumps are deliberate: edit
 * the pin in a PR and run the PTY gate against the new TUI before merging.
 *
 * Bun comes from its release archive, verified by SHA-256 for every
 * architecture the image builds (#1706): nothing in the image is piped from
 * curl into a shell.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..');
const DOCKERFILE = path.join(__dirname, '..', '.github', 'docker', 'Dockerfile.ci');

/** Package specs from every `npm i -g` / `npm install -g` in the Dockerfile. */
export function globalNpmInstallSpecs(source: string): string[] {
  const specs: string[] = [];
  for (const match of source.matchAll(/npm\s+(?:i|install)\s+(?:-g|--global)\s+([^\n\\&|;]+)/g)) {
    for (const spec of match[1].trim().split(/\s+/)) {
      if (spec.startsWith('-')) continue; // flags like --no-fund
      specs.push(spec);
    }
  }
  return specs;
}

/** Exact pin = a trailing @<semver> with no range operator (no ^ ~ x *). */
export function isExactlyPinned(spec: string): boolean {
  // Scoped (@scope/name@1.2.3) or bare (name@1.2.3); version must be exact.
  const at = spec.lastIndexOf('@');
  if (at <= 0) return false; // no version at all (or a bare scope)
  const version = spec.slice(at + 1);
  return /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version);
}

describe('ci image provider-CLI pins', () => {
  const source = fs.readFileSync(DOCKERFILE, 'utf-8');
  const specs = globalNpmInstallSpecs(source);

  test('the image installs at least the claude CLI globally (scan must not rot)', () => {
    expect(
      specs.some((s) => s.startsWith('@anthropic-ai/claude-code@')),
      `expected a pinned @anthropic-ai/claude-code install in ${path.relative(ROOT, DOCKERFILE)}; found: ${specs.join(', ') || '(none)'}`,
    ).toBe(true);
  });

  test('every global npm install carries an exact @X.Y.Z pin', () => {
    const unpinned = specs.filter((s) => !isExactlyPinned(s));
    expect(
      unpinned,
      `unpinned global npm installs in Dockerfile.ci: ${unpinned.join(', ')}\n`
      + 'Pin the exact version (name@X.Y.Z) and bump via a PR that runs the '
      + 'PTY gate against the new TUI — weekly-latest CLI drift broke the '
      + 'harness three times before this tripwire existed.',
    ).toHaveLength(0);
  });

  test('the image installs the codex CLI globally so the Codex evals execute in CI', () => {
    expect(
      specs.some((s) => s.startsWith('@openai/codex@')),
      `expected a pinned @openai/codex install in ${path.relative(ROOT, DOCKERFILE)}; found: ${specs.join(', ')}`,
    ).toBe(true);
  });
});

/** Dockerfile source with `\`-continued lines joined into logical lines. */
function logicalLines(source: string): string[] {
  return source.replace(/\\\n/g, ' ').split('\n');
}

/** Logical lines that pipe a download straight into a shell. */
export function curlPipedToShell(source: string): string[] {
  return logicalLines(source).filter((line) => !/^\s*#/.test(line) &&
    /\b(?:curl|wget)\b/.test(line) && /\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/.test(line));
}

/** `<arch>) bun_target=...; bun_sha256=<hex>` arms of the Bun install `case`. */
export function bunArchiveArms(source: string): Map<string, string> {
  const arms = new Map<string, string>();
  for (const m of source.matchAll(/^\s*([\w|]+)\)\s*bun_target=[\w-]+;\s*bun_sha256=([0-9a-f]+)\s*;;/gm)) {
    for (const arch of m[1].split('|')) arms.set(arch, m[2]);
  }
  return arms;
}

/** Docker architectures each build of Dockerfile.ci produces (no `platforms:` = the amd64 runner's). */
export function builtArchitectures(workflowsDir: string): Set<string> {
  const archs = new Set<string>();
  for (const name of fs.readdirSync(workflowsDir)) {
    if (!/\.ya?ml$/.test(name)) continue;
    const workflow = Bun.YAML.parse(fs.readFileSync(path.join(workflowsDir, name), 'utf-8')) as any;
    for (const job of Object.values<any>(workflow?.jobs ?? {})) {
      for (const step of job?.steps ?? []) {
        if (!String(step?.uses ?? '').startsWith('docker/build-push-action@')) continue;
        if (step.with?.file !== '.github/docker/Dockerfile.ci') continue;
        const platforms = String(step.with?.platforms ?? 'linux/amd64').split(/[\s,]+/).filter(Boolean);
        for (const platform of platforms) archs.add(platform.replace(/^linux\//, ''));
      }
    }
  }
  return archs;
}

describe('ci image Bun install (#1706)', () => {
  const source = fs.readFileSync(DOCKERFILE, 'utf-8');
  const bunRun = logicalLines(source).find((line) => line.includes('oven-sh/bun/releases/download/bun-v${BUN_VERSION}/')) ?? '';

  test('nothing is piped from a download into a shell', () => {
    expect(curlPipedToShell(source), 'download the release archive and verify its SHA-256 instead').toEqual([]);
  });

  test('the tripwire recognizes the old installer pipe and leaves non-shell pipes alone', () => {
    expect(curlPipedToShell('RUN curl -fsSL https://bun.sh/install \\\n    | bash -s "bun-v1.4.0"\n')).toHaveLength(1);
    expect(curlPipedToShell('RUN curl -fsSL https://example.test/x.sh | sh\n')).toHaveLength(1);
    expect(curlPipedToShell('RUN curl -fsSL https://example.test/key.gpg | gpg --dearmor -o /k.gpg\n')).toEqual([]);
  });

  test('every architecture the image builds has a SHA-256-verified Bun archive', () => {
    const built = builtArchitectures(path.join(ROOT, '.github', 'workflows'));
    expect([...built], 'scan found no Dockerfile.ci build').toContain('amd64');
    const arms = bunArchiveArms(source);
    for (const arch of built) {
      expect(arms.get(arch), `no verified Bun archive for ${arch}`).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test('the archive is checked before it is unpacked, and unknown architectures fail closed', () => {
    expect(bunRun, 'Bun must come from the GitHub release archive').not.toBe('');
    const download = bunRun.indexOf('releases/download/');
    const verify = bunRun.indexOf('sha256sum -c');
    const unpack = bunRun.indexOf('unzip');
    expect(verify).toBeGreaterThan(download);
    expect(unpack).toBeGreaterThan(verify);
    expect(bunRun).toMatch(/\*\)(?:(?!;;).)*exit 1\s*;;/);
    expect(bunRun).toContain('test "$(bun --version)" = "${BUN_VERSION}"');
  });
});

describe('ci image codex authentication', () => {
  const workflowsDir = path.join(ROOT, '.github', 'workflows');
  const lanes: Array<{ lane: string; steps: any[] }> = [];
  for (const name of fs.readdirSync(workflowsDir).sort()) {
    if (!/\.ya?ml$/.test(name)) continue;
    const workflow = Bun.YAML.parse(fs.readFileSync(path.join(workflowsDir, name), 'utf-8')) as any;
    for (const [id, job] of Object.entries<any>(workflow?.jobs ?? {})) {
      const steps: any[] = job?.steps ?? [];
      if (job?.container && steps.some((step) => /test-paid-shards\.ts .*--slice/.test(String(step?.run ?? '')))) {
        lanes.push({ lane: `${name}:${id}`, steps });
      }
    }
  }

  test('every paid lane in the image logs the codex CLI in from the secret before it runs', () => {
    expect(lanes.length, 'scan found no paid lanes').toBeGreaterThanOrEqual(4);
    for (const { lane, steps } of lanes) {
      const login = steps.findIndex((step) => /codex"? login --with-api-key/.test(String(step?.run ?? '')));
      const run = steps.findIndex((step) => /test-paid-shards\.ts .*--slice/.test(String(step?.run ?? '')));
      expect(login, `${lane}: no codex login step`).toBeGreaterThanOrEqual(0);
      expect(login, `${lane}: codex login must precede the paid run`).toBeLessThan(run);
      const step = steps[login];
      expect(step.env?.OPENAI_API_KEY, `${lane}: key must arrive through env`).toBe('${{ secrets.OPENAI_API_KEY }}');
      expect(String(step.run), `${lane}: never inline a secret into run`).not.toContain('secrets.');
      expect(String(step.run)).toMatch(/codex"? login status/);
      expect(String(step.if ?? ''), `${lane}: same-repo runs only`)
        .toBe("github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository");
    }
  });
});

describe('other CI Bun installs match the image (#1713, #1706)', () => {
  const docker = fs.readFileSync(DOCKERFILE, 'utf-8');
  const imageSha = bunArchiveArms(docker).get('amd64');
  const imageVersion = docker.match(/^ARG BUN_VERSION=(\S+)$/m)?.[1];
  const engines = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8')).engines.bun;

  for (const rel of ['.gitlab-ci.yml', 'scripts/ubicloud/setup-free-suite.sh']) {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf-8');

    test(`${rel} downloads the verified linux-x64 archive instead of piping an installer into a shell`, () => {
      expect(curlPipedToShell(source)).toEqual([]);
      const download = source.indexOf('/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip');
      const verify = source.indexOf('sha256sum -c', download);
      const unpack = source.indexOf('unzip -q');
      expect(download).toBeGreaterThan(-1);
      expect(verify).toBeGreaterThan(download);
      expect(unpack).toBeGreaterThan(verify);
      expect(source).toContain('test "$(bun --version)" = "$BUN_VERSION"');
    });

    test(`${rel} links bunx next to the verified bun, as the bun.sh installer did`, () => {
      expect(source).toContain('ln -sf bun "$HOME/.bun/bin/bunx"');
      expect(source.indexOf('ln -sf bun "$HOME/.bun/bin/bunx"')).toBeGreaterThan(source.indexOf('unzip -q'));
    });

    test(`${rel} pins the same Bun version and SHA-256 as Dockerfile.ci`, () => {
      expect(imageSha).toMatch(/^[0-9a-f]{64}$/);
      const hashes = [...source.matchAll(/echo "([0-9a-f]{64}) /g)].map((m) => m[1]);
      expect(hashes).toEqual([imageSha!]);
      const version = source.match(/^\s*BUN_VERSION[=:]\s*"?([\d.]+)"?\s*$/m)?.[1];
      expect(version).toBe(imageVersion!);
      expect(Bun.semver.satisfies(imageVersion!, engines)).toBe(true);
    });
  }
});

describe('CI Node.js installs match the image and are verified (#3354)', () => {
  const docker = fs.readFileSync(DOCKERFILE, 'utf-8');
  const imageVersion = docker.match(/^ENV NODE_VERSION=(\S+)$/m)?.[1];
  const imageSha = docker.match(/^ARG NODE_SHA256=(\S+)$/m)?.[1];
  const nodeRun = logicalLines(docker).find((line) => line.includes('nodejs.org/dist/v${NODE_VERSION}/')) ?? '';

  test('Dockerfile.ci pins an exact Node.js version and the SHA-256 of its linux-x64 archive', () => {
    expect(imageVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(imageSha).toMatch(/^[0-9a-f]{64}$/);
  });

  test('Dockerfile.ci checks the Node.js archive before it is unpacked', () => {
    expect(nodeRun, 'Node.js must come from the nodejs.org release archive').not.toBe('');
    const download = nodeRun.indexOf('-o /tmp/node.tar.xz');
    const verify = nodeRun.indexOf('echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -');
    const unpack = nodeRun.indexOf('tar -xJ');
    expect(download).toBeGreaterThan(-1);
    expect(verify).toBeGreaterThan(download);
    expect(unpack).toBeGreaterThan(verify);
  });

  const rel = 'scripts/ubicloud/setup-free-suite.sh';
  const source = fs.readFileSync(path.join(ROOT, rel), 'utf-8');

  test(`${rel} pins the same Node.js version and SHA-256 as Dockerfile.ci`, () => {
    expect(imageSha).toMatch(/^[0-9a-f]{64}$/);
    expect(source.match(/^NODE_VERSION=(\S+)$/m)?.[1]).toBe(imageVersion!);
    expect(source.match(/^NODE_SHA256=(\S+)$/m)?.[1]).toBe(imageSha!);
  });

  test(`${rel} checks the Node.js archive before it is unpacked`, () => {
    const download = source.indexOf('/node-v$NODE_VERSION-linux-x64.tar.xz" -o "$node_tmp/node.tar.xz"');
    const verify = source.indexOf('echo "$NODE_SHA256  $node_tmp/node.tar.xz" | sha256sum -c -');
    const unpack = source.indexOf('tar -xJ');
    expect(download).toBeGreaterThan(-1);
    expect(verify).toBeGreaterThan(download);
    expect(unpack).toBeGreaterThan(verify);
  });
});

// Value: protects=the eval image ships an ffmpeg that runs /design-motion's checks and exports;
//   fails_when=Dockerfile.ci stops installing ffmpeg or stops failing the build on a missing filter or encoder;
//   why_new=the marathon design-motion-showcase case ran 0/3 on an image without ffmpeg (#3687); seam=none;
//   no_claim=reads the Dockerfile only; the image build runs the check itself
describe('ci image ffmpeg for the design-motion evals (#3687)', () => {
  const lines = logicalLines(fs.readFileSync(DOCKERFILE, 'utf-8')).filter((line) => !/^\s*#/.test(line));

  test('apt installs ffmpeg, which the marathon design-motion-showcase case needs', () => {
    expect(lines.some((line) => /apt-get install\b[^&|;]*\sffmpeg\b/.test(line))).toBe(true);
  });

  test('the build fails when that ffmpeg cannot run the motion checks and exports', () => {
    const verify = lines.find((line) => /\bffmpeg\b.*-filters/.test(line)) ?? '';
    for (const need of ['ffprobe', 'psnr', 'gblur', 'palettegen', 'paletteuse', 'signalstats', 'tile', 'libx264', 'gif']) {
      expect(verify, `Dockerfile.ci must check ffmpeg for ${need}`).toContain(need);
    }
  });
});

/** Extract the shell script written to /usr/local/bin/ci-apt-retry from Dockerfile.ci. */
export function extractCiAptRetryScript(source: string): string {
  const match = source.match(
    /RUN printf '%s\\n' \\\n([\s\S]*?)\n\s*> \/usr\/local\/bin\/ci-apt-retry/,
  );
  if (!match) return '';
  const scriptLines: string[] = [];
  for (const raw of match[1].split('\n')) {
    const trimmed = raw.trim().replace(/\s*\\$/, '');
    if (!trimmed.startsWith("'") || !trimmed.endsWith("'")) {
      throw new Error(`unexpected non-single-quoted line in ci-apt-retry printf block: ${raw}`);
    }
    scriptLines.push(trimmed.slice(1, -1));
  }
  return scriptLines.join('\n') + '\n';
}

// Value: protects=CI image builds survive outages on either mirror.hetzner.com or archive.ubuntu.com across every apt layer;
//   fails_when=Dockerfile.ci drops the upstream sources backup, removes mirror rotation from an apt layer, lets a dead mirror hang unbounded, or silently exits 0 when retries exhaust;
//   why_new=unconditional rewrite to mirror.hetzner.com broke build-image on consecutive CI runs when mirror.hetzner.com timed out; seam=local temp dirs + stub apt-get;
//   no_claim=verifies Dockerfile structure and real POSIX sh execution of ci-apt-retry against stubbed apt-get, not live network mirrors
describe('ci image apt mirror fallback', () => {
  const source = fs.readFileSync(DOCKERFILE, 'utf-8');
  const lines = logicalLines(source).filter((line) => !/^\s*#/.test(line));
  const script = extractCiAptRetryScript(source);

  test('preserves upstream ubuntu.sources outside sources.list.d and defaults to mirror.hetzner.com', () => {
    const setupLine = lines.find((line) => line.includes('/etc/apt/mirrors/ubuntu.sources.orig')) ?? '';
    expect(setupLine, 'Dockerfile.ci must back up ubuntu.sources to /etc/apt/mirrors/ubuntu.sources.orig').not.toBe('');
    const copyOrig = setupLine.indexOf('cp /etc/apt/sources.list.d/ubuntu.sources /etc/apt/mirrors/ubuntu.sources.orig');
    const makeHetzner = setupLine.indexOf('/etc/apt/mirrors/ubuntu.sources.hetzner');
    const activateHetzner = setupLine.indexOf('cp /etc/apt/mirrors/ubuntu.sources.hetzner /etc/apt/sources.list.d/ubuntu.sources');
    expect(copyOrig).toBeGreaterThan(-1);
    expect(makeHetzner).toBeGreaterThan(copyOrig);
    expect(activateHetzner).toBeGreaterThan(makeHetzner);
    expect(setupLine).toContain('http://archive.ubuntu.com/ubuntu');
    expect(setupLine).toContain('http://security.ubuntu.com/ubuntu');
    expect(setupLine).toContain('http://mirror.hetzner.com/ubuntu/packages');
    // Backups must stay outside sources.list.d/ so apt never warns on invalid extensions.
    expect(source).not.toContain('/etc/apt/sources.list.d/ubuntu.sources.orig');
  });

  test('configures bounded apt retries/timeouts and fatal update errors in 80-retries', () => {
    const retriesLine = lines.find((line) => line.includes('/etc/apt/apt.conf.d/80-retries')) ?? '';
    expect(retriesLine).not.toBe('');
    const retries = Number(retriesLine.match(/Acquire::Retries "(\d+)"/)?.[1]);
    const httpTimeout = Number(retriesLine.match(/Acquire::http::Timeout "(\d+)"/)?.[1]);
    const httpsTimeout = Number(retriesLine.match(/Acquire::https::Timeout "(\d+)"/)?.[1]);
    expect(retries).toBeGreaterThanOrEqual(1);
    expect(retries).toBeLessThanOrEqual(3);
    expect(httpTimeout).toBeGreaterThanOrEqual(10);
    expect(httpTimeout).toBeLessThanOrEqual(30);
    expect(httpsTimeout).toBeGreaterThanOrEqual(10);
    expect(httpsTimeout).toBeLessThanOrEqual(30);
    expect(retriesLine).toContain('APT::Update::Error-Mode "any";');
  });

  test('routes every apt-get install step and playwright install-deps through ci-apt-retry', () => {
    expect(script).toContain('#!/bin/sh');
    const aptInstallLines = lines.filter((line) => /\bapt-get install\b/.test(line));
    // Expect system deps, git PPA, gh CLI, fonts/xvfb, and ffmpeg.
    expect(aptInstallLines.length).toBeGreaterThanOrEqual(5);
    for (const line of aptInstallLines) {
      expect(line, `every apt-get install must use ci-apt-retry --update: ${line}`).toContain('ci-apt-retry --update apt-get install');
      expect(line, `old silent-exit-0 retry loop must stay removed: ${line}`).not.toContain('for i in 1 2 3');
    }
    const playwrightDepsLine = lines.find((line) => line.includes('playwright install-deps chromium')) ?? '';
    expect(playwrightDepsLine).toContain('ci-apt-retry --update npx playwright install-deps chromium');
  });

  test('removes third-party apt source lists after installing their package so Error-Mode=any cannot break later Ubuntu-only layers', () => {
    for (const listFile of ['/etc/apt/sources.list.d/git-core-ppa.list', '/etc/apt/sources.list.d/github-cli.list']) {
      const layer = lines.find((line) => line.includes(listFile)) ?? '';
      expect(layer, `Dockerfile.ci must configure ${listFile}`).not.toBe('');
      const addPos = layer.indexOf(listFile);
      const rmPos = layer.indexOf(`rm -rf /var/lib/apt/lists/* ${listFile}`);
      expect(rmPos, `${listFile} must be removed after install in the same RUN layer`).toBeGreaterThan(addPos);
    }
  });

  describe.skipIf(process.platform === 'win32')('ci-apt-retry POSIX sh behavior', () => {
    const UPSTREAM_SOURCES = [
      'Types: deb',
      'URIs: http://archive.ubuntu.com/ubuntu/',
      'Suites: noble noble-updates noble-backports',
      '',
      'Types: deb',
      'URIs: http://security.ubuntu.com/ubuntu/',
      'Suites: noble-security',
      '',
    ].join('\n');

    const HETZNER_SOURCES = UPSTREAM_SOURCES
      .replaceAll('http://archive.ubuntu.com/ubuntu', 'http://mirror.hetzner.com/ubuntu/packages')
      .replaceAll('http://security.ubuntu.com/ubuntu', 'http://mirror.hetzner.com/ubuntu/packages');

    function setupFixture(initial: 'hetzner' | 'upstream', stubBody: string) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-ci-apt-retry-'));
      const mirrorsDir = path.join(dir, 'mirrors');
      const listsDir = path.join(dir, 'lists');
      fs.mkdirSync(mirrorsDir, { recursive: true });
      fs.mkdirSync(listsDir, { recursive: true });
      fs.writeFileSync(path.join(mirrorsDir, 'ubuntu.sources.orig'), UPSTREAM_SOURCES);
      fs.writeFileSync(path.join(mirrorsDir, 'ubuntu.sources.hetzner'), HETZNER_SOURCES);
      const sourcesFile = path.join(dir, 'ubuntu.sources');
      fs.writeFileSync(sourcesFile, initial === 'hetzner' ? HETZNER_SOURCES : UPSTREAM_SOURCES);
      fs.writeFileSync(path.join(listsDir, 'stale_InRelease'), 'stale');
      const scriptPath = path.join(dir, 'ci-apt-retry');
      fs.writeFileSync(scriptPath, script, { mode: 0o755 });
      const stubPath = path.join(dir, 'stub-apt');
      fs.writeFileSync(stubPath, `#!/bin/sh\nset -eu\n${stubBody}\n`, { mode: 0o755 });
      const logFile = path.join(dir, 'calls.log');
      return {
        dir,
        mirrorsDir,
        listsDir,
        sourcesFile,
        scriptPath,
        stubPath,
        logFile,
        env: {
          ...process.env,
          APT_SOURCES_FILE: sourcesFile,
          APT_MIRRORS_DIR: mirrorsDir,
          APT_LISTS_DIR: listsDir,
          APT_GET_BIN: stubPath,
          APT_MAX_ATTEMPTS: '4',
          APT_RETRY_SLEEP: '0',
          TEST_LOG: logFile,
          TEST_SOURCES: sourcesFile,
          TEST_LISTS: listsDir,
        },
        cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
      };
    }

    test('passes POSIX sh -n syntax check', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-ci-apt-syntax-'));
      try {
        const scriptPath = path.join(dir, 'ci-apt-retry');
        fs.writeFileSync(scriptPath, script, { mode: 0o755 });
        const check = spawnSync('sh', ['-n', scriptPath], { encoding: 'utf-8', timeout: 10_000 });
        expect(check.status, check.stderr).toBe(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    test('falls back from mirror.hetzner.com to upstream Ubuntu on update failure, clears lists, and keeps upstream sticky', () => {
      const fx = setupFixture(
        'hetzner',
        [
          'mirror=$(grep -Fq "mirror.hetzner.com" "$TEST_SOURCES" && echo hetzner || echo upstream)',
          'stale=$(test -f "$TEST_LISTS/stale_InRelease" && echo stale || echo clean)',
          'echo "$mirror:$stale:$*" >> "$TEST_LOG"',
          'if [ "$mirror" = "hetzner" ]; then exit 100; fi',
        ].join('\n'),
      );
      try {
        const res = spawnSync(fx.scriptPath, ['--update', fx.stubPath, 'install', '-y', 'git'], {
          env: fx.env,
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(res.status, res.stderr).toBe(0);
        const calls = fs.readFileSync(fx.logFile, 'utf-8').trim().split('\n');
        expect(calls).toEqual([
          'hetzner:stale:update',
          'upstream:clean:update',
          'upstream:clean:install -y git --download-only',
          'upstream:clean:install -y git',
        ]);
        // Working mirror stays active so subsequent layers (Git PPA, gh, fonts, ffmpeg) avoid timing out again.
        const finalSources = fs.readFileSync(fx.sourcesFile, 'utf-8');
        expect(finalSources).toContain('http://archive.ubuntu.com/ubuntu/');
        expect(finalSources).not.toContain('mirror.hetzner.com');
      } finally {
        fx.cleanup();
      }
    });

    test('falls back when apt-get update succeeds on Hetzner but download-only fails before dpkg runs', () => {
      const fx = setupFixture(
        'hetzner',
        [
          'mirror=$(grep -Fq "mirror.hetzner.com" "$TEST_SOURCES" && echo hetzner || echo upstream)',
          'echo "$mirror:$*" >> "$TEST_LOG"',
          'if [ "$mirror" = "hetzner" ] && [ "$1" = "install" ]; then exit 100; fi',
        ].join('\n'),
      );
      try {
        const res = spawnSync(fx.scriptPath, ['--update', fx.stubPath, 'install', '-y', 'ffmpeg'], {
          env: fx.env,
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(res.status, res.stderr).toBe(0);
        expect(fs.readFileSync(fx.logFile, 'utf-8').trim().split('\n')).toEqual([
          'hetzner:update',
          'hetzner:install -y ffmpeg --download-only',
          'upstream:update',
          'upstream:install -y ffmpeg --download-only',
          'upstream:install -y ffmpeg',
        ]);
      } finally {
        fx.cleanup();
      }
    });

    test('switches back from upstream Ubuntu to mirror.hetzner.com when upstream fails', () => {
      const fx = setupFixture(
        'upstream',
        [
          'mirror=$(grep -Fq "mirror.hetzner.com" "$TEST_SOURCES" && echo hetzner || echo upstream)',
          'echo "$mirror:$*" >> "$TEST_LOG"',
          'if [ "$mirror" = "upstream" ]; then exit 100; fi',
        ].join('\n'),
      );
      try {
        const res = spawnSync(fx.scriptPath, ['--update', fx.stubPath, 'install', '-y', 'git'], {
          env: fx.env,
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(res.status, res.stderr).toBe(0);
        expect(fs.readFileSync(fx.logFile, 'utf-8').trim().split('\n')).toEqual([
          'upstream:update',
          'hetzner:update',
          'hetzner:install -y git --download-only',
          'hetzner:install -y git',
        ]);
        expect(fs.readFileSync(fx.sourcesFile, 'utf-8')).toContain('http://mirror.hetzner.com/ubuntu/packages/');
      } finally {
        fx.cleanup();
      }
    });

    test('bounds slow-drip mirror acquisition via timeout and falls back without interrupting dpkg', () => {
      const fx = setupFixture(
        'hetzner',
        [
          'mirror=$(grep -Fq "mirror.hetzner.com" "$TEST_SOURCES" && echo hetzner || echo upstream)',
          'echo "$mirror:$*" >> "$TEST_LOG"',
          'if [ "$mirror" = "hetzner" ] && [ "$1" = "install" ]; then sleep 5; fi',
        ].join('\n'),
      );
      try {
        const fakeTimeout = path.join(fx.dir, 'fake-timeout');
        const timeoutLog = path.join(fx.dir, 'timeout.log');
        // Exercise bounded execution portably even on hosts without GNU timeout.
        fs.writeFileSync(
          fakeTimeout,
          [
            '#!/bin/sh',
            'set -eu',
            'echo "timeout:$*" >> "$TEST_TIMEOUT_LOG"',
            'shift 3',
            'mirror=$(grep -Fq "mirror.hetzner.com" "$TEST_SOURCES" && echo hetzner || echo upstream)',
            'if [ "$mirror" = "hetzner" ] && [ "${2:-}" = "install" ]; then exit 124; fi',
            'exec "$@"',
          ].join('\n') + '\n',
          { mode: 0o755 },
        );
        const res = spawnSync(fx.scriptPath, ['--update', fx.stubPath, 'install', '-y', 'git'], {
          env: {
            ...fx.env,
            APT_TIMEOUT_BIN: fakeTimeout,
            APT_UPDATE_TIMEOUT: '120',
            APT_DOWNLOAD_TIMEOUT: '240',
            TEST_TIMEOUT_LOG: timeoutLog,
          },
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(res.status, res.stderr).toBe(0);
        const timeoutCalls = fs.readFileSync(timeoutLog, 'utf-8').trim().split('\n');
        expect(timeoutCalls[0]).toContain('timeout:-k 10 120 ');
        expect(timeoutCalls[1]).toContain('timeout:-k 10 240 ');
        expect(timeoutCalls[1]).toContain('--download-only');
        // The final dpkg install call runs unbounded (not wrapped in timeout).
        expect(timeoutCalls.every((line) => line.endsWith('update') || line.endsWith('--download-only'))).toBe(true);
        expect(fs.readFileSync(fx.logFile, 'utf-8').trim().split('\n')).toEqual([
          'hetzner:update',
          'upstream:update',
          'upstream:install -y git --download-only',
          'upstream:install -y git',
        ]);
      } finally {
        fx.cleanup();
      }
    });

    test('refuses to wipe APT_LISTS_DIR when its canonical path does not end in /lists', () => {
      const fx = setupFixture(
        'hetzner',
        [
          'mirror=$(grep -Fq "mirror.hetzner.com" "$TEST_SOURCES" && echo hetzner || echo upstream)',
          'if [ "$mirror" = "hetzner" ]; then exit 100; fi',
        ].join('\n'),
      );
      try {
        const unrelated = path.join(fx.dir, 'unrelated');
        fs.mkdirSync(unrelated, { recursive: true });
        const keepFile = path.join(unrelated, 'keep.txt');
        fs.writeFileSync(keepFile, 'keep');
        const linkPath = path.join(fx.dir, 'symlink-lists');
        fs.symlinkSync(unrelated, linkPath);
        const res = spawnSync(fx.scriptPath, ['--update', fx.stubPath, 'install', '-y', 'git'], {
          env: { ...fx.env, APT_LISTS_DIR: linkPath },
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(res.status, res.stderr).toBe(0);
        expect(fs.existsSync(keepFile)).toBe(true);
      } finally {
        fx.cleanup();
      }
    });

    test('alternates mirrors across all attempts and exits non-zero when every attempt fails', () => {
      const fx = setupFixture(
        'hetzner',
        [
          'mirror=$(grep -Fq "mirror.hetzner.com" "$TEST_SOURCES" && echo hetzner || echo upstream)',
          'echo "$mirror:$*" >> "$TEST_LOG"',
          'exit 42',
        ].join('\n'),
      );
      try {
        const res = spawnSync(fx.scriptPath, ['--update', fx.stubPath, 'install', '-y', 'git'], {
          env: fx.env,
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(res.status).toBe(42);
        expect(fs.readFileSync(fx.logFile, 'utf-8').trim().split('\n')).toEqual([
          'hetzner:update',
          'upstream:update',
          'hetzner:update',
          'upstream:update',
        ]);
      } finally {
        fx.cleanup();
      }
    });

    test('supports non-update commands like playwright install-deps chromium', () => {
      const fx = setupFixture(
        'hetzner',
        [
          'mirror=$(grep -Fq "mirror.hetzner.com" "$TEST_SOURCES" && echo hetzner || echo upstream)',
          'echo "$mirror:$*" >> "$TEST_LOG"',
          'if [ "$mirror" = "hetzner" ]; then exit 1; fi',
        ].join('\n'),
      );
      try {
        const res = spawnSync(fx.scriptPath, [fx.stubPath, 'install-deps', 'chromium'], {
          env: fx.env,
          encoding: 'utf-8',
          timeout: 10_000,
        });
        expect(res.status, res.stderr).toBe(0);
        expect(fs.readFileSync(fx.logFile, 'utf-8').trim().split('\n')).toEqual([
          'hetzner:install-deps chromium',
          'upstream:install-deps chromium',
        ]);
      } finally {
        fx.cleanup();
      }
    });
  });
});
