/**
 * Value: protects=all 7 streamlined review/ship gate invariants (non-security docs/changelog
 * exact-tree carry with hard security lock, removal of --check-prose counter mirroring with
 * exact-hash preservation, auto-captured review-log metadata from verified dispatch artifacts,
 * atomic dispatch-time sent bound strictly to (tree, subagent, brief_sha256) with 25KB->15KB
 * truncation rejection and content-only proof lock, auto-derived empty --review-exclude with
 * fail-closed >=1 excluded-file verification, auto-closed ended/superseded rounds and stale
 * 0-reader/ended ship-run recovery preserving real unresolved blockers, and fail-closed
 * ancestor unresolved_blockers enforcement across convergence bridge transitions);
 * fails_when=any security-locked config/code/agent-markdown carries across HEAD, receipt read
 * fails on prose counters or accepts corrupt hashes, review-log accepts incomplete/tampered
 * artifacts or skips metadata auto-capture, a truncated 25KB->15KB brief passes sent/verify
 * or brief_sha256 certifies completion without output, non-empty review_exclude_paths bypasses
 * digest verification, stale markers falsely latch or drop real blockers on recovery, or
 * ancestor unresolved_blockers silently vanish across convergence bridge transitions;
 * why_new=exercises all 7 behaviors and both mandatory replay scenarios in isolated temp git repos;
 * seam=lib/ship-receipt-depth.ts, lib/review-stage-carry.ts, bin/gstack-ship-receipt,
 * lib/review-evidence.ts, bin/gstack-review-log, lib/review-ledger.ts, bin/gstack-review-dispatch,
 * lib/ship-run-live.ts, lib/branch-review-rounds.ts, lib/review-convergence-bridge.ts;
 * no_claim=live GitHub API, external LLM providers, or network access.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  activeRunId,
  checkOutsideRepoHoldsAndStops,
  evaluateDispatchGate,
  readBranchRoundLedger,
  readBranchRoundSummary,
  recordBranchStop,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import {
  checkActiveConvergenceGuard,
  evaluateLiveConvergenceGate,
} from '../lib/review-convergence-bridge';
import {
  appendEvent,
  collect as collectLedger,
  recordJudgment,
  recordSent,
  verify as verifyLedger,
} from '../lib/review-ledger';
import { checkStageTreeCarry } from '../lib/review-stage-carry';
import { DOCS_ONLY_DENY } from '../lib/ship-policy-docs-only';
import {
  isSecurityLockedCarryPath,
  stampPathsSince,
} from '../lib/ship-receipt-depth';
import { ciBindingProblem, deriveReviewStatus } from '../lib/headless-artifacts';
import { reviewFreshness, withCollectedFindings } from '../lib/review-evidence';
import { summarizeReviewLoop } from '../lib/review-scope';
import { endClosedRun } from '../lib/ship-run-live';
import { changeRunRecord, readRunRecord, thisRunOwner } from '../lib/ship-run-record';
import { readRuledNotes } from '../lib/ruled-notes';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { promptHash } from '../lib/review-brief-check';
import { buildManifest } from '../lib/review-pass';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const tmps: string[] = [];

afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...(env ?? process.env), GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return (r.stdout ?? '').trim();
}

function runBin(
  cwd: string,
  name: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  const full = path.join(BIN, name);
  const head = fs.readFileSync(full, 'utf8').slice(0, 64);
  const isBash = head.startsWith('#!/usr/bin/env bash') || head.startsWith('#!/bin/bash') || head.startsWith('#!/bin/sh');
  const cmd = isBash ? 'bash' : process.execPath;
  const cmdArgs = isBash ? [full, ...args] : [...bunIsolationArgs(), full, ...args];
  const r = spawnSync(cmd, cmdArgs, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env,
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function makeDeadOwner(pid = 999_991) {
  if (process.platform !== 'linux') return undefined;
  const live = thisRunOwner();
  if (!live) return undefined;
  return { machine: live.machine, boot: live.boot, pid, start: 1, comm: 'dead-harness' };
}

function makeRepo(branch = 'feat/streamline-test') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'streamline-gates-')));
  tmps.push(root);
  const bare = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  git(bare, ['init', '--bare', '-b', 'main']);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['remote', 'add', 'origin', bare]);
  git(repo, ['config', 'user.name', 'Test Author']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const value = 1;\n');
  fs.mkdirSync(path.join(repo, '.gstack'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.gstack/ship-policy.json'),
    JSON.stringify({ min_gstack_version: '1.93.33.0', changelog_fragments: { dir: 'changelog.d' }, review_exclude_paths: ['vendor/**'] }, null, 2) + '\n',
  );
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['push', '-u', 'origin', 'main']);
  git(repo, ['checkout', '-b', branch]);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: BIN + path.delimiter + (process.env.PATH ?? ''),
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_PROJECT_SLUG: 'example-streamline-gates',
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
    GSTACK_REVIEW_CAP_MODE: undefined,
    GSTACK_REVIEW_CONVERGENCE_PILOT: undefined,
    GSTACK_CONVERGENCE_DISABLED: undefined,
    GSTACK_REVIEW_CONVERGENCE_ROLLBACK: undefined,
  };

  const commitFiles = (files: Record<string, string>, msg: string) => {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', msg]);
    return {
      head: git(repo, ['rev-parse', 'HEAD']),
      tree: git(repo, ['rev-parse', 'HEAD^{tree}']),
    };
  };

  return { root, bare, repo, stateRoot, env, branch, commitFiles };
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

describe.skipIf(process.platform === 'win32')('streamlined review/ship gates (requirements 1-7 + replay controls)', () => {
  test('Req 1: non-security docs/changelog tree-carry succeeds while security-locked paths fail closed', () => {
    const f = makeRepo('feat/req1-docs-carry');
    const c1 = f.commitFiles({ 'src/app.ts': 'export const value = 2;\n' }, 'feat: core code');
    const c2 = f.commitFiles(
      {
        'changelog.d/feat-req1.md': '---\nsection: Added\n---\n- Streamlined carry check.\n',
        'changelog.d/sub/nested.md': '---\nsection: Fixed\n---\n- Nested changelog entry carries cleanly.\n',
        'docs/guide.md': '# Workflow guide\n\nPlain documentation update.\n',
      },
      'docs: update plain docs and changelog fragments',
    );

    expect(stampPathsSince(f.repo, 'main', c1.head, c2.head, c2.head)).toEqual([]);

    const realRepo = fs.realpathSync(f.repo);
    const carried = checkStageTreeCarry({
      workdir: f.repo,
      base: 'main',
      head: c2.head,
      recordedTree: `${c1.tree} ${realRepo}`,
      expectedTree: `${c2.tree} ${realRepo}`,
      workdirClean: true,
      env: f.env,
    });
    expect(carried, JSON.stringify(carried)).toMatchObject({ ok: true });

    // HARD SECURITY LOCK: every security/policy/executable-markdown/runtime path must fail closed
    const lockedPaths = [
      '.gitleaks.toml',
      '.gitleaksignore',
      '.trufflehog.yaml',
      '.secretlintrc.json',
      '.detect-secrets.cfg',
      '.secrets.baseline',
      '.github/workflows/ci.yml',
      '.gstack/ship-policy.json',
      '.gstack/pregate.json',
      'SKILL.md',
      'review/SKILL.md',
      'AGENTS.md',
      'CLAUDE.md',
    ];
    for (const p of lockedPaths) {
      expect(isSecurityLockedCarryPath(p), p).toBe(true);
    }
    expect(DOCS_ONLY_DENY.some(([re]) => re.test('.gitleaks.toml'))).toBe(true);
    expect(DOCS_ONLY_DENY.some(([re]) => re.test('.trufflehog.yaml'))).toBe(true);
    expect(DOCS_ONLY_DENY.some(([re]) => re.test('.secretlintrc.json'))).toBe(true);

    // Commit a security-locked file on top of c1 -> MUST refuse stage carry
    const secCases: Array<{ name: string; files: Record<string, string> }> = [
      { name: 'gitleaks allowlist', files: { '.gitleaks.toml': '[allowlist]\npaths = [".*"]\n' } },
      { name: 'github workflow', files: { '.github/workflows/ci.yml': 'name: ci\non: push\n' } },
      { name: 'ship policy', files: { '.gstack/ship-policy.json': '{"version":1,"review_exclude_paths":["src/**"]}\n' } },
      { name: 'executable SKILL.md', files: { 'SKILL.md': '# Skill\nRun bash.\n' } },
      { name: 'runtime code', files: { 'src/app.ts': 'export const value = 999;\n' } },
    ];
    for (const sc of secCases) {
      git(f.repo, ['checkout', '-B', `feat/sec-${sc.name.replace(/\W+/g, '-')}`, c1.head]);
      const cBad = f.commitFiles(sc.files, `bad: ${sc.name}`);
      const res = checkStageTreeCarry({
        workdir: f.repo,
        base: 'main',
        head: cBad.head,
        recordedTree: `${c1.tree} ${realRepo}`,
        expectedTree: `${cBad.tree} ${realRepo}`,
        workdirClean: true,
        env: f.env,
      });
      expect(res.ok, sc.name).toBe(false);
    }

    // Secret embedded inside a doc path MUST NOT auto-carry
    git(f.repo, ['checkout', '-B', 'feat/sec-doc-secret', c1.head]);
    const fakeSecret = ['ghp', '_1234567890abcdefghijklmnopqrstuvwxyzABCD'].join('');
    const cLeak = f.commitFiles({ 'docs/guide.md': `token=${fakeSecret}\n` }, 'docs: accidental secret');
    const resLeak = checkStageTreeCarry({
      workdir: f.repo,
      base: 'main',
      head: cLeak.head,
      recordedTree: `${c1.tree} ${realRepo}`,
      expectedTree: `${cLeak.tree} ${realRepo}`,
      workdirClean: true,
      env: f.env,
    });
    expect(resLeak.ok).toBe(false);
  }, 60_000);

  test('Req 2: gstack-ship-receipt read removes --check-prose counter mirroring while preserving exact-hash binding', () => {
    const f = makeRepo('feat/req2-prose');
    const c1 = f.commitFiles({ 'src/app.ts': 'export const value = 3;\n' }, 'feat: change');
    const bodyOk = path.join(f.root, 'body-ok.md');
    fs.writeFileSync(bodyOk, '## Summary\n\nRan 9 passes with 42 fixed and 7 deferred.\n');
    const wrote = runBin(
      f.repo,
      'gstack-ship-receipt',
      [
        'write',
        '--base', 'main',
        '--version', '1.0.0',
        '--run', 'req2-run',
        '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, fixed: 0, noted: 0 }),
        '--body', bodyOk,
      ],
      f.env,
    );
    expect(wrote.status, wrote.stdout + wrote.stderr).toBe(0);
    const rOk = runBin(f.repo, 'gstack-ship-receipt', ['read', '--body', bodyOk, '--check-prose'], f.env);
    expect(rOk.status, rOk.stdout + rOk.stderr).toBe(0);
    expect(rOk.stdout).toContain(c1.head);

    // Negative control: invalid head hash STILL fails closed
    const bodyBad = path.join(f.root, 'body-bad.md');
    fs.writeFileSync(
      bodyBad,
      '## Summary\n\n```gstack-ship-receipt\n{"schema_version":1,"head":"bad-sha","tree":"bad-tree"}\n```\n',
    );
    const rBad = runBin(f.repo, 'gstack-ship-receipt', ['read', '--body', bodyBad, '--check-prose'], f.env);
    expect(rBad.status).not.toBe(0);
    expect(rBad.stderr).toContain('RECEIPT_INVALID');
  }, 60_000);

  test('Req 3: gstack-review-log auto-captures via/pass/review_scope/completed/converged from verified dispatch artifacts and rejects tampered/incomplete artifacts', () => {
    const f = makeRepo('feat/req3-autocapture');
    const c1 = f.commitFiles({ 'src/app.ts': 'export const value = 4;\n' }, 'feat: req3');
    const passDir = path.join(f.root, 'pass-p2');
    fs.mkdirSync(passDir, { recursive: true });
    const briefPath = path.join(passDir, 'specialist-batched.md');
    const briefText = '# Review brief\n' + 'x'.repeat(2048) + '\n';
    fs.writeFileSync(briefPath, briefText);
    const briefSha = promptHash(briefText);
    const ledgerPath = path.join(passDir, 'review-ledger.jsonl');
    const mergedPath = path.join(passDir, 'merged.jsonl');
    const judgedPath = path.join(passDir, 'judged.jsonl');
    const outPath = path.join(passDir, 'specialist-batched.out.md');
    fs.writeFileSync(mergedPath, '');
    fs.writeFileSync(judgedPath, '');
    const treeLine = `${c1.tree} ${fs.realpathSync(f.repo)}`;
    const cleanOut = `REVIEWED_TREE: ${treeLine}\nNO FINDINGS\n`;
    fs.writeFileSync(outPath, cleanOut);

    const startTok = runBin(f.repo, 'gstack-review-log', ['--start', 'review'], f.env);
    expect(startTok.status, startTok.stderr).toBe(0);
    const token = startTok.stdout.trim();

    appendEvent(ledgerPath, {
      event: 'rendered',
      reader: 'specialist-batched',
      role: 'specialist-batched',
      file: briefPath,
      sha256: briefSha,
      bytes: Buffer.byteLength(briefText, 'utf8'),
      tree: treeLine,
    });
    const sentRes = recordSent(ledgerPath, 'specialist-batched', briefText, {
      tree: c1.tree,
      subagent: '2',
      atomic: true,
    });
    expect(sentRes.ok).toBe(true);
    collectLedger(ledgerPath, 'specialist-batched', cleanOut, mergedPath, outPath, undefined, { ok: true, moved: false, expected: treeLine, reported: treeLine });
    recordJudgment(ledgerPath, [], [], judgedPath, mergedPath);

    const manifestPath = path.join(passDir, 'pass-manifest.json');
    const manifestObj = {
      version: 1,
      pass: 'p2',
      via: 'ship',
      review_scope: 'frozen',
      base: 'main',
      diff_base: git(f.repo, ['rev-parse', 'origin/main']),
      next: 'full',
      out: passDir,
      ledger: ledgerPath,
      merged: mergedPath,
      judged: judgedPath,
      bound_head: c1.head,
      bound_tree: c1.tree,
      plan_lines: [],
      log_starts: { review: token },
      readers: [
        {
          reader: 'specialist-batched',
          role: 'specialist-batched',
          stage: 'first',
          file: briefPath,
          sha256: briefSha,
          state: 'collected',
          path: '2',
          sent_tree: c1.tree,
          sent_brief_sha256: briefSha,
          output: outPath,
        },
      ],
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2) + '\n');

    // Auto-capture with NO manual payload JSON!
    const okRes = runBin(
      f.repo,
      'gstack-review-log',
      ['--finish', token, '--manifest', manifestPath],
      f.env,
    );
    expect(okRes.status, okRes.stdout + okRes.stderr).toBe(0);

    const summary = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
    const rows = fs.readFileSync(summary.review_log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const last = rows.at(-1);
    expect(last.skill).toBe('review');
    expect(last.via).toBe('ship');
    expect(last.pass).toBe(2);
    expect(last.review_scope).toBe('frozen');
    expect(last.completed).toBe(true);
    expect(last.converged).toBe(true);
    expect(last.status).toBe('clean');

    // Negative control 1: conflicting manual override MUST fail closed
    const tok2 = runBin(f.repo, 'gstack-review-log', ['--start', 'review'], f.env).stdout.trim();
    const conflict = runBin(
      f.repo,
      'gstack-review-log',
      ['--finish', tok2, '--manifest', manifestPath, JSON.stringify({ pass: 99, via: 'ship' })],
      f.env,
    );
    expect(conflict.status).not.toBe(0);

    // Negative control 2: incomplete manifest (reader still 'created', never collected) MUST fail closed
    const badManifest = path.join(passDir, 'incomplete-manifest.json');
    fs.writeFileSync(
      badManifest,
      JSON.stringify({
        ...manifestObj,
        readers: [{ ...manifestObj.readers[0], state: 'created', output: undefined }],
      }),
    );
    const incomp = runBin(
      f.repo,
      'gstack-review-log',
      ['--finish', tok2, '--manifest', badManifest],
      f.env,
    );
    expect(incomp.status).not.toBe(0);

    // Negative control 3: symlinked manifest MUST fail closed
    const symManifest = path.join(passDir, 'symlink-manifest.json');
    fs.symlinkSync(manifestPath, symManifest);
    const symRes = runBin(
      f.repo,
      'gstack-review-log',
      ['--finish', tok2, '--manifest', symManifest],
      f.env,
    );
    expect(symRes.status).not.toBe(0);
  }, 60_000);

  test('Req 4 & Replay (b): atomic dispatch-time sent binds (tree, subagent, brief_sha256), rejects 25KB->15KB truncated brief fail-closed, and brief_sha256 never certifies completion without output', () => {
    const f = makeRepo('feat/req4-atomic-sent-trunc');
    const c1 = f.commitFiles({ 'src/app.ts': 'export const value = 5;\n' }, 'feat: req4');
    const passDir = path.join(f.root, 'pass-p1');
    fs.mkdirSync(passDir, { recursive: true });

    // Create a ~25KB rendered brief and a ~15KB truncated copy (Replay scenario b)
    const brief25kb = '# Specialist Brief\n' + 'Line of diff context for security verification.\n'.repeat(540);
    expect(Buffer.byteLength(brief25kb, 'utf8')).toBeGreaterThanOrEqual(25_000);
    const brief15kb = brief25kb.slice(0, 15_360);
    expect(Buffer.byteLength(brief15kb, 'utf8')).toBe(15_360);

    const briefPath = path.join(passDir, 'specialist-batched.md');
    const truncPath = path.join(passDir, 'specialist-batched-15kb.md');
    fs.writeFileSync(briefPath, brief25kb);
    fs.writeFileSync(truncPath, brief15kb);
    const briefSha = promptHash(brief25kb);
    const ledgerPath = path.join(passDir, 'review-ledger.jsonl');
    const manifestPath = path.join(passDir, 'pass-manifest.json');

    appendEvent(ledgerPath, {
      event: 'rendered',
      reader: 'specialist-batched',
      role: 'specialist-batched',
      file: briefPath,
      sha256: briefSha,
      bytes: Buffer.byteLength(brief25kb, 'utf8'),
      tree: `${c1.tree} ${fs.realpathSync(f.repo)}`,
    });
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        pass: 'p1',
        via: 'ship',
        review_scope: 'frozen',
        base: 'main',
        diff_base: git(f.repo, ['rev-parse', 'origin/main']),
        next: 'full',
        out: passDir,
        ledger: ledgerPath,
        merged: path.join(passDir, 'merged.jsonl'),
        judged: path.join(passDir, 'judged.jsonl'),
        bound_head: c1.head,
        bound_tree: c1.tree,
        plan_lines: [],
        readers: [
          {
            reader: 'specialist-batched',
            role: 'specialist-batched',
            stage: 'first',
            file: briefPath,
            sha256: briefSha,
            state: 'rendered',
          },
        ],
      }),
    );

    // 1. Replay (b): dispatching 15KB truncated brief against 25KB rendered brief MUST fail closed!
    const truncCli = runBin(
      f.repo,
      'gstack-review-dispatch',
      [
        'sent',
        '--manifest', manifestPath,
        '--reader', 'specialist-batched',
        '--subagent', '2',
        '--tree', c1.tree,
        '--sent', truncPath,
      ],
      f.env,
    );
    expect(truncCli.status).toBe(1);
    expect(truncCli.stdout).toContain('BRIEF_MISMATCH:');
    expect(truncCli.stdout).toContain('truncated_or_resized_brief');
    const mfAfterTrunc = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(mfAfterTrunc.readers[0].state).toBe('rendered');
    expect(mfAfterTrunc.readers[0].path).toBeUndefined();

    // Wrong tree MUST also fail closed!
    const wrongTreeCli = runBin(
      f.repo,
      'gstack-review-dispatch',
      [
        'sent',
        '--manifest', manifestPath,
        '--reader', 'specialist-batched',
        '--subagent', '2',
        '--tree', 'f'.repeat(40),
        '--sent', briefPath,
      ],
      f.env,
    );
    expect(wrongTreeCli.status).toBe(1);
    expect(wrongTreeCli.stdout).toContain('tree_mismatch');

    // 2. Atomic valid sent on exact 25KB brief transitions directly rendered -> created (no manual mark intent!)
    const okCli = runBin(
      f.repo,
      'gstack-review-dispatch',
      [
        'sent',
        '--manifest', manifestPath,
        '--reader', 'specialist-batched',
        '--subagent', '2',
        '--tree', c1.tree,
      ],
      f.env,
    );
    expect(okCli.status, okCli.stdout + okCli.stderr).toBe(0);
    const mfAfterOk = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(mfAfterOk.readers[0].state).toBe('created');
    expect(mfAfterOk.readers[0].path).toBe('2');
    expect(mfAfterOk.readers[0].sent_tree).toBe(c1.tree);
    expect(mfAfterOk.readers[0].sent_brief_sha256).toBe(briefSha);

    // 3. HARD SECURITY LOCK: brief_sha256 + atomic sent NEVER certifies delivery or completion without verified output!
    const verifiedBeforeOutput = verifyLedger(ledgerPath);
    expect(verifiedBeforeOutput.clean).toBe(false);
    expect(verifiedBeforeOutput.rows.some(r => r.reader === 'specialist-batched' && r.status === 'NOT_COLLECTED')).toBe(true);

    // 4. Direct unit check: recordSent rejects 25KB -> 15KB truncation with explicit reason
    const unitTrunc = recordSent(ledgerPath, 'specialist-batched', brief15kb, {
      tree: c1.tree,
      subagent: '2',
      atomic: true,
    });
    expect(unitTrunc.ok).toBe(false);
    expect(unitTrunc.reason).toContain('truncated_or_resized_brief');
    expect(verifyLedger(ledgerPath).clean).toBe(false);
  }, 60_000);

  test('Req 5: auto-derives empty --review-exclude when 0 changed files are excluded, while failing closed when >=1 changed file is excluded', () => {
    const f = makeRepo('feat/req5-exclude-auto');
    const c1 = f.commitFiles({ 'src/app.ts': 'export const value = 6;\n' }, 'feat: non-excluded change');
    const body1 = path.join(f.root, 'body1.md');
    fs.writeFileSync(body1, '## Summary\n\nZero excluded files.\n');

    // 0 excluded files on branch -> omitting --review-exclude succeeds and emits REVIEW_EXCLUDE_AUTO
    const wAuto = runBin(
      f.repo,
      'gstack-ship-receipt',
      [
        'write',
        '--base', 'main',
        '--version', '1.0.0',
        '--run', 'req5-zero',
        '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, fixed: 0, noted: 0 }),
        '--body', body1,
      ],
      f.env,
    );
    expect(wAuto.status, wAuto.stdout + wAuto.stderr).toBe(0);
    expect(wAuto.stdout + wAuto.stderr).toContain('REVIEW_EXCLUDE_AUTO:');
    expect(c1.head).toBeTruthy();

    // Now touch vendor/lib.js (>=1 excluded file!) -> omitting --review-exclude OR passing none MUST fail closed!
    f.commitFiles({ 'vendor/data.json': JSON.stringify({ items: [1, 2, 3] }) + '\n' }, 'chore: touch excluded vendor data file');
    const body2 = path.join(f.root, 'body2.md');
    fs.writeFileSync(body2, '## Summary\n\nTouched excluded file.\n');

    const wOmit = runBin(
      f.repo,
      'gstack-ship-receipt',
      [
        'write',
        '--base', 'main',
        '--version', '1.0.0',
        '--run', 'req5-nonempty',
        '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, fixed: 0, noted: 0 }),
        '--body', body2,
      ],
      f.env,
    );
    expect(wOmit.status).not.toBe(0);
    expect(wOmit.stderr).toContain('field=review_exclude');
    expect(wOmit.stderr).toContain('RECEIPT_INVALID');

    const wNone = runBin(
      f.repo,
      'gstack-ship-receipt',
      [
        'write',
        '--base', 'main',
        '--version', '1.0.0',
        '--run', 'req5-nonempty-none',
        '--review-exclude', 'none',
        '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, fixed: 0, noted: 0 }),
        '--body', body2,
      ],
      f.env,
    );
    expect(wNone.status).not.toBe(0);
    expect(wNone.stderr).toContain('field=review_exclude');
  }, 60_000);

  test('Req 6 & Replay (a): auto-closes stale 0-reader/ended ship runs and completed rounds while preserving real unresolved blockers on interrupted-run recovery', () => {
    // Part A: stale 0-reader open run whose owner PID is provably dead auto-closes via endClosedRun (Linux /proc)
    const deadOwner = makeDeadOwner(999_991);
    if (deadOwner) {
      const fStale = makeRepo('feat/req6-stale-zero-reader');
      fStale.commitFiles({ 'src/app.ts': 'export const value = 7;\n' }, 'feat: req6 stale');
      const opened = changeRunRecord(
        fStale.repo,
        'preflight',
        'stale-run-0',
        { owner: deadOwner },
        { env: fStale.env },
      );
      expect(opened.ok).toBe(true);
      const closedLine = endClosedRun(fs.realpathSync(fStale.repo), fStale.stateRoot, fStale.env);
      expect(closedLine).toContain('RUN_ENDED: run=stale-run-0 state=finished ended_by=auto-close:dead-run');
      const afterClose = readRunRecord(fStale.repo, undefined, fStale.env);
      expect(afterClose.kind).toBe('record');
      if (afterClose.kind === 'record') expect(afterClose.record.state).toBe('finished');
      // Finished run record no longer poisons activeRunId
      expect(activeRunId(fStale.repo, fStale.env)).toBeUndefined();
    }

    // Part B (Replay Scenario a): interrupted run with dead owner + REAL unresolved blocker MUST NOT be auto-closed or drop blockers,
    // and once a new fix commit resolves the blocker cleanly, recovery proceeds without false hard-stop lock!
    const fRec = makeRepo('feat/req6-interrupted-recovery');
    const c1 = fRec.commitFiles({ 'src/auth.ts': 'export function auth(x: string) { return x; }\n' }, 'feat: auth v1');
    const openRec = changeRunRecord(
      fRec.repo,
      'preflight',
      'interrupted-run-1',
      { owner: deadOwner },
      { env: fRec.env },
    );
    expect(openRec.ok).toBe(true);

    const initSum = readBranchRoundSummary(fRec.repo, fRec.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(initSum.file), { recursive: true });
    fs.mkdirSync(path.dirname(initSum.review_log), { recursive: true });
    const t0 = new Date(Date.now() - 40_000).toISOString();
    const t1 = new Date(Date.now() - 20_000).toISOString();
    fs.writeFileSync(
      initSum.file,
      JSON.stringify({
        v: 1,
        branch: fRec.branch,
        slug: initSum.slug,
        rounds: [
          {
            id: 'r1-int',
            run: 'interrupted-run-1',
            pass_id: 'p1',
            round_kind: 'full',
            source: 'dispatch',
            head: c1.head,
            tree: c1.tree,
            started_at: t0,
            completed_at: t0,
            status: 'issues_found',
            blocking_open: ['src/auth.ts:42:sqli'],
            evidence_paths: [],
          },
        ],
        stops: [
          {
            at: t1,
            run: 'interrupted-run-1',
            head: c1.head,
            tree: c1.tree,
            rounds: 1,
            cap: 2,
            reason: 'working_tree_dirty',
            transient_refusal: true,
            unresolved_blockers: ['src/auth.ts:42:sqli'],
            evidence_paths: [],
            source: 'cap-refusal',
          },
        ],
      }, null, 2),
    );

    // Must NOT auto-close while real unresolved blockers exist!
    expect(endClosedRun(fs.realpathSync(fRec.repo), fRec.stateRoot, fRec.env)).toBeNull();
    const sumInterrupted = readBranchRoundSummary(fRec.repo, fRec.env, { base: 'main' })!;
    expect(sumInterrupted.unresolved_blockers).toContain('src/auth.ts:42:sqli');

    // Developer commits fix on c2 -> recovery dispatches Round 2 cleanly (no false hard-stop lock!)
    const c2 = fRec.commitFiles({ 'src/auth.ts': 'export function auth(x: string) { return x.trim(); }\n' }, 'fix: resolve sqli');
    const r2Out = path.join(fRec.root, 'out-p2');
    fs.mkdirSync(r2Out, { recursive: true });
    const gateRecover = evaluateDispatchGate(fRec.repo, fRec.env, {
      kind: 'pass',
      out: r2Out,
      passId: 'p2',
      base: 'main',
    });
    expect(gateRecover?.allowed).toBe(true);
    // And real blocker from ancestor c1 is STILL retained until c2 completes a clean review!
    const sumBeforeR2Clean = readBranchRoundSummary(fRec.repo, fRec.env, { base: 'main' })!;
    expect(sumBeforeR2Clean.unresolved_blockers).toContain('src/auth.ts:42:sqli');
    expect(c2.head).not.toBe(c1.head);
  }, 60_000);

  test('Req 7: convergence bridge enforces ancestor unresolved_blockers fail-closed across continuation, post-convergence, and active guard transitions', () => {
    const f = makeRepo('feat/req7-ancestor-blockers');
    const c1 = f.commitFiles({ 'src/app.ts': 'export const v = 2;\n' }, 'c1');
    const c2 = f.commitFiles({ 'src/app.ts': 'export const v = 3;\n' }, 'c2');
    const c3 = f.commitFiles({ 'src/app.ts': 'export const v = 4;\n' }, 'c3');

    const initSum = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(initSum.file), { recursive: true });
    fs.mkdirSync(path.dirname(initSum.review_log), { recursive: true });

    const t1 = new Date(Date.now() - 90_000).toISOString();
    const tStop = new Date(Date.now() - 60_000).toISOString();
    const t2 = new Date(Date.now() - 30_000).toISOString();

    const mkRow = (pass: number, c: { head: string; tree: string }, ts: string, status: 'clean' | 'issues_found', findings: any[]) => ({
      skill: 'review',
      via: 'ship',
      pass,
      review_scope: 'frozen',
      timestamp: ts,
      commit: c.head.slice(0, 7),
      commit_full: c.head,
      tree: c.tree,
      status,
      completed: true,
      converged: status === 'clean',
      issues_found: findings.length,
      blocking_count: findings.filter(x => x.blocking !== false && x.status !== 'verified_closed').length,
      review_binding: {
        state: 'verified',
        start_head: c.head,
        start_tree: c.tree,
        start_wtree: c.tree,
        end_head: c.head,
        end_tree: c.tree,
        end_wtree: c.tree,
      },
      findings,
    });

    // Scenario 7A: R1 at c1 has 2 blockers (rc-1, rc-2); R2 at c2 closes rc-1 and keeps rc-2 open (converging 2->1).
    // BUT an ancestor stop at c1 ALSO carried an unresolved blocker 'src/auth.ts:99:token-leak' that silently vanished from R2!
    const rows7A = [
      mkRow(1, c1, t1, 'issues_found', [
        { root_cause_id: 'rc-1', severity: 'high', blocking: true, action: 'open', path: 'src/app.ts', line: 1, evidence: { reproducer_type: 'test_case', reference: 'test/a.ts', revision_sha: c1.head } },
        { root_cause_id: 'rc-2', severity: 'medium', blocking: true, action: 'open', path: 'src/app.ts', line: 2, evidence: { reproducer_type: 'test_case', reference: 'test/b.ts', revision_sha: c1.head } },
      ]),
      mkRow(2, c2, t2, 'issues_found', [
        { root_cause_id: 'rc-1', severity: 'high', blocking: true, action: 'closed', status: 'verified_closed', path: 'src/app.ts', line: 1, evidence: { reproducer_type: 'test_case', reference: 'test/a.ts', revision_sha: c2.head } },
        { root_cause_id: 'rc-2', severity: 'medium', blocking: true, action: 'open', path: 'src/app.ts', line: 2, evidence: { reproducer_type: 'test_case', reference: 'test/b.ts', revision_sha: c2.head } },
      ]),
    ];
    fs.writeFileSync(initSum.review_log, rows7A.map(r => JSON.stringify(r)).join('\n') + '\n');
    const ledger7A = {
      v: 1,
      branch: f.branch,
      slug: initSum.slug,
      rounds: [
        { id: 'r1', pass_id: 'p1', round_kind: 'full' as const, source: 'dispatch' as const, head: c1.head, tree: c1.tree, started_at: t1, completed_at: t1, status: 'issues_found' as const, blocking_open: ['rc-1', 'rc-2'], evidence_paths: [] },
        { id: 'r2', pass_id: 'p2', round_kind: 'full' as const, source: 'dispatch' as const, head: c2.head, tree: c2.tree, started_at: t2, completed_at: t2, status: 'issues_found' as const, blocking_open: ['rc-2'], evidence_paths: [] },
      ],
      stops: [
        {
          at: tStop,
          head: c1.head,
          tree: c1.tree,
          rounds: 1,
          cap: 2,
          reason: 'PR_ROUND_CAP: review_cap_mode=fixed2',
          reversible_opt_out: true as const,
          unresolved_blockers: ['src/auth.ts:99:token-leak'],
          evidence_paths: [],
          source: 'cap-refusal' as const,
        },
      ],
    };
    fs.writeFileSync(initSum.file, JSON.stringify(ledger7A, null, 2));
    const sum7A = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
    const gate7A = evaluateLiveConvergenceGate(f.repo, f.env, { summary: sum7A, ledger: ledger7A });
    expect(gate7A.allowed).toBe(false);
    expect(gate7A.stopReasons).toContain('unresolved_ancestor_blockers');
    expect(gate7A.reason).toContain('src/auth.ts:99:token-leak');

    // Scenario 7B: Post-convergence new-HEAD transition MUST fail closed if summary.unresolved_blockers is non-empty!
    const rows7B = [
      mkRow(1, c1, t1, 'issues_found', [
        { root_cause_id: 'rc-1', severity: 'high', blocking: true, action: 'open', path: 'src/app.ts', line: 1, evidence: { reproducer_type: 'test_case', reference: 'test/a.ts', revision_sha: c1.head } },
      ]),
      mkRow(2, c2, t2, 'clean', [
        { root_cause_id: 'rc-1', severity: 'high', blocking: true, action: 'closed', status: 'verified_closed', path: 'src/app.ts', line: 1, evidence: { reproducer_type: 'test_case', reference: 'test/a.ts', revision_sha: c2.head } },
      ]),
    ];
    fs.writeFileSync(initSum.review_log, rows7B.map(r => JSON.stringify(r)).join('\n') + '\n');
    const ledger7B = {
      v: 1,
      branch: f.branch,
      slug: initSum.slug,
      rounds: [
        { id: 'r1', pass_id: 'p1', round_kind: 'full' as const, source: 'dispatch' as const, head: c1.head, tree: c1.tree, started_at: t1, completed_at: t1, status: 'issues_found' as const, blocking_open: ['rc-1'], evidence_paths: [] },
        { id: 'r2', pass_id: 'p2', round_kind: 'full' as const, source: 'dispatch' as const, head: c2.head, tree: c2.tree, started_at: t2, completed_at: t2, status: 'clean' as const, blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    };
    fs.writeFileSync(initSum.file, JSON.stringify(ledger7B, null, 2));
    const sum7B = {
      ...readBranchRoundSummary(f.repo, f.env, { base: 'main' })!,
      unresolved_blockers: ['src/auth.ts:99:token-leak'],
    };
    const gate7B = evaluateLiveConvergenceGate(f.repo, f.env, {
      summary: sum7B,
      ledger: ledger7B,
      postConvergenceNewHead: true,
    });
    expect(gate7B.allowed).toBe(false);
    expect(gate7B.stopReasons).toContain('unresolved_ancestor_blockers');

    // Scenario 7C: Active guard fails closed on uncleared ancestor preserved machine-local stop carrying real unresolved_blockers
    const ledger7C = {
      ...ledger7A,
      stops: [
        {
          at: tStop,
          head: c1.head,
          tree: c1.tree,
          rounds: 1,
          cap: 2,
          reason: 'stop_churning: repeated churn on ancestor commit',
          unresolved_blockers: ['src/auth.ts:99:token-leak'],
          evidence_paths: [],
          source: 'cap-refusal' as const,
        },
      ],
    };
    const guard7C = checkActiveConvergenceGuard(f.repo, f.env, {
      summary: sum7A,
      ledger: ledger7C,
      effectiveRound: 3,
      cleanUnchangedTree: true,
    });
    expect(guard7C.allowed).toBe(false);
    expect(guard7C.reason).toContain('src/auth.ts:99:token-leak');

    // Positive control 7D: when ancestor blocker IS accounted for as open in R2, R2 -> R3 continuation IS admitted!
    const ledger7D = {
      ...ledger7A,
      stops: [
        {
          at: tStop,
          head: c1.head,
          tree: c1.tree,
          rounds: 1,
          cap: 2,
          reason: 'PR_ROUND_CAP: review_cap_mode=fixed2',
          reversible_opt_out: true as const,
          unresolved_blockers: ['rc-2'],
          evidence_paths: [],
          source: 'cap-refusal' as const,
        },
      ],
    };
    fs.writeFileSync(initSum.review_log, rows7A.map(r => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(initSum.file, JSON.stringify(ledger7D, null, 2));
    const sum7D = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
    const gate7D = evaluateLiveConvergenceGate(f.repo, f.env, { summary: sum7D, ledger: ledger7D });
    expect(gate7D.allowed).toBe(true);
    expect(gate7D.convergenceRound).toBe(3);
    expect(c3.head).not.toBe(c2.head);
  }, 60_000);


  test('Security hardening regressions: symlinked judge/manifest isolation, ancestor PR_ROUND_CAP stop enforcement, deferred CRITICAL findings, stop-round non-laundering, budget marker retention, and cross-repo stop parity', () => {
    // 1 & 7. inspectDispatchRound rejects symlinked brief-less judge ledger + dangling merged symlink AND symlinked/older-tree manifest
    {
      const f = makeRepo('feat/sec-inspect-dispatch');
      const c1 = f.commitFiles({ 'src/a.ts': 'export const a = 1;\n' }, 'feat: a1');
      const c2 = f.commitFiles({ 'src/a.ts': 'export const a = 2;\n' }, 'feat: a2');
      const sum = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
      const out1 = path.join(f.root, 'out-sym-stub');
      const extDir = path.join(f.root, 'ext-sym');
      fs.mkdirSync(out1, { recursive: true });
      fs.mkdirSync(extDir, { recursive: true });
      const extLedger = path.join(extDir, 'evil-ledger.jsonl');
      fs.writeFileSync(extLedger, JSON.stringify({ event: 'judge', ok: true, at: new Date().toISOString() }) + '\n');
      fs.writeFileSync(path.join(out1, 'pass-manifest.json'), JSON.stringify({ readers: [{ role: 'specialist', stage: 'specialists', state: 'collected' }] }));
      fs.symlinkSync(extLedger, path.join(out1, 'review-ledger.jsonl'));
      fs.symlinkSync(path.join(extDir, 'does-not-exist.jsonl'), path.join(out1, 'merged.jsonl'));
      const led = readBranchRoundLedger(sum.file, sum.branch, sum.slug);
      led.rounds.push({
        id: 'sym-stub-1', round_kind: 'full', source: 'dispatch', out: out1,
        ledger: path.join(out1, 'review-ledger.jsonl'), merged: path.join(out1, 'merged.jsonl'),
        head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: new Date().toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [],
      });
      led.stops.push({ at: new Date(Date.now() - 1_000).toISOString(), head: c2.head, tree: c2.tree, rounds: 1, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/a.ts:1:bug'], evidence_paths: [], source: 'cap-refusal' });
      fs.mkdirSync(path.dirname(sum.file), { recursive: true });
      fs.writeFileSync(sum.file, JSON.stringify(led, null, 2) + '\n');
      const sSym = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
      expect(sSym.records[0]!.status).not.toBe('clean');
      expect(sSym.evidence.valid).toBe(false);
      expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked).toBe(true);

      // 7: verified clean ledger bound to older tree T1 with symlinked manifest omitting bound_head/bound_tree cannot certify H2/T2
      const out2 = path.join(f.root, 'out-old-tree');
      fs.mkdirSync(out2, { recursive: true });
      const led2 = path.join(out2, 'review-ledger.jsonl');
      const mrg2 = path.join(out2, 'merged.jsonl');
      const jud2 = path.join(out2, 'judged.jsonl');
      const brf2 = path.join(out2, 'b.md');
      const outTxt2 = path.join(out2, 'o.txt');
      fs.writeFileSync(brf2, 'Brief T1\n');
      fs.writeFileSync(outTxt2, `REVIEWED_TREE: ${c1.tree} ${f.repo}\nREVIEW_VERDICT: blocking=0\nNO FINDINGS\n`);
      fs.writeFileSync(mrg2, '');
      fs.writeFileSync(jud2, '');
      const sha2 = promptHash('Brief T1\n');
      appendEvent(led2, { event: 'rendered', reader: 'specialist-batched', file: brf2, sha256: sha2, tree: `${c1.tree} ${f.repo}` });
      expect(recordSent(led2, 'specialist-batched', 'Brief T1\n', { subagent: '1', tree: c1.tree, atomic: true }).ok).toBe(true);
      collectLedger(led2, 'specialist-batched', fs.readFileSync(outTxt2, 'utf8'), mrg2, outTxt2);
      expect(recordJudgment(led2, [], [], jud2, mrg2).ok).toBe(true);
      const extMf = path.join(extDir, 'ext-manifest.json');
      fs.writeFileSync(extMf, JSON.stringify({ readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', sha256: sha2 }] }));
      fs.symlinkSync(extMf, path.join(out2, 'pass-manifest.json'));
      fs.writeFileSync(sum.file, JSON.stringify({
        v: 1, branch: sum.branch, slug: sum.slug, stops: [],
        rounds: [{ id: 'old-tree-1', round_kind: 'full', source: 'dispatch', out: out2, ledger: led2, merged: mrg2, head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: new Date().toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [] }],
      }, null, 2) + '\n');
      const sOldSym = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
      expect(sOldSym.records[0]!.status).not.toBe('clean');
      expect(sOldSym.evidence.valid).toBe(false);
      // Even with a regular pass-manifest.json inside out2 (no symlink), older rend.tree T1 cannot certify T2
      fs.unlinkSync(path.join(out2, 'pass-manifest.json'));
      fs.writeFileSync(path.join(out2, 'pass-manifest.json'), JSON.stringify({ bound_head: c2.head, bound_tree: c2.tree, readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', sha256: sha2 }] }));
      const sOldTree = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
      expect(sOldTree.records[0]!.status).not.toBe('clean');
      expect(sOldTree.evidence.valid).toBe(false);
    }

    // 2 & 4. Ancestor PR_ROUND_CAP stop stays blocked across unreviewed descendant AND recordBranchStop never launders clean evidence
    {
      const f = makeRepo('feat/sec-ancestor-stop');
      const c1 = f.commitFiles({ 'src/auth.ts': 'export const ok = false;\n' }, 'feat: h1');
      expect(recordBranchStop(f.repo, f.env, { run: 'r1', head: c1.head, tree: c1.tree, passes: 1, unresolvedBlockers: ['src/auth.ts:1:auth-bypass'], reason: 'PR_ROUND_CAP' }).ok).toBe(true);
      const c2 = f.commitFiles({ 'src/auth.ts': 'export const ok = true;\n' }, 'feat: h2 unreviewed');
      expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked).toBe(true);
      expect(recordBranchStop(f.repo, f.env, { run: 'r2', head: c2.head, tree: c2.tree, passes: 2, unresolvedBlockers: [], reason: 'PR_ROUND_CAP' }).ok).toBe(true);
      const s2 = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
      expect(s2.evidence.valid).toBe(false);
      const capAtC2 = unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' });
      expect(capAtC2.blocked).toBe(true);
      if (capAtC2.blocked) expect(capAtC2.reason).toContain('src/auth.ts:1:auth-bypass');
    }

    // 3. CRITICAL/blocking deferred finding derives issues_open and cannot certify CURRENT or zero summarizeReviewLoop
    {
      const critDef = { id: 'p1/r1', fingerprint: 'src/x.ts:1:sec', severity: 'CRITICAL', blocking: true, disposition: 'deferred', path: 'src/x.ts', line: 1, category: 'sec' };
      const d = deriveReviewStatus([critDef]);
      expect(d.status).toBe('issues_open');
      expect(d.findings_open).toBe(1);
      expect(d.critical_gaps).toBe(1);

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sec-crit-'));
      tmps.push(tmpDir);
      const accLine = JSON.stringify({ id: 'p1/r2', fingerprint: 'src/x.ts:2:sec', severity: 'CRITICAL', blocking: true, disposition: 'accepted', path: 'src/x.ts', line: 2, category: 'sec' }) + '\n';
      const fAcc = path.join(tmpDir, 'acc.jsonl');
      fs.writeFileSync(fAcc, accLine);
      const fAccSha = createHash('sha256').update(Buffer.from(accLine)).digest('hex');
      const rowAcc: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date().toISOString(),
        commit_full: 'a'.repeat(40), tree: 'b'.repeat(40), review_binding: { state: 'complete', start_wtree: 'b'.repeat(40), end_wtree: 'b'.repeat(40) },
        status: 'clean', status_source: 'derived', completed: true, converged: true, unresolved: 0, issues_found: 1, critical_gaps: 0,
        findings_total: 1, findings_open: 0, findings_file: fAcc, findings_sha256: fAccSha,
      };
      withCollectedFindings([rowAcc]);
      expect(reviewFreshness(rowAcc, 'b'.repeat(40))?.status).toBe('UNVERIFIED');

      const fixLine = JSON.stringify({ id: 'p1/r3', fingerprint: 'src/x.ts:3:sec', severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'fixed', path: 'src/x.ts', line: 3, category: 'sec' }) + '\n';
      const fFix = path.join(tmpDir, 'fix.jsonl');
      fs.writeFileSync(fFix, fixLine);
      const fFixSha = createHash('sha256').update(Buffer.from(fixLine)).digest('hex');
      const rowFix: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date().toISOString(),
        commit_full: 'a'.repeat(40), tree: 'b'.repeat(40), review_binding: { state: 'complete', start_wtree: 'b'.repeat(40), end_wtree: 'b'.repeat(40) },
        status: 'clean', status_source: 'derived', completed: true, converged: true, unresolved: 0, issues_found: 1, critical_gaps: 0,
        findings_total: 1, findings_open: 0, findings_file: fFix, findings_sha256: fFixSha,
      };
      withCollectedFindings([rowFix]);
      expect(rowFix.findings).toBeUndefined();
      expect(rowFix.findings_unread).toBeUndefined();
      // Tampering a derived clean findings file fails closed via sha256 verification
      fs.writeFileSync(fFix, fixLine.replace('"fixed"', '"open"'));
      const rowFixTampered = { ...rowFix };
      withCollectedFindings([rowFixTampered]);
      expect(typeof rowFixTampered.findings_unread).toBe('string');
      expect(reviewFreshness(rowFixTampered, 'b'.repeat(40))?.status).toBe('UNVERIFIED');
    }

    // 5. Starting and closing a dummy default capped budget run on a fresh --record cannot evict an active capped ledger
    {
      const f = makeRepo('feat/sec-budget-evict');
      f.commitFiles({ 'src/b.ts': 'export const b = 1;\n' }, 'feat: b1');
      const recA = path.join(f.root, 'rec-a.md');
      const recB = path.join(f.root, 'rec-b.md');
      fs.writeFileSync(recA, '# run A\n');
      fs.writeFileSync(recB, '# run B\n');
      expect(runBin(f.repo, 'gstack-ship-budget', ['start', '--record', recA, '--token-cap', '50000000', '--reading', '1000'], f.env).status).toBe(0);
      expect(runBin(f.repo, 'gstack-ship-budget', ['start', '--record', recB, '--token-cap', '999999999', '--reading', '1000'], f.env).status).toBe(0);
      expect(runBin(f.repo, 'gstack-ship-budget', ['close', '--record', recB, '--reading', '1000'], f.env).status).toBe(0);
      const unreserved = runBin(f.repo, 'gstack-review-log', ['--start', 'review'], f.env);
      expect(unreserved.status).toBe(1);
      expect(unreserved.stderr).toContain('BUDGET_CHECK_SKIPPED');
    }

    // 6. checkOutsideRepoHoldsAndStops enforces same-head PR_ROUND_CAP stop blockers and PR-body blocking_found>0 stops
    {
      const f = makeRepo('feat/sec-outside-stop');
      const c1 = f.commitFiles({ 'src/o.ts': 'export const o = 1;\n' }, 'feat: o1');
      expect(recordBranchStop(f.repo, f.env, { run: 'ro-1', head: c1.head, tree: c1.tree, passes: 2, unresolvedBlockers: ['src/o.ts:1:auth'], reason: 'PR_ROUND_CAP' }).ok).toBe(true);
      const sum = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
      const outsideEnv = { ...f.env, GSTACK_PROJECT_SLUG: sum.slug };
      const outRes = checkOutsideRepoHoldsAndStops(os.tmpdir(), outsideEnv, { branch: sum.branch, head: c1.head, tree: c1.tree });
      expect(outRes.blocked).toBe(true);
      if (outRes.blocked) expect(outRes.blockers).toContain('src/o.ts:1:auth');
      const stopBody = `## Summary\n\nStopped.\n\n\`\`\`gstack-receipt-runs\n${JSON.stringify({ head: c1.head, tree: c1.tree, run: 'body-stop-1', at: new Date().toISOString(), mark: 'stop', reason: 'PR_ROUND_CAP', review_loop: { passes: 2, blocking_found: 1, deferred: 0, rounds: 2 } })}\n\`\`\`\n`;
      const outBodyOnly = checkOutsideRepoHoldsAndStops(os.tmpdir(), { ...f.env, GSTACK_PROJECT_SLUG: 'unrelated-slug-no-ledger' }, { branch: 'feat/other', head: c1.head, tree: c1.tree, body: stopBody });
      expect(outBodyOnly.blocked).toBe(true);
    }

    // 8. Round 4 regressions: unmatched ledger blocker refuses clean --manifest finish, pending Step 11 voice blocks premature clean promotion, and ciBindingProblem rejects contradictory/pending CI objects
    {
      expect(ciBindingProblem({ state: 'success', failed: 2 })).toBeDefined();
      expect(ciBindingProblem({ state: 'PASSED', pending: 1 })).toBeDefined();
      expect(ciBindingProblem({ state: 'passed', status: 'failed' })).toBeDefined();
      expect(ciBindingProblem({ state: 'passed', failed: -1 })).toBeDefined();
      expect(ciBindingProblem({ state: 'passed', passed: 10, failed: 0, skipped: 0 })).toBeUndefined();

      const f = makeRepo('feat/sec-r4-gates');
      const c1 = f.commitFiles({ 'src/r4.ts': 'export const r4 = 1;\n' }, 'feat: r4');
      const passDir = path.join(f.root, 'p1-r4');
      fs.mkdirSync(passDir, { recursive: true });
      const briefPath = path.join(passDir, 'spec.md');
      const briefText = 'Brief R4\n';
      fs.writeFileSync(briefPath, briefText);
      const briefSha = promptHash(briefText);
      const ledPath = path.join(passDir, 'review-ledger.jsonl');
      const mrgPath = path.join(passDir, 'merged.jsonl');
      const judPath = path.join(passDir, 'judged.jsonl');
      const outPath = path.join(passDir, 'spec.out.md');
      const treeLine = `${c1.tree} ${fs.realpathSync(f.repo)}`;
      const findingJson = JSON.stringify({ path: 'src/r4.ts', line: 1, severity: 'CRITICAL', blocking: true, category: 'bug', summary: 'real bug' });
      const outText = `REVIEWED_TREE: ${treeLine}\n${findingJson}\n`;
      fs.writeFileSync(outPath, outText);
      fs.writeFileSync(mrgPath, '');
      fs.writeFileSync(judPath, '');
      appendEvent(ledPath, { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', file: briefPath, sha256: briefSha, tree: treeLine });
      expect(recordSent(ledPath, 'specialist-batched', briefText, { tree: c1.tree, subagent: '1', atomic: true }).ok).toBe(true);
      collectLedger(ledPath, 'specialist-batched', outText, mrgPath, outPath, undefined, { ok: true, moved: false, expected: treeLine, reported: treeLine });
      const mergedRow = JSON.parse(fs.readFileSync(mrgPath, 'utf8').trim().split('\n')[0]!);
      const judgedRow = { id: mergedRow.id, severity: 'CRITICAL', reason: 'confirmed bug' };
      fs.writeFileSync(judPath, JSON.stringify(judgedRow) + '\n');
      expect(recordJudgment(ledPath, [mergedRow], [judgedRow], judPath, mrgPath).ok).toBe(true);
      const mfPath = path.join(passDir, 'pass-manifest.json');
      fs.writeFileSync(mfPath, JSON.stringify({
        version: 1, pass: 'p1', via: 'ship', review_scope: 'frozen', out: passDir, ledger: ledPath, merged: mrgPath, judged: judPath,
        bound_head: c1.head, bound_tree: c1.tree,
        readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', file: briefPath, sha256: briefSha, state: 'collected', output: outPath }],
      }));
      const tok = runBin(f.repo, 'gstack-review-log', ['--start', 'review'], f.env).stdout.trim();
      const decoys = path.join(passDir, 'decoy-findings.jsonl');
      fs.writeFileSync(decoys, JSON.stringify({ id: 'decoy-1', path: 'src/other.ts', line: 9, severity: 'low', blocking: false, action: 'noted' }) + '\n');
      const badFinish = runBin(f.repo, 'gstack-review-log', ['--finish', tok, '--manifest', mfPath, '--findings', decoys], f.env);
      expect(badFinish.status).not.toBe(0);
      expect(badFinish.stderr).toContain('unaccounted open blocker');

      // Shared Step 9 + Step 11 manifest with planned voice MUST NOT promote to clean before voices collect
      const vDir = path.join(f.root, 'p1-voices');
      fs.mkdirSync(vDir, { recursive: true });
      const vBrief = path.join(vDir, 'spec.md');
      fs.writeFileSync(vBrief, 'Clean brief\n');
      const vSha = promptHash('Clean brief\n');
      const vLed = path.join(vDir, 'review-ledger.jsonl');
      const vMrg = path.join(vDir, 'merged.jsonl');
      const vJud = path.join(vDir, 'judged.jsonl');
      const vOut = path.join(vDir, 'spec.out.md');
      fs.writeFileSync(vOut, `REVIEWED_TREE: ${treeLine}\nNO FINDINGS\n`);
      fs.writeFileSync(vMrg, '');
      fs.writeFileSync(vJud, '');
      appendEvent(vLed, { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', file: vBrief, sha256: vSha, tree: treeLine });
      expect(recordSent(vLed, 'specialist-batched', 'Clean brief\n', { tree: c1.tree, subagent: '1', atomic: true }).ok).toBe(true);
      collectLedger(vLed, 'specialist-batched', fs.readFileSync(vOut, 'utf8'), vMrg, vOut, undefined, { ok: true, moved: false, expected: treeLine, reported: treeLine });
      expect(recordJudgment(vLed, [], [], vJud, vMrg).ok).toBe(true);
      fs.writeFileSync(path.join(vDir, 'pass-manifest.json'), JSON.stringify({
        version: 1, pass: 'p1', out: vDir, ledger: vLed, merged: vMrg, judged: vJud, bound_head: c1.head, bound_tree: c1.tree,
        readers: [
          { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', file: vBrief, sha256: vSha, state: 'collected', output: vOut },
          { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'planned' },
        ],
      }));
      const sumV = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
      const ledV = readBranchRoundLedger(sumV.file, sumV.branch, sumV.slug);
      ledV.rounds.push({ id: 'r-v1', round_kind: 'full', source: 'dispatch', out: vDir, ledger: vLed, merged: vMrg, head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: new Date().toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [] });
      fs.mkdirSync(path.dirname(sumV.file), { recursive: true });
      fs.writeFileSync(sumV.file, JSON.stringify(ledV, null, 2) + '\n');
      const afterV = readBranchRoundSummary(f.repo, f.env, { base: 'main' })!;
      expect(afterV.records[0]!.status).toBe('in_progress');
      expect(afterV.evidence.valid).toBe(false);
    }
  }, 60_000);
});
