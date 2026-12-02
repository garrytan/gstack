/**
 * Regression tests for issue #4981: GNU-only `mv -T` / `mv -fT` in
 * `bin/gstack-capy-install` and `bin/gstack-node-runtime.sh` broke macOS
 * installs and `gstack-upgrade` with `mv: illegal option -- T` (exit 64)
 * and `INSTALL_PREFLIGHT_FAILED`.
 *
 * Covers:
 *   1. Static source guard banning GNU `mv -T` / `mv -fT` / `mv --no-target-directory`
 *      across all tracked shipped shell scripts and workflow files.
 *   2. Direct unit tests of `gstack_mv_file`, `gstack_publish_dir`,
 *      `gstack_launch_dir`, and `gstack_node_install` under a strict BSD `mv`
 *      shim that exits 64 with `mv: illegal option -- T` on any `-T` flag.
 *   3. End-to-end `bin/gstack-capy-install` runs under the BSD `mv` shim
 *      covering launch-dir publish, Node runtime publish, and (on Linux) Bun
 *      archive publish for both fresh and existing version directories.
 *   4. Direct real-`/bin/mv` coverage on macOS (`macos-named-regressions`).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const REPO = path.resolve(import.meta.dir, '..');
const BUN_DEFAULT = fs
  .readFileSync(path.join(REPO, 'bin/gstack-bun-version.sh'), 'utf8')
  .match(/^GSTACK_BUN_DEFAULT="([^"]+)"$/m)![1]!;
const REAL_MV = Bun.which('mv') ?? '/bin/mv';

const cleanupDirs: string[] = [];
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanupDirs.push(dir);
  return dir;
}

function writeFile(file: string, text: string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}

function writeScript(file: string, scriptLines: string[]): void {
  writeFile(file, ['#!/usr/bin/env bash', ...scriptLines].join('\n') + '\n', 0o755);
}

function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function nodeTarget(): string {
  const osName = process.platform === 'darwin' ? 'darwin' : 'linux';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  return `${osName}-${arch}`;
}

/**
 * Create a PATH directory whose `mv` behaves like macOS BSD `/bin/mv`:
 * rejects `-T`, combined short flags containing `T` (e.g. `-fT`), and GNU
 * long options (`--no-target-directory`) with exit 64 and
 * `mv: illegal option -- T`, while logging every call to `logPath`.
 */
function createBsdMvShim(root: string): { shimDir: string; logPath: string } {
  const shimDir = path.join(root, 'bsd-mv-bin');
  const logPath = path.join(root, 'bsd-mv.log');
  writeFile(
    path.join(shimDir, 'mv'),
    [
      '#!/bin/sh',
      'if [ -n "${BSD_MV_LOG:-}" ]; then printf "mv %s\\n" "$*" >> "$BSD_MV_LOG"; fi',
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    --) break ;;',
      '    --no-target-directory|--no-target-directory=*)',
      '      echo "mv: illegal option -- T" >&2',
      '      exit 64',
      '      ;;',
      '    --*)',
      '      echo "mv: illegal option -- -" >&2',
      '      exit 64',
      '      ;;',
      '    -*)',
      '      case "$arg" in',
      '        *T*)',
      '          echo "mv: illegal option -- T" >&2',
      '          exit 64',
      '          ;;',
      '      esac',
      '      ;;',
      '    *) break ;;',
      '  esac',
      'done',
      `exec "${REAL_MV}" "$@"`,
    ].join('\n') + '\n',
    0o755,
  );
  return { shimDir, logPath };
}

/** PATH with selected tool names hidden from system dirs while keeping real git/jq/tar/unzip/etc. */
function hostPath(base: string, hide: string[]): string {
  return (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir, i) => {
      if (!hide.some(n => fs.existsSync(path.join(dir, n)))) return dir;
      const shim = path.join(base, `host-${i}`);
      fs.mkdirSync(shim, { recursive: true });
      for (const name of fs.readdirSync(dir)) {
        if (hide.includes(name)) continue;
        try {
          fs.symlinkSync(path.join(dir, name), path.join(shim, name));
        } catch {
          // Skip unreadable entries.
        }
      }
      return shim;
    })
    .join(path.delimiter);
}

/**
 * Scan one shell line for GNU `mv -T` / `mv -fT` / `mv --no-target-directory`.
 * Checks options only before `--` or the first non-option operand so `tar -T`
 * or operands after `mv --` never false-positive.
 */
export function findGnuMvT(line: string): string[] {
  const hits: string[] = [];
  const re = /(?:^|[;&|(`{\s])mv(?=\s)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    const cmdStart = m.index + m[0].length - 2;
    const rest = line.slice(cmdStart + 2);
    const end = rest.search(/[;|&)`\n#]|$/);
    const segment = rest.slice(0, end);
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    for (const tok of tokens) {
      if (tok === '--') break;
      if (!tok.startsWith('-')) break;
      if (
        tok === '--no-target-directory' ||
        tok.startsWith('--no-target-directory=') ||
        /^-[A-Za-z]*T[A-Za-z]*$/.test(tok)
      ) {
        hits.push(`mv ${segment.trim()}`);
        break;
      }
    }
  }
  return hits;
}

const SHELL_EXT = /\.(sh|bash|zsh|tmpl|ya?ml)$/;

function trackedShippedShellFiles(): string[] {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: REPO, encoding: 'utf8', timeout: 30_000 });
  expect(r.status).toBe(0);
  return r.stdout
    .split('\0')
    .filter(Boolean)
    .filter(rel => {
      if (
        rel.startsWith('node_modules/') ||
        /\.md$/i.test(rel) ||
        /^changelog\.d\//.test(rel) ||
        /^test\/.*\.test\.ts$/.test(rel)
      ) {
        return false;
      }
      const full = path.join(REPO, rel);
      const st = fs.statSync(full, { throwIfNoEntry: false });
      if (!st?.isFile()) return false;
      if (SHELL_EXT.test(rel) || rel === 'setup' || /^(bin|scripts|capy)\//.test(rel)) {
        if (/\.(ts|js|mjs|cjs|json|md|png|jpg|svg|pdf|lock|txt)$/.test(rel)) return false;
        return true;
      }
      const firstLine = fs.readFileSync(full, 'utf8').split('\n', 1)[0] ?? '';
      return /^#!.*\b(ba|z|da)?sh\b/.test(firstLine);
    });
}

describe('static guard: no GNU mv -T / --no-target-directory in shipped scripts (#4981)', () => {
  // Value: protects=macOS/BSD mv compatibility across all shipped shell scripts; fails_when=any shipped script reintroduces GNU mv -T, mv -fT, or mv --no-target-directory; why_new=Linux CI uses GNU coreutils mv so #4981 shipped green; seam=git ls-files tracked shipped shell scripts; no_claim=non-shell compiled binaries
  test('detector catches all four original #4981 bug shapes and ignores POSIX mv', () => {
    expect(findGnuMvT('      mv -fT "$TMP/pub/bun" "$STORE/$WANT/bun" && mv -fT "$TMP/pub/bunx" "$STORE/$WANT/bunx"')).toHaveLength(2);
    expect(findGnuMvT('      rm -f "$STORE/$WANT" && mv -T "$TMP/pub" "$STORE/$WANT"')).toHaveLength(1);
    expect(findGnuMvT('  rm -rf "$store/$v" && mv -T "$tmp/pub" "$store/$v" || return 1')).toHaveLength(1);
    expect(findGnuMvT('    if [ -L "$tmp/$name" ]; then mv -fT "$tmp/$name" "$dir/$name"')).toHaveLength(1);
    expect(findGnuMvT('mv -f -T "$a" "$b"')).toHaveLength(1);
    expect(findGnuMvT('mv --no-target-directory "$a" "$b"')).toHaveLength(1);

    expect(findGnuMvT('mv -f -- "$src" "$dst"')).toEqual([]);
    expect(findGnuMvT('mv -- "$src" "$dst"')).toEqual([]);
    expect(findGnuMvT('mv -f "$src" "$dst" && tar -T -')).toEqual([]);
    expect(findGnuMvT('mv -- -T "$dst"')).toEqual([]);
  });

  test('no tracked shipped shell script uses GNU mv -T / mv -fT / --no-target-directory', () => {
    const files = trackedShippedShellFiles();
    expect(files).toContain('bin/gstack-capy-install');
    expect(files).toContain('bin/gstack-node-runtime.sh');
    expect(files).toContain('setup');

    const violations: string[] = [];
    for (const rel of files) {
      const fileLines = fs.readFileSync(path.join(REPO, rel), 'utf8').split('\n');
      fileLines.forEach((line, idx) => {
        if (/^\s*#/.test(line)) return;
        for (const hit of findGnuMvT(line)) {
          violations.push(`${rel}:${idx + 1}: ${hit}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });
});

describe('BSD mv shim and gstack-node-runtime.sh publish helpers (#4981)', () => {
  test('BSD mv shim itself rejects -T, -fT, and --no-target-directory with exit 64', () => {
    const root = mkTmp('bsd-mv-shim-check-');
    const { shimDir, logPath } = createBsdMvShim(root);
    writeFile(path.join(root, 'a'), 'hello');
    const env = { ...process.env, PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`, BSD_MV_LOG: logPath };

    for (const args of [
      ['-T', path.join(root, 'a'), path.join(root, 'b')],
      ['-fT', path.join(root, 'a'), path.join(root, 'b')],
      ['-f', '-T', path.join(root, 'a'), path.join(root, 'b')],
      ['--no-target-directory', path.join(root, 'a'), path.join(root, 'b')],
    ]) {
      const r = spawnSync('mv', args, { encoding: 'utf8', env, timeout: 15_000 });
      expect(r.status).toBe(64);
      expect(r.stderr).toContain('mv: illegal option -- T');
    }
    expect(fs.existsSync(path.join(root, 'a'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'b'))).toBe(false);
  });

  function runRuntimeShell(root: string, body: string, extraEnv: Record<string, string> = {}) {
    const { shimDir, logPath } = createBsdMvShim(root);
    const scriptBody = [
      'set -u',
      `. "${REPO}/bin/gstack-bun-version.sh"`,
      `. "${REPO}/bin/gstack-node-runtime.sh"`,
      body,
    ].join('\n');
    const r = spawnSync('bash', ['-c', scriptBody], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`,
        BSD_MV_LOG: logPath,
        ...extraEnv,
      },
      timeout: 30_000,
    });
    const mvLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    return { ...r, mvLog };
  }

  // Value: protects=gstack_mv_file replaces files/symlinks atomically on BSD mv without ever nesting into directory or symlink-to-directory destinations; fails_when=mv -fT returns or symlink-to-dir/real-dir destination causes mv to nest src inside dst/; seam=PATH (BSD mv shim); no_claim=cross-filesystem rename atomicity
  test('gstack_mv_file handles missing, regular file, file symlink, dangling symlink, and dir symlink, and refuses a real dir without deleting it', () => {
    const root = mkTmp('bsd-mv-file-');
    const preservedFile = path.join(root, 'preserved-file');
    const preservedDir = path.join(root, 'preserved-dir');
    writeFile(preservedFile, 'keep-file');
    writeFile(path.join(preservedDir, 'sentinel'), 'keep-dir');

    writeFile(path.join(root, 's1'), 'v1');
    let r = runRuntimeShell(root, `gstack_mv_file "${root}/s1" "${root}/d1"`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, 'd1'), 'utf8')).toBe('v1');
    expect(r.mvLog).toContain('mv ');

    writeFile(path.join(root, 's2'), 'v2');
    r = runRuntimeShell(root, `gstack_mv_file "${root}/s2" "${root}/d1"`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, 'd1'), 'utf8')).toBe('v2');

    fs.symlinkSync(preservedFile, path.join(root, 'link-file'));
    writeFile(path.join(root, 's3'), 'v3');
    r = runRuntimeShell(root, `gstack_mv_file "${root}/s3" "${root}/link-file"`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.lstatSync(path.join(root, 'link-file')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(root, 'link-file'), 'utf8')).toBe('v3');
    expect(fs.readFileSync(preservedFile, 'utf8')).toBe('keep-file');

    fs.symlinkSync(path.join(root, 'does-not-exist'), path.join(root, 'dangling'));
    writeFile(path.join(root, 's4'), 'v4');
    r = runRuntimeShell(root, `gstack_mv_file "${root}/s4" "${root}/dangling"`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, 'dangling'), 'utf8')).toBe('v4');

    fs.symlinkSync(preservedDir, path.join(root, 'link-dir'));
    writeFile(path.join(root, 's5'), 'v5');
    r = runRuntimeShell(root, `gstack_mv_file "${root}/s5" "${root}/link-dir"`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.lstatSync(path.join(root, 'link-dir')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(root, 'link-dir'), 'utf8')).toBe('v5');
    expect(fs.existsSync(path.join(preservedDir, 's5'))).toBe(false);
    expect(fs.readFileSync(path.join(preservedDir, 'sentinel'), 'utf8')).toBe('keep-dir');

    writeFile(path.join(root, 'real-dir/old'), 'preserve-me');
    writeFile(path.join(root, 's6'), 'v6');
    r = runRuntimeShell(root, `gstack_mv_file "${root}/s6" "${root}/real-dir"`);
    expect(r.status).not.toBe(0);
    expect(fs.lstatSync(path.join(root, 'real-dir')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(root, 'real-dir/old'), 'utf8')).toBe('preserve-me');
    expect(fs.existsSync(path.join(root, 'real-dir/s6'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 's6'), 'utf8')).toBe('v6');

    r = runRuntimeShell(root, `gstack_mv_file "${root}/missing" "${root}/d1"`);
    expect(r.status).not.toBe(0);
    expect(fs.readFileSync(path.join(root, 'd1'), 'utf8')).toBe('v2');
  });

  // Value: protects=gstack_publish_dir replaces version directories on BSD mv without nesting pub/, rolls back on rename failure, and detects concurrent-race nesting; fails_when=mv -T returns or existing dir/symlink nests pub/ inside target; seam=PATH (BSD mv shim and fault-injecting mv shim); no_claim=cross-filesystem atomic swap
  test('gstack_publish_dir handles fresh, file, dir-symlink, existing dir, rollback on failure, and concurrent-race nesting', () => {
    const root = mkTmp('bsd-pub-dir-');
    const preservedDir = path.join(root, 'external-dir');
    writeFile(path.join(preservedDir, 'keep'), 'untouched');

    const stage = (name: string, payload: string) => {
      const tmp = path.join(root, `stage-${name}`);
      writeFile(path.join(tmp, 'pub/bin/tool'), payload);
      return path.join(tmp, 'pub');
    };

    let src = stage('1', 'v1');
    const dst = path.join(root, 'store/1.0.0');
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    let r = runRuntimeShell(root, `gstack_publish_dir "${src}" "${dst}"`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(dst, 'bin/tool'), 'utf8')).toBe('v1');
    expect(fs.existsSync(path.join(dst, 'pub'))).toBe(false);

    writeFile(path.join(dst, 'stale'), 'old');
    src = stage('2', 'v2');
    r = runRuntimeShell(root, `gstack_publish_dir "${src}" "${dst}"`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(dst, 'bin/tool'), 'utf8')).toBe('v2');
    expect(fs.existsSync(path.join(dst, 'stale'))).toBe(false);
    expect(fs.existsSync(path.join(dst, 'pub'))).toBe(false);
    expect(fs.readdirSync(path.dirname(src)).filter(n => n.startsWith('.old.'))).toEqual([]);

    const symDst = path.join(root, 'store/sym');
    fs.symlinkSync(preservedDir, symDst);
    src = stage('3', 'v3');
    r = runRuntimeShell(root, `gstack_publish_dir "${src}" "${symDst}"`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.lstatSync(symDst).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(symDst, 'bin/tool'), 'utf8')).toBe('v3');
    expect(fs.existsSync(path.join(preservedDir, 'pub'))).toBe(false);
    expect(fs.readFileSync(path.join(preservedDir, 'keep'), 'utf8')).toBe('untouched');

    const fileDst = path.join(root, 'store/regfile');
    writeFile(fileDst, 'not-a-dir');
    src = stage('4', 'v4');
    r = runRuntimeShell(root, `gstack_publish_dir "${src}" "${fileDst}"`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(fileDst, 'bin/tool'), 'utf8')).toBe('v4');

    const failBin = path.join(root, 'fail-mv-bin');
    const failCount = path.join(root, 'fail-mv-count');
    writeFile(
      path.join(failBin, 'mv'),
      [
        '#!/bin/sh',
        `count=$(cat "${failCount}" 2>/dev/null || echo 0)`,
        'count=$((count + 1))',
        `printf '%s' "$count" > "${failCount}"`,
        'if [ "$count" -eq 3 ]; then exit 1; fi',
        `exec "${REAL_MV}" "$@"`,
      ].join('\n') + '\n',
      0o755,
    );
    src = stage('5', 'v5-broken');
    const failRes = spawnSync(
      'bash',
      ['-c', `set -u; . "${REPO}/bin/gstack-bun-version.sh"; . "${REPO}/bin/gstack-node-runtime.sh"; gstack_publish_dir "${src}" "${dst}"`],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${failBin}${path.delimiter}${process.env.PATH ?? ''}` },
        timeout: 30_000,
      },
    );
    expect(failRes.status).not.toBe(0);
    expect(fs.readFileSync(path.join(dst, 'bin/tool'), 'utf8')).toBe('v2');

    const raceDst = path.join(root, 'store/raced');
    const raceBin = path.join(root, 'race-mv-bin');
    const raceCount = path.join(root, 'race-mv-count');
    writeFile(
      path.join(raceBin, 'mv'),
      [
        '#!/bin/sh',
        `count=$(cat "${raceCount}" 2>/dev/null || echo 0)`,
        'count=$((count + 1))',
        `printf '%s' "$count" > "${raceCount}"`,
        `if [ "$count" -eq 2 ]; then mkdir -p "${raceDst}/bin" && printf 'winner' > "${raceDst}/bin/tool"; fi`,
        `exec "${REAL_MV}" "$@"`,
      ].join('\n') + '\n',
      0o755,
    );
    src = stage('6', 'loser');
    const raceRes = spawnSync(
      'bash',
      ['-c', `set -u; . "${REPO}/bin/gstack-bun-version.sh"; . "${REPO}/bin/gstack-node-runtime.sh"; gstack_publish_dir "${src}" "${raceDst}"`],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${raceBin}${path.delimiter}${process.env.PATH ?? ''}` },
        timeout: 30_000,
      },
    );
    expect(raceRes.status).not.toBe(0);
    expect(fs.readFileSync(path.join(raceDst, 'bin/tool'), 'utf8')).toBe('winner');
    expect(fs.readdirSync(raceDst).filter(n => n.startsWith('.gstack-pub.'))).toEqual([]);

    // Winner check: even if a second installer nests its own .gstack-pub.* dir inside dst
    // immediately after winner's mv succeeds, winner still returns 0 (never mistakes another
    // process's nested dir for its own).
    const winDst = path.join(root, 'store/winner-ok');
    const winBin = path.join(root, 'win-mv-bin');
    const winCount = path.join(root, 'win-mv-count');
    writeFile(
      path.join(winBin, 'mv'),
      [
        '#!/bin/sh',
        `count=$(cat "${winCount}" 2>/dev/null || echo 0)`,
        'count=$((count + 1))',
        `printf '%s' "$count" > "${winCount}"`,
        `"${REAL_MV}" "$@" || exit $?`,
        `if [ "$count" -eq 2 ]; then mkdir -p "${winDst}/.gstack-pub.999999.other"; fi`,
      ].join('\n') + '\n',
      0o755,
    );
    src = stage('7', 'winner-payload');
    const winRes = spawnSync(
      'bash',
      ['-c', `set -u; . "${REPO}/bin/gstack-bun-version.sh"; . "${REPO}/bin/gstack-node-runtime.sh"; gstack_publish_dir "${src}" "${winDst}"`],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${winBin}${path.delimiter}${process.env.PATH ?? ''}` },
        timeout: 30_000,
      },
    );
    expect(winRes.status, winRes.stderr).toBe(0);
    expect(fs.readFileSync(path.join(winDst, 'bin/tool'), 'utf8')).toBe('winner-payload');
  });

  // Value: protects=gstack_launch_dir and gstack_node_install publish cleanly under BSD mv (the exact #4981 failure sites); fails_when=either function calls GNU mv -T / mv -fT or nests pub/ inside $store/$v; seam=PATH (BSD mv shim) and fake curl; no_claim=live nodejs.org network downloads
  test('gstack_launch_dir publishes and updates symlinks under BSD mv shim (unlinks dir-symlink safely; refuses real dir)', () => {
    const root = mkTmp('bsd-launch-dir-');
    const bun1 = path.join(root, 'runtimes/bun1/bun');
    const bun2 = path.join(root, 'runtimes/bun2/bun');
    const nodeBinDir = path.join(root, 'runtimes/node/bin');
    writeScript(bun1, ['echo 1.4.2']);
    writeScript(bun2, ['echo 1.4.4']);
    writeScript(path.join(nodeBinDir, 'node'), ['echo v24.18.0']);
    writeScript(path.join(nodeBinDir, 'npm'), ['echo npm']);
    writeScript(path.join(nodeBinDir, 'npx'), ['echo npx']);
    writeScript(path.join(nodeBinDir, 'corepack'), ['echo corepack']);

    const launchDir = path.join(root, 'verdict.launch');
    let r = runRuntimeShell(root, `gstack_launch_dir "${launchDir}" "${bun1}" "${nodeBinDir}/node"`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('illegal option');
    expect(r.mvLog).toContain('mv ');
    expect(fs.readdirSync(launchDir).sort()).toEqual(['bun', 'bunx', 'corepack', 'node', 'npm', 'npx']);
    expect(fs.realpathSync(path.join(launchDir, 'bun'))).toBe(bun1);
    expect(fs.realpathSync(path.join(launchDir, 'node'))).toBe(path.join(nodeBinDir, 'node'));

    const rogueTarget = path.join(root, 'rogue-target');
    writeFile(path.join(rogueTarget, 'keep'), 'ok');
    fs.rmSync(path.join(launchDir, 'bun'));
    fs.symlinkSync(rogueTarget, path.join(launchDir, 'bun'));

    r = runRuntimeShell(root, `gstack_launch_dir "${launchDir}" "${bun2}"`);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readdirSync(launchDir).sort()).toEqual(['bun', 'bunx']);
    expect(fs.realpathSync(path.join(launchDir, 'bun'))).toBe(bun2);
    expect(fs.realpathSync(path.join(launchDir, 'bunx'))).toBe(bun2);
    expect(fs.existsSync(path.join(rogueTarget, 'bun'))).toBe(false);
    expect(fs.readFileSync(path.join(rogueTarget, 'keep'), 'utf8')).toBe('ok');
    expect(fs.readdirSync(root).filter(n => n.startsWith('verdict.launch.tmp.'))).toEqual([]);

    // Real directory at a launch slot must be refused without deleting its contents.
    fs.rmSync(path.join(launchDir, 'bunx'));
    writeFile(path.join(launchDir, 'bunx/keep'), 'do-not-delete');
    r = runRuntimeShell(root, `gstack_launch_dir "${launchDir}" "${bun2}"`);
    expect(r.status).not.toBe(0);
    expect(fs.readFileSync(path.join(launchDir, 'bunx/keep'), 'utf8')).toBe('do-not-delete');
    expect(fs.readdirSync(root).filter(n => n.startsWith('verdict.launch.tmp.'))).toEqual([]);
  });

  test('gstack_node_install publishes fresh and replaces broken store directories under BSD mv shim', () => {
    const root = mkTmp('bsd-node-install-');
    const dist = path.join(root, 'dist');
    const target = nodeTarget();
    const archiveName = `node-v24.18.0-${target}`;
    writeScript(path.join(root, 'tree', archiveName, 'bin/node'), ['echo v24.18.0']);
    fs.mkdirSync(dist, { recursive: true });
    const tarRes = spawnSync('tar', ['-czf', path.join(dist, `${archiveName}.tar.gz`), '-C', path.join(root, 'tree'), archiveName], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(tarRes.status, tarRes.stderr).toBe(0);
    const sum = sha256File(path.join(dist, `${archiveName}.tar.gz`));
    writeFile(path.join(dist, 'SHASUMS256.txt'), `${sum}  ${archiveName}.tar.gz\n`);

    const fakeCurlDir = path.join(root, 'curl-bin');
    writeScript(path.join(fakeCurlDir, 'curl'), [
      'out=""; url=""',
      'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*|file:*) url="$1" ;; esac; shift; done',
      `cp "${dist}/\${url##*/}" "$out"`,
    ]);

    const nodeStore = path.join(root, 'state/runtimes/node');
    const { shimDir } = createBsdMvShim(root);
    const customPath = `${fakeCurlDir}${path.delimiter}${shimDir}${path.delimiter}${process.env.PATH ?? ''}`;

    let r = runRuntimeShell(root, `gstack_node_install "${nodeStore}" 24.18.0`, { PATH: customPath });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(path.join(nodeStore, '24.18.0/bin/node'))).toBe(true);
    expect(fs.existsSync(path.join(nodeStore, '24.18.0/pub'))).toBe(false);

    writeScript(path.join(nodeStore, '24.18.0/bin/node'), ['echo v20.0.0']);
    writeFile(path.join(nodeStore, '24.18.0/stale'), 'broken');
    r = runRuntimeShell(root, `gstack_node_install "${nodeStore}" 24.18.0`, { PATH: customPath });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(path.join(nodeStore, '24.18.0/stale'))).toBe(false);
    expect(fs.existsSync(path.join(nodeStore, '24.18.0/pub'))).toBe(false);
    const ver = spawnSync(path.join(nodeStore, '24.18.0/bin/node'), ['--version'], { encoding: 'utf8', timeout: 15_000 });
    expect(ver.stdout.trim()).toBe('v24.18.0');

    // 3. Concurrent race: another installer publishes a verified 24.18.0 right before publish mv;
    //    gstack_node_install cleans up its own nested staging dir and succeeds accepting the winner.
    const racedStore = path.join(root, 'state/runtimes/node-raced');
    const raceBin = path.join(root, 'node-race-mv-bin');
    const raceCount = path.join(root, 'node-race-mv-count');
    writeFile(
      path.join(raceBin, 'mv'),
      [
        '#!/bin/sh',
        `count=$(cat "${raceCount}" 2>/dev/null || echo 0)`,
        'count=$((count + 1))',
        `printf '%s' "$count" > "${raceCount}"`,
        `if [ "$count" -eq 2 ]; then mkdir -p "${racedStore}/24.18.0/bin" && printf '#!/usr/bin/env bash\necho v24.18.0\n' > "${racedStore}/24.18.0/bin/node" && chmod 0755 "${racedStore}/24.18.0/bin/node"; fi`,
        `exec "${REAL_MV}" "$@"`,
      ].join('\n') + '\n',
      0o755,
    );
    const racePath = `${fakeCurlDir}${path.delimiter}${raceBin}${path.delimiter}${process.env.PATH ?? ''}`;
    r = runRuntimeShell(root, `gstack_node_install "${racedStore}" 24.18.0`, { PATH: racePath });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.readdirSync(path.join(racedStore, '24.18.0')).filter(n => n.startsWith('.gstack-pub.'))).toEqual([]);
    const raceVer = spawnSync(path.join(racedStore, '24.18.0/bin/node'), ['--version'], { encoding: 'utf8', timeout: 15_000 });
    expect(raceVer.stdout.trim()).toBe('v24.18.0');
  });
});

describe('gstack-capy-install end-to-end under BSD mv shim (#4981)', () => {
  function capyFixture(opts: { bunVersion?: string; nodeVersion?: string } = {}) {
    const base = mkTmp('bsd-capy-e2e-');
    const root = path.join(base, 'gstack');
    const home = path.join(base, 'home');
    const stub = path.join(base, 'stub');
    const log = path.join(base, 'calls.log');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(stub, { recursive: true });

    for (const rel of [
      'bin/gstack-capy-install',
      'bin/gstack-bun-version.sh',
      'bin/gstack-claude-root.sh',
      'bin/gstack-doctor-components.sh',
      'bin/gstack-install-verdict.sh',
      'bin/gstack-node-runtime.sh',
      'bin/gstack-runtime-pins.ts',
      'lib/runtime-pins.ts',
      'lib/model-families.ts',
    ]) {
      const dst = path.join(root, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(REPO, rel), dst);
      fs.chmodSync(dst, fs.statSync(path.join(REPO, rel)).mode);
    }

    writeFile(path.join(root, 'VERSION'), '1.2.3\n');
    writeScript(path.join(root, 'setup'), ['# supports --pack', 'echo "setup $*" >> "$CAPY_LOG"', 'echo "gstack ready ($2)"']);
    writeScript(path.join(root, 'bin/gstack-doctor'), [
      'echo "doctor-node $(node --version 2>/dev/null)" >> "$CAPY_LOG"',
      'echo "required: claude codex patch"',
      'echo "PASS claude ok"',
      'echo "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=review"',
    ]);
    writeScript(path.join(root, 'bin/gstack-paths'), ['[ "$1" = --get ] && { echo "${GSTACK_HOME}"; exit 0; }', 'exit 1']);
    writeScript(path.join(root, 'bin/gstack-browser-ensure'), ['echo "BROWSER_OK node 141.0.1"']);

    const gitInit = spawnSync('bash', ['-c', 'git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm init'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(gitInit.status, gitInit.stderr).toBe(0);

    const bunVer = opts.bunVersion ?? '1.4.2';
    writeScript(path.join(stub, 'bun'), [`[ "$1" = --version ] && { echo "${bunVer}"; exit 0; }`, `exec "${process.execPath}" "$@"`]);
    writeScript(path.join(stub, 'node'), [`echo v${opts.nodeVersion ?? '24.21.0'}`]);
    writeScript(path.join(stub, 'curl'), [
      'out=""; url=""',
      'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*|file:*) url="$1" ;; esac; shift; done',
      '[ -n "${STUB_CURL_DIR:-}" ] && [ -f "$STUB_CURL_DIR/${url##*/}" ] && cp "$STUB_CURL_DIR/${url##*/}" "$out" && exit 0',
      '[ -n "${STUB_CURL_ZIP:-}" ] && cp "$STUB_CURL_ZIP" "$out" && exit 0',
      'exit 22',
    ]);

    const realJq = Bun.which('jq');
    if (realJq) fs.symlinkSync(realJq, path.join(stub, 'jq'));

    const { shimDir, logPath } = createBsdMvShim(base);
    const env: Record<string, string> = {
      PATH: `${shimDir}${path.delimiter}${stub}${path.delimiter}${hostPath(base, ['bun', 'node', 'curl', 'jq', 'mv'])}`,
      HOME: home,
      GSTACK_HOME: path.join(home, '.gstack-state'),
      TMPDIR: base,
      CAPY_LOG: log,
      BSD_MV_LOG: logPath,
      BUN_INSTALL: path.join(home, '.bun'),
    };
    const run = (args: string[] = [], extra: Record<string, string> = {}, cwd = home) =>
      spawnSync('bash', [path.join(root, 'bin/gstack-capy-install'), ...args], {
        cwd,
        encoding: 'utf8',
        env: { ...env, ...extra },
        timeout: 120_000,
      });
    return { base, root, home, stub, logPath, run };
  }

  test('publishes Node runtime and launch directory cleanly under BSD mv shim (both Linux and macOS)', () => {
    const f = capyFixture({ bunVersion: '1.4.2', nodeVersion: '24.21.0' });
    const project = path.join(f.base, 'proj');
    writeFile(path.join(project, 'package.json'), '{ "engines": { "bun": ">=1.4.0" } }\n');
    writeFile(
      path.join(project, '.github/workflows/ci.yml'),
      `jobs:\n  test:\n    runs-on: ${process.platform === 'darwin' ? 'macos-latest' : 'ubuntu-latest'}\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 24.18.0\n`,
    );
    expect(spawnSync('git', ['init', '-q'], { cwd: project, encoding: 'utf8', timeout: 15_000 }).status).toBe(0);

    const dist = path.join(f.base, 'dist');
    const archiveName = `node-v24.18.0-${nodeTarget()}`;
    writeScript(path.join(f.base, 'tree', archiveName, 'bin/node'), ['echo v24.18.0']);
    fs.mkdirSync(dist, { recursive: true });
    expect(
      spawnSync('tar', ['-czf', path.join(dist, `${archiveName}.tar.gz`), '-C', path.join(f.base, 'tree'), archiveName], {
        encoding: 'utf8',
        timeout: 30_000,
      }).status,
    ).toBe(0);
    const sum = sha256File(path.join(dist, `${archiveName}.tar.gz`));
    writeFile(path.join(dist, 'SHASUMS256.txt'), `${sum}  ${archiveName}.tar.gz\n`);

    const r1 = f.run(['--for', 'review'], { STUB_CURL_DIR: dist }, project);
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);
    expect(r1.stderr).not.toContain('illegal option');
    expect(r1.stderr).not.toContain('INSTALL_PREFLIGHT_FAILED');
    const launchDir = r1.stdout.match(/GSTACK_LAUNCH_PATH: (\S+)/)?.[1] ?? '';
    expect(launchDir).not.toBe('');
    const nodeStore = path.join(f.home, '.gstack-state/runtimes/node/24.18.0');
    expect(fs.realpathSync(path.join(launchDir, 'node'))).toBe(path.join(nodeStore, 'bin/node'));
    expect(fs.existsSync(path.join(nodeStore, 'pub'))).toBe(false);

    const r2 = f.run(['--for', 'review'], { STUB_CURL_DIR: dist }, project);
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(fs.readFileSync(f.logPath, 'utf8')).toContain('mv ');
  });

  test.skipIf(process.platform !== 'linux')('publishes downloaded Bun archive for fresh, symlink-to-dir, and existing store dir under BSD mv shim', () => {
    const target =
      process.arch === 'arm64'
        ? 'linux-aarch64'
        : spawnSync('bash', ['-c', 'grep -q avx2 /proc/cpuinfo && echo linux-x64 || echo linux-x64-baseline'], {
            encoding: 'utf8',
            timeout: 15_000,
          }).stdout.trim();

    const makeBunZip = (base: string, root: string) => {
      const zip = path.join(base, 'bun.zip');
      writeScript(path.join(base, `z/bun-${target}/bun`), [`echo ${BUN_DEFAULT}`]);
      expect(spawnSync('bash', ['-c', `cd "${base}/z" && zip -qr "${zip}" "bun-${target}"`], { encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
      const sha = sha256File(zip);
      const versionsPath = path.join(root, 'bin/gstack-bun-version.sh');
      const re = new RegExp(`(${BUN_DEFAULT.replace(/\./g, '\\.')}\\) case "\\$1" in[\\s\\S]*?\\s${target}\\) echo )[0-9a-f]{64}`);
      const text = fs.readFileSync(versionsPath, 'utf8');
      expect(re.test(text)).toBe(true);
      fs.writeFileSync(versionsPath, text.replace(re, `$1${sha}`));
      return zip;
    };

    const f1 = capyFixture({ bunVersion: '1.3.14' });
    const zip1 = makeBunZip(f1.base, f1.root);
    const r1 = f1.run(['--for', 'review'], { STUB_CURL_ZIP: zip1 });
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);
    const store1 = path.join(f1.home, '.gstack-state/runtimes/bun', BUN_DEFAULT);
    expect(fs.existsSync(path.join(store1, 'bun'))).toBe(true);
    expect(fs.lstatSync(path.join(store1, 'bunx')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(store1, 'pub'))).toBe(false);

    const f2 = capyFixture({ bunVersion: '1.3.14' });
    const zip2 = makeBunZip(f2.base, f2.root);
    const store2 = path.join(f2.home, '.gstack-state/runtimes/bun', BUN_DEFAULT);
    const decoyDir = path.join(f2.base, 'decoy');
    writeFile(path.join(decoyDir, 'sentinel'), 'intact');
    writeScript(path.join(store2, 'bun'), ['echo 1.3.14']);
    fs.symlinkSync(decoyDir, path.join(store2, 'bunx'));
    const r2 = f2.run(['--for', 'review'], { STUB_CURL_ZIP: zip2 });
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(fs.readlinkSync(path.join(store2, 'bunx'))).toBe('bun');
    expect(fs.existsSync(path.join(decoyDir, 'bunx'))).toBe(false);
    expect(fs.readFileSync(path.join(decoyDir, 'sentinel'), 'utf8')).toBe('intact');

    const f3 = capyFixture({ bunVersion: '1.3.14' });
    const zip3 = makeBunZip(f3.base, f3.root);
    const store3 = path.join(f3.home, '.gstack-state/runtimes/bun', BUN_DEFAULT);
    const decoy3 = path.join(f3.base, 'decoy3');
    writeFile(path.join(decoy3, 'sentinel'), 'intact');
    fs.mkdirSync(path.dirname(store3), { recursive: true });
    fs.symlinkSync(decoy3, store3);
    const r3 = f3.run(['--for', 'review'], { STUB_CURL_ZIP: zip3 });
    expect(r3.status, r3.stdout + r3.stderr).toBe(0);
    expect(fs.lstatSync(store3).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(store3, 'bun'))).toBe(true);
    expect(fs.existsSync(path.join(decoy3, 'pub'))).toBe(false);
    expect(fs.readFileSync(path.join(decoy3, 'sentinel'), 'utf8')).toBe('intact');
  });
});

describe('macOS real /bin/mv verification and CI wiring (#4981)', () => {
  test.skipIf(process.platform !== 'darwin')('real macOS /bin/mv rejects -T while gstack_launch_dir and gstack_publish_dir succeed', () => {
    const root = mkTmp('macos-real-mv-');
    writeFile(path.join(root, 'a'), 'x');
    const bad = spawnSync('/bin/mv', ['-T', path.join(root, 'a'), path.join(root, 'b')], { encoding: 'utf8', timeout: 15_000 });
    expect(bad.status).toBe(64);
    expect(bad.stderr).toContain('illegal option -- T');

    const bun = path.join(root, 'bun');
    writeScript(bun, ['echo 1.4.2']);
    const launchDir = path.join(root, 'launch');
    const stagePub = path.join(root, 'stage/pub');
    writeFile(path.join(stagePub, 'bin/node'), 'v24.18.0');
    const dstDir = path.join(root, 'store/24.18.0');
    fs.mkdirSync(path.dirname(dstDir), { recursive: true });

    const r = spawnSync(
      'bash',
      [
        '-c',
        `set -eu; . "${REPO}/bin/gstack-bun-version.sh"; . "${REPO}/bin/gstack-node-runtime.sh"; gstack_launch_dir "${launchDir}" "${bun}"; gstack_launch_dir "${launchDir}" "${bun}"; gstack_publish_dir "${stagePub}" "${dstDir}"`,
      ],
      { cwd: root, encoding: 'utf8', timeout: 30_000 },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(fs.realpathSync(path.join(launchDir, 'bun'))).toBe(bun);
    expect(fs.readFileSync(path.join(dstDir, 'bin/node'), 'utf8')).toBe('v24.18.0');
    expect(fs.existsSync(path.join(dstDir, 'pub'))).toBe(false);
  });

  // Value: protects=these regression cases run on real macOS BSD /bin/mv in CI; fails_when=macos-named-regressions drops this test file so only Linux GNU mv runs it; seam=.github/workflows/free-tests.yml; no_claim=macOS runner image version
  test('free-tests.yml macos-named-regressions names this file', () => {
    const workflow = Bun.YAML.parse(fs.readFileSync(path.join(REPO, '.github/workflows/free-tests.yml'), 'utf8')) as {
      jobs: Record<string, { 'runs-on': string; steps: Array<{ run?: string }> }>;
    };
    const mac = workflow.jobs['macos-named-regressions'];
    expect(mac['runs-on']).toMatch(/^macos-/);
    expect(mac.steps.map(step => String(step.run ?? '')).join('\n')).toContain(
      'test/regression-issue4981-bsd-mv-publish.test.ts',
    );
  });
});
