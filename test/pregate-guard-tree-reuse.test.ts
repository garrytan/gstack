/**
 * Strict git-tree-SHA input-hashed evidence reuse for local pregate guards (lib/ci-carry.ts, lib/pregate/checks/guards.ts).
 *
 * Proves:
 *   1. Identical tree + head + base + policy + guards + touched + runtime + runtimeIdentity hits reuse without re-running the guard subprocess.
 *   2. Any 1-byte change to tree, head, base, policy, selection, touched files, runtime, or runtimeIdentity immediately invalidates reuse.
 *   3. --no-ci-carry bypasses reuse and forces fresh guard execution.
 *   4. Newer failures (in any repo-local pregate file OR in the per-command evidence ledger) veto older passes at the same tree.
 *   5. CI-derived guard passes (source !== 'local') are never cached locally and must revalidate through record-ci.
 *   6. Changing or removing Node on PATH (leaving Bun unchanged) changes runtimeIdentity and invalidates guard reuse.
 *   7. --allow-repo-commands remains fail-closed even when an identical-tree pass record exists, and Tier-1 secrets always runs fresh.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findReusableGuardCheck, guardReuseKey, guardRuntimeIdentity, type GuardReuseTarget } from '../lib/ci-carry';
import { EXIT, type PregateFile } from '../lib/headless-artifacts';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const temps: string[] = [];
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeTarget(overrides: Partial<GuardReuseTarget> = {}): GuardReuseTarget {
  return {
    tree: 'a'.repeat(40),
    head: 'b'.repeat(40),
    base: 'main@1234567890ab',
    policy: '.gstack/pregate.json',
    policyDigest: 'c'.repeat(64),
    policyUserPath: undefined,
    guardsHash: 'd'.repeat(64),
    touchedHash: 'e'.repeat(64),
    runtime: 'bun=1.4.4',
    runtimeIdentity: '1'.repeat(64),
    ...overrides,
  };
}

function makeRecord(
  target: GuardReuseTarget,
  opts: { status?: 'pass' | 'fail' | 'incomplete' | 'warn'; generatedAt?: string; source?: 'local' | 'ci' } = {},
): PregateFile {
  const status = opts.status ?? 'pass';
  const source = opts.source ?? 'local';
  return {
    schema_version: 1,
    generated_at: opts.generatedAt ?? '2026-12-16T19:30:00.000Z',
    head: target.head,
    tree: target.tree,
    base: target.base,
    policy: target.policy,
    policy_digest: target.policyDigest,
    policy_user_path: target.policyUserPath,
    checks: [
      {
        id: 'guards',
        stage: 'preflight',
        status,
        ms: 42,
        detail: '1 guard(s) passed: marker',
        inputs: {
          tree: target.tree,
          head: target.head,
          base: target.base,
          touched: target.touchedHash,
          guards: target.guardsHash,
          runtime: target.runtime,
          runtime_identity: target.runtimeIdentity,
          source,
          ...(target.policyDigest ? { policy: target.policyDigest } : {}),
        },
        lines: [],
      },
    ],
  };
}

describe('guardReuseKey & findReusableGuardCheck (unit)', () => {
  test('matches exact inputs with a deterministic SHA-256 key and invalidates on any 1-byte input change', () => {
    const base = makeTarget();
    const record = makeRecord(base);
    const hit = findReusableGuardCheck([record], base, () => base.tree);
    expect(hit).not.toBeNull();
    expect(hit!.key).toBe(guardReuseKey(base));
    expect(hit!.key).toMatch(/^[0-9a-f]{64}$/);
    expect(hit!.recordedAt).toBe('2026-12-16T19:30:00.000Z');

    const mutations: Array<[string, Partial<GuardReuseTarget>]> = [
      ['tree', { tree: 'f' + base.tree.slice(1) }],
      ['head', { head: 'f' + base.head.slice(1) }],
      ['base', { base: 'main@1234567890ac' }],
      ['policy', { policy: 'defaults' }],
      ['policyDigest', { policyDigest: 'f' + base.policyDigest!.slice(1) }],
      ['policyUserPath', { policyUserPath: path.join(os.tmpdir(), 'user-pregate.json') }],
      ['guardsHash', { guardsHash: 'f' + base.guardsHash.slice(1) }],
      ['touchedHash', { touchedHash: 'f' + base.touchedHash.slice(1) }],
      ['runtime', { runtime: 'bun=1.4.5' }],
      ['runtimeIdentity', { runtimeIdentity: '2'.repeat(64) }],
    ];
    for (const [field, patch] of mutations) {
      const changed = makeTarget(patch);
      expect([field, guardReuseKey(changed) !== guardReuseKey(base)]).toEqual([field, true]);
      expect([field, findReusableGuardCheck([record], changed, () => changed.tree)]).toEqual([field, null]);
    }
  });

  test('vetoes older passes when a newer or un-timestamped failure or evidence ledger failure exists, excludes CI-derived passes, and refuses TOCTOU drift', () => {
    const target = makeTarget();
    for (const status of ['fail', 'incomplete', 'warn'] as const) {
      expect(findReusableGuardCheck([makeRecord(target, { status })], target, () => target.tree)).toBeNull();
    }
    // CI-derived guard passes must never be cached locally.
    expect(findReusableGuardCheck([makeRecord(target, { source: 'ci' })], target, () => target.tree)).toBeNull();
    // Newer failure vetoes older pass regardless of candidate ordering.
    const olderPass = makeRecord(target, { status: 'pass', generatedAt: '2026-12-16T19:30:00.000Z' });
    const newerFail = makeRecord(target, { status: 'fail', generatedAt: '2026-12-16T19:31:00.000Z' });
    expect(findReusableGuardCheck([olderPass, newerFail], target, () => target.tree)).toBeNull();
    expect(findReusableGuardCheck([newerFail, olderPass], target, () => target.tree)).toBeNull();
    // Newer pass after an older failure is accepted.
    const newerPass = makeRecord(target, { status: 'pass', generatedAt: '2026-12-16T19:32:00.000Z' });
    expect(findReusableGuardCheck([newerFail, newerPass], target, () => target.tree)?.recordedAt).toBe('2026-12-16T19:32:00.000Z');
    // Evidence ledger failure veto at or after pass timestamp rejects reuse.
    expect(findReusableGuardCheck([olderPass], target, () => target.tree, () => true)).toBeNull();
    // TOCTOU live-tree drift rejects reuse.
    expect(findReusableGuardCheck([olderPass], target, () => '9'.repeat(40))).toBeNull();
    expect(findReusableGuardCheck([olderPass], target, () => null)).toBeNull();
  });

  test('guardRuntimeIdentity changes when Node version on PATH changes while Bun label stays identical', () => {
    const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-node-id1-'));
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-node-id2-'));
    temps.push(d1, d2);
    const bunBin = Bun.which('bun')!;
    for (const [dir, ver] of [[d1, 'v24.18.0'], [d2, 'v22.0.0']] as const) {
      fs.symlinkSync(bunBin, path.join(dir, 'bun'));
      const nodeShim = path.join(dir, 'node');
      fs.writeFileSync(nodeShim, `#!/bin/sh\necho ${ver}\n`, { mode: 0o755 });
    }
    const id1 = guardRuntimeIdentity({ ...process.env, PATH: `${d1}:/usr/bin:/bin` }, 'bun=1.4.4');
    const id2 = guardRuntimeIdentity({ ...process.env, PATH: `${d2}:/usr/bin:/bin` }, 'bun=1.4.4');
    expect(id1).not.toBe(id2);
  });
});

describe('gstack-pregate end-to-end strict tree-SHA guard reuse', () => {
  test('reuses passing guards across stages on identical tree, vetoes older passes after a newer forced failure, invalidates on 1-byte edit or --no-ci-carry, and preserves --allow-repo-commands and Tier-1 secrets', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-guard-reuse-'));
    temps.push(tmp);
    const counterPath = path.join(tmp, 'guard-runs.log');
    const failFlagPath = path.join(tmp, 'force-fail');
    const guardScript = [
      "const fs = require('node:fs');",
      "const logPath = process.env.GUARD_COUNTER_LOG;",
      "if (logPath) fs.appendFileSync(logPath, 'run\\n');",
      "if (process.env.GUARD_FAIL_FLAG && fs.existsSync(process.env.GUARD_FAIL_FLAG)) { console.log('guard forced fail'); process.exit(1); }",
      "const src = fs.readFileSync('lib/app.js', 'utf8');",
      "if (src.includes('FAIL_GUARD')) { console.log('guard saw FAIL_GUARD'); process.exit(1); }",
      "console.log('guard ok');",
      "process.exit(0);",
    ].join('\n') + '\n';

    const repo = makeFixtureRepo({
      pregate: {
        ...BASE_PREGATE,
        guards: [{ id: 'marker', when: ['lib/**'], command: 'node scripts/check-marker.js', fix: 'remove FAIL_GUARD from lib/app.js' }],
      },
      baseFiles: {
        'scripts/check-marker.js': guardScript,
        'lib/app.js': 'export const value = 1;\n',
      },
    });
    repos.push(repo);
    commit(repo, { 'lib/app.js': 'export const value = 2;\n' });

    const pregate = (args: string[]) => runBin(repo, 'gstack-pregate', ['--base', 'main', ...args], { GUARD_COUNTER_LOG: counterPath, GUARD_FAIL_FLAG: failFlagPath });
    const runs = () => (fs.existsSync(counterPath) ? fs.readFileSync(counterPath, 'utf8').trim().split('\n').filter(Boolean).length : 0);

    // 1. Fresh run in --stage guards executes the guard once and passes.
    const r1 = pregate(['--allow-repo-commands', '--stage', 'guards']);
    expect(r1.status).toBe(EXIT.ok);
    expect(runs()).toBe(1);
    expect(r1.out).toContain('1 guard(s) passed: marker');
    expect(r1.out).not.toContain('GUARD_TREE_REUSE:');

    // 2. Identical tree in --stage preflight reuses guards (0 extra guard executions) while Tier-1 secrets runs fresh.
    const r2 = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(r2.status).toBe(EXIT.ok);
    expect(runs()).toBe(1);
    expect(r2.out).toContain('GUARD_TREE_REUSE: reused 1 guard(s)');
    const outJson = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')) as PregateFile;
    const secretsCheck = outJson.checks.find(c => c.id === 'secrets');
    expect(secretsCheck?.status).toBe('pass');
    expect(secretsCheck?.detail ?? '').not.toContain('reused');

    // 3. Newer forced failure (--stage guards --no-ci-carry) vetoes the older passing pregate.json on the next preflight.
    fs.writeFileSync(failFlagPath, '1');
    const rForcedFail = pregate(['--allow-repo-commands', '--stage', 'guards', '--no-ci-carry']);
    expect(rForcedFail.status).toBe(EXIT.fail);
    expect(rForcedFail.out).toContain('PREGATE_GUARD_FAILED');
    expect(runs()).toBe(2);

    const rVetoed = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rVetoed.status).toBe(EXIT.fail);
    expect(rVetoed.out).toContain('PREGATE_GUARD_FAILED');
    expect(rVetoed.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(3);
    fs.rmSync(failFlagPath, { force: true });

    // 4. Fresh passing run supersedes the older failure; without --allow-repo-commands still refuses.
    const rRecover = pregate(['--allow-repo-commands', '--stage', 'guards']);
    expect(rRecover.status).toBe(EXIT.ok);
    expect(runs()).toBe(4);

    const rNoAllow = pregate(['--stage', 'guards']);
    expect(rNoAllow.status).toBe(EXIT.fail);
    expect(rNoAllow.out).toContain('REPO_COMMANDS_NOT_ALLOWED');
    expect(runs()).toBe(4);

    // 5. 1-byte working-tree edit immediately changes wtree and invalidates reuse.
    fs.writeFileSync(path.join(repo.work, 'lib/app.js'), 'export const value = 3;\n');
    const rEdit = pregate(['--allow-repo-commands', '--stage', 'guards']);
    expect(rEdit.status).toBe(EXIT.ok);
    expect(runs()).toBe(5);
    expect(rEdit.out).not.toContain('GUARD_TREE_REUSE:');
  }, 30_000);
});
