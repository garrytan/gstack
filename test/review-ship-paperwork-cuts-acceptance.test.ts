/**
 * Standalone behavioral acceptance suite for the review/ship paperwork cuts:
 *   1. PCUT-01: Non-security docs/changelog exact-tree carry + head-advance bypass closure (HARN-494 F3)
 *   2. PCUT-02: Removal of --check-prose counter mirroring with intact exact-head/tree/CI/pregate bindings
 *   3. PCUT-03: Auto-capture of review-log metadata (via, pass, review_scope, completed, converged) at source
 *   4. PCUT-11: Atomic dispatch-time sent bound to (tree, subagent, brief_sha256) + content-identity-only invariant
 *   5. PCUT-10: Auto-derived empty --review-exclude when zero changed files match review_exclude_paths
 *   6. PCUT-05: Auto-close superseded/ended rounds and stale 0-reader .git/gstack-ship-run markers
 *   7. Ancestor unresolved_blockers fail-closed bridge enforcement (lib/review-convergence-bridge.ts)
 *   8. Mandatory incident replays: interrupted/re-entered review run recovery (GBRA-1707) and truncated
 *      dispatch brief rejection (25KB -> 15KB, GSTA-1589 #5607)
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
import { readLedger } from '../lib/review-ledger';
import { extractReceipt } from '../lib/ship-receipt';
import { readRunRecord, runRecordPath, type RunRecord } from '../lib/ship-run-record';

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
  const root = makeTempDir('gstack-pcut-accept-');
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

describe('PCUT-01: non-security docs/changelog tree-carry and HARN-494 F3 fail-closed lock', () => {
  test('auto-derives exact-tree carry across pure non-security docs/changelog/generated-doc paths without invalidating a verified review', async () => {
    const fx = createFixtureRepo({ branch: 'feat/pcut01-docs-carry' });
    const pass = await completeCleanPass(fx, 'p1');

    // Sanity check: review scope summary passes on exact reviewed tree H1.
    const loopH1 = path.join(fx.root, 'loop-h1.json');
    const sumH1 = fx.bin('gstack-review-scope', [
      'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--out', loopH1, '--json',
    ]);
    expect(sumH1.status, sumH1.stdout + sumH1.stderr).toBe(EXIT.ok);

    // Advance HEAD touching all four allowed non-security docs/changelog/generated-doc paths
    // (including realistic generated token/percentage tables matching gstack's context-bill and inventory).
    const rev2 = fx.commitFiles(
      {
        'changelog.d/fix-paperwork-note.md': '---\nsection: Fixed\n---\n- Streamlined 4 review/ship steps (cutting passive load by 12%).\n',
        'docs/context-bill.md': '# Per-skill context bill\n\nOffline estimate (7.4% mean per-file error, cutting passive frontmatter by 75%).\n\n| Pack | Skills | Passive | Invoked |\n|---|---:|---:|---:|\n| Core | 10 | 8.6 KB (~2,207 tok) | 89.3 KB (~21,908 tok) |\n',
        'docs/inventory.md': '# gstack inventory\n\nToken counts are offline estimates (±40%): 67 parts tracked, top load 26,848 tokens.\n\n| Rank | Part | Load (tokens) |\n|---:|---|---:|\n| 1 | ship-review-panel | 26,848 |\n',
        'gstack/llms.txt': '# Fixture Index\n\n- /review: 3 passes (99.5% coverage)\n- /ship: automated carry\n',
      },
      'docs: update generated docs and changelog fragment',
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

  test('enforces HARN-494 F3 fail-closed lock on runtime code, executable agent Markdown, secret-scanner allowlists, and CI/security policy edits', async () => {
    const fx = createFixtureRepo({ branch: 'feat/pcut01-harn494-lock' });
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
    const fx = createFixtureRepo({ branch: 'feat/pcut01-head-advance-bypass' });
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

describe('PCUT-02: remove --check-prose counter mirroring while preserving fail-closed receipt bindings', () => {
  test('does not fail on body prose counter mismatches via --check-prose while keeping exact-head, exact-tree, CI, and pregate hash bindings fail-closed', async () => {
    const fx = createFixtureRepo({ branch: 'feat/pcut02-no-check-prose' });
    const pass = await completeCleanPass(fx, 'p1');

    // Run real pregate so the receipt binds a genuine pregate sha256.
    const pregateRun = fx.bin('gstack-pregate', ['--allow-repo-commands', '--base', 'main']);
    expect(pregateRun.status, pregateRun.stdout + pregateRun.stderr).toBe(EXIT.ok);
    const pregatePath = path.join(fx.repoDir, '.gstack', 'tmp', 'pregate.json');
    expect(fs.existsSync(pregatePath)).toBe(true);

    const loopPath = path.join(fx.root, 'pcut02-loop.json');
    const sumRes = fx.bin('gstack-review-scope', [
      'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--out', loopPath, '--json',
    ]);
    expect(sumRes.status, sumRes.stdout + sumRes.stderr).toBe(EXIT.ok);

    // Deliberately include body prose with counters that disagree with receipt integers
    // (receipt has passes=1, deferred=0, passed=4; prose quotes passes=5, 3 deferred, 99 passed).
    const bodyFile = path.join(fx.root, 'pcut02-body.md');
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

    // 1) PCUT-02 core: --check-prose counter mirroring must be removed (never exits 1 with RECEIPT_PROSE_MISMATCH).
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
    const tamperedTreeBody = path.join(fx.root, 'pcut02-tampered-tree.md');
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
      '--body', path.join(fx.root, 'pcut02-tampered-pg-body.md'),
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
      '--body', path.join(fx.root, 'pcut02-bad-ci-body.md'),
    ]);
    expect(writeBadCi.status, writeBadCi.stdout + writeBadCi.stderr).not.toBe(EXIT.ok);
  }, 120_000);
});

describe('PCUT-03: auto-capture review-log metadata at source', () => {
  test('auto-derives via, pass, review_scope, completed, and converged from verified dispatch/pass artifacts without redundant manual flags', async () => {
    const fx = createFixtureRepo({ branch: 'feat/pcut03-auto-capture' });

    // Open a genuine /ship run record via preflight, then run a verified pass WITHOUT logging review-log yet.
    const preflight = fx.bin('gstack-ship-preflight', ['--base', 'main', '--run', 'pcut03-run-1']);
    expect(preflight.status, preflight.stdout + preflight.stderr).toBe(EXIT.ok);

    const pass = await completeCleanPass(fx, 'p1', { skipReviewLog: true });
    const manifest = JSON.parse(fs.readFileSync(pass.manifestPath, 'utf8')) as { log_starts?: Record<string, string> };
    const reviewToken = manifest.log_starts?.review ?? fx.bin('gstack-review-log', ['--start', 'review']).stdout.trim();

    // Finish the review log row OMITTING manual via, pass, review_scope, completed, and converged.
    const finishRes = fx.bin('gstack-review-log', [
      '--finish',
      reviewToken,
      JSON.stringify({ skill: 'review', status: 'clean', findings: [] }),
    ]);
    expect(finishRes.status, `expected auto-derived finish to succeed:\n${finishRes.stdout}\n${finishRes.stderr}`).toBe(EXIT.ok);

    const rows = readReviewLogRows(fx).filter((r) => r.skill === 'review');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const latest = rows.at(-1)!;
    expect(latest.via, `expected via='ship', got ${JSON.stringify(latest)}`).toBe('ship');
    expect(latest.pass, `expected pass=1, got ${JSON.stringify(latest)}`).toBe(1);
    expect(['frozen', 'diff-plus-blocking', 'all']).toContain(String(latest.review_scope));
    expect(latest.completed, `expected completed=true, got ${JSON.stringify(latest)}`).toBe(true);
    expect(latest.converged, `expected converged=true, got ${JSON.stringify(latest)}`).toBe(true);
    expect((latest.review_binding as { state?: string } | undefined)?.state).toBe('verified');

    const sumRes = fx.bin('gstack-review-scope', [
      'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--json',
    ]);
    expect(sumRes.status, sumRes.stdout + sumRes.stderr).toBe(EXIT.ok);
    const summary = JSON.parse(sumRes.stdout) as { passes?: number; review_complete?: boolean };
    expect(summary.passes).toBeGreaterThanOrEqual(1);
    expect(summary.review_complete).toBe(true);
  }, 120_000);

  test('rejects tampered or incomplete dispatch/pass artifacts fail-closed when auto-capturing review-log metadata', () => {
    // Subcase A: Incomplete dispatch pass (brief rendered, zero readers collected/judged).
    {
      const fx = createFixtureRepo({ branch: 'feat/pcut03-incomplete' });
      const since = new Date(Date.now() - 2_000).toISOString();
      expect(fx.bin('gstack-ship-preflight', ['--base', 'main', '--run', 'pcut03-inc-1']).status).toBe(EXIT.ok);

      const runDir = path.join(fx.root, 'run-inc');
      const passDir = path.join(runDir, 'p1');
      fs.mkdirSync(passDir, { recursive: true });
      const passCmd = fx.bin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', passDir, '--pass', 'p1', '--', '--gate-tagged', '0',
      ]);
      expect(passCmd.status, passCmd.stdout + passCmd.stderr).toBe(EXIT.ok);

      const token = fx.bin('gstack-review-log', ['--start', 'review']).stdout.trim();
      expect(
        fx.bin('gstack-review-dispatch', [
          'mark', '--manifest', path.join(passDir, 'pass-manifest.json'),
          '--log-start', 'review', '--token', token,
        ]).status,
      ).toBe(EXIT.ok);

      const finishRes = fx.bin('gstack-review-log', [
        '--finish',
        token,
        JSON.stringify({ skill: 'review', status: 'clean', findings: [] }),
      ]);
      const rows = readReviewLogRows(fx).filter((r) => r.skill === 'review');
      const latest = rows.at(-1);
      const erroneouslyVerified =
        finishRes.status === EXIT.ok
        && latest?.via === 'ship'
        && latest?.completed === true
        && (latest?.review_binding as { state?: string } | undefined)?.state === 'verified';
      expect(erroneouslyVerified, `incomplete pass must never auto-certify verified ship row: ${JSON.stringify(latest)}`).toBe(false);

      const sumRes = fx.bin('gstack-review-scope', [
        'summary', '--since', since, '--run', runDir, '--base', 'main', '--json',
      ]);
      expect(sumRes.status, sumRes.stdout + sumRes.stderr).not.toBe(EXIT.ok);
    }

    // Subcase B: Tampered ledger (mismatched sent prompt recorded in review-ledger.jsonl).
    {
      const fx = createFixtureRepo({ branch: 'feat/pcut03-tampered' });
      const since = new Date(Date.now() - 2_000).toISOString();
      expect(fx.bin('gstack-ship-preflight', ['--base', 'main', '--run', 'pcut03-tamper-1']).status).toBe(EXIT.ok);

      const runDir = path.join(fx.root, 'run-tamper');
      const passDir = path.join(runDir, 'p1');
      fs.mkdirSync(passDir, { recursive: true });
      const passCmd = fx.bin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', passDir, '--pass', 'p1', '--', '--gate-tagged', '0',
      ]);
      expect(passCmd.status, passCmd.stdout + passCmd.stderr).toBe(EXIT.ok);

      const mfPath = path.join(passDir, 'pass-manifest.json');
      const ledgerPath = path.join(passDir, 'review-ledger.jsonl');
      const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<{ role?: string; name?: string; stage: string }> };
      const firstReader = mf.readers.find((r) => r.stage === 'specialists' && r.role)!;
      const tamperedSent = path.join(passDir, 'tampered-sent.txt');
      fs.writeFileSync(tamperedSent, 'TAMPERED PROMPT CONTENT\n');
      const sentRes = fx.bin('gstack-review-dispatch', [
        'sent', '--ledger', ledgerPath, '--role', firstReader.role!,
        ...(firstReader.name ? ['--name', firstReader.name] : []),
        '--sent', tamperedSent,
      ]);
      expect(sentRes.status).not.toBe(EXIT.ok);

      const token = fx.bin('gstack-review-log', ['--start', 'review']).stdout.trim();
      expect(
        fx.bin('gstack-review-dispatch', [
          'mark', '--manifest', mfPath, '--log-start', 'review', '--token', token,
        ]).status,
      ).toBe(EXIT.ok);

      const finishRes = fx.bin('gstack-review-log', [
        '--finish',
        token,
        JSON.stringify({ skill: 'review', status: 'clean', findings: [] }),
      ]);
      const rows = readReviewLogRows(fx).filter((r) => r.skill === 'review');
      const latest = rows.at(-1);
      const erroneouslyVerified =
        finishRes.status === EXIT.ok
        && latest?.via === 'ship'
        && latest?.completed === true
        && (latest?.review_binding as { state?: string } | undefined)?.state === 'verified';
      expect(erroneouslyVerified, `tampered ledger must never auto-certify verified ship row: ${JSON.stringify(latest)}`).toBe(false);

      const sumRes = fx.bin('gstack-review-scope', [
        'summary', '--since', since, '--run', runDir, '--base', 'main', '--json',
      ]);
      expect(sumRes.status, sumRes.stdout + sumRes.stderr).not.toBe(EXIT.ok);
    }
  }, 120_000);
});

describe('PCUT-11: atomic dispatch-time sent bound to (tree, subagent, brief_sha256)', () => {
  test('collapses rendered -> intent -> created intermediate transitions into atomic dispatch-time sent bound to (tree, subagent, brief_sha256)', async () => {
    const fx = createFixtureRepo({ branch: 'feat/pcut11-atomic-sent' });
    const passDir = path.join(fx.root, 'pass-pcut11');
    fs.mkdirSync(passDir, { recursive: true });

    const step9 = await runCheckedInPassProgram(fx, {
      base: 'main',
      out: passDir,
      pass: 'p1',
      logStart: ['review'],
      planArgs: ['--gate-tagged', '0'],
    });
    const step11 = await runCheckedInPassProgram(fx, {
      base: 'main',
      out: passDir,
      pass: 'p1',
      stage: 'voices',
      planArgs: ['--gate-tagged', '0'],
    });
    const run = {
      output: `${step9.output}\n${step11.output}`,
      commands: [...step9.commands, ...step11.commands],
      subagents: [...step9.subagents, ...step11.subagents],
    };

    const ledgerPath = path.join(passDir, 'review-ledger.jsonl');
    const mergedPath = path.join(passDir, 'merged.jsonl');
    const judgedPath = path.join(passDir, 'judged.jsonl');
    const mfPath = path.join(passDir, 'pass-manifest.json');

    expect(
      fx.bin('gstack-review-dispatch', ['judge', '--ledger', ledgerPath, '--merged', mergedPath, '--judged', judgedPath]).status,
    ).toBe(EXIT.ok);
    const verifyRes = fx.bin('gstack-review-dispatch', ['verify', '--ledger', ledgerPath, '--manifest', mfPath]);
    expect(verifyRes.status, verifyRes.stdout + verifyRes.stderr).toBe(EXIT.ok);

    // 1) No manual intermediate `--state intent` transitions during dispatch.
    const intentCalls = run.commands.filter((c) => /\bmark\b[^\n]*--state\s+['"]?intent\b/.test(c));
    expect(intentCalls, `expected manual rendered -> intent -> created transitions to be collapsed:\n${intentCalls.join('\n')}`).toEqual([]);

    // 2) Every sent ledger event must bind strictly to (tree, subagent, brief_sha256).
    const events = readLedger(ledgerPath);
    const renderedByReader = new Map<string, Record<string, unknown>>();
    for (const e of events) {
      if (e.event === 'rendered' && typeof e.reader === 'string') renderedByReader.set(e.reader, e);
    }
    const sentEvents = events.filter((e) => e.event === 'sent');
    expect(sentEvents.length).toBeGreaterThan(0);
    expect(run.subagents.length).toBeGreaterThan(0);

    const createdIndices = new Set(run.subagents.map((s) => s.index));
    for (const sent of sentEvents) {
      const reader = String(sent.reader ?? '');
      const rendered = renderedByReader.get(reader);
      expect(rendered, `missing rendered event for ${reader}`).toBeDefined();
      expect(sent.match).toBe(true);

      const briefSha = (sent.brief_sha256 ?? sent.sha256) as string | undefined;
      expect(briefSha, `sent event for ${reader} must bind brief_sha256`).toBe(String(rendered!.sha256 ?? ''));

      const sentTree = sent.tree;
      const expectedTree = String(rendered!.tree ?? '');
      expect(
        typeof sentTree === 'string' && sentTree.length > 0 && expectedTree.startsWith(sentTree.split(' ')[0]!),
        `sent event for ${reader} must bind tree=${expectedTree}, got ${JSON.stringify(sent)}`,
      ).toBe(true);

      const subagentBinding = sent.subagent ?? sent.subagent_path ?? sent.path;
      expect(
        typeof subagentBinding === 'string' && subagentBinding.trim().length > 0 && createdIndices.has(subagentBinding.trim()),
        `sent event for ${reader} must bind created subagent index (known: ${[...createdIndices].join(',')}), got ${JSON.stringify(sent)}`,
      ).toBe(true);
    }
  }, 120_000);

  test('brief_sha256 proves content identity ONLY and never certifies review delivery or completion before output collection', () => {
    const fx = createFixtureRepo({ branch: 'feat/pcut11-identity-only' });
    const passDir = path.join(fx.root, 'pass-identity-only');
    fs.mkdirSync(passDir, { recursive: true });

    const passRes = fx.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', passDir, '--pass', 'p1', '--', '--gate-tagged', '0',
    ]);
    expect(passRes.status, passRes.stdout + passRes.stderr).toBe(EXIT.ok);

    const mfPath = path.join(passDir, 'pass-manifest.json');
    const ledgerPath = path.join(passDir, 'review-ledger.jsonl');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as {
      readers: Array<{ reader: string; stage: string; role?: string; name?: string; file?: string }>;
    };

    for (const r of mf.readers.filter((x) => x.stage === 'specialists' && x.role && x.file)) {
      const sentRes = fx.bin('gstack-review-dispatch', [
        'sent', '--ledger', ledgerPath, '--role', r.role!,
        ...(r.name ? ['--name', r.name] : []),
        '--sent', r.file!,
      ]);
      expect(sentRes.status, sentRes.stdout + sentRes.stderr).toBe(EXIT.ok);
    }

    // Even with 100% matching brief_sha256 on sent, zero collected outputs MUST fail closed.
    const verifyRes = fx.bin('gstack-review-dispatch', ['verify', '--ledger', ledgerPath, '--manifest', mfPath]);
    expect(verifyRes.status, verifyRes.stdout + verifyRes.stderr).not.toBe(EXIT.ok);
    expect(`${verifyRes.stdout}\n${verifyRes.stderr}`).toMatch(/NOT_COLLECTED|VERIFY:\s*dirty/);

    const stageRes = fx.bin('gstack-review-dispatch', ['stage-status', '--manifest', mfPath, '--json']);
    expect(stageRes.status).not.toBe(EXIT.ok);
    expect((JSON.parse(stageRes.stdout) as { review_complete?: boolean }).review_complete).toBe(false);
  }, 60_000);
});

describe('PCUT-10: auto-derive empty --review-exclude when zero changed files match review_exclude_paths', () => {
  test('auto-derives empty --review-exclude in gstack-ship-receipt write when review_exclude_paths excludes zero changed files', async () => {
    const fx = createFixtureRepo({
      branch: 'feat/pcut10-zero-excluded',
      shipPolicy: {
        min_gstack_version: '1.93.33.0',
        review_exclude_paths: ['receipts/**'],
      },
    });
    const pass = await completeCleanPass(fx, 'p1');
    const loopPath = path.join(fx.root, 'pcut10-loop.json');
    expect(
      fx.bin('gstack-review-scope', [
        'summary', '--since', pass.since, '--run', pass.runDir, '--base', 'main', '--out', loopPath, '--json',
      ]).status,
    ).toBe(EXIT.ok);

    // Omit --review-exclude entirely when 0 changed files match receipts/**.
    const bodyFile = path.join(fx.root, 'pcut10-zero-body.md');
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
      branch: 'feat/pcut10-one-excluded',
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
    const loopPath = path.join(fx.root, 'pcut10-one-loop.json');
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
    const omittedBody = path.join(fx.root, 'pcut10-omit-body.md');
    fs.writeFileSync(omittedBody, '## Summary\n\nOmitted review-exclude.\n');
    expect(fx.bin('gstack-ship-receipt', baseArgs(omittedBody)).status).not.toBe(EXIT.ok);

    // 2) Passing --review-exclude none MUST fail closed when >= 1 file is excluded.
    const noneBody = path.join(fx.root, 'pcut10-none-body.md');
    fs.writeFileSync(noneBody, '## Summary\n\nForced none.\n');
    expect(fx.bin('gstack-ship-receipt', [...baseArgs(noneBody), '--review-exclude', 'none']).status).not.toBe(EXIT.ok);

    // 3) Passing wrong 64-hex digest MUST fail closed.
    const wrongBody = path.join(fx.root, 'pcut10-wrong-body.md');
    fs.writeFileSync(wrongBody, '## Summary\n\nWrong digest.\n');
    const wrongDigest = expectedDigest.startsWith('0') ? '1'.repeat(64) : '0'.repeat(64);
    expect(fx.bin('gstack-ship-receipt', [...baseArgs(wrongBody), '--review-exclude', wrongDigest]).status).not.toBe(EXIT.ok);

    // 4) Passing exact verified digest succeeds cleanly.
    const exactBody = path.join(fx.root, 'pcut10-exact-body.md');
    fs.writeFileSync(exactBody, '## Summary\n\nExact digest.\n');
    const exactRes = fx.bin('gstack-ship-receipt', [...baseArgs(exactBody), '--review-exclude', expectedDigest]);
    expect(exactRes.status, exactRes.stdout + exactRes.stderr).toBe(EXIT.ok);
  }, 120_000);
});

describe('PCUT-05: auto-close superseded/ended rounds and clear stale 0-reader ship-run markers', () => {
  test('clears stale 0-reader .git/gstack-ship-run markers on re-entry without blocking preflight or latching NO_PROGRESS_ESCALATION', () => {
    const fx = createFixtureRepo({ branch: 'feat/pcut05-stale-marker' });

    // Open an initial /ship run marker, then simulate a dead/stale 0-reader exit (dead PID owner,
    // aged heartbeat > 90m ago, zero readers ever dispatched) and advance HEAD.
    const pre1 = fx.bin('gstack-ship-preflight', ['--base', 'main', '--run', 'run-stale-zero-1']);
    expect(pre1.status, pre1.stdout + pre1.stderr).toBe(EXIT.ok);

    const recPath = runRecordPath(fx.repoDir, fx.env);
    expect(fs.existsSync(recPath)).toBe(true);
    const rec = JSON.parse(fs.readFileSync(recPath, 'utf8')) as RunRecord;
    const staleTs = new Date(Date.now() - 95 * 60_000).toISOString();
    const machineId = (() => {
      try {
        return fs.readFileSync('/etc/machine-id', 'utf8').trim();
      } catch {
        return '';
      }
    })();
    const bootId = (() => {
      try {
        return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      } catch {
        return 'dead-boot-id';
      }
    })();
    rec.started_at = staleTs;
    rec.beat_at = staleTs;
    rec.owner = {
      machine: `${os.hostname()}/${machineId}`,
      boot: bootId,
      pid: 999_991,
      start: 1,
      comm: 'dead-harness',
    };
    fs.writeFileSync(recPath, JSON.stringify(rec, null, 2) + '\n');

    fx.commitFiles({ 'src/app.ts': 'export const updated = 42;\n' }, 'fix: move branch ahead of stale 0-reader run');

    const pre2 = fx.bin('gstack-ship-preflight', ['--base', 'main', '--run', 'run-fresh-reentry-2']);
    const combined = `${pre2.stdout}\n${pre2.stderr}`;
    expect(combined).not.toContain('NO_PROGRESS_ESCALATION');
    expect(pre2.status, `stale 0-reader .git/gstack-ship-run must auto-close cleanly:\n${combined}`).toBe(EXIT.ok);

    const afterRead = readRunRecord(fx.repoDir, undefined, fx.env);
    expect(afterRead.kind).toBe('record');
    if (afterRead.kind === 'record') {
      expect(afterRead.record.run).toBe('run-fresh-reentry-2');
      expect(afterRead.record.state).toBe('open');
    }
  }, 60_000);

  test('auto-closes superseded 0-reader in_progress rounds across commits instead of exhausting round cap or latching NO_PROGRESS_ESCALATION', () => {
    const fx = createFixtureRepo({ branch: 'feat/pcut05-superseded-rounds' });

    // Round 1 dispatched on H1 and interrupted with 0 readers sent.
    const out1 = path.join(fx.root, 'out-p1');
    fs.mkdirSync(out1, { recursive: true });
    expect(
      fx.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out1, '--pass', 'p1', '--', '--gate-tagged', '0']).status,
    ).toBe(EXIT.ok);

    // Advance HEAD to H2; Round 2 dispatched on H2 and also interrupted with 0 readers sent.
    fx.commitFiles(
      { 'src/app.ts': 'export const step = 2;\n' + Array.from({ length: 65 }, (_, i) => `export const a${i} = ${i};`).join('\n') + '\n' },
      'fix: h2',
    );
    const out2 = path.join(fx.root, 'out-p2');
    fs.mkdirSync(out2, { recursive: true });
    expect(
      fx.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out2, '--pass', 'p2', '--', '--gate-tagged', '0']).status,
    ).toBe(EXIT.ok);

    // Advance HEAD to H3; fresh pass MUST succeed because superseded 0-reader rounds auto-close.
    fx.commitFiles(
      { 'src/app.ts': 'export const step = 3;\n' + Array.from({ length: 65 }, (_, i) => `export const b${i} = ${i};`).join('\n') + '\n' },
      'fix: h3',
    );
    const out3 = path.join(fx.root, 'out-p3');
    fs.mkdirSync(out3, { recursive: true });
    const pass3 = fx.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', out3, '--pass', 'p3', '--', '--gate-tagged', '0',
    ]);
    const combined = `${pass3.stdout}\n${pass3.stderr}`;
    expect(combined).not.toContain('NO_PROGRESS_ESCALATION');
    expect(pass3.status, `superseded 0-reader rounds must auto-close cleanly:\n${combined}`).toBe(EXIT.ok);
    expect(fs.existsSync(path.join(out3, 'pass-manifest.json'))).toBe(true);
  }, 90_000);

  test('preserves real unresolved blockers from completed rounds and never silently clears a live run with active blockers', () => {
    const fx = createFixtureRepo({ branch: 'feat/pcut05-preserve-blockers' });
    const h1 = fx.head();
    const t1 = fx.tree();

    const pre1 = fx.bin('gstack-ship-preflight', ['--base', 'main', '--run', 'run-live-1']);
    expect(pre1.status, pre1.stdout + pre1.stderr).toBe(EXIT.ok);

    // Log a real completed review pass with an open blocking finding on H1.
    const tok = fx.bin('gstack-review-log', ['--start', 'review']).stdout.trim();
    const logRes = fx.bin('gstack-review-log', [
      '--finish',
      tok,
      JSON.stringify({
        skill: 'review',
        via: 'ship',
        pass: 1,
        review_scope: 'all',
        status: 'issues_found',
        completed: true,
        converged: false,
        issues_found: 1,
        critical: 1,
        findings: [
          {
            fingerprint: 'src/auth.ts:18:real-auth-bypass',
            root_cause_id: 'rc-auth-bypass',
            severity: 'CRITICAL',
            blocking: true,
            action: 'open',
            path: 'src/auth.ts',
            line: 18,
            summary: 'Missing authorization check',
          },
        ],
      }),
    ]);
    expect(logRes.status, logRes.stdout + logRes.stderr).toBe(EXIT.ok);

    const summary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    expect(summary).not.toBeNull();
    expect(summary.unresolved_blockers).toContain('src/auth.ts:18:real-auth-bypass');
    expect(summary.revision.head).toBe(h1);
    expect(summary.revision.tree).toBe(t1);
  }, 60_000);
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

describe('Mandatory incident replay invariants', () => {
  test('Incident replay A (GBRA-1707 c08471e3 pattern): interrupted/re-entered review run recovers cleanly without false hard-stop lock and without dropping real unresolved blockers', () => {
    const fx = createFixtureRepo({ branch: 'feat/incident-gbra-1707' });

    // Part 1: Run 1 enters /ship, starts a review pass, and crashes before dispatching any readers
    // (leaving an open stale 0-reader .git/gstack-ship-run, an unconsumed start token, and an in_progress 0-reader round).
    expect(fx.bin('gstack-ship-preflight', ['--base', 'main', '--run', 'gbra1707-run-1']).status).toBe(EXIT.ok);
    const out1 = path.join(fx.root, 'gbra1707-p1');
    fs.mkdirSync(out1, { recursive: true });
    expect(
      fx.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out1, '--pass', 'p1', '--', '--gate-tagged', '0']).status,
    ).toBe(EXIT.ok);
    const orphanTok = fx.bin('gstack-review-log', ['--start', 'review']).stdout.trim();
    expect(orphanTok).toMatch(/^[0-9a-f-]{36}$/);

    // Age and kill the owner of Run 1's .git/gstack-ship-run record to reproduce an interrupted run.
    const recPath = runRecordPath(fx.repoDir, fx.env);
    const rec = JSON.parse(fs.readFileSync(recPath, 'utf8')) as RunRecord;
    const staleTs = new Date(Date.now() - 95 * 60_000).toISOString();
    const machineId = (() => {
      try {
        return fs.readFileSync('/etc/machine-id', 'utf8').trim();
      } catch {
        return '';
      }
    })();
    const bootId = (() => {
      try {
        return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      } catch {
        return 'dead-boot-id';
      }
    })();
    rec.started_at = staleTs;
    rec.beat_at = staleTs;
    rec.owner = {
      machine: `${os.hostname()}/${machineId}`,
      boot: bootId,
      pid: 999_992,
      start: 1,
      comm: 'interrupted-worker',
    };
    fs.writeFileSync(recPath, JSON.stringify(rec, null, 2) + '\n');

    // Developer commits a fix (H2) and re-enters /ship as Run 2.
    fx.commitFiles(
      { 'src/app.ts': 'export const fixed = true;\n' + Array.from({ length: 65 }, (_, i) => `export const f${i} = ${i};`).join('\n') + '\n' },
      'fix: recover interrupted review run',
    );

    const pre2 = fx.bin('gstack-ship-preflight', ['--base', 'main', '--run', 'gbra1707-run-2']);
    expect(`${pre2.stdout}\n${pre2.stderr}`).not.toContain('NO_PROGRESS_ESCALATION');
    expect(pre2.status, `re-entered preflight must recover cleanly:\n${pre2.stdout}\n${pre2.stderr}`).toBe(EXIT.ok);

    const out2 = path.join(fx.root, 'gbra1707-p2');
    fs.mkdirSync(out2, { recursive: true });
    const pass2 = fx.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', out2, '--pass', 'p2', '--', '--gate-tagged', '0',
    ]);
    expect(`${pass2.stdout}\n${pass2.stderr}`).not.toContain('NO_PROGRESS_ESCALATION');
    expect(pass2.status, `re-entered review dispatch must recover without false hard-stop lock:\n${pass2.stdout}\n${pass2.stderr}`).toBe(EXIT.ok);

    // Part 2: When a real unresolved blocker was logged on a completed pass, re-entry MUST NOT drop it.
    const tok2 = fx.bin('gstack-review-log', ['--start', 'review']).stdout.trim();
    const realBlocker = 'src/billing.ts:27:double-charge-race';
    expect(
      fx.bin('gstack-review-log', [
        '--finish',
        tok2,
        JSON.stringify({
          skill: 'review',
          via: 'ship',
          pass: 1,
          review_scope: 'all',
          status: 'issues_found',
          completed: true,
          converged: false,
          issues_found: 1,
          critical: 1,
          findings: [
            {
              fingerprint: realBlocker,
              root_cause_id: 'rc-double-charge',
              severity: 'CRITICAL',
              blocking: true,
              action: 'open',
              path: 'src/billing.ts',
              line: 27,
              summary: 'Concurrent charge race condition',
            },
          ],
        }),
      ]).status,
    ).toBe(EXIT.ok);

    const sumWithBlocker = readBranchRoundSummary(fx.repoDir, fx.env)!;
    expect(sumWithBlocker.unresolved_blockers).toContain(realBlocker);
  }, 90_000);

  test('Incident replay B (GSTA-1589 #5607 pattern): 25KB rendered brief truncated to 15KB on dispatch fails closed and is never certified by brief_sha256 or atomic sent', () => {
    const fx = createFixtureRepo({ branch: 'feat/incident-gsta-1589' });

    // Create a ~24KB learnings attachment so the rendered brief file itself exceeds 25KB.
    const learningsFile = path.join(fx.root, 'learnings-24kb.md');
    const learningsBody = Array.from(
      { length: 300 },
      (_, i) => `- Prior review note #${String(i + 1).padStart(3, '0')}: verify boundary validation, error propagation, and clean resource teardown across handlers.`,
    ).join('\n') + '\n';
    fs.writeFileSync(learningsFile, learningsBody);

    const outDir = path.join(fx.root, 'gsta1589-truncated');
    fs.mkdirSync(outDir, { recursive: true });
    const ledgerPath = path.join(outDir, 'review-ledger.jsonl');
    const mergedPath = path.join(outDir, 'merged.jsonl');
    const judgedPath = path.join(outDir, 'judged.jsonl');

    const diffBase = fx.git(['merge-base', 'origin/main', 'HEAD']).stdout.trim();
    const renderRes = fx.bin('gstack-review-dispatch', [
      'render',
      '--role', 'specialist-batched',
      '--checklists', 'testing,security',
      '--out', outDir,
      '--ledger', ledgerPath,
      '--base', 'main',
      '--diff-base', diffBase,
      '--learnings-file', learningsFile,
    ]);
    expect(renderRes.status, renderRes.stdout + renderRes.stderr).toBe(EXIT.ok);

    const briefMatch = /file=(\S+)/.exec(renderRes.stdout);
    expect(briefMatch, renderRes.stdout).not.toBeNull();
    const renderedBriefPath = briefMatch![1]!;
    const renderedBytes = fs.readFileSync(renderedBriefPath);
    expect(
      renderedBytes.byteLength,
      `expected rendered brief >= 25KB for GSTA-1589 truncation replay, got ${renderedBytes.byteLength} bytes`,
    ).toBeGreaterThanOrEqual(25 * 1024);

    // Truncate the 25KB+ rendered brief to exactly 15KB on dispatch.
    const truncatedBriefPath = path.join(outDir, 'truncated-15kb.prompt.md');
    fs.writeFileSync(truncatedBriefPath, renderedBytes.subarray(0, 15 * 1024));
    expect(fs.statSync(truncatedBriefPath).size).toBe(15 * 1024);

    // 1) Dispatch-time sent MUST fail closed with BRIEF_MISMATCH.
    const sentTrunc = fx.bin('gstack-review-dispatch', [
      'sent', '--ledger', ledgerPath, '--role', 'specialist-batched', '--sent', truncatedBriefPath,
    ]);
    expect(sentTrunc.status, sentTrunc.stdout + sentTrunc.stderr).not.toBe(EXIT.ok);
    expect(`${sentTrunc.stdout}\n${sentTrunc.stderr}`).toContain('BRIEF_MISMATCH');

    // 2) Even if a clean-looking output is collected and judged afterward, verify MUST stay dirty (fail closed).
    const fakeOutputPath = path.join(outDir, 'specialist-output.txt');
    fs.writeFileSync(
      fakeOutputPath,
      `${reviewedTreeHeader(fx.repoDir)}NO FINDINGS\n`,
    );
    fx.bin('gstack-review-dispatch', [
      'collect',
      '--ledger', ledgerPath,
      '--role', 'specialist-batched',
      '--output', fakeOutputPath,
      '--merged', mergedPath,
    ]);
    fx.bin('gstack-review-dispatch', [
      'judge', '--ledger', ledgerPath, '--merged', mergedPath, '--judged', judgedPath,
    ]);
    const verifyTrunc = fx.bin('gstack-review-dispatch', ['verify', '--ledger', ledgerPath]);
    expect(verifyTrunc.status, verifyTrunc.stdout + verifyTrunc.stderr).not.toBe(EXIT.ok);
    expect(`${verifyTrunc.stdout}\n${verifyTrunc.stderr}`).toMatch(/MISMATCH|VERIFY:\s*dirty/);

    // 3) Reference check: sending the exact unmodified >=25KB brief verifies clean.
    const cleanOut = path.join(fx.root, 'gsta1589-verbatim');
    fs.mkdirSync(cleanOut, { recursive: true });
    const cleanLedger = path.join(cleanOut, 'review-ledger.jsonl');
    const cleanMerged = path.join(cleanOut, 'merged.jsonl');
    const cleanJudged = path.join(cleanOut, 'judged.jsonl');
    const renderClean = fx.bin('gstack-review-dispatch', [
      'render',
      '--role', 'specialist-batched',
      '--checklists', 'testing,security',
      '--out', cleanOut,
      '--ledger', cleanLedger,
      '--base', 'main',
      '--diff-base', diffBase,
      '--learnings-file', learningsFile,
    ]);
    expect(renderClean.status, renderClean.stdout + renderClean.stderr).toBe(EXIT.ok);
    const cleanBriefPath = /file=(\S+)/.exec(renderClean.stdout)![1]!;
    expect(fs.statSync(cleanBriefPath).size).toBeGreaterThanOrEqual(25 * 1024);

    expect(
      fx.bin('gstack-review-dispatch', [
        'sent', '--ledger', cleanLedger, '--role', 'specialist-batched', '--sent', cleanBriefPath,
      ]).status,
    ).toBe(EXIT.ok);
    expect(
      fx.bin('gstack-review-dispatch', [
        'collect',
        '--ledger', cleanLedger,
        '--role', 'specialist-batched',
        '--output', fakeOutputPath,
        '--merged', cleanMerged,
      ]).status,
    ).toBe(EXIT.ok);
    expect(
      fx.bin('gstack-review-dispatch', [
        'judge', '--ledger', cleanLedger, '--merged', cleanMerged, '--judged', cleanJudged,
      ]).status,
    ).toBe(EXIT.ok);
    const verifyClean = fx.bin('gstack-review-dispatch', ['verify', '--ledger', cleanLedger]);
    expect(verifyClean.status, verifyClean.stdout + verifyClean.stderr).toBe(EXIT.ok);
    expect(verifyClean.stdout).toContain('VERIFY: clean');
  }, 90_000);
});
