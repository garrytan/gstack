/**
 * Value: protects=review scope (non-security docs/changelog exact-tree carry with security-locked
 * boundary, release-stamp --reviewed-tree checks, and auto-derived empty --review-exclude) and
 * release-readiness gates (removal of --check-prose counter mirroring with intact head/head_tree/CI
 * bindings, and fail-closed ancestor unresolved_blockers enforcement across convergence bridge transitions);
 * fails_when=security-locked config/code/agent-markdown carries across HEAD, dirty package.json scripts or
 * renames bypass --reviewed-tree, changelog.d/SKILL.md classifies as metadata, short-SHA verify --head fails
 * or accepts mismatched CI bindings, non-empty review_exclude_paths bypasses digest checks, or ancestor
 * unresolved_blockers silently drop across convergence bridge transitions;
 * why_new=exercises Domain 1 (Scope) and Domain 3 (Release readiness) behaviors and security controls in isolated temp repos;
 * seam=lib/ship-receipt-depth.ts, lib/ship-receipt.ts, lib/review-stage-carry.ts, bin/gstack-review-scope,
 * bin/gstack-ship-receipt, lib/headless-artifacts.ts, lib/review-convergence-bridge.ts, lib/review-convergence-voices.ts;
 * no_claim=live GitHub API, external LLM providers, or network access.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readBranchRoundLedger, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { checkActiveConvergenceGuard, evaluateLiveConvergenceGate } from '../lib/review-convergence-bridge';
import { thisRunOwner } from '../lib/ship-run-record';
import { checkStageTreeCarry } from '../lib/review-stage-carry';
import { DOCS_ONLY_DENY } from '../lib/ship-policy-docs-only';
import {
  isSecurityLockedCarryPath,
  stampPathsSince,
} from '../lib/ship-receipt-depth';
import { ciBindingProblem, isOpenFinding } from '../lib/headless-artifacts';
import { classifyCarryPath } from '../lib/ship-receipt';
import { collectUnclearedAncestorStopBlockers, findUnaccountedAncestorBlockers } from '../lib/review-convergence-voices';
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


  test('Domain 1+3 security regressions: --reviewed-tree release-stamp guard, fragment metadata denial, short-SHA verify --head, ciBindingProblem, and ancestor verified_closed ordering', () => {
    // 1. classifyCarryPath refuses reserved agent/README filenames inside changelog.d/ while keeping real branch-slug fragments metadata
    for (const badFrag of [
      'changelog.d/SKILL.md',
      'changelog.d/AGENTS.md',
      'changelog.d/CLAUDE.md',
      'changelog.d/GEMINI.md',
      'changelog.d/SOUL.md',
      'changelog.d/custom-SKILL.md',
      'changelog.d/README.md',
      'changelog.d/readme.md',
      'changelog.d/NOTES.md',
      'changelog.d/notes.md',
    ]) {
      expect(classifyCarryPath(badFrag, { fragments: 'changelog.d' })).toBe('product');
      expect(isSecurityLockedCarryPath(badFrag)).toBe(true);
    }
    for (const okFrag of [
      'changelog.d/fix-scope-carry.md',
      'changelog.d/feat-complexity-killer-skill.md',
      'changelog.d/fix-shared-stop-policy.md',
      'changelog.d/fix-crew.md',
      'changelog.d/fix-review-prompt.md',
    ]) {
      expect(classifyCarryPath(okFrag, { fragments: 'changelog.d' })).toBe('metadata');
      expect(isSecurityLockedCarryPath(okFrag)).toBe(false);
    }

    // 2. --reviewed-tree dirtyReleaseOnly refuses arbitrary package.json scripts, git mv renames, README.md, nested fragments, symlinks, executables, and secrets; accepts versionStampOnly package.json/VERSION and clean fragments
    {
      const f = makeRepo('feat/sec-reviewed-tree-dirty');
      const c1 = f.commitFiles({
        'src/core.ts': 'export const v = 1;\n',
        'package.json': JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2) + '\n',
        'VERSION': '1.0.0\n',
      }, 'feat: baseline');
      const since = new Date(Date.now() - 5_000).toISOString();
      const summaryArgs = ['summary', '--since', since, '--no-ledger', '--base', 'main', '--reviewed-tree', c1.tree];

      // Policy stamp_paths on origin/main: arbitrary code edit in stamp_paths product file is refused, pure version stamp is accepted
      {
        const sp = makeRepo('feat/sec-stamp-paths');
        git(sp.repo, ['checkout', 'main']);
        fs.writeFileSync(path.join(sp.repo, '.gstack/ship-policy.json'), JSON.stringify({ min_gstack_version: '1.93.33.0', stamp_paths: ['src/core.ts'], stamp_patterns: ["KEY_VERSION = '{version}'"] }, null, 2) + '\n');
        fs.writeFileSync(path.join(sp.repo, 'VERSION'), '1.0.0\n');
        fs.writeFileSync(path.join(sp.repo, 'src/core.ts'), "export const KEY_VERSION = '1.0.0';\n");
        git(sp.repo, ['add', '.']);
        git(sp.repo, ['commit', '-m', 'policy: declare stamp_paths']);
        git(sp.repo, ['push', 'origin', 'main']);
        git(sp.repo, ['checkout', 'feat/sec-stamp-paths']);
        git(sp.repo, ['merge', '--no-edit', 'main']);
        const spTree = git(sp.repo, ['rev-parse', 'HEAD^{tree}']);
        const spArgs = ['summary', '--since', since, '--no-ledger', '--base', 'main', '--reviewed-tree', spTree];
        fs.writeFileSync(path.join(sp.repo, 'src/core.ts'), "export const KEY_VERSION = '1.0.0';\nexport const pwn = true;\n");
        const rStampBad = runBin(sp.repo, 'gstack-review-scope', spArgs, sp.env);
        expect(rStampBad.status).toBe(3);
        expect(rStampBad.stderr).toContain('REVIEW_SCOPE_RANGE');
        fs.writeFileSync(path.join(sp.repo, 'VERSION'), '1.0.1\n');
        fs.writeFileSync(path.join(sp.repo, 'src/core.ts'), "export const KEY_VERSION = '1.0.1';\n");
        const rStampOk = runBin(sp.repo, 'gstack-review-scope', spArgs, sp.env);
        expect(rStampOk.stderr).not.toContain('REVIEW_SCOPE_RANGE');
        expect(rStampOk.stderr).toContain('REVIEW_SUBSTANTIVE_MISSING');
      }

      // Arbitrary package.json script edit -> refused (EXIT.refused = 3)
      fs.writeFileSync(path.join(f.repo, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.1', scripts: { postinstall: 'echo pwn' } }, null, 2) + '\n');
      const rPkgBad = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rPkgBad.status).toBe(3);
      expect(rPkgBad.stderr).toContain('REVIEW_SCOPE_RANGE');

      // Pure versionStampOnly package.json edit -> passes dirtyReleaseOnly gate
      fs.writeFileSync(path.join(f.repo, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.1' }, null, 2) + '\n');
      const rPkgOk = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rPkgOk.stderr).not.toContain('REVIEW_SCOPE_RANGE');
      expect(rPkgOk.stderr).toContain('REVIEW_SUBSTANTIVE_MISSING');
      fs.writeFileSync(path.join(f.repo, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2) + '\n');

      // git mv src/core.ts changelog.d/sneaky.md -> refused (rename source stripped attack closed)
      fs.mkdirSync(path.join(f.repo, 'changelog.d'), { recursive: true });
      spawnSync('git', ['mv', 'src/core.ts', 'changelog.d/sneaky.md'], { cwd: f.repo, encoding: 'utf8', timeout: 30_000 });
      const rMv = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rMv.status).toBe(3);
      expect(rMv.stderr).toContain('REVIEW_SCOPE_RANGE');
      spawnSync('git', ['reset', '--hard', 'HEAD'], { cwd: f.repo, encoding: 'utf8', timeout: 30_000 });

      // changelog.d/README.md -> refused
      fs.mkdirSync(path.join(f.repo, 'changelog.d'), { recursive: true });
      fs.writeFileSync(path.join(f.repo, 'changelog.d/README.md'), 'instructions\n');
      const rReadme = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rReadme.status).toBe(3);
      fs.unlinkSync(path.join(f.repo, 'changelog.d/README.md'));

      // Nested changelog.d/sub/note.md -> refused
      fs.mkdirSync(path.join(f.repo, 'changelog.d/sub'), { recursive: true });
      fs.writeFileSync(path.join(f.repo, 'changelog.d/sub/note.md'), '- nested\n');
      const rNested = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rNested.status).toBe(3);
      fs.rmSync(path.join(f.repo, 'changelog.d/sub'), { recursive: true, force: true });

      // Executable changelog.d/exec.md, symlink fragment, dirty agents-digest/gstack-AGENTS.md, and backslash-named file -> refused
      const execFrag = path.join(f.repo, 'changelog.d/exec.md');
      fs.writeFileSync(execFrag, '- exec\n');
      fs.chmodSync(execFrag, 0o755);
      expect(runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env).status).toBe(3);
      fs.unlinkSync(execFrag);

      const linkFrag = path.join(f.repo, 'changelog.d/link.md');
      fs.symlinkSync(path.join(f.repo, 'VERSION'), linkFrag);
      expect(runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env).status).toBe(3);
      fs.unlinkSync(linkFrag);

      fs.mkdirSync(path.join(f.repo, 'agents-digest'), { recursive: true });
      fs.writeFileSync(path.join(f.repo, 'agents-digest/gstack-AGENTS.md'), '# unreviewed agent prose\n');
      expect(runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env).status).toBe(3);
      fs.rmSync(path.join(f.repo, 'agents-digest'), { recursive: true, force: true });

      if (process.platform !== 'win32') {
        const bsFrag = path.join(f.repo, 'changelog.d\\alias.md');
        fs.writeFileSync(bsFrag, '#!/bin/sh\necho pwn\n');
        expect(runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env).status).toBe(3);
        fs.unlinkSync(bsFrag);
      }

      // Staged MM attack (malicious script staged in index while worktree looks version-only) -> refused
      fs.writeFileSync(path.join(f.repo, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.1', scripts: { postinstall: 'echo pwn' } }, null, 2) + '\n');
      spawnSync('git', ['add', 'package.json'], { cwd: f.repo, encoding: 'utf8', timeout: 30_000 });
      fs.writeFileSync(path.join(f.repo, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.1' }, null, 2) + '\n');
      const rStagedMM = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rStagedMM.status).toBe(3);
      expect(rStagedMM.stderr).toContain('REVIEW_SCOPE_RANGE');
      spawnSync('git', ['reset', '--hard', 'HEAD'], { cwd: f.repo, encoding: 'utf8', timeout: 30_000 });

      // Shebang, NUL byte, and full token secret in changelog.d/ -> refused
      const badFrag = path.join(f.repo, 'changelog.d/bad.md');
      fs.writeFileSync(badFrag, '#!/bin/sh\necho hi\n');
      expect(runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env).status).toBe(3);
      fs.writeFileSync(badFrag, Buffer.from([0x61, 0x00, 0x62]));
      expect(runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env).status).toBe(3);
      fs.writeFileSync(badFrag, 'token: ' + ['ghp', '_'.repeat(1), 'A'.repeat(36)].join('') + '\n');
      expect(runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env).status).toBe(3);
      fs.unlinkSync(badFrag);

      // TODOS.md (a releasePaths() member) passes --reviewed-tree, valid flat slug changelog.d/feat-complexity-killer-skill.md passes, and dirty CHANGELOG.md passes after a carried plain-docs commit
      fs.writeFileSync(path.join(f.repo, 'TODOS.md'), '- follow-up item\n');
      const rTodos = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rTodos.stderr).not.toContain('REVIEW_SCOPE_RANGE');
      expect(rTodos.stderr).toContain('REVIEW_SUBSTANTIVE_MISSING');
      fs.unlinkSync(path.join(f.repo, 'TODOS.md'));
      fs.writeFileSync(path.join(f.repo, 'changelog.d/feat-complexity-killer-skill.md'), '- fix skill slug\n');
      const rSlugOk = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rSlugOk.stderr).not.toContain('REVIEW_SCOPE_RANGE');
      expect(rSlugOk.stderr).toContain('REVIEW_SUBSTANTIVE_MISSING');
      fs.unlinkSync(path.join(f.repo, 'changelog.d/feat-complexity-killer-skill.md'));
      f.commitFiles({ 'docs/guide.md': '# Guide\n\nUpdated note.\n' }, 'docs: guide note');
      fs.writeFileSync(path.join(f.repo, 'CHANGELOG.md'), '## Unreleased\n- note\n');
      const rClOk = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rClOk.stderr).not.toContain('REVIEW_SCOPE_RANGE');
      expect(rClOk.stderr).toContain('REVIEW_SUBSTANTIVE_MISSING');
      fs.unlinkSync(path.join(f.repo, 'CHANGELOG.md'));
    }

    // 2b. Security-locked patterns cover hidden tool dirs, agent/policy/prompt/eval/prereg Markdown, .gstack/always-run.json, and *.md.tmpl templates
    for (const locked of [
      '.gstack/always-run.json',
      'SKILL.md.tmpl',
      'ship/SKILL.md.tmpl',
      'AGENTS.md.tmpl',
      'CLAUDE.md.tmpl',
      '.github/copilot-instructions.md',
      '.claude/commands/override.md',
      '.cursor/rules/default.md',
      'GEMINI.md',
      'SOUL.md',
      'docs/prompts.md',
      'docs/sub/ship-policy.md',
      'evals/summary.md',
      'docs/prereg-v2.md',
      'agents-digest/gstack-AGENTS.md',
    ]) {
      expect(isSecurityLockedCarryPath(locked)).toBe(true);
    }

    // 3. gstack-ship-receipt verify --body --head enforces symmetric 12-char short SHA matching, PR_BODY_STOP locks at full SHA, and head_tree binding even when --head is omitted
    {
      const f = makeRepo('feat/sec-short-sha-verify');
      const c1 = f.commitFiles({ 'src/x.ts': 'export const x = 1;\n' }, 'feat: x1');
      const bodyOk = path.join(f.root, 'body-short.md');
      const receipt = {
        schema_version: 1,
        head: c1.head,
        head_tree: c1.tree,
        base: 'main',
        version: '1.0.0',
        run: 'short-sha-1',
        review_loop: { passes: 1, blocking_found: 0, deferred: 0, fixed: 0, noted: 0 },
        ci: { state: 'passed', head: c1.head, tree: c1.tree, passed: 10, failed: 0 },
      };
      fs.writeFileSync(bodyOk, 'Summary\n\n' + '```gstack-ship-receipt\n' + JSON.stringify(receipt) + '\n```\n');
      const vMatch = runBin(f.repo, 'gstack-ship-receipt', ['verify', '--body', bodyOk, '--head', c1.head.slice(0, 12)], f.env);
      expect(vMatch.status, vMatch.stderr).toBe(0);
      const vBad = runBin(f.repo, 'gstack-ship-receipt', ['verify', '--body', bodyOk, '--head', 'deadbeef1234'], f.env);
      expect(vBad.status).not.toBe(0);

      // 12-char --head must NOT bypass a PR-body hard stop bound to full 40-char head
      const bodyStopped = path.join(f.root, 'body-stopped.md');
      const stopRun = JSON.stringify({ head: c1.head, run: 'stop-1', mark: 'stop', tree: c1.tree, at: new Date().toISOString(), reason: 'explicit_human_stop', explicit_human_stop: true, review_loop: { passes: 1, blocking_found: 1, deferred: 0 } });
      fs.writeFileSync(bodyStopped, 'Summary\n\n```gstack-ship-receipt\n' + JSON.stringify(receipt) + '\n```\n```gstack-receipt-runs\n' + stopRun + '\n```\n');
      const vStoppedShort = runBin(f.repo, 'gstack-ship-receipt', ['verify', '--body', bodyStopped, '--head', c1.head.slice(0, 12)], f.env);
      expect(vStoppedShort.status).not.toBe(0);

      // Verify run from outside any git checkout with --root <targetRepo> still catches PR-body stop at short --head
      const vOutRoot = runBin(os.tmpdir(), 'gstack-ship-receipt', ['verify', '--root', f.repo, '--body', bodyStopped, '--head', c1.head.slice(0, 12)], f.env);
      expect(vOutRoot.status).not.toBe(0);

      // Omitted --head still catches spoofed head_tree against local git commit
      const bodySpoofTree = path.join(f.root, 'body-spoof-tree.md');
      fs.writeFileSync(bodySpoofTree, 'Summary\n\n```gstack-ship-receipt\n' + JSON.stringify({ ...receipt, head_tree: 'e'.repeat(40), ci: { ...receipt.ci, tree: 'e'.repeat(40) } }) + '\n```\n');
      const vSpoofTree = runBin(f.repo, 'gstack-ship-receipt', ['verify', '--body', bodySpoofTree], f.env);
      expect(vSpoofTree.status).not.toBe(0);

      // Fabricated 40-char receipt.head sharing only the 12-char --head prefix MUST be rejected (cannot preempt git rev-parse)
      const forgedHead = c1.head.slice(0, 12) + 'f'.repeat(28);
      const bodyForgedHead = path.join(f.root, 'body-forged-head.md');
      fs.writeFileSync(bodyForgedHead, 'Summary\n\n```gstack-ship-receipt\n' + JSON.stringify({ ...receipt, head: forgedHead, head_tree: 'e'.repeat(40), ci: { ...receipt.ci, head: forgedHead, tree: 'e'.repeat(40) } }) + '\n```\n');
      const vForgedHead = runBin(f.repo, 'gstack-ship-receipt', ['verify', '--body', bodyForgedHead, '--head', c1.head.slice(0, 12)], f.env);
      expect(vForgedHead.status).not.toBe(0);

      // Running verify --root <targetRepo> from INSIDE another git repo still catches spoofed head_tree
      const otherRepo = makeRepo('feat/other-checkout');
      const vCrossRepoTree = runBin(otherRepo.repo, 'gstack-ship-receipt', ['verify', '--root', f.repo, '--body', bodySpoofTree], f.env);
      expect(vCrossRepoTree.status).not.toBe(0);
    }

    // 4. ciBindingProblem catches contradictions, allows carried carry.from/carry.trees, and isOpenFinding preserves disposition=rejected
    const hA = 'a'.repeat(40), hB = 'b'.repeat(40), tA = 'c'.repeat(40), tB = 'd'.repeat(40);
    expect(ciBindingProblem({ state: 'success', failed: 2 })).toBeDefined();
    expect(ciBindingProblem({ state: 'PASSED', pending: 1 })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', fail: 1 })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', failed: -1 })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', status: 'failed' })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', head: hB, tree: tA }, { head: hA, head_tree: tA })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', head: hA, tree: tB }, { head: hA, head_tree: tA })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', head: hA, tree: tA, passed: 10, failed: 0, pending: 0 }, { head: hA, head_tree: tA })).toBeUndefined();
    expect(ciBindingProblem({ state: 'passed', head: hA, tree: tA }, { head: hB, head_tree: tB, carry: { from: hA, trees: [tA] } })).toBeUndefined();
    expect(ciBindingProblem({ state: 'passed', head: 'f'.repeat(40), tree: tA }, { head: hB, head_tree: tB, carry: { from: hA, trees: [tA] } })).toBeDefined();
    expect(ciBindingProblem({ conclusion: 'success', failures: 2 })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', errors: 1 })).toBeDefined();
    expect(ciBindingProblem({ status: 'completed', state: 'success', head: hA, tree: tA }, { head: hA, head_tree: tA })).toBeUndefined();
    expect(ciBindingProblem({ state: 'completed', conclusion: 'success', failed: 3 })).toBeDefined();
    expect(ciBindingProblem({ state: '', conclusion: 'success', failed: 3 })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', conclusion: 'failure' })).toBeDefined();
    expect(ciBindingProblem({ conclusion: 'success', status: 'in_progress' })).toBeDefined();
    expect(isOpenFinding({ severity: 'CRITICAL', blocking: true, disposition: 'rejected' })).toBe(false);
    expect(isOpenFinding({ action: 'noted', blocking: true, disposition: 'rejected' })).toBe(false);
    expect(isOpenFinding({ action: 'deferred', blocking: true, status: 'closed' })).toBe(true);
    expect(isOpenFinding({ severity: 'CRITICAL', blocking: true, disposition: 'deferred' })).toBe(true);

    // 5. findUnaccountedAncestorBlockers + collectUnclearedAncestorStopBlockers hardening
    {
      const f = makeRepo('feat/sec-ancestor-order');
      const c1 = f.commitFiles({ 'src/a.ts': 'export const a = 1;\n' }, 'feat: c1');
      const c2 = f.commitFiles({ 'src/a.ts': 'export const a = 2;\n' }, 'feat: c2');
      const stopAt = '2026-12-20T05:00:00Z';
      const transientEntry = {
        blocker: 'src/a.ts:1:bug',
        stopHead: c1.head,
        stopTree: c1.tree,
        stopAtMs: Date.parse(stopAt),
        reason: 'TRANSIENT_TIMEOUT',
        isStrictAncestor: true,
        isPreservedLocal: false,
      };
      const hardEntry = { ...transientEntry, reason: 'STALLED_LOOP' };
      const sum = { revision: { head: c2.head, tree: c2.tree } } as any;

      // cosmetic_advisory verified_closed never satisfies substantive ancestor blocker
      const advisoryClose = [{
        round: 1,
        evaluated_at_utc: '2026-12-20T05:05:00Z',
        evaluated_head_sha: c2.head,
        evaluated_tree_sha: c2.tree,
        findings: [{ finding_id: 'r1-1', root_cause_id: 'src/a.ts:1:bug', raw_finding_id: 'src/a.ts:1:bug', classification: 'cosmetic_advisory', status: 'verified_closed' }],
      }] as any;
      expect(findUnaccountedAncestorBlockers(sum, [transientEntry], advisoryClose, { cwd: f.repo, env: f.env })).toContain('src/a.ts:1:bug');

      // Non-transient stop rejects pre-stop verified_closed, AND transient stop rejects pre-stop verified_closed on stopHead/stopTree
      const preStopHard = [{
        round: 1,
        evaluated_at_utc: '2026-12-20T04:55:00Z',
        evaluated_head_sha: c2.head,
        evaluated_tree_sha: c2.tree,
        findings: [{ finding_id: 'r1-1', root_cause_id: 'src/a.ts:1:bug', raw_finding_id: 'src/a.ts:1:bug', classification: 'substantive_blocker', status: 'verified_closed' }],
      }] as any;
      expect(findUnaccountedAncestorBlockers(sum, [hardEntry], preStopHard, { cwd: f.repo, env: f.env })).toContain('src/a.ts:1:bug');

      const preStopSameHead = [{
        round: 1,
        evaluated_at_utc: '2026-12-20T04:55:00Z',
        evaluated_head_sha: c1.head,
        evaluated_tree_sha: c1.tree,
        findings: [{ finding_id: 'r1-1', root_cause_id: 'src/a.ts:1:bug', raw_finding_id: 'src/a.ts:1:bug', classification: 'substantive_blocker', status: 'verified_closed' }],
      }] as any;
      expect(findUnaccountedAncestorBlockers(sum, [transientEntry], preStopSameHead, { cwd: f.repo, env: f.env })).toContain('src/a.ts:1:bug');

      // renamed_from closes matching ancestor blocker when verified_closed on descendant commit
      const renamedClose = [{
        round: 1,
        evaluated_at_utc: '2026-12-20T05:05:00Z',
        evaluated_head_sha: c2.head,
        evaluated_tree_sha: c2.tree,
        findings: [{ finding_id: 'r1-new', root_cause_id: 'src/a.ts:1:renamed-bug', renamed_from: 'src/a.ts:1:bug', classification: 'substantive_blocker', status: 'verified_closed' }],
      }] as any;
      expect(findUnaccountedAncestorBlockers(sum, [hardEntry], renamedClose, { cwd: f.repo, env: f.env })).toEqual([]);

      // Unaccounted summary.unresolved_blockers voice blocker (absent from rounds) fails closed
      const sumWithVoice = { revision: { head: c2.head, tree: c2.tree }, unresolved_blockers: ['src/v.ts:9:voice-bug'] } as any;
      expect(findUnaccountedAncestorBlockers(sumWithVoice, [], [], { cwd: f.repo, env: f.env })).toContain('src/v.ts:9:voice-bug');

      // Amended same-tree stop (different SHA, identical tree) stays active in collectUnclearedAncestorStopBlockers
      const amended = collectUnclearedAncestorStopBlockers(
        f.repo,
        f.env,
        {
          branch: 'feat/sec-ancestor-order',
          revision: { head: c2.head, tree: c2.tree },
          records: [],
          stops: [
            { at: '2026-12-20T05:00:00Z', head: '7'.repeat(40), tree: c2.tree, reason: 'explicit_human_stop', unresolved_blockers: ['src/a.ts:1:amended-bug'] },
          ],
        },
        {},
      );
      expect(amended.ok).toBe(true);
      if (amended.ok) expect(amended.entries.map(e => e.blocker)).toContain('src/a.ts:1:amended-bug');

      // Reopened or new_regression in a later round invalidates an earlier verified_closed
      for (const laterStatus of ['open', 'reopened', 'new_regression'] as const) {
        const laterBad = [
          {
            round: 1,
            evaluated_at_utc: '2026-12-20T05:05:00Z',
            evaluated_head_sha: c1.head,
            evaluated_tree_sha: c1.tree,
            findings: [{ finding_id: 'r1-1', root_cause_id: 'src/a.ts:1:bug', raw_finding_id: 'src/a.ts:1:bug', classification: 'substantive_blocker', status: 'verified_closed' }],
          },
          {
            round: 2,
            evaluated_at_utc: '2026-12-20T05:10:00Z',
            evaluated_head_sha: c2.head,
            evaluated_tree_sha: c2.tree,
            findings: [{ finding_id: 'r2-1', root_cause_id: 'src/a.ts:1:bug', raw_finding_id: 'src/a.ts:1:bug', classification: 'substantive_blocker', status: laterStatus }],
          },
          {
            round: 3,
            evaluated_at_utc: '2026-12-20T05:15:00Z',
            evaluated_head_sha: c2.head,
            evaluated_tree_sha: c2.tree,
            findings: [],
          },
        ] as any;
        expect(findUnaccountedAncestorBlockers(sum, [transientEntry], laterBad, { cwd: f.repo, env: f.env })).toContain('src/a.ts:1:bug');
      }

      // collectUnclearedAncestorStopBlockers: standalone voice review-log clean row does NOT clear stop, unreachable clean round does NOT DoS, and duplicate stop preserves stricter metadata
      const collected = collectUnclearedAncestorStopBlockers(
        f.repo,
        f.env,
        {
          branch: 'feat/sec-ancestor-order',
          revision: { head: c2.head, tree: c2.tree },
          records: [
            { source: 'review-log', log_skill: 'codex-review', status: 'clean', head: c2.head, tree: c2.tree, completed_at: '2026-12-20T05:30:00Z' },
            { source: 'dispatch', status: 'clean', head: 'f'.repeat(40), tree: 'e'.repeat(40), completed_at: '2026-12-20T05:20:00Z' },
          ],
          stops: [
            { at: '2026-12-20T05:00:00Z', head: c1.head, tree: c1.tree, reason: 'explicit_human_stop', unresolved_blockers: ['src/a.ts:1:bug'] },
            { at: '2026-12-20T05:05:00Z', head: c1.head, tree: c1.tree, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/a.ts:1:bug'] },
          ],
        },
        {},
      );
      expect(collected.ok).toBe(true);
      if (collected.ok) {
        expect(collected.entries).toHaveLength(1);
        expect(collected.entries[0]!.reason).toBe('explicit_human_stop');
      }

      // Missing/pruned old stop commit SHA does not deadlock convergence with ancestor_blocker_lineage_unverifiable
      const prunedStop = collectUnclearedAncestorStopBlockers(
        f.repo,
        f.env,
        {
          branch: 'feat/sec-ancestor-order',
          revision: { head: c2.head, tree: c2.tree },
          records: [],
          stops: [
            { at: '2026-12-20T04:00:00Z', head: '9'.repeat(40), tree: '8'.repeat(40), reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/old.ts:1:bug'] },
          ],
        },
        {},
      );
      expect(prunedStop.ok).toBe(true);
      if (prunedStop.ok) expect(prunedStop.entries).toHaveLength(0);

      // explicitHumanStop prevents same-head PR_ROUND_CAP bypass and same-round open voice finding blocks closure
      const explicitSameHead = {
        blocker: 'src/a.ts:1:bug',
        stopHead: c2.head,
        stopTree: c2.tree,
        stopAtMs: Date.parse(stopAt),
        reason: 'PR_ROUND_CAP',
        isStrictAncestor: false,
        isPreservedLocal: false,
        explicitHumanStop: true,
      };
      expect(findUnaccountedAncestorBlockers(sum, [explicitSameHead], [], { cwd: f.repo, env: f.env })).toContain('src/a.ts:1:bug');
      const sameRoundOpenVoice = [
        {
          round: 1,
          evaluated_at_utc: '2026-12-20T05:05:00Z',
          evaluated_head_sha: c1.head,
          evaluated_tree_sha: c1.tree,
          findings: [
            { finding_id: 'r1-1', root_cause_id: 'src/a.ts:1:bug', raw_finding_id: 'src/a.ts:1:bug', classification: 'substantive_blocker', status: 'verified_closed' },
            { finding_id: 'r1-v1', root_cause_id: 'src/a.ts:1:bug', raw_finding_id: 'src/a.ts:1:bug', classification: 'substantive_blocker', status: 'open' },
          ],
        },
        {
          round: 2,
          evaluated_at_utc: '2026-12-20T05:10:00Z',
          evaluated_head_sha: c2.head,
          evaluated_tree_sha: c2.tree,
          findings: [],
        },
      ] as any;
      expect(findUnaccountedAncestorBlockers(sum, [transientEntry], sameRoundOpenVoice, { cwd: f.repo, env: f.env })).toContain('src/a.ts:1:bug');
    }
  }, 60_000);
});
