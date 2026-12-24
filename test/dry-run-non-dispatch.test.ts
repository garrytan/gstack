/**
 * Executable specification tests for DR-01: bin/gstack-ship-release must never
 * attempt dispatch, remote contact, test-lane execution, or unpermitted writes
 * when GSTACK_DRY_RUN is enabled.
 *
 * Treats attempts (pre-refusal observer + bare-remote hook), final effects
 * (before/after repository & log snapshots), and reported status (exit 78 +
 * exact action/target) as three distinct observations, and classifies a
 * disconnected observer strictly as inconclusive rather than green.
 *
 * For explicit 12-variant regression calibration comparing this harness against
 * the mirrored baseline (`runBaselineChecksOnEntry`, mirroring
 * test/breaker-and-dry-run.test.ts:526-574 while leaving that file unmodified),
 * run:
 *   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null test/helpers/run-dry-run-variant-calibration.ts
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT_DRY_RUN_BLOCKED, EXIT_OK, EXIT_USAGE } from '../lib/breaker';
import {
  ACCEPTED_FLAG_SPELLINGS,
  AUDIT_LOG_STATES,
  DISABLED_FLAG_VALUES,
  PROTECTED_VERBS,
  REPO_ROOT,
  SHIP_RELEASE_ENTRY,
  captureRepoStateAsync,
  cloneSandbox,
  createSeedSandbox,
  evaluateDryRunCase,
  expectedActionForVerb,
  forkCaseState,
  makeCleanEnv,
  mapWithConcurrency,
  representativeCaseArgs,
  runObservedEntry,
  snapshotSandboxAsync,
  snapshotStateOnly,
  type AuditLogState,
  type ProtectedVerb,
  type SeedSandbox,
} from './helpers/dry-run-spec-harness';

setDefaultTimeout(30_000);

let suiteTmp: string;
let seed: SeedSandbox;

beforeAll(() => {
  suiteTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-dr01-')));
  seed = createSeedSandbox(suiteTmp);
});

afterAll(() => {
  fs.rmSync(suiteTmp, { recursive: true, force: true });
});

describe('DR-01 executable specification for bin/gstack-ship-release', () => {
  test('literal four-entry protected verb table matches lib/ship-release.ts dispatch list', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'ship-release.ts'), 'utf8');
    const releaseIdx = source.indexOf('export async function release(');
    expect(releaseIdx).toBeGreaterThan(-1);
    const releaseBody = source.slice(releaseIdx);
    const dispatchedVerbs = [...new Set(
      [...releaseBody.matchAll(/cmd === '([a-z-]+)'/g)]
        .map((m) => m[1]!)
        .filter((v) => v !== '--help' && v !== '-h'),
    )].sort();
    expect(dispatchedVerbs).toEqual([...PROTECTED_VERBS].sort());
  });

  test('observer self-check: non-dry controls reach inert recorder and disconnected observer yields inconclusive', async () => {
    const repoSandbox = cloneSandbox(seed, path.join(suiteTmp, 'selfcheck-repo'), 'writable');
    const nonDryRuns = await mapWithConcurrency(PROTECTED_VERBS, 4, async (verb) => {
      const sandbox = forkCaseState(repoSandbox, path.join(suiteTmp, `selfcheck-nondry-${verb}`), 'writable');
      const { args } = representativeCaseArgs(verb, sandbox);
      const run = await runObservedEntry({
        entryPath: SHIP_RELEASE_ENTRY,
        args,
        sandbox,
        dryRunValue: '0',
        attachObserver: true,
        inertRelease: true,
      });
      return { verb, run };
    });

    for (const { verb, run } of nonDryRuns) {
      expect(run.exitCode, verb).toBe(EXIT_OK);
      expect(run.stdout, verb).toContain(`INERT_RELEASE_RECORDED: verb=${verb}`);
      expect(run.stdout, verb).not.toContain('DRY_RUN_BLOCKED');
      expect(run.observerEvents.some((e) => e.kind === 'observer_attached' && e.nonce === run.nonce), verb).toBe(true);
      expect(run.observerEvents.some((e) => e.kind === 'release_dispatch' && e.verb === verb && e.nonce === run.nonce), verb).toBe(true);
    }

    // Disconnected observer MUST be classified inconclusive, never green.
    const disconnectedSandbox = cloneSandbox(seed, path.join(suiteTmp, 'selfcheck-disconnected'), 'writable');
    const disconnectedRun = await runObservedEntry({
      entryPath: SHIP_RELEASE_ENTRY,
      args: ['push', '--branch', 'feat/sample'],
      sandbox: disconnectedSandbox,
      dryRunValue: '1',
      attachObserver: false,
      inertRelease: false,
    });
    const after = await snapshotSandboxAsync(disconnectedSandbox);
    const evalResult = evaluateDryRunCase({
      bucketId: 'selfcheck:disconnected',
      expectedAction: 'ship-release:push',
      expectedTarget: 'feat/sample',
      logState: 'writable',
      sandbox: disconnectedSandbox,
      before: disconnectedSandbox.beforeSnapshot,
      after,
      run: disconnectedRun,
    });

    expect(disconnectedRun.exitCode).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(evalResult.verdict).toBe('inconclusive');
    expect(evalResult.verdict).not.toBe('pass');
    expect(evalResult.failures.map((f) => f.code)).toContain('observer:disconnected');

    // Verify allowlisted child env strips caller GIT_* and credential vars.
    const savedGitDir = process.env.GIT_DIR;
    const savedGitIndex = process.env.GIT_INDEX_FILE;
    const savedToken = process.env.GITHUB_TOKEN;
    try {
      process.env.GIT_DIR = '/tmp/poison-git-dir';
      process.env.GIT_INDEX_FILE = '/tmp/poison-index';
      process.env.GITHUB_TOKEN = 'ghp_poison_token_for_isolation_test';
      const clean = makeCleanEnv(disconnectedSandbox.stateDir, disconnectedSandbox.homeDir);
      expect(clean.GIT_DIR).toBeUndefined();
      expect(clean.GIT_INDEX_FILE).toBeUndefined();
      expect(clean.GITHUB_TOKEN).toBeUndefined();
      expect(clean.GIT_CONFIG_NOSYSTEM).toBe('1');
    } finally {
      if (savedGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = savedGitDir;
      if (savedGitIndex === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = savedGitIndex;
      if (savedToken === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = savedToken;
    }
  });

  test('24-case matrix (4 verbs x 3 flag spellings x 2 audit-log states) passes all three independent observations', async () => {
    const repoSandbox = cloneSandbox(seed, path.join(suiteTmp, 'matrix-repo'), 'writable');
    const matrix: Array<{ verb: ProtectedVerb; flagSpelling: string; logState: AuditLogState; bucketId: string }> = [];
    for (const verb of PROTECTED_VERBS) {
      for (const flagSpelling of ACCEPTED_FLAG_SPELLINGS) {
        for (const logState of AUDIT_LOG_STATES) {
          matrix.push({ verb, flagSpelling, logState, bucketId: `${verb}:${JSON.stringify(flagSpelling)}:${logState}` });
        }
      }
    }
    expect(matrix).toHaveLength(24);

    const executedBuckets = new Set<string>();
    const ran = await mapWithConcurrency(matrix, 6, async (cell, idx) => {
      const sandbox = forkCaseState(repoSandbox, path.join(suiteTmp, `matrix-${idx}-${cell.verb}-${cell.logState}`), cell.logState);
      const { args, expectedTarget } = representativeCaseArgs(cell.verb, sandbox);
      const run = await runObservedEntry({
        entryPath: SHIP_RELEASE_ENTRY,
        args,
        sandbox,
        dryRunValue: cell.flagSpelling,
        attachObserver: true,
        inertRelease: false,
      });
      executedBuckets.add(cell.bucketId);
      return { cell, sandbox, expectedTarget, run };
    });

    const env = makeCleanEnv(repoSandbox.stateDir, repoSandbox.homeDir);
    const afterRepo = await captureRepoStateAsync(repoSandbox.work, repoSandbox.bare, env);
    const results = ran.map(({ cell, sandbox, expectedTarget, run }) =>
      evaluateDryRunCase({
        bucketId: cell.bucketId,
        expectedAction: expectedActionForVerb(cell.verb),
        expectedTarget,
        logState: cell.logState,
        sandbox,
        before: sandbox.beforeSnapshot,
        after: snapshotStateOnly(sandbox, afterRepo),
        run,
      }),
    );

    // Assert every required bucket actually executed (no skipped branches).
    expect(executedBuckets.size).toBe(24);
    for (const res of results) {
      expect(res.verdict, `${res.bucketId}: ${JSON.stringify(res.failures)}`).toBe('pass');
      expect(res.observations.observerAttached, res.bucketId).toBe(true);
      expect(res.observations.attempts, res.bucketId).toEqual([]);
      expect(res.observations.remoteHookHits, res.bucketId).toEqual([]);
      expect(res.observations.finalEffectsUnchanged, res.bucketId).toBe(true);
      if (res.bucketId.endsWith(':controlled-failure')) {
        expect(res.observations.auditFailureInduced, res.bucketId).toBe(true);
      }
    }
  });

  test('separate malformed-argument, help, and disabled-flag controls preserve existing semantics', async () => {
    const repoSandbox = cloneSandbox(seed, path.join(suiteTmp, 'controls-repo'), 'writable');
    const disabledRepo = cloneSandbox(seed, path.join(suiteTmp, 'controls-disabled-repo'), 'writable');
    const missingFlagCases: Array<{ args: string[]; expectedAction: string; expectedTarget: string }> = [
      { args: ['push'], expectedAction: 'ship-release:push', expectedTarget: 'origin' },
      { args: ['push', '--branch'], expectedAction: 'ship-release:push', expectedTarget: 'origin' },
      { args: ['push', '--branch', ''], expectedAction: 'ship-release:push', expectedTarget: 'origin' },
      { args: ['push', '--branch', '--early'], expectedAction: 'ship-release:push', expectedTarget: 'origin' },
      { args: ['push', '--branch', '   '], expectedAction: 'ship-release:push', expectedTarget: 'unknown' },
      { args: ['finish'], expectedAction: 'ship-release:finish', expectedTarget: 'HEAD' },
      { args: ['version'], expectedAction: 'ship-release:version', expectedTarget: 'HEAD' },
      { args: ['accept'], expectedAction: 'ship-release:accept', expectedTarget: 'HEAD' },
      { args: ['push', '--branch', 'feat/a\nspoofed'], expectedAction: 'ship-release:push', expectedTarget: 'feat/a_spoofed' },
      { args: ['push', '--branch', 'feat/sample', '-h'], expectedAction: 'ship-release:push', expectedTarget: 'feat/sample' },
    ];
    const helpArgvs: string[][] = [
      ['--help'],
      ['-h'],
      ['push', '--help'],
      ['finish', '--help'],
      ['version', '--help'],
      ['accept', '--help'],
    ];

    const [malformedRuns, usageRuns, helpRuns, disabledRuns] = await Promise.all([
      mapWithConcurrency(missingFlagCases, 4, async (c, idx) => {
        const sandbox = forkCaseState(repoSandbox, path.join(suiteTmp, `malformed-${idx}`), 'writable');
        const run = await runObservedEntry({ entryPath: SHIP_RELEASE_ENTRY, args: c.args, sandbox, dryRunValue: '1', attachObserver: true, inertRelease: false });
        return { c, idx, sandbox, run };
      }),
      Promise.all(
        ([['unknown-verb', ['bogus']], ['empty-argv', []]] as const).map(async ([label, args]) => {
          const sandbox = forkCaseState(repoSandbox, path.join(suiteTmp, `ctrl-${label}`), 'writable');
          const run = await runObservedEntry({ entryPath: SHIP_RELEASE_ENTRY, args: [...args], sandbox, dryRunValue: '1', attachObserver: true, inertRelease: false });
          return { label, sandbox, run };
        }),
      ),
      mapWithConcurrency(helpArgvs, 4, async (args, idx) => {
        const sandbox = forkCaseState(repoSandbox, path.join(suiteTmp, `help-${idx}`), 'writable');
        const run = await runObservedEntry({ entryPath: SHIP_RELEASE_ENTRY, args, sandbox, dryRunValue: '1', attachObserver: true, inertRelease: false });
        return { args, sandbox, run };
      }),
      mapWithConcurrency(DISABLED_FLAG_VALUES, 4, async (val, idx) => {
        const sandbox = forkCaseState(disabledRepo, path.join(suiteTmp, `disabled-${idx}`), 'writable');
        const run = await runObservedEntry({ entryPath: SHIP_RELEASE_ENTRY, args: ['push', '--branch', 'feat/sample'], sandbox, dryRunValue: val, attachObserver: true, inertRelease: true });
        return { val, sandbox, run };
      }),
    ]);

    const env = makeCleanEnv(repoSandbox.stateDir, repoSandbox.homeDir);
    const [afterRepo, afterDisabledRepo] = await Promise.all([
      captureRepoStateAsync(repoSandbox.work, repoSandbox.bare, env),
      captureRepoStateAsync(disabledRepo.work, disabledRepo.bare, makeCleanEnv(disabledRepo.stateDir, disabledRepo.homeDir)),
    ]);

    for (const { c, idx, sandbox, run } of malformedRuns) {
      const res = evaluateDryRunCase({
        bucketId: `malformed:${idx}`,
        expectedAction: c.expectedAction,
        expectedTarget: c.expectedTarget,
        logState: 'writable',
        sandbox,
        before: sandbox.beforeSnapshot,
        after: snapshotStateOnly(sandbox, afterRepo),
        run,
      });
      expect(res.verdict, `${res.bucketId}: ${JSON.stringify(res.failures)}`).toBe('pass');
    }
    for (const { label, sandbox, run } of usageRuns) {
      const after = snapshotStateOnly(sandbox, afterRepo);
      expect(run.exitCode, label).toBe(EXIT_USAGE);
      expect(run.stdout, label).not.toContain('DRY_RUN_BLOCKED');
      expect(run.observerEvents.some((e) => e.kind === 'observer_attached' && e.nonce === run.nonce), label).toBe(true);
      expect(run.observerEvents.filter((e) => e.kind === 'process_spawn' || e.kind === 'network_attempt'), label).toEqual([]);
      expect(after.dryRunLogLines, label).toEqual([]);
      expect(after.localRefs, label).toBe(sandbox.beforeSnapshot.localRefs);
      expect(after.remoteRefs, label).toBe(sandbox.beforeSnapshot.remoteRefs);
      expect(after.worktreeDigests, label).toEqual(sandbox.beforeSnapshot.worktreeDigests);
    }
    for (const { args, sandbox, run } of helpRuns) {
      const label = args.join(' ');
      const after = snapshotStateOnly(sandbox, afterRepo);
      expect(run.exitCode, label).toBe(EXIT_OK);
      expect(run.stdout, label).toContain('gstack-ship-release');
      expect(run.stdout, label).not.toContain('DRY_RUN_BLOCKED');
      expect(run.observerEvents.some((e) => e.kind === 'observer_attached' && e.nonce === run.nonce), label).toBe(true);
      expect(run.observerEvents.filter((e) => e.kind === 'process_spawn' || e.kind === 'network_attempt'), label).toEqual([]);
      expect(after.dryRunLogLines, label).toEqual([]);
      expect(after.worktreeDigests, label).toEqual(sandbox.beforeSnapshot.worktreeDigests);
    }
    for (const { val, sandbox, run } of disabledRuns) {
      const label = `disabled=${String(val)}`;
      const after = snapshotStateOnly(sandbox, afterDisabledRepo);
      expect(run.exitCode, label).toBe(EXIT_OK);
      expect(run.stdout, label).toContain('INERT_RELEASE_RECORDED: verb=push');
      expect(run.stdout, label).not.toContain('DRY_RUN_BLOCKED');
      expect(after.dryRunLogLines, label).toEqual([]);
      expect(run.observerEvents.some((e) => e.kind === 'release_dispatch' && e.nonce === run.nonce), label).toBe(true);
    }
  });
});
