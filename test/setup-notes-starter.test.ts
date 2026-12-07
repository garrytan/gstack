/**
 * Tests for the 10-line Owner Card and plain notes/ starter scaffold
 * (bin/gstack-notes-init and ./setup integration).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { canRevokeWrites } from './helpers/fs-caps';
import { cleanupFixtures, cleanupSeed, makeFixture, makeSource, runSetup } from './helpers/install-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const NOTES_INIT = path.join(ROOT, 'bin', 'gstack-notes-init');
const SETUP_SCRIPT = path.join(ROOT, 'setup');

const tempDirs: string[] = [];
function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanupFixtures();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});
afterAll(cleanupSeed);

function runNotesInit(args: string[], env: Record<string, string | undefined> = {}) {
  const cleanEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '',
  };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  return spawnSync('bash', [NOTES_INIT, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    env: cleanEnv,
  });
}

describe.skipIf(process.platform === 'win32')('bin/gstack-notes-init', () => {
  test('--print-owner-card outputs the exact 10-line Owner Card template without writing files', () => {
    const state = mkTemp('gstack-notes-print-');
    const r = runNotesInit(['--print-owner-card'], { HOME: state, GSTACK_HOME: path.join(state, 'state') });
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.replace(/\n$/, '').split('\n');
    expect(lines).toHaveLength(10);
    expect(lines[0]).toBe('# Owner: <Your Name>');
    expect(r.stdout).toContain('- Name: <Your Name> (nickname <Nickname>)');
    expect(r.stdout).toContain('- Email: <primary@example.com>; send-as alias <alias@example.com>');
    expect(r.stdout).toContain('- Phones:');
    expect(r.stdout).toContain('- GitHub:');
    expect(r.stdout).toContain('Slack:');
    expect(r.stdout).toContain('Telegram:');
    expect(r.stdout).toContain('Discord:');
    expect(r.stdout).toContain('Signal:');
    expect(r.stdout).toContain('iMessage:');
    expect(r.stdout).toContain('WhatsApp name:');
    expect(r.stdout).toContain('Teams:');
    expect(lines[9]).toBe(
      'This is the person you work for. Facts they state about themselves belong on their page (~/.gstack/notes/people/<your-slug>.md).',
    );
    expect(fs.existsSync(path.join(state, 'state'))).toBe(false);
  });

  test('--print-snippet prints host-specific cross-session memory instructions without writing files', () => {
    const state = mkTemp('gstack-notes-snippet-');
    const env = { HOME: state, GSTACK_HOME: path.join(state, 'state') };

    const claude = runNotesInit(['--print-snippet', 'claude'], env);
    expect(claude.status, claude.stderr).toBe(0);
    expect(claude.stdout).toContain('CLAUDE.md at the root of this project and in files under notes/');
    expect(claude.stdout).toContain('decisions, approaches that failed and why, promises you made, open work');

    const codex = runNotesInit(['--print-snippet=codex'], env);
    expect(codex.status, codex.stderr).toBe(0);
    expect(codex.stdout).toContain('AGENTS.md at the root of this project and in files under notes/');

    const both = runNotesInit(['--print-snippet'], env);
    expect(both.status, both.stderr).toBe(0);
    expect(both.stdout).toContain('CLAUDE.md (or AGENTS.md) at the root of this project and in files under notes/');

    const invalid = runNotesInit(['--print-snippet', 'unknown'], env);
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain('unknown snippet host');
    expect(fs.existsSync(path.join(state, 'state'))).toBe(false);
  });

  test('creates state-root owner.md and notes/README.md with owner-only permissions (umask 077)', () => {
    const tmp = mkTemp('gstack-notes-user-');
    const stateRoot = path.join(tmp, 'state');

    const beforeStatus = runNotesInit(['--status'], { HOME: tmp, GSTACK_HOME: stateRoot });
    expect(beforeStatus.status, beforeStatus.stderr).toBe(0);
    expect(beforeStatus.stdout).toContain(`owner_card: ${stateRoot}/owner.md (missing)`);
    expect(beforeStatus.stdout).toContain(`user_notes: ${stateRoot}/notes (missing)`);
    expect(fs.existsSync(stateRoot)).toBe(false);

    const init = runNotesInit([], { HOME: tmp, GSTACK_HOME: stateRoot });
    expect(init.status, init.stderr).toBe(0);
    expect(init.stdout).toContain(`Created: ${stateRoot}/owner.md`);
    expect(init.stdout).toContain(`Created: ${stateRoot}/notes/README.md`);

    const ownerPath = path.join(stateRoot, 'owner.md');
    const notesDir = path.join(stateRoot, 'notes');
    const readmePath = path.join(notesDir, 'README.md');

    const ownerContent = fs.readFileSync(ownerPath, 'utf8');
    expect(ownerContent.replace(/\n$/, '').split('\n')).toHaveLength(10);
    expect(fs.readFileSync(readmePath, 'utf8')).toContain('# Project Notes');
    expect(fs.readFileSync(readmePath, 'utf8')).toContain('~/.claude/CLAUDE.md');
    expect(fs.readFileSync(readmePath, 'utf8')).toContain('~/.codex/AGENTS.md');

    expect(fs.statSync(ownerPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(readmePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(notesDir).mode & 0o777).toBe(0o700);

    const afterStatus = runNotesInit(['--status'], { HOME: tmp, GSTACK_HOME: stateRoot });
    expect(afterStatus.status, afterStatus.stderr).toBe(0);
    expect(afterStatus.stdout).toContain(`owner_card: ${stateRoot}/owner.md (present)`);
    expect(afterStatus.stdout).toContain(`user_notes: ${stateRoot}/notes (present)`);
  });

  test('is strictly idempotent and never overwrites or modifies existing owner.md or notes/', () => {
    const tmp = mkTemp('gstack-notes-idem-');
    const stateRoot = path.join(tmp, 'state');
    const projectDir = path.join(tmp, 'my-project');
    fs.mkdirSync(path.join(stateRoot, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(projectDir, 'notes'), { recursive: true });

    const customOwner = '# Owner: Alex Rivera\n\n- Name: Alex Rivera\n';
    const customUserNote = '# Existing user note\nkeep me verbatim\n';
    const customProjectNote = '# Decisions\nDo not retry legacy parser.\n';
    fs.writeFileSync(path.join(stateRoot, 'owner.md'), customOwner);
    fs.writeFileSync(path.join(stateRoot, 'notes', 'custom.md'), customUserNote);
    fs.writeFileSync(path.join(projectDir, 'notes', 'decisions.md'), customProjectNote);

    const r1 = runNotesInit(['--project', projectDir], { HOME: tmp, GSTACK_HOME: stateRoot });
    expect(r1.status, r1.stderr).toBe(0);
    expect(r1.stdout).toContain(`Kept existing: ${stateRoot}/owner.md`);
    expect(r1.stdout).toContain(`Kept existing: ${stateRoot}/notes`);
    expect(r1.stdout).toContain(`Kept existing: ${projectDir}/notes`);

    // Existing owner.md and notes/ directories are byte-for-byte untouched; no README.md injected.
    expect(fs.readFileSync(path.join(stateRoot, 'owner.md'), 'utf8')).toBe(customOwner);
    expect(fs.readdirSync(path.join(stateRoot, 'notes'))).toEqual(['custom.md']);
    expect(fs.readFileSync(path.join(stateRoot, 'notes', 'custom.md'), 'utf8')).toBe(customUserNote);
    expect(fs.readdirSync(path.join(projectDir, 'notes'))).toEqual(['decisions.md']);
    expect(fs.readFileSync(path.join(projectDir, 'notes', 'decisions.md'), 'utf8')).toBe(customProjectNote);
  });

  test('never follows or clobbers dangling or live symlinks at owner.md or notes', () => {
    const tmp = mkTemp('gstack-notes-symlink-');
    const stateRoot = path.join(tmp, 'state');
    const outsideOwner = path.join(tmp, 'outside-owner.md');
    const outsideNotes = path.join(tmp, 'outside-notes');
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.symlinkSync(outsideOwner, path.join(stateRoot, 'owner.md'));
    fs.symlinkSync(outsideNotes, path.join(stateRoot, 'notes'));

    const r = runNotesInit([], { HOME: tmp, GSTACK_HOME: stateRoot });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(outsideOwner)).toBe(false);
    expect(fs.existsSync(outsideNotes)).toBe(false);
    expect(fs.lstatSync(path.join(stateRoot, 'owner.md')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(stateRoot, 'notes')).isSymbolicLink()).toBe(true);
  });

  test('rejects nonexistent --project directory before writing any state files', () => {
    const tmp = mkTemp('gstack-notes-missing-proj-');
    const stateRoot = path.join(tmp, 'state');
    const missing = path.join(tmp, 'does-not-exist');

    const r = runNotesInit(['--project', missing], { HOME: tmp, GSTACK_HOME: stateRoot });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('project directory does not exist');
    expect(fs.existsSync(stateRoot)).toBe(false);
  });

  test('refuses explicit --project when <dir>/notes is a regular file without modifying it or printing success snippet', () => {
    const tmp = mkTemp('gstack-notes-file-conflict-');
    const stateRoot = path.join(tmp, 'state');
    const projectDir = path.join(tmp, 'my-repo');
    fs.mkdirSync(projectDir, { recursive: true });
    const conflictFile = path.join(projectDir, 'notes');
    fs.writeFileSync(conflictFile, 'pre-existing regular file\n');

    const r = runNotesInit(['--project', projectDir], { HOME: tmp, GSTACK_HOME: stateRoot });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('exists and is not a directory');
    expect(r.stdout).not.toContain('CLAUDE.md');
    expect(fs.readFileSync(conflictFile, 'utf8')).toBe('pre-existing regular file\n');
  });

  test('rejects unknown flags cleanly with exit 2 and writes nothing', () => {
    const tmp = mkTemp('gstack-notes-bad-flag-');
    const stateRoot = path.join(tmp, 'state');
    const r = runNotesInit(['--unknown-flag'], { HOME: tmp, GSTACK_HOME: stateRoot });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('unknown option');
    expect(fs.existsSync(stateRoot)).toBe(false);
  });

  test.skipIf(!canRevokeWrites())('propagates write failure and leaves zero partial files or leftover temp files', () => {
    const tmp = mkTemp('gstack-notes-ro-');
    const stateRoot = path.join(tmp, 'ro-state');
    const roProj = path.join(tmp, 'ro-proj');
    fs.mkdirSync(stateRoot, { mode: 0o500 });
    fs.mkdirSync(roProj, { mode: 0o500 });
    try {
      const r = runNotesInit([], { HOME: tmp, GSTACK_HOME: stateRoot });
      expect(r.status).not.toBe(0);
      expect(fs.existsSync(path.join(stateRoot, 'owner.md'))).toBe(false);
      expect(fs.readdirSync(stateRoot)).toEqual([]);

      const writableState = path.join(tmp, 'ok-state');
      const rProj = runNotesInit(['--project', roProj], { HOME: tmp, GSTACK_HOME: writableState });
      expect(rProj.status).not.toBe(0);
      expect(fs.existsSync(path.join(roProj, 'notes'))).toBe(false);
    } finally {
      fs.chmodSync(stateRoot, 0o700);
      fs.chmodSync(roProj, 0o700);
    }
  });

  test('stages cleanly with explicit 0600 mode and leaves no leftover temp files', () => {
    const tmp = mkTemp('gstack-notes-stage-');
    const stateRoot = path.join(tmp, 'state');
    const r = runNotesInit([], { HOME: tmp, GSTACK_HOME: stateRoot });
    expect(r.status, r.stderr).toBe(0);
    const entries = fs.readdirSync(stateRoot).sort();
    expect(entries).toEqual(['notes', 'owner.md']);
    expect(fs.readdirSync(path.join(stateRoot, 'notes'))).toEqual(['README.md']);
    expect(fs.statSync(path.join(stateRoot, 'owner.md')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(stateRoot, 'notes', 'README.md')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(stateRoot, 'notes')).mode & 0o777).toBe(0o700);
  });
});

describe.skipIf(process.platform === 'win32')('./setup --init-notes and default setup integration', () => {
  test('./setup --help documents --init-notes and typo suggests --init-notes', () => {
    const help = spawnSync('bash', [SETUP_SCRIPT, '--help'], { encoding: 'utf8', timeout: 10_000 });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--init-notes <dir>');

    const typo = spawnSync('bash', [SETUP_SCRIPT, '--init-note', '/tmp'], { encoding: 'utf8', timeout: 10_000 });
    expect(typo.status).toBe(2);
    expect(typo.stderr).toContain('Unknown option: --init-note — nothing was installed or changed.');
    expect(typo.stderr).toContain('Did you mean: ./setup --init-notes /tmp');
  });

  test('./setup --init-notes <dir> short-circuits before bun preflight and scaffolds cleanly', () => {
    const tmp = mkTemp('setup-init-notes-fast-');
    const stateRoot = path.join(tmp, 'state');
    const projectDir = path.join(tmp, 'app-repo');
    const startup = path.join(tmp, 'no-bun.bash');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      startup,
      `command() { echo 'unexpected bun preflight' >&2; return 97; }\n`,
    );

    const r = spawnSync('bash', [SETUP_SCRIPT, '--init-notes', projectDir], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, HOME: tmp, GSTACK_HOME: stateRoot, BASH_ENV: startup },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(path.join(stateRoot, 'owner.md'))).toBe(true);
    expect(fs.existsSync(path.join(stateRoot, 'notes', 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'notes', 'README.md'))).toBe(true);
    expect(r.stdout).toContain('CLAUDE.md');
    expect(r.stdout).toContain('AGENTS.md');
    // Never edits user global CLAUDE.md / AGENTS.md or project CLAUDE.md / AGENTS.md.
    expect(fs.existsSync(path.join(tmp, '.claude', 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, '.codex', 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, 'AGENTS.md'))).toBe(false);
  });

  test('./setup --init-notes rejects missing value or nonexistent directory before writing anything', () => {
    const tmp = mkTemp('setup-init-notes-bad-');
    const stateRoot = path.join(tmp, 'state');

    const missingArg = spawnSync('bash', [SETUP_SCRIPT, '--init-notes'], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, HOME: tmp, GSTACK_HOME: stateRoot },
    });
    expect(missingArg.status).toBe(1);
    expect(missingArg.stderr).toContain('Missing value for --init-notes');

    const badDir = spawnSync('bash', [SETUP_SCRIPT, '--init-notes', path.join(tmp, 'nope')], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, HOME: tmp, GSTACK_HOME: stateRoot },
    });
    expect(badDir.status).toBe(1);
    expect(badDir.stderr).toContain('nothing was installed or changed');
    expect(fs.existsSync(stateRoot)).toBe(false);

    const projDir = path.join(tmp, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    for (const host of ['slate', 'gbrain']) {
      const infoHost = spawnSync('bash', [SETUP_SCRIPT, '--host', host, '--init-notes', projDir], {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, HOME: tmp, GSTACK_HOME: stateRoot },
      });
      expect(infoHost.status).toBe(1);
      expect(infoHost.stderr).toContain('--init-notes cannot be combined');
      expect(fs.existsSync(path.join(projDir, 'notes'))).toBe(false);
    }
  });

  test('./setup --refresh-registered --init-notes <dir> still initializes project notes', () => {
    const f = makeFixture();
    const src = makeSource(f, path.join(f.home, '.claude/skills/gstack'));
    const proj = path.join(f.dir, 'my-app');
    fs.mkdirSync(proj, { recursive: true });
    expect(runSetup(f, path.join(src, 'setup'), ['--host', 'claude']).status).toBe(0);

    const r = runSetup(f, path.join(src, 'setup'), ['--refresh-registered', '--init-notes', proj]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(path.join(proj, 'notes', 'README.md'))).toBe(true);
  }, 60_000);

  test('bare ./setup creates owner.md + notes/ under state root without polluting repo root or CLAUDE.md', () => {
    const f = makeFixture();
    const src = makeSource(f, path.join(f.home, '.claude/skills/gstack'));
    const r1 = runSetup(f, path.join(src, 'setup'), ['--host', 'claude']);
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);

    const ownerFile = path.join(f.home, '.gstack', 'owner.md');
    const userNotesReadme = path.join(f.home, '.gstack', 'notes', 'README.md');
    expect(fs.existsSync(ownerFile)).toBe(true);
    expect(fs.existsSync(userNotesReadme)).toBe(true);
    expect(fs.readFileSync(ownerFile, 'utf8').replace(/\n$/, '').split('\n')).toHaveLength(10);
    expect(fs.statSync(ownerFile).mode & 0o777).toBe(0o600);

    // Zero unintended writes to repo checkout root or user CLAUDE.md / AGENTS.md.
    expect(fs.existsSync(path.join(src, 'notes'))).toBe(false);
    expect(fs.existsSync(path.join(src, 'owner.md'))).toBe(false);
    expect(fs.existsSync(path.join(f.home, '.claude', 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(f.home, '.codex', 'AGENTS.md'))).toBe(false);

    // Re-running ./setup preserves customized owner.md verbatim and stays silent about starter notes.
    const customOwner = '# Owner: Jordan Lee\n\n- Name: Jordan Lee\n';
    fs.writeFileSync(ownerFile, customOwner);
    const r2 = runSetup(f, path.join(src, 'setup'), ['--host', 'claude']);
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(fs.readFileSync(ownerFile, 'utf8')).toBe(customOwner);
    expect(r2.stdout).not.toContain('Starter notes ready:');
  }, 60_000);
});
