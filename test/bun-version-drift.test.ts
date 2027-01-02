/**
 * One Bun version across every CI surface.
 *
 * The drift class this pins: Dockerfile.ci's comment records that the old
 * `| BUN_VERSION=x.y.z bash` form silently installed latest on every image
 * rebuild (observed 1.3.13/1.3.14 drift vs the 1.3.10 devs ran locally),
 * and before 2026-08-29 the lanes disagreed four ways (1.3.13 / latest /
 * unpinned / 1.3.10). Different Bun versions change test-runner OUTPUT
 * SHAPES the strict classifiers regex-match, spawn semantics, and shell
 * parsing — a lane on a different Bun is testing a different product.
 *
 * Bumping Bun: change every surface in one commit; this test names each one.
 *
 * E1: bin/gstack-bun-version.sh is the one source setup and the auto-updater
 * read. Its install default is the CI pin; its tested version is the supported
 * minimum: engines.bun's lower bound, setup's install hint and README's
 * requirement; its floor (1.3.3) is the security
 * boundary below which the no-autoload compile flags are silently ignored.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LAST_STEPS } from '../scripts/free-tests-watch';

const ROOT = path.resolve(__dirname, '..');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');

interface Pin {
  surface: string;
  version: string;
  /** The workflow job the pin sits in (empty outside a workflow). */
  job?: string;
}

/** The one job that also runs on the supported minimum, GSTACK_BUN_TESTED. */
const DEFAULT_BUN_JOB = 'quick-bun-default';

function collectPins(): Pin[] {
  const pins: Pin[] = [];

  for (const name of fs.readdirSync(WORKFLOWS_DIR).sort()) {
    if (!/\.ya?ml$/.test(name)) continue;
    const source = fs.readFileSync(path.join(WORKFLOWS_DIR, name), 'utf-8');
    const lines = source.split('\n');
    let job = '';
    for (let i = 0; i < lines.length; i++) {
      job = lines[i].match(/^ {2}([A-Za-z0-9_-]+):\s*$/)?.[1] ?? job;
      if (!/uses:\s*oven-sh\/setup-bun@/.test(lines[i])) continue;
      // A pinned stanza is `with:` + `bun-version: <v>` within the next few
      // lines; an unpinned setup-bun is itself drift (installs latest).
      const window = lines.slice(i + 1, i + 4).join('\n');
      const m = window.match(/bun-version:\s*["']?([\w.]+)["']?/);
      pins.push({
        surface: `${name}:${i + 1}`,
        version: m ? m[1] : '<unpinned setup-bun — installs latest>',
        job,
      });
    }
  }

  const dockerfile = fs.readFileSync(
    path.join(ROOT, '.github', 'docker', 'Dockerfile.ci'), 'utf-8');
  const dockerPin = dockerfile.match(/^ARG BUN_VERSION=["']?([\w.]+)["']?$/m);
  pins.push({
    surface: 'Dockerfile.ci',
    version: dockerPin ? dockerPin[1] : '<no ARG BUN_VERSION=X.Y.Z>',
  });

  const gitlab = fs.readFileSync(path.join(ROOT, '.gitlab-ci.yml'), 'utf-8');
  const gitlabPin = gitlab.match(/BUN_VERSION:\s*["']?([\w.]+)["']?/);
  pins.push({
    surface: '.gitlab-ci.yml',
    version: gitlabPin ? gitlabPin[1] : '<no BUN_VERSION>',
  });

  return pins;
}

describe('bun version pins', () => {
  test('every CI surface pins the same bun version (the job that also runs the minimum aside)', () => {
    const pins = collectPins().filter(p => p.job !== DEFAULT_BUN_JOB);
    // Sanity: the scan found the known surfaces (a regex rot that finds
    // nothing must fail loudly, not vacuously pass).
    expect(pins.length).toBeGreaterThanOrEqual(6);

    const versions = [...new Set(pins.map((p) => p.version))];
    const detail = pins.map((p) => `${p.surface} → ${p.version}`).join('\n');
    expect(versions, `bun version drift across CI surfaces:\n${detail}`).toHaveLength(1);
    expect(versions[0]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test('every CI surface requires Bun 1.4.0 or newer for safe extra-stdio ownership', () => {
    // Matching pins alone would allow every lane to regress together. Older
    // Linux Bun releases double-close extra stdio FDs during subprocess GC,
    // which can close unrelated listeners after the OS reuses an FD number.
    // https://github.com/oven-sh/bun/issues/34785#issuecomment-5020318035
    for (const pin of collectPins()) {
      expect(pin.version, `${pin.surface} must pin a stable numeric version`).toMatch(/^\d+\.\d+\.\d+$/);
      expect(
        Bun.semver.satisfies(pin.version, '>=1.4.0'),
        `${pin.surface} pins Bun ${pin.version}; Bun >=1.4.0 is required for safe extra-stdio ownership`,
      ).toBe(true);
    }
  });
});

function bunVersionsFile(): { floor: string; tested: string; installDefault: string; verified: string[]; targets: string[] } {
  const src = fs.readFileSync(path.join(ROOT, 'bin', 'gstack-bun-version.sh'), 'utf-8');
  return {
    floor: src.match(/^GSTACK_BUN_FLOOR="([^"]+)"$/m)?.[1] ?? '<no GSTACK_BUN_FLOOR>',
    tested: src.match(/^GSTACK_BUN_TESTED="([^"]+)"$/m)?.[1] ?? '<no GSTACK_BUN_TESTED>',
    installDefault: src.match(/^GSTACK_BUN_DEFAULT="([^"]+)"$/m)?.[1] ?? '<no GSTACK_BUN_DEFAULT>',
    verified: (src.match(/^GSTACK_BUN_VERIFIED="([^"]+)"$/m)?.[1] ?? '').split(/\s+/).filter(Boolean),
    targets: (src.match(/^GSTACK_BUN_TARGETS="([^"]+)"$/m)?.[1] ?? '').split(/\s+/).filter(Boolean),
  };
}

// Plan A2/A-g + B1: the install default is separate from the floor. It must be
// a verified archive at or above the minimum across macOS, Linux, and Windows.
// CI runs on it, and one CI job also runs the launch and hook tests on the
// minimum so neither is untested.
describe('install default Bun (A2, A-g)', () => {
  const { tested, installDefault, verified, targets } = bunVersionsFile();
  test('GSTACK_BUN_DEFAULT is a verified archive and not below the supported minimum', () => {
    expect(verified).toContain(installDefault);
    expect(verified).toContain(tested);
    expect(Bun.semver.order(installDefault, tested)).toBeGreaterThanOrEqual(0);
  });
  test('every verified version has a distinct SHA-256 for every macOS, Linux, and Windows target', () => {
    for (const required of ['darwin-aarch64', 'darwin-x64', 'linux-x64', 'linux-x64-baseline', 'linux-aarch64', 'windows-x64']) {
      expect(targets).toContain(required);
    }
    const seen = new Map<string, string>();
    for (const version of verified) {
      const r = spawnSync(
        'bash',
        ['-c', `. "${path.join(ROOT, 'bin', 'gstack-bun-version.sh')}" && for t in $GSTACK_BUN_TARGETS; do h=$(gstack_bun_archive_sha256 "$t" "$1") || exit 1; printf '%s %s\n' "$t" "$h"; done`, 'bash', version],
        { encoding: 'utf-8', timeout: 10_000 },
      );
      expect(r.status, `Bun ${version}: ${r.stderr}`).toBe(0);
      const rows = r.stdout.trim().split('\n').filter(Boolean);
      expect(rows, `Bun ${version}`).toHaveLength(targets.length);
      for (const row of rows) {
        const [target, hash] = row.split(' ');
        expect(hash, `Bun ${version} ${target}`).toMatch(/^[0-9a-f]{64}$/);
        expect(seen.get(hash), `duplicate SHA-256 for ${version}/${target} and ${seen.get(hash)}`).toBeUndefined();
        seen.set(hash, `${version}/${target}`);
      }
    }
    const unknown = spawnSync(
      'bash',
      ['-c', `. "${path.join(ROOT, 'bin', 'gstack-bun-version.sh')}" && ! gstack_bun_archive_sha256 darwin-arm64 && ! gstack_bun_archive_sha256 freebsd-x64 && ! gstack_bun_archive_sha256 linux-riscv64`, 'bash'],
      { encoding: 'utf-8', timeout: 10_000 },
    );
    expect(unknown.status, unknown.stderr).toBe(0);
    expect(unknown.stdout).toBe('');
  });
  test('gstack_bun_target maps macOS, Linux, and Windows hosts to verified targets and rejects unsupported platforms', () => {
    const cases: Array<[string[], string | null]> = [
      [['Darwin', 'arm64'], 'darwin-aarch64'],
      [['Darwin', 'aarch64'], 'darwin-aarch64'],
      [['Darwin', 'x86_64', '1'], 'darwin-x64'],
      [['Darwin', 'x86_64', '0'], 'darwin-x64-baseline'],
      [['Linux', 'x86_64', '1'], 'linux-x64'],
      [['Linux', 'x86_64', '0'], 'linux-x64-baseline'],
      [['Linux', 'aarch64'], 'linux-aarch64'],
      [['Linux', 'arm64'], 'linux-aarch64'],
      [['MINGW64_NT-10.0', 'x86_64', '1'], 'windows-x64'],
      [['MSYS_NT-10.0', 'x86_64', '0'], 'windows-x64-baseline'],
      [['CYGWIN_NT-10.0', 'x86_64', '1'], 'windows-x64'],
      [['Windows_NT', 'amd64', '1'], 'windows-x64'],
      [['FreeBSD', 'x86_64'], null],
      [['Darwin', 'i386'], null],
      [['Linux', 'riscv64'], null],
      [['MINGW64_NT-10.0', 'arm64'], null],
    ];
    for (const [args, want] of cases) {
      const r = spawnSync(
        'bash',
        ['-c', `. "${path.join(ROOT, 'bin', 'gstack-bun-version.sh')}" && gstack_bun_target "$@"`, 'bash', ...args],
        { encoding: 'utf-8', timeout: 10_000 },
      );
      if (want === null) {
        expect(r.status, `expected unsupported for ${args.join(' ')}`).not.toBe(0);
        expect(r.stdout.trim()).toBe('');
      } else {
        expect(r.status, `${args.join(' ')}: ${r.stderr}`).toBe(0);
        expect(r.stdout.trim()).toBe(want);
        expect(targets).toContain(want);
      }
    }
  });
  test.skipIf(process.platform === 'win32')('gstack_bun_target rejects musl under set -o pipefail even when ldd --version exits 1', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-bun-musl-'));
    try {
      const fakeBin = path.join(base, 'bin');
      fs.mkdirSync(fakeBin);
      fs.writeFileSync(path.join(fakeBin, 'uname'), '#!/usr/bin/env bash\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n', { mode: 0o755 });
      fs.writeFileSync(path.join(fakeBin, 'ldd'), '#!/usr/bin/env bash\necho "musl libc (x86_64)" >&2\nexit 1\n', { mode: 0o755 });
      const r = spawnSync(
        'bash',
        ['-o', 'pipefail', '-c', `. "${path.join(ROOT, 'bin', 'gstack-bun-version.sh')}" && gstack_bun_target`],
        { encoding: 'utf-8', env: { PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}` }, timeout: 10_000 },
      );
      expect(r.status).not.toBe(0);
      expect(r.stdout.trim()).toBe('');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  test('one CI job runs the quick free tier on GSTACK_BUN_DEFAULT and the launch tests on the minimum, and the free-tests aggregate requires it', () => {
    const inJob = collectPins().filter(p => p.job === DEFAULT_BUN_JOB);
    expect(inJob.map(p => p.version)).toEqual([installDefault, tested]);
    const workflow = Bun.YAML.parse(fs.readFileSync(path.join(WORKFLOWS_DIR, 'free-tests.yml'), 'utf-8')) as { jobs: Record<string, { needs?: string[]; steps: { name?: string; run?: string }[] }> };
    expect(workflow.jobs[DEFAULT_BUN_JOB].steps.some(step => step.run?.includes('bun run test:quick'))).toBe(true);
    expect(workflow.jobs[DEFAULT_BUN_JOB].steps.at(-1)?.run).toContain('test/bun-isolation-launch.test.ts');
    // free-tests-watch.test.ts shows that a missing step or job of LAST_STEPS keeps the required check from passing.
    expect(LAST_STEPS[DEFAULT_BUN_JOB] as readonly string[]).toEqual(workflow.jobs[DEFAULT_BUN_JOB].steps.filter(step => /test:quick|bun-isolation-launch/.test(step.run ?? '')).map(step => step.name ?? ''));
  });
});

describe('Bun requirement surfaces agree (E1)', () => {
  const { floor, tested, installDefault } = bunVersionsFile();

  test('install default == every CI pin (the job that also runs the minimum aside); tested version == engines.bun lower bound; floor sits below it', () => {
    const ciVersions = [...new Set(collectPins().filter((p) => p.job !== DEFAULT_BUN_JOB).map((p) => p.version))];
    expect(ciVersions).toEqual([installDefault]);
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
    expect(pkg.engines?.bun).toBe(`>=${tested}`);
    expect(floor).toBe('1.3.3');
    expect(Bun.semver.order(floor, tested)).toBe(-1);
  });

  test('README states the tested version and the floor', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf-8');
    expect(readme).toContain(`[Bun](https://bun.sh/) v${tested}+`);
    expect(readme).toContain(`refuses Bun older than ${floor}`);
  });

  test.skipIf(process.platform === 'win32')('setup install hint pins the tested version', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-bun-hint-'));
    try {
      const nobun = path.join(base, 'bin');
      fs.mkdirSync(nobun);
      for (const tool of ['dirname', 'cat', 'uname', 'mkdir']) {
        const found = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf-8', timeout: 10_000 }).stdout.trim();
        if (found) fs.symlinkSync(found, path.join(nobun, tool));
      }
      const r = spawnSync('/bin/bash', [path.join(ROOT, 'setup')], {
        encoding: 'utf-8', env: { PATH: nobun, HOME: base }, timeout: 30_000,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('bun is required but not installed');
      expect(r.stderr).toContain(`BUN_VERSION="${tested}"`);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test('the Capy installer\'s linux-x64 archive checksum is the one Dockerfile.ci verifies', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin', 'gstack-bun-version.sh'), 'utf-8');
    const dockerfile = fs.readFileSync(path.join(ROOT, '.github', 'docker', 'Dockerfile.ci'), 'utf-8');
    const { installDefault } = bunVersionsFile();
    const shSha = src.split(`\n    ${installDefault}) case`)[1]?.match(/^\s*linux-x64\) echo ([0-9a-f]{64}) ;;$/m)?.[1];
    const dockerSha = dockerfile.match(/bun_target=linux-x64; bun_sha256=([0-9a-f]{64})/)?.[1];
    expect(shSha, 'gstack_bun_archive_sha256 linux-x64').toBeDefined();
    expect(shSha).toBe(dockerSha);
    const r = spawnSync('bash', ['-c', `. "${path.join(ROOT, 'bin', 'gstack-bun-version.sh')}" && gstack_bun_archive_sha256 linux-x64 && gstack_bun_archive_sha256 linux-x64-baseline && gstack_bun_archive_sha256 linux-aarch64 && ! gstack_bun_archive_sha256 darwin-arm64`], { encoding: 'utf-8', timeout: 10_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split('\n')).toHaveLength(3);
  });

  test('BROWSE SETUP install hint pins the tested version', () => {
    const resolver = fs.readFileSync(path.join(ROOT, 'scripts', 'resolvers', 'browse.ts'), 'utf-8');
    expect([...resolver.matchAll(/BUN_VERSION="([0-9][^"]*)"/g)].map((m) => m[1])).toEqual([tested]);
  });

  // Compiled probe of the security floor: a binary built with the four
  // no-autoload flags must not read a .env beside it. Run by hand against
  // released binaries on 2026-10-04: Bun 1.3.2 accepted the flags and still
  // loaded .env; 1.3.3 and 1.4.0 did not. This keeps the probe honest on the
  // Bun under test (the CI pin); the control build proves the probe can see a leak.
  test.skipIf(process.platform === 'win32')('compiled probe: the no-autoload flags hold on the Bun under test', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-bun-probe-'));
    try {
      fs.writeFileSync(path.join(base, 'probe.ts'), 'console.log(process.env.GSTACK_BUN_PROBE ?? "absent");\n');
      const run = path.join(base, 'run');
      fs.mkdirSync(run);
      fs.writeFileSync(path.join(run, '.env'), 'GSTACK_BUN_PROBE=leaked\n');
      const build = (out: string, flags: string[]) => {
        const r = spawnSync(process.execPath, ['build', '--compile', ...flags, 'probe.ts', '--outfile', out], {
          cwd: base, encoding: 'utf-8', timeout: 120_000,
        });
        expect(r.status, r.stderr).toBe(0);
        return spawnSync(path.join(base, out), [], { cwd: run, encoding: 'utf-8', timeout: 30_000 }).stdout.trim();
      };
      expect(build('control', [])).toBe('leaked');
      expect(build('guarded', [
        '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig',
        '--no-compile-autoload-tsconfig', '--no-compile-autoload-package-json',
      ])).toBe('absent');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 240_000);
});
