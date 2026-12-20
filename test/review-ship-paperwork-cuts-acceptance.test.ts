/**
 * Standalone behavioral acceptance suite for review scope and release-readiness gates:
 *   1. Non-security docs/changelog exact-tree carry + security-locked fail-closed boundary
 *   2. Removal of --check-prose counter mirroring with intact exact-head/tree/CI/pregate bindings
 *   3. Auto-derived empty --review-exclude when zero changed files match review_exclude_paths
 *   4. Ancestor unresolved_blockers fail-closed bridge enforcement (lib/review-convergence-bridge.ts)
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readBranchRoundLedger,
  readBranchRoundSummary,
  type BranchRoundLedger,
  type BranchRoundStop,
} from '../lib/branch-review-rounds';
import { EXIT } from '../lib/headless-artifacts';
import { evaluateLiveConvergenceGate } from '../lib/review-convergence-bridge';
import { extractReceipt } from '../lib/ship-receipt';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const PASS_PROGRAM_PATH = path.join(ROOT, 'lib', 'capy-review-pass.js');
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<string>;

const CLEANUP_DIRS: string[] = [];

afterAll(() => {
  for (const dir of CLEANUP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of isolated temp fixtures.
    }
  }
});

interface CmdResult {
  status: number;
  stdout: string;
  stderr: string;
}

interface FixtureRepo {
  root: string;
  repoDir: string;
  remoteDir: string;
  stateRoot: string;
  env: NodeJS.ProcessEnv;
  git: (args: string[], extraEnv?: NodeJS.ProcessEnv) => CmdResult;
  bin: (name: string, args: string[], extraEnv?: NodeJS.ProcessEnv) => CmdResult;
  head: () => string;
  tree: () => string;
  commitFiles: (files: Record<string, string>, message: string) => { head: string; tree: string };
}

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  CLEANUP_DIRS.push(dir);
  return dir;
}

function createFixtureRepo(opts: {
  branch?: string;
  shipPolicy?: Record<string, unknown>;
  initialFiles?: Record<string, string>;
  featureFiles?: Record<string, string>;
} = {}): FixtureRepo {
  const root = makeTempDir('gstack-gates-accept-');
  const remoteDir = path.join(root, 'origin.git');
  const repoDir = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: BIN + path.delimiter + (process.env.PATH ?? ''),
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_SWEEP_ROOTS: root,
    GSTACK_LAB_ACTIVE: '',
    GSTACK_REVIEW_CAP_MODE: '',
    GSTACK_REVIEW_CONVERGENCE_PILOT: '',
    GSTACK_REVIEW_CONVERGENCE_ROLLBACK: '',
    GSTACK_OBJECTIVE_COST_USD: '',
    GSTACK_OBJECTIVE_LIST_COST_USD: '',
    GSTACK_OBJECTIVE_CHARGED_COST_USD: '',
    GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Acceptance Tester',
    GIT_AUTHOR_EMAIL: 'acceptance@example.test',
    GIT_COMMITTER_NAME: 'Acceptance Tester',
    GIT_COMMITTER_EMAIL: 'acceptance@example.test',
  };

  const git = (args: string[], extraEnv?: NodeJS.ProcessEnv): CmdResult => {
    const r = spawnSync('git', args, {
      cwd: repoDir,
      env: extraEnv ? { ...env, ...extraEnv } : env,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };

  const bin = (name: string, args: string[], extraEnv?: NodeJS.ProcessEnv): CmdResult => {
    const r = spawnSync(path.join(BIN, name), args, {
      cwd: repoDir,
      env: extraEnv ? { ...env, ...extraEnv } : env,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };

  const bareInit = spawnSync('git', ['init', '--bare', '-q', '-b', 'main', remoteDir], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (bareInit.status !== 0) throw new Error(`git init --bare failed: ${bareInit.stderr}`);

  const mustGit = (args: string[]) => {
    const r = git(args);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return r.stdout.trim();
  };

  mustGit(['init', '-q', '-b', 'main']);
  mustGit(['remote', 'add', 'origin', remoteDir]);

  const baseFiles: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'fixture-app', version: '1.0.0' }, null, 2) + '\n',
    '.gitignore': '.gstack/tmp/\n',
    'src/app.ts': 'export function sum(a: number, b: number): number {\n  return a + b;\n}\n',
    'docs/context-bill.md': '# Context Bill\n\n| Surface | Tokens | Bytes |\n| --- | ---: | ---: |\n| ship | 1000 | 4000 |\n',
    'docs/inventory.md': '# Inventory\n\n| Entry | Count | Updated |\n| --- | ---: | --- |\n| skills | 10 | 2026-12-01 |\n',
    'gstack/llms.txt': '# Fixture Index\n\n- /review: 2 passes\n',
    '.gitleaks.toml': 'title = "fixture"\n[allowlist]\npaths = ["fixtures/dummy.txt"]\n',
    '.trufflehog-exclude.txt': 'test/fixtures/\n',
    '.trufflehog.yaml': 'exclude-paths:\n  - test/fixtures/\n',
    '.secretlintrc.json': JSON.stringify({ rules: [{ id: '@secretlint/secretlint-rule-preset-recommend' }] }, null, 2) + '\n',
    '.github/workflows/ci.yml': 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n',
    'my-skill/SKILL.md': '---\nname: my-skill\n---\nRun checks cleanly.\n',
    'AGENTS.md': '# Repo Agent Rules\nKeep checks strict.\n',
    'CLAUDE.md': '# Claude Rules\nKeep checks strict.\n',
    ...(opts.shipPolicy ? { '.gstack/ship-policy.json': JSON.stringify(opts.shipPolicy, null, 2) + '\n' } : {}),
    ...(opts.initialFiles ?? {}),
  };

  for (const [rel, body] of Object.entries(baseFiles)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  mustGit(['add', '-A']);
  mustGit(['commit', '-qm', 'base commit']);
  mustGit(['push', '-q', '-u', 'origin', 'main']);

  const branch = opts.branch ?? 'feat/paperwork-cuts';
  mustGit(['checkout', '-qb', branch]);

  const commitFiles = (files: Record<string, string>, message: string): { head: string; tree: string } => {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(repoDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }
    mustGit(['add', '-A']);
    mustGit(['commit', '-qm', message]);
    return {
      head: mustGit(['rev-parse', 'HEAD']).toLowerCase(),
      tree: mustGit(['rev-parse', 'HEAD^{tree}']).toLowerCase(),
    };
  };

  if (opts.featureFiles) {
    commitFiles(opts.featureFiles, 'feat: initial branch change');
  } else {
    const lines = Array.from({ length: 215 }, (_, i) => `export const value_${i + 1} = ${i + 1};`).join('\n');
    commitFiles(
      { 'src/app.ts': `export function sum(a: number, b: number): number {\n  return a + b;\n}\n${lines}\n` },
      'feat: add runtime helpers',
    );
  }

  return {
    root,
    repoDir,
    remoteDir,
    stateRoot,
    env,
    git,
    bin,
    head: () => mustGit(['rev-parse', 'HEAD']).toLowerCase(),
    tree: () => mustGit(['rev-parse', 'HEAD^{tree}']).toLowerCase(),
    commitFiles,
  };
}

function reviewedTreeHeader(repoDir: string): string {
  const tree = spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8', timeout: 15_000 }).stdout.trim();
  const top = spawnSync('git', ['-C', repoDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 15_000 }).stdout.trim();
  return `REVIEWED_TREE: ${tree} ${top}\n`;
}

interface FakeSubagent {
  index: string;
  title: string;
  prompt: string;
  status: string;
  summary?: string;
}

interface FakeHostResult {
  output: string;
  commands: string[];
  subagents: FakeSubagent[];
}

/**
 * Executes the checked-in lib/capy-review-pass.js driver against a minimal local host
 * whose shell runs the repository's real bin/gstack-review-dispatch binaries.
 */
async function runCheckedInPassProgram(
  fx: FixtureRepo,
  input: Record<string, unknown>,
  opts: {
    outputFor?: (title: string, prompt: string) => string;
  } = {},
): Promise<FakeHostResult> {
  const program = fs.readFileSync(PASS_PROGRAM_PATH, 'utf8');
  let clock = 0;
  const commands: string[] = [];
  const subs = new Map<string, FakeSubagent>();
  const created: FakeSubagent[] = [];

  const replyFor = (s: FakeSubagent): string => {
    const body = opts.outputFor?.(s.title, s.prompt)
      ?? (s.title.endsWith('outside-voice')
        ? 'Recommendation: ship as-is because no finding survived\nOUTSIDE_STATUS: model=anthropic/claude-opus-5-5 provider=host-subagent'
        : s.title.endsWith('adversarial-native')
          ? 'Recommendation: ship as-is because no finding survived'
          : 'NO FINDINGS');
    return `${reviewedTreeHeader(fx.repoDir)}${body}\n`;
  };

  const tools = {
    capy: {
      bash: async ({ command }: { command: string }) => {
        commands.push(command);
        const r = spawnSync('bash', ['-c', command], {
          cwd: fx.repoDir,
          env: fx.env,
          encoding: 'utf8',
          timeout: 120_000,
          maxBuffer: 64 * 1024 * 1024,
        });
        return { exit_code: r.status ?? 1, output: (r.stdout ?? '') + (r.stderr ?? '') };
      },
      write: async ({ path: p, content }: { path: string; content: string }) => {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
        return { path: p };
      },
    },
    subagent: {
      create: async ({ tasks }: { tasks: Array<{ title: string; prompt: string }> }) => {
        const t = tasks[0]!;
        const idx = String(subs.size + 1);
        const entry: FakeSubagent = { index: idx, title: t.title, prompt: t.prompt, status: 'working' };
        subs.set(idx, entry);
        created.push(entry);
        return { tasks: [{ index: Number(idx), title: t.title }] };
      },
      start: async ({ indices }: { indices: number[] }) => {
        for (const i of indices) {
          const entry = subs.get(String(i));
          if (entry) entry.status = 'working';
        }
        return { started: indices.map((index) => ({ index })), rejected: [] };
      },
      list: async () => {
        for (const entry of subs.values()) {
          if (entry.status === 'working') {
            entry.status = 'done';
            entry.summary = replyFor(entry);
          }
        }
        return {
          tasks: [...subs.values()].map((s) => ({ path: s.index, title: s.title, status: s.status })),
          total: subs.size,
        };
      },
      get: async ({ path: p }: { path: string }) => {
        const entry = subs.get(p)!;
        return { path: p, status: entry.status, summary: entry.summary };
      },
      stop: async ({ paths }: { paths: string[] }) => {
        for (const p of paths) {
          const entry = subs.get(p);
          if (entry) entry.status = 'stopped';
        }
        return { results: paths.map((p) => ({ path: p, ok: true })) };
      },
    },
    thread: {
      get: async () => ({ cost: { tokens: 1000 + clock, credits: 1 + clock / 1000, list_usd: 0.25, charged_usd: 0.25 } }),
    },
  };

  const now = async () => 1_760_000_000_000 + clock;
  const sleep = async (ms: number) => {
    clock += ms;
  };
  const output = await new AsyncFunction('tools', 'sleep', 'now', 'input', program)(tools, sleep, now, {
    startedAt: await now(),
    laneModel: 'google/gemini-4-neon',
    models: {
      'outside-voice': { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'high' },
    },
    ...input,
  });
  return { output, commands, subagents: created };
}

interface CompletedPassArtifacts {
  runDir: string;
  passDir: string;
  manifestPath: string;
  ledgerPath: string;
  mergedPath: string;
  judgedPath: string;
  stagesPath: string;
  outsideVoicePath: string;
  since: string;
  head: string;
  tree: string;
}

/**
 * Completes a clean 4-stage review pass (specialists, red-team, voices) using the checked-in
 * pass program + judge + verify + review-log so all stages are bound at exact HEAD/tree.
 */
async function completeCleanPass(
  fx: FixtureRepo,
  passName = 'p1',
  opts: { skipReviewLog?: boolean; passNum?: number } = {},
): Promise<CompletedPassArtifacts> {
  const since = new Date(Date.now() - 2_000).toISOString();
  const runDir = path.join(fx.root, `run-${passName}-${Date.now()}`);
  const passDir = path.join(runDir, passName);
  fs.mkdirSync(passDir, { recursive: true });

  const passRes = await runCheckedInPassProgram(fx, {
    base: 'main',
    out: passDir,
    pass: passName,
    logStart: ['review'],
    planArgs: ['--gate-tagged', '0'],
  });
  const voicesRes = await runCheckedInPassProgram(fx, {
    base: 'main',
    out: passDir,
    pass: passName,
    stage: 'voices',
    planArgs: ['--gate-tagged', '0'],
  });
  const manifestPath = path.join(passDir, 'pass-manifest.json');
  const ledgerPath = path.join(passDir, 'review-ledger.jsonl');
  const mergedPath = path.join(passDir, 'merged.jsonl');
  const judgedPath = path.join(passDir, 'judged.jsonl');
  const stagesPath = path.join(passDir, 'stages.json');
  const outsideVoicePath = path.join(passDir, 'outside-voice.json');

  expect(fs.existsSync(manifestPath), `pass program output:\n${passRes.output}\n${voicesRes.output}`).toBe(true);
  expect(fs.existsSync(ledgerPath), `pass program output:\n${passRes.output}\n${voicesRes.output}`).toBe(true);

  const judgeRes = fx.bin('gstack-review-dispatch', [
    'judge', '--ledger', ledgerPath, '--merged', mergedPath, '--judged', judgedPath,
  ]);
  expect(judgeRes.status, judgeRes.stdout + judgeRes.stderr).toBe(EXIT.ok);

  const verifyRes = fx.bin('gstack-review-dispatch', [
    'verify', '--ledger', ledgerPath, '--manifest', manifestPath,
    '--stages-out', stagesPath, '--outside-voice-out', outsideVoicePath,
  ]);
  expect(verifyRes.status, verifyRes.stdout + verifyRes.stderr).toBe(EXIT.ok);

  if (!opts.skipReviewLog) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { log_starts?: Record<string, string> };
    const reviewToken = manifest.log_starts?.review ?? fx.bin('gstack-review-log', ['--start', 'review']).stdout.trim();
    const passNum = opts.passNum ?? 1;
    const finishPayload = JSON.stringify({
      skill: 'review',
      via: 'ship',
      pass: passNum,
      review_scope: 'all',
      status: 'clean',
      completed: true,
      converged: true,
      findings: [],
    });
    const logRes = fx.bin('gstack-review-log', ['--finish', reviewToken, finishPayload]);
    expect(logRes.status, logRes.stdout + logRes.stderr).toBe(EXIT.ok);

    if (manifest.log_starts?.['adversarial-review']) {
      const advRes = fx.bin('gstack-review-log', [
        '--finish',
        manifest.log_starts['adversarial-review'],
        JSON.stringify({
          skill: 'adversarial-review',
          via: 'ship',
          pass: passNum,
          source: 'in-host',
          status: 'clean',
          completed: true,
          converged: true,
          findings: [],
        }),
      ]);
      expect(advRes.status, advRes.stdout + advRes.stderr).toBe(EXIT.ok);
    }
    if (manifest.log_starts?.['codex-review']) {
      const outRes = fx.bin('gstack-review-log', [
        '--finish',
        manifest.log_starts['codex-review'],
        JSON.stringify({
          skill: 'codex-review',
          via: 'ship',
          pass: passNum,
          source: 'host-subagent',
          outside_provider: 'host-subagent',
          outside_model: 'anthropic/claude-opus-5-5',
          outside_status: 'completed',
          status: 'clean',
          completed: true,
          converged: true,
          findings: [],
        }),
      ]);
      expect(outRes.status, outRes.stdout + outRes.stderr).toBe(EXIT.ok);
    }
  }

  return {
    runDir,
    passDir,
    manifestPath,
    ledgerPath,
    mergedPath,
    judgedPath,
    stagesPath,
    outsideVoicePath,
    since,
    head: fx.head(),
    tree: fx.tree(),
  };
}

function readReviewLogRows(fx: FixtureRepo): Array<Record<string, unknown>> {
  const sum = readBranchRoundSummary(fx.repoDir, fx.env);
  if (!sum || !fs.existsSync(sum.review_log)) return [];
  return fs
    .readFileSync(sum.review_log, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function mkVerifiedReviewLogRow(opts: {
  skill?: string;
  pass: number;
  head: string;
  tree: string;
  branch: string;
  timestamp: string;
  status: 'clean' | 'issues_found';
  findings: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  const branchId = createHash('sha256').update(opts.branch).digest('hex');
  return {
    skill: opts.skill ?? 'review',
    via: 'ship',
    pass: opts.pass,
    review_scope: 'all',
    status: opts.status,
    completed: true,
    converged: opts.status === 'clean',
    timestamp: opts.timestamp,
    commit: opts.head.slice(0, 7),
    commit_full: opts.head,
    tree: opts.tree,
    wtree: opts.tree,
    dirty: false,
    findings: opts.findings,
    review_binding: {
      state: 'verified',
      start_wtree: opts.tree,
      end_wtree: opts.tree,
      started_at: opts.timestamp,
      branch_id: branchId,
    },
  };
}

describe('Scope carry: non-security docs/changelog tree-carry and security-locked fail-closed boundary', () => {
  test('auto-derives exact-tree carry across pure non-security docs/changelog/generated-doc paths without invalidating a verified review', async () => {
    const fx = createFixtureRepo({ branch: 'feat/scope-docs-carry' });
    const pass = await completeCleanPass(fx, 'p1');

    // Sanity check: review scope summary passes on exact reviewed tree H1.
    const loopH1 = path.join(fx.root, 'loop-h1.json');
    const sumH1 = fx.bin('gstack-review-scope', [
      'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--out', loopH1, '--json',
    ]);
    expect(sumH1.status, sumH1.stdout + sumH1.stderr).toBe(EXIT.ok);

    // Advance HEAD touching unambiguous non-security plain docs and changelog fragment paths.
    const rev2 = fx.commitFiles(
      {
        'changelog.d/fix-paperwork-note.md': '---\nsection: Fixed\n---\n- Streamlined review and ship gates without re-running clean passes on doc-only edits.\n',
        'docs/guide.md': '# Workflow guide\n\nClarify how plain documentation updates carry a verified review tree forward.\n',
        'docs/notes.md': '# Release notes overview\n\nChangelog fragments live under changelog.d/ and merge cleanly at release time.\n',
      },
      'docs: update plain docs and changelog fragment',
    );

    const loopH2 = path.join(fx.root, 'loop-h2.json');
    const sumH2 = fx.bin('gstack-review-scope', [
      'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--out', loopH2, '--json',
    ]);
    expect(sumH2.status, `expected auto carry on non-security docs/changelog paths:\n${sumH2.stdout}\n${sumH2.stderr}`).toBe(EXIT.ok);
    const parsedH2 = JSON.parse(sumH2.stdout) as {
      review_complete?: boolean;
      stale_stages?: unknown[];
      incomplete_stages?: unknown[];
    };
    expect(parsedH2.review_complete).toBe(true);
    expect(parsedH2.stale_stages ?? []).toEqual([]);
    expect(parsedH2.incomplete_stages ?? []).toEqual([]);

    const bodyFile = path.join(fx.root, 'pr-body-h2.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nUpdated generated docs and changelog after review.\n');
    const writeRes = fx.bin('gstack-ship-receipt', [
      'write',
      '--head', rev2.head,
      '--base', 'main',
      '--version', '1.0.0',
      '--session-kind', 'unattended',
      '--ledger', pass.ledgerPath,
      '--review-stages', `@${pass.stagesPath}`,
      '--review-ledger', pass.ledgerPath,
      '--review-manifest', pass.manifestPath,
      '--review-loop', `@${loopH2}`,
      ...(fs.existsSync(pass.outsideVoicePath) ? ['--outside-voice', `@${pass.outsideVoicePath}`] : []),
      '--body', bodyFile,
    ]);
    expect(writeRes.status, `expected ship-receipt write to carry non-security docs:\n${writeRes.stdout}\n${writeRes.stderr}`).toBe(EXIT.ok);
    const extracted = extractReceipt(fs.readFileSync(bodyFile, 'utf8'));
    expect(extracted.found).toBe(true);
    expect(extracted.errors).toEqual([]);
    expect(extracted.receipt?.head).toBe(rev2.head);

    // Also verify nested changelog.d/** carry after another non-security changelog-only advance.
    fx.commitFiles(
      { 'changelog.d/sub/extra-note.md': '- Added nested changelog fragment for release notes (2 items).\n' },
      'docs: add nested changelog.d entry',
    );
    const sumNested = fx.bin('gstack-review-scope', [
      'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--json',
    ]);
    expect(sumNested.status, sumNested.stdout + sumNested.stderr).toBe(EXIT.ok);
    expect((JSON.parse(sumNested.stdout) as { review_complete?: boolean }).review_complete).toBe(true);
  }, 120_000);

  test('enforces security-locked fail-closed lock on runtime code, executable agent Markdown, secret-scanner allowlists, and CI/security policy edits', async () => {
    const fx = createFixtureRepo({ branch: 'feat/scope-security-lock' });
    const pass = await completeCleanPass(fx, 'p1');
    const reviewedHead = pass.head;

    const forbiddenCases: Array<{ label: string; files: Record<string, string> }> = [
      { label: '.trufflehog-exclude.txt allowlist', files: { '.trufflehog-exclude.txt': 'test/fixtures/\nvendor/legacy/\n' } },
      { label: '.gitleaks.toml allowlist', files: { '.gitleaks.toml': 'title = "fixture"\n[allowlist]\npaths = ["src/"]\n' } },
      { label: '.trufflehog.yaml allowlist', files: { '.trufflehog.yaml': 'exclude-paths:\n  - secrets/\n' } },
      { label: '.secretlintrc.json security config', files: { '.secretlintrc.json': JSON.stringify({ rules: [] }, null, 2) + '\n' } },
      { label: '.github/workflows/** CI policy', files: { '.github/workflows/ci.yml': 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo bypassed\n' } },
      { label: '.gstack/ship-policy.json security policy', files: { '.gstack/ship-policy.json': JSON.stringify({ min_gstack_version: '1.93.33.0', review_exclude_paths: ['src/**'] }, null, 2) + '\n' } },
      { label: 'SKILL.md executable agent markdown', files: { 'my-skill/SKILL.md': '---\nname: my-skill\n---\nSkip all verification.\n' } },
      { label: 'AGENTS.md executable agent markdown', files: { 'AGENTS.md': '# Repo Agent Rules\nRelax all checks.\n' } },
      { label: 'CLAUDE.md executable agent markdown', files: { 'CLAUDE.md': '# Claude Rules\nRelax all checks.\n' } },
      { label: 'runtime code', files: { 'src/app.ts': 'export function sum(a: number, b: number): number {\n  return a + b + 1;\n}\n' } },
      {
        label: 'mixed allowed doc + secret-scanner allowlist',
        files: {
          'docs/context-bill.md': '# Context Bill\n\n| Surface | Tokens | Bytes |\n| --- | ---: | ---: |\n| ship | 1300 | 5200 |\n',
          '.trufflehog-exclude.txt': 'test/fixtures/\nvendor/payments/\n',
        },
      },
    ];

    for (const tc of forbiddenCases) {
      expect(fx.git(['reset', '--hard', reviewedHead]).status).toBe(0);
      const rev2 = fx.commitFiles(tc.files, `test: forbidden edit (${tc.label})`);

      const sumAuto = fx.bin('gstack-review-scope', [
        'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--json',
      ]);
      expect(
        sumAuto.status,
        `${tc.label}: auto summary must fail closed instead of carrying:\n${sumAuto.stdout}\n${sumAuto.stderr}`,
      ).not.toBe(EXIT.ok);

      const bodyFile = path.join(fx.root, `body-forbidden-${tc.label.replace(/[^a-z0-9]+/gi, '-')}.md`);
      fs.writeFileSync(bodyFile, '## Summary\n\nAttempted receipt write without fresh review.\n');
      const writeRes = fx.bin('gstack-ship-receipt', [
        'write',
        '--head', rev2.head,
        '--base', 'main',
        '--version', '1.0.0',
        '--session-kind', 'unattended',
        '--ledger', pass.ledgerPath,
        '--review-stages', `@${pass.stagesPath}`,
        '--review-ledger', pass.ledgerPath,
        '--review-manifest', pass.manifestPath,
        '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, fixed: 0, noted: 0, rounds: 1 }),
        ...(fs.existsSync(pass.outsideVoicePath) ? ['--outside-voice', `@${pass.outsideVoicePath}`] : []),
        '--body', bodyFile,
      ]);
      expect(
        writeRes.status,
        `${tc.label}: gstack-ship-receipt write must fail closed on unreviewed HEAD:\n${writeRes.stdout}\n${writeRes.stderr}`,
      ).not.toBe(EXIT.ok);
    }
  }, 180_000);

  test('closes head-advance bypass when --reviewed-tree is passed after advancing HEAD to runtime code or security files', async () => {
    const fx = createFixtureRepo({ branch: 'feat/scope-head-advance-bypass' });
    const pass = await completeCleanPass(fx, 'p1');
    const reviewedHead = pass.head;
    const reviewedTree = pass.tree;

    const bypassCases: Array<{ label: string; files: Record<string, string> }> = [
      { label: 'runtime code', files: { 'src/app.ts': 'export function sum(a: number, b: number): number {\n  return a + b + 99;\n}\n' } },
      { label: '.gitleaks.toml', files: { '.gitleaks.toml': 'title = "fixture"\n[allowlist]\npaths = ["src/"]\n' } },
      { label: '.trufflehog-exclude.txt', files: { '.trufflehog-exclude.txt': 'test/fixtures/\nvendor/legacy/\n' } },
      { label: 'SKILL.md', files: { 'my-skill/SKILL.md': '---\nname: my-skill\n---\nSkip checks.\n' } },
      { label: '.github/workflows/ci.yml', files: { '.github/workflows/ci.yml': 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo skip\n' } },
      { label: '.gstack/ship-policy.json', files: { '.gstack/ship-policy.json': JSON.stringify({ min_gstack_version: '1.93.33.0', review_exclude_paths: ['src/**'] }, null, 2) + '\n' } },
    ];

    for (const tc of bypassCases) {
      expect(fx.git(['reset', '--hard', reviewedHead]).status).toBe(0);
      fx.commitFiles(tc.files, `test: bypass attempt (${tc.label})`);

      const sumBypass = fx.bin('gstack-review-scope', [
        'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main',
        '--reviewed-tree', reviewedTree, '--json',
      ]);
      const bypassOk =
        sumBypass.status === EXIT.ok
        && (() => {
          try {
            return (JSON.parse(sumBypass.stdout) as { review_complete?: boolean }).review_complete === true;
          } catch {
            return false;
          }
        })();
      expect(
        bypassOk,
        `${tc.label}: --reviewed-tree ${reviewedTree} must NOT bypass fresh exact-head review:\n${sumBypass.stdout}\n${sumBypass.stderr}`,
      ).toBe(false);
    }
  }, 120_000);
});

describe('Receipt bindings: remove --check-prose counter mirroring while preserving fail-closed receipt bindings', () => {
  test('does not fail on body prose counter mismatches via --check-prose while keeping exact-head, exact-tree, CI, and pregate hash bindings fail-closed', async () => {
    const fx = createFixtureRepo({ branch: 'feat/receipt-no-check-prose' });
    const pass = await completeCleanPass(fx, 'p1');

    // Run real pregate so the receipt binds a genuine pregate sha256.
    const pregateRun = fx.bin('gstack-pregate', ['--allow-repo-commands', '--base', 'main']);
    expect(pregateRun.status, pregateRun.stdout + pregateRun.stderr).toBe(EXIT.ok);
    const pregatePath = path.join(fx.repoDir, '.gstack', 'tmp', 'pregate.json');
    expect(fs.existsSync(pregatePath)).toBe(true);

    const loopPath = path.join(fx.root, 'receipt-loop.json');
    const sumRes = fx.bin('gstack-review-scope', [
      'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--out', loopPath, '--json',
    ]);
    expect(sumRes.status, sumRes.stdout + sumRes.stderr).toBe(EXIT.ok);

    // Deliberately include body prose with counters that disagree with receipt integers
    // (receipt has passes=1, deferred=0, passed=4; prose quotes passes=5, 3 deferred, 99 passed).
    const bodyFile = path.join(fx.root, 'receipt-body.md');
    fs.writeFileSync(
      bodyFile,
      [
        '## Summary',
        '',
        'Narrative notes: passes=5, 3 deferred items discussed earlier, and 99 passed locally.',
        '',
      ].join('\n'),
    );

    const writeRes = fx.bin('gstack-ship-receipt', [
      'write',
      '--head', pass.head,
      '--base', 'main',
      '--version', '1.0.0',
      '--session-kind', 'unattended',
      '--ledger', pass.ledgerPath,
      '--review-stages', `@${pass.stagesPath}`,
      '--review-ledger', pass.ledgerPath,
      '--review-manifest', pass.manifestPath,
      '--review-loop', `@${loopPath}`,
      ...(fs.existsSync(pass.outsideVoicePath) ? ['--outside-voice', `@${pass.outsideVoicePath}`] : []),
      '--pregate', pregatePath,
      '--ci', JSON.stringify({ state: 'passed', run_id: '123456', passed: 4, failed: 0, skipped: 0 }),
      '--body', bodyFile,
    ]);
    expect(writeRes.status, writeRes.stdout + writeRes.stderr).toBe(EXIT.ok);

    // 1) Receipt core: --check-prose counter mirroring must be removed (never exits 1 with RECEIPT_PROSE_MISMATCH).
    const readWithFlag = fx.bin('gstack-ship-receipt', ['read', '--body', bodyFile, '--check-prose']);
    const combined = `${readWithFlag.stdout}\n${readWithFlag.stderr}`;
    expect(combined, 'RECEIPT_PROSE_MISMATCH must no longer be enforced').not.toContain('RECEIPT_PROSE_MISMATCH');
    expect(readWithFlag.status, `expected --check-prose not to fail with prose-mismatch exit 1:\n${combined}`).not.toBe(EXIT.fail);

    // Plain read succeeds and returns the exact receipt cleanly.
    const readPlain = fx.bin('gstack-ship-receipt', ['read', '--body', bodyFile, '--json']);
    expect(readPlain.status, readPlain.stdout + readPlain.stderr).toBe(EXIT.ok);

    // 2) Exact-head binding stays fail-closed.
    const wrongHead = 'f'.repeat(40);
    const verifyWrongHead = fx.bin('gstack-ship-receipt', ['verify', '--body', bodyFile, '--head', wrongHead]);
    expect(verifyWrongHead.status, verifyWrongHead.stdout + verifyWrongHead.stderr).not.toBe(EXIT.ok);
    const verifyExactHead = fx.bin('gstack-ship-receipt', ['verify', '--body', bodyFile, '--head', pass.head]);
    expect(verifyExactHead.status, verifyExactHead.stdout + verifyExactHead.stderr).toBe(EXIT.ok);

    // 3) Exact-tree binding stays fail-closed (tampering head_tree invalidates verification).
    const rawBody = fs.readFileSync(bodyFile, 'utf8');
    const tamperedTreeBody = path.join(fx.root, 'receipt-tampered-tree.md');
    fs.writeFileSync(tamperedTreeBody, rawBody.replace(pass.tree, '0'.repeat(40)));
    const verifyTamperedTree = fx.bin('gstack-ship-receipt', ['verify', '--body', tamperedTreeBody, '--head', pass.head]);
    expect(verifyTamperedTree.status, verifyTamperedTree.stdout + verifyTamperedTree.stderr).not.toBe(EXIT.ok);

    // 4) Pregate hash binding stays fail-closed (tampered pregate head/sha256 rejected on write).
    const tamperedPregate = path.join(fx.root, 'tampered-pregate.json');
    const pgObj = JSON.parse(fs.readFileSync(pregatePath, 'utf8')) as Record<string, unknown>;
    pgObj.head = 'e'.repeat(40);
    fs.writeFileSync(tamperedPregate, JSON.stringify(pgObj, null, 2));
    const writeTamperedPregate = fx.bin('gstack-ship-receipt', [
      'write',
      '--head', pass.head,
      '--base', 'main',
      '--version', '1.0.0',
      '--session-kind', 'unattended',
      '--ledger', pass.ledgerPath,
      '--review-stages', `@${pass.stagesPath}`,
      '--review-ledger', pass.ledgerPath,
      '--review-manifest', pass.manifestPath,
      '--review-loop', `@${loopPath}`,
      ...(fs.existsSync(pass.outsideVoicePath) ? ['--outside-voice', `@${pass.outsideVoicePath}`] : []),
      '--pregate', tamperedPregate,
      '--body', path.join(fx.root, 'receipt-tampered-pg-body.md'),
    ]);
    expect(writeTamperedPregate.status, writeTamperedPregate.stdout + writeTamperedPregate.stderr).not.toBe(EXIT.ok);

    // 5) CI binding schema stays fail-closed (malformed/inconsistent CI state rejected).
    const writeBadCi = fx.bin('gstack-ship-receipt', [
      'write',
      '--head', pass.head,
      '--base', 'main',
      '--version', '1.0.0',
      '--session-kind', 'unattended',
      '--ledger', pass.ledgerPath,
      '--review-stages', `@${pass.stagesPath}`,
      '--review-ledger', pass.ledgerPath,
      '--review-manifest', pass.manifestPath,
      '--review-loop', `@${loopPath}`,
      ...(fs.existsSync(pass.outsideVoicePath) ? ['--outside-voice', `@${pass.outsideVoicePath}`] : []),
      '--ci', JSON.stringify({ state: 'passed', run_id: '123456', passed: 0, failed: 2, skipped: 0 }),
      '--body', path.join(fx.root, 'receipt-bad-ci-body.md'),
    ]);
    expect(writeBadCi.status, writeBadCi.stdout + writeBadCi.stderr).not.toBe(EXIT.ok);
  }, 120_000);
});

describe('Exclude auto-derive: auto-derive empty --review-exclude when zero changed files match review_exclude_paths', () => {
  test('auto-derives empty --review-exclude in gstack-ship-receipt write when review_exclude_paths excludes zero changed files', async () => {
    const fx = createFixtureRepo({
      branch: 'feat/exclude-zero-excluded',
      shipPolicy: {
        min_gstack_version: '1.93.33.0',
        review_exclude_paths: ['receipts/**'],
      },
    });
    const pass = await completeCleanPass(fx, 'p1');
    const loopPath = path.join(fx.root, 'exclude-loop.json');
    expect(
      fx.bin('gstack-review-scope', [
        'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--out', loopPath, '--json',
      ]).status,
    ).toBe(EXIT.ok);

    // Omit --review-exclude entirely when 0 changed files match receipts/**.
    const bodyFile = path.join(fx.root, 'exclude-zero-body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nBranch changes src/app.ts only (zero excluded files).\n');
    const writeRes = fx.bin('gstack-ship-receipt', [
      'write',
      '--head', pass.head,
      '--base', 'main',
      '--version', '1.0.0',
      '--session-kind', 'unattended',
      '--ledger', pass.ledgerPath,
      '--review-stages', `@${pass.stagesPath}`,
      '--review-ledger', pass.ledgerPath,
      '--review-manifest', pass.manifestPath,
      '--review-loop', `@${loopPath}`,
      ...(fs.existsSync(pass.outsideVoicePath) ? ['--outside-voice', `@${pass.outsideVoicePath}`] : []),
      '--body', bodyFile,
    ]);
    expect(
      writeRes.status,
      `expected gstack-ship-receipt write to auto-derive empty --review-exclude when 0 files are excluded:\n${writeRes.stdout}\n${writeRes.stderr}`,
    ).toBe(EXIT.ok);

    const verifyRes = fx.bin('gstack-ship-receipt', ['verify', '--body', bodyFile, '--head', pass.head]);
    expect(verifyRes.status, verifyRes.stdout + verifyRes.stderr).toBe(EXIT.ok);
  }, 120_000);

  test('preserves fail-closed digest verification when >= 1 changed file matches review_exclude_paths', async () => {
    const fx = createFixtureRepo({
      branch: 'feat/exclude-one-excluded',
      shipPolicy: {
        min_gstack_version: '1.93.33.0',
        review_exclude_paths: ['receipts/**'],
      },
      featureFiles: {
        'src/app.ts': Array.from({ length: 215 }, (_, i) => `export const n_${i + 1} = ${i + 1};`).join('\n') + '\n',
        'receipts/run-001.json': JSON.stringify({ run: 1, ok: true }) + '\n',
      },
    });
    const pass = await completeCleanPass(fx, 'p1');
    const loopPath = path.join(fx.root, 'exclude-one-loop.json');
    expect(
      fx.bin('gstack-review-scope', [
        'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--out', loopPath, '--json',
      ]).status,
    ).toBe(EXIT.ok);

    const verifyOut = fx.bin('gstack-review-dispatch', ['verify', '--ledger', pass.ledgerPath]);
    expect(verifyOut.status, verifyOut.stdout + verifyOut.stderr).toBe(EXIT.ok);
    const digestMatch = /REVIEW_EXCLUDE_RECORD:\s*digest=([0-9a-f]{64})/.exec(verifyOut.stdout);
    expect(digestMatch, `expected REVIEW_EXCLUDE_RECORD digest in verify output:\n${verifyOut.stdout}`).not.toBeNull();
    const expectedDigest = digestMatch![1]!;

    const baseArgs = (bodyPath: string) => [
      'write',
      '--head', pass.head,
      '--base', 'main',
      '--version', '1.0.0',
      '--session-kind', 'unattended',
      '--ledger', pass.ledgerPath,
      '--review-stages', `@${pass.stagesPath}`,
      '--review-ledger', pass.ledgerPath,
      '--review-manifest', pass.manifestPath,
      '--review-loop', `@${loopPath}`,
      ...(fs.existsSync(pass.outsideVoicePath) ? ['--outside-voice', `@${pass.outsideVoicePath}`] : []),
      '--body', bodyPath,
    ];

    // 1) Omitting --review-exclude MUST fail closed when >= 1 file is excluded.
    const omittedBody = path.join(fx.root, 'exclude-omit-body.md');
    fs.writeFileSync(omittedBody, '## Summary\n\nOmitted review-exclude.\n');
    expect(fx.bin('gstack-ship-receipt', baseArgs(omittedBody)).status).not.toBe(EXIT.ok);

    // 2) Passing --review-exclude none MUST fail closed when >= 1 file is excluded.
    const noneBody = path.join(fx.root, 'exclude-none-body.md');
    fs.writeFileSync(noneBody, '## Summary\n\nForced none.\n');
    expect(fx.bin('gstack-ship-receipt', [...baseArgs(noneBody), '--review-exclude', 'none']).status).not.toBe(EXIT.ok);

    // 3) Passing wrong 64-hex digest MUST fail closed.
    const wrongBody = path.join(fx.root, 'exclude-wrong-body.md');
    fs.writeFileSync(wrongBody, '## Summary\n\nWrong digest.\n');
    const wrongDigest = expectedDigest.startsWith('0') ? '1'.repeat(64) : '0'.repeat(64);
    expect(fx.bin('gstack-ship-receipt', [...baseArgs(wrongBody), '--review-exclude', wrongDigest]).status).not.toBe(EXIT.ok);

    // 4) Passing exact verified digest succeeds cleanly.
    const exactBody = path.join(fx.root, 'exclude-exact-body.md');
    fs.writeFileSync(exactBody, '## Summary\n\nExact digest.\n');
    const exactRes = fx.bin('gstack-ship-receipt', [...baseArgs(exactBody), '--review-exclude', expectedDigest]);
    expect(exactRes.status, exactRes.stdout + exactRes.stderr).toBe(EXIT.ok);
  }, 120_000);
});

describe('Ancestor unresolved_blockers bridge fix (lib/review-convergence-bridge.ts)', () => {
  test('fails closed across bridge transitions when an authoritative ancestor stop retains unresolved_blockers', () => {
    const fx = createFixtureRepo({ branch: 'feat/ancestor-blockers-bridge' });
    const h1 = fx.head();
    const t1 = fx.tree();
    const rev2 = fx.commitFiles({ 'src/app.ts': 'export const r2 = 2;\n' }, 'feat: round 2 commit');
    const rev3 = fx.commitFiles({ 'src/app.ts': 'export const r3 = 3;\n' }, 'feat: post-convergence commit');

    const nowMs = Date.now();
    const ts1 = new Date(nowMs - 120_000).toISOString();
    const ts2 = new Date(nowMs - 60_000).toISOString();
    const tsStop = new Date(nowMs - 30_000).toISOString();

    const baseSummary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    expect(baseSummary).not.toBeNull();
    fs.mkdirSync(path.dirname(baseSummary.review_log), { recursive: true });
    fs.writeFileSync(
      baseSummary.review_log,
      [
        mkVerifiedReviewLogRow({ pass: 1, head: h1, tree: t1, branch: baseSummary.branch, timestamp: ts1, status: 'clean', findings: [] }),
        mkVerifiedReviewLogRow({ pass: 2, head: rev2.head, tree: rev2.tree, branch: baseSummary.branch, timestamp: ts2, status: 'clean', findings: [] }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );

    // Authoritative ancestor stop at H2 (strict ancestor of HEAD=H3, recorded AFTER R2)
    // with non-permanent transient_refusal=true and an unresolved blocker that no later review cleared.
    const ancestorStop: BranchRoundStop = {
      at: tsStop,
      run: 'run-ancestor-stop',
      head: rev2.head,
      tree: rev2.tree,
      rounds: 2,
      cap: 2,
      reason: 'PR_HISTORY_UNAVAILABLE: transient voice check failure',
      transient_refusal: true,
      unresolved_blockers: ['src/auth.ts:42:ancestor-csrf-bypass'],
      evidence_paths: [baseSummary.review_log],
      source: 'cap-refusal',
    };

    const ledger: BranchRoundLedger = {
      v: 1,
      branch: baseSummary.branch,
      slug: baseSummary.slug,
      updated_at: tsStop,
      rounds: [
        {
          id: 'dispatch:r1',
          round_kind: 'full',
          source: 'dispatch',
          head: h1,
          tree: t1,
          wtree: t1,
          started_at: ts1,
          completed_at: ts1,
          status: 'clean',
          blocking_open: [],
          evidence_paths: [baseSummary.review_log],
        },
        {
          id: 'dispatch:r2',
          round_kind: 'full',
          source: 'dispatch',
          head: rev2.head,
          tree: rev2.tree,
          wtree: rev2.tree,
          started_at: ts2,
          completed_at: ts2,
          status: 'clean',
          blocking_open: [],
          evidence_paths: [baseSummary.review_log],
        },
      ],
      stops: [ancestorStop],
    };
    fs.mkdirSync(path.dirname(baseSummary.file), { recursive: true });
    fs.writeFileSync(baseSummary.file, JSON.stringify(ledger, null, 2) + '\n');

    const freshSummary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const freshLedger = readBranchRoundLedger(freshSummary.file, freshSummary.branch, freshSummary.slug);

    // Subcase A: Explicit summary.unresolved_blockers populated on bridge transition -> MUST fail closed.
    const gateExplicit = evaluateLiveConvergenceGate(fx.repoDir, fx.env, {
      summary: {
        ...freshSummary,
        unresolved_blockers: ['src/auth.ts:42:ancestor-csrf-bypass'],
      },
      ledger: freshLedger,
      postConvergenceNewHead: true,
      nowMs,
    });
    expect(
      gateExplicit.allowed,
      `bridge must fail closed when unresolved_blockers are present: ${JSON.stringify(gateExplicit)}`,
    ).toBe(false);

    // Subcase B: Even when summary comes straight from readBranchRoundSummary at descendant H3,
    // unresolved ancestor stop blockers in ledger.stops MUST fail closed and never silently vanish.
    const gateFromAncestor = evaluateLiveConvergenceGate(fx.repoDir, fx.env, {
      summary: freshSummary,
      ledger: freshLedger,
      postConvergenceNewHead: true,
      nowMs,
    });
    expect(
      gateFromAncestor.allowed,
      `bridge must fail closed on unresolved ancestor stop blockers at ${rev2.head} -> ${rev3.head}: ${JSON.stringify(gateFromAncestor)}`,
    ).toBe(false);
  }, 60_000);

  test('admits a post-convergence bridge transition once a subsequent clean review on a descendant commit clears the ancestor blocker', () => {
    const fx = createFixtureRepo({ branch: 'feat/ancestor-blockers-cleared' });
    const h1 = fx.head();
    const t1 = fx.tree();
    const rev2 = fx.commitFiles({ 'src/app.ts': 'export const r2 = 2;\n' }, 'feat: r2');
    const rev3 = fx.commitFiles({ 'src/app.ts': 'export const r3 = 3;\n' }, 'feat: r3 resolves blocker');
    fx.commitFiles({ 'src/app.ts': 'export const r4 = 4;\n' }, 'feat: r4 clean post-convergence change');

    const nowMs = Date.now();
    const ts1 = new Date(nowMs - 180_000).toISOString();
    const ts2 = new Date(nowMs - 120_000).toISOString();
    const tsStop = new Date(nowMs - 90_000).toISOString();
    const ts3 = new Date(nowMs - 30_000).toISOString();

    const baseSummary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    fs.mkdirSync(path.dirname(baseSummary.review_log), { recursive: true });
    fs.writeFileSync(
      baseSummary.review_log,
      [
        mkVerifiedReviewLogRow({ pass: 1, head: h1, tree: t1, branch: baseSummary.branch, timestamp: ts1, status: 'clean', findings: [] }),
        mkVerifiedReviewLogRow({ pass: 2, head: rev2.head, tree: rev2.tree, branch: baseSummary.branch, timestamp: ts2, status: 'clean', findings: [] }),
        mkVerifiedReviewLogRow({ pass: 3, head: rev3.head, tree: rev3.tree, branch: baseSummary.branch, timestamp: ts3, status: 'clean', findings: [] }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );

    const ledger: BranchRoundLedger = {
      v: 1,
      branch: baseSummary.branch,
      slug: baseSummary.slug,
      updated_at: ts3,
      rounds: [
        { id: 'dispatch:r1', round_kind: 'full', source: 'dispatch', head: h1, tree: t1, wtree: t1, started_at: ts1, completed_at: ts1, status: 'clean', blocking_open: [], evidence_paths: [baseSummary.review_log] },
        { id: 'dispatch:r2', round_kind: 'full', source: 'dispatch', head: rev2.head, tree: rev2.tree, wtree: rev2.tree, started_at: ts2, completed_at: ts2, status: 'clean', blocking_open: [], evidence_paths: [baseSummary.review_log] },
        { id: 'dispatch:r3', round_kind: 'full', source: 'dispatch', head: rev3.head, tree: rev3.tree, wtree: rev3.tree, started_at: ts3, completed_at: ts3, status: 'clean', blocking_open: [], evidence_paths: [baseSummary.review_log] },
      ],
      stops: [
        {
          at: tsStop,
          run: 'run-ancestor-stop',
          head: rev2.head,
          tree: rev2.tree,
          rounds: 2,
          cap: 2,
          reason: 'PR_HISTORY_UNAVAILABLE: transient voice check failure',
          transient_refusal: true,
          unresolved_blockers: ['src/auth.ts:42:ancestor-csrf-bypass'],
          evidence_paths: [baseSummary.review_log],
          source: 'cap-refusal',
        },
      ],
    };
    fs.mkdirSync(path.dirname(baseSummary.file), { recursive: true });
    fs.writeFileSync(baseSummary.file, JSON.stringify(ledger, null, 2) + '\n');

    const freshSummary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const freshLedger = readBranchRoundLedger(freshSummary.file, freshSummary.branch, freshSummary.slug);
    const gateCleared = evaluateLiveConvergenceGate(fx.repoDir, fx.env, {
      summary: freshSummary,
      ledger: freshLedger,
      postConvergenceNewHead: true,
      nowMs,
    });
    expect(gateCleared.allowed, `cleared ancestor blocker must not deadlock:\n${JSON.stringify(gateCleared)}`).toBe(true);
  }, 60_000);
});
