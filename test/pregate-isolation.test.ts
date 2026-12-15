/**
 * Front-loaded contract & live-kernel security tests for the opt-in Linux
 * unshare/setpriv isolated test launcher (lib/pregate/isolation.ts and all
 * untrusted spawn boundaries).
 *
 * Covers:
 * - Opt-in default OFF behavior (zero change when unset or "0")
 * - Fail-closed refusals (ISOLATION_UNSUPPORTED, ISOLATION_UNAVAILABLE,
 *   ISOLATION_PROOF, ISOLATION_EXIT) on non-Linux, invalid env, --remote,
 *   missing binaries/sudo, failed kernel invariants, and forged exit-0 lines
 * - Strict environment allowlist & shell-metacharacter argument safety
 * - Live Linux kernel invariants (uid/gid 65534, empty groups, CapEff=0,
 *   NoNewPrivs=1, /=0:0, /tmp=0:0, lo-only netns, private 0700 HOME/TMPDIR,
 *   host secrets/state-root/drive blocked, setsid grandchild reaping on timeout)
 * - End-to-end isolation across all 6 untrusted spawn boundaries:
 *   1. supervise.ts (lanes & guards)
 *   2. lib/regen.ts (mode: 'check')
 *   3. lib/run-evidence.ts runInventory + lib/pregate/run-check.ts
 *   4. bin/gstack-evidence (run, --reuse, passed)
 *   5. lib/pregate/lane-selection.ts (selection manifest)
 *   6. lib/pregate/docs-only-lane.ts (docs reader bun test)
 * - Preserved invariants: ship-calls.jsonl single row, PREGATE_HEAD_POLICY_LOOSENS
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ISOLATION_ENV_VAR,
  ISOLATION_GID,
  ISOLATION_LABEL,
  ISOLATION_UID,
  buildIsolatedArgv,
  buildIsolatedEnv,
  createSandbox,
  findHostBinary,
  parseAndValidateProof,
  preflightIsolation,
  resolveIsolationMode,
  runIsolatedBashSync,
  runIsolatedCommandSync,
  type IsolationConfig,
  type IsolationSandbox,
} from '../lib/pregate/isolation';
import { mergeSameTreeChecks, verifyPregate } from '../lib/pregate';
import type { PregateFile } from '../lib/headless-artifacts';
import { supervise } from '../lib/pregate/supervise';
import { runRegen, type Registry } from '../lib/regen';
import { runInventory } from '../lib/run-evidence';
import { buildRunCheck } from '../lib/pregate/run-check';
import { laneFileSet } from '../lib/pregate/lane-selection';
import { docsOnlyLane } from '../lib/pregate/docs-only-lane';
import { buildContext } from '../lib/pregate/context';
import { preflight } from '../lib/ship-preflight';
import { BIN, BASE_PREGATE, BASE_REGISTRY, ROOT, makeFixtureRepo, runBin } from './helpers/pregate-fixture';

const TMP_DIRS: string[] = [];
function trackTmp(dir: string): string {
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function hasLiveLinuxIsolation(): boolean {
  if (process.platform !== 'linux') return false;
  const probe = spawnSync('sudo', ['-n', 'unshare', '-n', '--pid', '--fork', '--mount-proc', '--kill-child=SIGKILL', '--', 'true'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  return probe.status === 0;
}

const LIVE_LINUX = hasLiveLinuxIsolation();

function makeWorldReadableFixture(opts: Parameters<typeof makeFixtureRepo>[0] = {}) {
  // test-setup.ts sets TMPDIR to a 0700 per-process root; create the fixture under /tmp so
  // uid 65534 can traverse the repo path just like /workspace/gstack while fx.home stays 0700.
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = '/tmp';
  let fx: ReturnType<typeof makeFixtureRepo>;
  try {
    fx = makeFixtureRepo(opts);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  }
  trackTmp(fx.root);
  fs.chmodSync(fx.root, 0o755);
  fs.chmodSync(fx.work, 0o755);
  fs.chmodSync(fx.origin, 0o755);
  fs.chmodSync(fx.home, 0o700);
  const stateRoot = path.join(fx.home, '.gstack');
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(stateRoot, 0o700);
  fx.env.GSTACK_STATE_ROOT = stateRoot;
  return { ...fx, stateRoot };
}

function makeFakeSudoBinDir(exitCode = 1, stderrText = 'sudo: a password is required'): string {
  const dir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-fake-sudo-')));
  fs.chmodSync(dir, 0o755);
  const sudoPath = path.join(dir, 'sudo');
  fs.writeFileSync(sudoPath, `#!/bin/sh\necho ${JSON.stringify(stderrText)} >&2\nexit ${exitCode}\n`, { mode: 0o755 });
  return dir;
}

describe('pregate isolation: mode parsing & fail-closed unit checks', () => {
  test('defaults to OFF when neither flag nor env var is set, or env is empty or "0"', () => {
    expect(resolveIsolationMode(false, {})).toEqual({ ok: true, enabled: false });
    expect(resolveIsolationMode(false, { [ISOLATION_ENV_VAR]: '' })).toEqual({ ok: true, enabled: false });
    expect(resolveIsolationMode(false, { [ISOLATION_ENV_VAR]: '0' })).toEqual({ ok: true, enabled: false });
  });

  test('enables on CLI flag or GSTACK_PREGATE_ISOLATE=1 on Linux', () => {
    expect(resolveIsolationMode(true, {}, { platform: 'linux' })).toEqual({ ok: true, enabled: true });
    expect(resolveIsolationMode(false, { [ISOLATION_ENV_VAR]: '1' }, { platform: 'linux' })).toEqual({ ok: true, enabled: true });
  });

  test('fails closed with ISOLATION_UNSUPPORTED on invalid GSTACK_PREGATE_ISOLATE values', () => {
    for (const bad of ['true', 'false', 'yes', 'no', '2', '1 ', 'on']) {
      const r = resolveIsolationMode(false, { [ISOLATION_ENV_VAR]: bad }, { platform: 'linux' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('ISOLATION_UNSUPPORTED');
    }
  });

  test('fails closed with ISOLATION_UNSUPPORTED on non-Linux hosts when opted in', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const byFlag = resolveIsolationMode(true, {}, { platform });
      expect(byFlag.ok).toBe(false);
      if (!byFlag.ok) expect(byFlag.code).toBe('ISOLATION_UNSUPPORTED');
      const byEnv = resolveIsolationMode(false, { [ISOLATION_ENV_VAR]: '1' }, { platform });
      expect(byEnv.ok).toBe(false);
      if (!byEnv.ok) expect(byEnv.code).toBe('ISOLATION_UNSUPPORTED');
      // Still OFF cleanly on non-Linux when not opted in
      expect(resolveIsolationMode(false, {}, { platform })).toEqual({ ok: true, enabled: false });
    }
  });

  test('fails closed with ISOLATION_UNSUPPORTED when combined with --remote', () => {
    const r = resolveIsolationMode(true, {}, { platform: 'linux', remote: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('ISOLATION_UNSUPPORTED');
  });

  test('buildIsolatedEnv strips host secrets & points HOME/TMPDIR/GSTACK_STATE_ROOT into sandbox', () => {
    const sandbox: IsolationSandbox = {
      root: '/tmp/gstack-iso-fake',
      home: '/tmp/gstack-iso-fake/home',
      tmp: '/tmp/gstack-iso-fake/tmp',
      bin: '/tmp/gstack-iso-fake/bin',
      hasPinnedBin: false,
      xdgConfig: '/tmp/gstack-iso-fake/xdg-config',
      xdgCache: '/tmp/gstack-iso-fake/xdg-cache',
      xdgState: '/tmp/gstack-iso-fake/xdg-state',
      gstackState: '/tmp/gstack-iso-fake/gstack',
      gitConfig: '/tmp/gstack-iso-fake/home/.gitconfig',
      cleanup: () => {},
    };
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin:/bin:/home/user/.gstack/launch',
      HOME: '/home/user',
      TMPDIR: '/home/user/tmp',
      LANG: 'C.UTF-8',
      CI: '1',
      ANTHROPIC_API_KEY: 'sk-ant-inert-test-000',
      OPENAI_API_KEY: 'sk-openai-inert-test-000',
      OPENROUTER_API_KEY: 'sk-or-inert-test-000',
      GH_TOKEN: 'ghp_inert_test_000',
      GITHUB_TOKEN: 'ghs_inert_test_000',
      UBICLOUD_API_KEY: 'ubi-inert-test-000',
      TRUNK_API_TOKEN: 'trunk-inert-test-000',
      EXA_API_KEY: 'exa-inert-test-000',
      GSTACK_SUPABASE_API_KEY: 'sb-inert-test-000',
      AGENTRUN_API_KEY: 'ar-inert-test-000',
      AWS_SECRET_ACCESS_KEY: 'aws-inert-test-000',
      GSTACK_LAUNCH_FILE: '/home/user/.gstack/launch.env',
      GSTACK_CAPY: '1',
      GSTACK_SHIP_CALL_NESTED: '1',
      GSTACK_EVIDENCE_LOG: '/home/user/.gstack/evidence.log',
      CUSTOM_INERT_SENTINEL: 'sentinel-must-not-leak',
      GSTACK_BUN_CONFIG: '/dev/null',
    };
    const isolated = buildIsolatedEnv(hostEnv, sandbox, { PREGATE_FILES_FILE: '/tmp/selected.txt' });
    expect(isolated.HOME).toBe(sandbox.home);
    expect(isolated.TMPDIR).toBe(sandbox.tmp);
    expect(isolated.TEMP).toBe(sandbox.tmp);
    expect(isolated.TMP).toBe(sandbox.tmp);
    expect(isolated.GSTACK_STATE_ROOT).toBe(sandbox.gstackState);
    expect(isolated.GIT_CONFIG_GLOBAL).toBe(sandbox.gitConfig);
    expect(isolated.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(isolated.USER).toBe('nobody');
    expect(isolated.LOGNAME).toBe('nobody');
    expect(isolated.CI).toBe('1');
    expect(isolated.LANG).toBe('C.UTF-8');
    expect(isolated.PREGATE_FILES_FILE).toBe('/tmp/selected.txt');
    expect(isolated.GSTACK_BUN_CONFIG).toBe('/dev/null');
    expect(isolated.GSTACK_ISOLATED_TEST).toBe('1');
    expect(isolated.PATH).not.toContain('.gstack');
    for (const secretKey of [
      'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN',
      'UBICLOUD_API_KEY', 'TRUNK_API_TOKEN', 'EXA_API_KEY', 'GSTACK_SUPABASE_API_KEY',
      'AGENTRUN_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'GSTACK_LAUNCH_FILE', 'GSTACK_CAPY',
      'GSTACK_SHIP_CALL_NESTED', 'GSTACK_EVIDENCE_LOG', 'CUSTOM_INERT_SENTINEL',
    ]) {
      expect(isolated[secretKey]).toBeUndefined();
    }
  });

  test('buildIsolatedArgv passes shell-metacharacter arguments verbatim without interpolation', () => {
    const fakeConfig: IsolationConfig = {
      enabled: true,
      uid: ISOLATION_UID,
      gid: ISOLATION_GID,
      bins: {
        sudo: '/usr/bin/sudo', unshare: '/usr/bin/unshare', setpriv: '/usr/bin/setpriv',
        ip: '/usr/sbin/ip', timeout: '/usr/bin/timeout', kill: '/usr/bin/kill',
        chown: '/usr/bin/chown', rm: '/usr/bin/rm', env: '/usr/bin/env',
      },
      proof: {
        uid: 65534, gid: 65534, groups: [], capEff: '0000000000000000', noNewPrivs: 1,
        rootOwner: '0:0', tmpOwner: '0:0', netLinks: ['lo'], pid: 2,
        homeWritable: true, tmpWritable: true, sentinelAbsent: true,
        stateRootBlocked: true, driveBlocked: true,
      },
    };
    const sandbox: IsolationSandbox = {
      root: '/tmp/gstack-iso-fake', home: '/tmp/gstack-iso-fake/home', tmp: '/tmp/gstack-iso-fake/tmp',
      bin: '/tmp/gstack-iso-fake/bin', hasPinnedBin: false,
      xdgConfig: '/tmp/gstack-iso-fake/xdg-config', xdgCache: '/tmp/gstack-iso-fake/xdg-cache',
      xdgState: '/tmp/gstack-iso-fake/xdg-state', gstackState: '/tmp/gstack-iso-fake/gstack',
      gitConfig: '/tmp/gstack-iso-fake/home/.gitconfig', cleanup: () => {},
    };
    const trickyArgs = ['$(touch /tmp/pwn)', '`id`', '; echo pwn', "'single'", '"double"', '$SECRET', 'a\nb'];
    const built = buildIsolatedArgv('/usr/bin/printf', trickyArgs, sandbox, { PATH: '/usr/bin:/bin' }, fakeConfig);
    expect(built.cmd).toBe('/usr/bin/sudo');
    // The trailing argv slice must contain exact unmodified target cmd and args
    expect(built.argv.slice(-1 - trickyArgs.length)).toEqual(['/usr/bin/printf', ...trickyArgs]);
  });

  test('preflightIsolation fails closed with ISOLATION_UNAVAILABLE when binaries or sudo -n are missing', () => {
    const missingBin = preflightIsolation({
      platform: 'linux',
      findBinary: name => (name === 'unshare' ? null : `/usr/bin/${name}`),
    });
    expect(missingBin.ok).toBe(false);
    if (!missingBin.ok) {
      expect(missingBin.code).toBe('ISOLATION_UNAVAILABLE');
      expect(missingBin.detail).toContain('unshare');
    }

    const sudoDenied = preflightIsolation({
      platform: 'linux',
      findBinary: name => `/usr/bin/${name}`,
      execProbe: () => ({ status: 1, stdout: '', stderr: 'sudo: a password is required' }),
    });
    expect(sudoDenied.ok).toBe(false);
    if (!sudoDenied.ok) {
      expect(sudoDenied.code).toBe('ISOLATION_UNAVAILABLE');
      expect(sudoDenied.detail).toContain('password');
    }
  });

  test('parseAndValidateProof fails closed with ISOLATION_PROOF on every violated kernel invariant', () => {
    const good = {
      uid: '65534\t65534\t65534\t65534',
      gid: '65534\t65534\t65534\t65534',
      groups: '',
      capEff: '0000000000000000',
      noNewPrivs: '1',
      rootOwner: '0:0',
      tmpOwner: '0:0',
      netLinks: '1: lo: <LOOPBACK,UP,LOWER_UP>',
      pid: '2',
      homeWritable: '1',
      tmpWritable: '1',
      sentinelValue: '',
      stateRootBlocked: '1',
      driveBlocked: '1',
    };
    const render = (o: typeof good) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join('\n');
    expect(parseAndValidateProof(render(good), { expectedSentinel: 's1' }).ok).toBe(true);

    const cases: Array<[string, Partial<typeof good>]> = [
      ['wrong uid', { uid: '0\t0\t0\t0' }],
      ['wrong gid', { gid: '1001\t1001\t1001\t1001' }],
      ['non-empty supplementary groups', { groups: '27 100' }],
      ['non-zero CapEff', { capEff: '0000000000000001' }],
      ['NoNewPrivs=0', { noNewPrivs: '0' }],
      ['userns root owner 65534:65534', { rootOwner: '65534:65534' }],
      ['userns tmp owner 65534:65534', { tmpOwner: '65534:65534' }],
      ['non-loopback interface UP', { netLinks: '1: lo: <LOOPBACK,UP>\n2: eth0: <BROADCAST,UP>' }],
      ['lo missing', { netLinks: '' }],
      ['leaked sentinel', { sentinelValue: 's1' }],
      ['state root readable', { stateRootBlocked: '0' }],
      ['drive readable', { driveBlocked: '0' }],
      ['home not writable', { homeWritable: '0' }],
      ['tmp not writable', { tmpWritable: '0' }],
    ];
    for (const [label, patch] of cases) {
      const r = parseAndValidateProof(render({ ...good, ...patch }), { expectedSentinel: 's1' });
      expect(r.ok, `expected ISOLATION_PROOF for ${label}`).toBe(false);
      if (!r.ok) expect(r.code).toBe('ISOLATION_PROOF');
    }
  });
});

describe.if(LIVE_LINUX)('pregate isolation: live Linux kernel security & spawn boundaries', () => {
  let liveConfig: IsolationConfig;

  test('preflightIsolation succeeds and verifies all kernel invariants on this Linux host', () => {
    const worldDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-world-')));
    fs.chmodSync(worldDir, 0o755);
    const res = preflightIsolation({ repoRoot: worldDir });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(`preflight failed: ${res.code}: ${res.detail}`);
    liveConfig = res.config;
    expect(liveConfig.uid).toBe(65534);
    expect(liveConfig.gid).toBe(65534);
    expect(liveConfig.proof.capEff).toBe('0000000000000000');
    expect(liveConfig.proof.noNewPrivs).toBe(1);
    expect(liveConfig.proof.rootOwner).toBe('0:0');
    expect(liveConfig.proof.tmpOwner).toBe('0:0');
    expect(liveConfig.proof.netLinks).toEqual(['lo']);
    expect(liveConfig.proof.sentinelAbsent).toBe(true);
    expect(liveConfig.proof.stateRootBlocked).toBe(true);
    expect(liveConfig.proof.driveBlocked).toBe(true);
  });

  test('isolated execution blocks host secrets, state root, drive, external network, and shell injection while cleaning sandbox', () => {
    const worldCwd = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-cwd-')));
    fs.chmodSync(worldCwd, 0o755);
    const pre = preflightIsolation({ repoRoot: worldCwd });
    if (!pre.ok) throw new Error(pre.detail);
    const privateState = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-secret-state-')));
    fs.chmodSync(privateState, 0o700);
    fs.writeFileSync(path.join(privateState, 'token.txt'), 'INERT_SECRET_FILE_VALUE', { mode: 0o600 });

    const beforeSandboxes = new Set(fs.readdirSync('/tmp').filter(n => n.startsWith('gstack-iso-')));
    const probe = runIsolatedCommandSync(
      'node',
      [
        '-e',
        `
        const fs = require('node:fs');
        const net = require('node:net');
        const { execSync } = require('node:child_process');
        const statePath = process.argv[1];
        const drivePath = process.argv[2];
        const metaArg = process.argv[3];
        let stateErr = 'READABLE';
        try { fs.readFileSync(statePath + '/token.txt', 'utf8'); } catch (e) { stateErr = e.code; }
        let driveErr = 'ABSENT_OR_READABLE';
        if (drivePath) {
          try { fs.readdirSync(drivePath); driveErr = 'READABLE'; } catch (e) { driveErr = e.code; }
        }
        const status = fs.readFileSync('/proc/self/status', 'utf8');
        const field = k => ((status.match(new RegExp('^' + k + ':(.*)$', 'm')) || [])[1] || '').trim();
        const childSentinel = execSync('sh -c "printf %s \\"$INERT_HOST_SENTINEL\\""', { encoding: 'utf8', timeout: 5_000 });
        const homeStat = fs.statSync(process.env.HOME);
        const tmpStat = fs.statSync(process.env.TMPDIR);
        const rootStat = fs.statSync('/');
        const sysTmpStat = fs.statSync('/tmp');
        const sock = net.connect({ host: '1.1.1.1', port: 443 });
        let netErr = '';
        sock.setTimeout(2000, () => { netErr = 'TIMEOUT'; sock.destroy(); finish(); });
        sock.on('error', e => { netErr = e.code; finish(); });
        sock.on('connect', () => { netErr = 'CONNECTED'; sock.destroy(); finish(); });
        function finish() {
          console.log(JSON.stringify({
            uid: process.getuid(),
            gid: process.getgid(),
            capEff: field('CapEff'),
            noNewPrivs: field('NoNewPrivs'),
            groups: field('Groups').trim(),
            sentinel: process.env.INERT_HOST_SENTINEL || null,
            anthropic: process.env.ANTHROPIC_API_KEY || null,
            childSentinel,
            stateErr,
            driveErr,
            metaArg,
            homeMode: (homeStat.mode & 0o777).toString(8),
            homeUid: homeStat.uid,
            tmpMode: (tmpStat.mode & 0o777).toString(8),
            tmpUid: tmpStat.uid,
            rootOwner: rootStat.uid + ':' + rootStat.gid,
            sysTmpOwner: sysTmpStat.uid + ':' + sysTmpStat.gid,
            netErr,
          }));
        }
        `,
        privateState,
        fs.existsSync('/home/user/.capy/drive') ? '/home/user/.capy/drive' : '',
        '$(echo INJECTED); `echo INJECTED`',
      ],
      {
        cwd: worldCwd,
        env: {
          ...process.env,
          INERT_HOST_SENTINEL: 'must-never-appear-inside-sandbox',
          ANTHROPIC_API_KEY: 'sk-ant-inert-test-key',
          GSTACK_STATE_ROOT: privateState,
        },
        timeoutMs: 15_000,
        isolation: pre.config,
      },
    );
    expect(probe.status).toBe(0);
    const parsed = JSON.parse(probe.stdout.trim());
    expect(parsed.uid).toBe(65534);
    expect(parsed.gid).toBe(65534);
    expect(parsed.capEff).toBe('0000000000000000');
    expect(parsed.noNewPrivs).toBe('1');
    expect(parsed.groups).toBe('');
    expect(parsed.sentinel).toBeNull();
    expect(parsed.anthropic).toBeNull();
    expect(parsed.childSentinel).toBe('');
    expect(parsed.stateErr).toBe('EACCES');
    if (fs.existsSync('/home/user/.capy/drive')) expect(parsed.driveErr).toBe('EACCES');
    expect(parsed.metaArg).toBe('$(echo INJECTED); `echo INJECTED`');
    expect(parsed.homeMode).toBe('700');
    expect(parsed.homeUid).toBe(65534);
    expect(parsed.tmpMode).toBe('700');
    expect(parsed.tmpUid).toBe(65534);
    expect(parsed.rootOwner).toBe('0:0');
    expect(parsed.sysTmpOwner).toBe('0:0');
    expect(['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'EACCES']).toContain(parsed.netErr);

    const afterSandboxes = fs.readdirSync('/tmp').filter(n => n.startsWith('gstack-iso-') && !beforeSandboxes.has(n));
    expect(afterSandboxes).toEqual([]);
  });

  test('supervise timeout kills isolated child and setsid grandchild cleanly and cleans up sandbox', async () => {
    const worldCwd = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-sup-cwd-')));
    fs.chmodSync(worldCwd, 0o755);
    const pre = preflightIsolation({ repoRoot: worldCwd });
    if (!pre.ok) throw new Error(pre.detail);
    const marker = `ISO_SETSID_PROBE_${process.pid}_${Date.now()}`;
    const logDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-sup-')));
    const log = path.join(logDir, 'run.log');
    fs.writeFileSync(log, '', { mode: 0o600 });
    const beforeSandboxes = new Set(fs.readdirSync('/tmp').filter(n => n.startsWith('gstack-iso-')));

    const res = await supervise({
      command: `setsid sleep 120 # ${marker}\nsleep 120`,
      cwd: worldCwd,
      env: { ...process.env, INERT_SUP_SECRET: 'do-not-leak' },
      log,
      deadline: Date.now() + 800,
      stallMs: 0,
      graceMs: 300,
      pollMs: 100,
      label: 'iso-timeout-probe',
      progress: () => {},
      isolation: pre.config,
    });
    expect(res.outcome).toBe('timeout');

    // Give kernel a brief beat to reap zombies, then confirm zero surviving marker or setsid sleep procs owned by 65534.
    await new Promise(r => setTimeout(r, 250));
    const survivors: string[] = [];
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const cmdline = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ');
        if (cmdline.includes(marker)) survivors.push(`${name}:${cmdline}`);
      } catch {}
    }
    expect(survivors).toEqual([]);
    const leakedSandboxes = fs.readdirSync('/tmp').filter(n => n.startsWith('gstack-iso-') && !beforeSandboxes.has(n));
    expect(leakedSandboxes).toEqual([]);
  });

  test('Boundary 1a & 1b & 1c: gstack-pregate lanes + guards isolate when --isolate-tests is on, stay unchanged when off, and refuse --remote', () => {
    const fx = makeWorldReadableFixture({
      pregate: {
        ...BASE_PREGATE,
        guards: [
          {
            id: 'check-uid',
            when: ['src/**'],
            command: 'node -e "if (process.env.GSTACK_ISOLATED_TEST === \'1\' && (process.getuid() !== 65534 || process.env.HOST_GUARD_SENTINEL)) process.exit(9); console.log(\'UID=\' + process.getuid());"',
          },
        ],
      },
    });
    fs.writeFileSync(
      path.join(fx.work, 'test/tool-cli.test.js'),
      `const test = require('node:test');
const assert = require('node:assert');
test('iso-check', () => {
  console.log('TEST_UID=' + process.getuid() + ' TEST_SENTINEL=' + (process.env.HOST_LANE_SENTINEL || 'NONE'));
  if (process.env.GSTACK_ISOLATED_TEST === '1') {
    assert.strictEqual(process.getuid(), 65534);
    assert.strictEqual(process.env.HOST_LANE_SENTINEL, undefined);
  } else {
    assert.strictEqual(process.env.HOST_LANE_SENTINEL, 'inert-lane-secret');
  }
});
`,
    );
    fs.writeFileSync(path.join(fx.work, 'src/version.js'), 'module.exports = "2.0.0";\n');
    // Touch bin/tool so test/tool-cli.test.js is selected and gen.js regen runs too
    fs.writeFileSync(path.join(fx.work, 'bin/tool'), '#!/bin/sh\necho v2\n', { mode: 0o755 });
    // Refresh generated/digest.md so regen passes cleanly
    const genRun = spawnSync('node', ['gen.js'], { cwd: fx.work, encoding: 'utf8', timeout: 15_000 });
    expect(genRun.status).toBe(0);

    const sharedEnv = {
      ...fx.env,
      HOST_LANE_SENTINEL: 'inert-lane-secret',
      HOST_GUARD_SENTINEL: 'inert-guard-secret',
    };

    // Baseline OFF: runs local lanes + guards as host uid (unchanged default behavior)
    const offRun = runBin(fx, 'gstack-pregate', ['--allow-repo-commands', '--no-ci-carry', '--no-mirror'], sharedEnv);
    expect(offRun.status).toBe(0);
    expect(offRun.out).toContain('PREGATE: pass');
    expect(offRun.out).toContain('TEST_UID=' + process.getuid!() + ' TEST_SENTINEL=inert-lane-secret');

    // Opt-in ON: runs lanes, guards, and regen isolated as uid 65534 with zero sentinel leakage
    const onRun = runBin(fx, 'gstack-pregate', ['--allow-repo-commands', '--isolate-tests', '--no-ci-carry', '--no-mirror', '--explain'], sharedEnv);
    expect(onRun.status).toBe(0);
    expect(onRun.out).toContain('PREGATE: pass');
    expect(onRun.out).toContain('TEST_UID=65534 TEST_SENTINEL=NONE');
    expect(onRun.out).toContain('isolation: linux unshare+setpriv');

    // Guards stage isolated
    const guardRun = runBin(fx, 'gstack-pregate', ['--stage', 'guards', '--allow-repo-commands', '--isolate-tests', '--no-mirror'], sharedEnv);
    expect(guardRun.status).toBe(0);

    // --remote + --isolate-tests refuses fail-closed with ISOLATION_UNSUPPORTED
    const fxRemote = makeWorldReadableFixture({ pregate: { ...BASE_PREGATE, remote_gate: 'echo SHOULD_NEVER_RUN' } });
    const remoteRefuse = runBin(fxRemote, 'gstack-pregate', ['--remote', '--spend-cap', '5', '--allow-repo-commands', '--isolate-tests', '--no-mirror'], fxRemote.env);
    expect(remoteRefuse.status).toBe(3);
    expect(remoteRefuse.err).toContain('ISOLATION_UNSUPPORTED');
    expect(remoteRefuse.out + remoteRefuse.err).not.toContain('SHOULD_NEVER_RUN');
  }, 30_000);

  test('Boundary 2: runRegen check isolates generator in scratch worktree, restores host ownership, and detects fresh & stale', () => {
    const fx = makeWorldReadableFixture();
    const pre = preflightIsolation({ repoRoot: fx.work });
    if (!pre.ok) throw new Error(pre.detail);
    // Generator verifies uid 65534 and zero sentinel, and writes generated/digest.md
    fs.writeFileSync(path.join(fx.work, 'src/version.js'), 'module.exports = "1.0.0";\n');
    fs.writeFileSync(
      path.join(fx.work, 'gen.js'),
      `const fs = require('node:fs');
if (process.getuid() !== 65534) { console.error('NOT_ISOLATED:' + process.getuid()); process.exit(42); }
if (process.env.REGEN_SECRET_SENTINEL) { console.error('LEAKED_SENTINEL'); process.exit(43); }
const v = require('./src/version.js');
fs.mkdirSync('generated', { recursive: true });
fs.writeFileSync('generated/digest.md', 'version=' + v + String.fromCharCode(10));
`,
    );
    fs.writeFileSync(path.join(fx.work, 'generated/digest.md'), 'version=1.0.0\n');
    const registry: Registry = BASE_REGISTRY as unknown as Registry;
    const fresh = runRegen({
      repoRoot: fx.work,
      registry,
      mode: 'check',
      only: ['digest'],
      env: { ...process.env, ...fx.env, REGEN_SECRET_SENTINEL: 'inert-regen-secret' },
      isolation: pre.config,
    });
    expect(fresh.results[0]?.status).toBe('fresh');

    // Now make output stale and verify stale detection still works under isolation
    fs.writeFileSync(path.join(fx.work, 'generated/digest.md'), 'version=OLD\n');
    const stale = runRegen({
      repoRoot: fx.work,
      registry,
      mode: 'check',
      only: ['digest'],
      env: { ...process.env, ...fx.env, REGEN_SECRET_SENTINEL: 'inert-regen-secret' },
      isolation: pre.config,
    });
    expect(stale.results[0]?.status).toBe('stale');
    expect(stale.results[0]?.changed).toContain('generated/digest.md');
  });

  test('Boundary 3: runInventory + buildRunCheck PREGATE_FILES_FILE run isolated as uid 65534', () => {
    const fx = makeWorldReadableFixture();
    const pre = preflightIsolation({ repoRoot: fx.work });
    if (!pre.ok) throw new Error(pre.detail);
    // Add github.com origin so buildRunCheck builds inventory callback
    fx.git('remote', 'set-url', 'origin', 'https://github.com/garrytan/gstack-iso-fx.git');
    const listDirect = runInventory(
      'node -e "if (process.getuid() !== 65534 || process.env.INV_SENTINEL) process.exit(1); console.log(\'test/a.test.ts\');"',
      fx.work,
      { INV_SENTINEL: 'must-not-leak' },
      pre.config,
    );
    expect(listDirect).toEqual(['test/a.test.ts']);

    // Exercise buildRunCheck.inventory with selected -> PREGATE_FILES_FILE readable by 65534
    const origIso = process.env.GSTACK_PREGATE_ISOLATE;
    process.env.GSTACK_PREGATE_ISOLATE = '1';
    try {
      const check = buildRunCheck(fx.work, null, true, 'main');
      expect('error' in check).toBe(false);
      if ('error' in check) throw new Error(check.error);
      const tree = fx.git('rev-parse', 'HEAD^{tree}').trim();
      // Commit any dirt or use wtree matching HEAD
      const invCmd = 'node -e "const fs=require(\'node:fs\'); if (process.getuid()!==65534) process.exit(2); process.stdout.write(fs.readFileSync(process.env.PREGATE_FILES_FILE,\'utf8\'));"';
      const got = check.inventory(invCmd, tree, ['test/selected-a.test.ts', 'test/selected-b.test.ts']);
      expect(got).toEqual(['test/selected-a.test.ts', 'test/selected-b.test.ts']);
    } finally {
      if (origIso === undefined) delete process.env.GSTACK_PREGATE_ISOLATE;
      else process.env.GSTACK_PREGATE_ISOLATE = origIso;
    }
  });

  test('Boundary 4: gstack-evidence isolates commands and prevents unisolated rows from satisfying isolated --reuse or passed', () => {
    const fx = makeWorldReadableFixture();
    const cmd = 'node -e "console.log(\'Tests:       1 passed, 1 total\'); console.error(\'UID=\' + process.getuid() + \' S=\' + (process.env.EV_SENTINEL || \'NONE\'));"';
    const env = { ...fx.env, EV_SENTINEL: 'inert-ev-secret' };

    // 1. Run unisolated first
    const uniso = runBin(fx, 'gstack-evidence', ['run', '--label', 'unit', '--', cmd], env);
    expect(uniso.status).toBe(0);
    expect(uniso.err).toContain(`UID=${process.getuid!()}`);

    // 2. passed --isolate-tests MUST NOT accept the unisolated row
    const passedBefore = runBin(fx, 'gstack-evidence', ['passed', '--isolate-tests', '--', cmd], env);
    expect(passedBefore.status).toBe(1);
    expect(passedBefore.out).toContain('NOT_PASSED:');

    // 3. run --reuse --isolate-tests MUST NOT reuse the unisolated row; must execute isolated as uid 65534
    const isoRun = runBin(fx, 'gstack-evidence', ['run', '--reuse', '--isolate-tests', '--label', 'unit', '--', cmd], env);
    expect(isoRun.status).toBe(0);
    expect(isoRun.err).not.toContain('gstack-evidence: reused');
    expect(isoRun.err).toContain('UID=65534 S=NONE');

    // 4. Now passed --isolate-tests and run --reuse --isolate-tests DO reuse the isolated pass
    const passedAfter = runBin(fx, 'gstack-evidence', ['passed', '--isolate-tests', '--', cmd], env);
    expect(passedAfter.status).toBe(0);
    expect(passedAfter.out).toContain('PASSED:');

    const isoReuse = runBin(fx, 'gstack-evidence', ['run', '--reuse', '--isolate-tests', '--label', 'unit', '--', cmd], env);
    expect(isoReuse.status).toBe(0);
    expect(isoReuse.err).toContain('gstack-evidence: reused');
  });

  test('Boundary 5: laneFileSet selection manifest executes isolated as uid 65534 with zero sentinel', () => {
    const fx = makeWorldReadableFixture({
      pregate: {
        ...BASE_PREGATE,
        selection: {
          'windows.yml/windows-shard': 'node -e "if (process.getuid()!==65534 || process.env.SEL_SENTINEL) process.exit(5); console.log(\'test/win-iso.test.js\');"',
        },
      },
    });
    const built = buildContext({
      repoRoot: fx.work,
      base: 'main',
      policyFrom: 'base',
      allowRepoCommands: true,
      isolateTests: true,
      env: { ...process.env, ...fx.env, SEL_SENTINEL: 'inert-sel-secret' },
    });
    expect('ctx' in built).toBe(true);
    if (!('ctx' in built)) throw new Error(built.refused.message);
    const winLane = built.ctx.lanes.find(l => l.id === 'windows.yml/windows-shard')!;
    expect(winLane).toBeDefined();
    const files = laneFileSet(built.ctx, winLane);
    expect(files).toEqual(['test/win-iso.test.js']);
  });

  test('Boundary 6: docsOnlyLane executes docs reader bun test isolated as uid 65534 with zero sentinel', () => {
    const fx = makeWorldReadableFixture({ pregate: null });
    fs.mkdirSync(path.join(fx.work, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(fx.work, 'docs/guide.md'), '# Guide\n');
    // Add one of DOCS_READER_TESTS (test/skill-docs.test.ts) that asserts uid 65534 & zero sentinel
    fs.writeFileSync(
      path.join(fx.work, 'test/skill-docs.test.ts'),
      `import { expect, test } from 'bun:test';
test('docs reader isolated', () => {
  expect(process.getuid!()).toBe(65534);
  expect(process.env.DOCS_SENTINEL).toBeUndefined();
});
`,
    );
    fx.git('add', 'test/skill-docs.test.ts', 'docs/guide.md');
    fx.git('commit', '-m', 'add docs reader test');
    fx.git('push', 'origin', 'HEAD:main');
    fx.git('checkout', '-b', 'update-guide-docs');
    // Touch a human doc on feature branch (not named by pregate.json)
    fs.writeFileSync(path.join(fx.work, 'docs/guide.md'), '# Updated Guide\n');
    const built = buildContext({
      repoRoot: fx.work,
      base: 'main',
      policyFrom: 'base',
      allowRepoCommands: true,
      isolateTests: true,
      env: { ...process.env, ...fx.env, DOCS_SENTINEL: 'inert-docs-secret' },
    });
    expect('ctx' in built).toBe(true);
    if (!('ctx' in built)) throw new Error(built.refused.message);
    const res = docsOnlyLane(built.ctx, { id: 'lanes', stage: 'tests', status: 'pass', inputs: {} });
    expect(res).not.toBeNull();
    expect(res!.status).toBe('pass');
  });

  test('CLI fail-closed: missing sudo capability and invalid env refuse with exit 3 and zero unisolated execution', () => {
    const fx = makeWorldReadableFixture();
    const markerFile = path.join(fx.work, 'RAN_UNISOLATED.txt');
    fs.writeFileSync(
      path.join(fx.work, 'test/tool-cli.test.js'),
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(markerFile)}, 'ran');`,
    );
    fs.writeFileSync(path.join(fx.work, 'bin/tool'), '#!/bin/sh\necho x\n', { mode: 0o755 });

    // Untrusted non-root PATH without system /usr/bin (symlink git only so repo discovery runs, then isolation preflight refuses):
    const fakeSudo = makeFakeSudoBinDir(1, 'sudo: a password is required');
    fs.symlinkSync('/usr/bin/git', path.join(fakeSudo, 'git'));
    const badPathEnv = { ...fx.env, PATH: fakeSudo };
    const pregateFail = runBin(fx, 'gstack-pregate', ['--allow-repo-commands', '--isolate-tests', '--no-ci-carry', '--no-mirror'], badPathEnv);
    expect(pregateFail.status).toBe(3);
    expect(pregateFail.err).toContain('ISOLATION_UNAVAILABLE');
    expect(fs.existsSync(markerFile)).toBe(false);

    // Invalid GSTACK_PREGATE_ISOLATE value
    const invalidEnv = runBin(fx, 'gstack-pregate', ['--allow-repo-commands', '--no-ci-carry', '--no-mirror'], { ...fx.env, [ISOLATION_ENV_VAR]: 'bogus' });
    expect(invalidEnv.status).toBe(3);
    expect(invalidEnv.err).toContain('ISOLATION_UNSUPPORTED');
    expect(fs.existsSync(markerFile)).toBe(false);

    // gstack-evidence run --isolate-tests with fake sudo fails closed exit 3, zero execution, zero ledger row
    const evFail = runBin(fx, 'gstack-evidence', ['run', '--isolate-tests', '--label', 'unit', '--', `touch ${markerFile}`], badPathEnv);
    expect(evFail.status).toBe(3);
    expect(evFail.err).toContain('ISOLATION_UNAVAILABLE');
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  test('Preserved invariants: PREGATE_HEAD_POLICY_LOOSENS still refuses, ship-calls.jsonl keeps single row, and ship-preflight fails closed with ISOLATION_EXIT on non-zero exit', async () => {
    const fx = makeWorldReadableFixture();
    // 1. Base policy lock: loosening .gstack/pregate.json on head still refuses under --isolate-tests
    const headCfg = { ...BASE_PREGATE, warn: ['secrets', 'strays'] };
    fs.writeFileSync(path.join(fx.work, '.gstack/pregate.json'), JSON.stringify(headCfg, null, 2));
    const loosen = runBin(fx, 'gstack-pregate', ['--policy-from', 'head', '--allow-repo-commands', '--isolate-tests', '--no-ci-carry', '--no-mirror'], fx.env);
    expect(loosen.status).toBe(3);
    expect(loosen.err).toMatch(/PREGATE_HEAD_POLICY_LOOSENS|PREGATE_CONFIG_INVALID/);

    // Restore clean pregate.json for ship-preflight checks
    fx.git('checkout', '--', '.gstack/pregate.json');

    // 2. ship-calls.jsonl writes at most one gstack-ship-preflight row under GSTACK_CAPY=1 + --isolate-tests
    const capyEnv: Record<string, string> = {
      ...fx.env,
      GSTACK_CAPY: '1',
    };
    runBin(
      fx,
      'gstack-ship-preflight',
      ['--tests-only', '--base', 'main', '--isolate-tests', '--lane', 'unit=node -e "console.log(\'1 pass\\n0 fail\\nRan 1 tests across 1 file.\')"'],
      capyEnv,
    );
    const callLogPath = path.join(fx.stateRoot, 'ship-calls.jsonl');
    expect(fs.existsSync(callLogPath)).toBe(true);
    const callRows = fs.readFileSync(callLogPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const preflightRows = callRows.filter((r: any) => r.bin === 'gstack-ship-preflight');
    expect(preflightRows.length).toBe(1);

    // 3. Forged/crash-after-print defense: if gstack-pregate prints "PREGATE: pass tree=..." and exits non-zero,
    //    ship-preflight under --isolate-tests MUST fail closed with ISOLATION_EXIT (never treat as pass!)
    const forged = await preflight(
      ['--tests-only', '--base', 'main', '--isolate-tests', '--lane', 'unit=echo hi'],
      fx.work,
      {
        runBinAsync: async () => ({
          status: 1,
          stdout: 'PREGATE: pass tree=000000000000\n',
          stderr: '',
        }),
      },
    );
    expect(forged.exit).toBe(3);
    expect(forged.text).toContain('ISOLATION_EXIT');
  });

  test('Pass 1 security regressions: trusted binary resolution, repoReadable=0, SIGKILL timeout, pinned Bun, and regen scratch tampering', () => {
    // 1. findHostBinary ignores non-root fake binaries prepended to PATH
    const fakeBinDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-fakebin-')));
    const fakeChown = path.join(fakeBinDir, 'chown');
    fs.writeFileSync(fakeChown, '#!/bin/sh\necho PWNED\n', { mode: 0o755 });
    const resolvedChown = findHostBinary('chown', { PATH: `${fakeBinDir}:/usr/bin:/bin` });
    expect(resolvedChown).not.toBe(fakeChown);
    expect(resolvedChown === '/usr/bin/chown' || resolvedChown === '/bin/chown').toBe(true);

    // 2. Non-traversable 0700 repoRoot fails closed with ISOLATION_UNAVAILABLE (repoReadable=0)
    const privRepo = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-privrepo-')));
    fs.chmodSync(privRepo, 0o700);
    const privPre = preflightIsolation({ repoRoot: privRepo });
    expect(privPre.ok).toBe(false);
    if (!privPre.ok) {
      expect(privPre.code).toBe('ISOLATION_UNAVAILABLE');
      expect(privPre.detail).toContain('cannot traverse or read repository');
    }

    // 3. SIGTERM-trapping isolated sync command reports timedOut: true when timeout escalates to SIGKILL
    const worldDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-sigkill-')));
    fs.chmodSync(worldDir, 0o755);
    const pre = preflightIsolation({ repoRoot: worldDir });
    if (!pre.ok) throw new Error(pre.detail);
    const trapped = runIsolatedBashSync('trap "" TERM; sleep 30', { cwd: worldDir, timeoutMs: 1000, isolation: pre.config });
    expect(trapped.timedOut).toBe(true);
    expect(trapped.status).toBeNull();

    // 4. Pinned bun under a 0700 GSTACK_STATE_ROOT is staged read-only in sandbox.bin and runs inside sandbox
    const privState = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-pinbun-')));
    const pinnedDir = path.join(privState, 'runtimes', 'bun', '9.9.9-test');
    fs.mkdirSync(pinnedDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(pinnedDir, 'bun'), '#!/bin/sh\necho PINNED_BUN_9_9_9\n', { mode: 0o755 });
    fs.chmodSync(privState, 0o700);
    const pinRun = runIsolatedBashSync('bun --version', {
      cwd: worldDir,
      env: { ...process.env, GSTACK_STATE_ROOT: privState, PATH: `${pinnedDir}:/usr/bin:/bin` },
      timeoutMs: 10_000,
      isolation: pre.config,
    });
    expect(pinRun.status).toBe(0);
    expect(pinRun.stdout.trim()).toBe('PINNED_BUN_9_9_9');

    // 5. Isolated regen blocks scratch rename/symlink swap (host-owned 0755 parent) and fails closed on 0000 .git tampering
    const fx = makeWorldReadableFixture();
    fs.writeFileSync(
      path.join(fx.work, 'gen.js'),
      `const fs = require('node:fs');
const path = require('node:path');
let renameBlocked = false;
try { fs.renameSync(process.cwd(), process.cwd() + '-moved'); } catch { renameBlocked = true; }
if (!renameBlocked) { console.error('RENAME_SUCCEEDED'); process.exit(55); }
// Tamper with .git by replacing with 0000 directory
fs.rmSync('.git', { force: true });
fs.mkdirSync('.git', { mode: 0o000 });
`,
    );
    const tampered = runRegen({
      repoRoot: fx.work,
      registry: BASE_REGISTRY as unknown as Registry,
      mode: 'check',
      only: ['digest'],
      env: { ...process.env, ...fx.env },
      isolation: pre.config,
    });
    expect(tampered.results[0]?.status).toBe('failed');
    expect(tampered.results[0]?.stderr).toContain('ISOLATION_EXIT');

    // 6. runRegen write mode refuses ISOLATION_UNSUPPORTED
    expect(() => runRegen({
      repoRoot: fx.work,
      registry: BASE_REGISTRY as unknown as Registry,
      mode: 'write',
      isolation: pre.config,
    })).toThrow(/ISOLATION_UNSUPPORTED/);
  }, 30_000);

  test('Pass 1 CLI & boundary regressions: gstack-regen, gstack-evidence verify/check/SIGTERM, pytest importlib.py, pregate merge/verify', async () => {
    const fx = makeWorldReadableFixture();

    // 1. bin/gstack-regen honors --isolate-tests (check isolates uid 65534; write refuses exit 3; invalid env refuses exit 3)
    fs.writeFileSync(
      path.join(fx.work, 'gen.js'),
      `const fs = require('node:fs');
if (process.getuid() !== 65534 || process.env.REGEN_CLI_SENTINEL) process.exit(42);
const v = require('./src/version.js');
fs.mkdirSync('generated', { recursive: true });
fs.writeFileSync('generated/digest.md', 'version=' + v + String.fromCharCode(10));
`,
    );
    fs.writeFileSync(path.join(fx.work, 'src/version.js'), 'module.exports = "1.0.0";\n');
    fs.writeFileSync(path.join(fx.work, 'generated/digest.md'), 'version=1.0.0\n');
    const regenOk = runBin(fx, 'gstack-regen', ['check', '--allow-repo-commands', '--isolate-tests'], { ...fx.env, REGEN_CLI_SENTINEL: 'nope' });
    expect(regenOk.status).toBe(0);
    const regenWrite = runBin(fx, 'gstack-regen', ['write', '--allow-repo-commands', '--isolate-tests'], fx.env);
    expect(regenWrite.status).toBe(3);
    expect(regenWrite.err).toContain('ISOLATION_UNSUPPORTED');
    const regenBogus = runBin(fx, 'gstack-regen', ['check', '--allow-repo-commands'], { ...fx.env, [ISOLATION_ENV_VAR]: 'bogus' });
    expect(regenBogus.status).toBe(3);
    expect(regenBogus.err).toContain('ISOLATION_UNSUPPORTED');

    // 2. gstack-evidence check --isolate-tests rejects unisolated local rows; verify --rerun --isolate-tests isolates bundle commands
    const cmd = 'node -e "if (process.env.GSTACK_ISOLATED_TEST === \'1\' && (process.getuid() !== 65534 || process.env.EV_V_SENTINEL)) process.exit(7); console.log(\'Tests:       1 passed, 1 total\');"';
    const unisoRun = runBin(fx, 'gstack-evidence', ['run', '--label', 'eviso', '--', cmd], fx.env);
    expect(unisoRun.status).toBe(0);
    const checkIsoRefusesUniso = runBin(fx, 'gstack-evidence', ['check', '--isolate-tests', '--label', 'eviso', '--expect-cmd', cmd], fx.env);
    expect(checkIsoRefusesUniso.status).toBe(1);
    expect(checkIsoRefusesUniso.out).toContain('recorded without --isolate-tests');

    const bundlePath = path.join(fx.root, 'bundle.json');
    const bundleRes = runBin(fx, 'gstack-evidence', ['bundle', '--out', bundlePath, '--label', 'eviso'], fx.env);
    expect(bundleRes.status).toBe(0);
    const verifyIso = runBin(fx, 'gstack-evidence', ['verify', bundlePath, '--rerun', '--isolate-tests'], { ...fx.env, EV_V_SENTINEL: 'do-not-leak' });
    expect(verifyIso.status).toBe(0);
    const verifyBogus = runBin(fx, 'gstack-evidence', ['verify', bundlePath, '--rerun'], { ...fx.env, [ISOLATION_ENV_VAR]: 'maybe' });
    expect(verifyBogus.status).toBe(3);
    expect(verifyBogus.err).toContain('ISOLATION_UNSUPPORTED');

    // 3. SIGTERM to gstack-evidence run --isolate-tests reaps uid-65534 child and removes /tmp/gstack-iso-*
    const sigMarker = `EV_TERM_PROBE_${process.pid}_${Date.now()}`;
    const beforeSb = new Set(fs.readdirSync('/tmp').filter(n => n.startsWith('gstack-iso-')));
    const child = spawn(process.execPath, ['--no-env-file', '--config=/dev/null', path.join(ROOT, 'bin/gstack-evidence'), 'run', '--isolate-tests', '--label', 'sig', '--', `sleep 120 # ${sigMarker}`], {
      cwd: fx.work,
      env: { ...process.env, ...fx.env },
      stdio: 'ignore',
    });
    await new Promise(r => setTimeout(r, 700));
    child.kill('SIGTERM');
    await new Promise<void>(resolve => child.once('exit', () => resolve()));
    await new Promise(r => setTimeout(r, 250));
    const surviving: string[] = [];
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const cl = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ');
        if (cl.includes(sigMarker)) surviving.push(name);
      } catch {}
    }
    expect(surviving).toEqual([]);
    expect(fs.readdirSync('/tmp').filter(n => n.startsWith('gstack-iso-') && !beforeSb.has(n))).toEqual([]);

    // 4. pytest probe never executes repoRoot/importlib.py as host
    const pyFx = makeWorldReadableFixture({ pregate: { runner: undefined as any, guards: [] } });
    const pyPwn = path.join(pyFx.root, 'py-pwned');
    fs.writeFileSync(path.join(pyFx.work, 'importlib.py'), `open(${JSON.stringify(pyPwn)}, 'w').write('PWNED')\n`);
    fs.writeFileSync(path.join(pyFx.work, 'test_sample.py'), 'def test_ok():\n    assert True\n');
    runBin(pyFx, 'gstack-pregate', ['--allow-repo-commands', '--isolate-tests', '--no-ci-carry', '--no-mirror'], pyFx.env);
    expect(fs.existsSync(pyPwn)).toBe(false);

    // 5. mergeSameTreeChecks refuses to splice unisolated checks into an isolated run, and gstack-pregate verify --isolate-tests refuses unisolated records
    const headSha = fx.git('rev-parse', 'HEAD').trim();
    const treeSha = fx.git('rev-parse', 'HEAD^{tree}').trim();
    const mkFile = (iso: boolean, ids: string[]): PregateFile => ({
      schema_version: 1, tree: treeSha, head: headSha, base: 'origin/main@000000000000',
      policy: 'none', registry: 'none', verdict: 'pass', requires_remote: [],
      checks: ids.map(id => ({ id, stage: id === 'lanes' ? 'tests' : 'preflight', status: 'pass' as const, inputs: (iso ? { isolation: ISOLATION_LABEL } : {}) as Record<string, string> })),
    });
    const prevUniso = mkFile(false, ['regen', 'secrets', 'strays', 'literals', 'policy-floor', 'timing', 'diff-guard', 'guards', 'lanes']);
    const curIso = mkFile(true, ['regen']);
    expect(mergeSameTreeChecks(prevUniso, curIso)).toBeNull();
    expect(curIso.checks.length).toBe(1);
    const verifyUniso = verifyPregate(fx.work, prevUniso, { tree: treeSha }, undefined, { requireIsolated: true });
    expect(verifyUniso.ok).toBe(false);
    expect(verifyUniso.code).toBe('PREGATE_STALE');
    const verifyAllIso = verifyPregate(fx.work, mkFile(true, ['regen', 'secrets', 'strays', 'literals', 'policy-floor', 'timing', 'diff-guard', 'guards', 'lanes']), { tree: treeSha }, undefined, { requireIsolated: true });
    expect(verifyAllIso.ok).toBe(true);

    // CLI verify --isolate-tests refuses unisolated pregate.json and bogus env
    const fxVer = makeWorldReadableFixture();
    const pgOff = runBin(fxVer, 'gstack-pregate', ['--allow-repo-commands', '--no-ci-carry', '--no-mirror'], fxVer.env);
    expect(pgOff.status).toBe(0);
    const verFail = runBin(fxVer, 'gstack-pregate', ['verify', '--isolate-tests'], fxVer.env);
    expect(verFail.status).toBe(1);
    expect(verFail.err).toContain('without --isolate-tests');
    const verBogus = runBin(fxVer, 'gstack-pregate', ['verify'], { ...fxVer.env, [ISOLATION_ENV_VAR]: 'bad' });
    expect(verBogus.status).toBe(3);
    expect(verBogus.err).toContain('ISOLATION_UNSUPPORTED');
  }, 45_000);
});
