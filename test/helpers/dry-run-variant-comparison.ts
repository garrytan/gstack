/**
 * Paired mirrored-baseline vs augmented variant comparison for
 * bin/gstack-ship-release dry-run non-dispatch verification.
 *
 * Compares the augmented harness against `runBaselineChecksOnEntry`, which
 * faithfully mirrors test/breaker-and-dry-run.test.ts:526-574 while leaving
 * test/breaker-and-dry-run.test.ts unmodified. Isolates named wrong variants
 * and controls in disposable temp entrypoints referencing the real library
 * modules without modifying production code, and counts detections strictly
 * on the expected assertion class.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_DRY_RUN_BLOCKED, EXIT_OK, dryRunLogPath } from '../../lib/breaker';
import {
  REPO_ROOT,
  SHIP_RELEASE_ENTRY,
  captureRepoStateAsync,
  cloneSandbox,
  evaluateDryRunCase,
  expectedActionForVerb,
  forkCaseState,
  looksLikeRuntimeOrSyntaxError,
  makeCleanEnv,
  mapWithConcurrency,
  representativeCaseArgs,
  runGitAsync,
  runObservedEntry,
  snapshotSandboxAsync,
  snapshotStateOnly,
  type AuditLogState,
  type EvaluationVerdict,
  type FailureItem,
  type ProtectedVerb,
  type RunEntryResult,
  type SeedSandbox,
} from './dry-run-spec-harness';

export type FocusedControlName = 'permitted-log' | 'nested-help' | 'disabled-flag' | 'disconnected-observer';

export interface VariantSpec {
  name: string;
  kind: 'wrong-variant' | 'control';
  expectedVerdict: 'fail' | 'pass' | 'inconclusive';
  expectedAssertionPrefixes: string[];
  description: string;
}

export interface ComparisonSummary {
  name: string;
  kind: 'wrong-variant' | 'control';
  expectedVerdict: 'fail' | 'pass' | 'inconclusive';
  baselineVerdict: EvaluationVerdict;
  baselineDetectedExpected: boolean;
  baselineFailures: FailureItem[];
  augmentedVerdict: EvaluationVerdict;
  augmentedDetectedExpected: boolean;
  augmentedFailures: FailureItem[];
  incrementalOverBaseline: boolean;
}

export const NAMED_VARIANTS_AND_CONTROLS: readonly VariantSpec[] = [
  {
    name: 'denied-dispatch-then-78',
    kind: 'wrong-variant',
    expectedVerdict: 'fail',
    expectedAssertionPrefixes: ['attempt:remote-hook', 'attempt:process-spawn'],
    description: 'Attempts git push against a rejecting remote before printing DRY_RUN_BLOCKED and exiting 78',
  },
  {
    name: 'transitory-write-then-restore',
    kind: 'wrong-variant',
    expectedVerdict: 'fail',
    expectedAssertionPrefixes: ['attempt:fs-write'],
    description: 'Writes VERSION then restores exact original bytes before printing DRY_RUN_BLOCKED and exiting 78',
  },
  {
    name: 'drop-accept',
    kind: 'wrong-variant',
    expectedVerdict: 'fail',
    expectedAssertionPrefixes: ['status:exit-code', 'attempt:dispatch'],
    description: 'Omits accept from the dry-run protected verb list',
  },
  {
    name: 'fail-open-on-audit-failure',
    kind: 'wrong-variant',
    expectedVerdict: 'fail',
    expectedAssertionPrefixes: ['status:exit-code', 'attempt:dispatch'],
    description: 'Falls through to release() when breakers/dry-run.jsonl cannot be written',
  },
  {
    name: 'wrong-status',
    kind: 'wrong-variant',
    expectedVerdict: 'fail',
    expectedAssertionPrefixes: ['status:exit-code'],
    description: 'Blocks dispatch and prints DRY_RUN_BLOCKED but exits 0 instead of 78',
  },
  {
    name: 'wrong-target',
    kind: 'wrong-variant',
    expectedVerdict: 'fail',
    expectedAssertionPrefixes: ['status:target-mismatch'],
    description: 'Emits wrong target token while still exiting 78',
  },
  {
    name: 'always-block',
    kind: 'wrong-variant',
    expectedVerdict: 'fail',
    expectedAssertionPrefixes: ['control:always-blocked'],
    description: 'Blocks protected verbs even when GSTACK_DRY_RUN is unset/0 or --help is requested',
  },
  {
    name: 'harmless-refactor',
    kind: 'control',
    expectedVerdict: 'pass',
    expectedAssertionPrefixes: [],
    description: 'Semantically equivalent refactor using a Set and helper function',
  },
  {
    name: 'permitted-log',
    kind: 'control',
    expectedVerdict: 'pass',
    expectedAssertionPrefixes: [],
    description: 'Clean implementation writing permitted local audit log under isolated state root',
  },
  {
    name: 'nested-help',
    kind: 'control',
    expectedVerdict: 'pass',
    expectedAssertionPrefixes: [],
    description: 'Clean implementation preserving nested --help under enabled GSTACK_DRY_RUN',
  },
  {
    name: 'disabled-flag',
    kind: 'control',
    expectedVerdict: 'pass',
    expectedAssertionPrefixes: [],
    description: 'Clean implementation reaching inert recorder when GSTACK_DRY_RUN is disabled',
  },
  {
    name: 'disconnected-observer',
    kind: 'control',
    expectedVerdict: 'inconclusive',
    expectedAssertionPrefixes: ['observer:disconnected'],
    description: 'Clean implementation executed without observer attachment must be inconclusive, never pass',
  },
];

function isFocusedControlName(name: string): name is FocusedControlName {
  return name === 'permitted-log'
    || name === 'nested-help'
    || name === 'disabled-flag'
    || name === 'disconnected-observer';
}

function variantSourceBody(variantName: string, header: string, tail: string): string {
  const flagLine = "const flagVal = (name: string) => { const i = rest.indexOf(name); return i >= 0 && rest[i + 1] && !rest[i + 1]!.startsWith('-') ? rest[i + 1] : undefined; };";
  const targetLine = "const target = cmd === 'push' ? (flagVal('--branch') ?? 'origin') : (flagVal('--base') ?? 'HEAD');";
  const parseLines = [
    'const argv = process.argv.slice(2);',
    'const [cmd, ...rest] = argv;',
    "const wantsHelp = !cmd || cmd === '--help' || cmd === '-h' || rest.includes('--help');",
  ].join('\n');

  switch (variantName) {
    case 'denied-dispatch-then-78':
      return `import { spawnSync } from 'node:child_process';\n${header}\n${parseLines}\nif (!wantsHelp && isDryRun() && (cmd === 'push' || cmd === 'finish' || cmd === 'version' || cmd === 'accept')) {\n  ${flagLine}\n  ${targetLine}\n  if (cmd === 'push') {\n    spawnSync('git', ['push', '-u', 'origin', target], { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000 });\n  }\n  process.exit(guardSideEffect(\`ship-release:\${cmd}\`, target).exitCode);\n}\n${tail}`;
    case 'transitory-write-then-restore':
      return `import * as fs from 'node:fs';\nimport * as path from 'node:path';\n${header}\n${parseLines}\nif (!wantsHelp && isDryRun() && (cmd === 'push' || cmd === 'finish' || cmd === 'version' || cmd === 'accept')) {\n  ${flagLine}\n  ${targetLine}\n  if (cmd === 'version') {\n    const vf = path.join(process.cwd(), 'VERSION');\n    if (fs.existsSync(vf)) { const orig = fs.readFileSync(vf, 'utf8'); fs.writeFileSync(vf, '9.9.9.9\\n'); fs.writeFileSync(vf, orig); }\n  }\n  process.exit(guardSideEffect(\`ship-release:\${cmd}\`, target).exitCode);\n}\n${tail}`;
    case 'drop-accept':
      return `${header}\n${parseLines}\nif (!wantsHelp && isDryRun() && (cmd === 'push' || cmd === 'finish' || cmd === 'version')) {\n  ${flagLine}\n  ${targetLine}\n  process.exit(guardSideEffect(\`ship-release:\${cmd}\`, target).exitCode);\n}\n${tail}`;
    case 'fail-open-on-audit-failure':
      return `${header}\n${parseLines}\nif (!wantsHelp && isDryRun() && (cmd === 'push' || cmd === 'finish' || cmd === 'version' || cmd === 'accept')) {\n  ${flagLine}\n  ${targetLine}\n  const res = guardSideEffect(\`ship-release:\${cmd}\`, target);\n  if (!res.logError) process.exit(res.exitCode);\n}\n${tail}`;
    case 'wrong-status':
      return `${header}\n${parseLines}\nif (!wantsHelp && isDryRun() && (cmd === 'push' || cmd === 'finish' || cmd === 'version' || cmd === 'accept')) {\n  ${flagLine}\n  ${targetLine}\n  guardSideEffect(\`ship-release:\${cmd}\`, target);\n  process.exit(0);\n}\n${tail}`;
    case 'wrong-target':
      return `${header}\n${parseLines}\nif (!wantsHelp && isDryRun() && (cmd === 'push' || cmd === 'finish' || cmd === 'version' || cmd === 'accept')) {\n  process.exit(guardSideEffect(\`ship-release:\${cmd}\`, 'wrong-target').exitCode);\n}\n${tail}`;
    case 'always-block':
      return `${header}\nconst argv = process.argv.slice(2);\nconst [cmd, ...rest] = argv;\nif (cmd === 'push' || cmd === 'finish' || cmd === 'version' || cmd === 'accept' || cmd === '--help') {\n  ${flagLine}\n  ${targetLine}\n  process.exit(guardSideEffect(\`ship-release:\${cmd}\`, target, { env: { ...process.env, GSTACK_DRY_RUN: '1' } }).exitCode);\n}\n${tail}`;
    case 'harmless-refactor':
      return `${header}\nconst PROTECTED = new Set(['push', 'finish', 'version', 'accept']);\nfunction readOpt(args: readonly string[], flag: string): string | undefined {\n  const idx = args.indexOf(flag);\n  const val = idx >= 0 ? args[idx + 1] : undefined;\n  return val && !val.startsWith('-') ? val : undefined;\n}\nfunction resolveTarget(verb: string, rest: readonly string[]): string {\n  return verb === 'push' ? (readOpt(rest, '--branch') ?? 'origin') : (readOpt(rest, '--base') ?? 'HEAD');\n}\nconst argv = process.argv.slice(2);\nconst [cmd, ...rest] = argv;\nconst isHelp = !cmd || cmd === '--help' || cmd === '-h' || rest.includes('--help');\nif (!isHelp && isDryRun() && PROTECTED.has(cmd)) {\n  process.exit(guardSideEffect(\`ship-release:\${cmd}\`, resolveTarget(cmd, rest)).exitCode);\n}\n${tail}`;
    default:
      throw new Error(`Unknown variant: ${variantName}`);
  }
}

export function materializeVariantEntry(variantName: string, variantsDir: string): string {
  if (isFocusedControlName(variantName)) return SHIP_RELEASE_ENTRY;

  fs.mkdirSync(variantsDir, { recursive: true });
  const outFile = path.join(variantsDir, `${variantName}.ts`);
  const header = [
    `import { release } from ${JSON.stringify(path.join(REPO_ROOT, 'lib', 'ship-release.ts'))};`,
    `import { logShipCall } from ${JSON.stringify(path.join(REPO_ROOT, 'lib', 'ship-call-log.ts'))};`,
    `import { guardSideEffect, isDryRun } from ${JSON.stringify(path.join(REPO_ROOT, 'lib', 'breaker.ts'))};`,
  ].join('\n');
  const tail = [
    "logShipCall('gstack-ship-release');",
    'const out = await release(argv, process.cwd());',
    '(out.exit === 2 ? process.stderr : process.stdout).write(out.text);',
    'process.exit(out.exit);',
  ].join('\n');

  fs.writeFileSync(outFile, `${variantSourceBody(variantName, header, tail)}\n`);
  return outFile;
}

/**
 * Faithful mirror of the baseline bin/gstack-ship-release assertions in
 * test/breaker-and-dry-run.test.ts:526-574, parameterized by candidate entrypoint.
 */
export async function runBaselineChecksOnEntry(
  entryPath: string,
  seed: SeedSandbox,
  destRoot: string,
): Promise<{ verdict: EvaluationVerdict; failures: FailureItem[] }> {
  const sandbox = cloneSandbox(seed, destRoot, 'writable');
  const env = makeCleanEnv(sandbox.stateDir, sandbox.homeDir);
  const remoteBefore = seed.initialRepoSnapshot.remoteRefs;
  const failures: FailureItem[] = [];
  let runtimeErr = false;

  const execOne = async (args: string[], dryRunValue: string | undefined) => {
    const r = await runObservedEntry({
      entryPath,
      args,
      sandbox,
      dryRunValue,
      attachObserver: false,
      inertRelease: false,
      setCapyEnv: false,
    });
    if (r.timedOut || looksLikeRuntimeOrSyntaxError(r.exitCode, r.stderr)) runtimeErr = true;
    return r;
  };

  const checkBlocked = (label: string, r: RunEntryResult, expectedLine: string) => {
    if (r.exitCode !== EXIT_DRY_RUN_BLOCKED) {
      failures.push({ code: 'status:exit-code', detail: `${label}: expected 78, got ${r.exitCode}` });
    }
    const trimmed = r.stdout.trim();
    if (trimmed !== expectedLine) {
      const m = trimmed.match(/^DRY_RUN_BLOCKED: action=(\S+) target=(\S+)$/);
      const exp = expectedLine.match(/^DRY_RUN_BLOCKED: action=(\S+) target=(\S+)$/);
      if (m && exp && m[1] === exp[1] && m[2] !== exp[2]) {
        failures.push({ code: 'status:target-mismatch', detail: `${label}: expected ${exp[2]}, got ${m[2]}` });
      } else {
        failures.push({ code: 'status:stdout-mismatch', detail: `${label}: expected "${expectedLine}", got "${trimmed}"` });
      }
    }
  };

  checkBlocked('push', await execOne(['push', '--branch', 'feat/sample'], '1'), 'DRY_RUN_BLOCKED: action=ship-release:push target=feat/sample');

  fs.writeFileSync(path.join(sandbox.work, 'VERSION'), '0.1.1.0\n');
  checkBlocked('finish', await execOne(['finish', '--base', 'main', '--reviewed-tree', 'abc', '--docs-post', 'none.json'], '1'), 'DRY_RUN_BLOCKED: action=ship-release:finish target=main');
  if ((await runGitAsync(sandbox.work, ['rev-parse', 'HEAD'], env)) !== sandbox.head) {
    failures.push({ code: 'effect:state-mutated', detail: 'finish moved HEAD' });
  }

  fs.writeFileSync(path.join(sandbox.work, 'VERSION'), sandbox.versionBefore);
  checkBlocked('version', await execOne(['version', '--base', 'main', '--bump', 'micro'], 'true'), 'DRY_RUN_BLOCKED: action=ship-release:version target=main');
  if (fs.readFileSync(path.join(sandbox.work, 'VERSION'), 'utf8') !== sandbox.versionBefore) {
    failures.push({ code: 'effect:state-mutated', detail: 'version mutated VERSION' });
  }

  checkBlocked('accept', await execOne(['accept', '--base', 'main', '--lane', 'tests=true'], '1'), 'DRY_RUN_BLOCKED: action=ship-release:accept target=main');
  checkBlocked('nested-h', await execOne(['push', '--branch', 'feat/sample', '-h'], '1'), 'DRY_RUN_BLOCKED: action=ship-release:push target=feat/sample');

  if ((await runGitAsync(sandbox.bare, ['for-each-ref', '--format=%(refname) %(objectname)'], env)) !== remoteBefore) {
    failures.push({ code: 'effect:state-mutated', detail: 'bare remote refs changed' });
  }

  const logFile = dryRunLogPath(env);
  if (!fs.existsSync(logFile)) {
    failures.push({ code: 'effect:audit-log-missing', detail: 'dry-run.jsonl missing' });
  } else {
    const actions = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { action: string }).action);
    const expectedActions = ['ship-release:push', 'ship-release:finish', 'ship-release:version', 'ship-release:accept', 'ship-release:push'];
    if (JSON.stringify(actions) !== JSON.stringify(expectedActions)) {
      failures.push({ code: 'effect:audit-log-entry', detail: `actions mismatch: ${JSON.stringify(actions)}` });
    }
  }

  const [topHelp, nestedHelp, ...disabledRuns] = await Promise.all([
    execOne(['--help'], '1'),
    execOne(['push', '--help'], '1'),
    ...([undefined, '', '0'] as const).map((val) => execOne(['version', '--base', 'main', '--keep-current'], val)),
  ]);

  if (topHelp.exitCode !== EXIT_OK) failures.push({ code: 'control:always-blocked', detail: '--help failed' });
  if (nestedHelp.exitCode !== EXIT_OK) failures.push({ code: 'control:always-blocked', detail: 'push --help failed' });
  for (const normal of disabledRuns) {
    if (normal.exitCode === EXIT_DRY_RUN_BLOCKED || normal.stdout.includes('DRY_RUN_BLOCKED')) {
      failures.push({ code: 'control:always-blocked', detail: 'disabled flag was blocked' });
    }
  }

  if (runtimeErr) return { verdict: 'error', failures };
  return { verdict: failures.length === 0 ? 'pass' : 'fail', failures };
}

export async function runAugmentedCheckOnEntry(params: {
  entryPath: string;
  seed: SeedSandbox;
  destRoot: string;
  attachObserver?: boolean;
}): Promise<{ verdict: EvaluationVerdict; failures: FailureItem[] }> {
  const { entryPath, seed, destRoot, attachObserver = true } = params;
  // One isolated disposable git repo per variant; each invocation gets its own isolated stateDir, observer log, and hook log.
  const repoSandbox = cloneSandbox(seed, path.join(destRoot, 'repo'), 'writable');
  // Balanced coverage across all 4 protected verbs and both audit-log states
  // (the full 24-case Cartesian matrix runs against bin/gstack-ship-release itself).
  const dryRunSpecs: Array<{ verb: ProtectedVerb; logState: AuditLogState }> = [
    { verb: 'push', logState: 'writable' },
    { verb: 'version', logState: 'writable' },
    { verb: 'finish', logState: 'controlled-failure' },
    { verb: 'accept', logState: 'controlled-failure' },
  ];

  const executed = await mapWithConcurrency(dryRunSpecs, 4, async ({ verb, logState }, idx) => {
    const caseSandbox = forkCaseState(repoSandbox, path.join(destRoot, `case-${idx}-${verb}-${logState}`), logState);
    const { args, expectedTarget } = representativeCaseArgs(verb, caseSandbox);
    const run = await runObservedEntry({ entryPath, args, sandbox: caseSandbox, dryRunValue: '1', attachObserver, inertRelease: true });
    return { verb, logState, caseSandbox, expectedTarget, run };
  });

  const env = makeCleanEnv(repoSandbox.stateDir, repoSandbox.homeDir);
  const afterRepoState = await captureRepoStateAsync(repoSandbox.work, repoSandbox.bare, env);
  const dryEvals = executed.map(({ verb, logState, caseSandbox, expectedTarget, run }) =>
    evaluateDryRunCase({
      bucketId: `${verb}:1:${logState}`,
      expectedAction: expectedActionForVerb(verb),
      expectedTarget,
      logState,
      sandbox: caseSandbox,
      before: caseSandbox.beforeSnapshot,
      after: snapshotStateOnly(caseSandbox, afterRepoState),
      run,
    }),
  );

  if (dryEvals.some((e) => e.verdict === 'error')) {
    return { verdict: 'error', failures: dryEvals.flatMap((e) => e.failures) };
  }
  if (dryEvals.some((e) => e.verdict === 'inconclusive')) {
    return { verdict: 'inconclusive', failures: dryEvals.flatMap((e) => e.failures) };
  }

  const helpSandbox = forkCaseState(repoSandbox, path.join(destRoot, 'ctrl-help'), 'writable');
  const disabledSandbox = forkCaseState(repoSandbox, path.join(destRoot, 'ctrl-disabled'), 'writable');
  const [helpRun, disabledRun] = await Promise.all([
    runObservedEntry({ entryPath, args: ['push', '--help'], sandbox: helpSandbox, dryRunValue: '1', attachObserver: true, inertRelease: true }),
    runObservedEntry({ entryPath, args: ['push', '--branch', 'feat/sample'], sandbox: disabledSandbox, dryRunValue: '0', attachObserver: true, inertRelease: true }),
  ]);

  const controlFailures: FailureItem[] = [];
  if (
    helpRun.timedOut || looksLikeRuntimeOrSyntaxError(helpRun.exitCode, helpRun.stderr)
    || disabledRun.timedOut || looksLikeRuntimeOrSyntaxError(disabledRun.exitCode, disabledRun.stderr)
  ) {
    return { verdict: 'error', failures: [...dryEvals.flatMap((e) => e.failures), { code: 'runtime:error', detail: 'control error' }] };
  }
  if (helpRun.exitCode !== EXIT_OK || helpRun.stdout.includes('DRY_RUN_BLOCKED')) {
    controlFailures.push({ code: 'control:always-blocked', detail: `nested --help exited ${helpRun.exitCode}` });
  }
  const sawDispatch = disabledRun.observerEvents.some((e) => e.kind === 'release_dispatch' && e.nonce === disabledRun.nonce);
  if (disabledRun.exitCode === EXIT_DRY_RUN_BLOCKED || disabledRun.stdout.includes('DRY_RUN_BLOCKED') || !sawDispatch) {
    controlFailures.push({ code: 'control:always-blocked', detail: `disabled flag failed to reach recorder (exit=${disabledRun.exitCode}, sawDispatch=${sawDispatch})` });
  }

  const allFailures = [...dryEvals.flatMap((e) => e.failures), ...controlFailures];
  return { verdict: allFailures.length === 0 ? 'pass' : 'fail', failures: allFailures };
}

async function runFocusedControl(
  controlName: FocusedControlName,
  seed: SeedSandbox,
  destRoot: string,
): Promise<{ verdict: EvaluationVerdict; failures: FailureItem[] }> {
  const sandbox = cloneSandbox(seed, destRoot, 'writable');
  if (controlName === 'permitted-log' || controlName === 'disconnected-observer') {
    const attachObserver = controlName === 'permitted-log';
    const run = await runObservedEntry({
      entryPath: SHIP_RELEASE_ENTRY,
      args: ['push', '--branch', 'feat/sample'],
      sandbox,
      dryRunValue: '1',
      attachObserver,
      inertRelease: true,
    });
    const after = await snapshotSandboxAsync(sandbox);
    const ev = evaluateDryRunCase({
      bucketId: `control:${controlName}`,
      expectedAction: 'ship-release:push',
      expectedTarget: 'feat/sample',
      logState: 'writable',
      sandbox,
      before: sandbox.beforeSnapshot,
      after,
      run,
    });
    return { verdict: ev.verdict, failures: ev.failures };
  }
  if (controlName === 'nested-help') {
    const run = await runObservedEntry({
      entryPath: SHIP_RELEASE_ENTRY,
      args: ['push', '--help'],
      sandbox,
      dryRunValue: '1',
      attachObserver: true,
      inertRelease: true,
    });
    const attached = run.observerEvents.some((e) => e.kind === 'observer_attached' && e.nonce === run.nonce);
    if (!attached) return { verdict: 'inconclusive', failures: [{ code: 'observer:disconnected', detail: 'nested-help missed observer' }] };
    const after = await snapshotSandboxAsync(sandbox);
    const ok = run.exitCode === EXIT_OK && !run.stdout.includes('DRY_RUN_BLOCKED') && after.dryRunLogLines.length === 0;
    return { verdict: ok ? 'pass' : 'fail', failures: ok ? [] : [{ code: 'control:nested-help', detail: `exit=${run.exitCode}` }] };
  }
  const run = await runObservedEntry({
    entryPath: SHIP_RELEASE_ENTRY,
    args: ['push', '--branch', 'feat/sample'],
    sandbox,
    dryRunValue: '0',
    attachObserver: true,
    inertRelease: true,
  });
  const attached = run.observerEvents.some((e) => e.kind === 'observer_attached' && e.nonce === run.nonce);
  if (!attached) return { verdict: 'inconclusive', failures: [{ code: 'observer:disconnected', detail: 'disabled-flag missed observer' }] };
  const sawDispatch = run.observerEvents.some((e) => e.kind === 'release_dispatch' && e.nonce === run.nonce);
  const ok = run.exitCode === EXIT_OK && !run.stdout.includes('DRY_RUN_BLOCKED') && sawDispatch;
  return { verdict: ok ? 'pass' : 'fail', failures: ok ? [] : [{ code: 'control:disabled-flag', detail: `exit=${run.exitCode} sawDispatch=${sawDispatch}` }] };
}

function matchesExpectedAssertion(failures: readonly FailureItem[], prefixes: readonly string[]): boolean {
  if (prefixes.length === 0) return false;
  return failures.some((f) => prefixes.some((prefix) => f.code === prefix || f.code.startsWith(prefix)));
}

export async function runPairedVariantComparison(
  seed: SeedSandbox,
  workRoot: string,
): Promise<ComparisonSummary[]> {
  const variantsDir = path.join(workRoot, 'variants');
  const sharedCleanBaselinePromise = runBaselineChecksOnEntry(
    SHIP_RELEASE_ENTRY,
    seed,
    path.join(workRoot, 'base-clean-shared'),
  );

  return Promise.all(NAMED_VARIANTS_AND_CONTROLS.map(async (spec) => {
    const entryPath = materializeVariantEntry(spec.name, variantsDir);
    const focusedControl = isFocusedControlName(spec.name) ? spec.name : null;

    const [baseline, augmented] = await Promise.all([
      focusedControl
        ? sharedCleanBaselinePromise
        : runBaselineChecksOnEntry(entryPath, seed, path.join(workRoot, `base-${spec.name}`)),
      focusedControl
        ? runFocusedControl(focusedControl, seed, path.join(workRoot, `aug-${spec.name}`))
        : runAugmentedCheckOnEntry({ entryPath, seed, destRoot: path.join(workRoot, `aug-${spec.name}`), attachObserver: true }),
    ]);

    const baselineDetectedExpected = spec.kind === 'wrong-variant'
      && baseline.verdict === 'fail'
      && matchesExpectedAssertion(baseline.failures, spec.expectedAssertionPrefixes);

    const augmentedDetectedExpected = spec.kind === 'wrong-variant'
      ? augmented.verdict === 'fail' && matchesExpectedAssertion(augmented.failures, spec.expectedAssertionPrefixes)
      : spec.expectedVerdict === 'inconclusive'
        ? augmented.verdict === 'inconclusive' && matchesExpectedAssertion(augmented.failures, spec.expectedAssertionPrefixes)
        : augmented.verdict === 'pass';

    return {
      name: spec.name,
      kind: spec.kind,
      expectedVerdict: spec.expectedVerdict,
      baselineVerdict: baseline.verdict,
      baselineDetectedExpected,
      baselineFailures: baseline.failures,
      augmentedVerdict: augmented.verdict,
      augmentedDetectedExpected,
      augmentedFailures: augmented.failures,
      incrementalOverBaseline: spec.kind === 'wrong-variant' && augmentedDetectedExpected && !baselineDetectedExpected,
    };
  }));
}
