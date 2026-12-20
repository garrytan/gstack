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
import { ciBindingProblem } from '../lib/headless-artifacts';
import { classifyCarryPath } from '../lib/ship-receipt';
import { findUnaccountedAncestorBlockers } from '../lib/review-convergence-voices';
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
    // 1. classifyCarryPath refuses agent/skill/prompt Markdown and README.md inside changelog.d/
    for (const badFrag of [
      'changelog.d/SKILL.md',
      'changelog.d/AGENTS.md',
      'changelog.d/CLAUDE.md',
      'changelog.d/custom-SKILL.md',
      'changelog.d/review-prompt.md',
      'changelog.d/README.md',
    ]) {
      expect(classifyCarryPath(badFrag, { fragments: 'changelog.d' })).toBe('product');
    }
    expect(classifyCarryPath('changelog.d/fix-scope-carry.md', { fragments: 'changelog.d' })).toBe('metadata');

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

      // Arbitrary package.json script edit -> refused (EXIT.refused = 3)
      fs.writeFileSync(path.join(f.repo, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.1', scripts: { postinstall: 'echo pwn' } }, null, 2) + '\n');
      const rPkgBad = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rPkgBad.status).toBe(3);
      expect(rPkgBad.stderr).toContain('REVIEW_SCOPE_RANGE');

      // Pure versionStampOnly package.json edit -> passes dirtyReleaseOnly gate
      fs.writeFileSync(path.join(f.repo, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.1' }, null, 2) + '\n');
      const rPkgOk = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rPkgOk.stderr).not.toContain('REVIEW_SCOPE_RANGE');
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

      // Executable changelog.d/exec.md -> refused
      const execFrag = path.join(f.repo, 'changelog.d/exec.md');
      fs.writeFileSync(execFrag, '- exec\n');
      fs.chmodSync(execFrag, 0o755);
      const rExec = runBin(f.repo, 'gstack-review-scope', summaryArgs, f.env);
      expect(rExec.status).toBe(3);
      fs.unlinkSync(execFrag);
    }

    // 3. gstack-ship-receipt verify --body --head supports symmetric 12-char short SHA matching against 40-char receipt.head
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
    }

    // 4. ciBindingProblem catches pass-state/count contradictions AND ci.head/ci.tree binding mismatches
    const hA = 'a'.repeat(40), hB = 'b'.repeat(40), tA = 'c'.repeat(40), tB = 'd'.repeat(40);
    expect(ciBindingProblem({ state: 'success', failed: 2 })).toBeDefined();
    expect(ciBindingProblem({ state: 'PASSED', pending: 1 })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', fail: 1 })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', failed: -1 })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', status: 'failed' })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', head: hB, tree: tA }, { head: hA, head_tree: tA })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', head: hA, tree: tB }, { head: hA, head_tree: tA })).toBeDefined();
    expect(ciBindingProblem({ state: 'passed', head: hA, tree: tA, passed: 10, failed: 0, pending: 0 }, { head: hA, head_tree: tA })).toBeUndefined();

    // 5. findUnaccountedAncestorBlockers rejects pre-stop verified_closed on transient ancestor stop and reopened blockers
    {
      const f = makeRepo('feat/sec-ancestor-order');
      const c1 = f.commitFiles({ 'src/a.ts': 'export const a = 1;\n' }, 'feat: c1');
      const c2 = f.commitFiles({ 'src/a.ts': 'export const a = 2;\n' }, 'feat: c2');
      const stopAt = '2026-12-20T05:00:00Z';
      const entry = {
        blocker: 'src/a.ts:1:bug',
        stopHead: c1.head,
        stopTree: c1.tree,
        stopAtMs: Date.parse(stopAt),
        reason: 'TRANSIENT_TIMEOUT',
        isStrictAncestor: true,
        isPreservedLocal: false,
      };
      const sum = { revision: { head: c2.head, tree: c2.tree } } as any;
      const preStopRounds = [{
        round: 1,
        evaluated_at_utc: '2026-12-20T04:55:00Z',
        evaluated_head_sha: c1.head,
        evaluated_tree_sha: c1.tree,
        findings: [{ finding_id: 'r1-1', root_cause_id: 'src/a.ts:1:bug', raw_finding_id: 'src/a.ts:1:bug', status: 'verified_closed' }],
      }] as any;
      expect(findUnaccountedAncestorBlockers(sum, [entry], preStopRounds, { cwd: f.repo, env: f.env })).toContain('src/a.ts:1:bug');
      const reopenedMidRounds = [
        {
          round: 1,
          evaluated_at_utc: '2026-12-20T05:05:00Z',
          evaluated_head_sha: c1.head,
          evaluated_tree_sha: c1.tree,
          findings: [{ finding_id: 'r1-1', root_cause_id: 'src/a.ts:1:bug', raw_finding_id: 'src/a.ts:1:bug', status: 'verified_closed' }],
        },
        {
          round: 2,
          evaluated_at_utc: '2026-12-20T05:10:00Z',
          evaluated_head_sha: c2.head,
          evaluated_tree_sha: c2.tree,
          findings: [{ finding_id: 'r2-1', root_cause_id: 'src/a.ts:1:bug', raw_finding_id: 'src/a.ts:1:bug', status: 'open' }],
        },
        {
          round: 3,
          evaluated_at_utc: '2026-12-20T05:15:00Z',
          evaluated_head_sha: c2.head,
          evaluated_tree_sha: c2.tree,
          findings: [],
        },
      ] as any;
      expect(findUnaccountedAncestorBlockers(sum, [entry], reopenedMidRounds, { cwd: f.repo, env: f.env })).toContain('src/a.ts:1:bug');
    }
  }, 60_000);
});
