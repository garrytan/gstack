/**
 * Keyless unit tests for macOS Spotlight hygiene:
 *   1. bin/gstack-spotlight-privacy + lib/spotlight-privacy.ts
 *   2. bin/gstack-doctor macOS-only spotlight row
 *   3. ./setup macOS-only non-blocking spotlight hint (zero sudo)
 *
 * Uses mocked mdfind, PlistBuddy, launchctl, killall, and uname scripts in an
 * isolated temp fixture so tests run deterministically at $0 on Linux & macOS.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  CLI_BIN_PATH,
  DEFAULT_SPOTLIGHT_PLIST,
  HOME_NOISE_DIRS,
  MDFIND_COUNT_QUERY,
  buildRevertCommand,
  checkProtectedPath,
  resolveBunInvocation,
  formatPlistBuddyValue,
  isCoveredByExclusion,
  parsePlistBuddyExclusions,
  toVolumeRelativePath,
} from '../lib/spotlight-privacy';
import { doctor, makeFixture, useDoctorCleanup, write as writeFixtureFile } from './helpers/doctor-fixture';

useDoctorCleanup();

const ROOT = path.resolve(import.meta.dir, '..');
const BIN_PATH = path.join(ROOT, 'bin', 'gstack-spotlight-privacy');
const LIB_PATH = path.join(ROOT, 'lib', 'spotlight-privacy.ts');
const DOCTOR_PATH = path.join(ROOT, 'bin', 'gstack-doctor');
const SETUP_PATH = path.join(ROOT, 'setup');

const FORBIDDEN_MDFIND_QUERY = 'kMDItemFSName == ' + '"*"';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockEnv {
  base: string;
  home: string;
  state: string;
  work: string;
  stubDir: string;
  plistPath: string;
  mdfindLog: string;
  plistBuddyLog: string;
  launchctlLog: string;
  killallLog: string;
  sudoLog: string;
  env: NodeJS.ProcessEnv;
}

function writeScript(filePath: string, lines: string[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, ['#!/usr/bin/env bash', ...lines].join('\n') + '\n', { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function makeMockEnv(opts: {
  osName?: string;
  initialExclusions?: string[] | null;
  appsCount?: number;
  dirCount?: number;
  launchctlFail?: boolean;
  plistUnreadable?: boolean;
} = {}): MockEnv {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-spotlight-'));
  tempDirs.push(base);

  const home = path.join(base, 'home');
  const state = path.join(base, 'state');
  const work = path.join(base, 'work');
  const stubDir = path.join(base, 'stubs');
  const plistPath = path.join(base, 'VolumeConfiguration.plist');
  const mdfindLog = path.join(base, 'mdfind.log');
  const plistBuddyLog = path.join(base, 'plistbuddy.log');
  const launchctlLog = path.join(base, 'launchctl.log');
  const killallLog = path.join(base, 'killall.log');
  const sudoLog = path.join(base, 'sudo.log');

  for (const d of [home, state, work, stubDir]) fs.mkdirSync(d, { recursive: true });

  const initialData =
    opts.initialExclusions === null
      ? { ConfigurationVolumeUUID: 'TEST-UUID' }
      : { ConfigurationVolumeUUID: 'TEST-UUID', Exclusions: opts.initialExclusions ?? [] };
  fs.writeFileSync(plistPath, JSON.stringify(initialData, null, 2) + '\n', { mode: 0o644 });

  writeScript(path.join(stubDir, 'uname'), [
    'if [ "$1" = "-s" ]; then',
    `  printf '%s\\n' "\${MOCK_UNAME:-${opts.osName ?? 'Darwin'}}"`,
    'else',
    '  /usr/bin/env uname "$@"',
    'fi',
  ]);

  const plistBuddyHelper = path.join(base, 'mock-plistbuddy.mjs');
  fs.writeFileSync(
    plistBuddyHelper,
    `import * as fs from 'node:fs';
const [cmd, file] = process.argv.slice(2);
let data;
try {
  data = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch {
  console.error('File Does Not Exist or Invalid Plist');
  process.exit(1);
}
if (cmd === 'Print') {
  console.log('Dict {');
  console.log('}');
  process.exit(0);
}
if (cmd === 'Print :Exclusions') {
  if (!Array.isArray(data.Exclusions)) { console.error('Print: Entry, ":Exclusions", Does Not Exist'); process.exit(1); }
  console.log('Array {');
  for (const e of data.Exclusions) console.log('    ' + e);
  console.log('}');
  process.exit(0);
}
if (cmd === 'Add :Exclusions array') {
  if (Array.isArray(data.Exclusions)) { console.error('Add: ":Exclusions" Entry Already Exists'); process.exit(1); }
  data.Exclusions = [];
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\\n');
  process.exit(0);
}
if (cmd.startsWith('Add :Exclusions: string ')) {
  if (!Array.isArray(data.Exclusions)) { console.error('Add: ":Exclusions" Does Not Exist'); process.exit(1); }
  const failAt = Number(process.env.MOCK_PLISTBUDDY_FAIL_ON_ADD_N || '0');
  if (failAt > 0) {
    const countFile = process.env.MOCK_PLISTBUDDY_ADD_COUNT_FILE;
    const prev = countFile && fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8').trim() || '0') : 0;
    const next = prev + 1;
    if (countFile) fs.writeFileSync(countFile, String(next));
    if (next === failAt) {
      console.error('Simulated partial PlistBuddy write failure on add #' + next);
      process.exit(1);
    }
  }
  let val = cmd.slice('Add :Exclusions: string '.length);
  if (val.startsWith('"') && val.endsWith('"')) {
    val = val.slice(1, -1).replace(/\\\\"/g, '"').replace(/\\\\\\\\/g, '\\\\');
  }
  data.Exclusions.push(val);
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\\n');
  process.exit(0);
}
console.error('Unsupported mock PlistBuddy command: ' + cmd);
process.exit(1);
`,
  );

  writeScript(path.join(stubDir, 'PlistBuddy'), [
    'printf "%s\\n" "$*" >> "$MOCK_PLISTBUDDY_LOG"',
    'if [ "${MOCK_PLIST_UNREADABLE:-0}" = "1" ]; then',
    '  echo "Permission denied" >&2',
    '  exit 1',
    'fi',
    'cmd=""',
    'file=""',
    'while [ $# -gt 0 ]; do',
    '  case "$1" in',
    '    -c) cmd="$2"; shift 2 ;;',
    '    *) file="$1"; shift ;;',
    '  esac',
    'done',
    `exec node "${plistBuddyHelper}" "$cmd" "$file"`,
  ]);

  const mdfindHelper = path.join(base, 'mock-mdfind.mjs');
  fs.writeFileSync(
    mdfindHelper,
    `import * as fs from 'node:fs';
const args = process.argv.slice(2);
const dirIdx = args.indexOf('-onlyin');
const dir = dirIdx >= 0 ? args[dirIdx + 1] : '';
const query = args[args.length - 1] || '';
if (query !== 'kMDItemFSName != ""') {
  console.error('BAD_QUERY: ' + query);
  process.exit(9);
}
if (dir === '/Applications' || dir === process.env.GSTACK_SPOTLIGHT_APPLICATIONS_DIR) {
  console.log(process.env.MOCK_APPS_COUNT ?? '142');
  process.exit(0);
}
let excluded = [];
try {
  const data = JSON.parse(fs.readFileSync(process.env.GSTACK_SPOTLIGHT_PLIST, 'utf8'));
  if (Array.isArray(data.Exclusions)) excluded = data.Exclusions;
} catch {}
const norm = (p) => p.replace(/^\\/System\\/Volumes\\/Data(?=\\/|$)/, '').replace(/\\/+$/, '') || '/';
const target = norm(dir);
const isExcl = excluded.some((e) => {
  const n = norm(e);
  return target === n || target.startsWith(n + '/');
});
console.log(isExcl ? '0' : (process.env.MOCK_DIR_COUNT ?? '12000'));
`,
  );

  writeScript(path.join(stubDir, 'mdfind'), [
    'printf "%s\\n" "$*" >> "$MOCK_MDFIND_LOG"',
    `exec node "${mdfindHelper}" "$@"`,
  ]);

  writeScript(path.join(stubDir, 'launchctl'), [
    'printf "%s\\n" "$*" >> "$MOCK_LAUNCHCTL_LOG"',
    'if [ "${MOCK_LAUNCHCTL_FAIL:-0}" = "1" ]; then',
    '  echo "launchctl failed" >&2',
    '  exit 1',
    'fi',
    'exit 0',
  ]);

  writeScript(path.join(stubDir, 'killall'), [
    'printf "%s\\n" "$*" >> "$MOCK_KILLALL_LOG"',
    'exit 0',
  ]);

  writeScript(path.join(stubDir, 'sudo'), [
    'printf "%s\\n" "$*" >> "$MOCK_SUDO_LOG"',
    'echo "sudo MUST NOT be invoked" >&2',
    'exit 99',
  ]);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    GSTACK_STATE_ROOT: state,
    GSTACK_SPOTLIGHT_PLIST: plistPath,
    GSTACK_SPOTLIGHT_PLISTBUDDY_BIN: path.join(stubDir, 'PlistBuddy'),
    GSTACK_SPOTLIGHT_UNAME_BIN: path.join(stubDir, 'uname'),
    GSTACK_SPOTLIGHT_MDFIND_BIN: path.join(stubDir, 'mdfind'),
    GSTACK_SPOTLIGHT_LAUNCHCTL_BIN: path.join(stubDir, 'launchctl'),
    GSTACK_SPOTLIGHT_KILLALL_BIN: path.join(stubDir, 'killall'),
    MOCK_UNAME: opts.osName ?? 'Darwin',
    MOCK_APPS_COUNT: String(opts.appsCount ?? 142),
    MOCK_DIR_COUNT: String(opts.dirCount ?? 12000),
    MOCK_LAUNCHCTL_FAIL: opts.launchctlFail ? '1' : '0',
    MOCK_PLIST_UNREADABLE: opts.plistUnreadable ? '1' : '0',
    MOCK_MDFIND_LOG: mdfindLog,
    MOCK_PLISTBUDDY_LOG: plistBuddyLog,
    MOCK_LAUNCHCTL_LOG: launchctlLog,
    MOCK_KILLALL_LOG: killallLog,
    MOCK_SUDO_LOG: sudoLog,
    PATH: `${stubDir}${path.delimiter}${process.env.PATH ?? ''}`,
  };
  delete env.GSTACK_HOME;
  delete env.GSTACK_STATE_DIR;
  delete env.GSTACK_SPOTLIGHT_EUID;

  return { base, home, state, work, stubDir, plistPath, mdfindLog, plistBuddyLog, launchctlLog, killallLog, sudoLog, env };
}

function runCli(args: string[], mock: MockEnv, extraEnv: Record<string, string | undefined> = {}, cwd?: string) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), BIN_PATH, ...args], {
    cwd: cwd ?? mock.work,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...mock.env, ...extraEnv },
  });
}

function readMockPlist(plistPath: string): { Exclusions?: string[]; [k: string]: unknown } {
  return JSON.parse(fs.readFileSync(plistPath, 'utf8'));
}

function extractSetupFn(src: string, name: string): string {
  const start = src.indexOf(`${name}() {`);
  const end = src.indexOf('\n}\n', start);
  if (start < 0 || end < 0) throw new Error(`Could not locate ${name}() in setup`);
  return src.slice(start, end + 2);
}

describe('Spotlight hygiene static contracts', () => {
  test('uses kMDItemFSName != "" everywhere and never uses wildcard equality', () => {
    const files = [BIN_PATH, LIB_PATH, DOCTOR_PATH, SETUP_PATH];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toContain(FORBIDDEN_MDFIND_QUERY);
    }
    expect(fs.readFileSync(LIB_PATH, 'utf8')).toContain(MDFIND_COUNT_QUERY);
    expect(fs.readFileSync(DOCTOR_PATH, 'utf8')).toContain(MDFIND_COUNT_QUERY);
    expect(fs.readFileSync(SETUP_PATH, 'utf8')).toContain(MDFIND_COUNT_QUERY);
  });

  test('doctor and setup scan the same home folders the CLI excludes', () => {
    const expected = [...HOME_NOISE_DIRS, '__STATE_ROOT__'];
    for (const [file, fn] of [[DOCTOR_PATH, 'check_spotlight'], [SETUP_PATH, '_macos_spotlight_hint']] as const) {
      const body = extractSetupFn(fs.readFileSync(file, 'utf8'), fn);
      const loops = [...body.matchAll(/for rel in ([^;]+);\s*do/g)].map((m) => m[1]!.trim().split(/\s+/));
      expect(loops, `${file} ${fn}`).toEqual([expected]);
    }
  });

  test('setup spotlight hint never invokes sudo', () => {
    const setupSrc = fs.readFileSync(SETUP_PATH, 'utf8');
    const hintFn = extractSetupFn(setupSrc, '_macos_spotlight_hint');
    expect(hintFn).not.toMatch(/\bsudo\b/);
    expect(hintFn).toContain(MDFIND_COUNT_QUERY);
    expect(hintFn).toContain('bin/gstack-spotlight-privacy --dry-run');
  });

  test('bin/gstack-spotlight-privacy carries isolated bun shebang', () => {
    const firstLine = fs.readFileSync(BIN_PATH, 'utf8').split('\n')[0];
    expect(firstLine).toBe('#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null');
  });
});

describe('lib/spotlight-privacy helpers', () => {
  test('normalizes /System/Volumes/Data prefix and quotes PlistBuddy strings with spaces', () => {
    expect(toVolumeRelativePath('/System/Volumes/Data/Users/alice/.cache/')).toBe('/Users/alice/.cache');
    expect(toVolumeRelativePath('/System/Volumes/Data')).toBe('/');
    expect(toVolumeRelativePath('/Users/alice/Library/Application Support/Cursor/Cache/')).toBe(
      '/Users/alice/Library/Application Support/Cursor/Cache',
    );
    expect(toVolumeRelativePath('/Users/alice/my\\cache')).toBe('/Users/alice/my\\cache');
    expect(buildRevertCommand('/tmp/bk.plist', DEFAULT_SPOTLIGHT_PLIST)).toBe(
      `sudo ${resolveBunInvocation()} --revert /tmp/bk.plist`,
    );
    expect(buildRevertCommand('/tmp/bk.plist', DEFAULT_SPOTLIGHT_PLIST, '/Users/my user/.bun/bin/bun')).toBe(
      `sudo '/Users/my user/.bun/bin/bun' --no-env-file --config=/dev/null --tsconfig-override=/dev/null ${CLI_BIN_PATH} --revert /tmp/bk.plist`,
    );
    expect(formatPlistBuddyValue('/Users/alice/.cache')).toBe('/Users/alice/.cache');
    expect(formatPlistBuddyValue('/Users/alice/Library/Application Support/Cursor/Cache')).toBe(
      '"/Users/alice/Library/Application Support/Cursor/Cache"',
    );
    expect(
      parsePlistBuddyExclusions(
        'Array {\n    /Users/alice/.bun\n    /Users/alice/Library/Application Support/Cursor/Cache\n}\n',
      ),
    ).toEqual(['/Users/alice/.bun', '/Users/alice/Library/Application Support/Cursor/Cache']);
  });

  test('a folder inside an excluded folder counts as excluded', () => {
    const existing = ['/users/alice/library/developer', '/users/alice/.bun'];
    expect(isCoveredByExclusion('/Users/alice/Library/Developer/Xcode/DerivedData', existing)).toBe(true);
    expect(isCoveredByExclusion('/Users/alice/.bun', existing)).toBe(true);
    expect(isCoveredByExclusion('/Users/alice/.bunx', existing)).toBe(false);
    expect(isCoveredByExclusion('/Users/alice/Library', existing)).toBe(false);
    expect(isCoveredByExclusion('/Users/alice/.cache', ['/'])).toBe(false);
  });

  test('protected-path guard blocks exact, ancestor, nested, case-variant, .app, and symlink paths', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-prot-'));
    tempDirs.push(base);
    const home = path.join(base, 'home');
    fs.mkdirSync(path.join(home, 'Documents', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(home, 'Dropbox'), { recursive: true });
    fs.mkdirSync(path.join(home, '.cache'), { recursive: true });
    const symlinkToDocs = path.join(home, 'sneaky-link');
    fs.symlinkSync(path.join(home, 'Documents'), symlinkToDocs);

    const blocked = [
      '/Applications',
      '/applications',
      '/System/Volumes/Data/Applications',
      '/System/Applications',
      path.join(home, 'Applications'),
      path.join(home, 'Desktop'),
      path.join(home, 'Documents'),
      path.join(home, 'DOCUMENTS'),
      path.join(home, 'Documents', 'sub'),
      path.join(home, 'Downloads'),
      path.join(home, 'Pictures'),
      path.join(home, 'Movies'),
      path.join(home, 'Music'),
      path.join(home, 'Dropbox'),
      path.join(home, 'Library', 'CloudStorage'),
      path.join(home, 'Library', 'CloudStorage', 'GoogleDrive'),
      path.join(home, 'Library'),
      home,
      '/',
      '/System/Volumes/Data',
      path.join(home, 'MyApps', 'Notes.app'),
      symlinkToDocs,
    ];
    for (const p of blocked) {
      expect(checkProtectedPath(p, home), `expected protected: ${p}`).not.toBeNull();
    }

    expect(checkProtectedPath(path.join(home, '.cache'), home)).toBeNull();
    expect(checkProtectedPath(path.join(home, 'Library', 'Developer'), home)).toBeNull();
    expect(checkProtectedPath(path.join(home, 'Library', 'Application Support', 'Cursor', 'Cache'), home)).toBeNull();
  });
});

describe('bin/gstack-spotlight-privacy CLI', () => {
  test('--help exits 0 and invalid flag combos exit 2', () => {
    const mock = makeMockEnv();
    const help = runCli(['--help'], mock);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--dry-run');
    expect(help.stdout).toContain('--apply');
    expect(help.stdout).toContain('--revert');

    expect(runCli(['--apply', '--revert'], mock).status).toBe(2);
    expect(runCli(['--dry-run', '--apply'], mock).status).toBe(2);
    expect(runCli(['--unknown-flag'], mock).status).toBe(2);
  });

  test('non-macOS exits 0 cleanly with zero mutations', () => {
    const mock = makeMockEnv({ osName: 'Linux', initialExclusions: ['/Users/existing'] });
    const before = fs.readFileSync(mock.plistPath, 'utf8');
    fs.mkdirSync(path.join(mock.home, '.cache'), { recursive: true });

    const r = runCli(['--apply', '--json'], mock);
    expect(r.status, r.stderr).toBe(0);
    const json = JSON.parse(r.stdout);
    expect(json.supported).toBe(false);
    expect(json.os).toBe('Linux');
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(before);
    expect(fs.existsSync(mock.plistBuddyLog)).toBe(false);
    expect(fs.existsSync(mock.launchctlLog)).toBe(false);
    expect(fs.existsSync(path.join(mock.state, 'backups'))).toBe(false);
  });

  test('--dry-run previews exclusions with mdfind != "" and makes zero writes', () => {
    const mock = makeMockEnv({ initialExclusions: ['/Users/custom-keep'] });
    const cacheDir = path.join(mock.home, '.cache');
    const appCacheDir = path.join(mock.home, 'Library', 'Application Support', 'Cursor', 'Cache');
    const repoDir = path.join(mock.work, 'sample-repo');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(appCacheDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'node_modules'), { recursive: true });

    const before = fs.readFileSync(mock.plistPath, 'utf8');
    const r = runCli(['--dry-run', '--json'], mock, {}, repoDir);
    expect(r.status, r.stderr).toBe(0);

    const json = JSON.parse(r.stdout);
    expect(json.mode).toBe('dry-run');
    expect(json.supported).toBe(true);
    expect(json.plistReadable).toBe(true);
    expect(json.existingExclusions).toEqual(['/Users/custom-keep']);
    expect(json.toAdd).toContain(fs.realpathSync(cacheDir));
    expect(json.toAdd).toContain(fs.realpathSync(appCacheDir));
    expect(json.toAdd).toContain(fs.realpathSync(path.join(repoDir, 'node_modules')));
    expect(json.backupPath).toBeNull();
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(mock.state, 'backups'))).toBe(false);
    expect(fs.existsSync(mock.launchctlLog)).toBe(false);

    const mdfindCalls = fs.readFileSync(mock.mdfindLog, 'utf8');
    expect(mdfindCalls).toContain(MDFIND_COUNT_QUERY);
    expect(mdfindCalls).not.toContain(FORBIDDEN_MDFIND_QUERY);
  });

  test('excludes Xcode build output and simulators, not all of ~/Library/Developer', () => {
    const mock = makeMockEnv({ initialExclusions: [] });
    const dev = path.join(mock.home, 'Library', 'Developer');
    for (const rel of ['Xcode/DerivedData', 'Xcode/Archives', 'Xcode/iOS DeviceSupport', 'CoreSimulator']) {
      fs.mkdirSync(path.join(dev, rel), { recursive: true });
    }
    const r = runCli(['--dry-run', '--json'], mock);
    expect(r.status, r.stderr).toBe(0);
    const toAdd: string[] = JSON.parse(r.stdout).toAdd;
    const realDev = fs.realpathSync(dev);
    expect(toAdd).toContain(path.join(realDev, 'Xcode', 'DerivedData'));
    expect(toAdd).toContain(path.join(realDev, 'CoreSimulator'));
    expect(toAdd).not.toContain(realDev);
    expect(toAdd.filter((p) => p.startsWith(`${realDev}/`) && !/\/(DerivedData|CoreSimulator)$/.test(p))).toEqual([]);
    expect(JSON.parse(r.stdout).archivesHiddenBy).toBeNull();
  });

  test('a Mac that already excludes all of ~/Library/Developer is not asked to add its subfolders', () => {
    const mock = makeMockEnv({ initialExclusions: [] });
    const dev = path.join(mock.home, 'Library', 'Developer');
    fs.mkdirSync(path.join(dev, 'Xcode', 'DerivedData'), { recursive: true });
    fs.mkdirSync(path.join(dev, 'CoreSimulator'), { recursive: true });
    const realDev = fs.realpathSync(dev);
    fs.writeFileSync(mock.plistPath, JSON.stringify({ ConfigurationVolumeUUID: 'TEST-UUID', Exclusions: [realDev] }));
    const r = runCli(['--dry-run', '--json'], mock);
    expect(r.status, r.stderr).toBe(0);
    const json = JSON.parse(r.stdout);
    expect(json.alreadyExcluded).toContain(path.join(realDev, 'Xcode', 'DerivedData'));
    expect(json.alreadyExcluded).toContain(path.join(realDev, 'CoreSimulator'));
    expect(json.toAdd.filter((p: string) => p.startsWith(realDev))).toEqual([]);
    expect(json.archivesHiddenBy).toBe(realDev);

    const preview = runCli(['--dry-run'], mock);
    expect(preview.stdout).toContain(`Note: ${realDev} is excluded, which also hides Xcode/Archives`);

    const apply = runCli(['--apply'], mock);
    expect(apply.status, apply.stdout + apply.stderr).toBe(0);
    expect(apply.stdout).toContain(`Note: ${realDev} is excluded, which also hides Xcode/Archives`);
    const after = readMockPlist(mock.plistPath).Exclusions ?? [];
    expect(after).toContain(realDev);
    expect(after.filter((p) => p.startsWith(`${realDev}/`))).toEqual([]);
  });

  test('--dry-run still succeeds when plist is unreadable without sudo', () => {
    const mock = makeMockEnv({ plistUnreadable: true });
    fs.mkdirSync(path.join(mock.home, '.bun'), { recursive: true });
    const r = runCli(['--dry-run', '--json'], mock);
    expect(r.status, r.stderr).toBe(0);
    const json = JSON.parse(r.stdout);
    expect(json.plistReadable).toBe(false);
    expect(json.toAdd).toContain(fs.realpathSync(path.join(mock.home, '.bun')));
  });

  test('strictly refuses protected paths via --extra and skips symlinked auto-candidates', () => {
    const mock = makeMockEnv({ initialExclusions: [] });
    fs.mkdirSync(path.join(mock.home, 'Documents'), { recursive: true });
    fs.mkdirSync(path.join(mock.home, 'Desktop'), { recursive: true });
    fs.mkdirSync(path.join(mock.home, 'Dropbox'), { recursive: true });
    fs.mkdirSync(path.join(mock.home, '.bun'), { recursive: true });
    fs.symlinkSync(path.join(mock.home, 'Documents'), path.join(mock.home, '.cache'));
    const before = fs.readFileSync(mock.plistPath, 'utf8');

    for (const protectedArg of [
      '/Applications',
      path.join(mock.home, 'Desktop'),
      path.join(mock.home, 'Documents'),
      path.join(mock.home, 'Downloads'),
      path.join(mock.home, 'Pictures'),
      path.join(mock.home, 'Movies'),
      path.join(mock.home, 'Music'),
      path.join(mock.home, 'Dropbox'),
      path.join(mock.home, 'Library', 'CloudStorage'),
    ]) {
      const r = runCli(['--apply', '--extra', protectedArg, '--json'], mock);
      expect(r.status, `expected refusal for ${protectedArg}`).toBe(2);
      const json = JSON.parse(r.stdout);
      expect(json.rejectedExtras.length).toBe(1);
      expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(before);
    }

    const dry = runCli(['--dry-run', '--json'], mock);
    expect(dry.status, dry.stderr).toBe(0);
    const dryJson = JSON.parse(dry.stdout);
    expect(dryJson.skippedProtected.some((s: { path: string }) => s.path.endsWith('.cache'))).toBe(true);
    expect(dryJson.toAdd).toContain(fs.realpathSync(path.join(mock.home, '.bun')));
    expect(dryJson.toAdd.some((p: string) => p.includes('Documents'))).toBe(false);
  });

  test('--apply refuses cleanly without mutation when unprivileged', () => {
    const mock = makeMockEnv({ initialExclusions: [] });
    fs.mkdirSync(path.join(mock.home, '.cache'), { recursive: true });
    const before = fs.readFileSync(mock.plistPath, 'utf8');

    const r = runCli(['--apply'], mock, { GSTACK_SPOTLIGHT_EUID: '501' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('sudo');
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(mock.state, 'backups'))).toBe(false);
  });

  test('--apply creates 0600 backup, preserves existing exclusions, is idempotent, verifies /Applications, and --revert restores', () => {
    const mock = makeMockEnv({ initialExclusions: ['/Users/existing-user-exclusion'] });
    const cacheDir = path.join(mock.home, '.cache');
    const appCacheDir = path.join(mock.home, 'Library', 'Application Support', 'Cursor', 'Cache');
    const extraDir = path.join(mock.base, 'custom-worktrees');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(appCacheDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    const originalBytes = fs.readFileSync(mock.plistPath, 'utf8');

    const first = runCli(['--apply', '--extra', extraDir], mock);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain('Backup (0600):');
    expect(first.stdout).toContain(`Revert: ${resolveBunInvocation()} --revert `);
    expect(first.stdout).toContain('searchable=true (142 items)');
    expect(first.stdout).toContain('report 0 indexed items');

    const backupDir = path.join(mock.state, 'backups', 'spotlight-privacy');
    const backups = fs.readdirSync(backupDir);
    expect(backups.length).toBe(1);
    const backupPath = path.join(backupDir, backups[0]!);
    expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(backupPath, 'utf8')).toBe(originalBytes);

    const afterFirst = readMockPlist(mock.plistPath);
    expect(afterFirst.Exclusions).toContain('/Users/existing-user-exclusion');
    expect(afterFirst.Exclusions).toContain(fs.realpathSync(cacheDir));
    expect(afterFirst.Exclusions).toContain(fs.realpathSync(appCacheDir));
    expect(afterFirst.Exclusions).toContain(fs.realpathSync(extraDir));
    expect(fs.existsSync(path.join(cacheDir, '.metadata_never_index'))).toBe(false);
    expect(fs.existsSync(`${cacheDir}.noindex`)).toBe(false);

    expect(fs.readFileSync(mock.launchctlLog, 'utf8')).toContain('kickstart -k system/com.apple.metadata.mds');

    const pbLogBeforeSecond = fs.readFileSync(mock.plistBuddyLog, 'utf8');
    const second = runCli(['--apply', '--extra', extraDir, '--json'], mock);
    expect(second.status, second.stderr).toBe(0);
    const secondJson = JSON.parse(second.stdout);
    expect(secondJson.added).toEqual([]);
    expect(secondJson.toAdd).toEqual([]);
    expect(secondJson.verification.applicationsSearchable).toBe(true);
    expect(readMockPlist(mock.plistPath).Exclusions).toEqual(afterFirst.Exclusions);
    const pbAddedSecond = fs.readFileSync(mock.plistBuddyLog, 'utf8').slice(pbLogBeforeSecond.length);
    expect(pbAddedSecond).not.toContain('Add :Exclusions');

    const revert = runCli(['--revert', backupPath], mock);
    expect(revert.status, revert.stdout + revert.stderr).toBe(0);
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(originalBytes);
    expect(revert.stdout).toContain('Restored Spotlight configuration');
  });

  test('--apply creates :Exclusions array if missing, falls back to killall mds, and supports --revert without path', () => {
    const mock = makeMockEnv({ initialExclusions: null, launchctlFail: true });
    fs.mkdirSync(path.join(mock.home, '.capy'), { recursive: true });
    const originalBytes = fs.readFileSync(mock.plistPath, 'utf8');

    const apply = runCli(['--apply', '--json'], mock);
    expect(apply.status, apply.stderr).toBe(0);
    const json = JSON.parse(apply.stdout);
    expect(json.mdsRestart).toEqual({ ok: true, method: 'killall' });
    expect(fs.readFileSync(mock.killallLog, 'utf8')).toContain('mds');
    expect(readMockPlist(mock.plistPath).Exclusions).toContain(fs.realpathSync(path.join(mock.home, '.capy')));

    const revert = runCli(['--revert', '--json'], mock);
    expect(revert.status, revert.stderr).toBe(0);
    expect(JSON.parse(revert.stdout).backupPath).toBe(json.backupPath);
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(originalBytes);
  });

  test('--apply fails loudly with revert command if /Applications loses searchability', () => {
    const mock = makeMockEnv({ initialExclusions: [], appsCount: 0 });
    fs.mkdirSync(path.join(mock.home, '.gstack'), { recursive: true });

    const r = runCli(['--apply'], mock, { GSTACK_SPOTLIGHT_VERIFY_DELAY_MS: '10', GSTACK_SPOTLIGHT_VERIFY_ATTEMPTS: '2' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('verification failed');
    expect(r.stdout).toContain('bin/gstack-spotlight-privacy --revert ');
  });

  test('--apply partial PlistBuddy failure reports backup + revert without restarting mds, and --revert restores', () => {
    const mock = makeMockEnv({ initialExclusions: ['/Users/keep-me'] });
    fs.mkdirSync(path.join(mock.home, '.bun'), { recursive: true });
    fs.mkdirSync(path.join(mock.home, '.cache'), { recursive: true });
    const originalBytes = fs.readFileSync(mock.plistPath, 'utf8');
    const addCountFile = path.join(mock.base, 'pb-add-count.txt');

    const failed = runCli(['--apply'], mock, {
      MOCK_PLISTBUDDY_FAIL_ON_ADD_N: '2',
      MOCK_PLISTBUDDY_ADD_COUNT_FILE: addCountFile,
    });
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain('Backup (0600):');
    expect(failed.stdout).toContain(`Revert: ${resolveBunInvocation()} --revert `);
    expect(fs.existsSync(mock.launchctlLog)).toBe(false);
    expect(fs.existsSync(mock.killallLog)).toBe(false);

    const restored = runCli(['--revert'], mock);
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(originalBytes);
  });

  test('--revert refuses corrupted non-plist backup without overwriting target plist', () => {
    const mock = makeMockEnv({ initialExclusions: ['/Users/keep-me'] });
    const originalBytes = fs.readFileSync(mock.plistPath, 'utf8');
    const badBackup = path.join(mock.base, 'corrupt.plist');
    fs.writeFileSync(badBackup, 'not a valid plist', { mode: 0o600 });

    const r = runCli(['--revert', badBackup], mock);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('not a readable plist');
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(originalBytes);
    expect(fs.existsSync(mock.launchctlLog)).toBe(false);
  });

  test('--apply under sudo with HOME=/var/root still refuses SUDO_USER protected folders and fails closed if user home unknown', () => {
    const mock = makeMockEnv({ initialExclusions: [] });
    const sudoHome = path.join(mock.base, 'real-user-home');
    fs.mkdirSync(path.join(sudoHome, 'Documents'), { recursive: true });
    const before = fs.readFileSync(mock.plistPath, 'utf8');

    // Case 1: HOME=/var/root with unresolvable SUDO_USER refuses to silently target /var/root
    const unresolved = runCli(['--apply', '--json'], mock, {
      HOME: '/var/root',
      SUDO_USER: 'nonexistent-sudo-user-xyz',
      GSTACK_SPOTLIGHT_EUID: '0',
    });
    expect(unresolved.status).toBe(1);
    expect(JSON.parse(unresolved.stdout).error).toContain('cannot determine target user home');
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(before);

    // Case 2: checkProtectedPath still protects /Users/<SUDO_USER>/Documents even when home is /var/root
    expect(
      checkProtectedPath('/Users/alice/Documents/secret', '/var/root', { SUDO_USER: 'alice' }),
    ).toContain('protected path');

    // Case 3: GSTACK_SPOTLIGHT_HOME resolves target user home and protects its Documents
    const blocked = runCli(['--apply', '--extra', path.join(sudoHome, 'Documents'), '--json'], mock, {
      HOME: '/var/root',
      GSTACK_SPOTLIGHT_HOME: sudoHome,
      GSTACK_SPOTLIGHT_EUID: '0',
    });
    expect(blocked.status).toBe(2);
    expect(JSON.parse(blocked.stdout).rejectedExtras[0].reason).toContain('protected path');
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(before);
  });

  test('--apply refuses symlinked backup directory and --revert refuses symlinked backup file', () => {
    const mock = makeMockEnv({ initialExclusions: [] });
    fs.mkdirSync(path.join(mock.home, '.cache'), { recursive: true });
    const victimDir = path.join(mock.base, 'victim');
    fs.mkdirSync(victimDir, { mode: 0o755 });
    fs.mkdirSync(path.join(mock.state, 'backups'), { recursive: true });
    fs.symlinkSync(victimDir, path.join(mock.state, 'backups', 'spotlight-privacy'));
    const before = fs.readFileSync(mock.plistPath, 'utf8');

    const applyRes = runCli(['--apply'], mock);
    expect(applyRes.status).toBe(1);
    expect(applyRes.stdout).toContain('symlink');
    expect(fs.statSync(victimDir).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(before);

    const realBackup = path.join(mock.base, 'real.plist');
    fs.writeFileSync(realBackup, before, { mode: 0o600 });
    const linkBackup = path.join(mock.base, 'link.plist');
    fs.symlinkSync(realBackup, linkBackup);
    const revRes = runCli(['--revert', linkBackup], mock);
    expect(revRes.status).toBe(1);
    expect(revRes.stdout).toContain('symlink');
  });

  test('printed sudo apply and revert commands invoke absolute Bun executable under restricted sudo PATH', () => {
    const mock = makeMockEnv({ initialExclusions: [] });
    fs.mkdirSync(path.join(mock.home, '.cache'), { recursive: true });

    const dry = runCli(['--dry-run'], mock);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(process.execPath);
    expect(dry.stdout).toContain('--no-env-file --config=/dev/null --tsconfig-override=/dev/null');
    expect(dry.stdout).toContain(`${resolveBunInvocation()} --apply`);

    const applied = runCli(['--apply'], mock);
    expect(applied.status, applied.stderr).toBe(0);
    const revertLine = applied.stdout.split('\n').find((l) => l.startsWith('Revert: '));
    expect(revertLine).toBeTruthy();
    expect(revertLine!).toContain(resolveBunInvocation());

    const helpCheck = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_BIN_PATH, '--help'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { PATH: '/usr/bin:/bin', HOME: mock.home },
    });
    expect(helpCheck.status, helpCheck.stderr).toBe(0);
    expect(helpCheck.stdout).toContain('gstack-spotlight-privacy — exclude high-noise dev & agent folders');
  });

  test('pathless --revert under sudo resolves caller default state root when HOME=/var/root and honors explicit GSTACK_STATE_ROOT', () => {
    const mock = makeMockEnv({ initialExclusions: [] });
    const callerHome = path.join(mock.base, 'caller-home');
    fs.mkdirSync(path.join(callerHome, '.cache'), { recursive: true });
    const callerStateRoot = path.join(callerHome, '.gstack');
    const originalPlist = fs.readFileSync(mock.plistPath, 'utf8');

    const applied = runCli(['--apply', '--json'], mock, {
      HOME: callerHome,
      GSTACK_STATE_ROOT: callerStateRoot,
    });
    expect(applied.status, applied.stderr).toBe(0);
    const applyJson = JSON.parse(applied.stdout);
    expect(applyJson.backupPath).toStartWith(path.join(callerStateRoot, 'backups', 'spotlight-privacy'));
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toContain('.cache');

    const sudoEnv: NodeJS.ProcessEnv = {
      ...mock.env,
      HOME: '/var/root',
      GSTACK_SPOTLIGHT_EUID: '0',
      GSTACK_SPOTLIGHT_HOME: callerHome,
    };
    delete sudoEnv.GSTACK_STATE_ROOT;
    delete sudoEnv.GSTACK_HOME;
    delete sudoEnv.GSTACK_STATE_DIR;
    const reverted = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_BIN_PATH, '--revert', '--json'], {
      cwd: mock.work,
      encoding: 'utf8',
      timeout: 20_000,
      env: sudoEnv,
    });
    expect(reverted.status, reverted.stderr || reverted.stdout).toBe(0);
    const revJson = JSON.parse(reverted.stdout);
    expect(revJson.backupPath).toBe(applyJson.backupPath);
    expect(fs.readFileSync(mock.plistPath, 'utf8')).toBe(originalPlist);

    // Explicit GSTACK_STATE_ROOT still takes precedence over resolved caller home
    const emptyState = path.join(mock.base, 'explicit-empty-state');
    const explicitRev = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_BIN_PATH, '--revert', '--json'], {
      cwd: mock.work,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...sudoEnv, GSTACK_STATE_ROOT: emptyState },
    });
    expect(explicitRev.status).toBe(1);
    expect(JSON.parse(explicitRev.stdout).error).toContain(path.join(emptyState, 'backups', 'spotlight-privacy'));

    // Unresolvable SUDO_USER with HOME=/var/root and no explicit state root errors clearly instead of checking /var/root/.gstack
    const badSudoEnv: NodeJS.ProcessEnv = { ...sudoEnv, SUDO_USER: 'nonexistent_gstack_sudo_user_xyz' };
    delete badSudoEnv.GSTACK_SPOTLIGHT_HOME;
    const badRev = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_BIN_PATH, '--revert', '--json'], {
      cwd: mock.work,
      encoding: 'utf8',
      timeout: 20_000,
      env: badSudoEnv,
    });
    expect(badRev.status).toBe(1);
    expect(JSON.parse(badRev.stdout).error).toContain('cannot determine target user home');
  });

  test('--dry-run prints absolute CLI path with HOME, GSTACK_STATE_ROOT, and --extra; refuses external /Volumes paths', () => {
    const mock = makeMockEnv({ initialExclusions: [] });
    const extraDir = path.join(mock.base, 'extra-noise');
    fs.mkdirSync(extraDir, { recursive: true });

    const dry = runCli(['--dry-run', '--extra', extraDir], mock);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`sudo env HOME=${mock.home} GSTACK_STATE_ROOT=${mock.state} ${resolveBunInvocation()} --apply --extra ${extraDir}`);

    const ext = runCli(['--dry-run', '--extra', '/Volumes/ExternalDrive/cache', '--json'], mock);
    expect(ext.status).toBe(2);
    expect(JSON.parse(ext.stdout).rejectedExtras[0].reason).toContain('external volume');
  });

  test('--apply retries mds restart when exclusions already exist but mdfind still reports indexed files', () => {
    const mock = makeMockEnv({ initialExclusions: [] });
    const cacheDir = path.join(mock.home, '.cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    // First apply to populate every discovered candidate (including state root & bun dir)
    const seed = runCli(['--apply', '--json'], mock);
    expect(seed.status, seed.stderr).toBe(0);
    fs.rmSync(mock.launchctlLog, { force: true });
    // Override mdfind to report > 0 on first call (pre-restart) and 0 on verification call (post-restart)
    const counterFile = path.join(mock.base, 'mdfind-retry-calls.txt');
    writeScript(path.join(mock.stubDir, 'mdfind'), [
      `c=0; [ -f "${counterFile}" ] && c=$(cat "${counterFile}"); c=$((c + 1)); echo "$c" > "${counterFile}"`,
      'for arg in "$@"; do if [ "$arg" = "/Applications" ]; then echo 142; exit 0; fi; done',
      'if [ "$c" -le 3 ]; then echo 500; else echo 0; fi',
    ]);

    const r = runCli(['--apply', '--json'], mock);
    expect(r.status, r.stderr).toBe(0);
    const json = JSON.parse(r.stdout);
    expect(json.added).toEqual([]);
    expect(json.mdsRestart).toEqual({ ok: true, method: 'launchctl' });
    expect(fs.readFileSync(mock.launchctlLog, 'utf8')).toContain('kickstart -k system/com.apple.metadata.mds');
  });
});

describe('bin/gstack-doctor macOS spotlight row', () => {
  function setupDoctorMdfind(f: ReturnType<typeof makeFixture>): string {
    fs.mkdirSync(path.join(f.home, '.cache'), { recursive: true });
    fs.mkdirSync(path.join(f.home, '.bun'), { recursive: true });
    const mdfindLog = path.join(f.base, 'doctor-mdfind.log');
    writeFixtureFile(
      path.join(f.stub, 'mdfind'),
      [
        '#!/usr/bin/env bash',
        'printf "%s\\n" "$*" >> "$DOCTOR_MDFIND_LOG"',
        'printf "%s\\n" "${MOCK_DOCTOR_MDFIND_COUNT:-0}"',
      ].join('\n') + '\n',
      0o755,
    );
    return mdfindLog;
  }

  test('emits warn row on macOS when indexed files exceed threshold', () => {
    const f = makeFixture();
    const mdfindLog = setupDoctorMdfind(f);
    const heavy = doctor(f, [], {
      GSTACK_DOCTOR_PLATFORM: 'darwin',
      DOCTOR_MDFIND_LOG: mdfindLog,
      MOCK_DOCTOR_MDFIND_COUNT: '35000',
    });
    expect(heavy.status, heavy.out).toBe(0);
    expect(heavy.row('spotlight').state).toBe('warn');
    expect(heavy.row('spotlight').detail).toContain('indexed files');
    expect(heavy.row('spotlight').fix).toContain('bin/gstack-spotlight-privacy --dry-run');
    expect(fs.readFileSync(mdfindLog, 'utf8')).toContain(MDFIND_COUNT_QUERY);
    expect(fs.readFileSync(mdfindLog, 'utf8')).not.toContain(FORBIDDEN_MDFIND_QUERY);
  });

  test('emits ok row on macOS when indexed files stay below threshold', () => {
    const f = makeFixture();
    const mdfindLog = setupDoctorMdfind(f);
    const low = doctor(f, [], {
      GSTACK_DOCTOR_PLATFORM: 'darwin',
      DOCTOR_MDFIND_LOG: mdfindLog,
      MOCK_DOCTOR_MDFIND_COUNT: '120',
    });
    expect(low.status, low.out).toBe(0);
    expect(low.row('spotlight').state).toBe('ok');
  });

  test('omits spotlight row on non-macOS platforms', () => {
    const f = makeFixture();
    const mdfindLog = setupDoctorMdfind(f);
    const nonMac = doctor(f, [], {
      GSTACK_DOCTOR_PLATFORM: 'posix',
      DOCTOR_MDFIND_LOG: mdfindLog,
      MOCK_DOCTOR_MDFIND_COUNT: '999999',
    });
    expect(nonMac.status, nonMac.out).toBe(0);
    expect(nonMac.out).not.toContain('spotlight');
  });

  test('bounded timeout prevents doctor from hanging when mdfind stalls', () => {
    const f = makeFixture();
    fs.mkdirSync(path.join(f.home, '.cache'), { recursive: true });
    writeFixtureFile(path.join(f.stub, 'mdfind'), '#!/usr/bin/env bash\nsleep 10\n', 0o755);

    const started = Date.now();
    const res = doctor(f, [], {
      GSTACK_DOCTOR_PLATFORM: 'darwin',
      GSTACK_SPOTLIGHT_TIMEOUT_S: '1',
      GSTACK_SPOTLIGHT_BUDGET_S: '2',
    });
    const elapsedMs = Date.now() - started;
    expect(res.status, res.out).toBe(0);
    expect(elapsedMs).toBeLessThan(8_000);
    expect(res.row('spotlight').state).toBe('ok');
    expect(res.row('spotlight').detail).toContain('timed out');
  });

  test('reports unreadable folders instead of claiming none found when mdfind fails', () => {
    const f = makeFixture();
    fs.mkdirSync(path.join(f.home, '.cache'), { recursive: true });
    writeFixtureFile(path.join(f.stub, 'mdfind'), '#!/usr/bin/env bash\nexit 2\n', 0o755);

    const res = doctor(f, [], { GSTACK_DOCTOR_PLATFORM: 'darwin' });
    expect(res.status, res.out).toBe(0);
    expect(res.row('spotlight').detail).toContain('unreadable');
    expect(res.row('spotlight').detail).not.toContain('no high-noise toolchain/agent folders found');
  });
});

describe('bin/gstack-doctor macOS screen row', () => {
  const display = (asleep: boolean) => `        LG HDR 4K:\n          Resolution: 3840 x 2160\n          Online: Yes\n${asleep ? '          Display Asleep: Yes\n' : ''}`;
  const screen = (locked: string, displays: string, platform = 'darwin') => {
    const f = makeFixture();
    writeFixtureFile(path.join(f.stub, 'mdfind'), '#!/usr/bin/env bash\necho 0\n', 0o755);
    writeFixtureFile(path.join(f.stub, 'ioreg'), `#!/usr/bin/env bash\n[ "$*" = "-n Root -d1" ] || exit 64\ncat <<'EOF'\n+-o Root  <class IORegistryEntry, id 0x100000100, retain 34>\n    {\n      "IOConsoleLocked" = ${locked}\n    }\nEOF\n`, 0o755);
    writeFixtureFile(path.join(f.stub, 'system_profiler'), `#!/usr/bin/env bash\n[ "$*" = "SPDisplaysDataType" ] || exit 64\ncat <<'EOF'\nGraphics/Displays:\n${displays}EOF\n`, 0o755);
    const res = doctor(f, [], { GSTACK_DOCTOR_PLATFORM: platform });
    expect(res.status, res.out).toBe(0);
    return res;
  };

  test.each([
    ['locked', 'Yes', display(false), 'warn', 'locked'],
    ['every display asleep', 'No', display(true) + display(true), 'warn', 'asleep'],
    ['one of two displays awake', 'No', display(true) + display(false), 'ok', 'unlocked and awake'],
    ['no display attached', 'No', '', 'ok', 'no display'],
    ['ioreg without the key', 'Maybe', display(false), 'ok', 'unknown'],
  ])('%s', (_name, locked, displays, state, detail) => {
    const row = screen(locked, displays).row('screen');
    expect(row.state).toBe(state);
    expect(row.detail).toContain(detail);
  });

  test('is absent off macOS', () => {
    expect(screen('Yes', display(true), 'posix').out).not.toContain('locked');
  });
});

describe('./setup macOS spotlight hint', () => {
  const setupSrc = fs.readFileSync(SETUP_PATH, 'utf8');
  const hintFn = extractSetupFn(setupSrc, '_macos_spotlight_hint');

  function runSetupHint(mock: MockEnv, opts: { quiet?: boolean; installDir?: string } = {}) {
    const script = [
      'set -e',
      `QUIET=${opts.quiet ? '1' : '0'}`,
      `INSTALL_GSTACK_DIR="${opts.installDir ?? '/opt/gstack'}"`,
      `SOURCE_GSTACK_DIR="${opts.installDir ?? '/opt/gstack'}"`,
      `_gstack_sr_root="${mock.state}"`,
      'log() { [ "$QUIET" -eq 1 ] || echo "$*"; }',
      hintFn,
      '_macos_spotlight_hint',
    ].join('\n');
    return spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      timeout: 15_000,
      env: mock.env,
    });
  }

  test('prints 1-line hint on macOS when heavy indexing detected and never calls sudo', () => {
    const mock = makeMockEnv({ osName: 'Darwin', dirCount: 60000 });
    fs.mkdirSync(path.join(mock.home, '.cache'), { recursive: true });

    const r = runSetupHint(mock);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.trim().split('\n').filter(Boolean);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain('bin/gstack-spotlight-privacy --dry-run');
    expect(fs.existsSync(mock.sudoLog)).toBe(false);
    expect(fs.readFileSync(mock.mdfindLog, 'utf8')).toContain(MDFIND_COUNT_QUERY);
  });

  test('stays quiet when indexing is low, when --quiet is set, or on non-macOS', () => {
    const lowMock = makeMockEnv({ osName: 'Darwin', dirCount: 500 });
    fs.mkdirSync(path.join(lowMock.home, '.cache'), { recursive: true });
    expect(runSetupHint(lowMock).stdout.trim()).toBe('');

    const quietMock = makeMockEnv({ osName: 'Darwin', dirCount: 80000 });
    fs.mkdirSync(path.join(quietMock.home, '.cache'), { recursive: true });
    expect(runSetupHint(quietMock, { quiet: true }).stdout.trim()).toBe('');

    const linuxMock = makeMockEnv({ osName: 'Linux', dirCount: 80000 });
    fs.mkdirSync(path.join(linuxMock.home, '.cache'), { recursive: true });
    expect(runSetupHint(linuxMock).stdout.trim()).toBe('');
    expect(fs.existsSync(linuxMock.mdfindLog)).toBe(false);
    expect(fs.existsSync(linuxMock.sudoLog)).toBe(false);
  });

  test('bounded timeout prevents setup spotlight hint from blocking when mdfind stalls', () => {
    const mock = makeMockEnv({ osName: 'Darwin' });
    fs.mkdirSync(path.join(mock.home, '.cache'), { recursive: true });
    writeScript(path.join(mock.stubDir, 'mdfind'), ['sleep 10']);

    const started = Date.now();
    const script = [
      'set -e',
      'QUIET=0',
      'INSTALL_GSTACK_DIR="/opt/gstack"',
      'SOURCE_GSTACK_DIR="/opt/gstack"',
      `_gstack_sr_root="${mock.state}"`,
      'log() { [ "$QUIET" -eq 1 ] || echo "$*"; }',
      hintFn,
      '_macos_spotlight_hint',
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...mock.env, GSTACK_SPOTLIGHT_TIMEOUT_S: '1', GSTACK_SPOTLIGHT_BUDGET_S: '2' },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(fs.existsSync(mock.sudoLog)).toBe(false);
  });
});
