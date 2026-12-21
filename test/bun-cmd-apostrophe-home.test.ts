/**
 * #5374: Git Bash skips its /c/x → C:/x argv conversion for any argument
 * holding an apostrophe, so under a home folder like C:\Users\O'Brien a
 * native Bun could not open what setup, gstack-config and the gbrain-refresh
 * render handed it: absolute --out-dir/--link-root and script paths, and the
 * gstack-gbrain-detect shebang's own script path. bun_cmd and the
 * _gstack_render_bun fallback now spell path-like arguments C:/... through
 * cygpath -m under Git Bash and pass every other argument through untouched,
 * and the detector is invoked by its plain name from its own directory,
 * where the relative path needs no conversion. The stub bun below fails, as
 * native bun.exe does, on any argument naming the apostrophe root in its
 * shell spelling, so every behavioral case carries an old-spelling negative
 * control that proves the simulation bites.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runBashScript } from './helpers/bash-script';

const ROOT = path.resolve(import.meta.dir, '..');
const SETUP = fs.readFileSync(path.join(ROOT, 'setup'), 'utf8');
const CONFIG = fs.readFileSync(path.join(ROOT, 'bin', 'gstack-config'), 'utf8');
const RENDER_HELPER = fs.readFileSync(path.join(ROOT, 'bin', 'gstack-render-claude.sh'), 'utf8');

function extractFn(src: string, name: string): string {
  const start = src.indexOf(`${name}() {`);
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf('\n}\n', start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end + 2);
}

interface AposFixture {
  base: string;
  apos: string;
  native: string;
  /** Writes an executable stub script into the dir prepended to PATH. */
  stub: (name: string, body: string[]) => void;
}

/** A root whose name carries an apostrophe, like C:\Users\O'Brien — with a
 * `native-spelling` sibling standing in for what `cygpath -m` would spell. */
function aposFixture(): AposFixture {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-apos-home-')));
  const apos = path.join(base, "o'brien home");
  const native = path.join(base, 'native-spelling');
  const stubs = path.join(base, 'stubs');
  fs.mkdirSync(path.join(apos, 'bin'), { recursive: true });
  fs.mkdirSync(stubs, { recursive: true });
  const stub = (name: string, body: string[]) =>
    fs.writeFileSync(path.join(stubs, name), ['#!/usr/bin/env bash', ...body, ''].join('\n'), { mode: 0o755 });
  return { base, apos, native, stub };
}

/** The env every behavioral case runs under: OSTYPE=msys, stubs first on PATH. */
function aposEnv(f: AposFixture, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OSTYPE: 'msys',
    APOS: f.apos,
    LINK: f.native,
    PATH: `${path.join(f.base, 'stubs')}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
    ...extra,
  };
}

const failOnAposRoot = () => [
  // The production shebang hands bun two flags before the script path, so the
  // script is the first argument that is neither flag. A native Bun cannot
  // open the apostrophe spelling of that path; the stub refuses it the same
  // way and passes the remaining arguments through to the script.
  'args=("$@")',
  'i=0',
  'while [ "$i" -lt "${#args[@]}" ]; do',
  '  case "${args[$i]}" in --no-env-file|--config=*) i=$((i+1)); continue ;; esac',
  '  break',
  'done',
  'script="${args[$i]:-}"',
  '[ -n "$script" ] && [ -r "$script" ] || { echo "error: Module not found \\"$script\\"" >&2; exit 1; }',
  'exec bash "$script" "${args[@]:$((i+1))}"',
];

const bunArgs = (execScript = false) => [
  'for x in "$@"; do',
  '  case "$x" in',
  '    "$APOS"*) echo "error: Module not found \\"$x\\"" >&2; exit 1 ;;',
  '  esac',
  'done',
  ...(execScript ? failOnAposRoot() : ['printf \'%s\\n\' "$@"']),
];

const cygpathStub = [
  '[ "$1" = -m ] && shift',
  'for p in "$@"; do case "$p" in "$APOS"*) p="$LINK${p#"$APOS"}" ;; esac; printf \'%s\\n\' "$p"; done',
];

/** The detector fixture keeps gstack-gbrain-detect's production shebang; the
 * stub bun behind it only runs the file if the path it was handed is openable. */
const detectScript = (isOkExits0: boolean) => [
  '#!/usr/bin/env -S bun --no-env-file --config=/dev/null',
  ...(isOkExits0 ? ['if [ "${1:-}" = "--is-ok" ]; then exit 0; fi'] : []),
  'echo \'{"gbrain_on_path":false,"gbrain_local_status":"no-cli"}\'',
];

describe('#5374: Bun call sites survive an apostrophe HOME under Git Bash', () => {
  test('setup bun_cmd spells path-like arguments C:/... and leaves everything else untouched', () => {
    const f = aposFixture();
    try {
      f.stub('cygpath', cygpathStub);
      f.stub('bun', bunArgs());
      const r = runBashScript([
        'set -euo pipefail',
        extractFn(SETUP, '_bun_path'),
        extractFn(SETUP, 'bun_cmd'),
        'BUN_CMD=bun',
        'bun_cmd run gen:skill-docs:user --out-dir "$APOS/render.tmp" --link-root "$APOS/render" --host claude',
        'bun_cmd run scripts/resolve-codex-generation-model.ts --explicit gpt-6.3-astra',
      ].join('\n'), { timeout: 30_000, env: aposEnv(f) });
      expect(r.stderr, r.stdout).toBe('');
      const lines = r.stdout.split('\n');
      expect(lines).toContain(f.native + '/render.tmp');
      expect(lines).toContain(f.native + '/render');
      expect(lines).toContain('scripts/resolve-codex-generation-model.ts');
      expect(lines).toContain('--host');
      expect(lines.join('\n')).not.toContain(f.apos);
    } finally {
      fs.rmSync(f.base, { recursive: true, force: true });
    }
  });

  test('the old spelling fails on the same root, so the harness proves the bug', () => {
    const f = aposFixture();
    try {
      f.stub('cygpath', cygpathStub);
      f.stub('bun', bunArgs());
      const r = runBashScript([
        'set -euo pipefail',
        'bun_cmd() { "$BUN_CMD" "$@"; }',
        'BUN_CMD=bun',
        'bun_cmd run gen:skill-docs:user --out-dir "$APOS/render.tmp"',
      ].join('\n'), { timeout: 30_000, env: aposEnv(f) });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('Module not found');
    } finally {
      fs.rmSync(f.base, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('gstack-config bun_cmd converts paths and keeps the isolation flags', () => {
    const f = aposFixture();
    try {
      f.stub('cygpath', cygpathStub);
      f.stub('bun', bunArgs());
      const r = runBashScript([
        'set -euo pipefail',
        extractFn(CONFIG, '_bun_path'),
        extractFn(CONFIG, 'bun_cmd'),
        'bun_cmd run gen:skill-docs:user --out-dir "$APOS/render.tmp" --host claude',
      ].join('\n'), { timeout: 30_000, env: aposEnv(f) });
      expect(r.stderr, r.stdout).toBe('');
      const lines = r.stdout.split('\n');
      expect(lines.indexOf('--no-env-file')).toBe(0);
      expect(lines).toContain('--config=/dev/null');
      expect(lines).toContain(f.native + '/render.tmp');
      expect(lines.join('\n')).not.toContain(f.apos);
    } finally {
      fs.rmSync(f.base, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('the _gstack_render_bun fallback converts paths where no bun_cmd exists', () => {
    const f = aposFixture();
    try {
      f.stub('cygpath', cygpathStub);
      f.stub('bun', bunArgs());
      const r = runBashScript([
        'set -euo pipefail',
        extractFn(RENDER_HELPER, '_gstack_render_bun'),
        '_gstack_render_bun run gen:skill-docs --out-dir "$APOS/render.tmp" --link-root "$APOS/render"',
      ].join('\n'), { timeout: 30_000, env: aposEnv(f) });
      expect(r.stderr, r.stdout).toBe('');
      const lines = r.stdout.split('\n');
      expect(lines).toContain(f.native + '/render.tmp');
      expect(lines).toContain(f.native + '/render');
      expect(lines.join('\n')).not.toContain(f.apos);
    } finally {
      fs.rmSync(f.base, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('the old fallback spelling fails on the same root', () => {
    const f = aposFixture();
    try {
      f.stub('cygpath', cygpathStub);
      f.stub('bun', bunArgs());
      const r = runBashScript([
        'set -euo pipefail',
        '_gstack_render_bun() { bun "$@"; }',
        '_gstack_render_bun run gen:skill-docs --out-dir "$APOS/render.tmp"',
      ].join('\n'), { timeout: 30_000, env: aposEnv(f) });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('Module not found');
    } finally {
      fs.rmSync(f.base, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('setup invokes the detector from its own directory, where the shebang path needs no conversion', () => {
    const f = aposFixture();
    try {
      f.stub('bun', bunArgs(true));
      fs.writeFileSync(path.join(f.apos, 'bin', 'gstack-gbrain-detect'), detectScript(false).join('\n'), { mode: 0o755 });
      const invoke = SETUP.match(/\( cd "\$SOURCE_GSTACK_DIR\/bin" && \.\/gstack-gbrain-detect \)/)?.[0];
      expect(invoke).toBeDefined();
      const r = runBashScript([
        'set -euo pipefail',
        `SOURCE_GSTACK_DIR=${JSON.stringify(f.apos)}`,
        invoke!,
      ].join('\n'), { timeout: 30_000, env: aposEnv(f) });
      expect(r.stderr, r.stdout).toBe('');
      expect(r.stdout.trim()).toBe('{"gbrain_on_path":false,"gbrain_local_status":"no-cli"}');
    } finally {
      fs.rmSync(f.base, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('the absolute detector spelling fails on the same root', () => {
    const f = aposFixture();
    try {
      f.stub('bun', bunArgs(true));
      fs.writeFileSync(path.join(f.apos, 'bin', 'gstack-gbrain-detect'), detectScript(false).join('\n'), { mode: 0o755 });
      const r = runBashScript([
        'set -euo pipefail',
        `DETECT_BIN=${JSON.stringify(path.join(f.apos, 'bin', 'gstack-gbrain-detect'))}`,
        'if "$DETECT_BIN"; then echo ran; fi',
      ].join('\n'), { timeout: 30_000, env: aposEnv(f) });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('Module not found');
    } finally {
      fs.rmSync(f.base, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('setup and gstack-config gate on --is-ok through the same relative invocation', () => {
    const f = aposFixture();
    try {
      f.stub('bun', bunArgs(true));
      fs.writeFileSync(path.join(f.apos, 'bin', 'gstack-gbrain-detect'), detectScript(true).join('\n'), { mode: 0o755 });
      const setupInvoke = SETUP.match(/\( cd "\$SOURCE_GSTACK_DIR\/bin" && \.\/gstack-gbrain-detect --is-ok \)/)?.[0];
      const configInvoke = CONFIG.match(/\( cd "\$SCRIPT_DIR" && \.\/gstack-gbrain-detect \)/)?.[0];
      expect(setupInvoke).toBeDefined();
      expect(configInvoke).toBeDefined();
      const r = runBashScript([
        'set -euo pipefail',
        `SOURCE_GSTACK_DIR=${JSON.stringify(f.apos)}`,
        setupInvoke!,
        'echo setup-is-ok',
        `SCRIPT_DIR=${JSON.stringify(path.join(f.apos, 'bin'))}`,
        configInvoke! + ' > /dev/null',
        'echo config-is-ok',
      ].join('\n'), { timeout: 30_000, env: aposEnv(f) });
      expect(r.stderr, r.stdout).toBe('');
      expect(r.stdout).toBe('setup-is-ok\nconfig-is-ok\n');
    } finally {
      fs.rmSync(f.base, { recursive: true, force: true });
    }
  });

  test('the sources carry every piece of the fix', () => {
    expect(extractFn(SETUP, 'bun_cmd')).toContain('_bun_path "$_b_arg"');
    expect(SETUP).toContain('( cd "$SOURCE_GSTACK_DIR/bin" && ./gstack-gbrain-detect )');
    expect(SETUP).toContain('( cd "$SOURCE_GSTACK_DIR/bin" && ./gstack-gbrain-detect --is-ok )');
    expect(CONFIG).toContain('_bun_path() {');
    expect(extractFn(CONFIG, 'bun_cmd')).toContain('_bun_path "$_b_arg"');
    expect(CONFIG).toContain('( cd "$SCRIPT_DIR" && ./gstack-gbrain-detect )');
    expect(CONFIG).toContain('_gstack_render_bun run gen:skill-docs:user');
    expect(extractFn(RENDER_HELPER, '_gstack_render_bun')).toContain('cygpath -m');
  });
});
