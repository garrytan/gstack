/**
 * find-browse — locate the gstack browse binary.
 *
 * Compiled to browse/dist/find-browse (standalone binary, no bun runtime needed).
 * Outputs the absolute path to the browse binary on stdout, or exits 1 if not found.
 */

import { accessSync, constants, existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import { resolveStateRoot } from '../../lib/state-root';

// ─── Binary Discovery ───────────────────────────────────────────

function getGitRoot(): string | null {
  try {
    const proc = Bun.spawnSync(['git', 'rev-parse', '--show-toplevel'], {
    windowsHide: true,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (proc.exitCode !== 0) return null;
    return proc.stdout.toString().trim();
  } catch {
    return null;
  }
}

// Probe a path for executability. accessSync(X_OK) checks the executable
// bit on Linux/macOS and degrades to an existence check on Windows (no
// true execute bit). Mirrors lib/aside-render.ts executable() /
// make-pdf/src/pdftotext.ts.
function isExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Resolve a bare binary path to the actual file on disk. On Windows, `bun
// build --compile` appends `.exe` to the output filename, so `browse` on
// disk is actually `browse.exe`. After a bare-path probe, try the Windows
// extensions. Linux/macOS behavior is unchanged. Mirrors the helper in
// lib/aside-render.ts (executable) and make-pdf/src/pdftotext.ts.
function findExecutable(base: string): string | null {
  if (isExecutable(base)) return base;
  if (process.platform === 'win32') {
    for (const ext of ['.exe', '.cmd', '.bat']) {
      const withExt = base + ext;
      if (isExecutable(withExt)) return withExt;
    }
  }
  return null;
}

/** Setup's list of installs (bin/gstack-install-registry.sh) names one for all projects, whichever host it is for. */
function hasGlobalInstall(): boolean {
  try {
    return readFileSync(join(resolveStateRoot(), 'installs.tsv'), 'utf8').split('\n')
      .some(row => !row.startsWith('#') && row.split('\t')[1] === 'global');
  } catch {
    return false;
  }
}

export function locateBinary(): string | null {
  const root = getGitRoot();
  const home = homedir();
  const markers = ['.codex', '.agents', '.claude'];

  // The user's own install wins; a repository's copy runs only without one. An
  // install that lacks the binary needs a rebuild, not another copy.
  for (const m of markers) {
    const global = join(home, m, 'skills', 'gstack', 'browse', 'dist', 'browse');
    const found = findExecutable(global);
    if (found) return found;
  }

  const ownInstall = markers.some(m => existsSync(join(home, m, 'skills', 'gstack'))) || hasGlobalInstall();
  if (root && !ownInstall) {
    for (const m of markers) {
      const local = join(root, m, 'skills', 'gstack', 'browse', 'dist', 'browse');
      const found = findExecutable(local);
      if (found) return found;
    }

    // Source-checkout fallback (no installed skill layout — the binary
    // lives directly at <repo>/browse/dist/browse[.exe]). Hit by:
    // - gstack repo dev workflow before `./setup` runs
    // - the windows-setup-e2e.yml CI workflow which builds binaries
    //   in place but never installs them under a marker dir
    // - make-pdf consumers running from a sibling source checkout
    const sourceCheckout = join(root, 'browse', 'dist', 'browse');
    const sourceFound = findExecutable(sourceCheckout);
    if (sourceFound) return sourceFound;
  }

  return null;
}

// ─── Main ───────────────────────────────────────────────────────

function main() {
  // setup's and gstack-doctor's launch probe (#2595): no git, no discovery.
  if (process.argv[2] === '--version') {
    let version = 'unknown';
    try { version = readFileSync(join(dirname(process.execPath), '.version'), 'utf8').trim() || version; } catch {}
    console.log(version);
    process.exit(0);
  }
  const bin = locateBinary();
  if (!bin) {
    process.stderr.write('ERROR: browse binary not found. Run: cd <skill-dir> && ./setup\n');
    process.exit(1);
  }

  console.log(bin);
}

// Only run main() when this module is the entry point. Without this guard,
// any test that imports `locateBinary` from this file would have main() fire
// at module-load time, calling process.exit(1) when no compiled binary
// exists — killing the test process before any test runs. Surfaced on the
// windows-free-tests CI lane where the runner has no compiled browse
// binary (intentional — that lane only builds server-node.mjs).
if (import.meta.main) {
  main();
}
