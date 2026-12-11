import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { getHermeticDirs } from './hermetic-env';

export interface NativeReviewState {
  env: Record<string, string>;
  cleanup(): void;
}
const ownedNativeReviewStates = new WeakMap<NativeReviewState, {
  root: string; realRoot: string; dev: bigint; ino: bigint; winFileId?: string;
}>();

function readWindowsDirectoryFileId(dir: string): string {
  const kernel = dlopen('kernel32.dll', {
    CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u64], returns: FFIType.u64 },
    GetFileInformationByHandle: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    GetFileInformationByHandleEx: { args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
  });
  try {
    const name = Buffer.from(path.toNamespacedPath(dir) + '\0', 'utf16le');
    // FILE_READ_ATTRIBUTES (0x80), share all (7), OPEN_EXISTING (3),
    // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT (0x02200000).
    const handle = kernel.symbols.CreateFileW(ptr(name), 0x80, 7, null, 3, 0x02200000, 0);
    if (BigInt(handle) === 0xffffffffffffffffn || BigInt(handle) === 0n) {
      throw new Error(`Autoplan native review state could not be opened (${kernel.symbols.GetLastError()})`);
    }
    try {
      const basic = Buffer.alloc(52);
      if (!kernel.symbols.GetFileInformationByHandle(handle, ptr(basic))) {
        throw new Error(`Autoplan native review state could not be inspected (${kernel.symbols.GetLastError()})`);
      }
      const attributes = basic.readUInt32LE(0);
      if ((attributes & 0x10) === 0 || (attributes & 0x400) !== 0) {
        throw new Error('Autoplan native review state was replaced');
      }
      const idInfo = Buffer.alloc(24);
      if (!kernel.symbols.GetFileInformationByHandleEx(handle, 18, ptr(idInfo), 24)) {
        throw new Error(`Autoplan native review state file ID unavailable (${kernel.symbols.GetLastError()})`);
      }
      return idInfo.toString('hex');
    } finally { kernel.symbols.CloseHandle(handle); }
  } finally { kernel.close(); }
}

/** Only an explicit live constructor-owned state can grant Autoplan artifacts. */
export function ownedNativeReviewStateRoot(state: NativeReviewState, env: Record<string, string | undefined>): string {
  const owned = ownedNativeReviewStates.get(state);
  if (!owned || env.GSTACK_HOME !== owned.root || env.GSTACK_STATE_ROOT !== owned.root)
    throw new Error('Autoplan artifacts require the matching owned native review state');
  const stat = fs.lstatSync(owned.root, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== owned.dev || stat.ino !== owned.ino ||
      fs.realpathSync(owned.root) !== owned.realRoot ||
      (owned.winFileId !== undefined && readWindowsDirectoryFileId(owned.root) !== owned.winFileId))
    throw new Error('Autoplan native review state was replaced');
  return owned.root;
}

/** Disposable config for evals that explicitly cover native review only. */
export function createNativeReviewState(opts: { preconfiguredReviewActor?: boolean } = {}): NativeReviewState {
  const sharedState = getHermeticDirs().gstackHome;
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-native-review-state-'));
  let state: NativeReviewState | undefined;
  const cleanup = () => {
    if (state) ownedNativeReviewStates.delete(state);
    fs.rmSync(stateRoot, { recursive: true, force: true });
  };
  try {
    for (const entry of fs.readdirSync(sharedState, { withFileTypes: true })) {
      // Keep onboarding seeds; never copy sibling review logs/artifacts.
      if (entry.isFile() && (entry.name === '.activated' ||
          /^\..*(?:-seen|-prompted|-shown)$/.test(entry.name) ||
          entry.name.startsWith('.feature-prompted-'))) {
        fs.copyFileSync(path.join(sharedState, entry.name), path.join(stateRoot, entry.name));
      }
    }
    let config = fs.readFileSync(path.join(sharedState, 'config.yaml'), 'utf8')
      .replace(/^codex_reviews:.*(?:\r?\n|$)/gm, '');
    if (opts.preconfiguredReviewActor) {
      // This fixture has already declined cross-project recall.
      // Keep native review questions interactive; never alter shared/operator state.
      config = config.replace(/^cross_project_learnings:.*(?:\r?\n|$)/gm, '')
        + '\ncross_project_learnings: false\n';
    }
    fs.writeFileSync(path.join(stateRoot, 'config.yaml'), config + '\ncodex_reviews: disabled\n');
    // Readers and onboarding writers must agree on the owned state.
    state = { env: { GSTACK_HOME: stateRoot, GSTACK_STATE_ROOT: stateRoot }, cleanup };
    const stat = fs.lstatSync(stateRoot, { bigint: true });
    const winFileId = process.platform === 'win32' ? readWindowsDirectoryFileId(stateRoot) : undefined;
    ownedNativeReviewStates.set(state, { root: stateRoot, realRoot: fs.realpathSync(stateRoot), dev: stat.dev, ino: stat.ino, winFileId });
    return state;
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Count evals review a seeded plan, never the checkout that supplies skills.
 * Put the complete request in Claude's initial project context before the
 * bare slash command starts: a later message can remain queued behind the
 * skill's first AskUserQuestion and leave it reviewing the live branch.
 */
export function createPlanCountFixture(prompt: string, opts: {
  nativeReviewOnly?: boolean;
  preconfiguredReviewActor?: boolean;
  files?: Record<string, string>;
  /** Explicit caller-authorized working plan, relocated into this fixture. */
  requestedPlanPath?: string;
} = {}): {
  cwd: string;
  env: Record<string, string>;
  seed: string;
  workingPlanPath?: string;
  cleanup(): void;
} {
  if (opts.preconfiguredReviewActor && !opts.nativeReviewOnly)
    throw new Error('Preconfigured review actor requires owned native review state');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-plan-count-')));
  let nativeState: ReturnType<typeof createNativeReviewState> | undefined;
  const env: Record<string, string> = {};
  const cleanup = () => {
    try {
      fs.rmSync(cwd, { recursive: true, force: true });
    } finally {
      nativeState?.cleanup();
    }
  };
  try {
    let workingPlanPath: string | undefined;
    if (opts.requestedPlanPath !== undefined) {
      const requested = opts.requestedPlanPath;
      const name = path.basename(requested);
      if (!path.isAbsolute(requested) || !/^[\w-]+\.md$/.test(name) ||
          /^(?:plan|claude)\.md$/i.test(name) || prompt.split(requested).length !== 2 ||
          Object.hasOwn(opts.files ?? {}, name))
        throw new Error('Working plan requires one explicit path and a distinct ordinary Markdown filename');
      workingPlanPath = path.join(cwd, name);
      prompt = prompt.replace(requested, workingPlanPath);
    }
    const files = Object.entries(opts.files ?? {});
    for (const [name] of files) {
      const parts = name.split(/[\\/]/);
      // The fixture owns its seed plan, instructions and Git metadata. Extra
      // context must be an ordinary relative file, never an overwrite/escape.
      if (path.isAbsolute(name) || path.win32.isAbsolute(name) || parts.some(part =>
        part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git') ||
        /^(?:plan|claude)\.md$/i.test(name)) {
        throw new Error(`Invalid plan-count fixture file: ${name}`);
      }
    }
    if (opts.nativeReviewOnly) {
      // Seeded-N bands cover native finding cadence; mode fixtures keep defaults.
      nativeState = createNativeReviewState({ preconfiguredReviewActor: opts.preconfiguredReviewActor });
      Object.assign(env, nativeState.env);
    }
    fs.writeFileSync(path.join(cwd, 'PLAN.md'), prompt);
    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), [
      '# Plan review fixture',
      '',
      'This repository contains the plan under review. Use PLAN.md as the',
      'current plan for the requested plan-review skill. The skill installation',
      'supplies the workflow; its source checkout is not the review target.',
      '',
      'The complete user request is available from the start of this session:',
      '',
      prompt,
      '',
    ].join('\n'));
    for (const [name, content] of files) {
      const target = path.join(cwd, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }

    const git = (args: string[]) => {
      const result = spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: 10_000,
      });
      if (result.error || result.status !== 0) {
        throw new Error(`Could not initialize plan-count fixture: ${result.error?.message ?? result.stderr}`);
      }
    };
    git(['init', '-b', 'main']);
    git(['add', '--', 'PLAN.md', 'CLAUDE.md', ...files.map(([name]) => name)]);
    git(['-c', 'user.name=Plan Count Fixture', '-c', 'user.email=plan-count@example.test',
      '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'Seed review plan']);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    return { cwd, env, seed: prompt, workingPlanPath, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
