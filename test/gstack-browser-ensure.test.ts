/**
 * bin/gstack-browser-ensure: the lazy Chromium install the browse preflight
 * runs on first use. Pinned on the wire lines (BROWSER_OK / BROWSER_UNAVAILABLE),
 * exit codes, the no-install `--check` mode, the install-then-reprobe path
 * under setup's lock, and the preflight wiring in scripts/resolvers/browse.ts.
 * Chromium itself is a stub `node_modules/playwright` whose launch succeeds
 * only once a marker the stubbed `bunx playwright install` writes exists.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateBrowseFallback, generateBrowseSetup } from '../scripts/resolvers/browse';
import { HOST_PATHS } from '../scripts/resolvers/types';

const ctxFor = (host: 'claude' | 'codex', skillName: string) => ({ skillName, tmplPath: '', host, paths: HOST_PATHS[host] });

const REPO = path.resolve(import.meta.dir, '..');
const bases: string[] = [];
afterEach(() => { for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true }); });

const write = (file: string, text: string, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
};

function fixture(opts: { playwright?: boolean } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-ensure-')));
  bases.push(base);
  const root = path.join(base, 'gstack');
  const stub = path.join(base, 'stub');
  const marker = path.join(base, 'chromium-installed');
  fs.mkdirSync(stub, { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'bin/gstack-browser-ensure'), path.join(root, 'bin/gstack-browser-ensure'));
  fs.chmodSync(path.join(root, 'bin/gstack-browser-ensure'), 0o755);
  fs.copyFileSync(path.join(REPO, 'bin/gstack-lock.sh'), path.join(root, 'bin/gstack-lock.sh'));
  if (opts.playwright !== false) {
    write(path.join(root, 'node_modules/playwright/index.js'), [
      'const fs = require("fs");',
      `const marker = ${JSON.stringify(marker)};`,
      'module.exports.chromium = { launch: async () => {',
      '  if (!fs.existsSync(marker)) throw new Error("browserType.launch: Executable doesn\'t exist at /nowhere/chrome");',
      '  return { version: () => "141.0.7390.37", close: async () => {}, newPage: async () => ({ setContent: async () => {}, title: async () => "gstack smoke test" }) };',
      '} };',
    ].join('\n'));
  }
  // A winget-shaped Bun (#3131): `bun` and no `bunx` anywhere on PATH. `bun x playwright install chromium`
  // "installs" by writing the marker and logging its argv.
  write(path.join(stub, 'bun'), `#!/usr/bin/env bash\n[ "$1" = --version ] && { echo 1.4.2; exit 0; }\n[ "$1" = x ] || exit 0\nshift\necho "$*" >> "${base}/bunx-calls"\ncase "$*" in *"playwright install"*) touch "${marker}" ;; *) exit 9 ;; esac\n`, 0o755);
  const rest = (process.env.PATH ?? '').split(path.delimiter).filter((d) => d && !fs.existsSync(path.join(d, 'bunx')));
  const env: Record<string, string> = { PATH: [stub, ...rest].join(path.delimiter), HOME: base, TMPDIR: base, GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT: '20' };
  const run = (args: string[] = [], extra: Record<string, string> = {}) =>
    spawnSync('bash', [path.join(root, 'bin/gstack-browser-ensure'), ...args], { encoding: 'utf8', env: { ...env, ...extra }, timeout: 60_000 });
  return { base, root, marker, run, calls: () => fs.existsSync(path.join(base, 'bunx-calls')) ? fs.readFileSync(path.join(base, 'bunx-calls'), 'utf8') : '' };
}

const lastLine = (s: string) => s.trim().split('\n').at(-1);

// Value: protects=a runtime root with no package.json (~/.codex/skills/gstack and
//   the other host roots) probes the dependencies of the gstack checkout its
//   .source-path names, and only of a real gstack checkout; fails_when=the
//   helper ignores the pointer, or follows an empty, stale, relative, linked or
//   non-gstack one, or lets a pointer override a root's own package.json, or
//   --check writes anything; why_new=no fixture had a .source-path;
//   seam=none; no_claim=a real Chromium launch (Playwright is a stub).
describe('gstack-browser-ensure in a runtime root without package.json', () => {
  const playwrightStub = (version: string) =>
    `module.exports.chromium = { launch: async () => ({ version: () => ${JSON.stringify(version)}, close: async () => {}, newPage: async () => ({ setContent: async () => {}, title: async () => "gstack smoke test" }) }) };\n`;
  function runtime(checkoutName = 'checkout') {
    const f = fixture({ playwright: false });
    const checkout = path.join(f.base, checkoutName);
    write(path.join(checkout, 'package.json'), '{\n  "name": "gstack",\n  "version": "0.0.0"\n}\n');
    write(path.join(checkout, 'bin/gstack-browser-ensure'), '#!/usr/bin/env bash\n', 0o755);
    write(path.join(checkout, 'node_modules/playwright/index.js'), playwrightStub('141.1.0'));
    const point = (text: string) => write(path.join(f.root, '.source-path'), text);
    const tree = () => walkFiles(f.base).filter(p => !p.startsWith(path.join(f.base, 'stub'))).sort();
    return { ...f, checkout, point, tree };
  }
  const walkFiles = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
    .flatMap(e => e.isDirectory() ? walkFiles(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  const unavailable = (root: string) => `BROWSER_UNAVAILABLE playwright is not installed under ${root}/node_modules`;

  for (const engine of ['node', 'bun'] as const) {
    test(`--run-with prints a ${engine} command that runs a Playwright script from outside the checkout`, () => {
      const f = runtime("Garry's gstack");
      f.point(`${f.checkout}\n`);
      write(path.join(f.checkout, 'node_modules/playwright/package.json'), '{"name":"playwright","main":"index.js"}');
      const script = path.join(f.base, 'my flows/flow.cjs');
      write(script, 'require("playwright").chromium.launch().then(b => console.log("ran on " + b.version()));');
      const tools = path.join(f.base, 'tools');
      fs.mkdirSync(tools);
      for (const name of ['bash', 'dirname', 'head', 'tail', 'tr', 'grep', 'sed', 'cut', 'uname']) fs.symlinkSync(Bun.which(name)!, path.join(tools, name));
      fs.symlinkSync(engine === 'bun' ? process.execPath : Bun.which('node')!, path.join(tools, engine));
      const r = f.run(['--run-with'], { PATH: tools });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(lastLine(r.stdout)).toBe(`BROWSER_OK ${engine} 141.1.0`);
      const command = /^RUN_WITH (.+)$/m.exec(r.stdout)![1];
      const ran = spawnSync('bash', ['-c', `${command} "$1"`, 'bash', script], { encoding: 'utf8', cwd: f.base, env: { PATH: tools, HOME: f.base }, timeout: 60_000 });
      expect(ran.stdout, ran.stderr).toBe('ran on 141.1.0\n');
      expect(f.run([], { PATH: tools }).stdout).not.toContain('RUN_WITH');
    });
  }

  for (const [label, name, eol] of [
    ['the recorded checkout', 'checkout', '\n'],
    ['a checkout path with spaces', 'gstack checkout', '\n'],
    ['a CRLF pointer', 'checkout', '\r\n'],
  ] as const) {
    test(`--check probes ${label} and writes nothing`, () => {
      const f = runtime(name);
      f.point(f.checkout + eol);
      const files = f.tree();
      const r = f.run(['--check']);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(lastLine(r.stdout)).toBe('BROWSER_OK node 141.1.0');
      expect(f.tree()).toEqual(files);
      expect(f.calls()).toBe('');
    });
  }

  test('without --check a valid pointer is a probe only, and a link to the checkout resolves to it', () => {
    const f = runtime();
    const link = path.join(f.base, 'checkout-link');
    fs.symlinkSync(f.checkout, link);
    f.point(link + '\n');
    const r = f.run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lastLine(r.stdout)).toBe('BROWSER_OK node 141.1.0');
    expect(fs.existsSync(path.join(f.root, 'node_modules'))).toBe(false);
    expect(f.calls()).toBe('');
  });

  const refused: Array<[string, (f: ReturnType<typeof runtime>) => void]> = [
    ['an empty pointer', f => f.point('\n')],
    ['a stale pointer', f => f.point(path.join(f.base, 'gone') + '\n')],
    ['a relative pointer', f => f.point(path.relative(process.cwd(), f.checkout) + '\n')],
    ['a pointer file that is a link', f => { write(path.join(f.base, 'elsewhere'), f.checkout + '\n'); fs.symlinkSync(path.join(f.base, 'elsewhere'), path.join(f.root, '.source-path')); }],
    ['a directory whose package.json is not gstack\'s', f => { write(path.join(f.checkout, 'package.json'), '{\n  "name": "left-pad"\n}\n'); f.point(f.checkout + '\n'); }],
    ['a directory whose package.json is a link', f => {
      write(path.join(f.base, 'real-package.json'), fs.readFileSync(path.join(f.checkout, 'package.json'), 'utf8'));
      fs.rmSync(path.join(f.checkout, 'package.json'));
      fs.symlinkSync(path.join(f.base, 'real-package.json'), path.join(f.checkout, 'package.json'));
      f.point(f.checkout + '\n');
    }],
    ['a directory without gstack-browser-ensure', f => { fs.rmSync(path.join(f.checkout, 'bin'), { recursive: true }); f.point(f.checkout + '\n'); }],
  ];
  for (const [label, setUp] of refused) {
    test(`--check ignores ${label} and reports the runtime root, as before`, () => {
      const f = runtime();
      setUp(f);
      const files = f.tree();
      const r = f.run(['--check']);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(lastLine(r.stdout)).toBe(unavailable(f.root));
      expect(f.tree()).toEqual(files);
      expect(f.calls()).toBe('');
    });
  }

  test('a root with its own package.json keeps its own dependencies over a valid pointer', () => {
    const f = runtime();
    write(path.join(f.root, 'package.json'), '{\n  "name": "gstack"\n}\n');
    write(path.join(f.root, 'node_modules/playwright/index.js'), playwrightStub('142.2.0'));
    f.point(f.checkout + '\n');
    const r = f.run(['--check']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lastLine(r.stdout)).toBe('BROWSER_OK node 142.2.0');
  });
});

describe('gstack-browser-ensure', () => {
  test('--check never installs: unavailable Chromium is BROWSER_UNAVAILABLE, exit 1, with the fix line and code', () => {
    const f = fixture();
    const r = f.run(['--check']);
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toMatch(/^BROWSER_UNAVAILABLE Chromium did not launch via node \(browserType\.launch: Executable doesn't exist/);
    expect(r.stderr).toContain('(BROWSER_UNAVAILABLE; https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md#browser-ensure-failed)');
    expect(r.stderr).toContain(`fix: ${f.root}/bin/gstack-browser-ensure`);
    expect(f.calls()).toBe('');
    expect(fs.existsSync(f.marker)).toBe(false);
  });

  test('a missing node_modules is reported, not installed, under --check', () => {
    const f = fixture({ playwright: false });
    const r = f.run(['--check']);
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toBe(`BROWSER_UNAVAILABLE playwright is not installed under ${f.root}/node_modules`);
    expect(r.stderr).toContain(`fix: cd ${f.root} && ./setup`);
  });

  test('first use installs Chromium under setup\'s lock, re-probes and prints BROWSER_OK; the second run is a probe only', () => {
    const f = fixture();
    const first = f.run();
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(lastLine(first.stdout)).toBe('BROWSER_OK node 141.0.7390.37');
    expect(f.calls().trim()).toBe('playwright install chromium');
    expect(first.stderr).toContain('installing Playwright Chromium');
    expect(fs.existsSync(path.join(f.base, 'gstack-playwright-install.lock'))).toBe(false);
    const second = f.run(['--quiet']);
    expect(second.status).toBe(0);
    expect(second.stdout.trim()).toBe('BROWSER_OK node 141.0.7390.37');
    expect(second.stderr).toBe('');
    expect(f.calls().trim()).toBe('playwright install chromium');
  });

  test('--with-deps reaches the installer; a held lock by a live process is waited on, a dead holder is reclaimed', () => {
    const f = fixture();
    const lock = path.join(f.base, 'gstack-playwright-install.lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'pid'), '999999999\n');
    const r = f.run(['--with-deps']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(f.calls().trim()).toBe('playwright install --with-deps chromium');
    expect(fs.existsSync(lock)).toBe(false);
  });

  test('an installer failure is BROWSER_UNAVAILABLE with the exit code; usage errors exit 2; --help exits 0', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.base, 'stub/bun'), '#!/usr/bin/env bash\nexit 7\n');
    const r = f.run();
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toBe(`BROWSER_UNAVAILABLE ${path.join(f.base, 'stub/bun')} x playwright install chromium exited 7 (offline, proxy, or blocked download?)`);
    expect(f.run(['--bogus']).status).toBe(2);
    const help = f.run(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--check');
  });
});

describe('gstack-browser-ensure with a winget-shaped Bun (#3131)', () => {
  test('the install runs as `bun x` when no bunx exists, then re-probes to BROWSER_OK', () => {
    const f = fixture();
    const r = f.run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lastLine(r.stdout)).toBe('BROWSER_OK node 141.0.7390.37');
    expect(f.calls().trim()).toBe('playwright install chromium');
  });

  test('exit 127 names the resolved bun and Bun from bun.sh, not the network', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.base, 'stub/bun'), '#!/usr/bin/env bash\nexit 127\n');
    const r = f.run();
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toBe(`BROWSER_UNAVAILABLE ${path.join(f.base, 'stub/bun')} x playwright install chromium exited 127 (command not found)`);
    expect(r.stderr).toContain('fix: install Bun from bun.sh (winget Bun ships no bunx), then re-run');
    expect(r.stderr).not.toContain('Playwright CDN');
  });
});

// Generated by /ship Step 7 coverage audit (GSTA-97).
// Value: protects=a missing node_modules is installed production-only, a stale lockfile is refreshed before the retry, and a failed install ends in BROWSER_UNAVAILABLE;
//   fails_when=--production leaves either install, the lockfile refresh is lost, or a failed install no longer reports the fix line;
//   why_new=setup-production-deps.test.ts matches the line's text only, and the --check case never installs;
//   seam=none; no_claim=a real bun install (a stub bun records argv, models Bun's frozen --production rule and restores a stub playwright)
describe('gstack-browser-ensure installs a missing node_modules production-only (GSTA-97)', () => {
  function installing(frozenRc: number, fallbackRc: number) {
    const f = fixture();
    fs.writeFileSync(f.marker, '');
    fs.renameSync(path.join(f.root, 'node_modules/playwright'), path.join(f.base, 'playwright-stub'));
    fs.writeFileSync(path.join(f.base, 'stub/bun'), [
      '#!/usr/bin/env bash',
      '[ "$1" = install ] || exit 9',
      `echo "$*" >> ${JSON.stringify(path.join(f.base, 'install-calls'))}`,
      `refreshed=${JSON.stringify(path.join(f.base, 'lockfile-refreshed'))}`,
      `case "$*" in\n  *--lockfile-only*) rc=${fallbackRc}; [ "$rc" -eq 0 ] && : > "$refreshed"; exit "$rc" ;;\n  *--frozen-lockfile*) rc=${frozenRc}; [ -f "$refreshed" ] && rc=0 ;;\n  *) exit 9 ;;\nesac`,
      `[ "$rc" -eq 0 ] && mkdir -p node_modules && cp -R ${JSON.stringify(path.join(f.base, 'playwright-stub'))} node_modules/playwright`,
      'exit "$rc"',
    ].join('\n') + '\n', { mode: 0o755 });
    const r = f.run();
    const calls = fs.existsSync(path.join(f.base, 'install-calls')) ? fs.readFileSync(path.join(f.base, 'install-calls'), 'utf8').trim().split('\n') : [];
    return { f, r, calls };
  }

  test('the frozen production install, then BROWSER_OK', () => {
    const { r, calls } = installing(0, 0);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(calls).toEqual(['install --production --frozen-lockfile']);
    expect(lastLine(r.stdout)).toBe('BROWSER_OK node 141.0.7390.37');
  });

  test('a stale lockfile is refreshed, then installed production-only again', () => {
    const { r, calls } = installing(1, 0);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(calls).toEqual(['install --production --frozen-lockfile', 'install --lockfile-only', 'install --production --frozen-lockfile']);
    expect(lastLine(r.stdout)).toBe('BROWSER_OK node 141.0.7390.37');
  });

  test('a failed install is BROWSER_UNAVAILABLE with the fix line', () => {
    const { f, r, calls } = installing(1, 1);
    expect(r.status).toBe(1);
    expect(calls).toEqual(['install --production --frozen-lockfile', 'install --lockfile-only']);
    expect(lastLine(r.stdout)).toBe(`BROWSER_UNAVAILABLE bun install failed under ${f.root}`);
    expect(r.stderr).toContain(`fix: cd ${f.root} && bun install --production --frozen-lockfile, then re-run`);
  });
});

describe('browse preflight wiring (scripts/resolvers/browse.ts)', () => {
  test('every browser skill\'s $B detection runs gstack-browser-ensure from the install root before READY', () => {
    for (const host of ['claude', 'codex'] as const) {
      const fallback = generateBrowseFallback(ctxFor(host, 'browse'));
      expect(fallback).toContain('[ -x "$B" ] && "${B%/browse/*}/bin/gstack-browser-ensure" && echo "READY: $B" || echo "NEEDS_SETUP"');
      const setup = generateBrowseSetup(ctxFor(host, 'pair-agent'));
      expect(setup).toContain('if [ -x "$B" ] && "${B%/browse/*}/bin/gstack-browser-ensure"; then');
      expect(setup).toContain('BROWSER_UNAVAILABLE <reason>');
    }
  });

  test('/design-consultation, where the browser is optional, only looks for Chromium and never downloads it (#5661)', () => {
    const f = fixture();
    const browse = path.join(f.root, 'browse/dist/browse');
    write(browse, '#!/bin/sh\n', 0o755);
    const block = /```bash\n([\s\S]*?)```/.exec(generateBrowseFallback(ctxFor('claude', 'design-consultation')))![1]!;
    const check = block.split('\n').filter(l => l.startsWith('[ -x "$B" ] && ')).join('\n');
    const r = spawnSync('bash', ['-c', `B='${browse}'\n${check}`], { encoding: 'utf8', env: { ...process.env, PATH: `${path.join(f.base, 'stub')}${path.delimiter}${process.env.PATH}`, HOME: f.base, TMPDIR: f.base }, timeout: 60_000 });
    expect(r.stdout.trim().split('\n').at(-1)).toBe('NEEDS_SETUP');
    expect(f.calls()).toBe('');
  });

  test('the suffix strip resolves the install root for every $B shape', () => {
    const r = spawnSync('bash', ['-c', 'for B in /home/u/.claude/skills/gstack/browse/dist/browse /r/.agents/skills/gstack/browse/dist/browse.exe /home/browse/.claude/skills/gstack/browse/dist/browse; do echo "${B%/browse/*}"; done'], { encoding: 'utf8', timeout: 10_000 });
    expect(r.stdout.trim().split('\n')).toEqual(['/home/u/.claude/skills/gstack', '/r/.agents/skills/gstack', '/home/browse/.claude/skills/gstack']);
  });
});

describe('gstack-browser-ensure failure classification and OS-specific recovery', () => {
  function failingFixture(opts: {
    launchErr?: string;
    navErr?: string;
    closeErr?: string;
    osRelease?: string;
    recordOpts?: boolean;
  }) {
    const f = fixture();
    const optsFile = path.join(f.base, 'launch-opts.json');
    const osRoot = path.join(f.base, 'osroot');
    if (opts.osRelease) {
      fs.mkdirSync(path.join(osRoot, 'etc'), { recursive: true });
      fs.writeFileSync(path.join(osRoot, 'etc/os-release'), opts.osRelease);
    }
    write(path.join(f.root, 'node_modules/playwright/index.js'), [
      'const fs = require("fs");',
      'module.exports.chromium = { launch: async (o) => {',
      opts.recordOpts ? '  fs.writeFileSync(' + JSON.stringify(optsFile) + ', JSON.stringify(o ?? {}));' : '',
      opts.launchErr ? '  throw new Error(' + JSON.stringify(opts.launchErr) + ');' : '',
      '  return {',
      '    version: () => "159.0.8154.6",',
      '    newPage: async () => ({',
      '      setContent: async () => {' + (opts.navErr ? ' throw new Error(' + JSON.stringify(opts.navErr) + '); ' : '') + '},',
      '      title: async () => "gstack smoke test",',
      '    }),',
      '    close: async () => {' + (opts.closeErr ? ' throw new Error(' + JSON.stringify(opts.closeErr) + '); ' : '') + '},',
      '  };',
      '} };',
    ].join('\n'));
    const osEnv: Record<string, string> = opts.osRelease ? { GSTACK_OS_RELEASE_ROOT: osRoot } : {};
    return { ...f, optsFile, osEnv };
  }

  test('missing Linux shared libs on Debian gives install-deps/--with-deps recovery, masks HOME, NO Ubuntu AppArmor hint, and skips redundant download', () => {
    const f = failingFixture({
      osRelease: 'ID=debian\nVERSION_ID="13"\n',
    });
    const fakeCachePath = path.join(f.base, '.cache/ms-playwright/chrome-headless-shell');
    write(path.join(f.root, 'node_modules/playwright/index.js'),
      'module.exports.chromium = { launch: async () => { throw new Error(' + JSON.stringify('browserType.launch: Target page, context or browser has been closed\nBrowser logs:\n[pid=99][err] ' + fakeCachePath + ': error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file: No such file or directory') + '); } };\n');
    const r = f.run([], f.osEnv);
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toContain('BROWSER_UNAVAILABLE');
    expect(lastLine(r.stdout)).toContain('missing Linux shared libraries');
    expect(lastLine(r.stdout)).toContain('libglib-2.0.so.0');
    expect(lastLine(r.stdout)).toContain('~/.cache/ms-playwright/chrome-headless-shell');
    expect(lastLine(r.stdout)).not.toContain(f.base);
    expect(r.stderr).toContain('~/.cache/ms-playwright/chrome-headless-shell');
    expect(r.stderr).not.toContain(fakeCachePath);
    expect(r.stderr).toContain('--with-deps');
    expect(r.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
    expect(r.stderr).not.toContain('AppArmor');
    expect(r.stderr).not.toContain('Ubuntu');
    expect(f.calls()).toBe('');
  });

  test('missing Linux shared libs on Fedora gives dnf recovery, NOT --with-deps or AppArmor hint', () => {
    const f = failingFixture({
      launchErr: 'browserType.launch: Target page, context or browser has been closed\n[pid=99][err] chrome: error while loading shared libraries: libnss3.so: cannot open shared object file: No such file or directory',
      osRelease: 'ID=fedora\nVERSION_ID="41"\n',
    });
    const r = f.run([], f.osEnv);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('dnf install');
    expect(r.stderr).not.toContain('--with-deps');
    expect(r.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
  });

  test('sandbox denial classifies accurately with opt-in GSTACK_CHROMIUM_NO_SANDBOX=1', () => {
    const f = failingFixture({
      launchErr: 'browserType.launch: Target page, context or browser has been closed\n[pid=42][err] FATAL:zygote_host_impl_linux.cc:144 No usable sandbox! Ubuntu 23.10+ AppArmor disabled unprivileged user namespaces',
      osRelease: 'ID=ubuntu\nVERSION_ID="24.04"\n',
    });
    const r = f.run([], f.osEnv);
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toContain('sandbox');
    expect(r.stderr).toContain('GSTACK_CHROMIUM_NO_SANDBOX=1');
  });

  test('navigation and close failures are reported separately without sandbox advice', () => {
    const nav = failingFixture({ navErr: 'page.setContent: navigation aborted' });
    const navR = nav.run();
    expect(navR.status).toBe(1);
    expect(lastLine(navR.stdout)).toContain('navigation');
    expect(lastLine(navR.stdout)).toContain('navigation aborted');
    expect(navR.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');

    const cl = failingFixture({ closeErr: 'browser.close: hang detected' });
    const clR = cl.run();
    expect(clR.status).toBe(1);
    expect(lastLine(clR.stdout)).toContain('close');
    expect(lastLine(clR.stdout)).toContain('hang detected');
    expect(clR.stderr).not.toContain('GSTACK_CHROMIUM_NO_SANDBOX');
  });

  test('probe honors GSTACK_CHROMIUM_NO_SANDBOX=1 strictly as opt-in', () => {
    const f = failingFixture({ recordOpts: true });
    const optIn = f.run(['--check'], { GSTACK_CHROMIUM_NO_SANDBOX: '1', CI: '', CONTAINER: '' });
    expect(optIn.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(f.optsFile, 'utf8')).chromiumSandbox).toBe(false);

    const nonRootHost = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0 && !fs.existsSync('/.dockerenv');
    if (nonRootHost) {
      const def = f.run(['--check'], { GSTACK_CHROMIUM_NO_SANDBOX: '0', CI: '', CONTAINER: '' });
      expect(def.status).toBe(0);
      expect(JSON.parse(fs.readFileSync(f.optsFile, 'utf8')).chromiumSandbox).toBe(true);
    }
  });

  test('probe honors GSTACK_CHROMIUM_PATH, sets handleSIGTERM=false, skips reinstall, and omits self-contradictory --with-deps hint', () => {
    const ok = failingFixture({ recordOpts: true });
    const customChromium = path.join(ok.base, 'custom-chromium');
    const okR = ok.run(['--check'], { GSTACK_CHROMIUM_PATH: customChromium });
    expect(okR.status).toBe(0);
    const opts = JSON.parse(fs.readFileSync(ok.optsFile, 'utf8'));
    expect(opts.executablePath.replace(/\\/g, '/')).toBe(customChromium.replace(/\\/g, '/'));
    expect(opts.handleSIGTERM).toBe(false);

    const bad = failingFixture({
      launchErr: 'chrome: error while loading shared libraries: libnss3.so: cannot open shared object file',
      osRelease: 'ID=ubuntu\nVERSION_ID="24.04"\n',
    });
    const badR = bad.run([], { ...bad.osEnv, GSTACK_CHROMIUM_PATH: path.join(bad.base, 'custom-chromium') });
    expect(badR.status).toBe(1);
    expect(lastLine(badR.stdout)).toContain('BROWSER_UNAVAILABLE');
    expect(badR.stderr).toContain('playwright install-deps chromium');
    expect(badR.stderr).not.toContain('--with-deps');
    expect(bad.calls()).toBe('');
  });

  test('Alpine/musl real ELF PT_INTERP ENOENT and musl Error loading shared library classify as missing libs; existing-interp ELF & navigate stage ENOENT do not', () => {
function makeElfWithInterp(filePath: string, interp: string) {
  const interpBuf = Buffer.from(interp + '\0', 'utf8');
  const buf = Buffer.alloc(128 + interpBuf.length);
  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  buf.writeUInt16LE(2, 16); buf.writeUInt16LE(62, 18); buf.writeUInt32LE(1, 20);
  buf.writeBigUInt64LE(64n, 32);
  buf.writeUInt16LE(64, 52); buf.writeUInt16LE(56, 54); buf.writeUInt16LE(1, 56);
  buf.writeUInt32LE(3, 64);
  buf.writeBigUInt64LE(128n, 72);
  buf.writeBigUInt64LE(BigInt(interpBuf.length), 96);
  interpBuf.copy(buf, 128);
  fs.writeFileSync(filePath, buf, { mode: 0o755 });
}
    const f = failingFixture({ osRelease: "ID='alpine'\nVERSION_ID='3.21'\n" });
    const spaceDir = path.join(f.base, 'dir with space');
    fs.mkdirSync(spaceDir, { recursive: true });
    const fakeBin = path.join(spaceDir, 'chrome-headless-shell');
    makeElfWithInterp(fakeBin, '/nonexistent/ld-linux-x86-64.so.2');
    const validBin = path.join(spaceDir, 'valid-interp-chrome');
    makeElfWithInterp(validBin, spaceDir);
    const shimBin = path.join(f.base, 'linux-shim');
    write(path.join(shimBin, 'uname'), '#!/usr/bin/env bash\necho Linux\n', 0o755);
    write(path.join(shimBin, 'ldd'), '#!/usr/bin/env bash\nexit 1\n', 0o755);
    write(path.join(f.root, 'node_modules/playwright/index.js'),
      'module.exports.chromium = { launch: async () => { throw new Error(' + JSON.stringify('browserType.launch: Failed to launch: Error: spawn ' + fakeBin + ' ENOENT') + '); } };\n');
    const r = f.run([], { ...f.osEnv, PATH: shimBin + path.delimiter + path.join(f.base, 'stub') + path.delimiter + (process.env.PATH ?? '') });
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toContain('missing Linux shared libraries');
    expect(r.stderr).toContain('apk add --no-cache chromium');
    expect(r.stderr).toContain('GSTACK_CHROMIUM_PATH=/usr/bin/chromium-browser');
    expect(f.calls()).toBe('');

    // Negative control 1: existing PT_INTERP is NOT misclassified as missing Linux shared libraries.
    const okInterp = failingFixture({ osRelease: 'ID=debian\nVERSION_ID="13"\n' });
    write(path.join(okInterp.root, 'node_modules/playwright/index.js'),
      'module.exports.chromium = { launch: async () => { throw new Error(' + JSON.stringify('Error: spawn ' + validBin + ' ENOENT') + '); } };\n');
    const okInterpR = okInterp.run(['--check'], { ...okInterp.osEnv, PATH: shimBin + path.delimiter + path.join(okInterp.base, 'stub') + path.delimiter + (process.env.PATH ?? '') });
    expect(okInterpR.status).toBe(1);
    expect(lastLine(okInterpR.stdout)).not.toContain('missing Linux shared libraries');

    // Multi-flag <launching> line with spaces and NO loader error text must still resolve executable for ldd.
    const lddShim = path.join(f.base, 'ldd-shim');
    write(path.join(lddShim, 'uname'), '#!/usr/bin/env bash\necho Linux\n', 0o755);
    write(path.join(lddShim, 'ldd'), '#!/usr/bin/env bash\nprintf "\tlibglib-2.0.so.0 => not found\n"\n', 0o755);
    const multiFlag = failingFixture({ osRelease: 'ID=debian\nVERSION_ID="13"\n' });
    write(path.join(multiFlag.root, 'node_modules/playwright/index.js'),
      'module.exports.chromium = { launch: async () => { throw new Error(' + JSON.stringify('<launching> ' + validBin + ' --disable-field-trial-config --no-sandbox --disable-gpu --headless\n[pid=9] <process did exit: exitCode=127>') + '); } };\n');
    const mfR = multiFlag.run([], { ...multiFlag.osEnv, PATH: lddShim + path.delimiter + path.join(multiFlag.base, 'stub') + path.delimiter + (process.env.PATH ?? '') });
    expect(mfR.status).toBe(1);
    expect(lastLine(mfR.stdout)).toContain('missing Linux shared libraries');
    expect(mfR.stderr).toContain('--with-deps');
    expect(mfR.stderr).not.toContain(multiFlag.base);
    expect(multiFlag.calls()).toBe('');

    // Slash-aware HOME redaction masks Windows-style backslash & forward-slash spellings in verdicts and raw stderr.
    const winHome = failingFixture({ launchErr: 'Error: launch failed under C:\\Users\\demo\\cache and C:/Users/demo/bin', osRelease: 'ID=debian\n' });
    const whR = winHome.run(['--check'], { ...winHome.osEnv, HOME: 'C:\\Users\\demo' });
    expect(whR.status).toBe(1);
    expect(lastLine(whR.stdout)).not.toContain('C:\\Users\\demo');
    expect(lastLine(whR.stdout)).not.toContain('C:/Users/demo');
    expect(whR.stderr).not.toContain('C:\\Users\\demo');
    expect(whR.stderr).not.toContain('C:/Users/demo');

    // Negative control 2: navigate stage with spawn ENOENT classifies as navigation failure, NOT missing libs.
    const navEnoent = failingFixture({ navErr: 'Error: spawn ' + fakeBin + ' ENOENT', osRelease: 'ID=debian\n' });
    const navEnoentR = navEnoent.run([], { ...navEnoent.osEnv, PATH: shimBin + path.delimiter + path.join(navEnoent.base, 'stub') + path.delimiter + (process.env.PATH ?? '') });
    expect(navEnoentR.status).toBe(1);
    expect(lastLine(navEnoentR.stdout)).toContain('page navigation failed');
    expect(lastLine(navEnoentR.stdout)).not.toContain('missing Linux shared libraries');

    const muslErr = failingFixture({
      launchErr: 'Error loading shared library libglib-2.0.so.0: No such file or directory',
      osRelease: 'ID=alpine\n',
    });
    const mR = muslErr.run(['--check'], muslErr.osEnv);
    expect(mR.status).toBe(1);
    expect(lastLine(mR.stdout)).toContain('missing Linux shared libraries');
    expect(mR.stderr).toContain('apk add --no-cache chromium');

    const sbEnoent = failingFixture({ osRelease: 'ID=ubuntu\nVERSION_ID="24.04"\n' });
    const sbBin = path.join(sbEnoent.base, 'chrome');
    fs.writeFileSync(sbBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    write(path.join(sbEnoent.root, 'node_modules/playwright/index.js'),
      'module.exports.chromium = { launch: async () => { throw new Error(' + JSON.stringify('<launching> ' + sbBin + ' --headless\n[ERROR:bus.cc] failed ENOENT\n[FATAL:zygote_host_impl_linux.cc] No usable sandbox! unprivileged user namespaces disabled') + '); } };\n');
    const sbR = sbEnoent.run([], { ...sbEnoent.osEnv, PATH: shimBin + path.delimiter + path.join(sbEnoent.base, 'stub') + path.delimiter + (process.env.PATH ?? '') });
    expect(sbR.status).toBe(1);
    expect(lastLine(sbR.stdout)).toContain('sandbox');
    expect(lastLine(sbR.stdout)).toContain('No usable sandbox');
    expect(lastLine(sbR.stdout)).not.toContain('bus.cc');
  });

  test('--with-deps bypasses short-circuit ONLY on missing libs (not sandbox) and reports OS-dep failure cleanly', () => {
    const missing = failingFixture({
      launchErr: 'chrome: error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file',
      osRelease: 'ID=debian\n',
    });
    const withDepsR = missing.run(['--with-deps'], missing.osEnv);
    expect(withDepsR.status).toBe(1);
    expect(missing.calls()).toContain('playwright install --with-deps chromium');

    const failDeps = fixture();
    write(path.join(failDeps.base, 'stub/bun'), '#!/usr/bin/env bash\n[ "$1" = --version ] && { echo 1.4.2; exit 0; }\nexit 1\n', 0o755);
    write(path.join(failDeps.root, 'node_modules/playwright/index.js'),
      'module.exports.chromium = { launch: async () => { throw new Error("chrome: error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file"); } };\n');
    const failR = failDeps.run(['--with-deps']);
    expect(failR.status).toBe(1);
    expect(lastLine(failR.stdout)).toContain('--with-deps');
    expect(lastLine(failR.stdout)).toContain('OS dependency install');
    expect(lastLine(failR.stdout)).toContain('Playwright CDN');
    expect(failR.stderr).toContain('permissions');
    expect(failR.stderr).toContain('install-deps chromium');

    const sandbox = failingFixture({
      launchErr: 'FATAL: No usable sandbox! unprivileged user namespaces disabled',
      osRelease: 'ID=debian\n',
    });
    const sbR = sandbox.run(['--with-deps'], sandbox.osEnv);
    expect(sbR.status).toBe(1);
    expect(lastLine(sbR.stdout)).toContain('sandbox');
    expect(sandbox.calls()).toBe('');
  });

  test('close hang hitting timeout classifies as close timeout promptly; non-POSIX timeout falls back cleanly; --with-deps forwards stdin', () => {
    const f = fixture();
    const binDir = path.join(f.base, 'timeout-bin');
    fs.mkdirSync(binDir, { recursive: true });
    write(path.join(binDir, 'timeout'), [
      '#!/usr/bin/env bash',
      'if [ "$1" = "-k" ]; then shift 2; fi',
      'dur="$1"; shift',
      'if [ "$dur" = "1" ] && [ "$1" = "true" ]; then exit 0; fi',
      'exec node -e \'const { spawn } = require("child_process"); const c = spawn(process.argv[1], process.argv.slice(2), { stdio: "inherit" }); const t = setTimeout(() => { try { c.kill("SIGTERM"); } catch {} setTimeout(() => { try { c.kill("SIGKILL"); } catch {} process.exit(124); }, 300); }, 500); c.on("exit", (code) => { clearTimeout(t); process.exit(code ?? 124); });\' "$@"',
    ].join('\n') + '\n', 0o755);
    write(path.join(f.root, 'node_modules/playwright/index.js'), [
      'module.exports.chromium = { launch: async () => ({',
      '  version: () => "159.0.8154.6",',
      '  newPage: async () => ({ setContent: async () => {}, title: async () => "gstack smoke test" }),',
      '  close: async () => new Promise(() => { setInterval(() => {}, 10000); }),',
      '}) };',
    ].join('\n'));
    const r = f.run([], { PATH: binDir + path.delimiter + path.join(f.base, 'stub') + path.delimiter + (process.env.PATH ?? '') });
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toContain('BROWSER_UNAVAILABLE');
    expect(lastLine(r.stdout)).toContain('closing Chromium timed out');
    expect(r.stdout).not.toContain('RENDER_OK');
    expect(f.calls()).toBe('');

    const winTimeout = failingFixture({});
    const badT = path.join(winTimeout.base, 'bad-timeout');
    write(path.join(badT, 'timeout'), '#!/usr/bin/env bash\necho "ERROR: Invalid syntax."\nexit 1\n', 0o755);
    const wtR = winTimeout.run(['--check', '--quiet'], { PATH: badT + path.delimiter + path.join(winTimeout.base, 'stub') + path.delimiter + (process.env.PATH ?? '') });
    expect(wtR.status).toBe(0);
    expect(wtR.stdout.trim()).toBe('BROWSER_OK node 159.0.8154.6');

    // Portable in-process JS watchdog bounds hung close() even with a non-POSIX System32-style timeout stub.
    write(path.join(winTimeout.root, 'node_modules/playwright/index.js'), [
      'module.exports.chromium = { launch: async () => ({',
      '  version: () => "159.0.8154.6",',
      '  newPage: async () => ({ setContent: async () => {}, title: async () => "gstack smoke test" }),',
      '  close: async () => new Promise(() => { setInterval(() => {}, 10000); }),',
      '}) };',
    ].join('\n'));
    const wdR = winTimeout.run([], {
      PATH: badT + path.delimiter + path.join(winTimeout.base, 'stub') + path.delimiter + (process.env.PATH ?? ''),
      GSTACK_BROWSER_PROBE_TIMEOUT_MS: '400',
    });
    expect(wdR.status).toBe(1);
    expect(lastLine(wdR.stdout)).toContain('closing Chromium timed out');
    expect(winTimeout.calls()).toBe('');

    // Non-timeout SIGKILL (exit 137 without GSTACK_PROBE_TIMEOUT=1) must NOT be mislabeled as a 90s timeout.
    const sigkillF = fixture();
    write(path.join(sigkillF.root, 'node_modules/playwright/index.js'),
      'module.exports.chromium = { launch: async () => { process.kill(process.pid, "SIGKILL"); return {}; } };\n');
    const skR = sigkillF.run(['--check']);
    expect(skR.status).toBe(1);
    expect(lastLine(skR.stdout)).not.toContain('timed out after 90s');

    const stdinF = fixture();
    const stdinCapture = path.join(stdinF.base, 'stdin.txt');
    write(path.join(stdinF.base, 'stub/bun'), [
      '#!/usr/bin/env bash',
      '[ "$1" = --version ] && { echo 1.4.2; exit 0; }',
      'read -r line || true',
      'printf "%s" "$line" > ' + JSON.stringify(stdinCapture),
      'touch ' + JSON.stringify(stdinF.marker),
    ].join('\n') + '\n', 0o755);
    write(path.join(stdinF.root, 'node_modules/playwright/index.js'), [
      'const fs = require("fs");',
      'const marker = ' + JSON.stringify(stdinF.marker) + ';',
      'module.exports.chromium = { launch: async () => {',
      '  if (!fs.existsSync(marker)) throw new Error("chrome: error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file");',
      '  return { version: () => "159.0.8154.6", close: async () => {}, newPage: async () => ({ setContent: async () => {}, title: async () => "gstack smoke test" }) };',
      '} };',
    ].join('\n'));
    const stdinR = spawnSync('bash', [path.join(stdinF.root, 'bin/gstack-browser-ensure'), '--with-deps'], {
      encoding: 'utf8',
      input: 'sudo-stdin-ok\n',
      env: { PATH: path.join(stdinF.base, 'stub') + path.delimiter + (process.env.PATH ?? ''), HOME: stdinF.base, TMPDIR: stdinF.base, GSTACK_PLAYWRIGHT_INSTALL_TIMEOUT: '20' },
      timeout: 30_000,
    });
    expect(stdinR.status).toBe(0);
    expect(fs.readFileSync(stdinCapture, 'utf8')).toBe('sudo-stdin-ok');
  }, 20_000);

  test('--check classified failures, boxed Playwright errors, stderr logging, and HOME="/" work cleanly', () => {
    const f = failingFixture({
      launchErr: '╔══════════════════════════════════════════════╗\n║ Host system is missing dependencies to run browsers. ║\n╚══════════════════════════════════════════════╝',
      osRelease: "ID='fedora'\n",
    });
    const r = f.run(['--check'], { ...f.osEnv, HOME: '/' });
    expect(r.status).toBe(1);
    expect(lastLine(r.stdout)).toContain('Host system is missing dependencies');
    expect(r.stderr).toContain('Host system is missing dependencies');
    expect(r.stderr).toContain('dnf install');
    expect(lastLine(r.stdout)).not.toContain('()');
  });
});

describe('gstack-browser-ensure: probe close timeout (issue #5629)', () => {
  const probe = (() => {
    const src = fs.readFileSync(path.join(REPO, 'bin/gstack-browser-ensure'), 'utf8');
    const m = /^PROBE='([^']*)'$/m.exec(src);
    if (!m) throw new Error('PROBE not found in bin/gstack-browser-ensure');
    return m[1]!;
  })();

  function runProbe(kind: 'ok' | 'close-hang' | 'close-reject' | 'launch-hang', extraEnv: Record<string, string> = {}, timeoutMs = 3_000) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-ensure-close-'));
    const killFile = path.join(dir, 'killed');
    fs.mkdirSync(path.join(dir, 'node_modules/playwright'), { recursive: true });
    const closeExpr = kind === 'close-hang' ? 'new Promise(() => {})'
      : kind === 'close-reject' ? 'Promise.reject(new Error("mock close boom"))'
      : 'Promise.resolve()';
    fs.writeFileSync(path.join(dir, 'node_modules/playwright/index.js'), [
      'const fs = require("fs");',
      'module.exports = { chromium: { launch: async () => {',
      `  if (${JSON.stringify(kind)} === "launch-hang") return new Promise(() => {});`,
      '  return {',
      '    version: () => "141.0.0",',
      '    newPage: async () => ({ setContent: async () => {}, textContent: async () => "ok", title: async () => "gstack smoke test" }),',
      `    process: () => ({ kill: (sig) => fs.writeFileSync(${JSON.stringify(killFile)}, String(sig)) }),`,
      `    close: () => ${closeExpr},`,
      '  };',
      '} } };',
    ].join('\n'));
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ['-e', probe], {
      cwd: dir,
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { PATH: process.env.PATH ?? '', HOME: dir, TMPDIR: dir, ...extraEnv },
    });
    const elapsedMs = Date.now() - t0;
    const stages = (r.stderr ?? '').split('\n').filter((l) => l.startsWith('GSTACK_PROBE_STAGE='));
    const killed = fs.existsSync(killFile) ? fs.readFileSync(killFile, 'utf8') : '';
    fs.rmSync(dir, { recursive: true, force: true });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', stage: stages.at(-1) ?? '', killed, elapsedMs };
  }

  test('a close() that never resolves is killed at the limit and counted as passed', () => {
    const r = runProbe('close-hang', { GSTACK_PW_CLOSE_TIMEOUT_MS: '100' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('RENDER_OK 141.0.0');
    expect(r.stage).toBe('GSTACK_PROBE_STAGE=ok');
    expect(r.killed).toBe('SIGKILL');
    expect(r.elapsedMs).toBeLessThan(3000);
  }, 10_000);

  test('a close() that rejects still fails at the close stage', () => {
    const r = runProbe('close-reject', { GSTACK_PW_CLOSE_TIMEOUT_MS: '100' });
    expect(r.status).toBe(1);
    expect(r.stage).toBe('GSTACK_PROBE_STAGE=close');
    expect(r.stderr).toContain('mock close boom');
  }, 10_000);

  test('a launch that never resolves is still a failure', () => {
    const r = runProbe('launch-hang', { GSTACK_BROWSER_PROBE_TIMEOUT_MS: '200' }, 2000);
    expect(r.status).not.toBe(0);
    expect(r.stage).toBe('GSTACK_PROBE_STAGE=launch');
    expect(r.stderr).toContain('GSTACK_PROBE_TIMEOUT=1');
    expect(r.elapsedMs).toBeLessThan(3000);
  }, 10_000);

  test('GSTACK_PW_CLOSE_TIMEOUT_MS values that are not a positive number are ignored', () => {
    for (const bad of ['soon', '0', '-5']) {
      const r = runProbe('close-hang', { GSTACK_PW_CLOSE_TIMEOUT_MS: bad }, 300);
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain('RENDER_OK');
      expect(r.stage).toBe('GSTACK_PROBE_STAGE=close');
    }
  }, 10_000);
});
