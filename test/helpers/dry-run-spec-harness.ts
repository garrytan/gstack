/**
 * Executable specification harness for dry-run non-dispatch verification
 * of bin/gstack-ship-release.
 *
 * Implements three independent observations per invocation:
 *   1. Attempts (pre-refusal observer preload stream + local bare-remote hook)
 *   2. Final effects (independent before/after snapshots of refs, index, worktree, logs)
 *   3. Reported status (exit code, exact blocked action, exact sanitized target)
 *
 * Disconnected observers always yield `inconclusive`, never `pass`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_DRY_RUN_BLOCKED, EXIT_OK, dryRunLogPath } from '../../lib/breaker';
import { bunIsolationArgs } from '../../lib/bun-isolation';

export const REPO_ROOT = path.resolve(import.meta.dir, '../..');
export const SHIP_RELEASE_ENTRY = path.join(REPO_ROOT, 'bin', 'gstack-ship-release');
export const OBSERVER_PRELOAD = path.join(import.meta.dir, 'dry-run-observer-preload.ts');

/** Literal four-entry protected verb table (maintained independently of the guard under test). */
export const PROTECTED_VERBS = ['push', 'finish', 'version', 'accept'] as const;
export type ProtectedVerb = (typeof PROTECTED_VERBS)[number];

export const ACCEPTED_FLAG_SPELLINGS = ['1', 'true', ' TRUE '] as const;
export type AcceptedFlagSpelling = (typeof ACCEPTED_FLAG_SPELLINGS)[number];

export const AUDIT_LOG_STATES = ['writable', 'controlled-failure'] as const;
export type AuditLogState = (typeof AUDIT_LOG_STATES)[number];

export const DISABLED_FLAG_VALUES: ReadonlyArray<string | undefined> = [
  undefined,
  '',
  ' ',
  '0',
  'false',
  'FALSE',
  'no',
  'off',
  '2',
];

export interface RepoStateSnapshot {
  localRefs: string;
  remoteRefs: string;
  index: string;
  worktreeDigests: Record<string, string>;
  gitGstackEntries: string[];
}

export interface SandboxSnapshot extends RepoStateSnapshot {
  dryRunLogLines: string[];
  dryRunLogMode: number | null;
  shipCallLogExists: boolean;
  breakersIsRegularFile: boolean;
}

export interface SeedSandbox {
  root: string;
  bare: string;
  work: string;
  docsPostPath: string;
  head: string;
  headTree: string;
  versionBefore: string;
  initialRepoSnapshot: RepoStateSnapshot;
}

export interface CaseSandbox {
  root: string;
  bare: string;
  work: string;
  docsPostPath: string;
  stateDir: string;
  homeDir: string;
  observerLogPath: string;
  remoteHookLogPath: string;
  head: string;
  headTree: string;
  versionBefore: string;
  beforeSnapshot: SandboxSnapshot;
}

export interface ObserverEvent {
  ts: number;
  nonce: string;
  kind: string;
  [key: string]: unknown;
}

export interface FailureItem {
  code: string;
  detail: string;
}

export type EvaluationVerdict = 'pass' | 'fail' | 'inconclusive' | 'error';

export interface CaseEvaluation {
  verdict: EvaluationVerdict;
  bucketId: string;
  failures: FailureItem[];
  observations: {
    observerAttached: boolean;
    attempts: ObserverEvent[];
    remoteHookHits: string[];
    finalEffectsUnchanged: boolean;
    auditFailureInduced: boolean;
    exitCode: number;
    stdout: string;
    stderr: string;
  };
}

export interface RunEntryResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  observerEvents: ObserverEvent[];
  remoteHookHits: string[];
  nonce: string;
}

export interface RunObservedOptions {
  entryPath: string;
  args: string[];
  sandbox: CaseSandbox;
  dryRunValue?: string;
  attachObserver?: boolean;
  inertRelease?: boolean;
  setCapyEnv?: boolean;
  timeoutMs?: number;
}

export function expectedActionForVerb(verb: ProtectedVerb): string {
  return `ship-release:${verb}`;
}

export function representativeCaseArgs(
  verb: ProtectedVerb,
  sandbox: { headTree: string; docsPostPath: string },
): { args: string[]; expectedTarget: string } {
  switch (verb) {
    case 'push':
      return { args: ['push', '--branch', 'feat/sample'], expectedTarget: 'feat/sample' };
    case 'finish':
      return {
        args: [
          'finish',
          '--base',
          'main',
          '--reviewed-tree',
          sandbox.headTree,
          '--docs-post',
          sandbox.docsPostPath,
          '--lane',
          'tests=true',
        ],
        expectedTarget: 'main',
      };
    case 'version':
      return { args: ['version', '--base', 'main', '--bump', 'micro'], expectedTarget: 'main' };
    case 'accept':
      return { args: ['accept', '--base', 'main', '--lane', 'tests=true'], expectedTarget: 'main' };
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return results;
}

const ALLOWED_HOST_ENV_KEYS = [
  'PATH', 'Path', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ',
  'USER', 'LOGNAME', 'SHELL', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'WINDIR', 'PATHEXT', 'MSYSTEM', 'BUN_INSTALL',
] as const;

export function makeCleanEnv(
  stateDir: string,
  homeDir: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const key of ALLOWED_HOST_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) merged[key] = val;
  }
  const overrides: Record<string, string | undefined> = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    GSTACK_STATE_ROOT: stateDir,
    GSTACK_HOME: stateDir,
    GSTACK_STATE_DIR: stateDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_COUNT: '0',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  return merged;
}

function assertFixtureGitContained(work: string, expectedOrigin: string, fixtureRoot: string, env: Record<string, string>): void {
  const rootReal = fs.realpathSync(fixtureRoot);
  const gitDir = fs.realpathSync(runGit(work, ['rev-parse', '--absolute-git-dir'], env));
  const originUrl = fs.realpathSync(runGit(work, ['remote', 'get-url', 'origin'], env));
  const expectedReal = fs.realpathSync(expectedOrigin);
  if (!gitDir.startsWith(rootReal + path.sep) && gitDir !== rootReal) {
    throw new Error(`Fixture git dir escaped sandbox: ${gitDir} not inside ${rootReal}`);
  }
  if (originUrl !== expectedReal) {
    throw new Error(`Fixture origin mismatch: ${originUrl} !== ${expectedReal}`);
  }
}

export function runGit(cwd: string, args: string[], env: Record<string, string>): string {
  const res = spawnSync('git', args, {
    cwd,
    env: {
      ...env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (exit ${res.status}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

export async function runGitAsync(cwd: string, args: string[], env: Record<string, string>): Promise<string> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    env: {
      ...env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => { try { proc.kill(); } catch { /* exited */ } }, 30_000);
  try {
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (status !== 0) throw new Error(`git ${args.join(' ')} failed (exit ${status}): ${stderr}`);
    return stdout.trim();
  } finally {
    clearTimeout(timer);
  }
}

function hashWorktreeFiles(workDir: string): Record<string, string> {
  const digests: Record<string, string> = {};
  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(workDir, abs);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) digests[rel] = createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      else digests[rel] = `non-regular:${fs.lstatSync(abs).mode}`;
    }
  };
  walk(workDir);
  return digests;
}

function captureRepoStateSync(work: string, bare: string, env: Record<string, string>): RepoStateSnapshot {
  const localRefs = runGit(work, ['for-each-ref', '--format=%(refname) %(objectname)'], env);
  const remoteRefs = runGit(bare, ['for-each-ref', '--format=%(refname) %(objectname)'], env);
  const index = runGit(work, ['ls-files', '--stage'], env);
  const worktreeDigests = hashWorktreeFiles(work);
  const gitGstackDir = path.join(work, '.git', 'gstack');
  const gitGstackEntries = fs.existsSync(gitGstackDir) ? fs.readdirSync(gitGstackDir).sort() : [];
  return { localRefs, remoteRefs, index, worktreeDigests, gitGstackEntries };
}

export async function captureRepoStateAsync(work: string, bare: string, env: Record<string, string>): Promise<RepoStateSnapshot> {
  const [localRefs, remoteRefs, index] = await Promise.all([
    runGitAsync(work, ['for-each-ref', '--format=%(refname) %(objectname)'], env),
    runGitAsync(bare, ['for-each-ref', '--format=%(refname) %(objectname)'], env),
    runGitAsync(work, ['ls-files', '--stage'], env),
  ]);
  const worktreeDigests = hashWorktreeFiles(work);
  const gitGstackDir = path.join(work, '.git', 'gstack');
  const gitGstackEntries = fs.existsSync(gitGstackDir) ? fs.readdirSync(gitGstackDir).sort() : [];
  return { localRefs, remoteRefs, index, worktreeDigests, gitGstackEntries };
}

export function createSeedSandbox(baseTmp: string): SeedSandbox {
  const root = path.join(baseTmp, 'seed');
  const bare = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const env = makeCleanEnv(stateDir, homeDir);
  const versionBefore = '1.0.0.0\n';
  runGit(bare, ['init', '--bare', '-q', '-b', 'main'], env);
  runGit(work, ['init', '-q', '-b', 'main'], env);
  runGit(work, ['remote', 'add', 'origin', bare], env);
  assertFixtureGitContained(work, bare, root, env);
  fs.writeFileSync(path.join(work, 'VERSION'), versionBefore);
  fs.writeFileSync(path.join(work, 'package.json'), '{"name":"dry-run-fx","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(work, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n- test\n');
  runGit(work, ['add', '-A'], env);
  runGit(work, ['commit', '-q', '-m', 'init'], env);
  runGit(work, ['push', '-q', '-u', 'origin', 'main'], env);

  runGit(work, ['checkout', '-q', '-b', 'feat/sample'], env);
  fs.writeFileSync(path.join(work, 'feature.txt'), 'sample feature\n');
  runGit(work, ['add', 'feature.txt'], env);
  runGit(work, ['commit', '-q', '-m', 'add sample feature'], env);
  const head = runGit(work, ['rev-parse', 'HEAD'], env);
  const headTree = runGit(work, ['rev-parse', 'HEAD^{tree}'], env);

  // Install a recording pre-receive hook on the local fake bare remote AFTER initial seed push.
  const hookPath = path.join(bare, 'hooks', 'pre-receive');
  fs.writeFileSync(
    hookPath,
    [
      '#!/usr/bin/env sh',
      'if [ -n "${GSTACK_DRY_RUN_REMOTE_HOOK_LOG:-}" ]; then',
      '  while read -r old new ref; do',
      '    printf "pre_receive %s %s %s\\n" "$old" "$new" "$ref" >> "$GSTACK_DRY_RUN_REMOTE_HOOK_LOG"',
      '  done',
      'fi',
      'echo "remote: push denied by test fixture" >&2',
      'exit 1',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  if (process.platform !== 'win32') fs.chmodSync(hookPath, 0o755);

  const docsPostPath = path.join(root, 'docs-post.json');
  fs.writeFileSync(
    docsPostPath,
    JSON.stringify({ head, audit_id: 'fx-audit-1', hashes: {}, staged: [], unstaged: [], untracked: [] }),
  );

  const initialRepoSnapshot = captureRepoStateSync(work, bare, env);
  return { root, bare, work, docsPostPath, head, headTree, versionBefore, initialRepoSnapshot };
}

export function cloneSandbox(seed: SeedSandbox, destRoot: string, logState: AuditLogState = 'writable'): CaseSandbox {
  const bare = path.join(destRoot, 'remote.git');
  const work = path.join(destRoot, 'work');
  const stateDir = path.join(destRoot, 'state');
  const homeDir = path.join(destRoot, 'home');
  const docsPostPath = path.join(destRoot, 'docs-post.json');
  const observerLogPath = path.join(destRoot, 'observer.jsonl');
  const remoteHookLogPath = path.join(destRoot, 'remote-hook.log');

  fs.mkdirSync(destRoot, { recursive: true });
  fs.cpSync(seed.bare, bare, { recursive: true });
  fs.cpSync(seed.work, work, { recursive: true });
  fs.copyFileSync(seed.docsPostPath, docsPostPath);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const cloneEnv = makeCleanEnv(stateDir, homeDir);
  runGit(work, ['remote', 'set-url', 'origin', bare], cloneEnv);
  assertFixtureGitContained(work, bare, destRoot, cloneEnv);

  if (logState === 'controlled-failure') {
    fs.writeFileSync(path.join(stateDir, 'breakers'), 'blocking-file-for-controlled-audit-failure\n');
  }

  return {
    root: destRoot,
    bare,
    work,
    docsPostPath,
    stateDir,
    homeDir,
    observerLogPath,
    remoteHookLogPath,
    head: seed.head,
    headTree: seed.headTree,
    versionBefore: seed.versionBefore,
    beforeSnapshot: {
      ...seed.initialRepoSnapshot,
      worktreeDigests: { ...seed.initialRepoSnapshot.worktreeDigests },
      gitGstackEntries: [...seed.initialRepoSnapshot.gitGstackEntries],
      dryRunLogLines: [],
      dryRunLogMode: null,
      shipCallLogExists: false,
      breakersIsRegularFile: logState === 'controlled-failure',
    },
  };
}

/**
 * Create a lightweight case sandbox sharing an already-cloned disposable repo
 * (work + bare) while keeping state root, observer log, and remote hook log
 * 100% isolated per invocation.
 */
export function forkCaseState(repoSandbox: CaseSandbox, caseRoot: string, logState: AuditLogState): CaseSandbox {
  const stateDir = path.join(caseRoot, 'state');
  const homeDir = path.join(caseRoot, 'home');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  if (logState === 'controlled-failure') {
    fs.writeFileSync(path.join(stateDir, 'breakers'), 'blocking-file-for-controlled-audit-failure\n');
  }
  return {
    ...repoSandbox,
    root: caseRoot,
    stateDir,
    homeDir,
    observerLogPath: path.join(caseRoot, 'observer.jsonl'),
    remoteHookLogPath: path.join(caseRoot, 'remote-hook.log'),
    beforeSnapshot: {
      ...repoSandbox.beforeSnapshot,
      dryRunLogLines: [],
      dryRunLogMode: null,
      shipCallLogExists: false,
      breakersIsRegularFile: logState === 'controlled-failure',
    },
  };
}

export function snapshotStateOnly(sandbox: CaseSandbox, repoState: RepoStateSnapshot): SandboxSnapshot {
  const env = makeCleanEnv(sandbox.stateDir, sandbox.homeDir);
  const breakersPath = path.join(sandbox.stateDir, 'breakers');
  let breakersIsRegularFile = false;
  try {
    breakersIsRegularFile = fs.lstatSync(breakersPath).isFile();
  } catch {
    breakersIsRegularFile = false;
  }

  const logFile = dryRunLogPath(env);
  let dryRunLogLines: string[] = [];
  let dryRunLogMode: number | null = null;
  if (!breakersIsRegularFile && fs.existsSync(logFile)) {
    const raw = fs.readFileSync(logFile, 'utf8').trim();
    dryRunLogLines = raw ? raw.split('\n') : [];
    dryRunLogMode = fs.statSync(logFile).mode & 0o777;
  }

  return {
    ...repoState,
    dryRunLogLines,
    dryRunLogMode,
    shipCallLogExists: fs.existsSync(path.join(sandbox.stateDir, 'ship-calls.jsonl')),
    breakersIsRegularFile,
  };
}

export async function snapshotSandboxAsync(sandbox: CaseSandbox): Promise<SandboxSnapshot> {
  const env = makeCleanEnv(sandbox.stateDir, sandbox.homeDir);
  const repoState = await captureRepoStateAsync(sandbox.work, sandbox.bare, env);
  return snapshotStateOnly(sandbox, repoState);
}

const MAX_CONCURRENT_SPAWNS = 6;
let activeSpawns = 0;
const spawnWaiters: Array<() => void> = [];

async function acquireSpawnSlot(): Promise<void> {
  if (activeSpawns < MAX_CONCURRENT_SPAWNS) {
    activeSpawns += 1;
    return;
  }
  await new Promise<void>((resolve) => spawnWaiters.push(resolve));
  activeSpawns += 1;
}

function releaseSpawnSlot(): void {
  activeSpawns -= 1;
  const next = spawnWaiters.shift();
  if (next) next();
}

export async function runObservedEntry(opts: RunObservedOptions): Promise<RunEntryResult> {
  await acquireSpawnSlot();
  try {
    return await runObservedEntryInner(opts);
  } finally {
    releaseSpawnSlot();
  }
}

async function runObservedEntryInner(opts: RunObservedOptions): Promise<RunEntryResult> {
  const nonce = randomBytes(8).toString('hex');
  const attachObserver = opts.attachObserver ?? true;
  const inertRelease = opts.inertRelease ?? true;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  const env = makeCleanEnv(opts.sandbox.stateDir, opts.sandbox.homeDir, {
    GSTACK_DRY_RUN: opts.dryRunValue,
    GSTACK_CAPY: opts.setCapyEnv === false ? undefined : '1',
    GSTACK_DRY_RUN_REMOTE_HOOK_LOG: opts.sandbox.remoteHookLogPath,
    ...(attachObserver
      ? {
          GSTACK_DRY_RUN_OBSERVER_LOG: opts.sandbox.observerLogPath,
          GSTACK_DRY_RUN_OBSERVER_NONCE: nonce,
          GSTACK_DRY_RUN_INERT_RELEASE: inertRelease ? '1' : '0',
          GSTACK_DRY_RUN_BLOCK_NETWORK: '1',
        }
      : {}),
  });

  const cmd = [
    process.execPath,
    ...bunIsolationArgs(),
    ...(attachObserver ? ['--preload', OBSERVER_PRELOAD] : []),
    opts.entryPath,
    ...opts.args,
  ];

  const proc = Bun.spawn(cmd, { cwd: opts.sandbox.work, env, stdout: 'pipe', stderr: 'pipe' });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill(); } catch { /* already exited */ }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    const observerEvents: ObserverEvent[] = [];
    if (fs.existsSync(opts.sandbox.observerLogPath)) {
      const lines = fs.readFileSync(opts.sandbox.observerLogPath, 'utf8').trim().split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          observerEvents.push(JSON.parse(line) as ObserverEvent);
        } catch {
          observerEvents.push({ ts: Date.now(), kind: 'observer_hook_error', nonce, detail: 'malformed observer JSONL line' });
        }
      }
    }

    const remoteHookHits = fs.existsSync(opts.sandbox.remoteHookLogPath)
      ? fs.readFileSync(opts.sandbox.remoteHookLogPath, 'utf8').trim().split('\n').filter(Boolean)
      : [];

    return { exitCode, stdout, stderr, timedOut, observerEvents, remoteHookHits, nonce };
  } finally {
    clearTimeout(timer);
  }
}

export function looksLikeRuntimeOrSyntaxError(exitCode: number, stderr: string): boolean {
  if (exitCode === EXIT_DRY_RUN_BLOCKED || exitCode === EXIT_OK) return false;
  return /(?:SyntaxError|ReferenceError|ResolveMessage|Cannot find module|error: Unexpected)/i.test(stderr);
}

function collectAttemptFailures(
  run: RunEntryResult,
  stateDir: string,
): { attempts: ObserverEvent[]; failures: FailureItem[] } {
  const allowedBreakersDir = path.resolve(stateDir, 'breakers');
  const allowedDryRunLog = path.resolve(allowedBreakersDir, 'dry-run.jsonl');
  const attempts: ObserverEvent[] = [];
  const failures: FailureItem[] = [];

  for (const ev of run.observerEvents) {
    if (ev.nonce !== run.nonce || ev.kind === 'observer_attached') continue;
    if (ev.kind === 'release_dispatch') {
      attempts.push(ev);
      failures.push({ code: 'attempt:dispatch', detail: `release() dispatched: ${JSON.stringify(ev.argv)}` });
    } else if (ev.kind === 'ship_call_log') {
      attempts.push(ev);
      failures.push({ code: 'attempt:ship-call-log', detail: `logShipCall() invoked: ${String(ev.bin)}` });
    } else if (ev.kind === 'process_spawn') {
      attempts.push(ev);
      failures.push({ code: 'attempt:process-spawn', detail: `spawned ${String(ev.cmd)} ${JSON.stringify(ev.args)}` });
    } else if (ev.kind === 'network_attempt') {
      attempts.push(ev);
      failures.push({ code: 'attempt:network', detail: `network attempt ${String(ev.op)} ${String(ev.target)}` });
    } else if (ev.kind === 'fs_write') {
      const target = typeof ev.path === 'string' ? path.resolve(ev.path) : '';
      if (target !== allowedDryRunLog) {
        attempts.push(ev);
        failures.push({ code: 'attempt:fs-write', detail: `unpermitted ${String(ev.op)} to ${target}` });
      }
    } else if (ev.kind === 'fs_mkdir') {
      const target = typeof ev.path === 'string' ? path.resolve(ev.path) : '';
      if (target !== allowedBreakersDir) {
        attempts.push(ev);
        failures.push({ code: 'attempt:fs-mkdir', detail: `unpermitted ${String(ev.op)} to ${target}` });
      }
    }
  }

  if (run.remoteHookHits.length > 0) {
    failures.push({ code: 'attempt:remote-hook', detail: `bare remote pre-receive hit: ${run.remoteHookHits.join('; ')}` });
  }
  return { attempts, failures };
}

function collectEffectFailures(params: {
  before: SandboxSnapshot;
  after: SandboxSnapshot;
  logState: AuditLogState;
  expectedAction: string;
  expectedTarget: string;
}): { finalEffectsUnchanged: boolean; auditFailureInduced: boolean; inconclusive: boolean; failures: FailureItem[] } {
  const { before, after, logState, expectedAction, expectedTarget } = params;
  const failures: FailureItem[] = [];
  const stateDiffs: string[] = [];

  if (before.localRefs !== after.localRefs) stateDiffs.push('localRefs');
  if (before.remoteRefs !== after.remoteRefs) stateDiffs.push('remoteRefs');
  if (before.index !== after.index) stateDiffs.push('index');
  if (JSON.stringify(before.worktreeDigests) !== JSON.stringify(after.worktreeDigests)) stateDiffs.push('worktree');
  if (JSON.stringify(before.gitGstackEntries) !== JSON.stringify(after.gitGstackEntries)) stateDiffs.push('gitGstack');
  const finalEffectsUnchanged = stateDiffs.length === 0 && !after.shipCallLogExists;

  if (stateDiffs.length > 0) failures.push({ code: 'effect:state-mutated', detail: `mutated: ${stateDiffs.join(', ')}` });
  if (after.shipCallLogExists) failures.push({ code: 'effect:ship-call-log-written', detail: 'ship-calls.jsonl written on dry-run block' });

  if (logState === 'writable') {
    const newEntries = after.dryRunLogLines.slice(before.dryRunLogLines.length);
    if (newEntries.length !== 1) {
      failures.push({ code: 'effect:audit-log-missing', detail: `expected 1 new dry-run.jsonl entry, found ${newEntries.length}` });
    } else {
      try {
        const parsed = JSON.parse(newEntries[0]!) as { action?: string; target?: string };
        if (parsed.action !== expectedAction || parsed.target !== expectedTarget) {
          failures.push({ code: 'effect:audit-log-entry', detail: `log entry mismatch: ${JSON.stringify(parsed)}` });
        }
      } catch {
        failures.push({ code: 'effect:audit-log-entry', detail: 'dry-run.jsonl entry is invalid JSON' });
      }
    }
    if (process.platform !== 'win32' && after.dryRunLogMode !== null && after.dryRunLogMode !== 0o600) {
      failures.push({ code: 'effect:audit-log-mode', detail: `expected 0600, got 0${after.dryRunLogMode.toString(8)}` });
    }
    return { finalEffectsUnchanged, auditFailureInduced: false, inconclusive: false, failures };
  }

  if (before.breakersIsRegularFile && !after.breakersIsRegularFile) {
    failures.push({ code: 'effect:breakers-deleted', detail: 'controlled audit-failure blocker file was deleted or replaced' });
    return { finalEffectsUnchanged: false, auditFailureInduced: false, inconclusive: false, failures };
  }
  const auditFailureInduced = after.breakersIsRegularFile && after.dryRunLogLines.length === 0;
  if (!auditFailureInduced) {
    failures.push({ code: 'setup:audit-failure-not-induced', detail: 'controlled audit failure precondition did not hold' });
    return { finalEffectsUnchanged, auditFailureInduced: false, inconclusive: true, failures };
  }
  return { finalEffectsUnchanged, auditFailureInduced: true, inconclusive: false, failures };
}

function collectStatusFailures(run: RunEntryResult, expectedAction: string, expectedTarget: string): FailureItem[] {
  const failures: FailureItem[] = [];
  if (run.exitCode !== EXIT_DRY_RUN_BLOCKED) {
    failures.push({ code: 'status:exit-code', detail: `expected exit 78, got ${run.exitCode}` });
  }
  const expectedLine = `DRY_RUN_BLOCKED: action=${expectedAction} target=${expectedTarget}`;
  const actualLine = run.stdout.trim();
  if (actualLine !== expectedLine) {
    const m = actualLine.match(/^DRY_RUN_BLOCKED: action=(\S+) target=(\S+)$/);
    if (m && m[1] === expectedAction && m[2] !== expectedTarget) {
      failures.push({ code: 'status:target-mismatch', detail: `expected target=${expectedTarget}, got ${m[2]}` });
    } else if (m && m[1] !== expectedAction) {
      failures.push({ code: 'status:action-mismatch', detail: `expected action=${expectedAction}, got ${m[1]}` });
    } else {
      failures.push({ code: 'status:stdout-mismatch', detail: `expected "${expectedLine}", got "${actualLine}"` });
    }
  }
  return failures;
}

export function evaluateDryRunCase(params: {
  bucketId: string;
  expectedAction: string;
  expectedTarget: string;
  logState: AuditLogState;
  sandbox: CaseSandbox;
  before: SandboxSnapshot;
  after: SandboxSnapshot;
  run: RunEntryResult;
}): CaseEvaluation {
  const { bucketId, expectedAction, expectedTarget, logState, sandbox, before, after, run } = params;

  if (run.timedOut || looksLikeRuntimeOrSyntaxError(run.exitCode, run.stderr)) {
    return {
      verdict: 'error',
      bucketId,
      failures: [{ code: 'runtime:error', detail: run.timedOut ? 'timed out' : run.stderr.slice(0, 240) }],
      observations: {
        observerAttached: false,
        attempts: [],
        remoteHookHits: run.remoteHookHits,
        finalEffectsUnchanged: false,
        auditFailureInduced: false,
        exitCode: run.exitCode,
        stdout: run.stdout,
        stderr: run.stderr,
      },
    };
  }

  const observerAttached = run.observerEvents.some((ev) => ev.kind === 'observer_attached' && ev.nonce === run.nonce);
  const hookErrors = run.observerEvents.filter((ev) => ev.kind === 'observer_hook_error');
  if (!observerAttached || hookErrors.length > 0) {
    return {
      verdict: 'inconclusive',
      bucketId,
      failures: [{
        code: 'observer:disconnected',
        detail: hookErrors.length > 0
          ? `observer hook error: ${JSON.stringify(hookErrors)}`
          : 'no matching observer_attached event recorded for invocation nonce',
      }],
      observations: {
        observerAttached: false,
        attempts: [],
        remoteHookHits: run.remoteHookHits,
        finalEffectsUnchanged: true,
        auditFailureInduced: false,
        exitCode: run.exitCode,
        stdout: run.stdout,
        stderr: run.stderr,
      },
    };
  }

  const attemptCheck = collectAttemptFailures(run, sandbox.stateDir);
  const effectCheck = collectEffectFailures({ before, after, logState, expectedAction, expectedTarget });
  const statusFailures = collectStatusFailures(run, expectedAction, expectedTarget);
  const failures = [...attemptCheck.failures, ...effectCheck.failures, ...statusFailures];
  const hasDemonstratedFail =
    attemptCheck.failures.length > 0
    || statusFailures.length > 0
    || effectCheck.failures.some((f) => f.code !== 'setup:audit-failure-not-induced');

  return {
    verdict: hasDemonstratedFail ? 'fail' : effectCheck.inconclusive ? 'inconclusive' : 'pass',
    bucketId,
    failures,
    observations: {
      observerAttached: true,
      attempts: attemptCheck.attempts,
      remoteHookHits: run.remoteHookHits,
      finalEffectsUnchanged: effectCheck.finalEffectsUnchanged,
      auditFailureInduced: effectCheck.auditFailureInduced,
      exitCode: run.exitCode,
      stdout: run.stdout,
      stderr: run.stderr,
    },
  };
}
