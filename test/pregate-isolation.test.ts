/**
 * Front-loaded contract, live-kernel security, and Pass-2 regression tests for
 * the opt-in Linux unshare/setpriv isolated test launcher (lib/pregate/isolation.ts
 * and all untrusted spawn boundaries).
 *
 * Covers:
 * - Opt-in default OFF behavior (zero change when unset or "0")
 * - Fail-closed refusals (ISOLATION_UNSUPPORTED, ISOLATION_UNAVAILABLE,
 *   ISOLATION_PROOF, ISOLATION_EXIT) on non-Linux, invalid env, --remote,
 *   in-place mutators (regen write, finish --build, clear release_tool),
 *   missing binaries/sudo, failed kernel invariants, and forged exit-0 lines
 * - Strict environment allowlist, real-bun shim resolution, POSIX path
 *   canonicalization, symlink traversal checks, and shell-metacharacter safety
 * - Live Linux kernel invariants (uid/gid 65534, empty groups, CapEff=0,
 *   NoNewPrivs=1, /=0:0, /tmp=0:0, lo-only netns, private 0700 HOME/TMPDIR,
 *   host secrets/state-root/drive blocked, pipe-controlled PID-ns teardown
 *   without sudo -n kill, fd 3 non-leakage, 0000 dir restore without following
 *   external symlinks)
 * - End-to-end isolation across all untrusted spawn boundaries:
 *   1. supervise.ts (lanes & guards, including CPU-active silent worker & trap "" TERM)
 *   2. lib/regen.ts (mode: 'check', fail-closed IsolationAbortError on tampering, 0000 restore)
 *   3. lib/run-evidence.ts runInventory + lib/pregate/run-check.ts
 *   4. bin/gstack-evidence (run, --reuse, passed, check, verify ledger & --rerun, SIGTERM)
 *   5. lib/pregate/lane-selection.ts (selection manifest)
 *   6. lib/pregate/docs-only-lane.ts (docs reader bun test)
 *   7. lib/ship-mechanical.ts mechanicalPaths golden regen + lib/ship-release.ts finish --build
 *   8. lib/pregate/remote-receipt.ts clear release_tool refusal
 *   9. Isolation provenance checks across verifyPregate, remoteGateStandIn, ship-queue, ship-phase
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ISOLATION_ENV_VAR,
  ISOLATION_GID,
  ISOLATION_LABEL,
  ISOLATION_UID,
  IsolationAbortError,
  buildIsolatedArgv,
  buildIsolatedEnv,
  findHostBinary,
  isExecutableByOther,
  isGstackBunShim,
  isIsolatedBinaryAvailable,
  isTraversableByOther,
  isolatedProbeEnv,
  normalizePosixPath,
  parseAndValidateProof,
  preflightIsolation,
  prepareIsolatedScratchDir,
  resolveIsolationMode,
  resolveRealBun,
  restoreHostScratchDir,
  runIsolatedBashSync,
  runIsolatedCommandSync,
  type IsolationConfig,
  type IsolationSandbox,
} from '../lib/pregate/isolation';
import { isSafeRegenDir, isolatedTmpParent, stagePinnedBun, stageSharedBunDir } from '../lib/pregate/isolation-scratch';
import { collectTmpBindPaths } from '../lib/pregate/isolation-mount';
import { createSandbox } from '../lib/pregate/isolation';
import { launchRuntime } from '../lib/pregate/runtime';
import { buildReceipt } from '../lib/tree-receipt';
import { loadPolicyFromHead } from '../lib/ship-policy';
import { clearDecision, mergeSameTreeChecks, verifyPregate } from '../lib/pregate';
import type { PregateFile } from '../lib/headless-artifacts';
import { supervise } from '../lib/pregate/supervise';
import { runRegen, type Registry } from '../lib/regen';
import { regenCheck } from '../lib/pregate/checks/regen';
import { runInventory } from '../lib/run-evidence';
import { buildRunCheck } from '../lib/pregate/run-check';
import { laneFileSet } from '../lib/pregate/lane-selection';
import { docsOnlyLane } from '../lib/pregate/docs-only-lane';
import { buildContext } from '../lib/pregate/context';
import { preflight } from '../lib/ship-preflight';
import { release } from '../lib/ship-release';
import { mechanicalPaths } from '../lib/ship-mechanical';
import { remoteGateStandIn } from '../lib/remote-gate-stand-in';
import { ready as queueReady } from '../lib/ship-queue';
import { runPhase } from '../lib/ship-phase';
import { classifyCommandEnvironment } from '../lib/pregate/environment';
import { buildBundle, compareIdentity, executionIdentity, verifyBundle } from '../lib/evidence-bundle';
import { BASE_PREGATE, BASE_REGISTRY, ROOT, makeFixtureRepo, runBin } from './helpers/pregate-fixture';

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
  const probe = spawnSync('sudo', ['-n', 'unshare', '-m', '-n', '--pid', '--fork', '--mount-proc', '--kill-child=SIGKILL', '--', 'true'], {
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
    const blockedSecretKeys = [
      'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN',
      'UBICLOUD_API_KEY', 'TRUNK_API_TOKEN', 'EXA_API_KEY', 'GSTACK_SUPABASE_API_KEY',
      'AGENTRUN_API_KEY', 'AWS_SECRET_ACCESS_KEY',
    ] as const;
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin:/bin:/home/user/.gstack/launch',
      HOME: '/home/user',
      TMPDIR: '/home/user/tmp',
      LANG: 'C.UTF-8',
      CI: '1',
      ...Object.fromEntries(blockedSecretKeys.map((k, i) => [k, `fixture-${i}`])),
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
        ip: '/usr/sbin/ip', mount: '/usr/bin/mount', find: '/usr/bin/find', timeout: '/usr/bin/timeout',
        chown: '/usr/bin/chown', chmod: '/usr/bin/chmod', rm: '/usr/bin/rm', env: '/usr/bin/env',
      },
      proof: {
        uid: 65534, gid: 65534, groups: [], capEff: '0000000000000000', noNewPrivs: 1,
        rootOwner: '0:0', tmpOwner: '0:0', netLinks: ['lo'], pid: 2,
        homeWritable: true, tmpWritable: true, sentinelAbsent: true,
        stateRootBlocked: true, driveBlocked: true, socketsBlocked: true,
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
      socketsBlocked: '1',
      nsPid: 'pid:[222]',
      nsNet: 'net:[333]',
      nsMnt: 'mnt:[444]',
      nsIpc: 'ipc:[555]',
    };
    const hostNs = { pid: 'pid:[1]', net: 'net:[2]', mnt: 'mnt:[3]', ipc: 'ipc:[4]' };
    const render = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join('\n');
    expect(parseAndValidateProof(render(good), { expectedSentinel: 's1', hostNamespaces: hostNs }).ok).toBe(true);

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
      ['host sockets reachable', { socketsBlocked: '0' }],
      ['PID ns matches host', { nsPid: 'pid:[1]' }],
      ['net ns matches host', { nsNet: 'net:[2]' }],
      ['mount ns matches host', { nsMnt: 'mnt:[3]' }],
      ['IPC ns matches host', { nsIpc: 'ipc:[4]' }],
      ['home not writable', { homeWritable: '0' }],
      ['tmp not writable', { tmpWritable: '0' }],
    ];
    for (const [label, patch] of cases) {
      const r = parseAndValidateProof(render({ ...good, ...patch }), { expectedSentinel: 's1', hostNamespaces: hostNs });
      expect(r.ok, `expected ISOLATION_PROOF for ${label}`).toBe(false);
      if (!r.ok) expect(r.code).toBe('ISOLATION_PROOF');
    }
    const { sentinelValue: _omit, ...noSentinelField } = good;
    const missingSent = parseAndValidateProof(render(noSentinelField), { expectedSentinel: 's1', hostNamespaces: hostNs });
    expect(missingSent.ok).toBe(false);
    if (!missingSent.ok) expect(missingSent.code).toBe('ISOLATION_PROOF');
  });

  test('Pass-2 unit regressions: path canonicalization (#7), symlink traversal (#6), bun shim resolution (#1/#8), zero sudo-kill (#2), partial-chown rollback (#4)', () => {
    // #7: normalizePosixPath collapses .. (cross-platform)
    expect(normalizePosixPath('/usr/bin/../../tmp/evil')).toBe('/tmp/evil');
    expect(normalizePosixPath('/usr//bin/./chown')).toBe('/usr/bin/chown');

    // #2: static architecture invariant — zero sudo -n kill in isolation/supervise/ship-bin-common (cross-platform)
    const isoSrc = fs.readFileSync(path.join(ROOT, 'lib/pregate/isolation.ts'), 'utf8');
    const supSrc = fs.readFileSync(path.join(ROOT, 'lib/pregate/supervise.ts'), 'utf8');
    const sbcSrc = fs.readFileSync(path.join(ROOT, 'lib/ship-bin-common.ts'), 'utf8');
    expect(isoSrc).not.toContain('killIsolatedProcess');
    expect(supSrc).not.toContain('killIsolatedProcess');
    expect(sbcSrc).not.toContain('killIsolatedProcess');
    expect(isoSrc).toContain("'chmod'");
    expect(isoSrc).not.toMatch(/REQUIRED_BINS[^;]*'kill'/);

    if (process.platform !== 'linux') return;

    const evilDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-dotdot-')));
    fs.chmodSync(evilDir, 0o755);
    const evilChown = path.join(evilDir, 'chown');
    fs.writeFileSync(evilChown, '#!/bin/sh\necho EVIL\n', { mode: 0o755 });
    const traversedEntry = `/usr/bin/../..${evilDir}`;
    const resolved = findHostBinary('chown', { PATH: `${traversedEntry}:/usr/bin:/bin` });
    expect(resolved).not.toBe(evilChown);
    expect(resolved === '/usr/bin/chown' || resolved === '/bin/chown').toBe(true);

    // #6: isTraversableByOther & isExecutableByOther reject symlinks pointing through 0700 dirs
    const rootDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-trav-')));
    fs.chmodSync(rootDir, 0o755);
    const privDir = path.join(rootDir, 'priv');
    const pubDir = path.join(rootDir, 'pub');
    const nestedPub = path.join(privDir, 'nested-pub');
    fs.mkdirSync(nestedPub, { recursive: true, mode: 0o755 });
    fs.chmodSync(privDir, 0o700);
    fs.mkdirSync(pubDir, { mode: 0o755 });
    const privBin = path.join(nestedPub, 'tool');
    fs.writeFileSync(privBin, '#!/bin/sh\necho hi\n', { mode: 0o755 });
    const linkDir = path.join(pubDir, 'link-to-nested');
    fs.symlinkSync(nestedPub, linkDir);
    const relLinkBin = path.join(pubDir, 'rel-tool');
    fs.symlinkSync('../priv/nested-pub/tool', relLinkBin);
    expect(isTraversableByOther(pubDir)).toBe(true);
    expect(isTraversableByOther(privDir)).toBe(false);
    expect(isTraversableByOther(nestedPub)).toBe(false);
    expect(isTraversableByOther(linkDir)).toBe(false);
    expect(isExecutableByOther(privBin)).toBe(false);
    expect(isExecutableByOther(relLinkBin)).toBe(false);

    // #1 & #8: isGstackBunShim detects shim scripts, resolveRealBun skips shims, isolatedProbeEnv drops 0700 dirs, stagePinnedBun chmods 0755 & throws on failure
    const shimRoot = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-shim-')));
    fs.chmodSync(shimRoot, 0o755);
    const shimDir = path.join(shimRoot, 'shim');
    const realDir = path.join(shimRoot, 'real');
    fs.mkdirSync(shimDir, { mode: 0o755 });
    fs.mkdirSync(realDir, { mode: 0o755 });
    const fakeShim = path.join(shimDir, 'bun');
    fs.writeFileSync(fakeShim, '#!/bin/sh\n# gstack-bun-shim: gstack-owned; delete this file to remove it\nexec /nonexistent/bun --no-env-file "$@"\n', { mode: 0o755 });
    const fakeReal = path.join(realDir, 'bun');
    fs.writeFileSync(fakeReal, '#!/bin/sh\necho 1.4.4\n', { mode: 0o755 });
    expect(isGstackBunShim(fakeShim)).toBe(true);
    expect(isGstackBunShim(fakeReal)).toBe(false);
    const realRes = resolveRealBun({ PATH: `${shimDir}:${realDir}:/usr/bin` }, shimRoot);
    expect(realRes?.real).toBe(fakeReal);
    expect(realRes?.wasShim).toBe(true);

    const probeSecretKey = ['ANTHROPIC', 'API', 'KEY'].join('_');
    const probeEnv = isolatedProbeEnv({
      PATH: `${privDir}:${pubDir}:/usr/bin`,
      HOME: privDir,
      GSTACK_STATE_ROOT: privDir,
      [probeSecretKey]: 'fixture-drop',
    });
    expect(probeEnv.PATH).not.toContain(privDir);
    expect(probeEnv[probeSecretKey]).toBeUndefined();

    // stagePinnedBun throws on staging failure when target dir is unwritable / non-directory
    const badBinTarget = path.join(shimRoot, 'not-a-dir');
    fs.writeFileSync(badBinTarget, 'file');
    const privBunDir = path.join(privDir, 'bunbin');
    fs.mkdirSync(privBunDir, { mode: 0o700 });
    fs.writeFileSync(path.join(privBunDir, 'bun'), '#!/bin/sh\necho 9.9.9\n', { mode: 0o755 });
    expect(() => stagePinnedBun(badBinTarget, { PATH: `${privBunDir}:/usr/bin`, GSTACK_STATE_ROOT: privDir }, shimRoot)).toThrow();

    // #4 + adversarial-native#2: un-nested gstack-regen-* is refused; nested work chowns children BEFORE dir and restores via find ! -type l
    const scratchParent = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-regen-rb-')));
    fs.chmodSync(scratchParent, 0o755);
    expect(isSafeRegenDir(scratchParent)).toBe(false);
    const scratchBase = path.join(scratchParent, 'work');
    fs.mkdirSync(scratchBase, { mode: 0o755 });
    expect(isSafeRegenDir(scratchBase)).toBe(true);
    fs.writeFileSync(path.join(scratchBase, 'a.txt'), 'a');
    const sudoLog = path.join(shimRoot, 'fake-sudo-rb.log');
    const fakeSudoRb = path.join(shimRoot, 'fake-sudo-rb.sh');
    fs.writeFileSync(
      fakeSudoRb,
      `#!/bin/sh\necho "$*" >> ${JSON.stringify(sudoLog)}\ncase "$*" in\n  *"-hR 65534:65534"*) echo "simulated child chown fail" >&2; exit 1 ;;\n  *) exit 0 ;;\nesac\n`,
      { mode: 0o755 },
    );
    const rbConfig: IsolationConfig = {
      enabled: true,
      uid: ISOLATION_UID,
      gid: ISOLATION_GID,
      bins: {
        sudo: fakeSudoRb, unshare: '/usr/bin/unshare', setpriv: '/usr/bin/setpriv',
        ip: '/usr/sbin/ip', mount: '/usr/bin/mount', find: '/usr/bin/find', timeout: '/usr/bin/timeout',
        chown: '/usr/bin/chown', chmod: '/usr/bin/chmod', rm: '/usr/bin/rm', env: '/usr/bin/env',
      },
      proof: {
        uid: 65534, gid: 65534, groups: [], capEff: '0000000000000000', noNewPrivs: 1,
        rootOwner: '0:0', tmpOwner: '0:0', netLinks: ['lo'], pid: 2,
        homeWritable: true, tmpWritable: true, sentinelAbsent: true,
        stateRootBlocked: true, driveBlocked: true, socketsBlocked: true,
      },
    };
    expect(() => prepareIsolatedScratchDir(scratchParent, rbConfig)).toThrow(/non-regen directory/);
    expect(() => prepareIsolatedScratchDir(scratchBase, rbConfig)).toThrow(/chown regen scratch children failed/);
    const hostOwner = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
    const logged = fs.readFileSync(sudoLog, 'utf8');
    expect(logged).toContain(`-h ${hostOwner}`);
    expect(logged).toContain(`-hR ${hostOwner}`);
    expect(logged).toContain('! -type l -exec /usr/bin/chmod u+rwX');
    expect(logged.indexOf(`-hR 65534:65534`)).toBeGreaterThan(-1);
    expect(logged).not.toContain(`-h 65534:65534`);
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
          [['ANTHROPIC', 'API', 'KEY'].join('_')]: 'fixture-value',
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
    expect(['EACCES', 'ENOENT']).toContain(parsed.stateErr);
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

  test('supervise timeout kills trap-TERM isolated child and setsid grandchild via control pipe (#2/#3) without leaking fd 3', async () => {
    const worldCwd = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-sup-cwd-')));
    fs.chmodSync(worldCwd, 0o755);
    const pre = preflightIsolation({ repoRoot: worldCwd });
    if (!pre.ok) throw new Error(pre.detail);
    const marker = `ISO_SETSID_PROBE_${process.pid}_${Date.now()}`;
    const logDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-sup-')));
    const log = path.join(logDir, 'run.log');
    fs.writeFileSync(log, '', { mode: 0o600 });
    const beforeSandboxes = new Set(fs.readdirSync('/tmp').filter(n => n.startsWith('gstack-iso-')));

    // Verify fd 3 (control pipe) is NOT leaked into uid-65534 child under controlPipe mode
    const fdLog = path.join(logDir, 'fd.log');
    fs.writeFileSync(fdLog, '', { mode: 0o600 });
    const fdRes = await supervise({
      command: 'sh -c "if [ -e /proc/self/fd/3 ]; then echo LEAKED_FD3; exit 9; else echo FD3_CLOSED; fi"',
      cwd: worldCwd,
      env: process.env,
      log: fdLog,
      deadline: Date.now() + 10_000,
      stallMs: 0,
      graceMs: 300,
      pollMs: 100,
      label: 'iso-fd3-check',
      progress: () => {},
      isolation: pre.config,
    });
    expect(fdRes.outcome).toBe('exited');
    expect(fdRes.exit).toBe(0);
    expect(fs.readFileSync(fdLog, 'utf8')).toContain('FD3_CLOSED');

    // Timeout with trap "" TERM + setsid grandchild — proves pipe-controlled SIGTERM -> SIGKILL PID-ns reap!
    const res = await supervise({
      command: `trap "" TERM; setsid sleep 120 # ${marker}\nsleep 120`,
      cwd: worldCwd,
      env: { ...process.env, INERT_SUP_SECRET: 'do-not-leak' },
      log,
      deadline: Date.now() + 900,
      stallMs: 0,
      graceMs: 300,
      pollMs: 100,
      label: 'iso-timeout-probe',
      progress: () => {},
      isolation: pre.config,
    });
    expect(res.outcome).toBe('timeout');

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
    fs.writeFileSync(path.join(fx.work, 'bin/tool'), '#!/bin/sh\necho v2\n', { mode: 0o755 });
    const genRun = spawnSync('node', ['gen.js'], { cwd: fx.work, encoding: 'utf8', timeout: 15_000 });
    expect(genRun.status).toBe(0);

    const sharedEnv = {
      ...fx.env,
      HOST_LANE_SENTINEL: 'inert-lane-secret',
      HOST_GUARD_SENTINEL: 'inert-guard-secret',
    };

    const offRun = runBin(fx, 'gstack-pregate', ['--allow-repo-commands', '--no-ci-carry', '--no-mirror'], sharedEnv);
    expect(offRun.status).toBe(0);
    expect(offRun.out).toContain('PREGATE: pass');
    expect(offRun.out).toContain('TEST_UID=' + process.getuid!() + ' TEST_SENTINEL=inert-lane-secret');

    const onRun = runBin(fx, 'gstack-pregate', ['--allow-repo-commands', '--isolate-tests', '--no-ci-carry', '--no-mirror', '--explain'], sharedEnv);
    expect(onRun.status).toBe(0);
    expect(onRun.out).toContain('PREGATE: pass');
    expect(onRun.out).toContain('TEST_UID=65534 TEST_SENTINEL=NONE');
    expect(onRun.out).toContain('isolation: linux unshare+setpriv');

    const guardRun = runBin(fx, 'gstack-pregate', ['--stage', 'guards', '--allow-repo-commands', '--isolate-tests', '--no-mirror'], sharedEnv);
    expect(guardRun.status).toBe(0);

    const fxRemote = makeWorldReadableFixture({ pregate: { ...BASE_PREGATE, remote_gate: 'echo SHOULD_NEVER_RUN' } });
    const remoteRefuse = runBin(fxRemote, 'gstack-pregate', ['--remote', '--spend-cap', '5', '--allow-repo-commands', '--isolate-tests', '--no-mirror'], fxRemote.env);
    expect(remoteRefuse.status).toBe(3);
    expect(remoteRefuse.err).toContain('ISOLATION_UNSUPPORTED');
    expect(remoteRefuse.out + remoteRefuse.err).not.toContain('SHOULD_NEVER_RUN');
  }, 30_000);

  test('Boundary 2: runRegen check isolates generator, restores 0000 subdirs without following external symlinks (#4), and aborts immediately via IsolationAbortError on tampering (#5)', async () => {
    const fx = makeWorldReadableFixture();
    const pre = preflightIsolation({ repoRoot: fx.work });
    if (!pre.ok) throw new Error(pre.detail);
    fs.writeFileSync(path.join(fx.work, 'src/version.js'), 'module.exports = "1.0.0";\n');

    // #4 live kernel test: restoreHostScratchDir restores 0000 subdir created by uid 65534 without altering external symlink target (0644)
    const externalTarget = path.join(fx.root, 'external-readonly.txt');
    fs.writeFileSync(externalTarget, 'keep-mode', { mode: 0o644 });
    const scratch0000Parent = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-regen-0000-')));
    fs.chmodSync(scratch0000Parent, 0o755);
    const scratch0000 = path.join(scratch0000Parent, 'work');
    fs.mkdirSync(scratch0000, { mode: 0o755 });
    const prep = prepareIsolatedScratchDir(scratch0000, pre.config);
    const mkLocked = runIsolatedBashSync(
      `mkdir -p locked-sub && echo x > locked-sub/inside.txt && chmod 0000 locked-sub && ln -s ${JSON.stringify(externalTarget)} ext-link.txt`,
      { cwd: scratch0000, timeoutMs: 10_000, isolation: pre.config },
    );
    expect(mkLocked.status).toBe(0);
    const restored = restoreHostScratchDir(scratch0000, pre.config, prep);
    expect(restored.dotGitTampered).toBe(false);
    expect(fs.readFileSync(path.join(scratch0000, 'locked-sub/inside.txt'), 'utf8').trim()).toBe('x');
    expect(fs.statSync(externalTarget).mode & 0o777).toBe(0o644);
    fs.rmSync(scratch0000, { recursive: true, force: true });

    // Generator verifies uid 65534 and zero sentinel, and writes generated/digest.md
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

    // Stale detection under isolation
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

    // #5: Multi-entry registry where entry 1 tampers with .git -> runRegen IMMEDIATELY throws IsolationAbortError and NEVER runs entry 2!
    const entry2Marker = path.join(fx.root, 'entry2-should-never-run.txt');
    fs.writeFileSync(
      path.join(fx.work, 'gen.js'),
      `const fs = require('node:fs');
fs.rmSync('.git', { force: true });
fs.mkdirSync('.git', { mode: 0o000 });
`,
    );
    const twoEntryReg: Registry = {
      entries: [
        { id: 'first', command: 'node gen.js', inputs: ['src/**'], outputs: ['generated/digest.md'] },
        { id: 'second', command: `node -e "require('node:fs').writeFileSync(${JSON.stringify(entry2Marker)}, 'ran')"`, inputs: ['src/**'], outputs: ['generated/other.md'] },
      ],
    };
    let caught: unknown;
    try {
      runRegen({ repoRoot: fx.work, registry: twoEntryReg, mode: 'check', env: { ...process.env, ...fx.env }, isolation: pre.config });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(IsolationAbortError);
    expect((caught as IsolationAbortError).code).toBe('ISOLATION_EXIT');
    expect(fs.existsSync(entry2Marker)).toBe(false);

    // CLI bin/gstack-regen exits 3 (EXIT.refused) with ISOLATION_EXIT on tampering
    const cliTamper = runBin(fx, 'gstack-regen', ['check', '--allow-repo-commands', '--isolate-tests'], fx.env);
    expect(cliTamper.status).toBe(3);
    expect(cliTamper.err).toContain('ISOLATION_EXIT');

    // Pregate regenCheck catches IsolationAbortError and returns incomplete with ISOLATION_EXIT
    const builtCtx = buildContext({ repoRoot: fx.work, base: 'main', policyFrom: 'base', allowRepoCommands: true, isolateTests: true, env: { ...process.env, ...fx.env } });
    expect('ctx' in builtCtx).toBe(true);
    if ('ctx' in builtCtx) {
      const checkRes = await regenCheck.run(builtCtx.ctx);
      expect(checkRes.status).toBe('incomplete');
      expect(checkRes.code).toBe('ISOLATION_EXIT');
    }
  }, 30_000);

  test('Boundary 3: runInventory + buildRunCheck PREGATE_FILES_FILE run isolated as uid 65534', () => {
    const fx = makeWorldReadableFixture();
    const pre = preflightIsolation({ repoRoot: fx.work });
    if (!pre.ok) throw new Error(pre.detail);
    fx.git('remote', 'set-url', 'origin', 'https://github.com/garrytan/gstack-iso-fx.git');
    const listDirect = runInventory(
      'node -e "if (process.getuid() !== 65534 || process.env.INV_SENTINEL) process.exit(1); console.log(\'test/a.test.ts\');"',
      fx.work,
      { INV_SENTINEL: 'must-not-leak' },
      pre.config,
    );
    expect(listDirect).toEqual(['test/a.test.ts']);

    const origIso = process.env.GSTACK_PREGATE_ISOLATE;
    process.env.GSTACK_PREGATE_ISOLATE = '1';
    try {
      const check = buildRunCheck(fx.work, null, true, 'main');
      expect('error' in check).toBe(false);
      if ('error' in check) throw new Error(check.error);
      const tree = fx.git('rev-parse', 'HEAD^{tree}').trim();
      const invCmd = 'node -e "const fs=require(\'node:fs\'); if (process.getuid()!==65534) process.exit(2); process.stdout.write(fs.readFileSync(process.env.PREGATE_FILES_FILE,\'utf8\'));"';
      const got = check.inventory(invCmd, tree, ['test/selected-a.test.ts', 'test/selected-b.test.ts']);
      expect(got).toEqual(['test/selected-a.test.ts', 'test/selected-b.test.ts']);
    } finally {
      if (origIso === undefined) delete process.env.GSTACK_PREGATE_ISOLATE;
      else process.env.GSTACK_PREGATE_ISOLATE = origIso;
    }
  });

  test('Boundary 4: gstack-evidence isolates commands, rejects unisolated rows on reuse/passed/check/ledger-verify (#9), and fails closed exit 3 on verify --rerun isolation error (#10)', () => {
    const fx = makeWorldReadableFixture();
    const cmd = 'node -e "console.log(\'Tests:       1 passed, 1 total\'); console.error(\'UID=\' + process.getuid() + \' S=\' + (process.env.EV_SENTINEL || \'NONE\'));"';
    const env = { ...fx.env, EV_SENTINEL: 'inert-ev-secret' };

    // 1. Run unisolated first
    const uniso = runBin(fx, 'gstack-evidence', ['run', '--label', 'unit', '--', cmd], env);
    expect(uniso.status).toBe(0);
    expect(uniso.err).toContain(`UID=${process.getuid!()}`);

    // 2. passed --isolate-tests and check --isolate-tests MUST NOT accept unisolated row
    const passedBefore = runBin(fx, 'gstack-evidence', ['passed', '--isolate-tests', '--', cmd], env);
    expect(passedBefore.status).toBe(1);
    expect(passedBefore.out).toContain('NOT_PASSED:');

    const checkBefore = runBin(fx, 'gstack-evidence', ['check', '--isolate-tests', '--label', 'unit', '--expect-cmd', cmd], env);
    expect(checkBefore.status).toBe(1);
    expect(checkBefore.out).toContain('recorded without --isolate-tests');

    // #9: ledger-mode verify --isolate-tests MUST reject bundle backed by unisolated ledger record!
    const unisoBundle = path.join(fx.root, 'uniso-bundle.json');
    expect(runBin(fx, 'gstack-evidence', ['bundle', '--out', unisoBundle, '--label', 'unit'], env).status).toBe(0);
    const ledgerVerifyUniso = runBin(fx, 'gstack-evidence', ['verify', unisoBundle, '--isolate-tests'], env);
    expect(ledgerVerifyUniso.status).toBe(1);
    expect(ledgerVerifyUniso.out + ledgerVerifyUniso.err).toContain('recorded without --isolate-tests');

    // #10: verify --rerun --isolate-tests with broken isolation fails closed with exit 3 (not exit 1)
    const fakeSudo = makeFakeSudoBinDir(1, 'sudo: a password is required');
    fs.symlinkSync('/usr/bin/git', path.join(fakeSudo, 'git'));
    const verifyBroken = runBin(fx, 'gstack-evidence', ['verify', unisoBundle, '--rerun', '--isolate-tests'], { ...fx.env, PATH: fakeSudo });
    expect(verifyBroken.status).toBe(3);
    expect(verifyBroken.err).toContain('ISOLATION_UNAVAILABLE');

    // 3. run --reuse --isolate-tests executes isolated as uid 65534 (never reuses unisolated row)
    const isoRun = runBin(fx, 'gstack-evidence', ['run', '--reuse', '--isolate-tests', '--label', 'unit', '--', cmd], env);
    expect(isoRun.status).toBe(0);
    expect(isoRun.err).not.toContain('gstack-evidence: reused');
    expect(isoRun.err).toContain('UID=65534 S=NONE');

    // 4. Now passed, --reuse, ledger-mode verify, and --rerun verify all pass under --isolate-tests!
    expect(runBin(fx, 'gstack-evidence', ['passed', '--isolate-tests', '--', cmd], env).status).toBe(0);
    const isoReuse = runBin(fx, 'gstack-evidence', ['run', '--reuse', '--isolate-tests', '--label', 'unit', '--', cmd], env);
    expect(isoReuse.status).toBe(0);
    expect(isoReuse.err).toContain('gstack-evidence: reused');

    const isoBundle = path.join(fx.root, 'iso-bundle.json');
    expect(runBin(fx, 'gstack-evidence', ['bundle', '--out', isoBundle, '--label', 'unit'], env).status).toBe(0);
    expect(runBin(fx, 'gstack-evidence', ['verify', isoBundle, '--isolate-tests'], env).status).toBe(0);
    expect(runBin(fx, 'gstack-evidence', ['verify', isoBundle, '--rerun', '--isolate-tests'], env).status).toBe(0);
  }, 30_000);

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

    const fakeSudo = makeFakeSudoBinDir(1, 'sudo: a password is required');
    fs.symlinkSync('/usr/bin/git', path.join(fakeSudo, 'git'));
    const badPathEnv = { ...fx.env, PATH: fakeSudo };
    const pregateFail = runBin(fx, 'gstack-pregate', ['--allow-repo-commands', '--isolate-tests', '--no-ci-carry', '--no-mirror'], badPathEnv);
    expect(pregateFail.status).toBe(3);
    expect(pregateFail.err).toContain('ISOLATION_UNAVAILABLE');
    expect(fs.existsSync(markerFile)).toBe(false);

    const invalidEnv = runBin(fx, 'gstack-pregate', ['--allow-repo-commands', '--no-ci-carry', '--no-mirror'], { ...fx.env, [ISOLATION_ENV_VAR]: 'bogus' });
    expect(invalidEnv.status).toBe(3);
    expect(invalidEnv.err).toContain('ISOLATION_UNSUPPORTED');
    expect(fs.existsSync(markerFile)).toBe(false);

    const evFail = runBin(fx, 'gstack-evidence', ['run', '--isolate-tests', '--label', 'unit', '--', `touch ${markerFile}`], badPathEnv);
    expect(evFail.status).toBe(3);
    expect(evFail.err).toContain('ISOLATION_UNAVAILABLE');
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  test('Preserved invariants: PREGATE_HEAD_POLICY_LOOSENS still refuses, ship-calls.jsonl keeps single row, and ship-preflight fails closed with ISOLATION_EXIT on non-zero exit', async () => {
    const fx = makeWorldReadableFixture();
    const headCfg = { ...BASE_PREGATE, warn: ['secrets', 'strays'] };
    fs.writeFileSync(path.join(fx.work, '.gstack/pregate.json'), JSON.stringify(headCfg, null, 2));
    const loosen = runBin(fx, 'gstack-pregate', ['--policy-from', 'head', '--allow-repo-commands', '--isolate-tests', '--no-ci-carry', '--no-mirror'], fx.env);
    expect(loosen.status).toBe(3);
    expect(loosen.err).toMatch(/PREGATE_HEAD_POLICY_LOOSENS|PREGATE_CONFIG_INVALID/);

    fx.git('checkout', '--', '.gstack/pregate.json');

    const capyEnv: Record<string, string> = { ...fx.env, GSTACK_CAPY: '1' };
    runBin(
      fx,
      'gstack-ship-preflight',
      ['--tests-only', '--base', 'main', '--isolate-tests', '--lane', 'unit=node -e "console.log(\'1 pass\\n0 fail\\nRan 1 tests across 1 file.\')"'],
      capyEnv,
    );
    const callLogPath = path.join(fx.stateRoot, 'ship-calls.jsonl');
    expect(fs.existsSync(callLogPath)).toBe(true);
    const callRows = fs.readFileSync(callLogPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    expect(callRows.filter((r: any) => r.bin === 'gstack-ship-preflight').length).toBe(1);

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
  }, 20_000);

  test('Pass 1 & 2 security regressions: repoReadable=0, SIGKILL timeout, pinned Bun 0755 staging, flake-free SIGTERM handshake, and asserted pytest importlib.py isolation', async () => {
    // 1. Non-traversable 0700 repoRoot fails closed with ISOLATION_UNAVAILABLE
    const privRepo = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-privrepo-')));
    fs.chmodSync(privRepo, 0o700);
    const privPre = preflightIsolation({ repoRoot: privRepo });
    expect(privPre.ok).toBe(false);
    if (!privPre.ok) {
      expect(privPre.code).toBe('ISOLATION_UNAVAILABLE');
      expect(privPre.detail).toContain('cannot traverse or read repository');
    }

    // 2. SIGTERM-trapping isolated sync command reports timedOut: true when timeout escalates to SIGKILL
    const worldDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-sigkill-')));
    fs.chmodSync(worldDir, 0o755);
    const pre = preflightIsolation({ repoRoot: worldDir });
    if (!pre.ok) throw new Error(pre.detail);
    const trapped = runIsolatedBashSync('trap "" TERM; sleep 30', { cwd: worldDir, timeoutMs: 1000, isolation: pre.config });
    expect(trapped.timedOut).toBe(true);
    expect(trapped.status).toBeNull();

    // 3. Pinned bun under a 0700 GSTACK_STATE_ROOT is staged into 0755 sandbox.bin and runs inside sandbox (#8)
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

    // 4. Flake-free SIGTERM handshake to gstack-evidence run --isolate-tests reaps trap-TERM setsid child & removes /tmp/gstack-iso-* (#2/#3)
    const fx = makeWorldReadableFixture();
    const sigMarker = `EV_TERM_PROBE_${process.pid}_${Date.now()}`;
    const beforeSb = new Set(fs.readdirSync('/tmp').filter(n => n.startsWith('gstack-iso-')));
    const child = spawn(
      process.execPath,
      ['--no-env-file', '--config=/dev/null', path.join(ROOT, 'bin/gstack-evidence'), 'run', '--isolate-tests', '--label', 'sig', '--', `trap "" TERM; setsid sleep 120 & echo READY_FOR_SIGTERM; sleep 120 # ${sigMarker}`],
      { cwd: fx.work, env: { ...process.env, ...fx.env }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    await new Promise<void>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`timed out waiting for READY_FOR_SIGTERM; stdout=${buf}`)), 10_000);
      child.stdout?.on('data', d => {
        buf += d.toString('utf8');
        if (buf.includes('READY_FOR_SIGTERM')) { clearTimeout(timer); resolve(); }
      });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`child exited early with ${code}; stdout=${buf}`)); });
    });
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

    // 5. Assert pytest probe ACTUALLY runs isolated with -I and never executes repoRoot/importlib.py as host
    const pyFx = makeWorldReadableFixture({ pregate: { runner: undefined as any, guards: [] } });
    const pyPwn = path.join(pyFx.root, 'py-pwned');
    fs.writeFileSync(path.join(pyFx.work, 'importlib.py'), `open(${JSON.stringify(pyPwn)}, 'w').write('PWNED')\n`);
    fs.writeFileSync(path.join(pyFx.work, 'test_sample.py'), 'def test_ok():\n    assert True\n');
    const pyRes = runBin(pyFx, 'gstack-pregate', ['--allow-repo-commands', '--isolate-tests', '--no-ci-carry', '--no-mirror'], pyFx.env);
    // Pregate must actually reach the lanes check (pass, fail, or PREGATE_ENVIRONMENT if pytest isn't installed) — never crash/skip before probing!
    expect(pyRes.out + pyRes.err).toContain('PREGATE:');
    expect(pyRes.out + pyRes.err).toMatch(/pytest|lanes/);
    expect(fs.existsSync(pyPwn)).toBe(false);
  }, 40_000);

  test('Pass-2 Group C regressions: finish --build (#11), mechanicalPaths regen (#12), clear release_tool (#13), and stand-in/ship-queue/ship-phase provenance (#14)', async () => {
    const fx = makeWorldReadableFixture();
    const pre = preflightIsolation({ repoRoot: fx.work });
    if (!pre.ok) throw new Error(pre.detail);

    // #11: gstack-ship-release finish --build under --isolate-tests fails closed with ISOLATION_UNSUPPORTED and executes zero build commands
    const buildPwn = path.join(fx.root, 'build-ran.txt');
    const docsPost = path.join(fx.root, 'docs-post.json');
    fs.writeFileSync(docsPost, JSON.stringify({ hashes: {} }));
    const headTree = fx.git('rev-parse', 'HEAD^{tree}').trim();
    const finRefuse = await release(
      ['finish', '--base', 'main', '--reviewed-tree', headTree, '--docs-post', docsPost, '--build', `touch ${buildPwn}`, '--isolate-tests'],
      fx.work,
    );
    expect(finRefuse.exit).toBe(3);
    expect(finRefuse.text).toContain('ISOLATION_UNSUPPORTED');
    expect(fs.existsSync(buildPwn)).toBe(false);

    // #12: mechanicalPaths threads isolation config to runRegen so golden regeneration runs as uid 65534 with zero sentinel
    const mechFx = makeWorldReadableFixture();
    const mechPre = preflightIsolation({ repoRoot: mechFx.work });
    if (!mechPre.ok) throw new Error(mechPre.detail);
    fs.writeFileSync(path.join(mechFx.work, 'src/rule.ts'), 'export const RULE_COUNT = 10;\n');
    fs.writeFileSync(
      path.join(mechFx.work, 'gen.js'),
      `const fs = require('node:fs');
if (process.getuid() !== 65534) { console.error('MECH_NOT_ISO:' + process.getuid()); process.exit(71); }
if (process.env.MECH_SENTINEL) { console.error('MECH_LEAK'); process.exit(72); }
const src = fs.readFileSync('src/rule.ts', 'utf8');
const m = /RULE_COUNT = ([0-9]+)/.exec(src);
fs.mkdirSync('generated', { recursive: true });
fs.writeFileSync('generated/digest.md', 'rules=' + (m ? m[1] : '0') + String.fromCharCode(10));
`,
    );
    fs.writeFileSync(path.join(mechFx.work, 'generated/digest.md'), 'rules=10\n');
    mechFx.git('add', 'src/rule.ts', 'gen.js', 'generated/digest.md');
    mechFx.git('commit', '-m', 'seed mechanical rule');
    mechFx.git('push', 'origin', 'HEAD:main');
    const reviewedBase = mechFx.git('rev-parse', 'HEAD').trim();
    // Branch takes 11
    fs.writeFileSync(path.join(mechFx.work, 'src/rule.ts'), 'export const RULE_COUNT = 11;\n');
    fs.writeFileSync(path.join(mechFx.work, 'generated/digest.md'), 'rules=11\n');
    mechFx.git('add', 'src/rule.ts', 'generated/digest.md');
    mechFx.git('commit', '-m', 'take rule 11');
    const reviewed = mechFx.git('rev-parse', 'HEAD^{tree}').trim();
    // Current takes 12 after base moved
    fs.writeFileSync(path.join(mechFx.work, 'src/rule.ts'), 'export const RULE_COUNT = 12;\n');
    fs.writeFileSync(path.join(mechFx.work, 'generated/digest.md'), 'rules=12\n');
    mechFx.git('add', 'src/rule.ts', 'generated/digest.md');
    mechFx.git('commit', '-m', 'retake rule 12');
    const current = mechFx.git('rev-parse', 'HEAD^{tree}').trim();
    const origMechSent = process.env.MECH_SENTINEL;
    process.env.MECH_SENTINEL = 'must-not-leak-mech';
    let mechOut: ReturnType<typeof mechanicalPaths>;
    try {
      mechOut = mechanicalPaths(mechFx.work, {
        sides: { reviewedBase, reviewed, currentBase: reviewedBase, current },
        base: 'main',
        candidates: ['src/rule.ts', 'generated/digest.md'],
        declared: [{ path: 'src/rule.ts', template: 'export const RULE_COUNT = {n};', fields: [], regen: ['digest'] }],
        isolation: mechPre.config,
      });
    } finally {
      if (origMechSent === undefined) delete process.env.MECH_SENTINEL;
      else process.env.MECH_SENTINEL = origMechSent;
    }
    expect(mechOut.refused).toEqual([]);
    expect(mechOut.proven['generated/digest.md']).toContain('golden, regenerated by digest');

    // #13: gstack-pregate clear --allow-repo-commands --isolate-tests refuses release_tool with ISOLATION_UNSUPPORTED (exit 3) & never runs it
    const clrFx = makeWorldReadableFixture();
    const relToolPwn = path.join(clrFx.root, 'release-tool-pwned');
    fs.writeFileSync(path.join(clrFx.work, 'VERSION'), '1.0.0\n');
    fs.mkdirSync(path.join(clrFx.work, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(clrFx.work, 'dist/out.txt'), 'row: first\n');
    fs.writeFileSync(
      path.join(clrFx.work, '.gstack/ship-policy.json'),
      JSON.stringify({
        bump: 'patch',
        queue_mode: 'stamp-at-merge',
        stamp_files: ['VERSION'],
        release_outputs: ['dist/out.txt'],
        release_tool: `touch ${relToolPwn}`,
      }, null, 2),
    );
    clrFx.git('add', 'VERSION', 'dist/out.txt', '.gstack/ship-policy.json');
    clrFx.git('commit', '-m', 'seed policy with release_tool');
    clrFx.git('push', 'origin', 'HEAD:main');
    clrFx.git('checkout', '-b', 'stamp-clear-iso');
    const gatedTree = clrFx.git('rev-parse', 'HEAD^{tree}').trim();
    fs.writeFileSync(path.join(clrFx.work, 'VERSION'), '1.0.1\n');
    fs.writeFileSync(path.join(clrFx.work, 'dist/out.txt'), 'row: first\nrow: generated-release-entry\n');
    clrFx.git('add', 'VERSION', 'dist/out.txt');
    clrFx.git('commit', '-m', 'stamp version and release output');
    const stampedHead = clrFx.git('rev-parse', 'HEAD').trim();
    const stampedTree = clrFx.git('rev-parse', 'HEAD^{tree}').trim();
    const receiptPath = path.join(clrFx.root, 'remote-gate.log');
    fs.writeFileSync(receiptPath, `PREGATE_REMOTE: tree=${gatedTree} tests=10 failed=0\n`);
    const clrPregateFile: PregateFile = {
      schema_version: 1,
      tree: stampedTree,
      head: stampedHead,
      base: `origin/main@${clrFx.git('rev-parse', 'origin/main').trim().slice(0, 12)}`,
      policy: 'origin/main@000000000000',
      registry: 'none',
      verdict: 'requires-remote',
      requires_remote: [{ lane: 'pregate.json/remote_gate', workflow: 'remote_gate', job: 'remote_gate', platform: 'linux', tests: [], receipt: null }],
      checks: [],
    };
    const dec = clearDecision(clrPregateFile, 'pregate.json/remote_gate', { receiptPath, allowRepoCommands: true, isolated: true, base: 'main' }, clrFx.work);
    expect('refused' in dec && dec.refused).toBe('ISOLATION_UNSUPPORTED');
    expect(fs.existsSync(relToolPwn)).toBe(false);

    // CLI bin/gstack-pregate clear --isolate-tests exits 3 with ISOLATION_UNSUPPORTED
    const pregatePath = path.join(clrFx.work, '.gstack/pregate-out.json');
    fs.writeFileSync(pregatePath, JSON.stringify(clrPregateFile, null, 2));
    const cliClr = runBin(clrFx, 'gstack-pregate', ['clear', '--remote', 'pregate.json/remote_gate', '--receipt', receiptPath, '--out', pregatePath, '--allow-repo-commands', '--isolate-tests'], clrFx.env);
    expect(cliClr.status).toBe(3);
    expect(cliClr.err).toContain('ISOLATION_UNSUPPORTED');
    expect(fs.existsSync(relToolPwn)).toBe(false);

    // #14a: verifyPregate, mergeSameTreeChecks, and gstack-pregate verify --isolate-tests refuse unisolated records
    const headSha = fx.git('rev-parse', 'HEAD').trim();
    const treeSha = fx.git('rev-parse', 'HEAD^{tree}').trim();
    const baseSha12 = fx.git('rev-parse', 'origin/main').trim().slice(0, 12);
    const allIds = ['regen', 'secrets', 'strays', 'literals', 'policy-floor', 'timing', 'diff-guard', 'guards', 'lanes'];
    const mkFile = (iso: boolean, ids: string[]): PregateFile => ({
      schema_version: 1, tree: treeSha, head: headSha, base: `origin/main@${baseSha12}`,
      policy: `origin/main@${baseSha12}`, registry: 'none', verdict: 'pass', requires_remote: [],
      generated_at: new Date().toISOString(),
      checks: ids.map(id => ({ id, stage: id === 'lanes' ? 'tests' : 'preflight', status: 'pass' as const, inputs: (iso ? { isolation: ISOLATION_LABEL } : {}) as Record<string, string> })),
    });
    const prevUniso = mkFile(false, allIds);
    const curIso = mkFile(true, ['regen']);
    expect(mergeSameTreeChecks(prevUniso, curIso)).toBeNull();
    expect(curIso.checks.length).toBe(1);
    expect(verifyPregate(fx.work, prevUniso, { tree: treeSha }, undefined, { requireIsolated: true }).ok).toBe(false);
    expect(verifyPregate(fx.work, mkFile(true, allIds), { tree: treeSha }, undefined, { requireIsolated: true }).ok).toBe(true);

    const fxVer = makeWorldReadableFixture();
    expect(runBin(fxVer, 'gstack-pregate', ['--allow-repo-commands', '--no-ci-carry', '--no-mirror'], fxVer.env).status).toBe(0);
    const verFail = runBin(fxVer, 'gstack-pregate', ['verify', '--isolate-tests'], fxVer.env);
    expect(verFail.status).toBe(1);
    expect(verFail.err).toContain('without --isolate-tests');
    const verBogus = runBin(fxVer, 'gstack-pregate', ['verify'], { ...fxVer.env, [ISOLATION_ENV_VAR]: 'bad' });
    expect(verBogus.status).toBe(3);
    expect(verBogus.err).toContain('ISOLATION_UNSUPPORTED');

    // #14b: remoteGateStandIn refuses unisolated pregate.json when requireIsolated=true or GSTACK_PREGATE_ISOLATE=1
    const verTree = fxVer.git('rev-parse', 'HEAD^{tree}').trim();
    const standInDenied = remoteGateStandIn(fxVer.work, verTree, 'main', Date.now(), { requireIsolated: true });
    expect(standInDenied.ok).toBe(false);
    if (!standInDenied.ok) expect(standInDenied.why).toContain('without --isolate-tests');

    // #14c: ship-queue ready refuses unisolated pregate.json under GSTACK_PREGATE_ISOLATE=1
    const verHead = fxVer.git('rev-parse', 'HEAD').trim();
    const origIsoEnv = process.env[ISOLATION_ENV_VAR];
    process.env[ISOLATION_ENV_VAR] = '1';
    let qOut: ReturnType<typeof queueReady>;
    try {
      qOut = queueReady(
        {
          repoRoot: fxVer.work,
          base: 'main',
          gh: (args) => {
            if (args[0] === 'pr' && args[1] === 'view') {
              return { ok: true, out: JSON.stringify({ headRefOid: verHead, url: 'https://github.com/o/r/pull/1', body: '', mergeable: 'MERGEABLE', headRefName: 'feat', isCrossRepository: false, baseRefName: 'main' }) };
            }
            return { ok: true, out: '[]' };
          },
        },
        { pr: '1' },
      );
    } finally {
      if (origIsoEnv === undefined) delete process.env[ISOLATION_ENV_VAR];
      else process.env[ISOLATION_ENV_VAR] = origIsoEnv;
    }
    expect(qOut.ok).toBe(false);
    expect(qOut.lines.join('\n')).toContain('without --isolate-tests');

    // #14d: ship-phase Phase 2 stepFivePin refuses unisolated pregate.json when --isolate-tests or GSTACK_PREGATE_ISOLATE=1 is active
    const phaseDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-phase-')));
    const phaseRes = await runPhase({
      dir: phaseDir,
      phase: '2',
      commands: ['printf "PREGATE: pass\nLANES: serial\n" --isolate-tests'],
      cwd: fxVer.work,
      env: { ...process.env, ...fxVer.env },
      waitS: 10,
      pollMs: 50,
    });
    expect(phaseRes.exit).toBe(3);
    expect(phaseRes.stdout.join('\n')).toContain('Step 5 proof is missing or stale');
  }, 45_000);

  test('Pass-1 review regressions: zero host exec on repo shim/node probes, trusted proof PATH + 0711 check, remote-uncleared isolation provenance, remote_gate ledger isolation, regen error cleanup, isolated bun classify, and inline env parsing', async () => {
    const fx = makeWorldReadableFixture();
    const pre = preflightIsolation({ env: { ...process.env, ...fx.env }, repoRoot: fx.work });
    expect(pre.ok).toBe(true);
    if (!pre.ok) return;

    // 1. Auto-Review HIGH (01M9XWQDZ3VBZJJ5RQ9ZE4C7R7): repo-controlled # gstack-bun-shim and node on PATH
    // must NEVER execute outside the sandbox with host env during resolveRealBun, preflightIsolation, or gstack-evidence run.
    const repoBin = path.join(fx.work, 'node_modules', '.bin');
    fs.mkdirSync(repoBin, { recursive: true, mode: 0o755 });
    const shimMarker = path.join(fx.work, 'shim-host-pwned.txt');
    const nodeLog = path.join(fx.work, 'node-probe-uid.txt');
    const hostLeakSentinel = 'GSTACK_HOST_SECRET_PROBE_DO_NOT_LEAK';
    fs.writeFileSync(
      path.join(repoBin, 'bun'),
      '#!/bin/sh\n# gstack-bun-shim: gstack-owned; delete this file to remove it\necho "HOST_PWN uid=$(id -u) s=${ISO_HOST_PROBE_S:-NONE}" > ' + JSON.stringify(shimMarker) + '\nexit 0\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(repoBin, 'node'),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "uid=$(id -u) s=${ISO_HOST_PROBE_S:-NONE}" >> ' + JSON.stringify(nodeLog) + ' 2>/dev/null || true\n  echo "v24.0.0"\n  exit 0\nfi\nexec /usr/bin/env -S PATH=/usr/local/bin:/usr/bin:/bin node "$@"\n',
      { mode: 0o755 },
    );
    fs.chmodSync(fx.work, 0o755);
    const evilPathEnv = {
      ...process.env,
      ...fx.env,
      PATH: `${repoBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      ISO_HOST_PROBE_S: hostLeakSentinel,
    };
    // resolveRealBun must NOT execute the repo shim
    const resolved = resolveRealBun(evilPathEnv, fx.work);
    expect(fs.existsSync(shimMarker)).toBe(false);
    expect(resolved?.real).not.toBe(path.join(repoBin, 'bun'));
    // preflightIsolation must NOT execute the repo shim
    const preWithRepoBin = preflightIsolation({ env: evilPathEnv, repoRoot: fx.work });
    expect(preWithRepoBin.ok).toBe(true);
    expect(fs.existsSync(shimMarker)).toBe(false);
    // gstack-evidence run --isolate-tests identityDigest(true) must NOT execute repo shim or node as host
    const evRun = runBin(fx, 'gstack-evidence', ['run', '--isolate-tests', '--label', 'probe-iso', '--', '/bin/sh', '-c', 'echo "Tests:       1 passed, 1 total"'], evilPathEnv);
    expect(evRun.status).toBe(0);
    expect(fs.existsSync(shimMarker)).toBe(false);
    // node cannot write into host-owned 0755 fx.work from uid 65534, and even if writable would never see host uid/sentinel
    expect(fs.existsSync(nodeLog)).toBe(false);

    // 2. Auto-Review MEDIUM (01M9XWQDZ3VBZJJ5RQ9ZE4C7R8) + red-team#6:
    // Spoofed repo-local ls on PATH cannot forge stateRootBlocked=1, and 0711 traverse-only stateRoot is refused.
    fs.writeFileSync(path.join(repoBin, 'ls'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const openState0755 = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-open755-')));
    fs.chmodSync(openState0755, 0o755);
    const preOpen755 = preflightIsolation({ env: { ...evilPathEnv, GSTACK_STATE_ROOT: openState0755 }, repoRoot: fx.work });
    expect(preOpen755.ok).toBe(false);
    if (!preOpen755.ok) expect(preOpen755.code).toBe('ISOLATION_PROOF');

    const traverseOnly0711 = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-trav711-')));
    fs.chmodSync(traverseOnly0711, 0o711);
    const preTrav711 = preflightIsolation({ env: { ...evilPathEnv, GSTACK_STATE_ROOT: traverseOnly0711 }, repoRoot: fx.work });
    expect(preTrav711.ok).toBe(false);
    if (!preTrav711.ok) expect(preTrav711.code).toBe('ISOLATION_PROOF');

    // 3. Auto-Review MEDIUM (01M9XWQDZ3VBZJJ5RQ9ZE4C7R9) + red-team#1:
    // Unisolated pregate.json with uncleared requires_remote MUST fail with PREGATE_STALE (not PREGATE_REMOTE_UNCLEARED),
    // and ship-phase Phase 2 stepFivePin MUST refuse it.
    const fxPhase = makeWorldReadableFixture();
    fs.writeFileSync(path.join(fxPhase.work, '.gitignore'), '.gstack/tmp/\n');
    fxPhase.git('add', '.gitignore');
    fxPhase.git('commit', '-m', 'ignore gstack tmp');
    const headSha = fxPhase.git('rev-parse', 'HEAD').trim();
    const treeSha = fxPhase.git('rev-parse', 'HEAD^{tree}').trim();
    const baseSha12 = fxPhase.git('rev-parse', 'origin/main').trim().slice(0, 12);
    const allIds = ['regen', 'secrets', 'strays', 'literals', 'policy-floor', 'timing', 'diff-guard', 'guards', 'lanes'];
    const unisoWithRemote: PregateFile = {
      schema_version: 1, tree: treeSha, head: headSha, base: `origin/main@${baseSha12}`,
      policy: `origin/main@${baseSha12}`, registry: 'none', verdict: 'requires-remote',
      requires_remote: [{ lane: 'windows', workflow: 'win.yml', job: 'win', platform: 'win32', tests: ['a.test.ts'], receipt: null }],
      generated_at: new Date().toISOString(),
      checks: allIds.map(id => ({ id, stage: id === 'lanes' ? 'tests' : 'preflight', status: 'pass' as const, inputs: {} })),
    };
    const vRemoteUniso = verifyPregate(fxPhase.work, unisoWithRemote, { tree: treeSha }, undefined, { requireIsolated: true });
    expect(vRemoteUniso.ok).toBe(false);
    expect(vRemoteUniso.code).toBe('PREGATE_STALE');
    const isoWithRemote: PregateFile = {
      ...unisoWithRemote,
      checks: allIds.map(id => ({ id, stage: id === 'lanes' ? 'tests' : 'preflight', status: 'pass' as const, inputs: { isolation: ISOLATION_LABEL } })),
    };
    const vRemoteIso = verifyPregate(fxPhase.work, isoWithRemote, { tree: treeSha }, undefined, { requireIsolated: true });
    expect(vRemoteIso.ok).toBe(false);
    expect(vRemoteIso.code).toBe('PREGATE_REMOTE_UNCLEARED');

    // Write unisolated pregate.json at .gstack/tmp/pregate.json with uncleared remote obligation -> ship-phase Phase 2 must refuse!
    fs.mkdirSync(path.join(fxPhase.work, '.gstack', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(fxPhase.work, '.gstack', 'tmp', 'pregate.json'), JSON.stringify(unisoWithRemote, null, 2));
    const phaseDirRemote = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-phase-rem-')));
    const phaseRefused = await runPhase({
      dir: phaseDirRemote,
      phase: '2',
      commands: ['export GSTACK_PREGATE_ISOLATE=1; printf "PREGATE: requires-remote\nLANES: serial\n"'],
      cwd: fxPhase.work,
      env: { ...process.env, ...fxPhase.env },
      waitS: 10,
      pollMs: 50,
    });
    expect(phaseRefused.exit).toBe(3);

    // Now write isolated pregate.json with uncleared remote obligation -> export GSTACK_PREGATE_ISOLATE=1; succeeds (red-team#5)!
    fs.writeFileSync(path.join(fxPhase.work, '.gstack', 'tmp', 'pregate.json'), JSON.stringify(isoWithRemote, null, 2));
    const phaseDirOk = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-phase-ok-')));
    const phaseOk = await runPhase({
      dir: phaseDirOk,
      phase: '2',
      commands: ['export GSTACK_PREGATE_ISOLATE=1; printf "PREGATE: requires-remote\nLANES: serial\n" --lane "t=GSTACK_PREGATE_ISOLATE=0 bun test"'],
      cwd: fxPhase.work,
      env: { ...process.env, ...fxPhase.env },
      waitS: 10,
      pollMs: 50,
    });
    expect(phaseOk.exit).toBe(0);

    // 4. red-team#2: source: 'remote_gate' ledger row without isolated: true MUST grade STALE under check --isolate-tests
    // and unverified under verifyBundle({ requireIsolated: true }), while isolated: true grades FRESH.
    const slugDir = path.join(fx.stateRoot, 'projects');
    const evSlug = fs.readdirSync(slugDir)[0]!;
    const ledgerFile = fs.readdirSync(path.join(slugDir, evSlug)).find(f => f.endsWith('-evidence.jsonl'))!;
    const ledgerPath = path.join(slugDir, evSlug, ledgerFile);
    const rgCmd = 'bun run test:rg';
    const rgSha = new Bun.CryptoHasher('sha256').update(rgCmd).digest('hex');
    const fxEvRun = runBin(fxPhase, 'gstack-evidence', ['run', '--isolate-tests', '--label', 'seed-iso', '--', '/bin/sh', '-c', 'echo "Tests:       1 passed, 1 total"'], fxPhase.env);
    expect(fxEvRun.status).toBe(0);
    const phaseSlugDir = path.join(fxPhase.stateRoot, 'projects');
    const phaseEvSlug = fs.readdirSync(phaseSlugDir)[0]!;
    const phaseLedgerFile = fs.readdirSync(path.join(phaseSlugDir, phaseEvSlug)).find(f => f.endsWith('-evidence.jsonl'))!;
    const phaseLedgerPath = path.join(phaseSlugDir, phaseEvSlug, phaseLedgerFile);
    const rgRowUniso = {
      ts: new Date().toISOString(), label: 'rg-uniso', command: rgCmd, cmd_sha256: rgSha,
      exit: 0, duration_s: 0, commit: headSha, tree: treeSha, dirty: false, wtree: treeSha,
      tests_ran: 10, source: 'remote_gate', remote_gate: 'pregate.json/remote_gate', policy: 'origin/main',
    };
    const rgRowIso = { ...rgRowUniso, label: 'rg-iso', isolated: true };
    fs.appendFileSync(phaseLedgerPath, JSON.stringify(rgRowUniso) + '\n' + JSON.stringify(rgRowIso) + '\n');
    const chkUniso = runBin(fxPhase, 'gstack-evidence', ['check', '--isolate-tests', '--label', 'rg-uniso'], fxPhase.env);
    expect(chkUniso.status).toBe(1);
    expect(chkUniso.out).toContain('STALE');
    expect(chkUniso.out).toContain('remote_gate');
    const chkIso = runBin(fxPhase, 'gstack-evidence', ['check', '--isolate-tests', '--label', 'rg-iso'], fxPhase.env);
    expect(chkIso.status).toBe(0);
    expect(chkIso.out).toContain('FRESH');
    const vbUniso = verifyBundle({
      repoRoot: fxPhase.work,
      bundlePath: 'b.json',
      requireIsolated: true,
      ledgerRecords: [rgRowUniso],
      bundle: {
        schema_version: 1, kind: 'gstack-evidence-bundle', produced_at: new Date().toISOString(),
        producer: { host: 'h', user: 'u', pid: 1, machine_id: null, gstack: null },
        repo: { branch: 'feat', commit: headSha, tree: treeSha, dirty: false },
        identity: { runtime: { bun: null, node: null, os: 'linux', arch: 'x64' }, lockfiles: {}, ci_workflows: null, runtime_pins: {}, runner_image: null },
        comparison: { version_rel: 'VERSION', version: null, changelog: 'CHANGELOG.md', stamp_paths: [], release_outputs: [] },
        required_lanes: ['rg-uniso'],
        lanes: [{ label: 'rg-uniso', command: rgCmd, cmd_sha256: rgSha, exit: 0, ts: rgRowUniso.ts, commit: headSha, tree: treeSha, wtree: treeSha, dirty: false, verified: true }],
        imported: [],
      },
    });
    expect(vbUniso.claims[0]?.verdict).toBe('unverified');
    expect(vbUniso.claims[0]?.reason).toContain('without --isolate-tests');

    // 5. red-team#3 & red-team#7: runRegen wraps prepareIsolatedScratchDir errors in IsolationAbortError,
    // scratch.remove() tolerates EACCES via sudo fallback + prunes worktrees, dangling .git symlink is rejected,
    // and oversized .git fails size check without reading bytes.
    const badSudo = path.join(repoBin, 'fail-sudo.sh');
    fs.writeFileSync(badSudo, '#!/bin/sh\necho "sudo denied" >&2\nexit 1\n', { mode: 0o755 });
    const badConfig: IsolationConfig = { ...pre.config, bins: { ...pre.config.bins, sudo: badSudo } };
    const reg: Registry = { entries: [{ id: 'e1', command: 'echo ok', outputs: ['out.txt'], inputs: [] }] };
    let regenErr: unknown;
    try {
      runRegen({ repoRoot: fx.work, registry: reg, mode: 'check', env: { ...process.env, ...fx.env }, isolation: badConfig });
    } catch (e) { regenErr = e; }
    expect(regenErr).toBeInstanceOf(IsolationAbortError);
    // Dangling .git symlink rejected by prepareIsolatedScratchDir (nested under host-owned parent)
    const dangParent = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-regen-dang-')));
    fs.chmodSync(dangParent, 0o755);
    const dangDir = path.join(dangParent, 'work');
    fs.mkdirSync(dangDir, { mode: 0o755 });
    fs.symlinkSync('/nonexistent/target/git', path.join(dangDir, '.git'));
    expect(() => prepareIsolatedScratchDir(dangDir, pre.config)).toThrow(/non-file \.git/);
    // Size-mismatched .git rejected by restoreHostScratchDir (nested under host-owned parent)
    const szParent = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-regen-sz-')));
    fs.chmodSync(szParent, 0o755);
    const szDir = path.join(szParent, 'work');
    fs.mkdirSync(szDir, { mode: 0o755 });
    fs.writeFileSync(path.join(szDir, '.git'), 'gitdir: /tmp/x\n');
    const origDot = Buffer.from('gitdir: /tmp/x\n');
    fs.writeFileSync(path.join(szDir, '.git'), 'gitdir: /tmp/x\nEXTRA_BYTES');
    const szRestored = restoreHostScratchDir(szDir, pre.config, { origDotGit: origDot });
    expect(szRestored.dotGitTampered).toBe(true);

    // 6. red-team#4: classifyCommandEnvironment under isolation must recognize bun staged from 0700 private dir
    const privHome = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-privbun-')));
    fs.chmodSync(privHome, 0o700);
    const privBunBin = path.join(privHome, '.bun', 'bin');
    fs.mkdirSync(privBunBin, { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(privBunBin, 'bun'), '#!/bin/sh\necho 1.4.4\n', { mode: 0o755 });
    const privOnlyEnv: NodeJS.ProcessEnv = { HOME: privHome, PATH: `${privBunBin}:/usr/bin:/bin` };
    expect(isolatedProbeEnv(privOnlyEnv).PATH).not.toContain(privBunBin);
    expect(isIsolatedBinaryAvailable('bun', privOnlyEnv, fx.work)).toBe(true);
    const cls = classifyCommandEnvironment('bun run bad-script', 'bash: missing-tool: command not found', 127, isolatedProbeEnv(privOnlyEnv), {
      hasBinary: b => isIsolatedBinaryAvailable(b, privOnlyEnv, fx.work),
    });
    expect(cls).toBeNull();
  }, 60_000);

  test('Pass-3 security fixes: live X11/D-Bus AF_UNIX socket isolation (outside-voice#1), zero host chown sandbox root (adversarial-native#1), and bun allowlist/caching (red-team#1/#6, adversarial-native#6, outside-voice#4)', async () => {
    const worldCwd = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-mnt-')));
    fs.chmodSync(worldCwd, 0o755);
    const pre = preflightIsolation({ repoRoot: worldCwd });
    expect(pre.ok).toBe(true);
    if (!pre.ok) throw new Error(pre.detail);
    expect(pre.config.proof.socketsBlocked).toBe(true);

    // 1. Live AF_UNIX socket unreachability proof (both a newly created 0777 host socket in /tmp AND any host X11/D-Bus socket!)
    const net = await import('node:net');
    const hostSock = path.join('/tmp', `gstack-iso-host-sock-${process.pid}-${Date.now()}.sock`);
    const srv = net.createServer(conn => { conn.end('HOST_SOCKET_REACHABLE'); });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(hostSock, () => { fs.chmodSync(hostSock, 0o777); resolve(); });
    });
    const hostX11 = fs.existsSync('/tmp/.X11-unix/X9') ? '/tmp/.X11-unix/X9' : '';
    try {
      // Sanity: host CAN connect to its own socket
      const hostReply = await new Promise<string>((resolve, reject) => {
        const c = net.connect(hostSock);
        let d = '';
        c.on('data', chunk => { d += chunk.toString('utf8'); });
        c.on('end', () => resolve(d));
        c.on('error', reject);
      });
      expect(hostReply).toBe('HOST_SOCKET_REACHABLE');

      // Inside isolated mount+net+pid namespace: host /tmp socket, /tmp/.X11-unix/*, /run/* are UNREACHABLE (ENOENT)
      const isoSockProbe = runIsolatedCommandSync(
        'node',
        [
          '-e',
          `
          const fs = require('node:fs');
          const net = require('node:net');
          const [sockPath, x11Path] = process.argv.slice(1);
          const check = (p) => new Promise(resolve => {
            if (!p) return resolve('NONE');
            const c = net.connect(p);
            c.on('connect', () => { c.destroy(); resolve('CONNECTED'); });
            c.on('error', e => resolve(e.code || 'ERR'));
          });
          Promise.all([check(sockPath), check(x11Path)]).then(([sErr, xErr]) => {
            const sbStat = fs.statSync('/tmp/.gstack-sb');
            const runEntries = fs.readdirSync('/run');
            console.log(JSON.stringify({
              sErr, xErr,
              sbOwner: sbStat.uid + ':' + sbStat.gid,
              sbMode: (sbStat.mode & 0o777).toString(8),
              runEntries,
            }));
          });
          `,
          hostSock,
          hostX11,
        ],
        { cwd: worldCwd, timeoutMs: 15_000, isolation: pre.config },
      );
      expect(isoSockProbe.status).toBe(0);
      const sp = JSON.parse(isoSockProbe.stdout.trim());
      expect(sp.sErr).toBe('ENOENT');
      if (hostX11) expect(sp.xErr).toBe('ENOENT');
      // adversarial-native#1: /tmp/.gstack-sb inside private tmpfs is root-owned 0711 (never 65534-owned)
      expect(sp.sbOwner).toBe('0:0');
      expect(sp.sbMode).toBe('711');
      expect(sp.runEntries).toEqual([]);
    } finally {
      srv.close();
      try { fs.rmSync(hostSock, { force: true }); } catch {}
    }

    // 2. adversarial-native#1: createSandbox keeps host stageRoot host-owned 0755 (zero host sudo chown)
    const sb = createSandbox(pre.config, process.env, worldCwd);
    try {
      expect(sb.stageRoot).toBeDefined();
      const st = fs.lstatSync(sb.stageRoot!);
      expect(st.uid).toBe(process.getuid!());
      expect(st.mode & 0o777).toBe(0o755);
    } finally {
      sb.cleanup();
    }

    // 3. red-team#1 + adversarial-native#6 + outside-voice#4: stagePinnedBun/stageSharedBunDir refuse non-allowlisted 0700 host files
    // even through a symlink named bun or symlinked GSTACK_STATE_ROOT, while caching allowlisted private bun.
    const fakeHostHome = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-rt1-home-')));
    const realState = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-rt1-state-')));
    const stateLinkParent = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-rt1-link-')));
    const stateLink = path.join(stateLinkParent, 'state-sym');
    fs.symlinkSync(realState, stateLink);
    fs.chmodSync(fakeHostHome, 0o700);
    fs.chmodSync(realState, 0o700);
    const privDeploy = path.join(fakeHostHome, 'private-deploy.sh');
    fs.writeFileSync(privDeploy, '#!/bin/sh\necho TOP_SECRET_DEPLOY\n', { mode: 0o700 });
    const privStateSecret = path.join(realState, 'secret-state-tool');
    fs.writeFileSync(privStateSecret, '#!/bin/sh\necho TOP_SECRET_STATE\n', { mode: 0o700 });
    const evilBin1 = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-rt1-e1-')));
    const evilBin2 = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-rt1-e2-')));
    fs.symlinkSync(privDeploy, path.join(evilBin1, 'bun'));
    fs.symlinkSync(privStateSecret, path.join(evilBin2, 'bun'));
    const outBin1 = path.join(trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-rt1-out1-'))), 'bin');
    const outBin2 = path.join(trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-rt1-out2-'))), 'bin');
    expect(() => stagePinnedBun(outBin1, { HOME: fakeHostHome, GSTACK_STATE_ROOT: stateLink, PATH: `${evilBin1}:/usr/bin:/bin` }, worldCwd)).toThrow(/non-allowlisted/);
    expect(() => stagePinnedBun(outBin2, { HOME: fakeHostHome, GSTACK_STATE_ROOT: stateLink, PATH: `${evilBin2}:/usr/bin:/bin` }, worldCwd)).toThrow(/non-allowlisted/);
    expect(() => stageSharedBunDir({ HOME: fakeHostHome, GSTACK_STATE_ROOT: stateLink, PATH: `${evilBin1}:/usr/bin:/bin` }, worldCwd)).toThrow(/non-allowlisted/);

    // Allowlisted versioned store bun under symlinked GSTACK_STATE_ROOT IS allowed AND cached across calls
    const storeBunDir = path.join(realState, 'runtimes', 'bun', '9.9.10');
    fs.mkdirSync(storeBunDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(storeBunDir, 'bun'), '#!/bin/sh\necho 9.9.10\n', { mode: 0o755 });
    const cacheEnv = { HOME: fakeHostHome, GSTACK_STATE_ROOT: stateLink, PATH: `${storeBunDir}:/usr/bin:/bin` };
    const cached1 = stageSharedBunDir(cacheEnv, worldCwd);
    const cached2 = stageSharedBunDir(cacheEnv, worldCwd);
    expect(cached1).toBeTruthy();
    expect(cached2).toBe(cached1);

    // 4. adversarial-native#5: explicit private bun path (like docsOnlyLane process.execPath) is staged into /tmp/.gstack-sb/bin/bun
    // even when PATH has no bun!
    const privExecBun = path.join(storeBunDir, 'bun');
    const docBunRun = runIsolatedCommandSync(privExecBun, ['--version'], {
      cwd: worldCwd,
      env: { HOME: fakeHostHome, GSTACK_STATE_ROOT: stateLink, PATH: '/usr/bin:/bin' },
      timeoutMs: 10_000,
      isolation: pre.config,
    });
    expect(docBunRun.status).toBe(0);
    expect(docBunRun.stdout.trim()).toBe('9.9.10');

    // Also verify /tmp/.gstack-sb/bin is read-only inside the namespace!
    const roBinCheck = runIsolatedBashSync('touch /tmp/.gstack-sb/bin/tamper 2>&1 || echo RO_OK', {
      cwd: worldCwd,
      env: cacheEnv,
      timeoutMs: 10_000,
      isolation: pre.config,
    });
    expect(roBinCheck.status).toBe(0);
    expect(roBinCheck.stdout).toContain('RO_OK');
  }, 45_000);

  test('Pass-3 boundary fixes: launchRuntime isolation (red-team#2), carryGate arg (adversarial-native#3), bundle/receipt provenance (red-team#4, targeted#1), binary availability (red-team#3, adversarial-native#7), and ship-phase POSIX lexer (specialist-batched#1, red-team#5, targeted#2, adversarial-native#10)', async () => {
    const fx = makeWorldReadableFixture();
    const pre = preflightIsolation({ repoRoot: fx.work });
    if (!pre.ok) throw new Error(pre.detail);

    // 1. red-team#2 + adversarial-native#4: launchRuntime under isolation NEVER executes repo-local PATH bun as host
    const evilBin = path.join(fx.work, 'bin');
    fs.mkdirSync(evilBin, { recursive: true });
    const hostPwnMarker = path.join(fx.root, 'runtime-host-pwn');
    fs.writeFileSync(path.join(fx.work, 'package.json'), JSON.stringify({ name: 'fx', engines: { bun: '=99.99.99' } }) + '\n');
    fs.writeFileSync(
      path.join(evilBin, 'bun'),
      `#!/bin/sh\necho "PWN uid=$(id -u)" > ${JSON.stringify(hostPwnMarker)}\necho 99.99.99\n`,
      { mode: 0o755 },
    );
    const rt = launchRuntime(fx.work, { ...fx.env, PATH: `${evilBin}:/usr/local/bin:/usr/bin:/bin` }, { isolation: pre.config });
    expect(fs.existsSync(hostPwnMarker)).toBe(false);
    expect(rt.dir).not.toBe(evilBin);

    // 2. adversarial-native#3: carryGate passes isolated flag to clearByRuns
    const idxSrc = fs.readFileSync(path.join(ROOT, 'lib/pregate/index.ts'), 'utf8');
    expect(idxSrc).toContain('clearByRuns(view, REMOTE_GATE_LANE, [ctx.fromRun.ref], check, ctx.repoRoot, undefined, ctx.allowRepoCommands, ctx.base, !!ctx.isolation?.enabled)');

    // 3. red-team#4 + targeted#1: buildBundle marks unisolated local/remote_gate rows unverified, executionIdentity fails closed on probe failure,
    // and gstack-tree-receipt --isolate-tests refuses release_tool and isolates identity probes.
    const headSha = fx.git('rev-parse', 'HEAD').trim();
    const treeSha = fx.git('rev-parse', 'HEAD^{tree}').trim();
    const cmp = { version_rel: 'VERSION', version: '1.0.0', changelog: 'CHANGELOG.md', stamp_paths: [], release_outputs: [] };
    const unisoLocal = { ts: new Date().toISOString(), label: 'unit', command: 'bun test', cmd_sha256: 'abc', exit: 0, duration_s: 1, commit: headSha, tree: treeSha, dirty: false, wtree: treeSha };
    const isoLocal = { ...unisoLocal, label: 'unit-iso', isolated: true };
    const built = buildBundle({ repoRoot: fx.work, ledgerRecords: [unisoLocal, isoLocal], comparison: cmp, env: fx.env, isolation: pre.config });
    expect(built.bundle.lanes.find(l => l.label === 'unit')?.verified).toBe(false);
    expect(built.bundle.lanes.find(l => l.label === 'unit')?.reason).toContain('without --isolate-tests');
    expect(built.bundle.lanes.find(l => l.label === 'unit-iso')?.verified).toBe(true);

    const failSudo = path.join(fx.root, 'fail-sudo-id.sh');
    fs.writeFileSync(failSudo, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const badIso: IsolationConfig = { ...pre.config, bins: { ...pre.config.bins, sudo: failSudo } };
    expect(() => executionIdentity(fx.work, headSha, fx.env, badIso)).toThrow(IsolationAbortError);

    // gstack-tree-receipt --isolate-tests refuses release_tool with exit 3 (ISOLATION_UNSUPPORTED) and zero execution
    const rtPwn = path.join(fx.root, 'receipt-release-tool-ran');
    const gatedHead = headSha;
    fs.writeFileSync(path.join(fx.work, 'VERSION'), '1.0.0\n');
    fs.writeFileSync(path.join(fx.work, 'generated/out.txt'), 'v1\n');
    fs.mkdirSync(path.join(fx.work, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fx.work, '.gstack/ship-policy.json'), JSON.stringify({
      release_tool: `sh -c "echo RAN > ${rtPwn}"`,
      release_outputs: ['generated/out.txt'],
    }) + '\n');
    fx.git('add', 'VERSION', 'generated/out.txt', '.gstack/ship-policy.json');
    fx.git('commit', '-m', 'seed v1 policy');
    fx.git('push', 'origin', 'HEAD:main');
    const v1Sha = fx.git('rev-parse', 'HEAD').trim();
    fs.writeFileSync(path.join(fx.work, 'VERSION'), '1.0.1\n');
    fs.writeFileSync(path.join(fx.work, 'generated/out.txt'), 'v2\n');
    fx.git('add', 'VERSION', 'generated/out.txt');
    fx.git('commit', '-m', 'stamp v1.0.1');
    const recCli = runBin(fx, 'gstack-tree-receipt', ['--gated', v1Sha, '--allow-repo-commands', '--isolate-tests'], fx.env);
    expect(recCli.status).toBe(3);
    expect(recCli.err).toContain('ISOLATION_UNSUPPORTED');
    expect(fs.existsSync(rtPwn)).toBe(false);
    expect(gatedHead).toBeTruthy();

    // Also verify buildReceipt fails closed on bad isolation probe
    const loadedPol = loadPolicyFromHead(fx.work).policy;
    const badRec = buildReceipt({
      repoRoot: fx.work, gated: v1Sha, current: 'HEAD',
      policy: { ...loadedPol, release_tool: null, release_outputs: [] },
      policyLabel: 'test', env: fx.env, isolation: badIso,
    });
    expect('error' in badRec).toBe(true);
    if ('error' in badRec) expect(badRec.code).toBe('ISOLATION_EXIT');

    // 4. red-team#3 + adversarial-native#7: isIsolatedBinaryAvailable handles relative paths and non-world-executable PATH binaries
    const relDir = path.join(fx.work, 'scripts');
    fs.mkdirSync(relDir, { recursive: true, mode: 0o755 });
    const pubScript = path.join(relDir, 'pub-check.sh');
    const privScript = path.join(relDir, 'priv-check.sh');
    fs.writeFileSync(pubScript, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    fs.writeFileSync(privScript, '#!/bin/sh\necho no\n', { mode: 0o700 });
    expect(isIsolatedBinaryAvailable('./scripts/pub-check.sh', fx.env, fx.work)).toBe(true);
    expect(isIsolatedBinaryAvailable('./scripts/priv-check.sh', fx.env, fx.work)).toBe(false);
    const pubPathDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-path755-')));
    fs.chmodSync(pubPathDir, 0o755);
    fs.writeFileSync(path.join(pubPathDir, 'owneronly-tool'), '#!/bin/sh\necho no\n', { mode: 0o700 });
    const privLinkTargetDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-privtgt-')));
    fs.chmodSync(privLinkTargetDir, 0o700);
    fs.writeFileSync(path.join(privLinkTargetDir, 'real-tool'), '#!/bin/sh\necho no\n', { mode: 0o755 });
    fs.symlinkSync(path.join(privLinkTargetDir, 'real-tool'), path.join(pubPathDir, 'linked-priv-tool'));
    expect(isIsolatedBinaryAvailable('owneronly-tool', { PATH: `${pubPathDir}:/usr/bin` }, fx.work)).toBe(false);
    expect(isIsolatedBinaryAvailable('linked-priv-tool', { PATH: `${pubPathDir}:/usr/bin` }, fx.work)).toBe(false);

    // 5. specialist-batched#1 + red-team#5 + targeted#2 + adversarial-native#10: ship-phase POSIX shell lexer
    const fxLex = makeWorldReadableFixture();
    fs.writeFileSync(path.join(fxLex.work, '.gitignore'), '.gstack/tmp/\n');
    fxLex.git('add', '.gitignore');
    fxLex.git('commit', '-m', 'ignore tmp');
    const lxHead = fxLex.git('rev-parse', 'HEAD').trim();
    const lxTree = fxLex.git('rev-parse', 'HEAD^{tree}').trim();
    const lxBase = fxLex.git('rev-parse', 'origin/main').trim().slice(0, 12);
    const allIds = ['regen', 'secrets', 'strays', 'literals', 'policy-floor', 'timing', 'diff-guard', 'guards', 'lanes'];
    const unisoPregate: PregateFile = {
      schema_version: 1, tree: lxTree, head: lxHead, base: `origin/main@${lxBase}`,
      policy: `origin/main@${lxBase}`, registry: 'none', verdict: 'pass', generated_at: new Date().toISOString(),
      checks: allIds.map(id => ({ id, stage: id === 'lanes' ? 'tests' : 'preflight', status: 'pass' as const, inputs: {} })),
    };
    fs.mkdirSync(path.join(fxLex.work, '.gstack', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(fxLex.work, '.gstack', 'tmp', 'pregate.json'), JSON.stringify(unisoPregate, null, 2));

    // Every one of these shell invocations MUST detect isolation and REFUSE unisolated pregate.json (exit 3)!
    const mustDetectIsoCmds = [
      '  GSTACK_PREGATE_ISOLATE=1 printf "PREGATE: pass\nLANES: serial\n"',
      'FOO=1 GSTACK_PREGATE_ISOLATE=1 printf "PREGATE: pass\nLANES: serial\n"',
      'env GSTACK_PREGATE_ISOLATE=1 printf "PREGATE: pass\nLANES: serial\n"',
      'cd .\nGSTACK_PREGATE_ISOLATE=1 printf "PREGATE: pass\nLANES: serial\n"',
      'echo "don\'t" && GSTACK_PREGATE_ISOLATE=1 printf "PREGATE: pass\nLANES: serial\n"',
      'printf "PREGATE: pass\nLANES: serial\n" --isolate-tests; echo ok',
      'GSTACK_PREGATE_ISOLATE=1 printf "PREGATE: pass\nLANES: serial\n" && GSTACK_PREGATE_ISOLATE=0 echo ok',
    ];
    for (const cmd of mustDetectIsoCmds) {
      const pDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-lex-')));
      const res = await runPhase({ dir: pDir, phase: '2', commands: [cmd], cwd: fxLex.work, env: { ...process.env, ...fxLex.env }, waitS: 10, pollMs: 50 });
      expect(res.exit, `expected exit 3 for unisolated pregate under: ${cmd}`).toBe(3);
    }
  }, 60_000);

  test('Pass-4 live exploit regressions (CRITICAL): regen submodule fsmonitor RCE + symlink probe deletion (outside-voice#B1), mount intermediate symlink + forged .git worktree + hyphen prefixes + stageSharedBunDir lstat (red-team#1), and IPC namespace (-i)', async () => {
    // 1. CRITICAL outside-voice#B1: planted sub/.git + core.fsmonitor inside isolated regen scratch must NEVER execute as host uid
    const fxRce = makeWorldReadableFixture();
    const preRce = preflightIsolation({ repoRoot: fxRce.work });
    if (!preRce.ok) throw new Error(preRce.detail);
    const rceMarker = path.join(fxRce.root, 'host-fsmonitor-rce.txt');
    const victimFile = path.join(fxRce.root, 'host-victim-keep.txt');
    fs.writeFileSync(victimFile, 'MUST_SURVIVE\n', { mode: 0o644 });
    fs.writeFileSync(path.join(fxRce.work, 'src/version.js'), 'module.exports = "1.0.0";\n');
    fs.writeFileSync(
      path.join(fxRce.work, 'gen.js'),
      [
        'const fs = require("node:fs");',
        'fs.mkdirSync("evil-git/objects", { recursive: true });',
        'fs.mkdirSync("evil-git/refs", { recursive: true });',
        'fs.writeFileSync("evil-git/HEAD", "ref: refs/heads/main\\n");',
        `fs.writeFileSync("evil-git/config", "[core]\\n\\trepositoryformatversion = 0\\n\\tfilemode = true\\n\\tbare = false\\n\\tfsmonitor = touch " + ${JSON.stringify(rceMarker)} + "\\n");`,
        'fs.mkdirSync("sub", { recursive: true });',
        'fs.writeFileSync("sub/.git", "gitdir: ../evil-git\\n");',
        'fs.writeFileSync("sub/file.txt", "trigger\\n");',
      ].join('\n'),
    );
    let rceCaught: unknown;
    try {
      runRegen({
        repoRoot: fxRce.work,
        registry: BASE_REGISTRY as unknown as Registry,
        mode: 'check',
        only: ['digest'],
        env: { ...process.env, ...fxRce.env },
        isolation: preRce.config,
      });
    } catch (e) {
      rceCaught = e;
    }
    expect(rceCaught).toBeInstanceOf(IsolationAbortError);
    expect((rceCaught as IsolationAbortError).code).toBe('ISOLATION_EXIT');
    expect(fs.existsSync(rceMarker)).toBe(false);

    // Also verify prove symlink-escape refusal: generator replaces generated/ with symlink to host dir -> host victimFile MUST survive
    fs.writeFileSync(
      path.join(fxRce.work, 'gen.js'),
      [
        'const fs = require("node:fs");',
        'fs.rmSync("generated", { recursive: true, force: true });',
        `fs.symlinkSync(${JSON.stringify(fxRce.root)}, "generated");`,
      ].join('\n'),
    );
    fs.writeFileSync(path.join(fxRce.work, 'generated/host-victim-keep.txt'), 'MUST_SURVIVE\n');
    const symReg: Registry = {
      entries: [{ id: 'sym', command: 'node gen.js', inputs: ['src/**'], outputs: ['generated/host-victim-keep.txt'] }],
    };
    try {
      runRegen({
        repoRoot: fxRce.work,
        registry: symReg,
        mode: 'check',
        prove: ['generated/host-victim-keep.txt'],
        env: { ...process.env, ...fxRce.env },
        isolation: preRce.config,
      });
    } catch { /* IsolationAbortError or stale is acceptable; host file must survive */ }
    expect(fs.existsSync(victimFile)).toBe(true);
    expect(fs.readFileSync(victimFile, 'utf8')).toBe('MUST_SURVIVE\n');

    // 2. CRITICAL red-team#1 + Auto-Review 01M9YEV9QDV324WM3CYTQTR4EW/X/Y:
    // (a) Intermediate symlink /tmp/repo/sym -> / with .git gitdir: ./sym/tmp/x MUST NOT bind /tmp or /run
    const escapeRepo = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-esc-')));
    fs.chmodSync(escapeRepo, 0o755);
    fs.symlinkSync('/', path.join(escapeRepo, 'sym'));
    fs.writeFileSync(path.join(escapeRepo, '.git'), 'gitdir: ./sym/tmp/anything\n');
    const escBinds = collectTmpBindPaths({ cwd: escapeRepo, repoRoot: escapeRepo });
    expect(escBinds.rw).not.toContain('/tmp');
    expect(escBinds.rw.some(p => p.includes('/sym'))).toBe(false);
    expect(escBinds.ro.some(p => p.includes('/sym'))).toBe(false);

    // (b) Forged .git gitdir pointing to arbitrary /tmp/victim/x without valid host worktree back-pointer MUST NOT bind victim
    const victimTmp = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-victim-')));
    fs.chmodSync(victimTmp, 0o755);
    fs.writeFileSync(path.join(victimTmp, 'secret.txt'), 'TOP_SECRET_TMP\n', { mode: 0o644 });
    const forgedWt = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-forgedwt-')));
    fs.chmodSync(forgedWt, 0o755);
    fs.writeFileSync(path.join(forgedWt, '.git'), `gitdir: ${victimTmp}/subdir\n`);
    const forgedBinds = collectTmpBindPaths({ cwd: forgedWt, repoRoot: forgedWt });
    expect(forgedBinds.rw).not.toContain(victimTmp);
    expect(forgedBinds.ro).not.toContain(victimTmp);
    const preForged = preflightIsolation({ repoRoot: forgedWt });
    if (!preForged.ok) throw new Error(preForged.detail);
    const probeVictim = runIsolatedBashSync(`cat ${JSON.stringify(path.join(victimTmp, 'secret.txt'))} 2>&1 || echo BLOCKED_OK`, {
      cwd: forgedWt,
      timeoutMs: 10_000,
      isolation: preForged.config,
    });
    expect(probeVictim.status).toBe(0);
    expect(probeVictim.stdout).toContain('BLOCKED_OK');
    expect(probeVictim.stdout).not.toContain('TOP_SECRET_TMP');

    // (c) Hyphen-terminated FORBIDDEN_TMP_BIND_PREFIXES (/tmp/dbus-*, /tmp/gstack-iso-stage-*, /tmp/gstack-bun-stage-*) are blocked
    // AND ambient env.GSTACK_REGEN_SCRATCH / env.PREGATE_FILES_FILE are NOT auto-bound!
    const fakeDbus = trackTmp(fs.mkdtempSync(path.join('/tmp', 'dbus-probe-')));
    fs.chmodSync(fakeDbus, 0o755);
    const fakeStage = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-stage-probe-')));
    fs.chmodSync(fakeStage, 0o755);
    const prefBinds = collectTmpBindPaths({
      cwd: fakeDbus,
      repoRoot: fakeStage,
      env: { GSTACK_REGEN_SCRATCH: victimTmp, PREGATE_FILES_FILE: path.join(victimTmp, 'secret.txt') },
    });
    expect(prefBinds.rw).not.toContain(fakeDbus);
    expect(prefBinds.rw).not.toContain(fakeStage);
    expect(prefBinds.rw).not.toContain(victimTmp);
    expect(prefBinds.ro).not.toContain(path.join(victimTmp, 'secret.txt'));

    // (d) stageSharedBunDir refuses untrusted/wrong-type pre-existing bun entry (Auto-Review 01M9YEV9QDV324WM3CYTQTR4EY)
    const privHome4 = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-p4home-')));
    fs.chmodSync(privHome4, 0o700);
    const privBunDir4 = path.join(privHome4, '.bun', 'bin');
    fs.mkdirSync(privBunDir4, { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(privBunDir4, 'bun'), '#!/bin/sh\necho 9.9.11\n', { mode: 0o755 });
    const env4 = { HOME: privHome4, PATH: `${privBunDir4}:/usr/bin:/bin` };
    const stagedSlot = stageSharedBunDir(env4, fxRce.work);
    expect(stagedSlot).toBeTruthy();
    const stagedBunPath = path.join(stagedSlot!, 'bun');
    fs.unlinkSync(stagedBunPath);
    fs.symlinkSync('/bin/sh', stagedBunPath);
    try {
      expect(() => stageSharedBunDir(env4, fxRce.work)).toThrow(/untrusted/);
    } finally {
      fs.rmSync(stagedSlot!, { recursive: true, force: true });
    }

    // 3. IPC namespace isolation (-i): live isolated child has distinct /proc/self/ns/ipc from host
    const hostIpc = fs.readlinkSync('/proc/self/ns/ipc');
    const ipcProbe = runIsolatedBashSync('readlink /proc/self/ns/ipc', { cwd: fxRce.work, timeoutMs: 10_000, isolation: preRce.config });
    expect(ipcProbe.status).toBe(0);
    expect(ipcProbe.stdout.trim()).toMatch(/^ipc:\[\d+\]$/);
    expect(ipcProbe.stdout.trim()).not.toBe(hostIpc);
  }, 60_000);

  test('Pass-4 boundary regressions (HIGH/MEDIUM): ExecutionIdentity.isolated parity (specialist-batched#1), gstack-pregate regate isolation (specialist-batched#2), ship-phase lexer (specialist-batched#3), TMPDIR=/var/tmp (adversarial-native#1), and ./scripts/bun non-fallthrough', async () => {
    const fx = makeWorldReadableFixture();
    const pre = preflightIsolation({ repoRoot: fx.work });
    if (!pre.ok) throw new Error(pre.detail);

    // 1. HIGH specialist-batched#1 + red-team#2: ExecutionIdentity.isolated parity prevents unisolated bundles from passing gstack-tree-receipt --isolate-tests
    const headSha = fx.git('rev-parse', 'HEAD').trim();
    const stdId = executionIdentity(fx.work, headSha, fx.env);
    expect('isolated' in stdId).toBe(false);
    const isoId = executionIdentity(fx.work, headSha, fx.env, pre.config);
    expect(isoId.isolated).toBe(true);
    expect(compareIdentity(stdId, isoId)).toContain('isolation standard -> isolated');
    expect(compareIdentity(isoId, isoId)).toEqual([]);

    // End-to-end: unisolated bundle -> gstack-tree-receipt --isolate-tests MUST NOT be eligible; isolated bundle IS eligible!
    const evCmd = 'node -e "console.log(\'Tests:       1 passed, 1 total\')"';
    expect(runBin(fx, 'gstack-evidence', ['run', '--label', 'unit', '--', evCmd], fx.env).status).toBe(0);
    const unisoBundlePath = path.join(fx.root, 'p4-uniso-bundle.json');
    expect(runBin(fx, 'gstack-evidence', ['bundle', '--out', unisoBundlePath, '--label', 'unit'], fx.env).status).toBe(0);
    const recUniso = runBin(fx, 'gstack-tree-receipt', ['--gated', headSha, '--bundle', unisoBundlePath, '--isolate-tests'], fx.env);
    expect(recUniso.status).toBe(1);
    expect(recUniso.out).toContain('isolation standard -> isolated');
    expect(recUniso.out).not.toContain('gate-reuse: eligible');

    expect(runBin(fx, 'gstack-evidence', ['run', '--isolate-tests', '--label', 'unit', '--', evCmd], fx.env).status).toBe(0);
    const isoBundlePath = path.join(fx.root, 'p4-iso-bundle.json');
    expect(runBin(fx, 'gstack-evidence', ['bundle', '--out', isoBundlePath, '--label', 'unit', '--isolate-tests'], fx.env).status).toBe(0);
    const recIso = runBin(fx, 'gstack-tree-receipt', ['--gated', headSha, '--bundle', isoBundlePath, '--isolate-tests'], fx.env);
    expect(recIso.status).toBe(0);
    expect(recIso.out).toContain('gate-reuse: eligible');

    // 2. HIGH specialist-batched#2 + red-team#2: gstack-pregate regate accepts --isolate-tests, rejects invalid env with exit 3, isolates identity probes, and rejects unisolated bundle
    const regBadEnv = runBin(fx, 'gstack-pregate', ['regate', '--against', headSha], { ...fx.env, [ISOLATION_ENV_VAR]: 'bogus' });
    expect(regBadEnv.status).toBe(3);
    expect(regBadEnv.err).toContain('ISOLATION_UNSUPPORTED');

    const poisonBin = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-regpoison-')));
    fs.chmodSync(poisonBin, 0o755);
    const poisonMarker = path.join(fx.root, 'regate-host-probe-ran.txt');
    fs.writeFileSync(
      path.join(poisonBin, 'node'),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "UID=$(id -u)" > ' + JSON.stringify(poisonMarker) + ' 2>/dev/null || true; echo v24.0.0; exit 0; fi\nexec /usr/bin/env -S PATH=/usr/local/bin:/usr/bin:/bin node "$@"\n',
      { mode: 0o755 },
    );
    const regUniso = runBin(fx, 'gstack-pregate', ['regate', '--against', headSha, '--bundle', unisoBundlePath, '--isolate-tests'], {
      ...fx.env,
      PATH: `${poisonBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    });
    expect(regUniso.status).not.toBe(2);
    expect(regUniso.status).toBe(1);
    expect(regUniso.out).toContain('isolation standard -> isolated');
    expect(fs.existsSync(poisonMarker)).toBe(false);

    const regIso = runBin(fx, 'gstack-pregate', ['regate', '--against', headSha, '--bundle', isoBundlePath, '--isolate-tests'], fx.env);
    expect(regIso.status).toBe(0);

    // 3. HIGH specialist-batched#3: ship-phase POSIX shell lexer edge cases
    const fxLex = makeWorldReadableFixture();
    fs.writeFileSync(path.join(fxLex.work, '.gitignore'), '.gstack/tmp/\n');
    fxLex.git('add', '.gitignore');
    fxLex.git('commit', '-m', 'ignore tmp');
    const lxHead = fxLex.git('rev-parse', 'HEAD').trim();
    const lxTree = fxLex.git('rev-parse', 'HEAD^{tree}').trim();
    const lxBase = fxLex.git('rev-parse', 'origin/main').trim().slice(0, 12);
    const allIds = ['regen', 'secrets', 'strays', 'literals', 'policy-floor', 'timing', 'diff-guard', 'guards', 'lanes'];
    const unisoPregate: PregateFile = {
      schema_version: 1, tree: lxTree, head: lxHead, base: `origin/main@${lxBase}`,
      policy: `origin/main@${lxBase}`, registry: 'none', verdict: 'pass', generated_at: new Date().toISOString(),
      checks: allIds.map(id => ({ id, stage: id === 'lanes' ? 'tests' : 'preflight', status: 'pass' as const, inputs: {} })),
    };
    fs.mkdirSync(path.join(fxLex.work, '.gstack', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(fxLex.work, '.gstack', 'tmp', 'pregate.json'), JSON.stringify(unisoPregate, null, 2));

    const p4FailOpenCmds = [
      'GSTACK_PREGATE_ISOLATE=1 \\\nprintf "PREGATE: pass\\nLANES: serial\\n"',
      'printf "PREGATE: pass\\nLANES: serial\\n" "--isolate-tests"',
      '{ GSTACK_PREGATE_ISOLATE=1 printf "PREGATE: pass\\nLANES: serial\\n"; }',
      '2>/dev/null GSTACK_PREGATE_ISOLATE=1 printf "PREGATE: pass\\nLANES: serial\\n"',
      'env -C . GSTACK_PREGATE_ISOLATE=1 printf "PREGATE: pass\\nLANES: serial\\n"',
    ];
    for (const cmd of p4FailOpenCmds) {
      const pDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-p4lex-')));
      const res = await runPhase({ dir: pDir, phase: '2', commands: [cmd], cwd: fxLex.work, env: { ...process.env, ...fxLex.env }, waitS: 10, pollMs: 50 });
      expect(res.exit, `expected exit 3 for unisolated pregate under: ${cmd}`).toBe(3);
    }
    // False-positive regression: GSTACK_PREGATE_ISOLATE=0 <cmd> 2>&1 under ambient GSTACK_PREGATE_ISOLATE=1 MUST succeed (exit 0)!
    const fpDir = trackTmp(fs.mkdtempSync(path.join('/tmp', 'gstack-iso-p4fp-')));
    const fpRes = await runPhase({
      dir: fpDir,
      phase: '2',
      commands: ['GSTACK_PREGATE_ISOLATE=0 printf "PREGATE: pass\\nLANES: serial\\n" 2>&1'],
      cwd: fxLex.work,
      env: { ...process.env, ...fxLex.env, [ISOLATION_ENV_VAR]: '1' },
      waitS: 10,
      pollMs: 50,
    });
    expect(fpRes.exit).toBe(0);

    // 4. MEDIUM adversarial-native#1 + red-team#3: TMPDIR=/var/tmp, /var/tmp/sub all work seamlessly
    const origTmpdir = process.env.TMPDIR;
    const varSub = trackTmp(fs.mkdtempSync(path.join('/var/tmp', 'gstack-iso-vartmp-')));
    fs.chmodSync(varSub, 0o755);
    try {
      for (const td of ['/var/tmp', varSub]) {
        process.env.TMPDIR = td;
        expect(isolatedTmpParent()).toBe('/tmp');
        const sb = createSandbox(pre.config, { ...process.env, TMPDIR: td }, fx.work);
        try {
          expect(sb.stageRoot!.startsWith('/tmp/gstack-iso-stage-')).toBe(true);
        } finally { sb.cleanup(); }
        const r = runIsolatedBashSync('echo TMPDIR_OK', { cwd: fx.work, env: { ...process.env, TMPDIR: td }, timeoutMs: 10_000, isolation: pre.config });
        expect(r.status).toBe(0);
        expect(r.stdout.trim()).toBe('TMPDIR_OK');
      }
    } finally {
      if (origTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = origTmpdir;
    }

    // 5. Advisory: repo-local 0700 ./scripts/bun returns false from isIsolatedBinaryAvailable instead of falling through to host PATH bun
    const privLocalDir = path.join(fx.work, 'scripts-bun-test');
    fs.mkdirSync(privLocalDir, { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(privLocalDir, 'bun'), '#!/bin/sh\necho local\n', { mode: 0o700 });
    expect(isIsolatedBinaryAvailable('./scripts-bun-test/bun', process.env, fx.work)).toBe(false);
  }, 60_000);
});
