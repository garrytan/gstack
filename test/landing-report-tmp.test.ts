/**
 * Regression test for /landing-report temporary file handling (rebuilds #5044).
 *
 * Step 3 previously redirected gstack-next-version output into fixed global
 * filenames (/tmp/landing-$LEVEL.json), letting concurrent worktree runs
 * silently overwrite each other and exposing shared machines to /tmp symlink
 * clobbering.
 *
 * These tests extract and run the real Step 3 bash snippet from generated
 * landing-report/SKILL.md under isolated HOME and TMPDIR directories.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const TMPL_PATH = path.join(ROOT, 'landing-report', 'SKILL.md.tmpl');
const SKILL_PATH = path.join(ROOT, 'landing-report', 'SKILL.md');
const LEVELS = ['micro', 'patch', 'minor', 'major'] as const;

const tempRoots: string[] = [];

function restoreWritable(target: string): void {
  if (process.platform === 'win32' || !fs.existsSync(target)) return;
  try {
    const st = fs.lstatSync(target);
    if (st.isDirectory()) {
      fs.chmodSync(target, 0o700);
      for (const entry of fs.readdirSync(target)) {
        restoreWritable(path.join(target, entry));
      }
    }
  } catch {
    // Best-effort cleanup helper.
  }
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      restoreWritable(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function extractSection(markdown: string, heading: string): string {
  const start = markdown.indexOf(heading);
  if (start === -1) throw new Error(`Missing heading: ${heading}`);
  const rest = markdown.slice(start + heading.length);
  const nextHeading = rest.search(/\n##\s+/);
  return nextHeading === -1 ? rest : rest.slice(0, nextHeading);
}

function extractStep3Bash(markdown: string): string {
  const step3 = extractSection(markdown, '## Step 3: Query the queue');
  const match = step3.match(/```bash\r?\n([\s\S]*?)\r?\n```/);
  if (!match) throw new Error('Missing bash code block in Step 3 of landing-report/SKILL.md');
  return match[1];
}

function createSandbox(): { root: string; home: string; tmpDir: string; markerPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-landing-report-test-'));
  tempRoots.push(root);
  const home = path.join(root, 'home');
  const tmpDir = path.join(root, 'tmp');
  const binDir = path.join(home, '.claude', 'skills', 'gstack', 'bin');
  const markerPath = path.join(root, 'stub-invoked.marker');

  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  // Stub gstack-next-version invoked by Step 3 via `bun run ~/.claude/skills/gstack/bin/gstack-next-version`.
  // Plain JS (no TS syntax) because the target filename has no .ts extension.
  const stubScript = `
import * as fs from 'node:fs';

const marker = process.env.GSTACK_TEST_MARKER;
if (marker) fs.appendFileSync(marker, 'called\\n');

if (process.env.GSTACK_TEST_FAIL_PATCH_WRITE && process.env.TMPDIR) {
  for (const name of fs.readdirSync(process.env.TMPDIR)) {
    if (name.startsWith('gstack-landing.')) {
      const dir = process.env.TMPDIR + '/' + name;
      const patchFile = dir + '/patch.json';
      fs.writeFileSync(patchFile, '', 'utf-8');
      fs.chmodSync(patchFile, 0o444);
      if (process.env.GSTACK_TEST_FAIL_PATCH_WRITE === 'with-extra') {
        fs.writeFileSync(dir + '/keep.txt', 'preserve-me', 'utf-8');
      }
    }
  }
  process.exit(0);
}

if (process.env.GSTACK_TEST_STUB_FAIL === '1') {
  process.exit(1);
}

const delayMs = Number(process.env.GSTACK_TEST_DELAY_MS ?? '0');
if (delayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

const args = process.argv.slice(2);
const flag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : '';
};

console.log(JSON.stringify({
  run: process.env.GSTACK_TEST_RUN_TAG ?? '',
  base: flag('--base'),
  bump: flag('--bump'),
  current_version: flag('--current-version'),
}));
`;
  fs.writeFileSync(path.join(binDir, 'gstack-next-version'), stubScript, 'utf-8');

  return { root, home, tmpDir, markerPath };
}

function buildStep3Env(
  sandbox: { home: string; tmpDir: string; markerPath: string },
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: sandbox.home,
    TMPDIR: sandbox.tmpDir,
    BASE_BRANCH: 'main',
    BASE_VERSION: '1.2.3.0',
    GSTACK_TEST_MARKER: sandbox.markerPath,
    ...extra,
  };
}

function parseLandingDir(stdout: string): string {
  const match = stdout.match(/^LANDING_DIR:\s*(.+)\r?$/m);
  if (!match) throw new Error(`Expected LANDING_DIR line in stdout, got: ${JSON.stringify(stdout)}`);
  return match[1].trim();
}

function runStep3Async(
  snippet: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-c', snippet], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Step 3 bash snippet timed out'));
    }, 15_000);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe('/landing-report private per-run temporary directory', () => {
  test('template and generated SKILL.md do not use fixed /tmp/landing-* paths and Step 4 reads LANDING_DIR', () => {
    const tmpl = fs.readFileSync(TMPL_PATH, 'utf-8');
    const skill = fs.readFileSync(SKILL_PATH, 'utf-8');

    expect(tmpl).not.toContain('/tmp/landing-');
    expect(skill).not.toContain('/tmp/landing-');
    expect(tmpl).toContain('LANDING_DIR=$(mktemp -d "${TMPDIR:-/tmp}/gstack-landing.XXXXXX") || exit 1');
    expect(skill).toContain('LANDING_DIR=$(mktemp -d "${TMPDIR:-/tmp}/gstack-landing.XXXXXX") || exit 1');

    expect(tmpl).not.toContain('rm -r');
    expect(skill).not.toContain('rm -r');

    const step4 = extractSection(skill, '## Step 4: Render the dashboard');
    expect(step4).toContain('LANDING_DIR');
    expect(step4).toContain('case "$DIR" in */gstack-landing.??????) ;; *) exit 1 ;; esac');
    expect(step4).toContain('[ -d "$DIR" ] && [ ! -L "$DIR" ] && [ -O "$DIR" ]');
    expect(step4).toContain('rmdir -- "${DIR:?}"');
    expect(step4).toContain('could not write private temp dir');
    expect(step4).toContain('temp dir failed ownership check');
    for (const level of LEVELS) {
      expect(step4).toContain(`${level}.json`);
    }
  });

  test('sequential runs create distinct 0700 per-run dirs with isolated JSON outputs', () => {
    const snippet = extractStep3Bash(fs.readFileSync(SKILL_PATH, 'utf-8'));
    const sandbox = createSandbox();

    const first = spawnSync('bash', ['-c', snippet], {
      env: buildStep3Env(sandbox, { GSTACK_TEST_RUN_TAG: 'seq-1' }),
      encoding: 'utf-8',
      timeout: 15_000,
    });
    const second = spawnSync('bash', ['-c', snippet], {
      env: buildStep3Env(sandbox, { GSTACK_TEST_RUN_TAG: 'seq-2' }),
      encoding: 'utf-8',
      timeout: 15_000,
    });

    expect(first.status).toBe(0);
    expect(second.status).toBe(0);

    const dir1 = parseLandingDir(first.stdout);
    const dir2 = parseLandingDir(second.stdout);
    expect(dir1).not.toBe(dir2);

    const canonicalTmp = fs.realpathSync(sandbox.tmpDir);
    for (const [dir, tag] of [[dir1, 'seq-1'], [dir2, 'seq-2']] as const) {
      expect(fs.realpathSync(path.dirname(dir))).toBe(canonicalTmp);
      if (process.platform !== 'win32') {
        expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      }
      for (const level of LEVELS) {
        const data = JSON.parse(fs.readFileSync(path.join(dir, `${level}.json`), 'utf-8'));
        expect(data).toEqual({
          run: tag,
          base: 'main',
          bump: level,
          current_version: '1.2.3.0',
        });
      }
    }
  });

  test('concurrent runs create fresh non-symlink 0700 dirs and isolated files', async () => {
    const snippet = extractStep3Bash(fs.readFileSync(SKILL_PATH, 'utf-8'));
    const sandbox = createSandbox();

    const victimPath = path.join(sandbox.tmpDir, 'victim.txt');
    fs.writeFileSync(victimPath, 'untouched', 'utf-8');
    if (process.platform !== 'win32') {
      fs.symlinkSync(victimPath, path.join(sandbox.tmpDir, 'gstack-landing.decoy0'));
    }

    const [runA, runB] = await Promise.all([
      runStep3Async(snippet, buildStep3Env(sandbox, { GSTACK_TEST_RUN_TAG: 'conc-a', GSTACK_TEST_DELAY_MS: '40' })),
      runStep3Async(snippet, buildStep3Env(sandbox, { GSTACK_TEST_RUN_TAG: 'conc-b', GSTACK_TEST_DELAY_MS: '40' })),
    ]);

    expect(runA.status).toBe(0);
    expect(runB.status).toBe(0);

    const dirA = parseLandingDir(runA.stdout);
    const dirB = parseLandingDir(runB.stdout);
    expect(dirA).not.toBe(dirB);
    expect(fs.readFileSync(victimPath, 'utf-8')).toBe('untouched');

    const canonicalTmp = fs.realpathSync(sandbox.tmpDir);
    for (const [dir, tag] of [[dirA, 'conc-a'], [dirB, 'conc-b']] as const) {
      expect(fs.realpathSync(path.dirname(dir))).toBe(canonicalTmp);
      expect(path.basename(dir)).toMatch(/^gstack-landing\./);
      const dirStat = fs.lstatSync(dir);
      expect(dirStat.isSymbolicLink()).toBe(false);
      expect(dirStat.isDirectory()).toBe(true);
      if (process.platform !== 'win32') {
        expect(dirStat.mode & 0o777).toBe(0o700);
      }
      for (const level of LEVELS) {
        const filePath = path.join(dir, `${level}.json`);
        const fileStat = fs.lstatSync(filePath);
        expect(fileStat.isSymbolicLink()).toBe(false);
        expect(fileStat.isFile()).toBe(true);
        const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        expect(data.run).toBe(tag);
        expect(data.bump).toBe(level);
      }
    }
  });

  test('fails closed when mktemp -d cannot create a directory', () => {
    const snippet = extractStep3Bash(fs.readFileSync(SKILL_PATH, 'utf-8'));
    const sandbox = createSandbox();
    const missingTmp = path.join(sandbox.root, 'nonexistent-tmp-dir');

    const res = spawnSync('bash', ['-c', snippet], {
      env: buildStep3Env(sandbox, { TMPDIR: missingTmp }),
      encoding: 'utf-8',
      timeout: 15_000,
    });

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('LANDING_DIR:');
    expect(fs.existsSync(sandbox.markerPath)).toBe(false);
  });

  test('handles TMPDIR paths containing spaces without word splitting', () => {
    const snippet = extractStep3Bash(fs.readFileSync(SKILL_PATH, 'utf-8'));
    const sandbox = createSandbox();
    const spacedTmp = path.join(sandbox.root, 'tmp with spaces');
    fs.mkdirSync(spacedTmp, { recursive: true });

    const res = spawnSync('bash', ['-c', snippet], {
      env: buildStep3Env(sandbox, { TMPDIR: spacedTmp, GSTACK_TEST_RUN_TAG: 'spaced' }),
      encoding: 'utf-8',
      timeout: 15_000,
    });

    expect(res.status).toBe(0);
    const dir = parseLandingDir(res.stdout);
    expect(fs.realpathSync(path.dirname(dir))).toBe(fs.realpathSync(spacedTmp));
    expect(path.basename(dir)).toMatch(/^gstack-landing\./);
    if (process.platform !== 'win32') {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
    for (const level of LEVELS) {
      const data = JSON.parse(fs.readFileSync(path.join(dir, `${level}.json`), 'utf-8'));
      expect(data.run).toBe('spaced');
      expect(data.bump).toBe(level);
    }
  });

  const skipNonRootPosix = process.platform === 'win32' || process.getuid?.() === 0;

  test.skipIf(skipNonRootPosix)('fails closed and cleans up private dir when a level write and fallback both fail', () => {
    const snippet = extractStep3Bash(fs.readFileSync(SKILL_PATH, 'utf-8'));
    const sandbox = createSandbox();

    const res = spawnSync('bash', ['-c', snippet], {
      env: buildStep3Env(sandbox, { GSTACK_TEST_FAIL_PATCH_WRITE: 'clean' }),
      encoding: 'utf-8',
      timeout: 15_000,
    });

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('LANDING_DIR:');
    expect(fs.readdirSync(sandbox.tmpDir).filter((n) => n.startsWith('gstack-landing.'))).toEqual([]);
  });

  test.skipIf(skipNonRootPosix)('fail-closed cleanup uses rmdir so unexpected files are preserved and reported on stderr', () => {
    const snippet = extractStep3Bash(fs.readFileSync(SKILL_PATH, 'utf-8'));
    const sandbox = createSandbox();

    const res = spawnSync('bash', ['-c', snippet], {
      env: buildStep3Env(sandbox, { GSTACK_TEST_FAIL_PATCH_WRITE: 'with-extra' }),
      encoding: 'utf-8',
      timeout: 15_000,
    });

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('LANDING_DIR:');
    expect(res.stderr).toContain('landing-report: cleanup left ');

    const remaining = fs.readdirSync(sandbox.tmpDir).filter((n) => n.startsWith('gstack-landing.'));
    expect(remaining.length).toBe(1);
    expect(fs.readFileSync(path.join(sandbox.tmpDir, remaining[0], 'keep.txt'), 'utf-8')).toBe('preserve-me');
  });

  test('offline fallback writes to private LANDING_DIR when gstack-next-version fails', () => {
    const snippet = extractStep3Bash(fs.readFileSync(SKILL_PATH, 'utf-8'));
    const sandbox = createSandbox();

    const res = spawnSync('bash', ['-c', snippet], {
      env: buildStep3Env(sandbox, { GSTACK_TEST_STUB_FAIL: '1' }),
      encoding: 'utf-8',
      timeout: 15_000,
    });

    expect(res.status).toBe(0);
    const dir = parseLandingDir(res.stdout);
    if (process.platform !== 'win32') {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
    for (const level of LEVELS) {
      const data = JSON.parse(fs.readFileSync(path.join(dir, `${level}.json`), 'utf-8'));
      expect(data).toEqual({ offline: true });
    }
  });
});
