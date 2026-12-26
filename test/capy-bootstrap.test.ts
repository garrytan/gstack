/**
 * Tests for capy/bootstrap.sh — the one-shot idempotent Capy Drive installer
 * and AGENTS.md bootstrapper ("load gstack").
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readPreferencesFile } from '../lib/agent-model';

const REPO = path.resolve(import.meta.dir, '..');
const BOOTSTRAP = path.join(REPO, 'capy/bootstrap.sh');
const MARKER_START = '<!-- gstack-capy-bootstrap:start -->';
const MARKER_END = '<!-- gstack-capy-bootstrap:end -->';
/** What the block said until December 2026. */
const OLD_BODY = `## gstack (Software Factory)

At the start of each session on a Capy cloud machine, load the \`gstack\` skill and run its installation check (\`bash scripts/install.sh --check\`, resolved relative to the \`gstack\` skill's \`SKILL.md\`) before starting work. If the check fails, follow the skill's session-start steps; treat a session with no \`gstack: ok\` line from this machine as having no gstack and run no gstack workflow. Repeat this check on each separate task machine.

Read \`factory.md\` once per session for the Software Factory workflow rules (plan new functionality with \`/autoplan\` including a zero-LLM baseline check, run \`/gstack-ship\` to a verified receipt before calling a PR ready, use a different provider model family for outside-voice reviews and eval judges, and keep plain Markdown \`notes/\` + your 10-line Owner Card up to date).

- **Merge policy (safe default):** Never merge a pull request without the user's explicit approval in the conversation. Stop at a verified \`READY\` PR and wait for the user's word.
- **Work autonomously, ask plainly:** Keep working on scoped tasks without asking whether to continue; stop only for a product decision, spend over your stated cap (or before starting paid cloud resources or paid evals when no cap is set), access, or credentials. Never rotate keys automatically or expose secrets.`;

const temps: string[] = [];

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runBootstrap(
  args: string[],
  opts: { script?: string; home?: string; env?: Record<string, string | undefined>; cwd?: string } = {},
): RunResult {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('GSTACK_CAPY_')) env[k] = v;
  }
  if (opts.home) env.HOME = opts.home;
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const r = spawnSync('bash', [opts.script ?? BOOTSTRAP, ...args], {
    cwd: opts.cwd ?? REPO,
    encoding: 'utf8',
    env,
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * Copy capy/bootstrap.sh and capy/skill/gstack/ into a standalone temp tree
 * with a custom stub scripts/install.sh so check/install fallback paths can be
 * exercised deterministically offline.
 */
function makeStubBootstrapTree(stubInstallSh: string): string {
  const tree = mkTemp('gstack-capy-stub-');
  const capyDir = path.join(tree, 'capy');
  const skillSrc = path.join(capyDir, 'skill', 'gstack');
  fs.mkdirSync(path.join(skillSrc, 'scripts'), { recursive: true });
  fs.copyFileSync(BOOTSTRAP, path.join(capyDir, 'bootstrap.sh'));
  fs.chmodSync(path.join(capyDir, 'bootstrap.sh'), 0o755);
  for (const rel of ['SKILL.md', 'captain.md', 'factory.md', 'lane-card.md']) {
    fs.copyFileSync(path.join(REPO, 'capy/skill/gstack', rel), path.join(skillSrc, rel));
  }
  const stubPath = path.join(skillSrc, 'scripts', 'install.sh');
  fs.writeFileSync(stubPath, stubInstallSh, { mode: 0o755 });
  return path.join(capyDir, 'bootstrap.sh');
}

describe('capy/bootstrap.sh', () => {
  test('--help prints usage and exits 0', () => {
    const r = runBootstrap(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Usage: bash capy/bootstrap.sh');
    expect(r.stdout).toContain('--scope user|org');
    expect(r.stdout).toContain('--merge-on-green');
    expect(r.stdout).toContain('--check-only');
  });

  test('fresh clean-room Drive install auto-detects ~/.capy/drive/user-*/ and defaults to safe ask-before-merge', () => {
    const home = mkTemp('gstack-capy-home-');
    const drive = path.join(home, '.capy', 'drive', 'user-alex-founder');
    // Unrelated drive folders must not confuse user-* auto-detection.
    fs.mkdirSync(drive, { recursive: true });
    fs.mkdirSync(path.join(home, '.capy', 'drive', 'project-user-demo-alex'), { recursive: true });
    fs.mkdirSync(path.join(home, '.capy', 'drive', 'org-acme'), { recursive: true });

    const r = runBootstrap(['--check-only'], { home });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('gstack: ok not-needed for=none');

    const realDrive = fs.realpathSync(drive);
    expect(r.stdout).toContain(`CAPY_BOOTSTRAP: ok drive=${realDrive} scope=user merge_on_green=no`);
    expect(r.stdout).toContain('Ask the user ONE short question');
    expect(r.stdout).toContain('Offer to create a Captain');

    // All 5 shipped skill files installed, and scripts/install.sh is executable.
    const skillDir = path.join(drive, 'skills', 'gstack');
    for (const rel of ['SKILL.md', 'captain.md', 'factory.md', 'lane-card.md', 'scripts/install.sh']) {
      const installed = path.join(skillDir, rel);
      expect(fs.existsSync(installed)).toBe(true);
      expect(fs.readFileSync(installed, 'utf8')).toBe(
        fs.readFileSync(path.join(REPO, 'capy/skill/gstack', rel), 'utf8'),
      );
    }
    expect(fs.statSync(path.join(skillDir, 'scripts/install.sh')).mode & 0o111).toBeGreaterThan(0);

    // Default commented preferences.yaml created and parses with zero warnings.
    const prefsPath = path.join(skillDir, 'preferences.yaml');
    expect(fs.existsSync(prefsPath)).toBe(true);
    expect(readPreferencesFile(prefsPath)).toEqual({ value: null, warnings: [] });
    expect(readPreferencesFile(prefsPath, 'ux_design_model')).toEqual({ value: null, warnings: [] });
    expect(fs.readFileSync(prefsPath, 'utf8')).toContain('# ux_design_model:');

    // Starter AGENTS.md created with sentinel markers and safe ask-before-merge policy.
    const agents = fs.readFileSync(path.join(drive, 'AGENTS.md'), 'utf8');
    expect(agents).toContain(MARKER_START);
    expect(agents).toContain(MARKER_END);
    expect(agents).toContain('Never merge a pull request without the user');
    expect(agents).not.toContain('merge-on-green opted in');
    expect(agents).toContain('factory.md');
    expect(agents).toContain('install.sh --check');
  });

  test('idempotent re-run preserves existing AGENTS.md user text and custom preferences.yaml', () => {
    const home = mkTemp('gstack-capy-idemp-');
    const drive = path.join(home, '.capy', 'drive', 'user-cleanroom');
    fs.mkdirSync(path.join(drive, 'skills', 'gstack'), { recursive: true });

    const customPrefs = '# My custom model\nagent_model: opus\n';
    const prefsPath = path.join(drive, 'skills', 'gstack', 'preferences.yaml');
    fs.writeFileSync(prefsPath, customPrefs, 'utf8');

    // Existing AGENTS.md without trailing newline and with special awk chars (&, \1, $HOME).
    const userHeader = '# Personal rules\n\nAlways keep notes in ~/notes & preserve \\1 and $HOME literally.';
    const agentsPath = path.join(drive, 'AGENTS.md');
    fs.writeFileSync(agentsPath, userHeader, 'utf8');

    const first = runBootstrap(['--skip-check'], { home });
    expect(first.status).toBe(0);
    const afterFirst = fs.readFileSync(agentsPath, 'utf8');
    expect(afterFirst.startsWith(`${userHeader}\n\n${MARKER_START}\n`)).toBe(true);
    expect(fs.readFileSync(prefsPath, 'utf8')).toBe(customPrefs);

    // Add user text AFTER the end marker, then re-run twice.
    const userFooter = '\n## Custom footer\nKeep this section intact.\n';
    fs.writeFileSync(agentsPath, afterFirst + userFooter, 'utf8');

    const second = runBootstrap(['--skip-check'], { home });
    expect(second.status).toBe(0);
    const afterSecond = fs.readFileSync(agentsPath, 'utf8');
    expect(afterSecond).toBe(afterFirst + userFooter);
    expect(afterSecond.split(MARKER_START).length - 1).toBe(1);
    expect(afterSecond.split(MARKER_END).length - 1).toBe(1);
    expect(fs.readFileSync(prefsPath, 'utf8')).toBe(customPrefs);

    // Third run toggling --merge-on-green replaces ONLY the marked block.
    const third = runBootstrap(['--skip-check', '--merge-on-green'], { home });
    expect(third.status).toBe(0);
    expect(third.stdout).toContain('merge_on_green=yes');
    const afterThird = fs.readFileSync(agentsPath, 'utf8');
    expect(afterThird).toContain(userHeader);
    expect(afterThird).toContain('## Custom footer\nKeep this section intact.');
    expect(afterThird).toContain('merge-on-green opted in');
    expect(afterThird).not.toContain('Never merge a pull request without the user');
    expect(afterThird.split(MARKER_START).length - 1).toBe(1);
    expect(afterThird.split(MARKER_END).length - 1).toBe(1);
    expect(fs.readFileSync(prefsPath, 'utf8')).toBe(customPrefs);
  });

  test('--scope org targets ~/.capy/drive/org-*/', () => {
    const home = mkTemp('gstack-capy-org-');
    const userDrive = path.join(home, '.capy', 'drive', 'user-solo');
    const orgDrive = path.join(home, '.capy', 'drive', 'org-acme-eng');
    fs.mkdirSync(userDrive, { recursive: true });
    fs.mkdirSync(orgDrive, { recursive: true });

    const r = runBootstrap(['--scope', 'org', '--skip-check'], { home });
    expect(r.status).toBe(0);
    const realOrg = fs.realpathSync(orgDrive);
    expect(r.stdout).toContain(`CAPY_BOOTSTRAP: ok drive=${realOrg} scope=org merge_on_green=no`);
    expect(fs.existsSync(path.join(orgDrive, 'skills', 'gstack', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(orgDrive, 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(userDrive, 'AGENTS.md'))).toBe(false);
  });

  test('--drive and GSTACK_CAPY_DRIVE_DIR overrides (--drive wins)', () => {
    const home = mkTemp('gstack-capy-override-');
    const envDrive = mkTemp('gstack-drive-env-');
    const flagDrive = mkTemp('gstack-drive-flag-');

    const viaEnv = runBootstrap(['--skip-check'], {
      home,
      env: { GSTACK_CAPY_DRIVE_DIR: envDrive },
    });
    expect(viaEnv.status).toBe(0);
    expect(viaEnv.stdout).toContain(`CAPY_BOOTSTRAP: ok drive=${fs.realpathSync(envDrive)} scope=user merge_on_green=no`);
    expect(fs.existsSync(path.join(envDrive, 'AGENTS.md'))).toBe(true);

    const viaFlag = runBootstrap(['--drive', flagDrive, '--skip-check'], {
      home,
      env: { GSTACK_CAPY_DRIVE_DIR: envDrive },
    });
    expect(viaFlag.status).toBe(0);
    expect(viaFlag.stdout).toContain(`CAPY_BOOTSTRAP: ok drive=${fs.realpathSync(flagDrive)} scope=user merge_on_green=no`);
    expect(fs.existsSync(path.join(flagDrive, 'AGENTS.md'))).toBe(true);
  });

  test('fails with actionable error when 0 or >1 matching drive directories exist', () => {
    const emptyHome = mkTemp('gstack-capy-zero-');
    fs.mkdirSync(path.join(emptyHome, '.capy', 'drive', 'org-only'), { recursive: true });
    const zeroRes = runBootstrap(['--skip-check'], { home: emptyHome });
    expect(zeroRes.status).toBe(1);
    expect(zeroRes.stderr).toContain('no user Capy Drive directory found');
    expect(zeroRes.stderr).toContain('org-only');
    expect(zeroRes.stderr).toContain('--drive');

    const multiHome = mkTemp('gstack-capy-multi-');
    fs.mkdirSync(path.join(multiHome, '.capy', 'drive', 'user-first'), { recursive: true });
    fs.mkdirSync(path.join(multiHome, '.capy', 'drive', 'user-second'), { recursive: true });
    const multiRes = runBootstrap(['--skip-check'], { home: multiHome });
    expect(multiRes.status).toBe(1);
    expect(multiRes.stderr).toContain('found 2 matching user Capy Drive directories');
    expect(multiRes.stderr).toContain('user-first');
    expect(multiRes.stderr).toContain('user-second');
    expect(multiRes.stderr).toContain('--drive');

    const missingDrive = runBootstrap(['--drive', path.join(emptyHome, 'does-not-exist'), '--skip-check'], { home: emptyHome });
    expect(missingDrive.status).toBe(1);
    expect(missingDrive.stderr).toContain('drive directory does not exist');

    const badScope = runBootstrap(['--scope', 'team', '--skip-check'], { home: emptyHome });
    expect(badScope.status).toBe(2);
    expect(badScope.stderr).toContain("invalid --scope 'team'");
  });

  test('refuses malformed bootstrap markers in AGENTS.md without corrupting user file', () => {
    const drive = mkTemp('gstack-drive-malformed-');
    const agentsPath = path.join(drive, 'AGENTS.md');
    const broken = `# My rules\n${MARKER_START}\nunclosed block\n`;
    fs.writeFileSync(agentsPath, broken, 'utf8');

    const r = runBootstrap(['--drive', drive, '--skip-check']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('malformed bootstrap markers');
    expect(fs.readFileSync(agentsPath, 'utf8')).toBe(broken);
  });

  test('replaces a block an older version wrote, and leaves one someone edited', () => {
    const drive = mkTemp('gstack-drive-old-block-');
    const agentsPath = path.join(drive, 'AGENTS.md');
    const body = OLD_BODY;
    const block = (text: string) => `# Mine\n\n${MARKER_START}\n${text}\n${MARKER_END}\n\nlast line\n`;

    fs.writeFileSync(agentsPath, block(body));
    expect(runBootstrap(['--drive', drive, '--skip-check']).status).toBe(0);
    const updated = fs.readFileSync(agentsPath, 'utf8');
    expect(updated).not.toContain('Software Factory');
    expect(updated.startsWith(`# Mine\n\n${MARKER_START}\n`)).toBe(true);
    expect(updated.endsWith(`${MARKER_END}\n\nlast line\n`)).toBe(true);

    const edited = block(body + '\n- Never merge on Friday.');
    fs.writeFileSync(agentsPath, edited);
    const r = runBootstrap(['--drive', drive, '--skip-check', '--merge-on-green']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('was changed by someone, so it stays as it is');
    expect(r.stdout).toContain('merge_on_green=unchanged');
    expect(fs.readFileSync(agentsPath, 'utf8')).toBe(edited);
  });

  test('replaces marked block idempotently across repeated runs when AGENTS.md uses CRLF line endings', () => {
    const drive = mkTemp('gstack-drive-crlf-');
    const agentsPath = path.join(drive, 'AGENTS.md');
    const oldBody = OLD_BODY.replace(/\n/g, '\r\n');
    const crlfDoc = `# Header\r\n\r\n${MARKER_START}\r\n${oldBody}\r\n${MARKER_END}\r\n\r\n# Footer\r\n`;
    fs.writeFileSync(agentsPath, crlfDoc, 'utf8');

    const first = runBootstrap(['--drive', drive, '--skip-check']);
    expect(first.status).toBe(0);
    const afterFirst = fs.readFileSync(agentsPath, 'utf8');
    expect(afterFirst.split(MARKER_START).length - 1).toBe(1);
    expect(afterFirst.split(MARKER_END).length - 1).toBe(1);
    expect(afterFirst).toContain('# Header');
    expect(afterFirst).toContain('# Footer');
    expect(afterFirst).not.toContain('Software Factory');

    const second = runBootstrap(['--drive', drive, '--skip-check']);
    expect(second.status).toBe(0);
    expect(fs.readFileSync(agentsPath, 'utf8')).toBe(afterFirst);
  });

  test('re-run hint preserves --scope, --drive, and active flags', () => {
    const home = mkTemp('gstack-capy-hint-');
    const userDrive = path.join(home, '.capy', 'drive', 'user-solo');
    const orgDrive = path.join(home, '.capy', 'drive', 'org-acme');
    fs.mkdirSync(userDrive, { recursive: true });
    fs.mkdirSync(orgDrive, { recursive: true });

    const r = runBootstrap(['--scope', 'org', '--for', 'ship', '--skip-check'], { home });
    expect(r.status).toBe(0);
    const realOrg = fs.realpathSync(orgDrive);
    expect(r.stdout).toContain(`--scope org --drive ${realOrg} --for ship --skip-check --merge-on-green`);
  });

  test('rejects explicit empty --drive and --for without falling back to default Drive', () => {
    const home = mkTemp('gstack-capy-emptyarg-');
    const userDrive = path.join(home, '.capy', 'drive', 'user-solo');
    fs.mkdirSync(userDrive, { recursive: true });

    const emptyDrive = runBootstrap(['--drive', '', '--skip-check'], { home });
    expect(emptyDrive.status).toBe(2);
    expect(emptyDrive.stderr).toContain('--drive requires a non-empty directory path');
    expect(fs.existsSync(path.join(userDrive, 'AGENTS.md'))).toBe(false);

    const emptyEqDrive = runBootstrap(['--drive=', '--skip-check'], { home });
    expect(emptyEqDrive.status).toBe(2);
    expect(fs.existsSync(path.join(userDrive, 'AGENTS.md'))).toBe(false);

    const emptyFor = runBootstrap(['--for=', '--skip-check'], { home });
    expect(emptyFor.status).toBe(2);
    expect(emptyFor.stderr).toContain('--for requires a non-empty skill name');
  });

  test('refuses symlink destination directories, files, preferences.yaml, and AGENTS.md', () => {
    const outside = mkTemp('gstack-capy-outside-');
    const drive1 = mkTemp('gstack-drive-symdir-');
    fs.mkdirSync(path.join(drive1, 'skills'), { recursive: true });
    fs.symlinkSync(outside, path.join(drive1, 'skills', 'gstack'));
    const rDir = runBootstrap(['--drive', drive1, '--skip-check']);
    expect(rDir.status).toBe(1);
    expect(rDir.stderr).toContain('refusing symlink destination directory');
    expect(fs.existsSync(path.join(outside, 'SKILL.md'))).toBe(false);

    const drive2 = mkTemp('gstack-drive-symfile-');
    const skillDir2 = path.join(drive2, 'skills', 'gstack');
    fs.mkdirSync(skillDir2, { recursive: true });
    const prefs2 = path.join(skillDir2, 'preferences.yaml');
    fs.writeFileSync(prefs2, 'agent_model: opus\n', 'utf8');
    fs.symlinkSync(prefs2, path.join(skillDir2, 'SKILL.md'));
    const rFile = runBootstrap(['--drive', drive2, '--skip-check']);
    expect(rFile.status).toBe(1);
    expect(rFile.stderr).toContain('refusing symlink destination file');
    expect(fs.readFileSync(prefs2, 'utf8')).toBe('agent_model: opus\n');

    const drive3 = mkTemp('gstack-drive-symagents-');
    const outsideAgents = path.join(outside, 'AGENTS.md');
    fs.writeFileSync(outsideAgents, '# Keep private\n', 'utf8');
    fs.symlinkSync(outsideAgents, path.join(drive3, 'AGENTS.md'));
    const rAgents = runBootstrap(['--drive', drive3, '--skip-check']);
    expect(rAgents.status).toBe(1);
    expect(rAgents.stderr).toContain('refusing symlink AGENTS.md');
    expect(fs.readFileSync(outsideAgents, 'utf8')).toBe('# Keep private\n');
  });

  test('preserves existing AGENTS.md file mode (e.g. 0600) on update', () => {
    const drive = mkTemp('gstack-drive-mode-');
    const agentsPath = path.join(drive, 'AGENTS.md');
    fs.writeFileSync(agentsPath, '# Private instructions\n', { mode: 0o600 });
    fs.chmodSync(agentsPath, 0o600);

    const r = runBootstrap(['--drive', drive, '--skip-check']);
    expect(r.status).toBe(0);
    expect(fs.statSync(agentsPath).mode & 0o777).toBe(0o600);
  });

  test('install fallback runs when --check reports not-installed, re-verifies gstack: ok, and skips install on --check-only', () => {
    const drive = mkTemp('gstack-drive-flow-');
    const stateDir = mkTemp('gstack-stub-state-');
    const callsLog = path.join(stateDir, 'calls.log');
    const markerFile = path.join(stateDir, 'installed');

    const stubInstall = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      "printf '%s\\n' \"$*\" >> \"$STUB_CALLS_LOG\"",
      'is_check=0',
      'for_val="autoplan"',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    --check) is_check=1; shift ;;',
      '    --for) for_val="$2"; shift 2 ;;',
      '    *) shift ;;',
      '  esac',
      'done',
      'if [ "$is_check" -eq 1 ]; then',
      '  if [ "$for_val" = "none" ]; then',
      '    echo "gstack: ok not-needed for=none (stub)"',
      '    exit 0',
      '  fi',
      '  if [ ! -f "$STUB_INSTALLED_MARKER" ]; then',
      '    echo "gstack: fail not-installed — no gstack checkout at stub"',
      '    exit 1',
      '  fi',
      '  echo "gstack: ok 1.999.0.0 for=$for_val"',
      '  exit 0',
      'fi',
      'touch "$STUB_INSTALLED_MARKER"',
      'echo "gstack: ok 1.999.0.0 for=$for_val"',
      'exit 0',
      '',
    ].join('\n');
    const stubBootstrap = makeStubBootstrapTree(stubInstall);

    // 1. --check-only --for ship fails without triggering install mode.
    const checkOnlyFail = runBootstrap(['--drive', drive, '--check-only', '--for', 'ship'], {
      script: stubBootstrap,
      env: { STUB_CALLS_LOG: callsLog, STUB_INSTALLED_MARKER: markerFile },
    });
    expect(checkOnlyFail.status).toBe(1);
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(fs.readFileSync(callsLog, 'utf8').trim().split('\n')).toEqual(['--check --for ship']);

    // 2. Default mode sees not-installed, runs install (--for ship), then re-verifies --check --for ship.
    fs.writeFileSync(callsLog, '', 'utf8');
    const fullRun = runBootstrap(['--drive', drive, '--for', 'ship'], {
      script: stubBootstrap,
      env: { STUB_CALLS_LOG: callsLog, STUB_INSTALLED_MARKER: markerFile },
    });
    expect(fullRun.status).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(true);
    expect(fullRun.stdout).toContain('gstack: ok 1.999.0.0 for=ship');
    expect(fullRun.stdout).toContain(`CAPY_BOOTSTRAP: ok drive=${fs.realpathSync(drive)} scope=user merge_on_green=no`);
    expect(fs.readFileSync(callsLog, 'utf8').trim().split('\n')).toEqual([
      '--check --for ship',
      '--for ship',
      '--check --for ship',
    ]);

    // 3. Second run passes --check on the first try without re-running install mode.
    fs.writeFileSync(callsLog, '', 'utf8');
    const secondRun = runBootstrap(['--drive', drive, '--for', 'ship'], {
      script: stubBootstrap,
      env: { STUB_CALLS_LOG: callsLog, STUB_INSTALLED_MARKER: markerFile },
    });
    expect(secondRun.status).toBe(0);
    expect(fs.readFileSync(callsLog, 'utf8').trim().split('\n')).toEqual(['--check --for ship']);
  });

  test('non-not-installed failure from install.sh --check exits non-zero without invoking install mode', () => {
    const drive = mkTemp('gstack-drive-revfail-');
    const stateDir = mkTemp('gstack-stub-revfail-');
    const callsLog = path.join(stateDir, 'calls.log');

    const stubInstall = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      "printf '%s\\n' \"$*\" >> \"$STUB_CALLS_LOG\"",
      'echo "gstack: fail revision — installed 1.0.0 is below minimum (dirty checkout)"',
      'exit 1',
      '',
    ].join('\n');
    const stubBootstrap = makeStubBootstrapTree(stubInstall);

    const r = runBootstrap(['--drive', drive], {
      script: stubBootstrap,
      env: { STUB_CALLS_LOG: callsLog },
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('gstack: fail revision');
    expect(fs.readFileSync(callsLog, 'utf8').trim().split('\n')).toEqual(['--check']);
  });
});
