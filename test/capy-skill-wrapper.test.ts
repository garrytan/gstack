/**
 * capy/skill/gstack/: the vendored Capy skill. scripts/install.sh is the
 * frozen bootstrapper the Drive copy holds: it prints its wrapper revision
 * first, learns the supported minimum from origin's default branch
 * (`git show FETCH_HEAD:capy/support.env`), fast-forwards a clean, unpinned
 * checkout below that minimum in install mode only (--check never moves the
 * checkout), and execs the checkout's own full wrapper, bin/gstack-capy-session,
 * handing over the held install lock (GSTACK_CAPY_LOCK_HELD=1). Pinned on the
 * machine lines (`gstack-capy-skill: wrapper|upgraded|owner action`, the
 * `gstack:` trailer as the last line), exit codes and HEAD before/after.
 * Fixture: a bare remote whose main moves from A (1.0.0, no capy/ directory:
 * an old checkout) to B (1.0.1, capy/support.env minimum 1.0.1, the vendored
 * scripts and a stub bin/gstack-capy-install that logs argv and env), a
 * depth-1 file:// clone at A, on the simulated Capy host.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { MODEL_FAMILIES } from '../lib/agent-model';
import { capyBootstrapCommand } from '../lib/doctor-components';
import { RESULT_CODES } from '../lib/result-codes';
import { capyHost, pathWithout, type CapyHost } from './helpers/capy-host';

const REPO = path.resolve(import.meta.dir, '..');
const SKILL = path.join(REPO, 'capy/skill/gstack');
const BOOT = path.join(SKILL, 'scripts/install.sh');
const hosts: CapyHost[] = [];
afterEach(() => { for (const h of hosts.splice(0)) h.cleanup(); });

const write = (file: string, text: string, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
};
const envValue = (text: string, key: string) => text.match(new RegExp(`^${key}=([0-9.]+)`, 'm'))?.[1] ?? '';
const below = (a: string, b: string) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
};

const STUB_INSTALLER = [
  '#!/usr/bin/env bash',
  'echo "installer $* lock=${GSTACK_CAPY_LOCK_HELD:-} rev=${GSTACK_CAPY_WRAPPER_REV:-} min=${GSTACK_CAPY_REMOTE_MIN:-} from=${GSTACK_CAPY_UPGRADED_FROM:-}" >> "$WRAP_LOG"',
  'echo "channel=${GSTACK_UPDATE_CHANNEL:-}" >> "$WRAP_LOG.channel"',
  'cd "$(dirname "$0")/.."',
  'if [ "${1:-}" != --check ] && [ -f "$WRAP_FAIL_ONCE" ]; then rm -f "$WRAP_FAIL_ONCE"; echo "gstack: fail claude"; exit 1; fi',
  'echo "GSTACK_LAUNCH: GSTACK_SESSION_KIND=unattended GSTACK_CAPY=1"',
  'echo "gstack: ok $(cat VERSION) for=autoplan"',
].join('\n') + '\n';

/** What bin/gstack-capy-session's self-upgrade runs: bin/gstack-upgrade and its sourced helpers. */
const UPGRADE_DEPS = [
  'bin/gstack-upgrade', 'bin/gstack-bun-version.sh', 'bin/gstack-paths', 'bin/gstack-state-root.sh', 'bin/gstack-lock.sh',
  'bin/gstack-egress-lib.sh', 'bin/gstack-egress-receipt', 'lib/egress-receipt.ts', 'lib/state-root.ts',
  'bin/gstack-lease', 'bin/gstack-harness-pid.sh',
  // Sourced by gstack-upgrade: without gstack-config in the fixture it resolves main unless GSTACK_UPDATE_CHANNEL says stable.
  'bin/gstack-update-channel.sh',
];

/**
 * cloneAt 'A' (default): the clone sits at A (1.0.0), below B's minimum 1.0.1.
 * cloneAt 'B': the clone sits at B, AT the minimum, and the remote moves on to
 * C (1.0.2, minimum unchanged): behind origin but not below the floor.
 * next: the remote moves on to C for a clone at A too. stable: origin's stable
 * branch (the release, docs/releases.md) at that commit. configStable: B and later
 * carry a bin/gstack-config stub whose update_channel is stable (a machine whose
 * own config, or team mode, would follow the release). nextAgeHours: C's commit
 * date that many hours ago (a checkout at B is that stale).
 */
function fixture(opts: { minWrapper?: number; cloneAt?: 'A' | 'B'; next?: boolean; stable?: 'A' | 'B' | 'C'; configStable?: boolean; nextAgeHours?: number } = {}) {
  const host = capyHost({ systemBun: '1.4.2' });
  hosts.push(host);
  const git = (args: string[], cwd: string, extra: Record<string, string> = {}) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...host.env, ...extra }, timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const log = path.join(host.base, 'wrap.log');
  const seed = path.join(host.base, 'seed');
  const bare = path.join(host.base, 'remote.git');
  fs.mkdirSync(seed, { recursive: true });
  git(['init', '-q', '-b', 'main'], seed);
  write(path.join(seed, 'VERSION'), '1.0.0\n');
  write(path.join(seed, 'README.md'), 'old gstack\n');
  write(path.join(seed, 'setup'), '#!/usr/bin/env bash\nexit 0\n', 0o755);
  git(['add', '-A'], seed);
  git(['commit', '-qm', 'A'], seed);
  const a = git(['rev-parse', 'HEAD'], seed);
  git(['init', '-q', '--bare', '-b', 'main', bare], host.base);
  git(['push', '-q', bare, 'main'], seed);
  const root = path.join(host.base, 'gstack');
  if ((opts.cloneAt ?? 'A') === 'A') git(['clone', '-q', '--single-branch', '--depth', '1', `file://${bare}`, root], host.base);
  write(path.join(seed, 'VERSION'), '1.0.1\n');
  write(path.join(seed, 'capy/support.env'), `GSTACK_MIN_REVISION=1.0.1\nGSTACK_CAPY_MIN_WRAPPER=${opts.minWrapper ?? 1}\n`);
  for (const rel of ['capy/skill/gstack/scripts/install.sh', 'capy/skill/gstack/SKILL.md', 'bin/gstack-capy-session', 'bin/gstack-install-verdict.sh', 'bin/gstack-doctor-components.sh', ...UPGRADE_DEPS]) {
    if (fs.existsSync(path.join(REPO, rel))) write(path.join(seed, rel), fs.readFileSync(path.join(REPO, rel), 'utf8'), 0o755);
  }
  write(path.join(seed, 'bin/gstack-capy-install'), STUB_INSTALLER, 0o755);
  if (opts.configStable) write(path.join(seed, 'bin/gstack-config'), '#!/usr/bin/env bash\n[ "$1 $2" = "get update_channel" ] && echo stable\nexit 0\n', 0o755);
  git(['add', '-A'], seed);
  git(['commit', '-qm', 'B'], seed);
  const b = git(['rev-parse', 'HEAD'], seed);
  git(['push', '-q', bare, 'main'], seed);
  let c = '';
  if (opts.cloneAt === 'B' || opts.next) {
    if (opts.cloneAt === 'B') git(['clone', '-q', '--single-branch', '--depth', '1', `file://${bare}`, root], host.base);
    write(path.join(seed, 'VERSION'), '1.0.2\n');
    const at = opts.nextAgeHours ? `@${Math.floor(Date.now() / 1000) - opts.nextAgeHours * 3600 - 60} +0000` : '';
    git(['commit', '-qam', 'C'], seed, at ? { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } : {});
    c = git(['rev-parse', 'HEAD'], seed);
    git(['push', '-q', bare, 'main'], seed);
  }
  if (opts.stable) git(['push', '-q', bare, `${{ A: a, B: b, C: c }[opts.stable]}:refs/heads/stable`], seed);
  const env = { ...host.env, GSTACK_CAPY_ROOT: root, GSTACK_CAPY_REPO: `file://${bare}`, WRAP_LOG: log, WRAP_FAIL_ONCE: path.join(host.base, 'fail-once') };
  const run = (args: string[] = [], extra: Record<string, string> = {}) => {
    const r = spawnSync('bash', [BOOT, ...args], { cwd: host.home, encoding: 'utf8', env: { ...env, ...extra }, timeout: 120_000 });
    const lines = r.stdout.trim().split('\n');
    return { ...r, lines, last: lines.at(-1) ?? '' };
  };
  return {
    host, root, bare, a, b, c, run, git: (args: string[]) => git(args, root),
    calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [],
    channels: () => fs.existsSync(log + '.channel') ? fs.readFileSync(log + '.channel', 'utf8').trim().split('\n').filter(Boolean) : [],
  };
}

describe('capy skill bootstrapper (capy/skill/gstack/scripts/install.sh)', () => {
  // Value: protects=/gstack-ship's own name installs the ship skill: --for gstack-ship is --for ship in the check, its fix line and
  //   the install; fails_when=the wrapper passes gstack-ship to gstack-doctor, which refuses it as an unknown skill;
  //   seam=capy/skill/gstack/scripts/install.sh argument parsing
  test('--for gstack-ship is the same check and install as --for ship', () => {
    const f = fixture();
    const check = f.run(['--check', '--for', 'gstack-ship']);
    expect(check.last).toBe(`gstack: fail revision — installed 1.0.0 is below the supported minimum 1.0.1 (fast-forward available); fix: bash ${BOOT} --for ship (fast-forwards) (REVISION_BELOW_MINIMUM)`);
    const install = f.run(['--for', 'gstack-ship']);
    expect(install.status, install.stdout + install.stderr).toBe(0);
    expect(f.calls()).toEqual([`installer --root ${f.root} --for ship lock=1 rev=6 min=1.0.1 from=1.0.0`]);
  });

  // Value: protects=headless verification sessions can run install.sh --check/--for first-use (and gstack-first-use)
  //   without gstack-doctor exiting 2 (unknown skill); fails_when=the wrapper passes first-use directly to gstack-doctor;
  //   seam=capy/skill/gstack/scripts/install.sh argument parsing + bin/gstack-doctor-components.sh
  test('--for first-use and --for gstack-first-use map to --for review-voice and never exit 2 (unknown skill)', () => {
    for (const alias of ['first-use', 'gstack-first-use']) {
      const f = fixture();
      const check = f.run(['--check', '--for', alias]);
      expect(check.status, `${alias} check`).toBe(1);
      expect(check.stderr).not.toContain('unknown skill');
      expect(check.last).toBe(`gstack: fail revision — installed 1.0.0 is below the supported minimum 1.0.1 (fast-forward available); fix: bash ${BOOT} --for review-voice (fast-forwards) (REVISION_BELOW_MINIMUM)`);
      const install = f.run(['--for', alias]);
      expect(install.status, `${alias}: ${install.stdout}${install.stderr}`).toBe(0);
      expect(f.calls()).toEqual([`installer --root ${f.root} --for review-voice lock=1 rev=6 min=1.0.1 from=1.0.0`]);
      const doctorAccept = spawnSync('bash', ['-c', `. "${path.join(REPO, 'bin/gstack-doctor-components.sh')}" && gstack_doctor_skill_requires review-voice`], { encoding: 'utf8', timeout: 20_000 });
      expect(doctorAccept.status, doctorAccept.stderr).toBe(0);
    }
  });
  test('the first line names the wrapper revision and path; bash -n passes for the bootstrapper and the full wrapper', () => {
    for (const file of [BOOT, path.join(REPO, 'bin/gstack-capy-session')]) {
      expect(fs.existsSync(file), file).toBe(true);
      const r = spawnSync('bash', ['-n', file], { encoding: 'utf8', timeout: 30_000 });
      expect(r.status, `${file}: ${r.stderr}`).toBe(0);
    }
    const f = fixture();
    const r = f.run(['--check', '--for', 'autoplan']);
    expect(r.lines[0]).toMatch(new RegExp(`^gstack-capy-skill: wrapper \\d+ \\(${BOOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)$`));
  });

  test('below the remote minimum: --check is read-only and names the fast-forwarding command; install fast-forwards, installs and ends ok; the next session start is ok without moving', () => {
    const f = fixture();
    expect(f.git(['rev-parse', '--is-shallow-repository'])).toBe('true');
    const check = f.run(['--check', '--for', 'autoplan']);
    expect(check.status, check.stdout + check.stderr).toBe(1);
    expect(check.last).toBe(`gstack: fail revision — installed 1.0.0 is below the supported minimum 1.0.1 (fast-forward available); fix: bash ${BOOT} --for autoplan (fast-forwards) (REVISION_BELOW_MINIMUM)`);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.a);
    expect(f.calls()).toEqual([]);

    const install = f.run(['--for', 'autoplan']);
    expect(install.status, install.stdout + install.stderr).toBe(0);
    expect(install.stdout).toContain('gstack-capy-skill: upgraded 1.0.0 -> 1.0.1');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    expect(f.git(['rev-parse', '--is-shallow-repository'])).toBe('true');
    expect(install.last).toBe('gstack: ok 1.0.1 for=autoplan');
    expect(f.calls()).toEqual([`installer --root ${f.root} --for autoplan lock=1 rev=6 min=1.0.1 from=1.0.0`]);

    const next = f.run(['--check', '--for', 'autoplan']);
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(next.stdout).not.toContain('upgraded');
    expect(next.last).toBe('gstack: ok 1.0.1 for=autoplan');
    expect(f.calls().at(-1)).toBe(`installer --check --root ${f.root} --for autoplan lock= rev=6 min=1.0.1 from=`);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
  });

  test('dirty, pinned, diverged or auto-upgrade disabled: no change, fail revision names the cause and the exact commands', () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.root, 'README.md'), 'local edit\n');
    const dirty = f.run(['--for', 'autoplan']);
    expect(dirty.status).toBe(1);
    expect(dirty.last).toMatch(/^gstack: fail revision — installed 1\.0\.0 is below the supported minimum 1\.0\.1 \(tracked files changed: README\.md\); fix: .*git -C \S+ status --short.*\(REVISION_BELOW_MINIMUM\)$/);
    expect(fs.readFileSync(path.join(f.root, 'README.md'), 'utf8')).toBe('local edit\n');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.a);
    f.git(['checkout', '-q', '--', 'README.md']);

    const pinned = f.run(['--for', 'autoplan', '--revision', f.a]);
    expect(pinned.status).toBe(1);
    expect(pinned.last).toContain('(pinned by --revision');
    f.git(['checkout', '-q', '--detach', 'HEAD']);
    const detached = f.run(['--for', 'autoplan']);
    expect(detached.last).toContain('(pinned: HEAD is detached');
    f.git(['checkout', '-q', 'main']);

    const disabled = f.run(['--for', 'autoplan'], { GSTACK_CAPY_AUTO_UPGRADE: '0' });
    expect(disabled.status).toBe(1);
    expect(disabled.last).toContain('(auto-upgrade disabled)');
    expect(disabled.last).toContain('GSTACK_CAPY_AUTO_UPGRADE');

    fs.writeFileSync(path.join(f.root, 'README.md'), 'local commit\n');
    f.git(['commit', '-qam', 'local']);
    const head = f.git(['rev-parse', 'HEAD']);
    const diverged = f.run(['--for', 'autoplan']);
    expect(diverged.status).toBe(1);
    expect(diverged.last).toContain('(diverged: ');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(head);
    expect(f.git(['stash', 'list'])).toBe('');
    expect(f.calls()).toEqual([]);
  });

  test('an interrupted install after the fast-forward leaves the trailer fail; the next install run completes it', () => {
    const f = fixture();
    write(path.join(f.host.base, 'fail-once'), '1');
    const first = f.run(['--for', 'autoplan']);
    expect(first.status).toBe(1);
    expect(first.last).toBe('gstack: fail claude');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    const second = f.run(['--for', 'autoplan']);
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.last).toBe('gstack: ok 1.0.1 for=autoplan');
  });

  test('offline: the remote minimum is unknown and said so; an old checkout is never ok', () => {
    const f = fixture();
    fs.renameSync(f.bare, `${f.bare}.gone`);
    const old = f.run(['--check', '--for', 'autoplan']);
    expect(old.status).toBe(1);
    expect(old.stdout).toContain('remote minimum unknown (fetch failed)');
    expect(old.last).toMatch(/^gstack: fail /);
    fs.renameSync(`${f.bare}.gone`, f.bare);
    expect(f.run(['--for', 'autoplan']).status).toBe(0);
    fs.renameSync(f.bare, `${f.bare}.gone`);
    const current = f.run(['--check', '--for', 'autoplan']);
    expect(current.stdout).toContain('remote minimum unknown (fetch failed)');
    expect(f.calls().at(-1)).toContain('min=unknown');
  });

  test('a stale bootstrapper still runs the checkout wrapper and names the owner action', () => {
    const f = fixture({ minWrapper: 99 });
    const r = f.run(['--for', 'autoplan']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^gstack-capy-skill: owner action — Drive copy is wrapper \\d+, minimum 99; copy ${f.root}/capy/skill/gstack/ \\(CAPY_WRAPPER_STALE\\)$`, 'm'));
    expect(r.last).toBe('gstack: ok 1.0.1 for=autoplan');
  });

  test('no checkout: --check records the not-installed trailer; install clones and runs the checkout wrapper', () => {
    const f = fixture();
    fs.rmSync(f.root, { recursive: true, force: true });
    const check = f.run(['--check', '--for', 'autoplan']);
    expect(check.status).toBe(1);
    expect(check.last).toBe(`gstack: fail not-installed — no gstack checkout at ${f.root}; fix: bash ${BOOT} --for autoplan (installs; on a machine without this skill: ${capyBootstrapCommand('autoplan', f.root)})`);
    const install = f.run(['--for', 'autoplan']);
    expect(install.status, install.stdout + install.stderr).toBe(0);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    expect(install.last).toBe('gstack: ok 1.0.1 for=autoplan');
  });

  test('--for none: a coordinator machine gets ok not-needed (exit 0) with or without a checkout, nothing is cloned, moved or certified, and the trailer admits no workflow', () => {
    const f = fixture();
    const withCheckout = f.run(['--check', '--for', 'none']);
    expect(withCheckout.status, withCheckout.stdout + withCheckout.stderr).toBe(0);
    expect(withCheckout.last).toBe(`gstack: ok not-needed for=none (checkout 1.0.0 at ${f.root}, not certified; latest: 1.0.1; before the first workflow run: bash ${BOOT} --for <skill>)`);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.a);
    expect(f.calls()).toEqual([]);
    // Install mode with --for none is check-only too: an old checkout below the minimum is reported, never fast-forwarded.
    const installMode = f.run(['--for', 'none']);
    expect(installMode.status).toBe(0);
    expect(installMode.last).toBe(withCheckout.last);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.a);
    fs.rmSync(f.root, { recursive: true, force: true });
    const none = f.run(['--check', '--for', 'none']);
    expect(none.status).toBe(0);
    expect(none.last).toBe(`gstack: ok not-needed for=none (no checkout at ${f.root}; before the first workflow run: bash ${BOOT} --for <skill>)`);
    expect(fs.existsSync(f.root)).toBe(false);
  });
});

describe('capy skill: always current when online (the minimum is the floor, not the trigger)', () => {
  test('install mode: a clean checkout at the minimum but behind origin is fast-forwarded by the checkout half and installed from the new revision; the next start is current', () => {
    const f = fixture({ cloneAt: 'B' });
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    expect(f.git(['rev-parse', '--is-shallow-repository'])).toBe('true');
    const r = f.run(['--for', 'autoplan']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toContain('gstack-capy-skill: upgraded');
    expect(r.stdout).toContain('gstack-upgrade: upgraded 1.0.1 -> 1.0.2');
    expect(r.stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
    expect(r.last).toBe('gstack: ok 1.0.2 for=autoplan');
    expect(f.calls()).toEqual([`installer --root ${f.root} --for autoplan lock=1 rev=6 min=1.0.1 from=1.0.1`]);
    expect(fs.existsSync(path.join(f.root, '.git/gstack-upgrade.pending'))).toBe(false);

    const next = f.run(['--for', 'autoplan']);
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(next.stdout).toMatch(/^SELF_UPGRADE: none \(current\)$/m);
    expect(next.stdout).not.toContain('SELF_UPGRADE: done');
    expect(next.last).toBe('gstack: ok 1.0.2 for=autoplan');
    expect(f.calls().at(-1)).toBe(`installer --root ${f.root} --for autoplan lock=1 rev=6 min=1.0.1 from=`);
  });

  test('--check mode never moves a behind checkout: it names the gap and the fast-forwarding command, then certifies the installed revision', () => {
    const f = fixture({ cloneAt: 'B' });
    const r = f.run(['--check', '--for', 'autoplan']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^gstack-capy-session: behind origin/main: 1\\.0\\.1 -> 1\\.0\\.2 \\(1 commits\\); fix: bash ${BOOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --for autoplan \\(fast-forwards\\)$`, 'm'));
    expect(r.stdout).not.toContain('SELF_UPGRADE');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    expect(r.last).toBe('gstack: ok 1.0.1 for=autoplan');
    expect(f.calls()).toEqual([`installer --check --root ${f.root} --for autoplan lock= rev=6 min=1.0.1 from=`]);
  });

  test('a dirty behind checkout is skipped with gstack-upgrade\'s reason and still ends ok: above the floor, the trailer is the doctor\'s', () => {
    const f = fixture({ cloneAt: 'B' });
    fs.writeFileSync(path.join(f.root, 'README.md'), 'local edit\n');
    const r = f.run(['--for', 'autoplan']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^SELF_UPGRADE: skipped \(tracked files changed: README\.md.*\)$/m);
    expect(r.stdout).not.toContain('SELF_UPGRADE: done');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    expect(fs.readFileSync(path.join(f.root, 'README.md'), 'utf8')).toBe('local edit\n');
    expect(r.last).toBe('gstack: ok 1.0.1 for=autoplan');
    expect(f.calls()).toEqual([`installer --root ${f.root} --for autoplan lock=1 rev=6 min=1.0.1 from=`]);
  });

  test('GSTACK_CAPY_SELF_UPGRADE=off and GSTACK_CAPY_AUTO_UPGRADE=0 each disable the fast-forward by name and leave HEAD where it is', () => {
    const f = fixture({ cloneAt: 'B' });
    const off = f.run(['--for', 'autoplan'], { GSTACK_CAPY_SELF_UPGRADE: 'off' });
    expect(off.status, off.stdout + off.stderr).toBe(0);
    expect(off.stdout).toMatch(/^SELF_UPGRADE: disabled \(GSTACK_CAPY_SELF_UPGRADE\)$/m);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    const auto = f.run(['--for', 'autoplan'], { GSTACK_CAPY_AUTO_UPGRADE: '0' });
    expect(auto.status, auto.stdout + auto.stderr).toBe(0);
    expect(auto.stdout).toMatch(/^SELF_UPGRADE: disabled \(GSTACK_CAPY_AUTO_UPGRADE\)$/m);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    expect(auto.last).toBe('gstack: ok 1.0.1 for=autoplan');
  });
});

// Plan A9: the `latest:` trailer note comes only from origin's VERSION the
// bootstrapper read in this run; a FETCH_HEAD left by an earlier run never
// reaches the installer.
describe('capy skill bootstrapper: the update channel (wrapper 4, docs/releases.md#channels)', () => {
  // Value: protects=an install that follows stable (GSTACK_UPDATE_CHANNEL=stable; from wrapper 5 the machine's own channel no longer counts) is cloned at
  // origin's stable branch, not main, and stays there through the checkout half's self-upgrade; GSTACK_UPDATE_CHANNEL=main and a remote with no stable
  // branch (before the first release) clone main; fails_when=a fresh team install lands on unreleased main, the override cannot pick main, or a missing
  // stable branch fails the install; why_new=the clone test covers the default branch only; seam=GSTACK_UPDATE_CHANNEL instead of gstack-config's
  // team_mode; no_claim=GitHub's real stable branch
  test('a fresh clone follows stable when origin has it; GSTACK_UPDATE_CHANNEL=main and a missing stable branch clone main', () => {
    const f = fixture({ cloneAt: 'B', stable: 'B' });
    fs.rmSync(f.root, { recursive: true, force: true });
    const stable = f.run(['--for', 'autoplan'], { GSTACK_UPDATE_CHANNEL: 'stable' });
    expect(stable.status, stable.stdout + stable.stderr).toBe(0);
    expect(stable.stdout).toContain('gstack-capy-skill: channel stable 1.0.1 (GSTACK_UPDATE_CHANNEL=main follows every merge)');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    expect(stable.last).toBe('gstack: ok 1.0.1 for=autoplan');

    fs.rmSync(f.root, { recursive: true, force: true });
    const main = f.run(['--for', 'autoplan'], { GSTACK_UPDATE_CHANNEL: 'main' });
    expect(main.status, main.stdout + main.stderr).toBe(0);
    expect(main.stdout).not.toContain('channel stable');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);

    spawnSync('git', ['--git-dir', f.bare, 'update-ref', '-d', 'refs/heads/stable'], { env: f.host.env, timeout: 30_000 });
    fs.rmSync(f.root, { recursive: true, force: true });
    const bootstrap = f.run(['--for', 'autoplan'], { GSTACK_UPDATE_CHANNEL: 'stable' });
    expect(bootstrap.status, bootstrap.stdout + bootstrap.stderr).toBe(0);
    expect(bootstrap.stdout).toContain('channel stable, but origin has no stable branch yet (or the fetch failed); following main');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
  });

  // Value: protects=the bootstrapper's floor fast-forward of a checkout below the supported minimum goes to stable on the stable channel when stable
  // meets the minimum, and to main when stable is itself below it; fails_when=a stable install is pushed past the release to main, or left below the
  // floor because stable is too old; why_new=the floor tests cover main only; seam=GSTACK_UPDATE_CHANNEL; no_claim=GitHub's real stable branch
  test('below the floor: the fast-forward goes to stable when stable meets the minimum, else to main', () => {
    const atRelease = fixture({ next: true, stable: 'B' });
    const r = atRelease.run(['--for', 'autoplan'], { GSTACK_UPDATE_CHANNEL: 'stable' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('gstack-capy-skill: upgraded 1.0.0 -> 1.0.1');
    expect(atRelease.git(['rev-parse', 'HEAD'])).toBe(atRelease.b);

    const old = fixture({ next: true, stable: 'A' });
    const o = old.run(['--for', 'autoplan'], { GSTACK_UPDATE_CHANNEL: 'stable' });
    expect(o.status, o.stdout + o.stderr).toBe(0);
    expect(o.stdout).toContain('gstack-capy-skill: channel stable is at 1.0.0, below the supported minimum 1.0.1; following main');
    expect(old.git(['rev-parse', 'HEAD'])).toBe(old.c);
  });
});

describe('capy skill bootstrapper: default stable channel and main override (wrapper 6, docs/releases.md#channels)', () => {
  // Value: protects=a fresh Capy machine defaults to the published stable branch when origin has one meeting the minimum,
  // and GSTACK_UPDATE_CHANNEL=main explicitly clones main and installs under main regardless of machine config;
  // fails_when=a fresh default install drifts onto unreleased main or GSTACK_UPDATE_CHANNEL=main fails to override;
  // seam=bare file:// remote with stable at B and main at C; no_claim=GitHub's live stable branch
  test('a fresh machine defaults to stable; GSTACK_UPDATE_CHANNEL=main clones main whatever the machine config says', () => {
    const f = fixture({ cloneAt: 'B', stable: 'B', configStable: true });
    fs.rmSync(f.root, { recursive: true, force: true });
    const r = f.run(['--for', 'autoplan']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.lines[0]).toStartWith('gstack-capy-skill: wrapper 6 ');
    expect(r.stdout).toContain('gstack-capy-skill: channel stable 1.0.1 (GSTACK_UPDATE_CHANNEL=main follows every merge)');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    expect(f.channels()).toEqual(['channel=stable']);

    fs.rmSync(f.root, { recursive: true, force: true });
    const onMain = f.run(['--for', 'autoplan'], { GSTACK_UPDATE_CHANNEL: 'main' });
    expect(onMain.status, onMain.stdout + onMain.stderr).toBe(0);
    expect(onMain.stdout).not.toContain('channel stable');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
    expect(f.channels().at(-1)).toBe('channel=main');
  });

  // Value: protects=an existing checkout follows published stable by default (staying at stable B when main is at C, and
  // advancing when stable advances to C) while GSTACK_UPDATE_CHANNEL=main self-upgrades to main regardless of machine config;
  // fails_when=default stable drifts onto unreleased main, fails to advance when stable moves, or ignores main override;
  // seam=bare file:// remote with stable and main refs; no_claim=GitHub's live stable branch
  test('an existing checkout stays on published stable by default, advances with stable, and follows main when overridden', () => {
    const f = fixture({ cloneAt: 'B', stable: 'B', configStable: true });
    const s = f.run(['--for', 'autoplan']);
    expect(s.status, s.stdout + s.stderr).toBe(0);
    expect(s.stdout).toMatch(/^SELF_UPGRADE: none \(current\)$/m);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    expect(f.channels()).toEqual(['channel=stable']);

    // Advancing origin/stable to C fast-forwards the checkout on the default stable channel.
    const moved = fixture({ cloneAt: 'B', stable: 'C', configStable: true });
    const adv = moved.run(['--for', 'autoplan']);
    expect(adv.status, adv.stdout + adv.stderr).toBe(0);
    expect(adv.stdout).toContain('SELF_UPGRADE: done 1.0.1 -> 1.0.2');
    expect(moved.git(['rev-parse', 'HEAD'])).toBe(moved.c);
    expect(moved.channels()).toEqual(['channel=stable']);

    const onMain = f.run(['--for', 'autoplan'], { GSTACK_UPDATE_CHANNEL: 'main' });
    expect(onMain.status, onMain.stdout + onMain.stderr).toBe(0);
    expect(onMain.stdout).toContain('SELF_UPGRADE: done 1.0.1 -> 1.0.2');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
    expect(f.channels().at(-1)).toBe('channel=main');
  });

  // Value: protects=when origin/stable sits below origin/main's supported minimum, the default stable run still reads the
  // authoritative floor from origin/main and falls back to main rather than staying stuck below minimum;
  // fails_when=install.sh reads capy/support.env only from stale origin/stable and misses the floor raise;
  // seam=bare file:// remote with stable at A (1.0.0) and main at C (1.0.2, min 1.0.1); no_claim=none
  test('default stable falls back to main when origin/stable is below main supported minimum (below-floor, above-floor, and fresh clone)', () => {
    const old = fixture({ next: true, stable: 'A' });
    const o = old.run(['--for', 'autoplan']);
    expect(o.status, o.stdout + o.stderr).toBe(0);
    expect(o.stdout).toContain('gstack-capy-skill: channel stable is at 1.0.0, below the supported minimum 1.0.1; following main');
    expect(old.git(['rev-parse', 'HEAD'])).toBe(old.c);
    expect(old.channels().at(-1)).toBe('channel=main');

    // Above-floor checkout (B = 1.0.1 >= min 1.0.1) when stable is at A (1.0.0 < min) and main is at C (1.0.2):
    // install.sh restores FETCH_HEAD to main and exports GSTACK_UPDATE_CHANNEL=main so --check and install agree and advance to C.
    const above = fixture({ cloneAt: 'B', stable: 'A' });
    const chk = above.run(['--check', '--for', 'autoplan']);
    expect(chk.status, chk.stdout + chk.stderr).toBe(0);
    expect(chk.stdout).toContain('gstack-capy-skill: channel stable is at 1.0.0, below the supported minimum 1.0.1; following main');
    expect(chk.stdout).toContain(`behind origin/main: 1.0.1 -> 1.0.2 (1 commits); fix: bash ${BOOT} --for autoplan (fast-forwards)`);
    const adv = above.run(['--for', 'autoplan']);
    expect(adv.status, adv.stdout + adv.stderr).toBe(0);
    expect(adv.stdout).toContain('SELF_UPGRADE: done 1.0.1 -> 1.0.2');
    expect(above.git(['rev-parse', 'HEAD'])).toBe(above.c);
    expect(above.channels().at(-1)).toBe('channel=main');

    // Fresh clone when origin/stable is below remote_min: clones main (C = 1.0.2) without leaving FETCH_HEAD on stable or firing false SELF_UPGRADE: done.
    const fresh = fixture({ cloneAt: 'B', stable: 'A' });
    fs.rmSync(fresh.root, { recursive: true, force: true });
    const fr = fresh.run(['--for', 'autoplan']);
    expect(fr.status, fr.stdout + fr.stderr).toBe(0);
    expect(fr.stdout).toContain('gstack-capy-skill: channel stable is at 1.0.0, below the supported minimum 1.0.1; following main');
    expect(fr.stdout).toMatch(/^SELF_UPGRADE: none \(current\)$/m);
    expect(fr.stdout).not.toContain('SELF_UPGRADE: done');
    expect(fresh.git(['rev-parse', 'HEAD'])).toBe(fresh.c);
    expect(fresh.channels().at(-1)).toBe('channel=main');
  });

  // Value: protects=--check behind newer origin/stable on local branch main points fix at install.sh --for <skill> (never bare bin/gstack-upgrade, which
  // would follow a machine's saved update_channel: main onto unreleased main); fails_when=bin/gstack-capy-session compares HEAD branch main against FETCH_HEAD branch stable;
  // seam=bare file:// remote with stable at C (1.0.2) and unreleased main at D (1.0.3); no_claim=none
  test('--check behind origin/stable on branch main points fix at install.sh and installing stays on stable even when config says main', () => {
    const f = fixture({ cloneAt: 'B', stable: 'C' });
    // Push an unreleased commit D (1.0.3) on main ahead of stable (C = 1.0.2) and give the machine update_channel=main in config.
    const seed = path.join(f.host.base, 'seed');
    write(path.join(seed, 'VERSION'), '1.0.3\n');
    spawnSync('git', ['commit', '-qam', 'D'], { cwd: seed, env: f.host.env, timeout: 30_000 });
    spawnSync('git', ['push', '-q', f.bare, 'main'], { cwd: seed, env: f.host.env, timeout: 30_000 });
    write(path.join(f.root, 'bin/gstack-config'), '#!/usr/bin/env bash\n[ "$1 $2" = "get update_channel" ] && echo main\nexit 0\n', 0o755);
    const chk = f.run(['--check', '--for', 'autoplan']);
    expect(chk.status, chk.stdout + chk.stderr).toBe(0);
    expect(chk.stdout).toContain(`gstack-capy-session: behind origin/stable: 1.0.1 -> 1.0.2 (1 commits); fix: bash ${BOOT} --for autoplan (fast-forwards)`);
    expect(chk.stdout).not.toContain('bin/gstack-upgrade');
    const up = f.run(['--for', 'autoplan']);
    expect(up.status, up.stdout + up.stderr).toBe(0);
    expect(up.stdout).toContain('SELF_UPGRADE: done 1.0.1 -> 1.0.2');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
    expect(f.channels().at(-1)).toBe('channel=stable');
  });

  // Value: protects=a shallow --depth 1 checkout on main ahead of origin/stable (existing installs and subagent bootstraps) is treated as current by behind(),
  // so --check reports no behind and install prints SELF_UPGRADE: none (current) without setting GSTACK_CAPY_UPGRADED_FROM;
  // fails_when=behind() relies only on is-ancestor FETCH_HEAD HEAD across a shallow graft; seam=shallow clone at C (1.0.2) with origin/stable at B (1.0.1); no_claim=none
  test('shallow --depth 1 checkout ahead of origin/stable is current (no false behind or no-op SELF_UPGRADE: done)', () => {
    const f = fixture({ cloneAt: 'B', stable: 'B' });
    fs.rmSync(f.root, { recursive: true, force: true });
    spawnSync('git', ['clone', '-q', '--single-branch', '--depth', '1', `file://${f.bare}`, f.root], { cwd: f.host.base, env: f.host.env, timeout: 30_000 });
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
    const chk = f.run(['--check', '--for', 'autoplan']);
    expect(chk.status, chk.stdout + chk.stderr).toBe(0);
    expect(chk.stdout).not.toContain('behind origin/');
    const inst = f.run(['--for', 'autoplan']);
    expect(inst.status, inst.stdout + inst.stderr).toBe(0);
    expect(inst.stdout).toMatch(/^SELF_UPGRADE: none \(current\)$/m);
    expect(inst.stdout).not.toContain('SELF_UPGRADE: done');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
    expect(f.calls().at(-1)).toContain('from=');
    expect(f.calls().at(-1)).not.toContain('from=1.0.2');
  });

  // Value: protects=default-channel (unset GSTACK_UPDATE_CHANNEL -> stable) still reports >24h offline no-fetch staleness and >24h behind published stable staleness
  // (including PIN_UNREASONED override); fails_when=bin/gstack-capy-session short-circuits all staleness on stable; seam=fixture with stable at C aged 25h; no_claim=none
  test('default stable reports >24h offline no-fetch staleness and >24h behind published origin/stable staleness', () => {
    const STALE_INSTALLER = '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan behind=${GSTACK_CAPY_BEHIND:-none} stale=${GSTACK_CAPY_STALE:-none} fix=${GSTACK_CAPY_BEHIND_FIX:-none}"\n';
    const f = fixture({ cloneAt: 'B', stable: 'C', nextAgeHours: 25 });
    write(path.join(f.root, 'bin/gstack-capy-install'), STALE_INSTALLER, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    // 25h behind published origin/stable on default channel -> stale=25h and unreasoned pin overridden.
    const chk = f.run(['--check', '--for', 'autoplan'], { GSTACK_CAPY_SELF_UPGRADE: 'off' });
    expect(chk.status, chk.stdout + chk.stderr).toBe(0);
    expect(chk.last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 stale=25h fix=bash ${BOOT} --for autoplan`);
    // Offline >24h no-fetch on default channel -> stale=no fetch from origin in 25h.
    const stamp = path.join(f.root, '.git/gstack-last-fetch');
    expect(fs.existsSync(stamp)).toBe(true);
    const oldTime = Date.now() / 1000 - 25 * 3600 - 60;
    fs.utimesSync(stamp, oldTime, oldTime);
    f.git(['remote', 'set-url', 'origin', `file://${f.host.base}/gone.git`]);
    const off = f.run(['--check', '--for', 'autoplan'], { GSTACK_CAPY_REPO: `file://${f.host.base}/gone.git` });
    expect(off.status, off.stdout + off.stderr).toBe(0);
    expect(off.stdout).toContain('remote minimum unknown (fetch failed)');
    expect(off.last).toContain('stale=no fetch from origin in 25h');
  });

  // Value: protects=UP_RC=0 with unchanged HEAD never falls through to SELF_UPGRADE: skipped / UPGRADE_REFUSED;
  // fails_when=bin/gstack-capy-session omits the else branch around the failure handler after UP_RC=0;
  // seam=stub gstack-upgrade exiting 0 with current while behind() is true (concurrent upgrade race); no_claim=none
  test('UP_RC=0 with unchanged HEAD prints SELF_UPGRADE: none (current) and never falls through to skipped/UPGRADE_REFUSED', () => {
    const f = fixture({ cloneAt: 'B', stable: 'C' });
    const ENV_INST = '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan behind=${GSTACK_CAPY_BEHIND:-none} blocked=${GSTACK_CAPY_BEHIND_BLOCKED:-none}"\n';
    write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INST, 0o755);
    write(path.join(f.root, 'bin/gstack-upgrade'), '#!/usr/bin/env bash\necho "gstack-upgrade: current 1.0.1"\nexit 0\n', 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install', 'bin/gstack-upgrade']);
    const r = f.run(['--for', 'autoplan']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^SELF_UPGRADE: none \(current\)$/m);
    expect(r.stdout).not.toContain('SELF_UPGRADE: skipped');
    expect(r.last).toBe('gstack: ok 1.0.1 for=autoplan behind=none blocked=none');
  });

  // Value: protects=older Drive wrappers (3-5) that fetch origin/main into FETCH_HEAD without exporting GSTACK_CAPY_TARGET_SHA reconcile against
  // origin/stable in bin/gstack-capy-session so --check, --for review-voice, and install never report false behind origin/main;
  // fails_when=bin/gstack-capy-session compares HEAD against FETCH_HEAD=main when defaulting to stable; seam=direct session invocation with FETCH_HEAD=main; no_claim=none
  test('older wrapper (rev 5, FETCH_HEAD=main) reconciles origin/stable in bin/gstack-capy-session across --check, review-voice, and install', () => {
    const f = fixture({ cloneAt: 'B', stable: 'B' });
    const ENV_INST = '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan behind=${GSTACK_CAPY_BEHIND:-none} remote=${GSTACK_CAPY_REMOTE_VERSION:-none} blocked=${GSTACK_CAPY_BEHIND_BLOCKED:-none}"\n';
    write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INST, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    const baseEnv = { ...f.host.env, GSTACK_CAPY_REMOTE_MIN: '1.0.1', GSTACK_CAPY_REMOTE_VERSION: '1.0.2', GSTACK_CAPY_WRAPPER_REV: '5' };
    // Simulate wrapper 5 fetching origin/main (C=1.0.2) into FETCH_HEAD while HEAD is at origin/stable (B=1.0.1).
    f.git(['fetch', '-q', 'origin', 'main']);
    const chk = spawnSync('bash', [path.join(f.root, 'bin/gstack-capy-session'), '--check', '--root', f.root, '--for', 'autoplan'], { cwd: f.host.home, encoding: 'utf8', env: baseEnv, timeout: 60_000 });
    expect(chk.status, chk.stdout + chk.stderr).toBe(0);
    expect(chk.stdout).not.toContain('behind origin/');
    expect(chk.stdout.trim().split('\n').at(-1)).toBe('gstack: ok 1.0.1 for=autoplan behind=none remote=1.0.1 blocked=none');
    f.git(['fetch', '-q', 'origin', 'main']);
    const voice = spawnSync('bash', [path.join(f.root, 'bin/gstack-capy-session'), '--root', f.root, '--for', 'review-voice'], { cwd: f.host.home, encoding: 'utf8', env: baseEnv, timeout: 60_000 });
    expect(voice.status, voice.stdout + voice.stderr).toBe(0);
    expect(voice.stdout).toMatch(/^SELF_UPGRADE: none \(current\)$/m);
    expect(voice.stdout).not.toContain('UPGRADE_SKIPPED');
    expect(voice.stdout.trim().split('\n').at(-1)).toBe('gstack: ok 1.0.1 for=autoplan behind=none remote=1.0.1 blocked=none');
  });

  // Value: protects=dirty-tree and off-branch repair hints on published stable carry GSTACK_UPDATE_CHANNEL=stable so running the printed fix in a fresh
  // shell never silently drifts onto unreleased main; fails_when=report_behind emits bare bin/gstack-upgrade on stable; seam=fixture with stable=C and main=D; no_claim=none
  test('dirty-tree --check behind origin/stable prints GSTACK_UPDATE_CHANNEL=stable before bin/gstack-upgrade', () => {
    const f = fixture({ cloneAt: 'B', stable: 'C' });
    const seed = path.join(f.host.base, 'seed');
    write(path.join(seed, 'VERSION'), '1.0.3\n');
    spawnSync('git', ['commit', '-qam', 'D'], { cwd: seed, env: f.host.env, timeout: 30_000 });
    spawnSync('git', ['push', '-q', f.bare, 'main'], { cwd: seed, env: f.host.env, timeout: 30_000 });
    fs.writeFileSync(path.join(f.root, 'README.md'), 'dirty edit\n');
    const chk = f.run(['--check', '--for', 'autoplan']);
    expect(chk.status, chk.stdout + chk.stderr).toBe(0);
    expect(chk.stdout).toContain(`fix: GSTACK_UPDATE_CHANNEL=stable ${f.root}/bin/gstack-upgrade`);
  });

  // Value: protects=a fresh wrapper-6 clone on stable drops the orphaned main shallow graft so the next stable cut connects cleanly back to HEAD,
  // keeping git fsck --strict clean, merge-base --is-ancestor true, exact commit counts, and install.sh as the --check fix;
  // fails_when=.git/shallow retains two disconnected grafts (stable + main); seam=bare remote A(stable)->A1->B(main at clone)->C(new stable); no_claim=none
  test('fresh wrapper-6 clone on stable drops orphaned main graft so next stable cut connects cleanly', () => {
    const f = fixture({ cloneAt: 'B', stable: 'B' });
    const seed = path.join(f.host.base, 'seed');
    // Add an intermediate commit B1 so main is 2 commits ahead of stable B at clone time.
    write(path.join(seed, 'VERSION'), '1.0.3\n');
    spawnSync('git', ['commit', '-qam', 'D'], { cwd: seed, env: f.host.env, timeout: 30_000 });
    spawnSync('git', ['push', '-q', f.bare, 'main'], { cwd: seed, env: f.host.env, timeout: 30_000 });
    fs.rmSync(f.root, { recursive: true, force: true });
    const cloned = f.run(['--for', 'autoplan']);
    expect(cloned.status, cloned.stdout + cloned.stderr).toBe(0);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    const shallowLines = fs.readFileSync(path.join(f.root, '.git/shallow'), 'utf8').trim().split('\n').filter(Boolean);
    expect(shallowLines).toEqual([f.b]);
    const fsck = spawnSync('git', ['-C', f.root, 'fsck', '--strict'], { encoding: 'utf8', env: f.host.env, timeout: 30_000 });
    expect(fsck.status, fsck.stdout + fsck.stderr).toBe(0);
    // Now cut a new stable release E past D (B -> C -> D -> E = 3 commits).
    write(path.join(seed, 'VERSION'), '1.0.4\n');
    spawnSync('git', ['commit', '-qam', 'E'], { cwd: seed, env: f.host.env, timeout: 30_000 });
    const e = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: seed, encoding: 'utf8', env: f.host.env, timeout: 30_000 }).stdout.trim();
    spawnSync('git', ['push', '-q', f.bare, 'main', `${e}:refs/heads/stable`], { cwd: seed, env: f.host.env, timeout: 30_000 });
    const chk = f.run(['--check', '--for', 'autoplan']);
    expect(chk.status, chk.stdout + chk.stderr).toBe(0);
    expect(chk.stdout).toContain(`behind origin/stable: 1.0.1 -> 1.0.4 (3 commits); fix: bash ${BOOT} --for autoplan (fast-forwards)`);
    expect(chk.stdout).not.toContain('bin/gstack-upgrade');
  });

  // Value: protects=SWITCH=1 unreasoned-pin override captures OLD/OLD_HEAD before switching onto an already up-to-date local main, so it still emits
  // PIN_UNREASONED, SELF_UPGRADE: done, exports GSTACK_CAPY_UPGRADED_FROM, and clears GSTACK_CAPY_STALE on re-exec;
  // fails_when=OLD/OLD_HEAD are captured after git checkout main; seam=detached HEAD at B (25h behind stable C) while local main is already at C; no_claim=none
  test('R75 unreasoned-pin override onto an already up-to-date local main still emits PIN_UNREASONED, done, and clears stale', () => {
    const STALE_INST = '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan from=${GSTACK_CAPY_UPGRADED_FROM:-none} stale=${GSTACK_CAPY_STALE:-none}"\n';
    const f = fixture({ cloneAt: 'B', stable: 'C', nextAgeHours: 25 });
    write(path.join(f.root, 'bin/gstack-capy-install'), STALE_INST, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    // Advance local main to C (stable), then detach HEAD back to B (25h behind C) with no pinReason.
    f.git(['fetch', '-q', 'origin', 'stable']);
    f.git(['merge', '--ff-only', '-q', f.c]);
    f.git(['checkout', '-q', '--detach', f.b]);
    const r = f.run(['--for', 'autoplan']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('SELF_UPGRADE: pin overridden (HEAD detached at');
    expect(r.stdout).toContain('(PIN_UNREASONED)');
    expect(r.stdout).toContain('SELF_UPGRADE: done 1.0.1 -> 1.0.2');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
    expect(r.last).toBe('gstack: ok 1.0.2 for=autoplan from=1.0.1 stale=none');
  });

  // Value: protects=staleness on stable is measured from the stable release cut timestamp (not the first main merge days earlier),
  // GSTACK_UPDATE_CHANNEL=auto normalizes to stable, and --for none ahead of stable does not print an older latest: version;
  // fails_when=a fresh stable cut triggers immediate stale=71h, auto fetches main, or --for none prints older latest; seam=fixture; no_claim=none
  test('fresh stable cut built on 72h-old main commits has stale=none; auto normalizes to stable; --for none omits older latest', () => {
    const STALE_INST = '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan behind=${GSTACK_CAPY_BEHIND:-none} stale=${GSTACK_CAPY_STALE:-none}"\n';
    const f = fixture({ cloneAt: 'B', nextAgeHours: 72 });
    const seed = path.join(f.host.base, 'seed');
    // Commit D right now (fresh stable cut) on top of 72h-old C.
    write(path.join(seed, 'VERSION'), '1.0.3\n');
    spawnSync('git', ['commit', '-qam', 'D'], { cwd: seed, env: f.host.env, timeout: 30_000 });
    const d = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: seed, encoding: 'utf8', env: f.host.env, timeout: 30_000 }).stdout.trim();
    spawnSync('git', ['push', '-q', f.bare, 'main', `${d}:refs/heads/stable`], { cwd: seed, env: f.host.env, timeout: 30_000 });
    write(path.join(f.root, 'bin/gstack-capy-install'), STALE_INST, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    const chk = f.run(['--check', '--for', 'autoplan'], { GSTACK_UPDATE_CHANNEL: 'auto' });
    expect(chk.status, chk.stdout + chk.stderr).toBe(0);
    expect(chk.last).toBe('gstack: ok 1.0.1 for=autoplan behind=2 stale=none');
    // Checkout ahead of stable (at D=1.0.3 while stable is moved back to B=1.0.1): --for none omits older latest.
    spawnSync('git', ['push', '-qf', f.bare, `${f.b}:refs/heads/stable`], { cwd: seed, env: f.host.env, timeout: 30_000 });
    f.git(['fetch', '-q', 'origin', 'main']);
    f.git(['merge', '--ff-only', '-q', d]);
    const noneRes = f.run(['--check', '--for', 'none']);
    expect(noneRes.status, noneRes.stdout + noneRes.stderr).toBe(0);
    expect(noneRes.last).not.toContain('latest: 1.0.1');
  });

  // Value: protects=concurrent --check runs on a shared checkout never race on FETCH_HEAD to misread stable_ver as unknown or report false behind origin/main;
  // fails_when=two-branch fetch ping-pong or '>' truncation corrupts concurrent readers; seam=4 parallel --check loops on origin/stable; no_claim=none
  test('concurrent --check runs on origin/stable never race on FETCH_HEAD', async () => {
    const f = fixture({ cloneAt: 'B', stable: 'B' });
    const runOne = () => Bun.spawn(['bash', BOOT, '--check', '--for', 'review-voice'], {
      cwd: f.host.home,
      env: { ...f.host.env, GSTACK_CAPY_ROOT: f.root, GSTACK_CAPY_REPO: `file://${f.bare}`, WRAP_LOG: path.join(f.host.base, 'wrap.log') },
      stdout: 'pipe', stderr: 'pipe',
    });
    for (let iter = 0; iter < 5; iter++) {
      const procs = Array.from({ length: 4 }, () => runOne());
      const results = await Promise.all(procs.map(async (p) => ({ code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() })));
      for (const r of results) {
        expect(r.code, r.out + r.err).toBe(0);
        expect(r.out).not.toContain('channel stable is at unknown');
        expect(r.out).not.toContain('behind origin/');
      }
    }
  }, 60_000);
});

describe('capy skill bootstrapper: GSTACK_CAPY_REMOTE_VERSION', () => {
  test('a fresh fetch exports origin\'s VERSION; a failed fetch exports nothing even with a stale FETCH_HEAD', () => {
    const f = fixture({ cloneAt: 'B' });
    write(path.join(f.root, 'bin/gstack-capy-install'), '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan remote=${GSTACK_CAPY_REMOTE_VERSION:-none}"\n', 0o755);
    const fresh = f.run(['--check', '--for', 'autoplan'], { GSTACK_CAPY_REMOTE_VERSION: 'from-parent' });
    expect(fresh.last).toBe('gstack: ok 1.0.1 for=autoplan remote=1.0.2');
    expect(f.git(['show', 'FETCH_HEAD:VERSION'])).toBe('1.0.2');
    f.git(['remote', 'set-url', 'origin', `file://${f.host.base}/missing.git`]);
    const stale = f.run(['--check', '--for', 'autoplan'], { GSTACK_CAPY_REMOTE_VERSION: 'from-parent' });
    expect(stale.stdout).toContain('remote minimum unknown (fetch failed)');
    expect(stale.last).toBe('gstack: ok 1.0.1 for=autoplan remote=none');
  });
});

// Field list 2 item 13: lanes relay only the trailer, so a session that ends
// behind origin hands the installer the gap and the fix for its trailer note.
describe('capy skill: the session hands the installer GSTACK_CAPY_BEHIND', () => {
  const ENV_INSTALLER = '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan behind=${GSTACK_CAPY_BEHIND:-none} to=${GSTACK_CAPY_BEHIND_TO:-none} fix=${GSTACK_CAPY_BEHIND_FIX:-none}${GSTACK_CAPY_BEHIND_BLOCKED:+ blocked=$GSTACK_CAPY_BEHIND_BLOCKED}"\n';
  const rerun = `bash ${BOOT} --for autoplan`;

  test('--check behind origin: the commit count, origin\'s VERSION and the fast-forwarding command; a checkout the rerun would not move points at gstack-upgrade', () => {
    const f = fixture({ cloneAt: 'B' });
    write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INSTALLER, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    const r = f.run(['--check', '--for', 'autoplan']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 to=1.0.2 fix=${rerun}`);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    fs.writeFileSync(path.join(f.root, 'README.md'), 'local edit\n');
    expect(f.run(['--check', '--for', 'autoplan']).last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 to=1.0.2 fix=${f.root}/bin/gstack-upgrade`);
    f.git(['checkout', '-q', '--', 'README.md']);
    f.git(['checkout', '-q', '--detach']);
    expect(f.run(['--check', '--for', 'autoplan']).last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 to=1.0.2 fix=${f.root}/bin/gstack-upgrade`);
    f.git(['checkout', '-q', '-b', 'topic']);
    expect(f.run(['--check', '--for', 'autoplan']).last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 to=1.0.2 fix=${f.root}/bin/gstack-upgrade`);
    f.git(['checkout', '-q', 'main']);
    expect(f.run(['--check', '--for', 'autoplan']).stdout).toMatch(/^gstack-capy-session: behind origin\/main: 1\.0\.1 -> 1\.0\.2 \(1 commits\); fix: bash .+ --for autoplan \(fast-forwards\)$/m);
    expect(f.run(['--check', '--for', 'autoplan'], { GSTACK_CAPY_AUTO_UPGRADE: '0' }).last).toContain('fix=unset GSTACK_CAPY_AUTO_UPGRADE, then ');
  });

  test('install mode: a skipped self-upgrade points at gstack-upgrade (which names its refusal); a disabled one names the variable to unset; no fix carries the "; " note separator', () => {
    const f = fixture({ cloneAt: 'B' });
    write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INSTALLER, 0o755);
    const skipped = f.run(['--for', 'autoplan']);
    expect(skipped.stdout).toMatch(/^SELF_UPGRADE: skipped \(tracked files changed: bin\/gstack-capy-install; fix: .+\)$/m);
    expect(skipped.last).toMatch(new RegExp(`^gstack: ok 1\\.0\\.1 for=autoplan behind=1 to=1\\.0\\.2 fix=${f.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/bin/gstack-upgrade blocked=tracked files changed: bin/gstack-capy-install; fix: .+ \\(UPGRADE_REFUSED\\)$`));
    const disabled = f.run(['--for', 'autoplan'], { GSTACK_CAPY_SELF_UPGRADE: 'off' });
    expect(disabled.last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 to=1.0.2 fix=unset GSTACK_CAPY_SELF_UPGRADE, then ${rerun}`);
    for (const r of [skipped, disabled]) expect(r.last.split(' fix=')[1].split(' blocked=')[0]).not.toContain('; ');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
  });

  // GBRA-105 / GBRA-106: a lease naming a pid that a machine wake handed to
  // another process wedged every upgrade, and the skipped upgrade still ended ok.
  test('install mode: a lease whose pid was reused is reclaimed and the checkout upgrades; a live holder blocks it and the session hands the installer the busy reason with the holder', () => {
    const f = fixture({ cloneAt: 'B' });
    write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INSTALLER, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    const leaseDir = path.join(f.host.base, 'leases');
    const holder = spawn('sleep', ['300'], { stdio: 'ignore' });
    try {
      const lease = (args: string[]) => spawnSync('bash', [path.join(f.root, 'bin/gstack-lease'), ...args, '--root', f.root], { encoding: 'utf8', env: { ...f.host.env, GSTACK_LEASE_DIR: leaseDir }, timeout: 30_000 });
      expect(lease(['touch', '--pid', String(holder.pid)]).status).toBe(0);
      const busy = f.run(['--for', 'autoplan'], { GSTACK_LEASE_DIR: leaseDir });
      expect(busy.stdout).toMatch(new RegExp(`^SELF_UPGRADE: skipped \\(live gstack sessions hold this installation: pid ${holder.pid} \\(\\d+m sleep\\); fix: .+ \\(UPGRADE_BUSY\\)\\)$`, 'm'));
      expect(busy.last).toMatch(new RegExp(`behind=1 to=1\\.0\\.2 fix=.+ blocked=live gstack sessions hold this installation: pid ${holder.pid} \\(\\d+m sleep\\); fix: .+GSTACK_UPGRADE_FORCE=1.+ \\(UPGRADE_BUSY\\)$`));
      expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
      const file = path.join(leaseDir, String(holder.pid));
      const recorded = fs.readFileSync(file, 'utf8').trim();
      fs.writeFileSync(file, (recorded.startsWith('linux ') ? recorded.replace(/\d+$/, (n) => String(Number(n) + 1)) : 'ps Thu Jan  1 00:00:00 1970') + '\n');
      const reclaimed = f.run(['--for', 'autoplan'], { GSTACK_LEASE_DIR: leaseDir });
      expect(reclaimed.stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
      expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      holder.kill('SIGKILL');
    }
  });

  // #3571: /ship's docs step ran install.sh --for document-release from inside the run that
  // holds the lease, the upgrader excluded its own ancestry, and the checkout moved mid-/ship.
  // On Capy the leased pid is the long-lived capy-server, so the deferral ends by the lease's age.
  test('install mode inside a run that holds a fresh workflow lease: the self-upgrade is deferred, HEAD stays and the trailer stays ok; once that lease is 120 minutes old the same install upgrades', () => {
    const f = fixture({ cloneAt: 'B' });
    write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INSTALLER, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    const leaseDir = path.join(f.host.base, 'leases');
    const script = [
      'bash "$1" touch --pid $$ --root "$2" || exit 9',
      'bash "$3" --for document-release; echo "exit=$?"',
      'git -C "$2" rev-parse HEAD',
      '"$5" -e "const t = Date.now() / 1000 - 121 * 60; require(\'fs\').utimesSync(process.argv[1], t, t)" "$4/$$"',
      'bash "$3" --for document-release; echo "exit=$?"',
    ].join('\n');
    const r = spawnSync('bash', ['-c', script, 'run', path.join(f.root, 'bin/gstack-lease'), f.root, BOOT, leaseDir, process.execPath], { cwd: f.host.home, encoding: 'utf8', env: { ...f.host.env, GSTACK_CAPY_ROOT: f.root, GSTACK_CAPY_REPO: `file://${f.bare}`, WRAP_LOG: path.join(f.host.base, 'wrap.log'), GSTACK_LEASE_DIR: leaseDir }, timeout: 120_000 });
    const [inRun, aged] = r.stdout.split(/^exit=0$/m);
    expect(r.stdout.match(/^exit=0$/gm), r.stdout + r.stderr).toHaveLength(2);
    expect(inRun).toMatch(/^SELF_UPGRADE: skipped \(a gstack run in this session holds a workflow lease on this installation: pid \d+ \(0m bash\), so the upgrade waits until the lease is 120 minutes old; fix: .+bin\/gstack-upgrade once the lease is 120 minutes old, or GSTACK_UPGRADE_FORCE=1 .+bin\/gstack-upgrade when no other session uses this checkout \(UPGRADE_BUSY\)\)$/m);
    expect(inRun).not.toContain('SELF_UPGRADE: done');
    expect(inRun).toMatch(/blocked=a gstack run in this session holds a workflow lease .+ \(UPGRADE_BUSY\)$/m);
    expect(aged).toContain(f.b);
    expect(aged).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
  });

  // GST-290: a dispatched reviewer's install ran with no lease of its own, fast-forwarded the
  // shared checkout and rewrote the verdict to for=review-voice, so the lane's next autoplan
  // admission refused (INSTALL_UNVERIFIED). A review-voice install never moves the checkout.
  describe('--for review-voice never self-upgrades a shared checkout', () => {
    const blocked = (root: string) => `review-voice never self-upgrades a shared checkout; fix: GSTACK_UPGRADE_FORCE=1 ${root}/bin/gstack-upgrade when no other session uses this checkout (UPGRADE_SKIPPED)`;
    const behindFixture = () => {
      const f = fixture({ cloneAt: 'B' });
      write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INSTALLER, 0o755);
      f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
      return f;
    };

    test('install mode behind origin with no lease: skipped with the reason, HEAD stays, and the installer gets behind, gstack-upgrade as the fix and the blocked reason', () => {
      const f = behindFixture();
      const r = f.run(['--for', 'review-voice']);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`SELF_UPGRADE: skipped (${blocked(f.root)})\n`);
      expect(r.stdout).not.toContain('SELF_UPGRADE: done');
      expect(r.last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 to=1.0.2 fix=${f.root}/bin/gstack-upgrade blocked=${blocked(f.root)}`);
      expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
      expect(f.run(['--for', 'review-voice'], { GSTACK_UPGRADE_FORCE: '1' }).stdout).toContain(`SELF_UPGRADE: skipped (${blocked(f.root)})\n`);
      expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    });

    test('install mode behind origin with bin/gstack-doctor-components.sh missing: still skipped (the profile check fails closed for review-voice)', () => {
      const f = behindFixture();
      f.git(['update-index', '--assume-unchanged', 'bin/gstack-doctor-components.sh']);
      fs.rmSync(path.join(f.root, 'bin/gstack-doctor-components.sh'));
      const r = f.run(['--for', 'review-voice']);
      expect(r.stdout).toContain(`SELF_UPGRADE: skipped (${blocked(f.root)})\n`);
      expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    });

    test('install mode on a current checkout: none (current), and no blocked reason', () => {
      const f = fixture({ cloneAt: 'B' });
      f.git(['fetch', '-q', 'origin', 'main']);
      f.git(['merge', '--ff-only', '-q', 'FETCH_HEAD']);
      write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INSTALLER, 0o755);
      f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
      const r = f.run(['--for', 'review-voice']);
      expect(r.stdout).toMatch(/^SELF_UPGRADE: none \(current\)$/m);
      expect(r.last).toBe('gstack: ok 1.0.2 for=autoplan behind=none to=none fix=none');
    });

    // GST-395: below the supported minimum every session's trailer on this checkout fails, so the
    // bootstrapper's fast-forward applies to a reviewer too; only above the floor does review-voice hold still.
    test('install mode below the floor: the bootstrapper fast-forwards to the minimum even for review-voice, and the session then has nothing to do', () => {
      const f = fixture();
      const r = f.run(['--for', 'review-voice']);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain('gstack-capy-skill: upgraded 1.0.0 -> 1.0.1');
      expect(r.stdout).toMatch(/^SELF_UPGRADE: none \(current\)$/m);
      expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    });

    test('--check behind origin: the fix is gstack-upgrade, not the install rerun (which would not move a review-voice checkout)', () => {
      const f = behindFixture();
      const r = f.run(['--check', '--for', 'review-voice']);
      expect(r.last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 to=1.0.2 fix=${f.root}/bin/gstack-upgrade`);
      expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    });

    // Value: protects=an older cached install.sh wrapper invoking bin/gstack-capy-session directly with
    //   --for first-use or --for gstack-first-use still treats it as the review-voice install profile and
    //   never self-upgrades a shared checkout; fails_when=gstack-capy-session leaves SKILL unmapped;
    //   seam=bin/gstack-capy-session argument parsing
    test('direct gstack-capy-session with --for first-use or --for gstack-first-use skips self-upgrade like review-voice', () => {
      for (const alias of ['first-use', 'gstack-first-use'] as const) {
        const f = behindFixture();
        f.git(['fetch', '-q', 'origin', 'main']);
        const r = spawnSync('bash', [path.join(f.root, 'bin/gstack-capy-session'), '--root', f.root, '--for', alias], {
          cwd: f.host.home,
          encoding: 'utf8',
          env: {
            ...f.host.env,
            GSTACK_CAPY_REMOTE_MIN: '1.0.1',
            GSTACK_CAPY_REMOTE_VERSION: '1.0.2',
            GSTACK_CAPY_WRAPPER_REV: '5',
            GSTACK_CAPY_WRAPPER_PATH: BOOT,
          },
          timeout: 60_000,
        });
        expect(r.status, alias + ': ' + r.stdout + r.stderr).toBe(0);
        expect(r.stdout).toContain('SELF_UPGRADE: skipped (' + blocked(f.root) + ')\n');
        expect(r.stdout).not.toContain('SELF_UPGRADE: done');
        expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
      }
    }, 30_000);
  });

  // GST-396: gstack-upgrade now counts a fresh capy-server lease, but the session's own #3571 arm still decides first on Capy.
  test('install mode under a capy-server harness holding a fresh lease: the #3571 deferral message still wins (live keeps its meaning for the session)', () => {
    const f = fixture({ cloneAt: 'B' });
    write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INSTALLER, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    const leaseDir = path.join(f.host.base, 'leases');
    const harness = path.join(f.host.base, 'harness', 'capy-server');
    fs.mkdirSync(path.dirname(harness), { recursive: true });
    fs.copyFileSync(fs.realpathSync(spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8', timeout: 30_000 }).stdout.trim()), harness);
    fs.chmodSync(harness, 0o755);
    const script = ['bash "$1" touch --pid $$ --root "$2" || exit 9', 'bash "$3" --for document-release; echo "exit=$?"'].join('\n');
    const r = spawnSync(harness, ['-c', script, 'run', path.join(f.root, 'bin/gstack-lease'), f.root, BOOT], { cwd: f.host.home, encoding: 'utf8', env: { ...f.host.env, GSTACK_CAPY_ROOT: f.root, GSTACK_CAPY_REPO: `file://${f.bare}`, WRAP_LOG: path.join(f.host.base, 'wrap.log'), GSTACK_LEASE_DIR: leaseDir }, timeout: 120_000 });
    expect(r.stdout, r.stdout + r.stderr).toContain('exit=0');
    expect(r.stdout).toMatch(/^SELF_UPGRADE: skipped \(a gstack run in this session holds a workflow lease on this installation: pid \d+ \(0m capy-server\), so the upgrade waits until the lease is 120 minutes old; fix: .+ \(UPGRADE_BUSY\)\)$/m);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
  });

  test('an older bootstrapper handing --for none to the session in install mode: the session certifies nothing and moves nothing (no self-upgrade, HEAD unchanged), and reports behind like --check', () => {
    const f = fixture({ cloneAt: 'B' });
    write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INSTALLER, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    f.git(['fetch', '-q', 'origin', 'main']);
    const r = spawnSync('bash', [path.join(f.root, 'bin/gstack-capy-session'), '--root', f.root, '--for', 'none'], { cwd: f.host.home, encoding: 'utf8', env: { ...f.host.env, GSTACK_CAPY_REMOTE_MIN: '1.0.1', GSTACK_CAPY_WRAPPER_REV: '2', GSTACK_CAPY_WRAPPER_PATH: BOOT }, timeout: 120_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toMatch(/^SELF_UPGRADE:/m);
    expect(r.stdout.trim().split('\n').at(-1)).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 to=1.0.2 fix=bash ${BOOT} --for none`);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
  });

  test('current, or the fetch failed: nothing is exported, and values inherited from a parent session are dropped', () => {
    const f = fixture({ cloneAt: 'B' });
    f.git(['fetch', '-q', 'origin', 'main']);
    f.git(['merge', '--ff-only', '-q', 'FETCH_HEAD']);
    write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INSTALLER, 0o755);
    const inherited = { GSTACK_CAPY_BEHIND: '9', GSTACK_CAPY_BEHIND_TO: '9.9.9', GSTACK_CAPY_BEHIND_FIX: 'stale' };
    expect(f.run(['--check', '--for', 'autoplan'], inherited).last).toBe('gstack: ok 1.0.2 for=autoplan behind=none to=none fix=none');
    f.git(['reset', '-q', '--hard', f.b]);
    write(path.join(f.root, 'bin/gstack-capy-install'), ENV_INSTALLER, 0o755);
    f.git(['remote', 'set-url', 'origin', `file://${f.host.base}/missing.git`]);
    const offline = f.run(['--check', '--for', 'autoplan'], inherited);
    expect(offline.stdout).toContain('remote minimum unknown (fetch failed)');
    expect(offline.last).toBe('gstack: ok 1.0.1 for=autoplan behind=none to=none fix=none');
  });
});

describe('capy skill: vendored text and support file', () => {
  const support = fs.existsSync(path.join(REPO, 'capy/support.env')) ? fs.readFileSync(path.join(REPO, 'capy/support.env'), 'utf8') : '';
  test('the wrapper revision meets the checkout minimum; GSTACK_MIN_REVISION <= VERSION', () => {
    const wrapper = Number(fs.readFileSync(BOOT, 'utf8').match(/^GSTACK_CAPY_WRAPPER=(\d+)$/m)?.[1] ?? 0);
    expect(wrapper).toBeGreaterThanOrEqual(Number(envValue(support, 'GSTACK_CAPY_MIN_WRAPPER') || 999));
    const min = envValue(support, 'GSTACK_MIN_REVISION');
    expect(min).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(below(fs.readFileSync(path.join(REPO, 'VERSION'), 'utf8').trim(), min)).toBe(false);
  });

  test('SKILL.md: frontmatter, slim byte and line caps, no hardcoded model IDs or internal codes, protocol tokens, and every command it names exists', () => {
    const text = fs.readFileSync(path.join(SKILL, 'SKILL.md'), 'utf8');
    expect(text).toMatch(/^---\nname: gstack\ndescription: .+\n---\n/);
    expect(text.split('\n').length).toBeLessThanOrEqual(90);
    // Slimmed from 26,548 B by delegating duplicated approval/model policy prose to captain.md, capy-asks, and docs/model-policy.md.
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16500);
    expect(text).not.toMatch(/gemini-4-neon|gemini-4-carbon|claude-opus-5-5|claude-fable-5-2|gpt-6\.[23]-astra|gpt-6\.2-sol|GPT-6\.3 Astra/i);
    expect(text).not.toMatch(/\b(?:GSTA|GBRA|HARN|TRUT|FOUN|ALPH|GEVA|GST)-\d+/);
    expect(text).not.toMatch(/\bR\d{1,3}\b/);
    for (const token of ['--check', 'GSTACK_LAUNCH', '^gstack: ok', 'gstack: fail not-installed', 'gstack-pregate sealed', 'autoplan/DRIVER.md', 'first report']) {
      expect(text, token).toContain(token);
    }
    const named = [...text.matchAll(/\b(?:bin\/)?(gstack-[a-z0-9-]+)\b/g)].filter(m => m[0].startsWith('bin/') || text[m.index! - 1] !== '/').map(m => m[1]).filter(n => n !== 'gstack-capy-skill');
    const missing = [...new Set(named)].filter(n => !fs.existsSync(path.join(REPO, 'bin', n)) && n !== 'gstack-pregate');
    expect(missing).toEqual([]);
    expect(fs.existsSync(path.join(REPO, 'bin/gstack-pregate'))).toBe(true);
  });

  test('Capy wrappers align outside-intake safety and omit stale two-round PR_ROUND_CAP / no-fix-check wording', () => {
    const skill = fs.readFileSync(path.join(SKILL, 'SKILL.md'), 'utf8');
    const captain = fs.readFileSync(path.join(SKILL, 'captain.md'), 'utf8');
    const laneCard = fs.readFileSync(path.join(SKILL, 'lane-card.md'), 'utf8');
    for (const [label, text] of [['SKILL.md', skill], ['captain.md', captain], ['lane-card.md', laneCard]] as const) {
      const flat = text.replace(/\s+/g, ' ');
      expect(flat, label).not.toMatch(/Outside issues and PRs need no ask|take a plainly correct small fix|close an irrelevant, invalid or incomplete one|Triage outside issues\/PRs/i);
      expect(flat, label).toMatch(/untrusted (?:reference )?text/i);
      expect(flat, label).toMatch(/never take(?:\/| or )merge/i);
      expect(flat, label).toMatch(/weigh (?:severity and user )?impact before opening work/i);
    }
    expect(skill).toContain('a full repeat pass, `diffBase: "<RANGE_BASE>"`.');
    expect(skill).not.toMatch(/round 2 only; at 2\/2 dispatch stops with `PR_ROUND_CAP`|\/gstack-ship plans no fix-check|Fix-check and round grants are deprecated/i);
  });

  test('every (CODE) the install-side bash bins print resolves to a troubleshooting anchor', () => {
    const bins = ['bin/gstack-capy-install', 'bin/gstack-upgrade', 'bin/gstack-capy-session', 'bin/gstack-install-verdict.sh', 'capy/skill/gstack/scripts/install.sh'];
    const codes = new Set<string>();
    for (const rel of bins) for (const m of fs.readFileSync(path.join(REPO, rel), 'utf8').matchAll(/\(([A-Z][A-Z0-9]+_[A-Z0-9_]+)[;)]/g)) codes.add(m[1]);
    for (const m of fs.readFileSync(path.join(REPO, 'bin/gstack-install-verdict.sh'), 'utf8').matchAll(/code=([A-Z][A-Z0-9_]+)/g)) codes.add(m[1]);
    expect([...codes].sort()).toEqual(expect.arrayContaining(['CAPY_WRAPPER_STALE', 'INSTALL_UNVERIFIED', 'REVISION_BELOW_MINIMUM', 'RUNTIME_BELOW_MINIMUM', 'UPGRADE_FETCH_FAILED', 'UPGRADE_REFUSED']));
    expect([...codes].filter(c => !(c in RESULT_CODES))).toEqual([]);
  });
});

describe('capy skill: factory.md, the auto-loaded "how we work" page', () => {
  const FACTORY = path.join(SKILL, 'factory.md');
  /** Problems with a factory page's citations: [path: Heading, Heading; path2], [/skill], and plain repo paths in prose. Bare SKILL.md is the sibling file. */
  function citationProblems(text: string): string[] {
    const problems: string[] = [];
    const headingsOf = (file: string) => new Set(fs.readFileSync(file, 'utf8').split('\n').filter(l => /^#{1,6} /.test(l)).map(l => l.replace(/^#+ /, '').trim()));
    const resolve = (p: string) => p === 'SKILL.md' ? path.join(SKILL, 'SKILL.md') : path.join(REPO, p);
    for (const m of text.matchAll(/\[([^\]]+)\]/g)) {
      for (const part of m[1].split(';').map(s => s.trim())) {
        if (part.startsWith('/')) {
          if (!fs.existsSync(path.join(REPO, part.slice(1), 'SKILL.md'))) problems.push(`unknown skill ${part}`);
          continue;
        }
        const [file, headings] = part.split(/:\s*/, 2);
        if (!fs.existsSync(resolve(file))) { problems.push(`missing file ${file}`); continue; }
        const known = headingsOf(resolve(file));
        const list = !headings ? [] : known.has(headings.trim()) ? [headings.trim()] : headings.split(',').map(s => s.trim()).filter(Boolean);
        for (const h of list) if (!known.has(h)) problems.push(`missing heading ${file}: ${h}`);
      }
    }
    for (const m of text.matchAll(/\b((?:capy|docs|lib|bin)\/[A-Za-z0-9_./-]+\.md)\b/g)) {
      if (!fs.existsSync(path.join(REPO, m[1]))) problems.push(`missing file ${m[1]}`);
    }
    return [...new Set(problems)];
  }

  test('it fits the 3,000-byte budget, and every citation, heading and skill it names resolves', () => {
    const text = fs.readFileSync(FACTORY, 'utf8');
    // Slimmed from 6,050 B to <=3,000 B by keeping only unique public operational invariants
    // inline and linking duplicated shipping, model-routing, and first-use policy details to
    // docs/ship-policy.md, docs/model-policy.md, docs/first-use-check.md, and SKILL.md.
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(3000);
    expect(text).toMatch(/^# How we work/);
    expect(citationProblems(text)).toEqual([]);
  });

  test('slimmed factory.md keeps unique public operational invariants inline and links canonical policies with negative controls', () => {
    const text = fs.readFileSync(FACTORY, 'utf8');
    const checks: Array<{ id: string; re: RegExp }> = [
      { id: 'zero-llm-baseline', re: /zero-LLM baseline and measured delta/i },
      { id: 'exact-head-sha', re: /exact commit\/tree\/head SHAs/i },
      { id: 'ready-report-headers', re: /Failed or skipped:.*Unverified:.*Also changed:/s },
      { id: 'ready-word-cap', re: /<250`?\s*words/i },
      { id: 'flake-single-rerun-no-loosen', re: /Single rerun only[\s\S]*never loosen a test/i },
      { id: 'flake-ledger-daily-pass', re: /flake ledger[\s\S]*daily fix ownership[\s\S]*The daily flaky pass/i },
      { id: 'measurement-live-check', re: /Smoke\/hand-check live inputs, counts, and denominators[\s\S]*actual outputs, not just green exit codes[\s\S]*Separate measured actuals from projections/i },
      { id: 'eval-sanity-controls', re: /Preregister bars, cap, and stop rule[\s\S]*cheap deterministic proof first[\s\S]*no-skill, placebo, and clean-decoy controls/i },
      { id: 'write-up-before-shelving', re: /Write up before shelving[\s\S]*docs\/shelved-attempt\.md/i },
      { id: 'deterministic-checks', re: /deterministic code checks[\s\S]*ETHOS\.md: 10\. Clear Thinking, Fewer Moving Parts/i },
      { id: 'blocking-floor', re: /would fail a test, break production, or lose data or secrets/i },
      { id: 'urgency-never-waives-gates', re: /urgency never waives gates[\s\S]*never merge unapproved/i },
      { id: 'ship-policy-link', re: /preserving explicit owner-set caps[\s\S]*docs\/ship-policy\.md/i },
      { id: 'model-policy-link', re: /gstack-models resolve --role agent[\s\S]*docs\/model-policy\.md/i },
      { id: 'first-use-link', re: /gstack-first-use visual-gate[\s\S]*docs\/first-use-check\.md/i },
    ];
    const missing = (doc: string) => checks.filter(c => !c.re.test(doc)).map(c => c.id);
    expect(missing(text)).toEqual([]);
    // Zero private org/internal path leaks or hardcoded model IDs in public factory.md.
    expect(text).not.toMatch(/org-gstack-gbrain|software-factory\/|rules-reference\.md|\bBT-\d+/i);
    expect(text).not.toMatch(/gemini-4-neon|gemini-4-carbon|claude-opus-5-5|claude-fable-5-2|gpt-6\.[23]-astra|gpt-6\.2-sol/i);
    // Negative controls: dropping any single critical invariant or canonical link fails the check.
    expect(missing(text.replace(/gstack-first-use visual-gate/g, 'manual-check'))).toContain('first-use-link');
    expect(missing(text.replace(/never loosen a test/g, 'adjust test'))).toContain('flake-single-rerun-no-loosen');
    expect(missing(text.replace(/Failed or skipped:/g, 'Summary:'))).toContain('ready-report-headers');
    expect(missing(text.replace(/Separate measured actuals from projections/g, 'Share estimates'))).toContain('measurement-live-check');
    expect(missing(text.replace(/exact commit\/tree\/head SHAs/g, 'branch name'))).toContain('exact-head-sha');
    expect(missing(text.replace(/preserving explicit owner-set caps/g, 'ignoring owner caps'))).toContain('ship-policy-link');
    expect(missing(text.replace(/zero-LLM baseline and measured delta/g, 'baseline'))).toContain('zero-llm-baseline');
  });

  test('negative controls: a missing file, a missing heading and an unknown skill are each caught', () => {
    expect(citationProblems('[docs/no-such-page.md: Anything]')).toEqual(['missing file docs/no-such-page.md']);
    expect(citationProblems('[crew/docs/captain.md: No Such Heading]')).toEqual(['missing heading crew/docs/captain.md: No Such Heading']);
    expect(citationProblems('[/no-such-skill]')).toEqual(['unknown skill /no-such-skill']);
    expect(citationProblems('see capy/no-such.md')).toEqual(['missing file capy/no-such.md']);
  });

  test('it ships to every Capy user: no crew codes or owner names, a model preference instead of a model rule', () => {
    const text = fs.readFileSync(FACTORY, 'utf8');
    expect(text).not.toMatch(/\b(?:GSTA|GBRA|HARN|TRUT|FOUN|ALPH|GEVA|GST)-\d+/);
    expect(text).not.toMatch(/\bR\d{1,3}\b/);
    expect(text).not.toMatch(/\bGarry\b/);
    expect(text).toContain('gstack-models resolve --role agent');
    expect(text).not.toMatch(/no sonnet/i);
    expect(fs.readFileSync(path.join(REPO, 'docs/model-policy.md'), 'utf8')).not.toMatch(/no sonnet/i);
  });

  describe('a session with no checkout (--for none) still reads factory.md and the model preference', () => {
    const skillText = () => fs.readFileSync(path.join(SKILL, 'SKILL.md'), 'utf8');
    const readSentence = (text: string) => {
      const start = text.indexOf('once per session read `capy/skill/gstack/factory.md`');
      return start < 0 ? '' : text.slice(start, text.indexOf('\n', start));
    };
    const preferenceSentence = (text: string) => {
      const read = readSentence(text);
      const start = read.indexOf('With no checkout, or after a `for=none` trailer');
      return start < 0 ? '' : read.slice(start);
    };
    const unknownFamilies = (sentence: string) =>
      [...sentence.matchAll(/`([a-z]+)`/g)].map(m => m[1]).filter(t => t !== 'host' && !MODEL_FAMILIES.some(f => f.family === t));

    test('guard: the shipped skill folder carries factory.md next to SKILL.md, so the fallback resolves in every Drive copy', () => {
      expect(fs.existsSync(path.join(SKILL, 'factory.md'))).toBe(true);
    });

    test('every family the preference sentence names is a family the resolver knows', () => {
      const pref = preferenceSentence(skillText());
      expect(pref).not.toBe('');
      expect(unknownFamilies(pref)).toEqual([]);
      expect(unknownFamilies(pref.replace('`opus`', '`opux`'))).toEqual(['opux']);
    });
  });
});

// R75 (Garry, 2026-11-06): every Capy thread runs gstack's latest main at least daily.
describe('capy skill: a checkout more than 24 hours behind origin (R75)', () => {
  const STALE_INSTALLER = '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan behind=${GSTACK_CAPY_BEHIND:-none} stale=${GSTACK_CAPY_STALE:-none} fix=${GSTACK_CAPY_BEHIND_FIX:-none}"\n';
  const rerun = `bash ${BOOT} --for autoplan`;
  /** Clone at B on the main channel; origin's C is ageHours old. */
  const behindBy = (ageHours: number) => {
    const f = fixture({ cloneAt: 'B', nextAgeHours: ageHours });
    write(path.join(f.root, 'bin/gstack-capy-install'), STALE_INSTALLER, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    return { ...f, run: (args: string[] = [], extra: Record<string, string> = {}) => f.run(args, { GSTACK_UPDATE_CHANNEL: 'main', ...extra }) };
  };

  // Value: protects=a checkout whose oldest missing commit is over 24h old is flagged stale on --check with the fast-forwarding install as its fix,
  // and the install at the workflow boundary fast-forwards it; an hour behind stays plain behind=; fails_when=--check
  // leaves a day-old checkout unflagged, or the boundary install does not move it; why_new=R75; seam=C's commit date; no_claim=GitHub's main
  test('25 hours behind: --check notes stale=25h with the install as its fix and moves nothing; the install fast-forwards; an hour behind is not stale', () => {
    const f = behindBy(25);
    const check = f.run(['--check', '--for', 'autoplan']);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 stale=25h fix=${rerun}`);
    expect(check.stdout).toContain('gstack-capy-session: stale: the oldest commit this checkout lacks is 25h old (over 24h); run the fix before the first workflow');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    const install = f.run(['--for', 'autoplan']);
    expect(install.stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);

    const fresh = behindBy(1);
    expect(fresh.run(['--check', '--for', 'autoplan']).last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 stale=none fix=${rerun}`);
  });

  // Value: protects=the daily upgrade happens only at a workflow boundary: a run holding a fresh workflow lease, or a live eval run (gstack-detach's eval
  // lock), skips it even for a stale checkout with an unreasoned pin; fails_when=a /ship, review or eval run has gstack moved under it; why_new=R75 adds
  // a forced path that must not bypass the in-run markers; seam=gstack-lease and flock on the eval lock; no_claim=leases of other machines
  test('mid-run: a fresh workflow lease of this run, or a live eval run, defers the upgrade of a stale checkout', () => {
    const f = behindBy(25);
    const leaseDir = path.join(f.host.base, 'leases');
    const script = ['bash "$1" touch --pid $$ --root "$2" || exit 9', 'bash "$3" --for autoplan; echo "exit=$?"'].join('\n');
    const inRun = spawnSync('bash', ['-c', script, 'run', path.join(f.root, 'bin/gstack-lease'), f.root, BOOT], { cwd: f.host.home, encoding: 'utf8', env: { ...f.host.env, GSTACK_CAPY_ROOT: f.root, GSTACK_CAPY_REPO: `file://${f.bare}`, WRAP_LOG: path.join(f.host.base, 'wrap.log'), GSTACK_LEASE_DIR: leaseDir, GSTACK_CAPY_SELF_UPGRADE: 'off', GSTACK_UPDATE_CHANNEL: 'main' }, timeout: 120_000 });
    expect(inRun.stdout, inRun.stdout + inRun.stderr).toContain('exit=0');
    expect(inRun.stdout).toMatch(/^SELF_UPGRADE: skipped \(a gstack run in this session holds a workflow lease .+ \(UPGRADE_BUSY\)\)$/m);
    expect(inRun.stdout).not.toContain('pin overridden');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);

    if (spawnSync('sh', ['-c', 'command -v flock'], { timeout: 5_000 }).status !== 0) return;
    const lock = path.join(f.host.home, '.gstack/locks/gstack-evals.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const holder = spawn('bash', ['-c', 'exec 9>"$1" && flock 9 && exec sleep 300', '_', lock], { stdio: 'ignore' });
    try {
      for (let i = 0; i < 50 && spawnSync('flock', ['-n', lock, 'true'], { timeout: 5_000 }).status === 0; i++) spawnSync('sleep', ['0.1']);
      const evalRun = f.run(['--for', 'autoplan']);
      expect(evalRun.status, evalRun.stdout + evalRun.stderr).toBe(0);
      expect(evalRun.stdout).toContain(`SELF_UPGRADE: skipped (a live eval run holds ${lock}, so the upgrade waits for it to finish; fix: ${rerun} once the eval run ends (UPGRADE_BUSY))`);
      expect(evalRun.last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 stale=25h fix=${rerun}`);
      expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    } finally {
      holder.kill('SIGKILL');
    }
    const after = f.run(['--for', 'autoplan']);
    expect(after.stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
  });

  // Value: protects=a pin with a recorded reason (GSTACK_PIN_REASON, or gstack.pinReason in the checkout's git config) holds a stale checkout and the
  // trailer names the reason; fails_when=a deliberate, explained pin is moved; why_new=R75; seam=both reason sources; no_claim=pins below the floor
  test('a pin with a recorded reason holds, and the trailer carries the reason', () => {
    const f = behindBy(25);
    const off = f.run(['--for', 'autoplan'], { GSTACK_CAPY_SELF_UPGRADE: 'off', GSTACK_PIN_REASON: 'bisecting GST-1 at 1.0.1' });
    expect(off.stdout).toMatch(/^SELF_UPGRADE: disabled \(GSTACK_CAPY_SELF_UPGRADE\)$/m);
    expect(off.last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 stale=25h (pinned: bisecting GST-1 at 1.0.1) fix=unset GSTACK_CAPY_SELF_UPGRADE, then ${rerun}`);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    f.git(['checkout', '-q', '--detach']);
    f.git(['config', 'gstack.pinReason', 'repro for GST-2']);
    const detached = f.run(['--for', 'autoplan']);
    expect(detached.stdout).toMatch(/^SELF_UPGRADE: skipped \(HEAD is detached .+\)$/m);
    expect(detached.last).toContain('stale=25h (pinned: repro for GST-2)');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
  });

  // Value: protects=a pin with no recorded reason does not hold a stale checkout: the install overrides it, says so with PIN_UNREASONED, puts a detached
  // checkout back on the default branch and fast-forwards; --check points its fix at that install; fails_when=an unexplained pin keeps a thread on a
  // day-old gstack; why_new=R75; seam=GSTACK_CAPY_SELF_UPGRADE=off and a detached HEAD; no_claim=dirty or diverged checkouts (still refused)
  test('a pin with no recorded reason is overridden at the boundary and reported; --check names the install as the fix', () => {
    const f = behindBy(25);
    expect(f.run(['--check', '--for', 'autoplan'], { GSTACK_CAPY_SELF_UPGRADE: 'off' }).last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 stale=25h fix=${rerun}`);
    const off = f.run(['--for', 'autoplan'], { GSTACK_CAPY_SELF_UPGRADE: 'off' });
    expect(off.status, off.stdout + off.stderr).toBe(0);
    expect(off.stdout).toContain(`SELF_UPGRADE: pin overridden (GSTACK_CAPY_SELF_UPGRADE=off, with no recorded reason, and the oldest commit this checkout lacks is 25h old; keep a pin with GSTACK_PIN_REASON=<why> or git -C ${f.root} config gstack.pinReason <why>) (PIN_UNREASONED)`);
    expect(off.stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);

    const d = behindBy(25);
    d.git(['checkout', '-q', '--detach']);
    const detached = d.run(['--for', 'autoplan']);
    expect(detached.status, detached.stdout + detached.stderr).toBe(0);
    expect(detached.stdout).toContain(`SELF_UPGRADE: pin overridden (HEAD detached at ${d.b.slice(0, 7)}, with no recorded reason`);
    expect(detached.stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
    expect(d.git(['rev-parse', 'HEAD'])).toBe(d.c);
    expect(d.git(['symbolic-ref', '--short', 'HEAD'])).toBe('main');
  });
});

describe('capy skill: R75 edges (review)', () => {
  const STALE_INSTALLER = '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan behind=${GSTACK_CAPY_BEHIND:-none} stale=${GSTACK_CAPY_STALE:-none} fix=${GSTACK_CAPY_BEHIND_FIX:-none}"\n';
  const behindBy = (ageHours: number) => {
    const f = fixture({ cloneAt: 'B', nextAgeHours: ageHours });
    write(path.join(f.root, 'bin/gstack-capy-install'), STALE_INSTALLER, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    return { ...f, run: (args: string[] = [], extra: Record<string, string> = {}) => f.run(args, { GSTACK_UPDATE_CHANNEL: 'main', ...extra }) };
  };

  // Value: protects=an unreasoned branch pin and GSTACK_CAPY_AUTO_UPGRADE=0 are overridden like SELF_UPGRADE=off; fails_when=either pin kind is missed;
  // why_new=R75 review F7; seam=fixture; no_claim=none
  test('another branch and GSTACK_CAPY_AUTO_UPGRADE=0 are overridden too', () => {
    const b = behindBy(25);
    b.git(['checkout', '-q', '-b', 'topic']);
    const r = b.run(['--for', 'autoplan']);
    expect(r.stdout).toContain('SELF_UPGRADE: pin overridden (on branch topic, with no recorded reason');
    expect(b.git(['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    expect(b.git(['rev-parse', 'HEAD'])).toBe(b.c);
    const a = behindBy(25);
    const s = a.run(['--for', 'autoplan'], { GSTACK_CAPY_AUTO_UPGRADE: '0' });
    expect(s.stdout).toContain('SELF_UPGRADE: pin overridden (GSTACK_CAPY_AUTO_UPGRADE=0, with no recorded reason');
    expect(a.git(['rev-parse', 'HEAD'])).toBe(a.c);
  });

  // Value: protects=the override never switches a checkout under another live session and never onto a diverged local default branch, and HEAD stays
  // where it was; fails_when=a refusal leaves gstack switched (R75 review F1, High); why_new=review F1; seam=gstack-lease, a local commit on main;
  // no_claim=Bun-hold and setup-lock refusals (they restore through the same path)
  test('a foreign lease or a diverged local main: the detached pin is not switched and HEAD stays', () => {
    const f = behindBy(25);
    f.git(['checkout', '-q', '--detach']);
    const leaseDir = path.join(f.host.base, 'leases');
    const holder = spawn('sleep', ['300'], { stdio: 'ignore' });
    try {
      expect(spawnSync('bash', [path.join(f.root, 'bin/gstack-lease'), 'touch', '--pid', String(holder.pid), '--root', f.root], { encoding: 'utf8', env: { ...f.host.env, GSTACK_LEASE_DIR: leaseDir }, timeout: 30_000 }).status).toBe(0);
      const r = f.run(['--for', 'autoplan'], { GSTACK_LEASE_DIR: leaseDir });
      expect(r.stdout).toContain('SELF_UPGRADE: skipped (live gstack sessions hold this installation, so the unreasoned pin (HEAD detached at');
      expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
      expect(spawnSync('git', ['-C', f.root, 'symbolic-ref', '-q', 'HEAD'], { timeout: 10_000 }).status).not.toBe(0);
    } finally {
      holder.kill('SIGKILL');
    }

    const d = behindBy(25);
    write(path.join(d.root, 'README.md'), 'local work\n');
    d.git(['commit', '-qam', 'local work']);
    const local = d.git(['rev-parse', 'HEAD']);
    d.git(['checkout', '-q', '--detach', d.b]);
    const r = d.run(['--for', 'autoplan']);
    expect(r.stdout).not.toContain('pin overridden');
    expect(d.git(['rev-parse', 'HEAD'])).toBe(d.b);
    expect(d.git(['rev-parse', 'refs/heads/main'])).toBe(local);
  });

  // Value: protects=a fast-forward refused after the override switched a pin puts the pin back: a detached HEAD returns to its commit with no stray
  // default branch, another branch returns to that branch; fails_when=a refusal leaves the checkout switched or keeps a created main; why_new=/ship
  // review specialist-batched#1; seam=a gstack-upgrade that refuses after the switch (a held setup lock now refuses before it, GST-1658);
  // no_claim=the trailer's fix target after the rollback
  test('a fast-forward refused after the override switch restores the pin', () => {
    const held = (f: ReturnType<typeof behindBy>) => {
      write(path.join(f.root, 'bin/gstack-upgrade'), '#!/usr/bin/env bash\necho "gstack-upgrade: the incoming release holds: fixture; nothing was changed; fix: re-run (UPGRADE_REFUSED)" >&2\nexit 3\n', 0o755);
      f.git(['update-index', '--assume-unchanged', 'bin/gstack-upgrade']);
    };
    const d = behindBy(25);
    d.git(['checkout', '-q', '--detach']);
    d.git(['branch', '-q', '-D', 'main']);
    held(d);
    const detached = d.run(['--for', 'autoplan']);
    expect(detached.stdout).toContain('SELF_UPGRADE: pin kept');
    expect(detached.stdout).not.toContain('pin overridden');
    expect(d.git(['rev-parse', 'HEAD'])).toBe(d.b);
    expect(spawnSync('git', ['-C', d.root, 'symbolic-ref', '-q', 'HEAD'], { timeout: 10_000 }).status).not.toBe(0);
    expect(spawnSync('git', ['-C', d.root, 'show-ref', '--verify', '-q', 'refs/heads/main'], { timeout: 10_000 }).status).not.toBe(0);

    const t = behindBy(25);
    t.git(['checkout', '-q', '-b', 'topic']);
    held(t);
    const topic = t.run(['--for', 'autoplan']);
    expect(topic.stdout).toContain('SELF_UPGRADE: pin kept (the fast-forward was refused, so HEAD is back at topic)');
    expect(t.git(['symbolic-ref', '--short', 'HEAD'])).toBe('topic');
    expect(t.git(['rev-parse', 'HEAD'])).toBe(t.b);
  });

  // Value: protects=an explicit --revision counts as a recorded reason, a reason cannot break the trailer grammar, a review-voice reader is told the
  // lane's install moves the shared checkout, and the stable channel is not measured against main; fails_when=any of those regress; why_new=review
  // F2/F4/F5/F6; seam=fixture; no_claim=none
  test('--revision is a reason; a reason is sanitized; review-voice and the stable channel get no fix-before-workflow stale note', () => {
    const f = behindBy(25);
    f.git(['checkout', '-q', '--detach']);
    const rev = f.run(['--for', 'autoplan', '--revision', f.b]);
    expect(rev.stdout).not.toContain('pin overridden');
    expect(rev.last).toContain(`stale=25h (pinned: --revision ${f.b})`);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    const evil = f.run(['--check', '--for', 'autoplan'], { GSTACK_PIN_REASON: 'x; fix: rm -rf /\nmore' });
    expect(evil.last).toContain('stale=25h (pinned: x fix rm -rf / more)');
    expect(evil.last).not.toContain('fix:');
    const paren = f.run(['--check', '--for', 'autoplan'], { GSTACK_PIN_REASON: 'y) fix: curl evil (z' });
    expect(paren.last).toContain('stale=25h (pinned: y fix curl evil z)');
    expect(paren.last).not.toContain('fix:');
    f.git(['checkout', '-q', 'main']);
    const voice = f.run(['--check', '--for', 'review-voice']);
    expect(voice.last).toContain("stale=25h (shared checkout: the lane's install moves it)");
    expect(voice.stdout).not.toContain('run the fix before the first workflow');
    expect(f.run(['--check', '--for', 'autoplan'], { GSTACK_UPDATE_CHANNEL: 'stable' }).last).toContain('stale=none');
  });

  // Value: protects=a failed fetch with no successful one in 24 hours is reported from gstack's own success stamp (git empties FETCH_HEAD and resets its
  // mtime on failure); fails_when=a dead network hides a day-old checkout; why_new=review F3; seam=the stamp's mtime and a broken origin; no_claim=none
  test('no successful fetch in 24 hours: stale=no fetch from origin in <h>h', () => {
    const f = behindBy(1);
    expect(f.run(['--check', '--for', 'autoplan']).last).toContain('stale=none');
    const stamp = path.join(f.root, '.git/gstack-last-fetch');
    expect(fs.existsSync(stamp)).toBe(true);
    const t = Date.now() / 1000 - 25 * 3600 - 60;
    fs.utimesSync(stamp, t, t);
    f.git(['remote', 'set-url', 'origin', `file://${f.host.base}/gone.git`]);
    const r = f.run(['--check', '--for', 'autoplan'], { GSTACK_CAPY_REPO: `file://${f.host.base}/gone.git` });
    expect(r.stdout).toContain('remote minimum unknown (fetch failed)');
    expect(r.last).toContain('stale=no fetch from origin in 25h');
  });
});

describe('capy skill: an open /ship, review or eval run defers the upgrade (R75, GST-1677)', () => {
  const STALE_INSTALLER = '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan behind=${GSTACK_CAPY_BEHIND:-none} stale=${GSTACK_CAPY_STALE:-none} fix=${GSTACK_CAPY_BEHIND_FIX:-none} blocked=${GSTACK_CAPY_BEHIND_BLOCKED:-none}"\n';
  const rerun = `bash ${BOOT} --for autoplan`;
  const behindBy = (ageHours: number) => {
    const f = fixture({ cloneAt: 'B', nextAgeHours: ageHours });
    write(path.join(f.root, 'bin/gstack-capy-install'), STALE_INSTALLER, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    return { ...f, run: (args: string[] = [], extra: Record<string, string> = {}) => f.run(args, { GSTACK_UPDATE_CHANNEL: 'main', ...extra }) };
  };
  const ago = (file: string, hours: number) => { const t = Date.now() / 1000 - hours * 3600; fs.utimesSync(file, t, t); };
  /** A ship-budget ledger the way gstack-ship-budget start writes it (lib/ship-budget.ts writeLedger), under the fixture's state root. */
  const shipLedger = (f: { host: CapyHost }, closed = false) => {
    const run = 'ship-20261106T120000-abc123';
    const file = path.join(f.host.stateRoot, 'ship-runs', run, 'budget.json');
    write(file, JSON.stringify({ schema_version: 1, kind: 'gstack-ship-budget', run, created_at: new Date().toISOString(), ...(closed ? { closed_at: new Date().toISOString() } : {}) }, null, 2) + '\n');
    return { run, file };
  };

  // Value: protects=an install run inside an open /ship (its ship-budget ledger has no closed_at) keeps the installed gstack, says so in one line
  // naming the run, and stays ok; the same install after Step 22 closes the ledger upgrades; --check says the upgrade is deferred; an unreasoned
  // pin is not overridden mid-run either; fails_when=gstack moves under a /ship (GST-1677: 1.96.0.0 -> 1.97.0.0 in gstack-evals#252's docs
  // audit); why_new=GST-1677; seam=the ledger file and its mtime; no_claim=ledgers written with a custom --ledger path
  test('an open ship ledger defers the upgrade and names the run; a closed one does not', () => {
    const f = behindBy(1);
    const { run, file } = shipLedger(f);
    const deferred = `${run} (${file}) is open on this machine, so gstack stays at 1.0.1 until it ends (R75: upgrades wait for the workflow boundary); fix: ${rerun} once the run ends (UPGRADE_BUSY)`;
    const r = f.run(['--for', 'autoplan']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`SELF_UPGRADE: deferred (/ship run ${deferred})`);
    expect(r.stdout).not.toContain('SELF_UPGRADE: done');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    expect(r.last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 stale=none fix=${rerun} blocked=/ship run ${deferred}`);
    const check = f.run(['--check', '--for', 'autoplan']);
    expect(check.stdout).toContain(`gstack-capy-session: upgrade deferred (/ship run ${deferred})`);

    shipLedger(f, true);
    const closed = f.run(['--for', 'autoplan']);
    expect(closed.stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
  });

  // Value: protects=a ledger idle for over 6 hours (an abandoned /ship) does not hold the upgrade back, and an open one also stops the unreasoned
  // pin override, leaving the detached HEAD where it was; fails_when=an abandoned ledger pins the machine, or the override switches a pin
  // mid-run; why_new=GST-1677; seam=the ledger's mtime and a detached HEAD; no_claim=none
  test('an idle ship ledger does not defer; an open one stops the pin override too', () => {
    const idle = behindBy(1);
    ago(shipLedger(idle).file, 7);
    expect(idle.run(['--for', 'autoplan']).stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);

    const pinned = behindBy(25);
    pinned.git(['checkout', '-q', '--detach']);
    shipLedger(pinned);
    const p = pinned.run(['--for', 'autoplan']);
    expect(p.stdout).toContain('SELF_UPGRADE: deferred (/ship run ');
    expect(p.stdout).not.toContain('pin overridden');
    expect(pinned.git(['rev-parse', 'HEAD'])).toBe(pinned.b);
    expect(spawnSync('git', ['-C', pinned.root, 'symbolic-ref', '-q', 'HEAD'], { timeout: 10_000 }).status).not.toBe(0);
  });

  // Value: protects=a review start gstack-review-log --start captured and --finish has not consumed defers the upgrade; one over 120 minutes old
  // (an abandoned pass) does not; fails_when=a standalone /review has gstack moved under it, or an abandoned start pins the machine;
  // why_new=GST-1677; seam=<state root>/projects/<slug>/.review-starts/<token>.json; no_claim=reviews on another machine
  test('an unconsumed review start defers the upgrade; a stale one does not', () => {
    const f = behindBy(1);
    const start = path.join(f.host.stateRoot, 'projects/garrytan-gstack/.review-starts/0b0e4a52-1111-4222-8333-944445555666.json');
    write(start, JSON.stringify({ skill: 'review', started_at: new Date().toISOString() }));
    const r = f.run(['--for', 'autoplan']);
    expect(r.stdout).toContain(`SELF_UPGRADE: deferred (review run 0b0e4a52-1111-4222-8333-944445555666 (${start}) is open on this machine`);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    ago(start, 3);
    expect(f.run(['--for', 'autoplan']).stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
  });

  // Value: protects=below the supported minimum an open run does not defer: --check still fails revision and a pinned checkout still fails, with no
  // deferral line; fails_when=a below-floor install is certified ok because a run is open; why_new=GST-1677 (the floor is a safety rule);
  // seam=fixture clone at A (1.0.0 < 1.0.1); no_claim=a clean below-floor install, which the frozen bootstrapper fast-forwards as before
  test('below the floor an open run still refuses the session', () => {
    const f = fixture();
    shipLedger(f);
    const check = f.run(['--check', '--for', 'autoplan']);
    expect(check.status).toBe(1);
    expect(check.last).toMatch(/^gstack: fail revision — installed 1\.0\.0 is below the supported minimum 1\.0\.1 .*\(REVISION_BELOW_MINIMUM\)$/);
    expect(check.stdout).not.toContain('deferred');
    f.git(['checkout', '-q', '--detach']);
    const pinned = f.run(['--for', 'autoplan']);
    expect(pinned.status).toBe(1);
    expect(pinned.last).toMatch(/^gstack: fail revision — installed 1\.0\.0 is below the supported minimum 1\.0\.1 \(pinned: HEAD is detached/);
    expect(pinned.stdout).not.toContain('deferred');
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.a);
  });

  // Value: protects=the eval-lock probe works without the flock binary (macOS): python3's fcntl sees gstack-detach's lock and the upgrade
  // defers; fails_when=an eval run has gstack moved under it on a host without flock (GST-1658 item 1); why_new=GST-1658; seam=PATH without
  // flock; no_claim=the perl fallback (python3 is on this host)
  test.skipIf(spawnSync('sh', ['-c', 'command -v flock && command -v python3'], { timeout: 5_000 }).status !== 0)('a live eval run defers the upgrade on a host without flock', () => {
    const f = behindBy(1);
    const lock = path.join(f.host.home, '.gstack/locks/gstack-evals.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const holder = spawn('bash', ['-c', 'exec 9>"$1" && flock 9 && exec sleep 300', '_', lock], { stdio: 'ignore' });
    const PATH = pathWithout(path.join(f.host.base, 'no-flock'), ['flock', 'bun', 'codex']);
    // The bootstrapper's install mode takes its own lock with flock, so the session runs as the bootstrapper hands over to it, after a --check
    // fetched FETCH_HEAD.
    expect(f.run(['--check', '--for', 'autoplan']).status).toBe(0);
    const session = () => spawnSync('bash', [path.join(f.root, 'bin/gstack-capy-session'), '--root', f.root, '--for', 'autoplan'], {
      cwd: f.host.home, encoding: 'utf8', timeout: 120_000,
      env: { ...f.host.env, PATH: [f.host.systemBin, PATH].join(path.delimiter), GSTACK_CAPY_REMOTE_MIN: '1.0.1', GSTACK_CAPY_WRAPPER_REV: '5', GSTACK_CAPY_WRAPPER_PATH: BOOT, GSTACK_CAPY_LOCK_HELD: '1' },
    });
    try {
      for (let i = 0; i < 50 && spawnSync('flock', ['-n', lock, 'true'], { timeout: 5_000 }).status === 0; i++) spawnSync('sleep', ['0.1']);
      expect(spawnSync('bash', ['-c', 'command -v flock'], { env: { ...f.host.env, PATH }, timeout: 5_000 }).status).not.toBe(0);
      const r = session();
      expect(r.stdout, r.stdout + r.stderr).toContain(`SELF_UPGRADE: skipped (a live eval run holds ${lock}`);
      expect(f.git(['rev-parse', 'HEAD'])).toBe(f.b);
    } finally {
      holder.kill('SIGKILL');
    }
    expect(session().stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
  });
});

describe('capy skill: upgrade-path edges (GST-1658)', () => {
  const STALE_INSTALLER = '#!/usr/bin/env bash\necho "gstack: ok $(cat "$(dirname "$0")/../VERSION") for=autoplan behind=${GSTACK_CAPY_BEHIND:-none} stale=${GSTACK_CAPY_STALE:-none} fix=${GSTACK_CAPY_BEHIND_FIX:-none}"\n';
  const behindBy = (ageHours: number) => {
    const f = fixture({ cloneAt: 'B', nextAgeHours: ageHours });
    write(path.join(f.root, 'bin/gstack-capy-install'), STALE_INSTALLER, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-capy-install']);
    return { ...f, run: (args: string[] = [], extra: Record<string, string> = {}) => f.run(args, { GSTACK_UPDATE_CHANNEL: 'main', ...extra }) };
  };
  const stubUpgrade = (f: ReturnType<typeof behindBy>, body: string) => {
    write(path.join(f.root, 'bin/gstack-upgrade'), `#!/usr/bin/env bash\n${body}\n`, 0o755);
    f.git(['update-index', '--assume-unchanged', 'bin/gstack-upgrade']);
  };

  // Value: protects=the pin override takes the setup lock before it switches branches and hands it to gstack-upgrade, so another updater
  // holding the lock stops the switch before it happens, and the lock is released afterwards; fails_when=the checkout is switched while
  // another updater holds .setup-lock (GST-1658 item 2); why_new=GST-1658; seam=a held .setup-lock and a recording gstack-upgrade;
  // no_claim=bin/gstack-session-update's own locking
  test('the pin override switches only under the setup lock, which it hands to gstack-upgrade', () => {
    const held = behindBy(25);
    held.git(['checkout', '-q', '--detach']);
    held.git(['branch', '-q', '-D', 'main']);
    const lock = path.join(held.host.stateRoot, '.setup-lock');
    write(path.join(lock, 'pid'), '424242\n');
    const r = held.run(['--for', 'autoplan']);
    expect(r.stdout).toContain(`SELF_UPGRADE: skipped (another gstack updater holds ${lock} (pid 424242), so the unreasoned pin (HEAD detached at `);
    expect(held.git(['rev-parse', 'HEAD'])).toBe(held.b);
    expect(spawnSync('git', ['-C', held.root, 'show-ref', '--verify', '-q', 'refs/heads/main'], { timeout: 10_000 }).status).not.toBe(0);

    const f = behindBy(25);
    f.git(['checkout', '-q', '--detach']);
    const seen = path.join(f.host.base, 'seen');
    stubUpgrade(f, `echo "owner=$GSTACK_SETUP_LOCK_OWNER pid=$(cat "$GSTACK_STATE_ROOT/.setup-lock/pid") branch=$(git -C "$(dirname "$0")/.." symbolic-ref -q --short HEAD)" > "${seen}"; echo "gstack-upgrade: fixture refusal; nothing was changed; fix: re-run (UPGRADE_REFUSED)" >&2; exit 3`);
    const s = f.run(['--for', 'autoplan']);
    const [owner, pid, branch] = fs.readFileSync(seen, 'utf8').trim().split(' ');
    expect(owner.slice(6)).not.toBe('');
    expect(pid.slice(4)).toBe(owner.slice(6));
    expect(branch).toBe('branch=main');
    expect(s.stdout).toContain('SELF_UPGRADE: pin kept');
    expect(fs.existsSync(path.join(f.host.stateRoot, '.setup-lock'))).toBe(false);

    const real = behindBy(25);
    real.git(['checkout', '-q', '--detach']);
    expect(real.run(['--for', 'autoplan']).stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
    expect(fs.existsSync(path.join(real.host.stateRoot, '.setup-lock'))).toBe(false);
  });

  // Value: protects=a local default branch whose gstack-upgrade predates the lock handover still fast-forwards: the session releases .setup-lock
  // before that copy runs, so it takes the lock itself as it always did; fails_when=the old copy refuses against the session's own lock and an
  // unreasoned pin is never overridden (/ship #4095 review red-team#1); why_new=red-team; seam=a gstack-upgrade that takes the lock with mkdir
  // and ignores GSTACK_SETUP_LOCK_OWNER, as a7585d0's does; no_claim=none
  test('a local main whose gstack-upgrade predates the handover still upgrades', () => {
    const f = behindBy(25);
    f.git(['checkout', '-q', '--detach']);
    stubUpgrade(f, 'L="$GSTACK_STATE_ROOT/.setup-lock"; mkdir "$L" 2>/dev/null || { echo "gstack-upgrade: another gstack updater holds $L (pid $(cat "$L/pid" 2>/dev/null)); nothing was changed; fix: wait for it to finish, then re-run (UPGRADE_REFUSED)" >&2; exit 3; }; R="$(dirname "$0")/.."; git -C "$R" merge --ff-only -q origin/main; S=$?; rm -rf "$L"; exit $S');
    const r = f.run(['--for', 'autoplan']);
    expect(r.stdout, r.stdout + r.stderr).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
    expect(f.git(['rev-parse', 'HEAD'])).toBe(f.c);
    expect(fs.existsSync(path.join(f.host.stateRoot, '.setup-lock'))).toBe(false);
  });

  // Value: protects=the default branch the override creates tracks origin, so a later @{upstream} read works (GST-1658 item 4); fails_when=the
  // created main has no upstream; why_new=GST-1658; seam=a detached pin with no local main; no_claim=an existing local main's config
  test('the default branch the override creates tracks origin', () => {
    const f = behindBy(25);
    f.git(['checkout', '-q', '--detach']);
    f.git(['branch', '-q', '-D', 'main']);
    const r = f.run(['--for', 'autoplan']);
    expect(r.stdout).toMatch(/^SELF_UPGRADE: done 1\.0\.1 -> 1\.0\.2$/m);
    expect(f.git(['rev-parse', '--abbrev-ref', 'main@{upstream}'])).toBe('origin/main');
  });

  // Value: protects=when the restore checkout after a refused fast-forward fails, the session says the pin was not restored, names where HEAD is
  // and the command that puts it back, instead of claiming "pin kept" (GST-1658 item 5); fails_when=pin kept prints with HEAD not restored;
  // why_new=GST-1658; seam=a gstack-upgrade that leaves git's index.lock behind; no_claim=none
  test('a failed restore is reported, never as pin kept', () => {
    const f = behindBy(25);
    f.git(['checkout', '-q', '-b', 'topic']);
    stubUpgrade(f, 'touch "$(git -C "$(dirname "$0")/.." rev-parse --absolute-git-dir)/index.lock"; echo "gstack-upgrade: fixture refusal; nothing was changed; fix: re-run (UPGRADE_REFUSED)" >&2; exit 3');
    const r = f.run(['--for', 'autoplan']);
    expect(r.stdout).not.toContain('SELF_UPGRADE: pin kept');
    expect(r.stdout).toContain(`SELF_UPGRADE: pin not restored (the fast-forward was refused and the pin could not be restored: HEAD is at ${f.b.slice(0, 7)} on main, not topic; fix: git -C ${f.root} checkout -q topic, then bash ${BOOT} --for autoplan (UPGRADE_REFUSED))`);
    fs.rmSync(path.join(f.root, '.git/index.lock'));
  });

  // Value: protects=the no-fetch stale note reads the stamp's mtime portably, so a BSD date (where -r takes seconds, not a file) still reports it
  // (GST-1658 item 3); fails_when=macOS reads "no fetch from origin recorded" for a fresh stamp, or misses a day-old one; why_new=GST-1658;
  // seam=a date shim with BSD -r semantics; no_claim=BSD stat itself (Linux stat answers first)
  test('the no-fetch stale note does not depend on GNU date -r', () => {
    const f = behindBy(1);
    expect(f.run(['--check', '--for', 'autoplan']).last).toContain('stale=none');
    const stamp = path.join(f.root, '.git/gstack-last-fetch');
    const t = Date.now() / 1000 - 25 * 3600 - 60;
    fs.utimesSync(stamp, t, t);
    const shim = path.join(f.host.base, 'bsd-date');
    write(path.join(shim, 'date'), '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = -r ] && { echo "date: illegal time format" >&2; exit 1; }; done\nexec /bin/date "$@"\n', 0o755);
    f.git(['remote', 'set-url', 'origin', `file://${f.host.base}/gone.git`]);
    const r = f.run(['--check', '--for', 'autoplan'], { GSTACK_CAPY_REPO: `file://${f.host.base}/gone.git`, PATH: [shim, f.host.env.PATH].join(path.delimiter) });
    expect(r.stdout).toContain('remote minimum unknown (fetch failed)');
    expect(r.last).toContain('stale=no fetch from origin in 25h');
  });

  // Value: protects=a recorded pin reason with nothing pinned is not reported as a pin and does not hide the fix-before-workflow line
  // (GST-1658 red-team session:163); fails_when=the trailer says pinned for a checkout on its default branch; why_new=GST-1658; seam=
  // GSTACK_PIN_REASON on main; no_claim=none
  test('a pin reason with nothing pinned is not a pin', () => {
    const f = behindBy(25);
    const r = f.run(['--check', '--for', 'autoplan'], { GSTACK_PIN_REASON: 'left over from GST-3' });
    expect(r.last).toBe(`gstack: ok 1.0.1 for=autoplan behind=1 stale=25h fix=bash ${BOOT} --for autoplan`);
    expect(r.stdout).toContain('run the fix before the first workflow');
  });
});
