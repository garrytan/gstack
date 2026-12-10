import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import {
  detectCloudSyncDir,
  computeRelocatedProjectKey,
  resolveRelocatedBrowseStateDir,
  safeRealpath,
} from '../src/cloud-sync';
import {
  resolveConfig,
  ensureStateDir,
  assertTrustedRelocatedStateFile,
  assertSafeTempContainer,
  resolveChromiumProfile,
  __resetCloudSyncNoticeForTest,
} from '../src/config';

const SYMLINK_TYPE: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir';

describe('detectCloudSyncDir', () => {
  const macHome = '/Users/alice';
  const linuxHome = '/home/alice';
  const winHome = 'C:\\Users\\alice';

  describe('macOS cloud-sync roots', () => {
    test('detects ~/Library/CloudStorage/OneDrive-Acme and nested subfolders', () => {
      const m = detectCloudSyncDir('/Users/alice/Library/CloudStorage/OneDrive-Acme/work/app', {
        home: macHome,
        env: {},
        platform: 'darwin',
      });
      expect(m).not.toBeNull();
      expect(m!.provider).toBe('macOS CloudStorage');
      expect(m!.viaSymlink).toBe(false);
    });

    test('detects other File Provider roots under ~/Library/CloudStorage', () => {
      for (const sub of ['GoogleDrive-alice@example.com/My Drive/proj', 'Dropbox/team', 'Box-Box/site', 'ShareFile/docs']) {
        const m = detectCloudSyncDir(`/Users/alice/Library/CloudStorage/${sub}`, {
          home: macHome,
          env: {},
          platform: 'darwin',
        });
        expect(m?.provider).toBe('macOS CloudStorage');
      }
    });

    test('detects ~/Library/Mobile Documents (iCloud Drive)', () => {
      const m = detectCloudSyncDir('/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/notes', {
        home: macHome,
        env: {},
        platform: 'darwin',
      });
      expect(m).not.toBeNull();
      expect(m!.provider).toBe('iCloud Drive');
      expect(m!.viaSymlink).toBe(false);
    });

    test('matches case-insensitively on macOS', () => {
      const cs = detectCloudSyncDir('/users/ALICE/library/cloudstorage/onedrive-acme/proj', {
        home: macHome,
        env: {},
        platform: 'darwin',
      });
      expect(cs?.provider).toBe('macOS CloudStorage');

      const ic = detectCloudSyncDir('/Users/Alice/LIBRARY/MOBILE DOCUMENTS/com~apple~CloudDocs', {
        home: macHome,
        env: {},
        platform: 'darwin',
      });
      expect(ic?.provider).toBe('iCloud Drive');

      const db = detectCloudSyncDir('/users/alice/dropbox/my-site', {
        home: macHome,
        env: {},
        platform: 'darwin',
      });
      expect(db?.provider).toBe('Dropbox');
    });

    test('does not false-positive on unrelated ~/Library subdirs', () => {
      expect(
        detectCloudSyncDir('/Users/alice/Library/Caches/my-tool', { home: macHome, env: {}, platform: 'darwin' }),
      ).toBeNull();
      expect(
        detectCloudSyncDir('/Users/alice/Library/Application Support/app', { home: macHome, env: {}, platform: 'darwin' }),
      ).toBeNull();
      expect(
        detectCloudSyncDir('/Users/alice/Library/CloudStorageBackup/proj', { home: macHome, env: {}, platform: 'darwin' }),
      ).toBeNull();
    });

    test('detects /Users/<user>/Library/CloudStorage even if HOME is overridden', () => {
      const m = detectCloudSyncDir('/Users/bob/Library/CloudStorage/OneDrive-Acme/site', {
        home: '/tmp/isolated-home',
        env: {},
        platform: 'darwin',
      });
      expect(m?.provider).toBe('macOS CloudStorage');
    });

    test('detects legacy macOS /Volumes/GoogleDrive mounts', () => {
      const m = detectCloudSyncDir('/Volumes/GoogleDrive/My Drive/project', {
        home: macHome,
        env: {},
        platform: 'darwin',
      });
      expect(m?.provider).toBe('Google Drive');
    });
  });

  describe('legacy and cross-platform home sync roots', () => {
    const cases: Array<[string, string]> = [
      ['Dropbox/app', 'Dropbox'],
      ['Dropbox', 'Dropbox'],
      ['Dropbox (Acme Corp)/app', 'Dropbox'],
      ['OneDrive/app', 'OneDrive'],
      ['OneDrive - Company/app', 'OneDrive'],
      ['OneDrive-Personal/app', 'OneDrive'],
      ['Google Drive/app', 'Google Drive'],
      ['Google Drive - Work/app', 'Google Drive'],
      ['Box/app', 'Box'],
      ['Box Sync/app', 'Box Sync'],
      ['pCloud Drive/app', 'pCloud Drive'],
      ['pCloudDrive/app', 'pCloud Drive'],
      ['Nextcloud/app', 'Nextcloud'],
      ['ownCloud/app', 'ownCloud'],
      ['iCloudDrive/app', 'iCloud Drive'],
    ];

    for (const [rel, expectedProvider] of cases) {
      test(`detects ~/${rel} as ${expectedProvider}`, () => {
        const m = detectCloudSyncDir(`${linuxHome}/${rel}`, {
          home: linuxHome,
          env: {},
          platform: 'linux',
        });
        expect(m?.provider).toBe(expectedProvider);
      });
    }

    test('does not false-positive on lookalike names or nested repo names', () => {
      const safePaths = [
        '/home/alice/Dropbox-backup/proj',
        '/home/alice/OneDriveTools/proj',
        '/home/alice/Boxer/proj',
        '/home/alice/code/dropbox',
        '/home/alice/src/nextcloud',
        '/home/alice/projects/box',
        '/home/alice/work/my-app',
        '/tmp/browse-test-12345',
        os.tmpdir(),
        path.join(os.tmpdir(), 'gstack-unit-test-proj'),
      ];
      for (const p of safePaths) {
        expect(detectCloudSyncDir(p, { home: linuxHome, env: {}, platform: 'linux' })).toBeNull();
      }
    });

    test('is case-sensitive on Linux', () => {
      expect(
        detectCloudSyncDir('/home/alice/dropbox/proj', { home: linuxHome, env: {}, platform: 'linux' }),
      ).toBeNull();
    });
  });

  describe('Windows %OneDrive% env vars and paths', () => {
    test('detects OneDrive, OneDriveCommercial, and OneDriveConsumer env roots case-insensitively', () => {
      const env = {
        USERPROFILE: winHome,
        OneDrive: 'C:\\Users\\alice\\OneDrive',
        OneDriveCommercial: 'D:\\CorpSync\\OneDrive - Acme',
        OneDriveConsumer: 'C:\\Users\\alice\\OneDrivePersonal',
      };

      expect(
        detectCloudSyncDir('C:\\Users\\alice\\OneDrive\\my-project', { env, platform: 'win32' })?.provider,
      ).toBe('OneDrive');

      expect(
        detectCloudSyncDir('d:/corpsync/onedrive - acme/team/site', { env, platform: 'win32' })?.provider,
      ).toBe('OneDrive');

      expect(
        detectCloudSyncDir('C:\\Users\\alice\\OneDrivePersonal', { env, platform: 'win32' })?.provider,
      ).toBe('OneDrive');

      // Sibling prefix must NOT match
      expect(
        detectCloudSyncDir('C:\\Users\\alice\\OneDrivePersonalBackup\\proj', { env, platform: 'win32' }),
      ).toBeNull();

      // Standard local Windows project and temp dirs must NOT match
      expect(
        detectCloudSyncDir('C:\\Users\\alice\\src\\my-app', { env, platform: 'win32' }),
      ).toBeNull();
      expect(
        detectCloudSyncDir('C:\\Users\\alice\\AppData\\Local\\Temp\\test-proj', { env, platform: 'win32' }),
      ).toBeNull();
    });

    test('ignores misconfigured filesystem-root OneDrive env values', () => {
      expect(
        detectCloudSyncDir('C:\\Users\\alice\\src\\app', {
          env: { USERPROFILE: winHome, OneDrive: 'C:\\' },
          platform: 'win32',
        }),
      ).toBeNull();
      expect(
        detectCloudSyncDir('/workspace/gstack', {
          env: { HOME: linuxHome, OneDrive: '/' },
          platform: 'linux',
        }),
      ).toBeNull();
    });
  });

  describe('symlink resolution', () => {
    test('catches synthetic symlink pointing into a cloud-sync root', () => {
      const m = detectCloudSyncDir('/work/linked-project', {
        home: macHome,
        env: {},
        platform: 'darwin',
        realpath: (p) =>
          p === '/work/linked-project'
            ? '/Users/alice/Library/CloudStorage/OneDrive-Acme/real-project'
            : p,
      });
      expect(m).not.toBeNull();
      expect(m!.provider).toBe('macOS CloudStorage');
      expect(m!.viaSymlink).toBe(true);
    });

    test('catches real filesystem symlink into cloud-sync folder (including non-existent child)', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-cloud-sym-'));
      try {
        const fakeHome = path.join(tmpRoot, 'home');
        const cloudTarget = path.join(fakeHome, 'Library', 'CloudStorage', 'OneDrive-Acme', 'client-app');
        fs.mkdirSync(cloudTarget, { recursive: true });
        const localWork = path.join(tmpRoot, 'local-work');
        fs.mkdirSync(localWork, { recursive: true });
        const linkPath = path.join(localWork, 'linked-app');
        fs.symlinkSync(cloudTarget, linkPath, SYMLINK_TYPE);

        const directMatch = detectCloudSyncDir(linkPath, { home: fakeHome, env: {} });
        expect(directMatch).not.toBeNull();
        expect(directMatch!.provider).toBe('macOS CloudStorage');
        expect(directMatch!.viaSymlink).toBe(true);

        // Non-existent nested subdir under the symlink must still resolve via safeRealpath
        const nestedNonExistent = path.join(linkPath, 'subdir', 'not-created-yet');
        const nestedMatch = detectCloudSyncDir(nestedNonExistent, { home: fakeHome, env: {} });
        expect(nestedMatch).not.toBeNull();
        expect(nestedMatch!.viaSymlink).toBe(true);

        // Canonical key matches for both real path and symlink path (no split-brain daemons)
        expect(computeRelocatedProjectKey(linkPath)).toBe(computeRelocatedProjectKey(cloudTarget));
        expect(safeRealpath(nestedNonExistent)).toBe(
          path.join(fs.realpathSync(cloudTarget), 'subdir', 'not-created-yet'),
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});

describe('resolveConfig & ensureStateDir cloud-sync relocation (#5258)', () => {
  let tmpRoot: string;
  let fakeHome: string;
  let fakeStateRoot: string;

  beforeEach(() => {
    __resetCloudSyncNoticeForTest();
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-cloud-cfg-')));
    fakeHome = path.join(tmpRoot, 'home');
    fakeStateRoot = path.join(fakeHome, '.gstack');
    fs.mkdirSync(fakeHome, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('relocates stateDir out of macOS CloudStorage while keeping projectDir intact', () => {
    const cloudProject = path.join(fakeHome, 'Library', 'CloudStorage', 'OneDrive-Acme', 'my-app');
    fs.mkdirSync(cloudProject, { recursive: true });
    const env = { HOME: fakeHome, GSTACK_STATE_ROOT: fakeStateRoot };

    const cfg = resolveConfig(env, { projectDir: cloudProject });
    expect(cfg.projectDir).toBe(cloudProject);
    expect(cfg.cloudSyncRelocation).toBeDefined();
    expect(cfg.cloudSyncRelocation!.provider).toBe('macOS CloudStorage');
    expect(cfg.stateDir.startsWith(path.join(fakeStateRoot, 'browse-state') + path.sep)).toBe(true);
    expect(cfg.stateDir.startsWith(cloudProject)).toBe(false);
    expect(cfg.stateFile).toBe(path.join(cfg.stateDir, 'browse.json'));
    expect(cfg.networkLog).toBe(path.join(cfg.stateDir, 'browse-network.log'));
    expect(cfg.auditLog).toBe(path.join(cfg.stateDir, 'browse-audit.jsonl'));
  });

  test('keeps non-cloud local folders completely unchanged', () => {
    const localProject = path.join(fakeHome, 'projects', 'local-app');
    fs.mkdirSync(localProject, { recursive: true });
    const env = { HOME: fakeHome, GSTACK_STATE_ROOT: fakeStateRoot };

    const cfg = resolveConfig(env, { projectDir: localProject });
    expect(cfg.projectDir).toBe(localProject);
    expect(cfg.stateDir).toBe(path.join(localProject, '.gstack'));
    expect(cfg.stateFile).toBe(path.join(localProject, '.gstack', 'browse.json'));
    expect(cfg.cloudSyncRelocation).toBeUndefined();
    expect('cloudSyncRelocation' in cfg).toBe(false);
  });

  test('honors explicit BROWSE_STATE_FILE override even inside a cloud-synced folder', () => {
    const cloudProject = path.join(fakeHome, 'Dropbox', 'override-app');
    const explicitState = path.join(cloudProject, '.gstack', 'browse.json');
    const cfg = resolveConfig({
      HOME: fakeHome,
      GSTACK_STATE_ROOT: fakeStateRoot,
      BROWSE_STATE_FILE: explicitState,
    });
    expect(cfg.stateFile).toBe(explicitState);
    expect(cfg.stateDir).toBe(path.join(cloudProject, '.gstack'));
    expect(cfg.projectDir).toBe(cloudProject);
    expect(cfg.cloudSyncRelocation).toBeUndefined();
  });

  test('isolates two different cloud-synced subfolders even with identical basenames', () => {
    const projA = path.join(fakeHome, 'OneDrive - Company', 'ClientA', 'website');
    const projB = path.join(fakeHome, 'OneDrive - Company', 'ClientB', 'website');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    const env = { HOME: fakeHome, GSTACK_STATE_ROOT: fakeStateRoot };

    const cfgA = resolveConfig(env, { projectDir: projA });
    const cfgB = resolveConfig(env, { projectDir: projB });

    expect(cfgA.stateDir).not.toBe(cfgB.stateDir);
    expect(cfgA.stateFile).not.toBe(cfgB.stateFile);
    expect(path.basename(cfgA.stateDir)).toMatch(/^website-[0-9a-f]{12}$/);
    expect(path.basename(cfgB.stateDir)).toMatch(/^website-[0-9a-f]{12}$/);
    // Deterministic across repeated calls
    expect(resolveConfig(env, { projectDir: projA }).stateDir).toBe(cfgA.stateDir);
  });

  test('falls back safely to os.tmpdir() when resolveStateRoot() itself is cloud-synced (no infinite loop)', () => {
    const cloudStateRoot = path.join(fakeHome, 'Dropbox', 'synced-gstack-home');
    const cloudProject = path.join(fakeHome, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'site');
    const customTmp = path.join(tmpRoot, 'safe-tmp');
    fs.mkdirSync(customTmp, { recursive: true });

    const relocated = resolveRelocatedBrowseStateDir(
      cloudProject,
      { HOME: fakeHome, GSTACK_STATE_ROOT: cloudStateRoot },
      { tmpdir: customTmp },
    );
    expect(relocated.startsWith(customTmp + path.sep)).toBe(true);
    expect(relocated.startsWith(cloudStateRoot)).toBe(false);
    expect(relocated.startsWith(cloudProject)).toBe(false);

    // Also verify when HOME is absent so resolveStateRoot() returns relative ".gstack"
    const relocatedNoHome = resolveRelocatedBrowseStateDir(
      cloudProject,
      {},
      { home: fakeHome, tmpdir: customTmp },
    );
    expect(relocatedNoHome.startsWith(customTmp + path.sep)).toBe(true);

    // Also verify when GSTACK_STATE_ROOT is a symlink pointing into a cloud-synced folder
    const realCloudTarget = path.join(fakeHome, 'Dropbox', 'linked-state-target');
    fs.mkdirSync(realCloudTarget, { recursive: true });
    const symlinkedStateRoot = path.join(fakeHome, '.gstack-linked');
    fs.symlinkSync(realCloudTarget, symlinkedStateRoot, SYMLINK_TYPE);
    const relocatedSymlinkRoot = resolveRelocatedBrowseStateDir(
      cloudProject,
      { HOME: fakeHome, GSTACK_STATE_ROOT: symlinkedStateRoot },
      { tmpdir: customTmp },
    );
    expect(relocatedSymlinkRoot.startsWith(customTmp + path.sep)).toBe(true);
    expect(relocatedSymlinkRoot.startsWith(symlinkedStateRoot)).toBe(false);
  });

  test('relocates when a local project has a .gstack symlink pointing into a cloud-synced folder', () => {
    const localProj = path.join(fakeHome, 'projects', 'local-with-linked-gstack');
    const cloudTarget = path.join(fakeHome, 'Dropbox', 'shared-gstack');
    fs.mkdirSync(localProj, { recursive: true });
    fs.mkdirSync(cloudTarget, { recursive: true });
    fs.symlinkSync(cloudTarget, path.join(localProj, '.gstack'), SYMLINK_TYPE);

    const cfg = resolveConfig(
      { HOME: fakeHome, GSTACK_STATE_ROOT: fakeStateRoot },
      { projectDir: localProj },
    );
    expect(cfg.projectDir).toBe(localProj);
    expect(cfg.cloudSyncRelocation?.provider).toBe('Dropbox');
    expect(cfg.cloudSyncRelocation?.viaSymlink).toBe(true);
    expect(cfg.stateDir.startsWith(path.join(fakeStateRoot, 'browse-state') + path.sep)).toBe(true);
  });

  test('ensureStateDir refuses a symlinked container inside a world-writable temp dir', () => {
    if (process.platform === 'win32') return;
    const sharedTmp = path.join(tmpRoot, 'shared-tmp');
    const decoy = path.join(tmpRoot, 'decoy');
    fs.mkdirSync(sharedTmp, { recursive: true });
    fs.chmodSync(sharedTmp, 0o777);
    fs.mkdirSync(decoy, { recursive: true });

    const cloudProj = path.join(fakeHome, 'Dropbox', 'app');
    const cloudStateRoot = path.join(fakeHome, 'Dropbox', 'synced-state');
    const cfg = resolveConfig(
      { HOME: fakeHome, GSTACK_STATE_ROOT: cloudStateRoot },
      { projectDir: cloudProj, tmpdir: sharedTmp },
    );
    const container = path.dirname(cfg.stateDir);
    fs.symlinkSync(decoy, container, 'dir');

    expect(() => ensureStateDir(cfg)).toThrow(/Refusing to use untrusted temp state directory/);
    expect(fs.existsSync(path.join(decoy, path.basename(cfg.stateDir)))).toBe(false);
  });

  test('ensureStateDir creates 0700 local dir, emits one-time stderr notice, and never touches cloud folder or info/exclude', () => {
    const cloudGitRepo = path.join(fakeHome, 'Dropbox', 'synced-git-repo');
    fs.mkdirSync(cloudGitRepo, { recursive: true });
    const init = Bun.spawnSync(['git', 'init', '-q'], {
      cwd: cloudGitRepo,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    });
    expect(init.exitCode).toBe(0);
    const excludePath = path.join(cloudGitRepo, '.git', 'info', 'exclude');
    const excludeBefore = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf-8') : null;

    const cfg = resolveConfig(
      { HOME: fakeHome, GSTACK_STATE_ROOT: fakeStateRoot },
      { projectDir: cloudGitRepo },
    );

    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      ensureStateDir(cfg);
      expect(errSpy).toHaveBeenCalledTimes(1);
      const notice = String(errSpy.mock.calls[0]?.[0] ?? '');
      expect(notice).toContain(cloudGitRepo);
      expect(notice).toContain(cfg.stateDir);
      expect(notice).toContain('Dropbox');

      // Second call must NOT spam stderr
      ensureStateDir(cfg);
      expect(errSpy).toHaveBeenCalledTimes(1);
    } finally {
      errSpy.mockRestore();
    }

    // Nothing created or modified inside the cloud-synced folder!
    expect(fs.existsSync(path.join(cloudGitRepo, '.gstack'))).toBe(false);
    const excludeAfter = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf-8') : null;
    expect(excludeAfter).toBe(excludeBefore);

    // Local stateDir exists with self-contained .gitignore and 0700 permissions on POSIX
    expect(fs.existsSync(cfg.stateDir)).toBe(true);
    expect(fs.readFileSync(path.join(cfg.stateDir, '.gitignore'), 'utf-8')).toBe('*\n');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(cfg.stateDir).mode & 0o777;
      expect(mode).toBe(0o700);
      const parentMode = fs.statSync(path.dirname(cfg.stateDir)).mode & 0o777;
      expect(parentMode).toBe(0o700);
    }
  });

  test('end-to-end subprocess in cloud-synced cwd relocates resolveChromiumProfile and keeps stdout clean', () => {
    const cloudCwd = path.join(fakeHome, 'Library', 'CloudStorage', 'OneDrive-Acme', 'non-git-notes');
    fs.mkdirSync(cloudCwd, { recursive: true });
    const configPath = path.resolve(import.meta.dir, '../src/config.ts');
    const snippet = `
      import { resolveConfig, ensureStateDir, resolveChromiumProfile } from ${JSON.stringify(configPath)};
      const cfg = resolveConfig();
      ensureStateDir(cfg);
      const profile = resolveChromiumProfile();
      console.log(JSON.stringify({ projectDir: cfg.projectDir, stateDir: cfg.stateDir, profile, relocated: Boolean(cfg.cloudSyncRelocation) }));
    `;
    const cleanEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: fakeHome,
      GSTACK_STATE_ROOT: fakeStateRoot,
    };
    delete cleanEnv.BROWSE_STATE_FILE;
    delete cleanEnv.BROWSE_PROJECT_DIR;
    delete cleanEnv.CHROMIUM_PROFILE;
    delete cleanEnv.GSTACK_HOME;
    delete cleanEnv.GSTACK_STATE_DIR;
    delete cleanEnv.CLAUDE_PLUGIN_DATA;

    const run1 = Bun.spawnSync([process.execPath, ...bunIsolationArgs(), '-e', snippet], {
      cwd: cloudCwd,
      env: cleanEnv,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    });
    expect(run1.exitCode).toBe(0);
    const out1 = JSON.parse(run1.stdout.toString().trim());
    expect(out1.relocated).toBe(true);
    expect(out1.projectDir).toBe(cloudCwd);
    expect(out1.stateDir.startsWith(path.join(fakeStateRoot, 'browse-state') + path.sep)).toBe(true);
    expect(out1.profile).toBe(path.join(out1.stateDir, 'chromium-profile'));
    expect(fs.existsSync(path.join(cloudCwd, '.gstack'))).toBe(false);
    // Stderr notice emitted on first creation
    expect(run1.stderr.toString()).toContain('cloud-synced folder');
    expect(run1.stderr.toString()).toContain(out1.stateDir);

    // Second run in same cloud-synced folder: stdout stays valid JSON, stderr stays silent
    const run2 = Bun.spawnSync([process.execPath, ...bunIsolationArgs(), '-e', snippet], {
      cwd: cloudCwd,
      env: cleanEnv,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    });
    expect(run2.exitCode).toBe(0);
    const out2 = JSON.parse(run2.stdout.toString().trim());
    expect(out2.stateDir).toBe(out1.stateDir);
    expect(out2.profile).toBe(out1.profile);
    expect(run2.stderr.toString().trim()).toBe('');

    // Verify standalone browse-client discovers the relocated browse.json in the cloud-synced cwd
    // even if a stale legacy .gstack/browse.json still exists inside the cloud folder.
    fs.mkdirSync(path.join(cloudCwd, '.gstack'), { recursive: true });
    fs.writeFileSync(
      path.join(cloudCwd, '.gstack', 'browse.json'),
      JSON.stringify({ port: 11111, token: 'stale-legacy-token' }),
    );
    fs.writeFileSync(
      path.join(out1.stateDir, 'browse.json'),
      JSON.stringify({ pid: process.pid, port: 43210, token: 'relocated-test-token' }),
      { mode: 0o600 },
    );
    const clientPath = path.resolve(import.meta.dir, '../src/browse-client.ts');
    const clientSnippet = `
      import { resolveBrowseAuth } from ${JSON.stringify(clientPath)};
      console.log(JSON.stringify(resolveBrowseAuth()));
    `;
    const runClient = Bun.spawnSync([process.execPath, ...bunIsolationArgs(), '-e', clientSnippet], {
      cwd: cloudCwd,
      env: cleanEnv,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    });
    expect(runClient.exitCode).toBe(0);
    expect(JSON.parse(runClient.stdout.toString().trim())).toEqual({
      port: 43210,
      token: 'relocated-test-token',
      source: 'state-file',
    });
  });

  test('relocation notice names only legacy browser files and ignores non-browser .gstack config', () => {
    const cloudWithPolicy = path.join(fakeHome, 'Dropbox', 'policy-only-app');
    fs.mkdirSync(path.join(cloudWithPolicy, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(cloudWithPolicy, '.gstack', 'ship-policy.json'), '{}');

    const cloudWithLegacyBrowser = path.join(fakeHome, 'Dropbox', 'upgraded-app');
    const legacyDir = path.join(cloudWithLegacyBrowser, '.gstack');
    fs.mkdirSync(path.join(legacyDir, 'chromium-profile'), { recursive: true });

    const env = { HOME: fakeHome, GSTACK_STATE_ROOT: fakeStateRoot };
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      ensureStateDir(resolveConfig(env, { projectDir: cloudWithPolicy }));
      const policyNotice = String(errSpy.mock.calls[0]?.[0] ?? '');
      expect(policyNotice).not.toContain('left untouched');

      ensureStateDir(resolveConfig(env, { projectDir: cloudWithLegacyBrowser }));
      const legacyNotice = String(errSpy.mock.calls[1]?.[0] ?? '');
      expect(legacyNotice).toContain(legacyDir);
      expect(legacyNotice).toContain('chromium-profile');
      expect(legacyNotice).toContain('BROWSE_STATE_FILE=');
      expect(legacyNotice).toContain('keep non-browser files');
    } finally {
      errSpy.mockRestore();
    }
  });

  test('detects physical path when ~/Dropbox itself is a symlink to an external volume', () => {
    const extVol = path.join(tmpRoot, 'external-drive', 'DropboxData');
    const extProj = path.join(extVol, 'client-site');
    fs.mkdirSync(extProj, { recursive: true });
    fs.symlinkSync(extVol, path.join(fakeHome, 'Dropbox'), SYMLINK_TYPE);

    const match = detectCloudSyncDir(extProj, { home: fakeHome, env: {} });
    expect(match).not.toBeNull();
    expect(match!.provider).toBe('Dropbox');
    expect(match!.viaSymlink).toBe(true);
  });

  test('catches symlinked browse-state subdir and cloud-synced TMPDIR on relocation', () => {
    const cloudProject = path.join(fakeHome, 'Dropbox', 'app');
    const syncedBrowseState = path.join(fakeHome, 'Dropbox', 'synced-browse-state');
    fs.mkdirSync(cloudProject, { recursive: true });
    fs.mkdirSync(syncedBrowseState, { recursive: true });
    fs.mkdirSync(fakeStateRoot, { recursive: true });
    fs.symlinkSync(syncedBrowseState, path.join(fakeStateRoot, 'browse-state'), SYMLINK_TYPE);

    const safeTmp = path.join(tmpRoot, 'safe-tmp');
    fs.mkdirSync(safeTmp, { recursive: true });
    const relocated = resolveRelocatedBrowseStateDir(
      cloudProject,
      { HOME: fakeHome, GSTACK_STATE_ROOT: fakeStateRoot },
      { tmpdir: safeTmp },
    );
    expect(relocated.startsWith(safeTmp + path.sep)).toBe(true);

    // If tmpdir is ALSO inside Dropbox, falls back to system /tmp instead of Dropbox
    const cloudTmp = path.join(fakeHome, 'Dropbox', 'bad-tmp');
    fs.mkdirSync(cloudTmp, { recursive: true });
    const relocatedSys = resolveRelocatedBrowseStateDir(
      cloudProject,
      { HOME: fakeHome, GSTACK_STATE_ROOT: fakeStateRoot },
      { tmpdir: cloudTmp },
    );
    expect(relocatedSys.startsWith(cloudTmp)).toBe(false);
    expect(detectCloudSyncDir(relocatedSys, { home: fakeHome, env: {} })).toBeNull();
  });

  test('preserves distinct Linux NFC/NFD project keys while folding on macOS', () => {
    const nfc = '/home/alice/Dropbox/caf\u00e9/app';
    const nfd = '/home/alice/Dropbox/cafe\u0301/app';
    expect(computeRelocatedProjectKey(nfc, 'linux', (p) => p)).not.toBe(
      computeRelocatedProjectKey(nfd, 'linux', (p) => p),
    );
    expect(computeRelocatedProjectKey(nfc, 'darwin', (p) => p)).toBe(
      computeRelocatedProjectKey(nfd, 'darwin', (p) => p),
    );
  });

  test('assertTrustedRelocatedStateFile fails closed on symlinked or group-writable browse.json before read', () => {
    if (process.platform === 'win32') return;
    const cloudProject = path.join(fakeHome, 'Dropbox', 'trust-app');
    const cfg = resolveConfig(
      { HOME: fakeHome, GSTACK_STATE_ROOT: fakeStateRoot },
      { projectDir: cloudProject },
    );
    // Does not throw when dir/file do not exist yet
    expect(() => assertTrustedRelocatedStateFile(cfg)).not.toThrow();

    ensureStateDir(cfg);
    // Group-writable browse.json refused
    fs.writeFileSync(cfg.stateFile, JSON.stringify({ pid: process.pid, port: 12345, token: 't' }));
    fs.chmodSync(cfg.stateFile, 0o660);
    expect(() => assertTrustedRelocatedStateFile(cfg)).toThrow(/Refusing to use untrusted relocated state file/);

    // Symlinked browse.json refused
    fs.unlinkSync(cfg.stateFile);
    const attackerFile = path.join(tmpRoot, 'attacker.json');
    fs.writeFileSync(attackerFile, '{}');
    fs.symlinkSync(attackerFile, cfg.stateFile);
    expect(() => assertTrustedRelocatedStateFile(cfg)).toThrow(/Refusing to use untrusted relocated state file/);

    // assertSafeTempContainer fails closed when parent cannot be statted
    expect(() => assertSafeTempContainer(path.join(tmpRoot, 'nonexistent-parent', 'container'))).toThrow(
      /Refusing to use untrusted temp state directory/,
    );
  });

  test('browse-client ignores dead stale relocated state when local browse.json exists and ignores untrusted symlinked relocated state', () => {
    if (process.platform === 'win32') return;
    const localProj = path.join(fakeHome, 'projects', 'moved-out-of-cloud');
    fs.mkdirSync(path.join(localProj, '.gstack'), { recursive: true });
    fs.writeFileSync(
      path.join(localProj, '.gstack', 'browse.json'),
      JSON.stringify({ pid: process.pid, port: 51111, token: 'local-live-token' }),
      { mode: 0o600 },
    );

    // Plant a dead stale relocated browse.json for this project key
    const key = computeRelocatedProjectKey(localProj);
    const staleRelocDir = path.join(fakeStateRoot, 'browse-state', key);
    fs.mkdirSync(staleRelocDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(staleRelocDir, 'browse.json'),
      JSON.stringify({ pid: 99999999, port: 19999, token: 'dead-reloc-token' }),
      { mode: 0o600 },
    );

    const clientPath = path.resolve(import.meta.dir, '../src/browse-client.ts');
    const snippet = `
      import { resolveBrowseAuth } from ${JSON.stringify(clientPath)};
      console.log(JSON.stringify(resolveBrowseAuth()));
    `;
    const cleanEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: fakeHome,
      GSTACK_STATE_ROOT: fakeStateRoot,
    };
    delete cleanEnv.BROWSE_STATE_FILE;
    delete cleanEnv.GSTACK_PORT;
    delete cleanEnv.GSTACK_SKILL_TOKEN;
    delete cleanEnv.GSTACK_HOME;
    delete cleanEnv.GSTACK_STATE_DIR;
    delete cleanEnv.CLAUDE_PLUGIN_DATA;

    const r1 = Bun.spawnSync([process.execPath, ...bunIsolationArgs(), '-e', snippet], {
      cwd: localProj,
      env: cleanEnv,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    });
    expect(r1.exitCode).toBe(0);
    expect(JSON.parse(r1.stdout.toString().trim())).toEqual({
      port: 51111,
      token: 'local-live-token',
      source: 'state-file',
    });

    // Now replace relocated browse.json with a symlink to a live-PID attacker file -> MUST be ignored!
    fs.unlinkSync(path.join(staleRelocDir, 'browse.json'));
    const attackerFile = path.join(tmpRoot, 'attacker-live.json');
    fs.writeFileSync(attackerFile, JSON.stringify({ pid: process.pid, port: 6666, token: 'evil' }), { mode: 0o600 });
    fs.symlinkSync(attackerFile, path.join(staleRelocDir, 'browse.json'));

    const r2 = Bun.spawnSync([process.execPath, ...bunIsolationArgs(), '-e', snippet], {
      cwd: localProj,
      env: cleanEnv,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    });
    expect(r2.exitCode).toBe(0);
    expect(JSON.parse(r2.stdout.toString().trim())).toEqual({
      port: 51111,
      token: 'local-live-token',
      source: 'state-file',
    });
  });

  test('resolveChromiumProfile respects relocated stateDir via BROWSE_STATE_FILE + BROWSE_PROJECT_DIR handoff', () => {
    const cloudProject = path.join(fakeHome, 'OneDrive - Company', 'portal');
    const localStateDir = path.join(fakeStateRoot, 'browse-state', 'portal-1234567890ab');
    const stateFile = path.join(localStateDir, 'browse.json');
    const origState = process.env.BROWSE_STATE_FILE;
    const origProj = process.env.BROWSE_PROJECT_DIR;
    const origProfile = process.env.CHROMIUM_PROFILE;
    delete process.env.CHROMIUM_PROFILE;
    process.env.BROWSE_STATE_FILE = stateFile;
    process.env.BROWSE_PROJECT_DIR = cloudProject;
    try {
      const cfg = resolveConfig();
      expect(cfg.projectDir).toBe(cloudProject);
      expect(cfg.stateDir).toBe(localStateDir);
      expect(resolveChromiumProfile()).toBe(path.join(localStateDir, 'chromium-profile'));
    } finally {
      if (origState === undefined) delete process.env.BROWSE_STATE_FILE;
      else process.env.BROWSE_STATE_FILE = origState;
      if (origProj === undefined) delete process.env.BROWSE_PROJECT_DIR;
      else process.env.BROWSE_PROJECT_DIR = origProj;
      if (origProfile !== undefined) process.env.CHROMIUM_PROFILE = origProfile;
    }
  });
});
