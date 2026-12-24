/**
 * ./setup checksum-verified Bun auto-install (P5: B1, C1, G1).
 *
 * Exercises every install and failure path against a local HTTP server serving
 * real ZIP archives (zero network calls):
 *   - Missing or below-floor Bun with --yes / GSTACK_INSTALL_BUN=1 installs
 *     into ~/.local/share/gstack-bun/<version>/ (never ~/.gstack or ~/.local/share/gstack), links
 *     ~/.local/bin/bun, never touches shell profiles, and passes a fresh-shell
 *     `#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null` helper check
 *     with zero system Bun on PATH.
 *   - Interactive TTY prompt installs on "y", declines cleanly on "n"
 *     (SETUP_BUN_DECLINED), and GSTACK_INSTALL_BUN=0 declines without prompting.
 *   - Every failure path emits coded what/fix/recovery lines and a valid
 *     docs/troubleshooting.md anchor: SETUP_BUN_NONINTERACTIVE,
 *     SETUP_BUN_DECLINED, SETUP_BUN_VERSION_INVALID,
 *     SETUP_BUN_UNSUPPORTED_PLATFORM, SETUP_BUN_MISSING_TOOL,
 *     SETUP_BUN_DOWNLOAD_FAILED, SETUP_BUN_CHECKSUM_MISMATCH,
 *     SETUP_BUN_EXTRACT_FAILED, SETUP_BUN_LINK_CONFLICT,
 *     SETUP_BUN_PATH_MISSING, SETUP_BUN_PATH_SHADOWED.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const REAL_BUN = fs.realpathSync(process.execPath);
const BUN_SH = path.join(ROOT, 'bin', 'gstack-bun-version.sh');
const BUN_DEFAULT = fs.readFileSync(BUN_SH, 'utf8').match(/^GSTACK_BUN_DEFAULT="([^"]+)"$/m)![1]!;
const BUN_TESTED = fs.readFileSync(BUN_SH, 'utf8').match(/^GSTACK_BUN_TESTED="([^"]+)"$/m)![1]!;

const bases: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  bases.push(d);
  return d;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Minimal uncompressed (STORE) ZIP archive with Unix executable permissions. */
function makeZip(entries: Array<{ name: string; data: Buffer; mode?: number }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const size = entry.data.length;
    const mode = entry.mode ?? 0o100755;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((mode << 16) >>> 0), 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + size;
  }

  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cd, eocd]);
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function hostTarget(): string {
  const r = spawnSync('bash', ['-c', `. "${BUN_SH}" && gstack_bun_target`], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (r.status !== 0) throw new Error(`gstack_bun_target failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** Async subprocess runner so the in-process Bun.serve fixture stays responsive. */
async function runAsync(
  cmd: string[],
  opts: { env: Record<string, string>; cwd?: string; timeoutMs?: number },
): Promise<{ status: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    env: opts.env,
    cwd: opts.cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => {
    try { proc.kill('SIGKILL'); } catch { /* already exited */ }
  }, opts.timeoutMs ?? 20_000);
  try {
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { status, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/** Build a PATH without any `bun` (or any extra hidden tools), keeping real POSIX tools. */
function filteredPath(base: string, hide: string[]): string {
  const hidden = new Set(hide);
  return (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter).filter(Boolean).map((dir, i) => {
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { return ''; }
    if (!entries.some((n) => hidden.has(n))) return dir;
    const shim = path.join(base, `path-shim-${i}`);
    fs.mkdirSync(shim, { recursive: true });
    for (const name of entries) {
      if (hidden.has(name)) continue;
      try { fs.symlinkSync(path.join(dir, name), path.join(shim, name)); } catch { /* skip */ }
    }
    return shim;
  }).filter(Boolean).join(path.delimiter);
}

/** Copy setup + sourced shell libs into a temp checkout and patch the target's SHA-256 to match our fixture archive. */
function createSetupFixture(opts: {
  archiveVersion?: string;
  reportedVersion?: string;
  serveMode?: 'ok' | '404' | 'corrupt';
  zipEntries?: Array<{ name: string; data: Buffer; mode?: number }>;
} = {}) {
  const base = tempDir('gstack-setup-bun-');
  const repo = path.join(base, 'repo');
  const home = path.join(base, 'home');
  const state = path.join(home, '.gstack');
  const sentinelLog = path.join(base, 'models-sentinel.log');
  fs.mkdirSync(path.join(repo, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const copyRel = [
    'setup',
    'VERSION',
    'bin/gstack-bun-version.sh',
    'bin/gstack-state-root.sh',
    'bin/gstack-path-spelling.sh',
    'bin/gstack-skill-name.sh',
    'bin/gstack-claude-root.sh',
    'bin/gstack-install-registry.sh',
    'bin/gstack-lock.sh',
    'bin/gstack-render-claude.sh',
    'bin/gstack-host-renders.sh',
  ];
  for (const rel of copyRel) {
    const src = path.join(ROOT, rel);
    const dst = path.join(repo, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, fs.statSync(src).mode);
  }

  // Sentinel stops setup cleanly right after the Bun gate proves the installed
  // Bun can execute a real TypeScript file with --no-env-file --config=/dev/null --tsconfig-override=/dev/null.
  fs.writeFileSync(
    path.join(repo, 'scripts', 'models.ts'),
    `import * as fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(sentinelLog)}, JSON.stringify({ argv: process.argv.slice(2), execPath: process.execPath }));
console.error('SETUP_BUN_SENTINEL_REACHED');
process.exit(99);
`,
  );

  const version = opts.archiveVersion ?? BUN_DEFAULT;
  const reported = opts.reportedVersion ?? version;
  const target = hostTarget();
  const wrapper = Buffer.from(
    `#!/usr/bin/env bash\nif [ "\${1:-}" = "--version" ]; then printf '%s\\n' '${reported}'; exit 0; fi\nexec "${REAL_BUN}" "$@"\n`,
    'utf8',
  );
  const zipBuf = makeZip(opts.zipEntries ?? [{ name: `bun-${target}/bun`, data: wrapper, mode: 0o100755 }]);
  const zipSha = sha256Hex(zipBuf);

  // Rewrite the matching version/target SHA-256 inside the fixture's gstack-bun-version.sh.
  const bunVerPath = path.join(repo, 'bin', 'gstack-bun-version.sh');
  const bunVerSrc = fs.readFileSync(bunVerPath, 'utf8');
  const versionBlockRe = new RegExp(`(${version.replaceAll('.', '\\.')}\\) case "\\$1" in[\\s\\S]*?${target}\\) echo )[0-9a-f]{64}`);
  const patched = bunVerSrc.replace(versionBlockRe, `$1${zipSha}`);
  if (patched === bunVerSrc) throw new Error(`failed to patch ${version}/${target} in fixture gstack-bun-version.sh`);
  fs.writeFileSync(bunVerPath, patched);

  let requests = 0;
  const serveMode = opts.serveMode ?? 'ok';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      requests += 1;
      const pathname = new URL(req.url).pathname;
      if (serveMode === '404' || pathname !== `/bun-v${version}/bun-${target}.zip`) {
        return new Response('not found', { status: 404 });
      }
      if (serveMode === 'corrupt') {
        return new Response('corrupted archive bytes', { status: 200 });
      }
      return new Response(new Uint8Array(zipBuf), { status: 200, headers: { 'content-type': 'application/zip' } });
    },
  });
  servers.push(server);

  const localBin = path.join(home, '.local', 'bin');
  const toolRoot = path.join(home, '.local', 'share', 'gstack-bun');
  const baseUrl = `http://127.0.0.1:${server.port}`;
  return {
    base,
    repo,
    home,
    state,
    localBin,
    toolRoot,
    sentinelLog,
    target,
    version,
    zipSha,
    baseUrl,
    getRequests: () => requests,
  };
}

const SHELL_PROFILES = ['.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile'];

function assertNoShellProfilesTouched(home: string) {
  for (const name of SHELL_PROFILES) {
    expect(fs.existsSync(path.join(home, name)), `shell profile ${name} must never be created or edited`).toBe(false);
  }
}

describe.skipIf(process.platform === 'win32')('setup: checksum-verified Bun auto-install (B1, C1, G1)', () => {
  test('missing Bun with --yes installs into ~/.local/share/gstack-bun/<ver>, avoids ~/.local/share/gstack and ~/.gstack, links ~/.local/bin, and passes fresh-shell #!/usr/bin/env -S bun', async () => {
    const fx = createSetupFixture();
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);
    const env = {
      PATH: `${fx.localBin}:${nobun}`,
      HOME: fx.home,
      GSTACK_STATE_ROOT: fx.state,
      GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
      TMPDIR: fx.base,
    };

    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes', '--claude-model', 'claude-opus-4-8'], { env });
    expect(r.stderr).toContain('SETUP_BUN_SENTINEL_REACHED');
    expect(r.stdout).toContain(`Installed verified Bun ${fx.version}`);
    expect(fx.getRequests()).toBe(1);

    // Fixed tool path under ~/.local/share/gstack-bun/<version>, never colliding
    // with ~/.local/share/gstack (CAPY_INSTALL_ROOT) or ~/.gstack state root.
    const installedBin = path.join(fx.toolRoot, fx.version, 'bun');
    const linkedBin = path.join(fx.localBin, 'bun');
    const linkedBunx = path.join(fx.localBin, 'bunx');
    expect(fs.existsSync(installedBin)).toBe(true);
    expect(fs.lstatSync(linkedBin).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(linkedBin)).toBe(installedBin);
    expect(fs.lstatSync(linkedBunx).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(linkedBunx)).toBe(path.join(fx.toolRoot, fx.version, 'bunx'));
    expect(fs.existsSync(path.join(fx.home, '.local', 'share', 'gstack'))).toBe(false);
    expect(fs.existsSync(path.join(fx.state, 'runtimes'))).toBe(false);
    expect(fs.existsSync(path.join(fx.state, 'bun'))).toBe(false);
    assertNoShellProfilesTouched(fx.home);

    // Sentinel proves setup itself executed scripts/models.ts using the newly installed Bun.
    expect(fs.existsSync(fx.sentinelLog)).toBe(true);

    // Fresh-shell check: both a custom helper and a real gstack bin helper with
    // #!/usr/bin/env -S bun run cleanly with zero system Bun on PATH.
    const helper = path.join(fx.base, 'fresh-helper.ts');
    fs.writeFileSync(
      helper,
      '#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null\nconsole.log("fresh-shell-bun-ok:" + process.argv.slice(2).join(","));\n',
      { mode: 0o755 },
    );
    const fresh = await runAsync(['bash', '-c', `"${helper}" hello world`], {
      env: { PATH: `${fx.localBin}:${nobun}`, HOME: fx.home },
    });
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(fresh.stdout.trim()).toBe('fresh-shell-bun-ok:hello,world');

    const realHelper = await runAsync(['bash', '-c', `"${path.join(ROOT, 'bin', 'gstack-plain-title')}" --help`], {
      env: { PATH: `${fx.localBin}:${nobun}`, HOME: fx.home },
    });
    expect(realHelper.status, realHelper.stderr).toBe(0);
    expect(realHelper.stdout).toContain('gstack-plain-title');
  });

  test('verifies SHA-256 via shasum fallback when sha256sum is absent (macOS path), and fails with SETUP_BUN_MISSING_TOOL when both are absent', async () => {
    const hasShasum = spawnSync('bash', ['-c', 'command -v shasum'], { timeout: 10_000 }).status === 0;
    if (hasShasum) {
      const fx = createSetupFixture();
      const noSha256sum = filteredPath(fx.base, ['bun', 'bunx', 'sha256sum']);
      const ok = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes', '--claude-model', 'claude-opus-4-8'], {
        env: {
          PATH: `${fx.localBin}:${noSha256sum}`,
          HOME: fx.home,
          GSTACK_STATE_ROOT: fx.state,
          GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
          TMPDIR: fx.base,
        },
      });
      expect(ok.stderr).toContain('SETUP_BUN_SENTINEL_REACHED');
      expect(fx.getRequests()).toBe(1);
    }

    const fxNone = createSetupFixture();
    const noHashTools = filteredPath(fxNone.base, ['bun', 'bunx', 'sha256sum', 'shasum']);
    const fail = await runAsync(['bash', path.join(fxNone.repo, 'setup'), '--yes'], {
      env: {
        PATH: `${fxNone.localBin}:${noHashTools}`,
        HOME: fxNone.home,
        GSTACK_STATE_ROOT: fxNone.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fxNone.baseUrl,
        TMPDIR: fxNone.base,
      },
    });
    expect(fail.status).toBe(1);
    expect(fail.stderr).toContain('SETUP_BUN_MISSING_TOOL:');
    expect(fail.stderr).toContain('sha256sum');
    expect(fail.stderr).toContain('docs/troubleshooting.md#setup-bun-missing-tool');
    expect(fxNone.getRequests()).toBe(0);
  });

  test('below-floor Bun with GSTACK_INSTALL_BUN=1 installs and shadows older Bun when ~/.local/bin precedes it on PATH', async () => {
    const fx = createSetupFixture();
    const oldDir = path.join(fx.base, 'old-bun');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'bun'), '#!/usr/bin/env bash\necho 1.3.2\n', { mode: 0o755 });
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--claude-model', 'claude-opus-4-8'], {
      env: {
        PATH: `${fx.localBin}:${oldDir}:${nobun}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_INSTALL_BUN: '1',
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.stderr).toContain('SETUP_BUN_SENTINEL_REACHED');
    expect(fs.lstatSync(path.join(fx.localBin, 'bun')).isSymbolicLink()).toBe(true);
    assertNoShellProfilesTouched(fx.home);
  });

  test('~/.local/bin not on PATH: prints exact export PATH line, exits non-zero, never edits shell profiles, and second run after PATH export reuses binary without re-downloading', async () => {
    const fx = createSetupFixture();
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const first = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes', '--claude-model', 'claude-opus-4-8'], {
      env: {
        PATH: nobun,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(first.status).toBe(1);
    expect(first.stderr).toContain('SETUP_BUN_PATH_MISSING:');
    expect(first.stderr).toContain(`export PATH="${fx.localBin}:$PATH"`);
    expect(first.stderr).toContain('Fix:');
    expect(first.stderr).toContain('Recovery:');
    expect(first.stderr).toContain('docs/troubleshooting.md#setup-bun-path-missing');
    expect(fx.getRequests()).toBe(1);
    assertNoShellProfilesTouched(fx.home);

    // After user adds ~/.local/bin to PATH, setup uses the installed Bun with zero extra downloads.
    const second = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes', '--claude-model', 'claude-opus-4-8'], {
      env: {
        PATH: `${fx.localBin}:${nobun}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(second.stderr).toContain('SETUP_BUN_SENTINEL_REACHED');
    expect(fx.getRequests()).toBe(1);
  });

  test('older Bun earlier on PATH than ~/.local/bin fails with SETUP_BUN_PATH_SHADOWED and exact export PATH line', async () => {
    const fx = createSetupFixture();
    const oldDir = path.join(fx.base, 'old-bun');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'bun'), '#!/usr/bin/env bash\necho 1.3.2\n', { mode: 0o755 });
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], {
      env: {
        PATH: `${oldDir}:${fx.localBin}:${nobun}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SETUP_BUN_PATH_SHADOWED:');
    expect(r.stderr).toContain(`export PATH="${fx.localBin}:$PATH"`);
    expect(r.stderr).toContain('Fix:');
    expect(r.stderr).toContain('Recovery:');
    expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-path-shadowed');
    assertNoShellProfilesTouched(fx.home);
  });

  test('foreign ~/.local/bin/bun is never overwritten and fails with SETUP_BUN_LINK_CONFLICT', async () => {
    const fx = createSetupFixture();
    fs.mkdirSync(fx.localBin, { recursive: true });
    const foreign = path.join(fx.localBin, 'bun');
    const originalBytes = '#!/usr/bin/env bash\necho 1.3.2\n';
    fs.writeFileSync(foreign, originalBytes, { mode: 0o755 });
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], {
      env: {
        PATH: `${fx.localBin}:${nobun}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SETUP_BUN_LINK_CONFLICT:');
    expect(r.stderr).toContain('Fix:');
    expect(r.stderr).toContain('Recovery:');
    expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-link-conflict');
    expect(fs.readFileSync(foreign, 'utf8')).toBe(originalBytes);
  });

  test('non-interactive runs without opt-in fail fast naming --yes and GSTACK_INSTALL_BUN=1 without prompting or downloading', async () => {
    const fx = createSetupFixture();
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const started = Date.now();
    const r = await runAsync(['bash', path.join(fx.repo, 'setup')], {
      env: {
        PATH: nobun,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Error: bun is required but not installed.');
    expect(r.stderr).toContain(`BUN_VERSION="${BUN_TESTED}"`);
    expect(r.stderr).toContain('SETUP_BUN_NONINTERACTIVE:');
    expect(r.stderr).toContain('--yes');
    expect(r.stderr).toContain('GSTACK_INSTALL_BUN=1');
    expect(r.stderr).toContain('Fix:');
    expect(r.stderr).toContain('Recovery:');
    expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-noninteractive');
    expect(fx.getRequests()).toBe(0);
    expect(fs.existsSync(fx.toolRoot)).toBe(false);
    expect(fs.existsSync(fx.localBin)).toBe(false);
  });

  test('GSTACK_INSTALL_BUN=0 fails with SETUP_BUN_DECLINED without prompting or downloading', async () => {
    const fx = createSetupFixture();
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const r = await runAsync(['bash', path.join(fx.repo, 'setup')], {
      env: {
        PATH: nobun,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_INSTALL_BUN: '0',
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SETUP_BUN_DECLINED:');
    expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-declined');
    expect(fx.getRequests()).toBe(0);
  });

  test('unsupported OS/arch fails with SETUP_BUN_UNSUPPORTED_PLATFORM before downloading', async () => {
    const fx = createSetupFixture();
    const fakeUnameDir = path.join(fx.base, 'fake-uname');
    fs.mkdirSync(fakeUnameDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeUnameDir, 'uname'),
      '#!/usr/bin/env bash\ncase "$1" in -s) echo FreeBSD ;; -m) echo riscv64 ;; *) echo FreeBSD ;; esac\n',
      { mode: 0o755 },
    );
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], {
      env: {
        PATH: `${fakeUnameDir}:${nobun}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SETUP_BUN_UNSUPPORTED_PLATFORM:');
    expect(r.stderr).toContain('FreeBSD riscv64');
    expect(r.stderr).toContain('Fix:');
    expect(r.stderr).toContain('Recovery:');
    expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-unsupported-platform');
    expect(fx.getRequests()).toBe(0);
  });

  test('download failure cleans up temp dir and fails with SETUP_BUN_DOWNLOAD_FAILED', async () => {
    const fx = createSetupFixture({ serveMode: '404' });
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], {
      env: {
        PATH: `${fx.localBin}:${nobun}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SETUP_BUN_DOWNLOAD_FAILED:');
    expect(r.stderr).toContain('Fix:');
    expect(r.stderr).toContain('Recovery:');
    expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-download-failed');
    expect(fs.existsSync(fx.toolRoot)).toBe(false);
    expect(fs.existsSync(path.join(fx.localBin, 'bun'))).toBe(false);
  });

  test('SHA-256 mismatch deletes unverified archive without unpacking and fails with SETUP_BUN_CHECKSUM_MISMATCH', async () => {
    const fx = createSetupFixture({ serveMode: 'corrupt' });
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], {
      env: {
        PATH: `${fx.localBin}:${nobun}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SETUP_BUN_CHECKSUM_MISMATCH:');
    expect(r.stderr).toContain(fx.zipSha);
    expect(r.stderr).toContain('Fix:');
    expect(r.stderr).toContain('Recovery:');
    expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-checksum-mismatch');
    expect(fs.existsSync(fx.toolRoot)).toBe(false);
    expect(fs.existsSync(path.join(fx.localBin, 'bun'))).toBe(false);
  });

  test('missing unzip fails before download with SETUP_BUN_MISSING_TOOL', async () => {
    const fx = createSetupFixture();
    const noUnzip = filteredPath(fx.base, ['bun', 'bunx', 'unzip']);

    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], {
      env: {
        PATH: `${fx.localBin}:${noUnzip}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SETUP_BUN_MISSING_TOOL:');
    expect(r.stderr).toContain("'unzip'");
    expect(r.stderr).toContain('sudo zypper install -y unzip');
    expect(r.stderr).toContain('Fix:');
    expect(r.stderr).toContain('Recovery:');
    expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-missing-tool');
    expect(fx.getRequests()).toBe(0);
    expect(fs.existsSync(fx.toolRoot)).toBe(false);
  });

  test('unpacked binary reporting wrong --version fails with SETUP_BUN_EXTRACT_FAILED and cleans up', async () => {
    const fx = createSetupFixture({ reportedVersion: '9.9.9' });
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], {
      env: {
        PATH: `${fx.localBin}:${nobun}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SETUP_BUN_EXTRACT_FAILED:');
    expect(r.stderr).toContain('9.9.9');
    expect(r.stderr).toContain('Fix:');
    expect(r.stderr).toContain('Recovery:');
    expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-extract-failed');
    expect(fs.existsSync(fx.toolRoot)).toBe(false);
    expect(fs.existsSync(path.join(fx.localBin, 'bun'))).toBe(false);
  });

  test('invalid GSTACK_BUN_INSTALL_VERSION fails with SETUP_BUN_VERSION_INVALID', async () => {
    const fx = createSetupFixture();
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);

    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], {
      env: {
        PATH: `${fx.localBin}:${nobun}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_INSTALL_VERSION: '1.9.9',
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SETUP_BUN_VERSION_INVALID:');
    expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-version-invalid');
    expect(fx.getRequests()).toBe(0);
  });

  const hasPython3 = spawnSync('python3', ['-c', 'import pty'], { timeout: 10_000 }).status === 0;
  test.skipIf(!hasPython3)('interactive TTY prompt installs on "y" and declines cleanly on "n"', async () => {
    const ptyHelper = [
      'import os, pty, select, subprocess, sys',
      'reply = sys.argv[1].encode()',
      'cmd = sys.argv[2:]',
      'm, s = pty.openpty()',
      'p = subprocess.Popen(cmd, stdin=s, stdout=s, stderr=s, close_fds=True)',
      'os.close(s)',
      'out = bytearray()',
      'sent = False',
      'while True:',
      '    r, _, _ = select.select([m], [], [], 0.2)',
      '    if m in r:',
      '        try:',
      '            chunk = os.read(m, 4096)',
      '            if not chunk: break',
      '            out.extend(chunk)',
      '            if not sent and b"[y/N]" in out:',
      '                os.write(m, reply)',
      '                sent = True',
      '        except OSError:',
      '            break',
      '    if p.poll() is not None:',
      '        while True:',
      '            r2, _, _ = select.select([m], [], [], 0.05)',
      '            if m not in r2: break',
      '            try:',
      '                chunk = os.read(m, 4096)',
      '                if not chunk: break',
      '                out.extend(chunk)',
      '            except OSError:',
      '                break',
      '        break',
      'os.close(m)',
      'sys.stdout.buffer.write(out)',
      'sys.exit(p.wait())',
    ].join('\n');

    // Answer "n": declines with SETUP_BUN_DECLINED and touches nothing.
    const fxNo = createSetupFixture();
    const nobunNo = filteredPath(fxNo.base, ['bun', 'bunx']);
    const rNo = await runAsync(
      ['python3', '-c', ptyHelper, 'n\n', 'bash', path.join(fxNo.repo, 'setup'), '--claude-model', 'claude-opus-4-8'],
      {
        env: {
          PATH: `${fxNo.localBin}:${nobunNo}`,
          HOME: fxNo.home,
          GSTACK_STATE_ROOT: fxNo.state,
          GSTACK_BUN_DOWNLOAD_BASE_URL: fxNo.baseUrl,
          TMPDIR: fxNo.base,
        },
      },
    );
    expect(rNo.status).toBe(1);
    expect(rNo.stdout).toContain('Install verified Bun');
    expect(rNo.stdout).toContain('SETUP_BUN_DECLINED:');
    expect(fxNo.getRequests()).toBe(0);
    expect(fs.existsSync(fxNo.toolRoot)).toBe(false);

    // Answer "y": installs verified Bun and proceeds past the Bun gate.
    const fxYes = createSetupFixture();
    const nobunYes = filteredPath(fxYes.base, ['bun', 'bunx']);
    const rYes = await runAsync(
      ['python3', '-c', ptyHelper, 'y\n', 'bash', path.join(fxYes.repo, 'setup'), '--claude-model', 'claude-opus-4-8'],
      {
        env: {
          PATH: `${fxYes.localBin}:${nobunYes}`,
          HOME: fxYes.home,
          GSTACK_STATE_ROOT: fxYes.state,
          GSTACK_BUN_DOWNLOAD_BASE_URL: fxYes.baseUrl,
          TMPDIR: fxYes.base,
        },
      },
    );
    expect(rYes.stdout).toContain('Install verified Bun');
    expect(rYes.stdout).toContain('SETUP_BUN_SENTINEL_REACHED');
    expect(fxYes.getRequests()).toBe(1);
    expect(fs.lstatSync(path.join(fxYes.localBin, 'bun')).isSymbolicLink()).toBe(true);
    assertNoShellProfilesTouched(fxYes.home);
  });

  test('ownership rules: replaces gstack-bun symlink on upgrade, refuses Capy shim, foreign symlink, traversal symlink, and symlink-to-dir', async () => {
    // 1. Existing gstack-owned symlink into tool_root/<old>/bun is upgraded atomically.
    const fxUpgrade = createSetupFixture();
    const oldVerDir = path.join(fxUpgrade.toolRoot, '1.3.2');
    fs.mkdirSync(oldVerDir, { recursive: true });
    fs.mkdirSync(fxUpgrade.localBin, { recursive: true });
    fs.writeFileSync(path.join(oldVerDir, 'bun'), '#!/usr/bin/env bash\necho 1.3.2\n', { mode: 0o755 });
    fs.symlinkSync(path.join(oldVerDir, 'bun'), path.join(fxUpgrade.localBin, 'bun'));
    const nobun1 = filteredPath(fxUpgrade.base, ['bun', 'bunx']);
    const rUp = await runAsync(['bash', path.join(fxUpgrade.repo, 'setup'), '--yes', '--claude-model', 'claude-opus-4-8'], {
      env: { PATH: `${fxUpgrade.localBin}:${nobun1}`, HOME: fxUpgrade.home, GSTACK_STATE_ROOT: fxUpgrade.state, GSTACK_BUN_DOWNLOAD_BASE_URL: fxUpgrade.baseUrl, TMPDIR: fxUpgrade.base },
    });
    expect(rUp.stderr).toContain('SETUP_BUN_SENTINEL_REACHED');
    expect(fs.readlinkSync(path.join(fxUpgrade.localBin, 'bun'))).toBe(path.join(fxUpgrade.toolRoot, fxUpgrade.version, 'bun'));

    // 2. Capy per-directory Bun shim (GSTACK_BUN_SHIM_MARKER) is never clobbered with a symlink.
    const fxShim = createSetupFixture();
    fs.mkdirSync(fxShim.localBin, { recursive: true });
    const shimPath = path.join(fxShim.localBin, 'bun');
    const shimBody = '#!/bin/sh\n# gstack-bun-shim: gstack-owned; delete this file to remove it\necho 1.3.2\n';
    fs.writeFileSync(shimPath, shimBody, { mode: 0o755 });
    const nobun2 = filteredPath(fxShim.base, ['bun', 'bunx']);
    const rShim = await runAsync(['bash', path.join(fxShim.repo, 'setup'), '--yes'], {
      env: { PATH: `${fxShim.localBin}:${nobun2}`, HOME: fxShim.home, GSTACK_STATE_ROOT: fxShim.state, GSTACK_BUN_DOWNLOAD_BASE_URL: fxShim.baseUrl, TMPDIR: fxShim.base },
    });
    expect(rShim.status).toBe(1);
    expect(rShim.stderr).toContain('SETUP_BUN_LINK_CONFLICT:');
    expect(fs.lstatSync(shimPath).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(shimPath, 'utf8')).toBe(shimBody);

    // 3. Foreign symlink, .. traversal symlink, and symlink-to-directory under tool_root are all refused cleanly.
    for (const kind of ['foreign', 'traversal', 'dir'] as const) {
      const fxBad = createSetupFixture();
      fs.mkdirSync(fxBad.localBin, { recursive: true });
      const outside = path.join(fxBad.base, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      const outsideBun = path.join(outside, 'bun');
      fs.writeFileSync(outsideBun, '#!/usr/bin/env bash\necho 1.3.2\n', { mode: 0o755 });
      const linkPath = path.join(fxBad.localBin, 'bun');
      let target = outsideBun;
      if (kind === 'traversal') {
        fs.mkdirSync(fxBad.toolRoot, { recursive: true });
        target = `${fxBad.toolRoot}/../../../outside/bun`;
      } else if (kind === 'dir') {
        const subDir = path.join(fxBad.toolRoot, '1.3.2');
        fs.mkdirSync(subDir, { recursive: true });
        target = subDir;
      }
      fs.symlinkSync(target, linkPath);
      const nobunBad = filteredPath(fxBad.base, ['bun', 'bunx']);
      const rBad = await runAsync(['bash', path.join(fxBad.repo, 'setup'), '--yes'], {
        env: { PATH: `${fxBad.localBin}:${nobunBad}`, HOME: fxBad.home, GSTACK_STATE_ROOT: fxBad.state, GSTACK_BUN_DOWNLOAD_BASE_URL: fxBad.baseUrl, TMPDIR: fxBad.base },
      });
      expect(rBad.status, `kind=${kind}`).toBe(1);
      expect(rBad.stderr, `kind=${kind}`).toContain('SETUP_BUN_LINK_CONFLICT:');
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(linkPath)).toBe(target);
    }
  });

  test('HOME unset without GSTACK_BUN_BIN_DIR fails before downloading; relative tool/bin overrides canonicalize to absolute symlinks', async () => {
    const fxNoHome = createSetupFixture();
    const nobunNoHome = filteredPath(fxNoHome.base, ['bun', 'bunx']);
    const rNoHome = await runAsync(['bash', path.join(fxNoHome.repo, 'setup'), '--yes'], {
      env: {
        PATH: nobunNoHome,
        GSTACK_BUN_TOOL_ROOT: path.join(fxNoHome.base, 'custom-tools'),
        GSTACK_STATE_ROOT: fxNoHome.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fxNoHome.baseUrl,
        TMPDIR: fxNoHome.base,
      },
    });
    expect(rNoHome.status).toBe(1);
    expect(rNoHome.stderr).toContain('SETUP_BUN_EXTRACT_FAILED:');
    expect(rNoHome.stderr).toContain('HOME is unset');
    expect(fxNoHome.getRequests()).toBe(0);

    const fxRel = createSetupFixture();
    const nobunRel = filteredPath(fxRel.base, ['bun', 'bunx']);
    const expectedBin = path.join(fxRel.base, 'rel-bin');
    const expectedTool = path.join(fxRel.base, 'rel-tools');
    const rRel = await runAsync(['bash', path.join(fxRel.repo, 'setup'), '--yes', '--claude-model', 'claude-opus-4-8'], {
      cwd: fxRel.base,
      env: {
        PATH: `${expectedBin}:${nobunRel}`,
        GSTACK_BUN_TOOL_ROOT: 'rel-tools',
        GSTACK_BUN_BIN_DIR: 'rel-bin',
        GSTACK_STATE_ROOT: fxRel.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fxRel.baseUrl,
        TMPDIR: fxRel.base,
      },
    });
    expect(rRel.stderr).toContain('SETUP_BUN_SENTINEL_REACHED');
    expect(fs.readlinkSync(path.join(expectedBin, 'bun'))).toBe(path.join(expectedTool, fxRel.version, 'bun'));
  });

  test('concurrent ./setup --yes runs serialize via lock with one download and zero publish corruption', async () => {
    const fx = createSetupFixture();
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);
    const env = {
      PATH: `${fx.localBin}:${nobun}`,
      HOME: fx.home,
      GSTACK_STATE_ROOT: fx.state,
      GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
      TMPDIR: fx.base,
    };
    const [r1, r2] = await Promise.all([
      runAsync(['bash', path.join(fx.repo, 'setup'), '--yes', '--claude-model', 'claude-opus-4-8'], { env }),
      runAsync(['bash', path.join(fx.repo, 'setup'), '--yes', '--claude-model', 'claude-opus-4-8'], { env }),
    ]);
    expect(r1.stderr).toContain('SETUP_BUN_SENTINEL_REACHED');
    expect(r2.stderr).toContain('SETUP_BUN_SENTINEL_REACHED');
    expect(fx.getRequests()).toBe(1);
    expect(fs.existsSync(path.join(fx.toolRoot, '.install.lock'))).toBe(false);
    expect(fs.existsSync(path.join(fx.toolRoot, fx.version, 'pub'))).toBe(false);
  });

  test('./setup --yes --quiet installs Bun cleanly and proceeds under set -e without exiting early', async () => {
    const fx = createSetupFixture();
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);
    const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes', '--quiet', '--claude-model', 'claude-opus-4-8'], {
      env: {
        PATH: `${fx.localBin}:${nobun}`,
        HOME: fx.home,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
        TMPDIR: fx.base,
      },
    });
    expect(r.stderr).toContain('SETUP_BUN_SENTINEL_REACHED');
    expect(r.stdout).toBe('');
    expect(fs.lstatSync(path.join(fx.localBin, 'bun')).isSymbolicLink()).toBe(true);
  });

  test('stale .install.lock with dead PID is reclaimed cleanly, and an unremovable stale lock fails fast without looping', async () => {
    // 1. Writable stale lock with dead PID is reclaimed and install proceeds.
    const fxReclaim = createSetupFixture();
    const nobun1 = filteredPath(fxReclaim.base, ['bun', 'bunx']);
    const staleDir = path.join(fxReclaim.toolRoot, '.install.lock');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'pid'), '999999\n');
    const rOk = await runAsync(['bash', path.join(fxReclaim.repo, 'setup'), '--yes', '--claude-model', 'claude-opus-4-8'], {
      env: {
        PATH: `${fxReclaim.localBin}:${nobun1}`,
        HOME: fxReclaim.home,
        GSTACK_STATE_ROOT: fxReclaim.state,
        GSTACK_BUN_DOWNLOAD_BASE_URL: fxReclaim.baseUrl,
        TMPDIR: fxReclaim.base,
      },
    });
    expect(rOk.stderr).toContain('SETUP_BUN_SENTINEL_REACHED');
    expect(fs.existsSync(staleDir)).toBe(false);
    expect(fs.existsSync(path.join(fxReclaim.toolRoot, '.install.reclaim.lock'))).toBe(false);

    // 2. Unremovable stale lock fails fast with SETUP_BUN_EXTRACT_FAILED instead of spinning.
    if (process.getuid?.() !== 0) {
      const fx = createSetupFixture();
      const nobun = filteredPath(fx.base, ['bun', 'bunx']);
      const lockDir = path.join(fx.toolRoot, '.install.lock');
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(path.join(lockDir, 'pid'), '999999\n');
      fs.chmodSync(lockDir, 0o500);
      fs.chmodSync(fx.toolRoot, 0o500);
      try {
        const started = Date.now();
        const r = await runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], {
          env: {
            PATH: `${fx.localBin}:${nobun}`,
            HOME: fx.home,
            GSTACK_STATE_ROOT: fx.state,
            GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
            GSTACK_BUN_LOCK_TIMEOUT: '1',
            TMPDIR: fx.base,
          },
          timeoutMs: 10_000,
        });
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('SETUP_BUN_EXTRACT_FAILED:');
        expect(r.stderr).toContain('docs/troubleshooting.md#setup-bun-extract-failed');
        expect(fx.getRequests()).toBe(0);
      } finally {
        fs.chmodSync(fx.toolRoot, 0o700);
        fs.chmodSync(lockDir, 0o700);
      }
    }
  });

  test('concurrent failing downloads do not abort waiter with lock exit 2; Windows drive paths never collapse to $PWD on POSIX', async () => {
    const fx = createSetupFixture({ serveMode: '404' });
    const nobun = filteredPath(fx.base, ['bun', 'bunx']);
    const env = {
      PATH: `${fx.localBin}:${nobun}`,
      HOME: fx.home,
      GSTACK_STATE_ROOT: fx.state,
      GSTACK_BUN_DOWNLOAD_BASE_URL: fx.baseUrl,
      TMPDIR: fx.base,
    };
    const [r1, r2] = await Promise.all([
      runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], { env }),
      runAsync(['bash', path.join(fx.repo, 'setup'), '--yes'], { env }),
    ]);
    expect(r1.status).toBe(1);
    expect(r2.status).toBe(1);
    expect(r1.stderr).toContain('SETUP_BUN_DOWNLOAD_FAILED:');
    expect(r2.stderr).toContain('SETUP_BUN_DOWNLOAD_FAILED:');
    expect(r1.stderr).not.toContain('lock exit 2');
    expect(r2.stderr).not.toContain('lock exit 2');

    // Windows drive-letter override on POSIX is rejected cleanly rather than turning into $PWD/C:\...
    const fxWinPath = createSetupFixture();
    const nobunWin = filteredPath(fxWinPath.base, ['bun', 'bunx']);
    for (const badPath of ['C:\\Users\\alice\\.local\\share\\gstack-bun', 'C:/nonexistent/gstack-bun']) {
      const rBad = await runAsync(['bash', path.join(fxWinPath.repo, 'setup'), '--yes'], {
        env: {
          PATH: nobunWin,
          HOME: fxWinPath.home,
          GSTACK_BUN_TOOL_ROOT: badPath,
          GSTACK_STATE_ROOT: fxWinPath.state,
          GSTACK_BUN_DOWNLOAD_BASE_URL: fxWinPath.baseUrl,
          TMPDIR: fxWinPath.base,
        },
      });
      expect(rBad.status).toBe(1);
      expect(rBad.stderr).toContain('SETUP_BUN_EXTRACT_FAILED:');
      expect(fxWinPath.getRequests()).toBe(0);
    }
  });

  test('every setup-bun-* troubleshooting anchor referenced in setup exists in docs/troubleshooting.md', () => {
    const setupSrc = fs.readFileSync(path.join(ROOT, 'setup'), 'utf8');
    const docSrc = fs.readFileSync(path.join(ROOT, 'docs', 'troubleshooting.md'), 'utf8');
    const anchors = [...new Set([...setupSrc.matchAll(/\"(setup-bun-[a-z-]+)\"/g)].map((m) => m[1]!))];
    expect(anchors.length).toBeGreaterThanOrEqual(10);
    for (const anchor of anchors) {
      expect(docSrc, `missing anchor <a id="${anchor}"></a> in docs/troubleshooting.md`).toContain(`<a id="${anchor}"></a>`);
    }
  });
});
