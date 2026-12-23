import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { verifyCsvAgainstOracle } from '../lib/csv-verify';
import {
  applyFixtureEdits,
  buildScrubbedEnv,
  captureMobileCsvWithBrowse,
  compareInstructionVariants,
  createIsolatedFixtureRepo,
  hasPlaywrightChromiumCache,
  resolveBrowseBinary,
  resolveSystemChromiumPath,
  runIsolatedCommand,
  runIsolationCanaries,
  startFixtureServer,
  type MobileViewportSpec,
} from '../lib/voice-preview/isolated-runner';
import { computeMaskedHostDirs } from '../lib/voice-preview/sandbox-os';
import { spawnSync } from '../lib/spawn-sync';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'test/fixtures/voice-preview/contacts-app');

describe('lib/voice-preview/isolated-runner', () => {
  test('materializes standalone fixture repo strictly outside active checkout and rejects escaping paths', () => {
    const beforeStatus = spawnSync('git', ['status', '--short'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 10000,
    }).stdout;

    const forbiddenNested = path.join(REPO_ROOT, '.tmp-forbidden-inside');
    const forbiddenDotDot = path.join(REPO_ROOT, '..tmp-forbidden-dotdot');
    expect(() =>
      createIsolatedFixtureRepo({
        fixtureDir: FIXTURE_DIR,
        workRoot: forbiddenNested,
        forbiddenCheckoutRoot: REPO_ROOT,
      }),
    ).toThrow(/outside checkout/i);
    expect(fs.existsSync(forbiddenNested)).toBe(false);

    expect(() =>
      createIsolatedFixtureRepo({
        fixtureDir: FIXTURE_DIR,
        workRoot: forbiddenDotDot,
        forbiddenCheckoutRoot: REPO_ROOT,
      }),
    ).toThrow(/outside checkout/i);
    expect(fs.existsSync(forbiddenDotDot)).toBe(false);

    const sandbox = createIsolatedFixtureRepo({
      fixtureDir: FIXTURE_DIR,
      forbiddenCheckoutRoot: REPO_ROOT,
    });
    try {
      expect(fs.existsSync(path.join(sandbox.repoDir, '.git'))).toBe(true);
      expect(sandbox.seedSha).toMatch(/^[a-f0-9]{40}$/);
      expect(path.relative(REPO_ROOT, sandbox.repoDir).startsWith('..')).toBe(true);

      expect(() =>
        applyFixtureEdits(sandbox, [{ relativePath: '../escape.txt', content: 'nope' }]),
      ).toThrow(/escapes isolated fixture repo/i);

      const editRes = applyFixtureEdits(sandbox, [
        { relativePath: 'NOTE.txt', content: 'isolated edit\n' },
      ]);
      expect(editRes.changedFiles).toEqual(['NOTE.txt']);

      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-vp-outside-'));
      try {
        fs.symlinkSync(outsideDir, path.join(sandbox.repoDir, 'escape-link'));
        expect(() =>
          applyFixtureEdits(sandbox, [
            { relativePath: 'escape-link/pwned.txt', content: 'blocked' },
          ]),
        ).toThrow(/symlink/i);
        expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false);
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }

      expect(() =>
        applyFixtureEdits(sandbox, [{ relativePath: '.git/config', content: '[diff]\n\texternal = true\n' }]),
      ).toThrow(/\.git/i);
    } finally {
      sandbox.cleanup();
    }

    const cycleFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-vp-cycle-'));
    try {
      fs.writeFileSync(path.join(cycleFixture, 'ok.txt'), 'ok');
      fs.symlinkSync('.', path.join(cycleFixture, 'loop'));
      expect(() =>
        createIsolatedFixtureRepo({ fixtureDir: cycleFixture, forbiddenCheckoutRoot: REPO_ROOT }),
      ).toThrow(/cycle/i);
    } finally {
      fs.rmSync(cycleFixture, { recursive: true, force: true });
    }

    const badFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-vp-badfix-'));
    const outsideTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-vp-target-'));
    try {
      fs.writeFileSync(path.join(outsideTarget, 'secret.txt'), 'secret');
      fs.symlinkSync(path.join(outsideTarget, 'secret.txt'), path.join(badFixture, 'leak.txt'));
      expect(() =>
        createIsolatedFixtureRepo({ fixtureDir: badFixture, forbiddenCheckoutRoot: REPO_ROOT }),
      ).toThrow(/escapes fixture root/i);
    } finally {
      fs.rmSync(badFixture, { recursive: true, force: true });
      fs.rmSync(outsideTarget, { recursive: true, force: true });
    }

    const gitHookFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-vp-githook-'));
    try {
      fs.mkdirSync(path.join(gitHookFixture, '.git', 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(gitHookFixture, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      expect(() =>
        createIsolatedFixtureRepo({ fixtureDir: gitHookFixture, forbiddenCheckoutRoot: REPO_ROOT }),
      ).toThrow(/\.git metadata/i);
    } finally {
      fs.rmSync(gitHookFixture, { recursive: true, force: true });
    }

    const gitDirFileFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-vp-gitfile-'));
    try {
      fs.writeFileSync(path.join(gitDirFileFixture, '.git'), 'gitdir: /tmp/external\n');
      expect(() =>
        createIsolatedFixtureRepo({ fixtureDir: gitDirFileFixture, forbiddenCheckoutRoot: REPO_ROOT }),
      ).toThrow(/\.git metadata/i);
    } finally {
      fs.rmSync(gitDirFileFixture, { recursive: true, force: true });
    }

    const afterStatus = spawnSync('git', ['status', '--short'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 10000,
    }).stdout;
    expect(afterStatus).toBe(beforeStatus);
  });

  test('enforces M2 scrubbed-env allowlist, rejects secret injection, and passes live isolation canaries with negative control', async () => {
    const sandbox = createIsolatedFixtureRepo({
      fixtureDir: FIXTURE_DIR,
      forbiddenCheckoutRoot: REPO_ROOT,
    });

    const canaryEnvName = ['TEST', 'VOICE', 'PREVIEW', 'CANARY', 'API', 'KEY'].join('_');
    const openaiEnvName = ['OPENAI', 'API', 'KEY'].join('_');
    const prevTestKey = process.env[canaryEnvName];
    const prevPreviewState = process.env.PREVIEW_STATE_FILE;
    process.env[canaryEnvName] = 'canary-value';
    process.env.PREVIEW_STATE_FILE = '/tmp/host-preview-state.json';

    try {
      expect(() =>
        buildScrubbedEnv(sandbox.homeDir, sandbox.tmpDir, {
          [openaiEnvName]: 'blocked-value',
        }),
      ).toThrow(/Refusing to inject sensitive env key/i);

      const env = buildScrubbedEnv(sandbox.homeDir, sandbox.tmpDir);
      expect(env[canaryEnvName]).toBeUndefined();
      expect(env.PREVIEW_STATE_FILE).toBeUndefined();
      expect(env[openaiEnvName]).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.XAUTHORITY).toBeUndefined();
      expect(env.DISPLAY).toBeUndefined();
      expect(env.HOME).toBe(sandbox.homeDir);

      const canary = await runIsolationCanaries(sandbox, [canaryEnvName]);
      expect(canary.ok).toBe(true);
      expect(canary.leakedEnvKeys).toEqual([]);
      expect(canary.homeMatchesSandbox).toBe(true);
      expect(canary.egressBlocked).toBe(true);
      expect(canary.canaryServerHits).toBe(0);
      if (sandbox.fsIsolation === 'mntns') {
        expect(canary.hostHomeInvisible).toBe(true);
        expect(canary.hostCheckoutInvisible).toBe(true);
      }

      const unisolated = await runIsolationCanaries(sandbox, [canaryEnvName], {
        bypassEgressIsolationForTest: true,
      });
      expect(unisolated.egressBlocked).toBe(false);
      expect(unisolated.canaryServerHits).toBeGreaterThanOrEqual(1);
      if (unisolated.probedCheckoutSentinel) {
        expect(unisolated.hostCheckoutInvisible).toBe(false);
      }

      const cmdRes = runIsolatedCommand(sandbox, 'bun', ['-e', 'console.log(process.env.HOME)']);
      expect(cmdRes.status).toBe(0);
      expect(cmdRes.stdout.trim()).toBe(sandbox.homeDir);

      const proxyOnlySandbox = { ...sandbox, egressIsolation: 'proxy_env' as const };
      expect(() =>
        runIsolatedCommand(proxyOnlySandbox, 'bun', ['-e', 'console.log(1)'], { useNetns: true }),
      ).toThrow(/netns isolation/i);
    } finally {
      if (prevTestKey === undefined) delete process.env[canaryEnvName];
      else process.env[canaryEnvName] = prevTestKey;
      if (prevPreviewState === undefined) delete process.env.PREVIEW_STATE_FILE;
      else process.env.PREVIEW_STATE_FILE = prevPreviewState;
      sandbox.cleanup();
    }
  });

  test('serves contacts fixture rev 1 (filtered 2/5 rows) and rev 2 (email removed, zero email bytes) against independent oracle', async () => {
    const sandbox = createIsolatedFixtureRepo({
      fixtureDir: FIXTURE_DIR,
      forbiddenCheckoutRoot: REPO_ROOT,
    });
    const rev1 = await startFixtureServer(sandbox, { args: ['--revision', '1'] });
    const rev2 = await startFixtureServer(sandbox, {
      args: ['--revision', '2', '--omit-columns', 'email'],
    });
    try {
      const r1Bytes = Buffer.from(
        await (await fetch(`${rev1.url}/export.csv?status=active`)).arrayBuffer(),
      );
      const r1Verdict = verifyCsvAgainstOracle(r1Bytes, {
        expectedColumns: ['id', 'name', 'email', 'status', 'team', 'note'],
        requireFormulaSafe: true,
        excludedValues: ['Nadia Okafor', 'Tomasz Kowalski', 'Elena Morales'],
        expectedRows: [
          {
            id: 'c-101',
            name: 'Maya Lin',
            email: 'maya.lin@example.test',
            status: 'active',
            team: 'Enterprise, West',
            note: 'Reviewed "Q4" rollout',
          },
          {
            id: 'c-102',
            name: 'Kenji Sato',
            email: 'kenji.sato@example.test',
            status: 'active',
            team: 'Platform — 東京',
            note: '=HYPERLINK("http://example.invalid","calc")',
          },
        ],
      });
      expect(r1Verdict.ok).toBe(true);
      expect(r1Verdict.rowCount).toBe(2);

      const r2Bytes = Buffer.from(
        await (await fetch(`${rev2.url}/export.csv?status=active`)).arrayBuffer(),
      );
      const r2Verdict = verifyCsvAgainstOracle(r2Bytes, {
        expectedColumns: ['id', 'name', 'status', 'team', 'note'],
        forbiddenColumns: ['email'],
        forbidEmailPattern: true,
        requireFormulaSafe: true,
        excludedValues: [
          'Nadia Okafor',
          'Tomasz Kowalski',
          'Elena Morales',
          'maya.lin@example.test',
          'kenji.sato@example.test',
        ],
        expectedRows: [
          {
            id: 'c-101',
            name: 'Maya Lin',
            status: 'active',
            team: 'Enterprise, West',
            note: 'Reviewed "Q4" rollout',
          },
          {
            id: 'c-102',
            name: 'Kenji Sato',
            status: 'active',
            team: 'Platform — 東京',
            note: '=HYPERLINK("http://example.invalid","calc")',
          },
        ],
      });
      expect(r2Verdict.ok).toBe(true);
      expect(r2Verdict.rowCount).toBe(2);

      if (sandbox.egressIsolation === 'netns' && sandbox.fsIsolation === 'mntns') {
        expect(rev1.isolationMode).toBe('mntns+netns');
        expect(rev2.isolationMode).toBe('mntns+netns');

        let hostListenerHits = 0;
        const hostListener = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          fetch() {
            hostListenerHits++;
            return new Response('HOST_REACHED', { status: 200 });
          },
        });
        const probeEntry = 'probe-server.ts';
        const checkoutPkg = path.join(fs.realpathSync(REPO_ROOT), 'package.json');
        const hostPid = process.pid;
        applyFixtureEdits(sandbox, [
          {
            relativePath: probeEntry,
            content: `#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
import * as fs from 'node:fs';
const args = process.argv.slice(2);
const unixIdx = args.indexOf('--unix');
const unixSock = unixIdx >= 0 ? args[unixIdx + 1] : null;
const handler = async (req: Request) => {
  const url = new URL(req.url);
  if (url.pathname === '/health') return Response.json({ ok: true });
  if (url.pathname === '/probe') {
    const canReadCheckout = fs.existsSync(${JSON.stringify(checkoutPkg)});
    const canReadViaHostProc = fs.existsSync('/proc/' + ${hostPid} + '/root' + ${JSON.stringify(checkoutPkg)});
    const canReadViaPid1Proc = fs.existsSync('/proc/1/root' + ${JSON.stringify(checkoutPkg)});
    let egressReached = false;
    try {
      await fetch(${JSON.stringify(`http://127.0.0.1:${hostListener.port}/`)}, { signal: AbortSignal.timeout(1500) });
      egressReached = true;
    } catch {
      egressReached = false;
    }
    return Response.json({ canReadCheckout, canReadViaHostProc, canReadViaPid1Proc, egressReached });
  }
  return new Response('Not Found', { status: 404 });
};
if (unixSock) {
  Bun.serve({ unix: unixSock, fetch: handler });
  console.log(JSON.stringify({ event: 'ready', unix: unixSock }));
} else {
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
  console.log(JSON.stringify({ event: 'ready', url: 'http://127.0.0.1:' + s.port, port: s.port }));
}
`,
          },
        ]);
        const hostile = await startFixtureServer(sandbox, {
          entryFile: probeEntry,
          requireOsIsolation: true,
        });
        const netnsOnlySandbox = { ...sandbox, fsIsolation: 'env_only' as const };
        const netnsOnlySrv = await startFixtureServer(netnsOnlySandbox, {
          entryFile: probeEntry,
        });
        try {
          const probeJson = (await (await fetch(`${hostile.url}/probe`)).json()) as {
            canReadCheckout: boolean;
            canReadViaHostProc: boolean;
            canReadViaPid1Proc: boolean;
            egressReached: boolean;
          };
          expect(probeJson.canReadCheckout).toBe(false);
          expect(probeJson.canReadViaHostProc).toBe(false);
          expect(probeJson.canReadViaPid1Proc).toBe(false);
          expect(probeJson.egressReached).toBe(false);

          expect(netnsOnlySrv.isolationMode).toBe('netns');
          const netnsOnlyProbe = (await (await fetch(`${netnsOnlySrv.url}/probe`)).json()) as {
            egressReached: boolean;
          };
          expect(netnsOnlyProbe.egressReached).toBe(false);
          expect(hostListenerHits).toBe(0);
        } finally {
          await netnsOnlySrv.stop();
          await hostile.stop();
          hostListener.stop(true);
        }

        // Verify nested checkout inside HOME deduplicates cleanly and repeated masked-binary execs avoid EACCES
        const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-vp-fhome-'));
        try {
          const nestedCheckout = path.join(fakeHome, 'src', 'repo');
          fs.mkdirSync(nestedCheckout, { recursive: true });
          const masked = computeMaskedHostDirs(sandbox.workRoot, nestedCheckout, fakeHome);
          expect(masked).toEqual([fs.realpathSync(fakeHome)]);

          const fakeBinDir = path.join(fakeHome, '.bin');
          fs.mkdirSync(fakeBinDir, { recursive: true });
          const fakeScript = path.join(fakeBinDir, 'echo-ok.sh');
          fs.writeFileSync(fakeScript, '#!/bin/sh\necho MASKED_BIN_OK\n', { mode: 0o755 });
          const maskedBinSandbox = { ...sandbox, maskedHostDirs: [fs.realpathSync(fakeHome)] };
          const run1 = runIsolatedCommand(maskedBinSandbox, fakeScript, []);
          const run2 = runIsolatedCommand(maskedBinSandbox, fakeScript, []);
          expect(run1.status).toBe(0);
          expect(run1.stdout.trim()).toBe('MASKED_BIN_OK');
          expect(run2.status).toBe(0);
          expect(run2.stdout.trim()).toBe('MASKED_BIN_OK');
        } finally {
          fs.rmSync(fakeHome, { recursive: true, force: true });
        }
      }
    } finally {
      await rev1.stop();
      await rev2.stop();
      sandbox.cleanup();
    }
  });

  test('rejects malicious filterValue strings in captureMobileCsvWithBrowse before invoking browse', async () => {
    const res = await captureMobileCsvWithBrowse({
      browseBin: '/nonexistent/browse',
      url: 'http://127.0.0.1:9999',
      viewport: { label: 'test', width: 393, height: 659 },
      filterValue: "active']);throw new Error('injected');//",
      outDir: path.join(os.tmpdir(), 'gstack-vp-unused-filter-check'),
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Invalid filterValue/i);
  });

  test('frames 3-example comparison strictly as directional feasibility (33.3 pp per item)', () => {
    const report = compareInstructionVariants([
      { id: 'v1', kind: 'voice_repair', phrasing: 'export all, actually filtered only', passed: true, interventions: 0 },
      { id: 'v2', kind: 'voice_repair', phrasing: 'csv for everyone — wait, just the filtered rows', passed: true, interventions: 0 },
      { id: 'v3', kind: 'voice_repair', phrasing: 'dump full table, scratch that, active rows only', passed: true, interventions: 0 },
      { id: 't1', kind: 'typed_baseline', phrasing: 'add CSV export for filtered rows only', passed: true, interventions: 0 },
      { id: 'r1', kind: 'rule_baseline', phrasing: 'regex fallback baseline', passed: false, interventions: 1 },
    ]);
    expect(report.framing).toBe('directional_feasibility');
    expect(report.perItemWeightPp).toBe(33.3);
    expect(report.voiceRepairPassed).toBe(3);
    expect(report.caveat).toContain('33.3 pp');
  });
});

const browseBin = resolveBrowseBinary();
const hasBrowserRuntime = hasPlaywrightChromiumCache() || resolveSystemChromiumPath() !== null;

describe.skipIf(process.platform === 'win32' || !browseBin || !hasBrowserRuntime)(
  'mobile browser CSV byte capture via shipped browse run-code --out',
  () => {
    test(
      'captures real mobile Chromium downloads across 393x659, 390x844, and 375x812 with 0 overflow, >=44px targets, and byte-identical inspect == saved CSV',
      async () => {
        const sandbox = createIsolatedFixtureRepo({
          fixtureDir: FIXTURE_DIR,
          forbiddenCheckoutRoot: REPO_ROOT,
        });
        const rev1 = await startFixtureServer(sandbox, { args: ['--revision', '1'] });
        const rev2 = await startFixtureServer(sandbox, {
          args: ['--revision', '2', '--omit-columns', 'email'],
        });
        const captureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-vp-mobile-'));
        try {
          const viewports: MobileViewportSpec[] = [
            { label: 'iphone-15-touch', width: 393, height: 659, deviceName: 'iPhone 15' },
            { label: 'iphone-14-390x844', width: 390, height: 844 },
            { label: 'iphone-se-375x812', width: 375, height: 812 },
          ];

          for (const vp of viewports) {
            const cap1 = await captureMobileCsvWithBrowse({
              browseBin: browseBin!,
              url: rev1.url,
              viewport: vp,
              filterValue: 'active',
              outDir: path.join(captureRoot, `rev1-${vp.label}`),
            });
            expect(cap1.error).toBeUndefined();
            expect(cap1.ok).toBe(true);
            expect(cap1.hasHorizontalOverflow).toBe(false);
            expect(cap1.tapTargetsMeetMinimum).toBe(true);
            expect(cap1.inspectMatchesDownload).toBe(true);
            expect(cap1.parsedRowCardsCount).toBe(2);

            const v1 = verifyCsvAgainstOracle(cap1.downloadedBytes, {
              expectedColumns: ['id', 'name', 'email', 'status', 'team', 'note'],
              requireFormulaSafe: true,
              excludedValues: ['Nadia Okafor', 'Tomasz Kowalski', 'Elena Morales'],
              expectedRows: [
                {
                  id: 'c-101',
                  name: 'Maya Lin',
                  email: 'maya.lin@example.test',
                  status: 'active',
                  team: 'Enterprise, West',
                  note: 'Reviewed "Q4" rollout',
                },
                {
                  id: 'c-102',
                  name: 'Kenji Sato',
                  email: 'kenji.sato@example.test',
                  status: 'active',
                  team: 'Platform — 東京',
                  note: '=HYPERLINK("http://example.invalid","calc")',
                },
              ],
            });
            expect(v1.ok).toBe(true);
          }

          // Rev 2 mobile capture proving email removed in actual downloaded bytes while keeping 2 filtered rows
          const cap2 = await captureMobileCsvWithBrowse({
            browseBin: browseBin!,
            url: rev2.url,
            viewport: { label: 'iphone-15-rev2', width: 393, height: 659, deviceName: 'iPhone 15' },
            filterValue: 'active',
            outDir: path.join(captureRoot, 'rev2-iphone-15'),
          });
          expect(cap2.error).toBeUndefined();
          expect(cap2.ok).toBe(true);
          expect(cap2.inspectMatchesDownload).toBe(true);

          const v2 = verifyCsvAgainstOracle(cap2.downloadedBytes, {
            expectedColumns: ['id', 'name', 'status', 'team', 'note'],
            forbiddenColumns: ['email'],
            forbidEmailPattern: true,
            requireFormulaSafe: true,
            excludedValues: [
              'Nadia Okafor',
              'Tomasz Kowalski',
              'Elena Morales',
              'maya.lin@example.test',
              'kenji.sato@example.test',
            ],
            expectedRows: [
              {
                id: 'c-101',
                name: 'Maya Lin',
                status: 'active',
                team: 'Enterprise, West',
                note: 'Reviewed "Q4" rollout',
              },
              {
                id: 'c-102',
                name: 'Kenji Sato',
                status: 'active',
                team: 'Platform — 東京',
                note: '=HYPERLINK("http://example.invalid","calc")',
              },
            ],
          });
          expect(v2.ok).toBe(true);
        } finally {
          await rev1.stop();
          await rev2.stop();
          fs.rmSync(captureRoot, { recursive: true, force: true });
          sandbox.cleanup();
        }
      },
      90000,
    );
  },
);
