/**
 * spotlight-privacy — idempotent macOS Spotlight exclusion manager for
 * high-noise developer toolchains, agent state, and build caches.
 *
 * Updates /System/Volumes/Data/.Spotlight-V100/VolumeConfiguration.plist
 * (:Exclusions) via /usr/libexec/PlistBuddy with 0600 backups under
 * $GSTACK_STATE_ROOT/backups/spotlight-privacy/ and zero .noindex renames or
 * .metadata_never_index marker files.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from './bun-isolation';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

export const MDFIND_COUNT_QUERY = 'kMDItemFSName != ""';
export const DEFAULT_SPOTLIGHT_PLIST = '/System/Volumes/Data/.Spotlight-V100/VolumeConfiguration.plist';
export const DEFAULT_PLISTBUDDY_BIN = '/usr/libexec/PlistBuddy';
export const DEFAULT_APPLICATIONS_DIR = '/Applications';
export const DEFAULT_MDFIND_TIMEOUT_MS = 5_000;
const PLISTBUDDY_TIMEOUT_MS = 10_000;
const MDS_RESTART_TIMEOUT_MS = 15_000;
const UNAME_TIMEOUT_MS = 5_000;
export const CLI_BIN_PATH = path.resolve(import.meta.dir, '..', 'bin', 'gstack-spotlight-privacy');

/**
 * bin/gstack-doctor (check_spotlight) and setup (_macos_spotlight_hint) repeat
 * this list. ~/Library/Developer is never listed whole: debuggers find the
 * symbols in its Xcode/Archives through Spotlight.
 */
export const HOME_NOISE_DIRS = [
  '.capy', '.gstack', '.gskills', '.bun', '.cache', '.npm',
  '.nvm', '.rustup', '.cargo', '.claude', '.codex',
  'Library/Developer/Xcode/DerivedData', 'Library/Developer/CoreSimulator',
] as const;

export const HOME_WORKTREE_DIRS = [
  '.worktrees', 'worktrees', '.claude-worktrees',
  'conductor/workspaces', '.conductor/workspaces', '.superset/worktrees',
] as const;

export const AI_APP_SUPPORT_CACHE_DIRS = [
  'Cursor/Cache', 'Cursor/CachedData', 'Cursor/Code Cache', 'Cursor/GPUCache',
  'Code/Cache', 'Code/CachedData', 'Code/Code Cache', 'Code/GPUCache',
  'Claude/Cache', 'Claude/Code Cache', 'Claude/GPUCache',
  'Windsurf/Cache', 'Windsurf/CachedData', 'Windsurf/Code Cache',
  'Capy/Cache', 'Capy/Code Cache',
] as const;

export const LIBRARY_CACHE_DIRS = [
  'Claude', 'Cursor', 'com.todesktop.230313mzl4w4u92', 'com.microsoft.VSCode',
  'com.anthropic.claudefordesktop', 'com.openai.codex', 'com.apple.dt.Xcode',
  'ms-playwright', 'Homebrew', 'pip', 'pnpm', 'yarn', 'go-build', 'node-gyp', 'typescript',
] as const;

export const REPO_BUILD_NOISE_DIRS = [
  'node_modules', '.next', '.nuxt', '.turbo', '.venv',
  'target', 'dist', 'build', '.gradle', 'Pods', 'DerivedData',
] as const;

export const PROTECTED_SYSTEM_DIRS = ['/Applications', '/System/Applications'] as const;

export const PROTECTED_HOME_REL_DIRS = [
  'Applications', 'Desktop', 'Documents', 'Downloads',
  'Pictures', 'Movies', 'Music', 'Dropbox', 'Library/CloudStorage',
] as const;

export type RunMode = 'dry-run' | 'apply' | 'revert';
export type CandidateCategory = 'home-noise' | 'app-cache' | 'worktree' | 'repo-build' | 'extra';

export interface ParsedArgs {
  mode: RunMode;
  json: boolean;
  help: boolean;
  extras: string[];
  revertPath: string | null;
  error: string | null;
}

export interface CandidateEntry {
  fsPath: string;
  plistPath: string;
  category: CandidateCategory;
  indexedCount: number | null;
}

export interface RejectedEntry {
  path: string;
  reason: string;
}

export interface VerificationResult {
  ok: boolean;
  applicationsDir: string;
  applicationsCount: number | null;
  applicationsSearchable: boolean;
  excludedChecks: Array<{ fsPath: string; plistPath: string; count: number | null; cleared: boolean }>;
}

export interface MdsRestartResult {
  ok: boolean;
  method: 'launchctl' | 'killall' | 'skipped' | 'none';
  error?: string;
}

export interface SpotlightReport {
  mode: RunMode;
  os: string;
  supported: boolean;
  plistPath: string;
  plistReadable: boolean;
  existingExclusions: string[];
  candidates: CandidateEntry[];
  alreadyExcluded: string[];
  toAdd: string[];
  added: string[];
  skippedProtected: RejectedEntry[];
  rejectedExtras: RejectedEntry[];
  totalIndexedBefore: number;
  backupPath: string | null;
  revertCommand: string | null;
  mdsRestart: MdsRestartResult | null;
  verification: VerificationResult | null;
  note: string | null;
  error: string | null;
}

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export const HELP = `gstack-spotlight-privacy — exclude high-noise dev & agent folders from macOS Spotlight

Usage:
  gstack-spotlight-privacy [--dry-run] [--extra <dir>]... [--json]
  gstack-spotlight-privacy --apply [--extra <dir>]... [--json]
  gstack-spotlight-privacy --revert [backup-path] [--json]
  gstack-spotlight-privacy --help

Options:
  --dry-run             Preview candidate exclusions and indexed counts (default; no writes)
  --apply               Back up VolumeConfiguration.plist (0600), add missing exclusions via
                        PlistBuddy, restart mds, and verify /Applications stays searchable
  --revert [path]       Restore the named backup (or latest backup) and restart mds
  --extra <dir>         Add an extra directory to exclude (repeatable; protected paths refused)
  --json                Print machine-readable JSON output
  -h, --help            Show this help and exit 0

Safety:
  - Uses PlistBuddy on VolumeConfiguration.plist only (zero .noindex renames or marker files).
  - Never excludes /Applications, ~/Applications, ~/Desktop, ~/Documents, ~/Downloads,
    ~/Pictures, ~/Movies, ~/Music, ~/Dropbox, ~/Library/CloudStorage, or .app bundles.
  - Backups are saved with mode 0600 under $GSTACK_STATE_ROOT/backups/spotlight-privacy/.
`;

function emptyReport(mode: RunMode, osName: string, supported: boolean, plistPath: string): SpotlightReport {
  return {
    mode, os: osName, supported, plistPath, plistReadable: false,
    existingExclusions: [], candidates: [], alreadyExcluded: [], toAdd: [], added: [],
    skippedProtected: [], rejectedExtras: [], totalIndexedBefore: 0,
    backupPath: null, revertCommand: null, mdsRestart: null, verification: null, note: null, error: null,
  };
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  let mode: RunMode | null = null;
  let json = false;
  let help = false;
  let revertPath: string | null = null;
  const extras: string[] = [];
  const fail = (error: string): ParsedArgs => ({ mode: mode ?? 'dry-run', json, help: false, extras, revertPath, error });

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--dry-run' || arg === '--apply') {
      const nextMode: RunMode = arg === '--apply' ? 'apply' : 'dry-run';
      if (mode && mode !== nextMode) return fail(`cannot combine ${arg} with --${mode}`);
      mode = nextMode;
    } else if (arg === '--revert' || arg.startsWith('--revert=')) {
      if (mode && mode !== 'revert') return fail(`cannot combine --revert with --${mode}`);
      mode = 'revert';
      if (arg.startsWith('--revert=')) {
        const val = arg.slice('--revert='.length);
        if (!val) return fail('--revert= requires a non-empty backup path');
        revertPath = val;
      } else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('-')) {
        revertPath = argv[++i]!;
      }
    } else if (arg === '--extra' || arg.startsWith('--extra=')) {
      const val = arg.startsWith('--extra=') ? arg.slice('--extra='.length) : argv[++i];
      if (!val || (!arg.startsWith('--extra=') && val.startsWith('-'))) {
        return fail(`${arg.startsWith('--extra=') ? '--extra=' : '--extra'} requires a directory path`);
      }
      extras.push(val);
    } else {
      return fail(`unknown argument: ${arg}`);
    }
  }
  return { mode: mode ?? 'dry-run', json, help, extras, revertPath, error: null };
}

export function toVolumeRelativePath(absPath: string): string {
  const normalized = path.posix.normalize(absPath);
  const stripped = normalized.replace(/^\/System\/Volumes\/Data(?=\/|$)/, '') || '/';
  return stripped.length > 1 ? stripped.replace(/\/+$/, '') : stripped;
}

export function isExternalVolumePath(resolvedPath: string): boolean {
  return /^\/Volumes(?:\/|$)/i.test(resolvedPath);
}

export function resolveDeepestRealpath(target: string): string {
  const abs = path.resolve(target);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function lookupUserHome(username: string): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(username)) return null;
  try {
    const passwd = fs.readFileSync('/etc/passwd', 'utf8');
    for (const line of passwd.split('\n')) {
      if (!line.startsWith(username + ':')) continue;
      const parts = line.split(':');
      if (parts.length >= 6 && parts[5]) return parts[5];
    }
  } catch { /* ignore */ }
  const macHome = path.posix.join('/Users', username);
  if (isExistingDir(macHome)) return macHome;
  return null;
}

export function resolveTargetHome(env: NodeJS.ProcessEnv): { home: string; error: string | null } {
  if (env.GSTACK_SPOTLIGHT_HOME) return { home: env.GSTACK_SPOTLIGHT_HOME, error: null };
  const rawHome = env.HOME || os.homedir();
  const rootHome = rawHome === '/var/root' || rawHome === '/root' || !rawHome;
  if (isEffectiveRoot(env) && env.SUDO_USER && env.SUDO_USER !== 'root' && rootHome) {
    const lookedUp = lookupUserHome(env.SUDO_USER);
    if (lookedUp) return { home: lookedUp, error: null };
    return { home: rawHome, error: `cannot determine target user home for SUDO_USER=${env.SUDO_USER} (HOME=${rawHome}); pass HOME=<user-home> or GSTACK_SPOTLIGHT_HOME=<user-home>` };
  }
  return { home: rawHome, error: null };
}

function buildProtectedRoots(home: string, env?: NodeJS.ProcessEnv): string[] {
  const roots = new Set<string>();
  const homes = new Set<string>([home]);
  const sudoUser = env?.SUDO_USER;
  if (sudoUser && sudoUser !== 'root' && /^[A-Za-z0-9._-]+$/.test(sudoUser)) {
    homes.add(path.posix.join('/Users', sudoUser));
    const lookedUp = lookupUserHome(sudoUser);
    if (lookedUp) homes.add(lookedUp);
  }
  const rawRoots: string[] = [...PROTECTED_SYSTEM_DIRS];
  for (const h of homes) {
    for (const rel of PROTECTED_HOME_REL_DIRS) rawRoots.push(path.join(h, rel));
  }
  for (const raw of rawRoots) {
    roots.add(toVolumeRelativePath(path.resolve(raw)));
    roots.add(toVolumeRelativePath(resolveDeepestRealpath(raw)));
  }
  return [...roots];
}

export function checkProtectedPath(candidatePath: string, home: string, env?: NodeJS.ProcessEnv): string | null {
  if (/[\r\n\0]/.test(candidatePath)) return 'path contains unsupported control characters';
  const lexical = toVolumeRelativePath(path.resolve(candidatePath));
  const resolved = toVolumeRelativePath(resolveDeepestRealpath(candidatePath));
  const forms = lexical === resolved ? [lexical] : [lexical, resolved];
  const protectedRoots = buildProtectedRoots(home, env);

  for (const form of forms) {
    if (/(?:^|\/)[^/]+\.app(?:\/|$)/i.test(form)) {
      return `protected personal application bundle (.app): ${form}`;
    }
    const lower = form.toLowerCase();
    for (const prot of protectedRoots) {
      const protLower = prot.toLowerCase();
      if (lower === protLower) return `matches protected path ${prot}`;
      if (lower === '/' || protLower.startsWith(`${lower}/`)) return `is an ancestor of protected path ${prot}`;
      if (lower.startsWith(`${protLower}/`)) return `is inside protected path ${prot}`;
    }
  }
  return null;
}

export function formatPlistBuddyValue(value: string): string {
  if (/[\s"'\\]/.test(value)) {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return value;
}

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

export function resolveBunInvocation(bunExec: string = process.execPath): string {
  const resolved = path.isAbsolute(bunExec) ? bunExec : path.resolve(bunExec);
  const isoFlags = bunIsolationArgs('darwin').map(shellQuote).join(' ');
  return `${shellQuote(resolved)} ${isoFlags} ${shellQuote(CLI_BIN_PATH)}`;
}

export function buildRevertCommand(
  backupPath: string,
  plistPath: string = DEFAULT_SPOTLIGHT_PLIST,
  bunExec: string = process.execPath,
): string {
  const prefix = plistPath === DEFAULT_SPOTLIGHT_PLIST ? 'sudo ' : '';
  return `${prefix}${resolveBunInvocation(bunExec)} --revert ${shellQuote(backupPath)}`;
}

function findExecutableOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // continue searching PATH
    }
  }
  return null;
}

function isEffectiveRoot(env: NodeJS.ProcessEnv): boolean {
  const explicitUid = env.GSTACK_SPOTLIGHT_EUID;
  if (explicitUid !== undefined && /^\d+$/.test(explicitUid)) return Number(explicitUid) === 0;
  return typeof process.geteuid === 'function' && process.geteuid() === 0;
}

export function detectUname(env: NodeJS.ProcessEnv = process.env): string {
  const unameBin = env.GSTACK_SPOTLIGHT_UNAME_BIN || (isEffectiveRoot(env) && fs.existsSync('/usr/bin/uname') ? '/usr/bin/uname' : 'uname');
  const r = spawnSync(unameBin, ['-s'], { encoding: 'utf8', timeout: UNAME_TIMEOUT_MS, env });
  if (r.status === 0 && typeof r.stdout === 'string' && r.stdout.trim()) return r.stdout.trim();
  return process.platform === 'darwin' ? 'Darwin' : process.platform;
}

function resolvePlistBuddyBin(env: NodeJS.ProcessEnv): string {
  if (env.GSTACK_SPOTLIGHT_PLISTBUDDY_BIN) return env.GSTACK_SPOTLIGHT_PLISTBUDDY_BIN;
  if (isEffectiveRoot(env)) return DEFAULT_PLISTBUDDY_BIN;
  return findExecutableOnPath('PlistBuddy', env) ?? DEFAULT_PLISTBUDDY_BIN;
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return n >= min && n <= max ? n : fallback;
}

export function countIndexedFiles(dir: string, env: NodeJS.ProcessEnv = process.env): number | null {
  const mdfindBin = env.GSTACK_SPOTLIGHT_MDFIND_BIN || (isEffectiveRoot(env) ? '/usr/bin/mdfind' : 'mdfind');
  const r = spawnSync(mdfindBin, ['-onlyin', dir, '-count', MDFIND_COUNT_QUERY], {
    encoding: 'utf8',
    timeout: boundedInt(env.GSTACK_SPOTLIGHT_MDFIND_TIMEOUT_MS, DEFAULT_MDFIND_TIMEOUT_MS, 200, 60_000),
    env,
  });
  if (r.status !== 0 || typeof r.stdout !== 'string') return null;
  const trimmed = r.stdout.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

export function parsePlistBuddyExclusions(output: string): string[] {
  const xmlMatches = [...output.matchAll(/<string>([^<]*)<\/string>/g)];
  if (xmlMatches.length > 0) return xmlMatches.map((m) => m[1]!.trim()).filter(Boolean);
  const entries: string[] = [];
  let inArray = false;
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!inArray) {
      if (trimmed.startsWith('Array {')) inArray = true;
      continue;
    }
    if (trimmed === '}') break;
    if (trimmed) entries.push(trimmed);
  }
  return entries;
}

export function readPlistExclusions(
  plistPath: string,
  plistBuddyBin: string,
  env: NodeJS.ProcessEnv,
): { ok: true; hasKey: boolean; exclusions: string[] } | { ok: false; error: string } {
  const r = spawnSync(plistBuddyBin, ['-c', 'Print :Exclusions', plistPath], {
    encoding: 'utf8',
    timeout: PLISTBUDDY_TIMEOUT_MS,
    env,
  });
  if (r.status === 0) return { ok: true, hasKey: true, exclusions: parsePlistBuddyExclusions(String(r.stdout ?? '')) };
  const detail = `${String(r.stderr ?? '')}\n${String(r.stdout ?? '')}`.trim();
  if (/does not exist/i.test(detail)) return { ok: true, hasKey: false, exclusions: [] };
  return { ok: false, error: detail || r.error?.message || `PlistBuddy exited ${r.status ?? 'null'}` };
}

function findGitRoot(cwd: string): string | null {
  let cur = path.resolve(cwd);
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function isExistingDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function expandTilde(input: string, home: string): string {
  if (input === '~') return home;
  return input.startsWith('~/') ? path.join(home, input.slice(2)) : input;
}

function collapseNestedCandidates(entries: CandidateEntry[]): CandidateEntry[] {
  const sorted = [...entries].sort((a, b) => a.plistPath.length - b.plistPath.length);
  const kept: CandidateEntry[] = [];
  for (const item of sorted) {
    if (!kept.some((p) => item.plistPath === p.plistPath || item.plistPath.startsWith(`${p.plistPath}/`))) {
      kept.push(item);
    }
  }
  return kept;
}

export function discoverCandidates(
  home: string,
  cwd: string,
  extras: readonly string[],
  env: NodeJS.ProcessEnv,
): { candidates: CandidateEntry[]; skippedProtected: RejectedEntry[]; rejectedExtras: RejectedEntry[] } {
  const raw: Array<{ fsPath: string; category: CandidateCategory; explicit: boolean }> = [];
  const stateRoot = resolveStateRoot(env);

  for (const rel of HOME_NOISE_DIRS) raw.push({ fsPath: path.join(home, rel), category: 'home-noise', explicit: false });
  if (stateRoot && path.isAbsolute(stateRoot)) raw.push({ fsPath: stateRoot, category: 'home-noise', explicit: false });
  for (const rel of HOME_WORKTREE_DIRS) raw.push({ fsPath: path.join(home, rel), category: 'worktree', explicit: false });
  for (const rel of AI_APP_SUPPORT_CACHE_DIRS) {
    raw.push({ fsPath: path.join(home, 'Library', 'Application Support', rel), category: 'app-cache', explicit: false });
  }
  for (const rel of LIBRARY_CACHE_DIRS) {
    raw.push({ fsPath: path.join(home, 'Library', 'Caches', rel), category: 'app-cache', explicit: false });
  }

  if (env.GSTACK_SPOTLIGHT_NO_CWD_SCAN !== '1') {
    const repoRoot = findGitRoot(cwd);
    const resolvedHome = toVolumeRelativePath(resolveDeepestRealpath(home));
    if (repoRoot) {
      const normRoot = toVolumeRelativePath(resolveDeepestRealpath(repoRoot));
      if (normRoot !== '/' && normRoot !== resolvedHome && checkProtectedPath(repoRoot, home, env) === null) {
        for (const rel of REPO_BUILD_NOISE_DIRS) {
          raw.push({ fsPath: path.join(repoRoot, rel), category: 'repo-build', explicit: false });
        }
      }
    }
  }

  for (const extra of extras) {
    raw.push({ fsPath: path.resolve(cwd, expandTilde(extra, home)), category: 'extra', explicit: true });
  }

  const skippedProtected: RejectedEntry[] = [];
  const rejectedExtras: RejectedEntry[] = [];
  const valid: CandidateEntry[] = [];

  for (const item of raw) {
    if (item.explicit) {
      const reason = checkProtectedPath(item.fsPath, home, env);
      if (reason) { rejectedExtras.push({ path: item.fsPath, reason }); continue; }
      if (isExternalVolumePath(resolveDeepestRealpath(item.fsPath))) {
        rejectedExtras.push({ path: item.fsPath, reason: 'path is on an external volume (/Volumes/...); only the startup Data volume plist is managed' });
        continue;
      }
      if (!isExistingDir(item.fsPath)) { rejectedExtras.push({ path: item.fsPath, reason: 'directory does not exist' }); continue; }
    } else {
      if (!isExistingDir(item.fsPath)) continue;
      const reason = checkProtectedPath(item.fsPath, home, env);
      if (reason) { skippedProtected.push({ path: item.fsPath, reason }); continue; }
    }
    const realFs = resolveDeepestRealpath(item.fsPath);
    if (isExternalVolumePath(realFs)) continue;
    valid.push({ fsPath: realFs, plistPath: toVolumeRelativePath(realFs), category: item.category, indexedCount: null });
  }

  return { candidates: collapseNestedCandidates(valid), skippedProtected, rejectedExtras };
}

function isExcluded(plistPath: string, exclusions: readonly string[]): boolean {
  const target = plistPath.toLowerCase();
  return exclusions.some((e) => {
    const root = toVolumeRelativePath(e).toLowerCase();
    return target === root || target.startsWith(root === '/' ? root : `${root}/`);
  });
}

/** gstack used to exclude ~/Library/Developer whole; only its owner takes that out again. */
function wholeDeveloperNote(home: string, exclusions: readonly string[]): string | null {
  const developer = toVolumeRelativePath(resolveDeepestRealpath(path.join(home, 'Library', 'Developer')));
  if (!exclusions.some((e) => toVolumeRelativePath(e).toLowerCase() === developer.toLowerCase())) return null;
  return `Note: ${developer} is excluded whole, so crash logs of apps you archived in Xcode may stay unreadable. To take it out: System Settings > Spotlight (or Siri & Spotlight) > Search Privacy, select it, click the minus button; then run this again to exclude only its two large folders.`;
}

function backupDirFor(env: NodeJS.ProcessEnv): string {
  return path.join(resolveStateRoot(env), 'backups', 'spotlight-privacy');
}

function assertNoSymlinkDir(targetDir: string): void {
  let st: fs.Stats;
  try { st = fs.lstatSync(targetDir); } catch { return; }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`refusing to use symlink or non-directory for Spotlight backups: ${targetDir}`);
  }
}

function chownCreatedDirs(firstCreated: string | undefined, leafDir: string, env: NodeJS.ProcessEnv): void {
  if (!firstCreated || typeof process.geteuid !== 'function' || process.geteuid() !== 0) return;
  const uid = env.SUDO_UID && /^\d+$/.test(env.SUDO_UID) ? Number(env.SUDO_UID) : null;
  const gid = env.SUDO_GID && /^\d+$/.test(env.SUDO_GID) ? Number(env.SUDO_GID) : null;
  if (uid === null || gid === null) return;
  const start = path.resolve(firstCreated);
  const dirs: string[] = [];
  for (let cur = path.resolve(leafDir); ; cur = path.dirname(cur)) {
    dirs.push(cur);
    if (cur === start || path.dirname(cur) === cur) break;
  }
  for (const d of dirs.reverse()) {
    try {
      const st = fs.lstatSync(d);
      if (!st.isSymbolicLink() && st.isDirectory()) fs.chownSync(d, uid, gid);
    } catch { /* best effort */ }
  }
}

export function savePlistBackup(plistPath: string, env: NodeJS.ProcessEnv): string {
  const stateRoot = resolveStateRoot(env);
  const dir = backupDirFor(env);
  for (const check of [stateRoot, path.dirname(dir), dir]) assertNoSymlinkDir(check);
  const firstCreated = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNoSymlinkDir(dir);
  fs.chmodSync(dir, 0o700);
  chownCreatedDirs(firstCreated, dir, env);
  const bytes = fs.readFileSync(plistPath);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\.(\d{3})Z$/, '-$1');
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  for (let seq = 0; seq < 1000; seq += 1) {
    const backupPath = path.join(dir, `VolumeConfiguration-${stamp}-${String(seq).padStart(3, '0')}.plist`);
    let fd: number;
    try { fd = fs.openSync(backupPath, openFlags, 0o600); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
    try { fs.writeFileSync(fd, bytes); fs.fchmodSync(fd, 0o600); } finally { fs.closeSync(fd); }
    return backupPath;
  }
  throw new Error(`unable to allocate unique backup filename under ${dir}`);
}

export function findLatestBackup(env: NodeJS.ProcessEnv): string | null {
  const dir = backupDirFor(env);
  if (!isExistingDir(dir)) return null;
  try {
    const files = fs.readdirSync(dir).filter((f) => /^VolumeConfiguration-.*\.plist$/.test(f)).sort();
    return files.length > 0 ? path.join(dir, files[files.length - 1]!) : null;
  } catch {
    return null;
  }
}

function checkWritePrivilege(plistPath: string, env: NodeJS.ProcessEnv, allowMissingTarget = false): string | null {
  const explicitUid = env.GSTACK_SPOTLIGHT_EUID;
  if (plistPath === DEFAULT_SPOTLIGHT_PLIST || explicitUid !== undefined) {
    const uid =
      explicitUid !== undefined && /^\d+$/.test(explicitUid)
        ? Number(explicitUid)
        : typeof process.geteuid === 'function' ? process.geteuid() : null;
    if (uid !== 0) {
      return `root privileges required to modify ${plistPath} and restart Spotlight (mds). Re-run with sudo.`;
    }
  }
  if (!fs.existsSync(plistPath)) {
    if (!allowMissingTarget) return `Spotlight configuration plist not found at ${plistPath}`;
    try {
      fs.accessSync(path.dirname(plistPath), fs.constants.W_OK);
      return null;
    } catch {
      return `cannot write into ${path.dirname(plistPath)}. Re-run with sudo.`;
    }
  }
  try {
    fs.accessSync(plistPath, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return `cannot read/write ${plistPath}. Re-run with sudo.`;
  }
  return null;
}

export function restartMds(env: NodeJS.ProcessEnv): MdsRestartResult {
  const root = isEffectiveRoot(env);
  const launchctlBin = env.GSTACK_SPOTLIGHT_LAUNCHCTL_BIN || (root ? '/bin/launchctl' : 'launchctl');
  const kick = spawnSync(launchctlBin, ['kickstart', '-k', 'system/com.apple.metadata.mds'], {
    encoding: 'utf8', timeout: MDS_RESTART_TIMEOUT_MS, env,
  });
  if (kick.status === 0) return { ok: true, method: 'launchctl' };
  const killallBin = env.GSTACK_SPOTLIGHT_KILLALL_BIN || (root ? '/usr/bin/killall' : 'killall');
  const fallback = spawnSync(killallBin, ['mds'], {
    encoding: 'utf8', timeout: MDS_RESTART_TIMEOUT_MS, env,
  });
  if (fallback.status === 0) return { ok: true, method: 'killall' };
  const detail = [kick.stderr, fallback.stderr, kick.error?.message, fallback.error?.message]
    .map((s) => String(s ?? '').trim()).filter(Boolean).join('; ');
  return { ok: false, method: 'none', error: detail || 'failed to restart mds' };
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function verifyPostApply(checked: CandidateEntry[], env: NodeJS.ProcessEnv): VerificationResult {
  const applicationsDir = env.GSTACK_SPOTLIGHT_APPLICATIONS_DIR || DEFAULT_APPLICATIONS_DIR;
  const maxAttempts = boundedInt(env.GSTACK_SPOTLIGHT_VERIFY_ATTEMPTS, 3, 1, 10);
  const retryDelayMs = boundedInt(env.GSTACK_SPOTLIGHT_VERIFY_DELAY_MS, 500, 0, 5_000);
  let applicationsCount = countIndexedFiles(applicationsDir, env);
  for (let attempt = 1; attempt < maxAttempts && (applicationsCount === null || applicationsCount <= 0); attempt += 1) {
    sleepSyncMs(retryDelayMs);
    applicationsCount = countIndexedFiles(applicationsDir, env);
  }
  const applicationsSearchable = applicationsCount !== null && applicationsCount > 0;
  const excludedChecks = checked.map((entry) => {
    const count = countIndexedFiles(entry.fsPath, env);
    return { fsPath: entry.fsPath, plistPath: entry.plistPath, count, cleared: count === 0 };
  });
  return {
    ok: applicationsSearchable && excludedChecks.every((c) => c.cleared),
    applicationsDir, applicationsCount, applicationsSearchable, excludedChecks,
  };
}

function addExclusionsWithPlistBuddy(
  plistPath: string,
  plistBuddyBin: string,
  hasKey: boolean,
  pathsToAdd: string[],
  home: string,
  env: NodeJS.ProcessEnv,
): string | null {
  if (!hasKey) {
    const create = spawnSync(plistBuddyBin, ['-c', 'Add :Exclusions array', plistPath], {
      encoding: 'utf8', timeout: PLISTBUDDY_TIMEOUT_MS, env,
    });
    if (create.status !== 0) {
      return `PlistBuddy failed creating :Exclusions array: ${String(create.stderr || create.stdout || '').trim()}`;
    }
  }
  for (const entry of pathsToAdd) {
    const guard = checkProtectedPath(entry, home, env);
    if (guard) return `refused to write protected path to plist: ${entry} (${guard})`;
    const res = spawnSync(plistBuddyBin, ['-c', `Add :Exclusions: string ${formatPlistBuddyValue(entry)}`, plistPath], {
      encoding: 'utf8', timeout: PLISTBUDDY_TIMEOUT_MS, env,
    });
    if (res.status !== 0) {
      return `PlistBuddy failed adding ${entry}: ${String(res.stderr || res.stdout || '').trim()}`;
    }
  }
  return null;
}

function formatTextReport(report: SpotlightReport, env: NodeJS.ProcessEnv, targetHome = '', extras: readonly string[] = []): string {
  const lines: string[] = [];
  if (!report.supported) return `gstack-spotlight-privacy: macOS only (detected ${report.os}); no changes made.\n`;
  if (report.mode === 'revert') {
    if (report.error) return `gstack-spotlight-privacy --revert failed: ${report.error}\n`;
    lines.push(`Restored Spotlight configuration from ${report.backupPath} -> ${report.plistPath}`);
    if (report.mdsRestart) lines.push(`Spotlight mds restart: ok (${report.mdsRestart.method})`);
    return `${lines.join('\n')}\n`;
  }
  for (const r of report.rejectedExtras) lines.push(`Refused --extra ${r.path}: ${r.reason}`);
  if (report.error) {
    lines.push(`Error: ${report.error}`);
    if (report.backupPath && report.revertCommand) {
      lines.push(`Backup (0600): ${report.backupPath}`, `Revert: ${report.revertCommand}`);
    }
    return `${lines.join('\n')}\n`;
  }
  if (report.mode === 'dry-run') {
    lines.push('gstack-spotlight-privacy --dry-run (preview only; no changes made)');
    lines.push(`Target plist: ${report.plistPath}${report.plistReadable ? '' : ' (unreadable without sudo; showing all candidates)'}`);
    lines.push(`Candidates found: ${report.candidates.length} (${report.totalIndexedBefore.toLocaleString('en-US')} indexed files)`);
    for (const c of report.candidates) {
      const countText = c.indexedCount === null ? 'count unavailable' : `${c.indexedCount.toLocaleString('en-US')} indexed`;
      const tag = report.alreadyExcluded.includes(c.plistPath) ? 'already excluded' : 'would add';
      lines.push(`  [${tag}] ${c.plistPath} (${countText})`);
    }
    if (report.skippedProtected.length > 0) {
      lines.push(`Skipped protected paths: ${report.skippedProtected.map((s) => `${s.path} (${s.reason})`).join(', ')}`);
    }
    const extraFlags = extras.map((e) => ` --extra ${shellQuote(e)}`).join('');
    const homeArg = targetHome ? `HOME=${shellQuote(targetHome)} ` : '';
    const stateEnv = targetHome ? { ...env, HOME: targetHome } : env;
    lines.push(report.toAdd.length > 0
      ? `To apply ${report.toAdd.length} exclusion(s): sudo env ${homeArg}GSTACK_STATE_ROOT=${shellQuote(resolveStateRoot(stateEnv))} ${resolveBunInvocation()} --apply${extraFlags}`
      : 'All detected high-noise folders are already excluded.');
    if (report.note) lines.push(report.note);
    return `${lines.join('\n')}\n`;
  }
  lines.push('gstack-spotlight-privacy --apply');
  if (report.added.length === 0) {
    lines.push(`Already up to date: ${report.alreadyExcluded.length} exclusion(s) present; 0 added.`);
  } else {
    lines.push(`Added ${report.added.length} Spotlight exclusion(s) via PlistBuddy:`);
    for (const p of report.added) lines.push(`  + ${p}`);
  }
  if (report.mdsRestart) lines.push(`Spotlight mds restart: ok (${report.mdsRestart.method})`);
  if (report.verification) {
    lines.push(`Verification: ${report.verification.applicationsDir} searchable=${report.verification.applicationsSearchable} (${report.verification.applicationsCount ?? 'unknown'} items)`);
    const remaining = report.verification.excludedChecks.filter((c) => !c.cleared);
    if (remaining.length === 0) {
      lines.push(`Verification: all ${report.verification.excludedChecks.length} excluded folder(s) report 0 indexed items.`);
    } else {
      for (const r of remaining) {
        lines.push(`Verification warning: ${r.plistPath} still reports ${r.count ?? 'unknown'} indexed items (mds may still be flushing).`);
      }
    }
  }
  if (report.backupPath && report.revertCommand) {
    lines.push(`Backup (0600): ${report.backupPath}`, `Revert: ${report.revertCommand}`);
  }
  if (report.note) lines.push(report.note);
  return `${lines.join('\n')}\n`;
}

function resolveStateEnvForSudo(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; error: string | null } {
  const explicitOverride =
    resolveStateRoot({ ...env, HOME: '/__gstack_probe_a__' }) ===
    resolveStateRoot({ ...env, HOME: '/__gstack_probe_b__' });
  if (explicitOverride) return { env, error: null };
  const resolvedHome = resolveTargetHome(env);
  if (resolvedHome.error) return { env, error: resolvedHome.error };
  if (resolvedHome.home && resolvedHome.home !== env.HOME) {
    return { env: { ...env, HOME: resolvedHome.home }, error: null };
  }
  return { env, error: null };
}

function runRevert(parsed: ParsedArgs, osName: string, plistPath: string, env: NodeJS.ProcessEnv): { exitCode: number; report: SpotlightReport } {
  const report = emptyReport('revert', osName, true, plistPath);
  let backupEnv = env;
  if (!parsed.revertPath) {
    const stateRes = resolveStateEnvForSudo(env);
    if (stateRes.error) {
      report.error = stateRes.error;
      return { exitCode: 1, report };
    }
    backupEnv = stateRes.env;
  }
  const targetBackup = parsed.revertPath ?? findLatestBackup(backupEnv);
  if (!targetBackup) {
    report.error = `no Spotlight backups found under ${backupDirFor(backupEnv)}`;
    return { exitCode: 1, report };
  }
  const absBackup = path.resolve(targetBackup);
  let backupStat: fs.Stats;
  try { backupStat = fs.lstatSync(absBackup); } catch {
    report.error = `backup file not found: ${absBackup}`;
    return { exitCode: 1, report };
  }
  if (backupStat.isSymbolicLink() || !backupStat.isFile()) {
    report.error = `refusing non-regular or symlinked backup file: ${absBackup}`;
    return { exitCode: 1, report };
  }
  if (isEffectiveRoot(env) && (backupStat.mode & 0o022) !== 0) {
    report.error = `refusing group/world-writable backup file under root: ${absBackup}`;
    return { exitCode: 1, report };
  }
  report.backupPath = absBackup;
  report.revertCommand = buildRevertCommand(absBackup, plistPath);

  const privErr = checkWritePrivilege(plistPath, env, true);
  if (privErr) { report.error = privErr; return { exitCode: 1, report }; }

  const plistBuddyBin = resolvePlistBuddyBin(env);
  const validate = spawnSync(plistBuddyBin, ['-c', 'Print', absBackup], {
    encoding: 'utf8', timeout: PLISTBUDDY_TIMEOUT_MS, env,
  });
  if (validate.status !== 0) {
    report.error = `backup file is not a readable plist (${absBackup}): ${String(validate.stderr || validate.stdout || '').trim()}`;
    return { exitCode: 1, report };
  }

  try {
    fs.copyFileSync(absBackup, plistPath);
  } catch (err) {
    report.error = `failed to restore ${absBackup} -> ${plistPath}: ${(err as Error).message}`;
    return { exitCode: 1, report };
  }
  report.mdsRestart = restartMds(env);
  if (!report.mdsRestart.ok) {
    report.error = `restored backup, but failed to restart mds: ${report.mdsRestart.error ?? 'unknown error'}`;
    return { exitCode: 1, report };
  }
  return { exitCode: 0, report };
}

function applyExclusions(
  report: SpotlightReport,
  plistBuddyBin: string,
  hasExclusionsKey: boolean,
  home: string,
  env: NodeJS.ProcessEnv,
): number {
  if (report.toAdd.length === 0) {
    const latest = findLatestBackup(env);
    report.backupPath = latest;
    report.revertCommand = latest ? buildRevertCommand(latest, report.plistPath) : null;
    const stillIndexed = report.candidates.some((c) => c.indexedCount !== null && c.indexedCount > 0);
    if (stillIndexed) {
      report.mdsRestart = restartMds(env);
      if (!report.mdsRestart.ok) {
        report.error = `exclusions already present, but failed to restart mds: ${report.mdsRestart.error ?? 'unknown error'}`;
        return 1;
      }
    } else {
      report.mdsRestart = { ok: true, method: 'skipped' };
    }
    report.verification = verifyPostApply(report.candidates, env);
    if (!report.verification.applicationsSearchable) {
      report.error = `verification failed: ${report.verification.applicationsDir} returned ${report.verification.applicationsCount ?? 'no'} indexed items`;
      return 1;
    }
    return 0;
  }

  let backupPath: string;
  try { backupPath = savePlistBackup(report.plistPath, env); } catch (err) {
    report.error = (err as Error).message;
    return 1;
  }
  report.backupPath = backupPath;
  report.revertCommand = buildRevertCommand(backupPath, report.plistPath);

  const addErr = addExclusionsWithPlistBuddy(report.plistPath, plistBuddyBin, hasExclusionsKey, report.toAdd, home, env);
  if (addErr) { report.error = addErr; return 1; }
  report.added = [...report.toAdd];

  report.mdsRestart = restartMds(env);
  if (!report.mdsRestart.ok) {
    report.error = `exclusions written, but failed to restart mds: ${report.mdsRestart.error ?? 'unknown error'}`;
    return 1;
  }

  const addedSet = new Set(report.added);
  report.verification = verifyPostApply(report.candidates.filter((c) => addedSet.has(c.plistPath)), env);
  if (!report.verification.applicationsSearchable) {
    report.error = `verification failed: ${report.verification.applicationsDir} returned ${report.verification.applicationsCount ?? 'no'} indexed items; revert immediately with: ${report.revertCommand}`;
    return 1;
  }
  return 0;
}

export function runSpotlightPrivacy(argv: readonly string[], options: RunOptions = {}): { exitCode: number; report: SpotlightReport | null } {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const out = options.stdout ?? ((s: string) => process.stdout.write(s));
  const errOut = options.stderr ?? ((s: string) => process.stderr.write(s));
  const parsed = parseArgs(argv);
  let targetHome = '';
  const finish = (report: SpotlightReport, exitCode: number) => {
    out(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatTextReport(report, env, targetHome, parsed.extras));
    return { exitCode, report };
  };

  if (parsed.help) { out(HELP); return { exitCode: 0, report: null }; }
  if (parsed.error) { errOut(`gstack-spotlight-privacy: ${parsed.error}\n`); return { exitCode: 2, report: null }; }

  const osName = detectUname(env);
  const plistPath = env.GSTACK_SPOTLIGHT_PLIST || DEFAULT_SPOTLIGHT_PLIST;
  if (osName !== 'Darwin') return finish(emptyReport(parsed.mode, osName, false, plistPath), 0);
  if (parsed.mode === 'revert') {
    const res = runRevert(parsed, osName, plistPath, env);
    return finish(res.report, res.exitCode);
  }

  const resolvedHome = resolveTargetHome(env);
  targetHome = resolvedHome.home;
  if (resolvedHome.error) {
    const errReport = emptyReport(parsed.mode, osName, true, plistPath);
    errReport.error = resolvedHome.error;
    return finish(errReport, 1);
  }
  const home = targetHome;
  const { candidates, skippedProtected, rejectedExtras } = discoverCandidates(home, cwd, parsed.extras, env);
  const report = emptyReport(parsed.mode, osName, true, plistPath);
  report.candidates = candidates;
  report.skippedProtected = skippedProtected;
  report.rejectedExtras = rejectedExtras;

  if (rejectedExtras.length > 0) {
    report.error = `refused ${rejectedExtras.length} invalid or protected --extra path(s)`;
    return finish(report, 2);
  }

  const plistBuddyBin = resolvePlistBuddyBin(env);
  if (parsed.mode === 'apply') {
    const privErr = checkWritePrivilege(plistPath, env, false);
    if (privErr) { report.error = privErr; return finish(report, 1); }
  }

  const readRes = readPlistExclusions(plistPath, plistBuddyBin, env);
  let hasExclusionsKey = false;
  if (readRes.ok) {
    report.plistReadable = true;
    hasExclusionsKey = readRes.hasKey;
    report.existingExclusions = readRes.exclusions;
  } else if (parsed.mode === 'apply') {
    report.error = `failed reading ${plistPath}: ${readRes.error}`;
    return finish(report, 1);
  }

  report.note = wholeDeveloperNote(home, report.existingExclusions);
  for (const c of report.candidates) {
    c.indexedCount = countIndexedFiles(c.fsPath, env);
    if (c.indexedCount !== null) report.totalIndexedBefore += c.indexedCount;
    if (isExcluded(c.plistPath, report.existingExclusions)) report.alreadyExcluded.push(c.plistPath);
    else report.toAdd.push(c.plistPath);
  }

  if (parsed.mode === 'dry-run') return finish(report, 0);
  const applyEnv = home && home !== env.HOME ? { ...env, HOME: home } : env;
  return finish(report, applyExclusions(report, plistBuddyBin, hasExclusionsKey, home, applyEnv));
}

export function main(argv: readonly string[]): number {
  return runSpotlightPrivacy(argv).exitCode;
}
