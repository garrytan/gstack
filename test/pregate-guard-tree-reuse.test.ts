/**
 * Strict git-tree-SHA input-hashed evidence reuse for local pregate guards (lib/ci-carry.ts, lib/pregate/checks/guards.ts).
 *
 * Proves:
 *   1. Identical tree + head + base + policy + guards + touched + runtime + runtimeIdentity hits reuse without re-running the guard subprocess.
 *   2. Any 1-byte change to tree, head, base, policy, selection, touched files, runtime, or runtimeIdentity immediately invalidates reuse.
 *   3. --no-ci-carry bypasses BOTH aggregate guard reuse and per-guard gstack-evidence priorPass reuse.
 *   4. Immutable guard.inputs.executed_at preserves newer T2 failure vetoes even after mergeSameTreeChecks (--only secrets) re-stamps cand.generated_at=T3.
 *   5. Veto matching checks cross-policy failures (--policy-from head vs base), thrown incomplete checks lacking inputs.guards, .git/gstack/pregate-*.json, the by-tree mirror (veto-only), corrupt sibling files (fail-closed), and real gstack-evidence JSONL ledger failures (resisting null lines and un-timestamped exit=0 rows).
 *   6. CI-derived guard passes (source !== 'local') are never cached locally and must revalidate through record-ci.
 *   7. Changing or removing Node on PATH (leaving Bun unchanged) changes runtimeIdentity and invalidates guard reuse.
 *   8. --allow-repo-commands remains fail-closed even when an identical-tree pass record exists, and Tier-1 secrets always runs fresh.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_GUARD_REUSE_MAX_AGE_MS, evidenceRuntimeIdentity, findReusableGuardCheck, guardReuseKey, guardRuntimeIdentity, type GuardReuseTarget } from '../lib/ci-carry';
import { pregateMirrorPath } from '../lib/pregate';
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
    checkout: '0'.repeat(64),
    ...overrides,
  };
}

function makeRecord(
  target: GuardReuseTarget,
  opts: { status?: 'pass' | 'fail' | 'incomplete' | 'warn'; generatedAt?: string; executedAt?: string; source?: 'local' | 'ci' | 'evidence'; policy?: string; guardsHash?: string; omitGuardsHash?: boolean } = {},
): PregateFile {
  const status = opts.status ?? 'pass';
  const source = opts.source ?? 'local';
  const executedAt = 'executedAt' in opts ? opts.executedAt : (opts.generatedAt ?? '2026-12-16T19:30:00.000Z');
  const inputs: Record<string, string> = {
    tree: target.tree,
    head: target.head,
    base: target.base,
    touched: target.touchedHash,
    runtime: target.runtime,
    runtime_identity: target.runtimeIdentity,
    checkout: target.checkout,
    source,
    ...(opts.omitGuardsHash ? {} : { guards: opts.guardsHash ?? target.guardsHash }),
    ...(executedAt ? { executed_at: executedAt } : {}),
    ...(target.policyDigest ? { policy: target.policyDigest } : {}),
  };
  return {
    schema_version: 1,
    generated_at: 'generatedAt' in opts ? opts.generatedAt : '2026-12-16T19:30:00.000Z',
    head: target.head,
    tree: target.tree,
    base: target.base,
    policy: opts.policy ?? target.policy,
    policy_digest: target.policyDigest,
    policy_user_path: target.policyUserPath,
    checks: [
      {
        id: 'guards',
        stage: 'preflight',
        status,
        ms: 42,
        detail: '1 guard(s) passed: marker',
        inputs,
        lines: [],
      },
    ],
  };
}

describe('guardReuseKey & findReusableGuardCheck (unit)', () => {
  const fixedNow = Date.parse('2026-12-16T20:00:00.000Z');

  test('matches exact inputs with a deterministic SHA-256 key and invalidates on any 1-byte input change', () => {
    const base = makeTarget();
    const record = makeRecord(base);
    const hit = findReusableGuardCheck([record], base, () => base.tree, undefined, [], { nowMs: fixedNow });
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
      ['checkout', { checkout: 'f' + base.checkout.slice(1) }],
    ];
    for (const [field, patch] of mutations) {
      const changed = makeTarget(patch);
      expect([field, guardReuseKey(changed) !== guardReuseKey(base)]).toEqual([field, true]);
      expect([field, findReusableGuardCheck([record], changed, () => changed.tree, undefined, [], { nowMs: fixedNow })]).toEqual([field, null]);
    }
  });

  test('vetoes older passes across equal/un-timestamped/cross-policy/cross-selection/thrown-incomplete/veto-only records, rejects future/expired timestamps, excludes CI and evidence passes, and refuses TOCTOU drift', () => {
    const target = makeTarget();
    const opts = { nowMs: fixedNow };
    for (const status of ['fail', 'incomplete', 'warn'] as const) {
      expect(findReusableGuardCheck([makeRecord(target, { status })], target, () => target.tree, undefined, [], opts)).toBeNull();
    }
    // CI-derived and evidence-reused passes must never be cached as fresh local passes.
    expect(findReusableGuardCheck([makeRecord(target, { source: 'ci' })], target, () => target.tree, undefined, [], opts)).toBeNull();
    expect(findReusableGuardCheck([makeRecord(target, { source: 'evidence' })], target, () => target.tree, undefined, [], opts)).toBeNull();
    // Future (clock step back) and expired (>24h) passes are rejected.
    expect(findReusableGuardCheck([makeRecord(target, { executedAt: '2026-12-16T20:05:00.000Z' })], target, () => target.tree, undefined, [], opts)).toBeNull();
    expect(findReusableGuardCheck([makeRecord(target, { executedAt: new Date(fixedNow - DEFAULT_GUARD_REUSE_MAX_AGE_MS - 1000).toISOString() })], target, () => target.tree, undefined, [], opts)).toBeNull();
    // Newer, equal-timestamp, un-timestamped, cross-policy, cross-selection (--policy-from head), and thrown-incomplete failures veto older passes regardless of cand.generated_at re-stamping.
    const olderPassRestamped = makeRecord(target, { status: 'pass', executedAt: '2026-12-16T19:30:00.000Z', generatedAt: '2026-12-16T19:35:00.000Z' });
    const newerFail = makeRecord(target, { status: 'fail', executedAt: '2026-12-16T19:31:00.000Z', generatedAt: '2026-12-16T19:31:00.000Z' });
    const equalFail = makeRecord(target, { status: 'fail', executedAt: '2026-12-16T19:30:00.000Z' });
    const untimestampedFail = makeRecord(target, { status: 'fail', executedAt: undefined, generatedAt: undefined });
    const crossPolicyFail = makeRecord(target, { status: 'fail', policy: 'origin/main@base:.gstack/pregate.json', executedAt: '2026-12-16T19:31:00.000Z' });
    const crossSelectionFail = makeRecord(target, { status: 'fail', guardsHash: '9'.repeat(64), executedAt: '2026-12-16T19:31:00.000Z' });
    const thrownIncomplete = makeRecord(target, { status: 'incomplete', omitGuardsHash: true, executedAt: undefined, generatedAt: '2026-12-16T19:31:00.000Z' });
    expect(findReusableGuardCheck([olderPassRestamped, newerFail], target, () => target.tree, undefined, [], opts)).toBeNull();
    expect(findReusableGuardCheck([newerFail, olderPassRestamped], target, () => target.tree, undefined, [], opts)).toBeNull();
    expect(findReusableGuardCheck([olderPassRestamped, equalFail], target, () => target.tree, undefined, [], opts)).toBeNull();
    expect(findReusableGuardCheck([olderPassRestamped, untimestampedFail], target, () => target.tree, undefined, [], opts)).toBeNull();
    expect(findReusableGuardCheck([olderPassRestamped, crossPolicyFail], target, () => target.tree, undefined, [], opts)).toBeNull();
    expect(findReusableGuardCheck([olderPassRestamped, crossSelectionFail], target, () => target.tree, undefined, [], opts)).toBeNull();
    expect(findReusableGuardCheck([olderPassRestamped, thrownIncomplete], target, () => target.tree, undefined, [], opts)).toBeNull();
    // Veto-only records veto stale passes, while a pass in vetoCandidates never grants reuse.
    expect(findReusableGuardCheck([olderPassRestamped], target, () => target.tree, undefined, [newerFail], opts)).toBeNull();
    expect(findReusableGuardCheck([], target, () => target.tree, undefined, [olderPassRestamped], opts)).toBeNull();
    // Newer pass after an older failure is accepted.
    const newerPass = makeRecord(target, { status: 'pass', executedAt: '2026-12-16T19:32:00.000Z', generatedAt: '2026-12-16T19:32:00.000Z' });
    expect(findReusableGuardCheck([newerFail, newerPass], target, () => target.tree, undefined, [], opts)?.recordedAt).toBe('2026-12-16T19:32:00.000Z');
    // Evidence ledger veto and TOCTOU live-tree drift reject reuse.
    expect(findReusableGuardCheck([olderPassRestamped], target, () => target.tree, () => true, [], opts)).toBeNull();
    expect(findReusableGuardCheck([olderPassRestamped], target, () => '9'.repeat(40), undefined, [], opts)).toBeNull();
    expect(findReusableGuardCheck([olderPassRestamped], target, () => null, undefined, [], opts)).toBeNull();
  });

  test.skipIf(process.platform === 'win32')('guardRuntimeIdentity changes when Node version changes or Node is removed from PATH while Bun label stays identical', () => {
    const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-node-id1-'));
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-node-id2-'));
    const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-node-id3-'));
    temps.push(d1, d2, d3);
    const bunBin = process.execPath;
    for (const [dir, ver] of [[d1, 'v24.18.0'], [d2, 'v22.0.0']] as const) {
      fs.symlinkSync(bunBin, path.join(dir, 'bun'));
      const nodeShim = path.join(dir, 'node');
      fs.writeFileSync(nodeShim, `#!/bin/sh\necho ${ver}\n`, { mode: 0o755 });
    }
    fs.symlinkSync(bunBin, path.join(d3, 'bun'));
    const id1 = guardRuntimeIdentity({ ...process.env, PATH: `${d1}:/usr/bin:/bin` }, 'bun=1.4.4');
    const id2 = guardRuntimeIdentity({ ...process.env, PATH: `${d2}:/usr/bin:/bin` }, 'bun=1.4.4');
    const idNoNode = guardRuntimeIdentity({ ...process.env, PATH: d3 }, 'bun=1.4.4');
    expect(id1).not.toBe(id2);
    expect(id1).not.toBe(idNoNode);
  });
});

describe('gstack-pregate end-to-end strict tree-SHA guard reuse', () => {
  const guardCmd = 'node scripts/check-marker.js';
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

  function setupHarness() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-guard-reuse-'));
    temps.push(tmp);
    const counterPath = path.join(tmp, 'guard-runs.log');
    const failFlagPath = path.join(tmp, 'force-fail');
    const repo = makeFixtureRepo({
      pregate: {
        ...BASE_PREGATE,
        guards: [{ id: 'marker', when: ['lib/**'], command: guardCmd, fix: 'remove FAIL_GUARD from lib/app.js' }],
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
    const slugOut = runBin(repo, 'gstack-slug', []);
    const slug = /^SLUG=(.+)$/m.exec(slugOut.out)?.[1]?.trim() ?? 'unknown';
    const branch = /^BRANCH=(.+)$/m.exec(slugOut.out)?.[1]?.trim() ?? 'no-branch';
    const ledgerFile = path.join(repo.home, 'projects', slug, `${branch}-evidence.jsonl`);
    const cmdSha = createHash('sha256').update(guardCmd).digest('hex');
    return { tmp, repo, failFlagPath, pregate, runs, ledgerFile, cmdSha };
  }

  test('reuses passing guards across stages, preserves vetoes across mergeSameTreeChecks, prepushGuards rm, and corrupt siblings, and fails closed on --allow-repo-commands and 1-byte edits', () => {
    const { repo, failFlagPath, pregate, runs } = setupHarness();

    // 1. Fresh run in --stage guards executes once; --stage preflight reuses guards while Tier-1 secrets runs fresh.
    const r1 = pregate(['--allow-repo-commands', '--stage', 'guards']);
    expect(r1.status).toBe(EXIT.ok);
    expect(runs()).toBe(1);
    expect(r1.out).not.toContain('GUARD_TREE_REUSE:');
    const r2 = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(r2.status).toBe(EXIT.ok);
    expect(runs()).toBe(1);
    expect(r2.out).toContain('GUARD_TREE_REUSE: reused 1 guard(s)');
    const outJson = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')) as PregateFile;
    expect(outJson.checks.find(c => c.id === 'secrets')?.status).toBe('pass');

    // 2. T2 forced failure + T3 --only secrets (mergeSameTreeChecks re-stamping cand.generated_at) still vetoes reuse.
    fs.writeFileSync(failFlagPath, '1');
    expect(pregate(['--allow-repo-commands', '--stage', 'guards', '--no-ci-carry']).status).toBe(EXIT.fail);
    expect(runs()).toBe(2);
    expect(pregate(['--stage', 'preflight', '--only', 'secrets']).status).toBe(EXIT.ok);
    const rStillVetoed = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rStillVetoed.status).toBe(EXIT.fail);
    expect(rStillVetoed.out).toContain('PREGATE_GUARD_FAILED');
    expect(rStillVetoed.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(3);

    // 3. Fresh pass re-establishes .gstack/tmp/pregate.json (T1 pass); then T2 fail in .git/gstack/pregate-guards.json +
    //    --only secrets mirror overwrite + rmSync(.git/gstack/pregate-guards.json) STILL vetoes via append-only guard-vetoes.jsonl.
    fs.rmSync(failFlagPath, { force: true });
    expect(pregate(['--allow-repo-commands', '--stage', 'preflight']).status).toBe(EXIT.ok);
    expect(runs()).toBe(4);
    const gitGuardsOut = path.join(repo.work, '.git/gstack/pregate-guards.json');
    fs.writeFileSync(failFlagPath, '1');
    expect(pregate(['--allow-repo-commands', '--stage', 'guards', '--no-ci-carry', '--out', gitGuardsOut]).status).toBe(EXIT.fail);
    expect(runs()).toBe(5);
    expect(pregate(['--stage', 'preflight', '--only', 'secrets']).status).toBe(EXIT.ok);
    fs.rmSync(gitGuardsOut, { force: true });
    const rGitVeto = pregate(['--allow-repo-commands', '--stage', 'guards', '--out', gitGuardsOut]);
    expect(rGitVeto.status).toBe(EXIT.fail);
    expect(rGitVeto.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(6);
    fs.rmSync(failFlagPath, { force: true });
    fs.rmSync(gitGuardsOut, { force: true });

    // 4. Fresh passing run supersedes the older failure; corrupt sibling and corrupt veto ledger fail closed.
    expect(pregate(['--allow-repo-commands', '--stage', 'preflight']).status).toBe(EXIT.ok);
    expect(runs()).toBe(7);
    fs.writeFileSync(path.join(repo.work, '.gstack/tmp/pregate-guards.json'), '{truncated');
    const rCorrupt = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rCorrupt.status).toBe(EXIT.ok);
    expect(rCorrupt.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(8);
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate-guards.json'), { force: true });

    const vetoLedgerFile = path.join(repo.work, '.git/gstack/guard-vetoes.jsonl');
    const savedVetoLedger = fs.readFileSync(vetoLedgerFile, 'utf8');
    fs.appendFileSync(vetoLedgerFile, '{truncated\n');
    const rCorruptVeto = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rCorruptVeto.status).toBe(EXIT.ok);
    expect(rCorruptVeto.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(9);
    fs.writeFileSync(vetoLedgerFile, savedVetoLedger);

    // 5. Active reusable pass still fails closed without --allow-repo-commands and invalidates on 1-byte working-tree edit.
    const rConfirmedReuse = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rConfirmedReuse.status).toBe(EXIT.ok);
    expect(rConfirmedReuse.out).toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(9);
    const rNoAllow = pregate(['--stage', 'guards', '--out', path.join(repo.work, '.gstack/tmp/no-allow.json')]);
    expect(rNoAllow.status).toBe(EXIT.fail);
    expect(rNoAllow.out).toContain('REPO_COMMANDS_NOT_ALLOWED');
    expect(runs()).toBe(9);
    fs.rmSync(path.join(repo.work, '.gstack/tmp/no-allow.json'), { force: true });
    fs.writeFileSync(path.join(repo.work, 'lib/app.js'), 'export const value = 3;\n');
    const rEdit = pregate(['--allow-repo-commands', '--stage', 'guards']);
    expect(rEdit.status).toBe(EXIT.ok);
    expect(rEdit.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(10);
  }, 90_000);

  test('evidence ledger vetoes corrupt/zero-run/wrong-identity rows, allows recovery, and priorPass obeys wtree vetoes even after HEAD amend', () => {
    const { repo, failFlagPath, pregate, runs, ledgerFile, cmdSha } = setupHarness();
    expect(pregate(['--allow-repo-commands', '--stage', 'preflight']).status).toBe(EXIT.ok);
    expect(runs()).toBe(1);
    const outJson = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')) as PregateFile;
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });

    // 1. Corrupt, null, un-timestamped fail, zero-run, and wrong-identity rows all veto reuse fail-closed.
    const tFail = new Date(Date.now() + 60_000).toISOString();
    const tLater = new Date(Date.now() + 65_000).toISOString();
    for (const [label, body] of [
      ['corrupt jsonl', '{truncated\n'],
      ['null jsonl', 'null\n'],
      ['untimestamped fail', JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 1, ts: '' }) + '\n'],
      ['zero-run cannot clear fail', [
        JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 1, ts: tFail }),
        JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 0, tests_ran: 0, identity: evidenceRuntimeIdentity(process.env), ts: tLater }),
      ].join('\n') + '\n'],
      ['wrong identity cannot clear fail', [
        JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 1, ts: tFail }),
        JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 0, tests_ran: 5, identity: 'deadbeef', ts: tLater }),
      ].join('\n') + '\n'],
    ] as const) {
      const beforeRuns = runs();
      fs.writeFileSync(ledgerFile, body);
      const rVeto = pregate(['--allow-repo-commands', '--stage', 'preflight']);
      expect([label, rVeto.status, rVeto.out.includes('GUARD_TREE_REUSE:'), runs()]).toEqual([label, EXIT.ok, false, beforeRuns + 1]);
    }

    // 2. Non-vacuous evidence recovery allow-path: backdate pass to now-30s, prove fail at now-20s vetoes alone and with a future-dated validPass (now+60s), then prove a real past recovery pass (now-10s) restores GUARD_TREE_REUSE.
    const pregateJsonPath = path.join(repo.work, '.gstack/tmp/pregate.json');
    const backdatePass = (iso: string) => {
      const rec = JSON.parse(fs.readFileSync(pregateJsonPath, 'utf8')) as PregateFile;
      rec.checks.find(c => c.id === 'guards')!.inputs!.executed_at = iso;
      fs.writeFileSync(pregateJsonPath, JSON.stringify(rec, null, 2) + '\n');
    };
    const nowMs = Date.now();
    const tPassPast = new Date(nowMs - 30_000).toISOString();
    const tFailPast = new Date(nowMs - 20_000).toISOString();
    const tRecoverPast = new Date(nowMs - 10_000).toISOString();
    const tFuturePass = new Date(nowMs + 60_000).toISOString();
    backdatePass(tPassPast);
    fs.writeFileSync(ledgerFile, JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 1, ts: tFailPast }) + '\n');
    const runsBeforeFailOnly = runs();
    const rFailOnly = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rFailOnly.status).toBe(EXIT.ok);
    expect(rFailOnly.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforeFailOnly + 1);
    backdatePass(tPassPast);
    fs.writeFileSync(ledgerFile, [
      JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 1, ts: tFailPast }),
      JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 0, tests_ran: 1, identity: evidenceRuntimeIdentity(process.env), ts: tFuturePass }),
    ].join('\n') + '\n');
    const rFutureBlocked = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rFutureBlocked.status).toBe(EXIT.ok);
    expect(rFutureBlocked.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforeFailOnly + 2);
    backdatePass(tPassPast);
    fs.writeFileSync(ledgerFile, [
      JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 1, ts: tFailPast }),
      JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 0, tests_ran: 1, identity: evidenceRuntimeIdentity(process.env), ts: tRecoverPast }),
    ].join('\n') + '\n');
    const rRecovered = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rRecovered.status).toBe(EXIT.ok);
    expect(rRecovered.out).toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforeFailOnly + 2);

    // 3. priorPass (gstack-evidence passed) stamps source='evidence', is bypassed by --no-ci-carry, and stays vetoed across git commit --amend (same wtree, new HEAD).
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate.json'), { force: true });
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate-guards.json'), { force: true });
    const tEvidence = new Date(Date.now() - 5_000).toISOString();
    fs.writeFileSync(ledgerFile, JSON.stringify({
      label: 'guard-marker',
      cmd_sha256: cmdSha,
      wtree: outJson.tree,
      exit: 0,
      tests_ran: 1,
      identity: evidenceRuntimeIdentity(process.env),
      ts: tEvidence,
    }) + '\n');
    const runsBeforePrior = runs();
    const rPriorPass = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rPriorPass.status).toBe(EXIT.ok);
    expect(rPriorPass.out).toContain('reused label=guard-marker');
    expect(runs()).toBe(runsBeforePrior);
    const afterPriorJson = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')) as PregateFile;
    expect(afterPriorJson.checks.find(c => c.id === 'guards')?.inputs?.source).toBe('evidence');
    expect(pregate(['--allow-repo-commands', '--stage', 'guards', '--no-ci-carry']).status).toBe(EXIT.ok);
    expect(runs()).toBe(runsBeforePrior + 1);

    // Fail at T2 > tEvidence, then amend HEAD (same wtree W, new HEAD) — priorPass MUST still be vetoed and re-run!
    fs.writeFileSync(failFlagPath, '1');
    expect(pregate(['--allow-repo-commands', '--stage', 'guards', '--no-ci-carry']).status).toBe(EXIT.fail);
    expect(runs()).toBe(runsBeforePrior + 2);
    repo.git('commit', '--amend', '--no-edit', '-m', 'reword same tree');
    const rAfterAmend = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rAfterAmend.status).toBe(EXIT.fail);
    expect(rAfterAmend.out).not.toContain('reused label=guard-marker');
    expect(runs()).toBe(runsBeforePrior + 3);
    fs.rmSync(failFlagPath, { force: true });
  }, 90_000);

  test('mirror-only, veto-only --out, external --out, and symlinked .gstack/tmp/pregate.json never grant reuse while mirror fail vetoes', () => {
    const { tmp, repo, pregate, runs } = setupHarness();
    expect(pregate(['--allow-repo-commands', '--stage', 'preflight']).status).toBe(EXIT.ok);
    expect(runs()).toBe(1);
    const outJson = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')) as PregateFile;
    const mirrorFile = pregateMirrorPath(outJson.tree, { ...process.env, GSTACK_HOME: repo.home, GSTACK_STATE_ROOT: repo.home });
    expect(fs.existsSync(mirrorFile)).toBe(true);

    // 1. Mirror-only newer failure vetoes a valid local pass.
    const mirrorFailRec = structuredClone(outJson);
    const mg = mirrorFailRec.checks.find(c => c.id === 'guards')!;
    mg.status = 'fail';
    mg.inputs = { ...(mg.inputs ?? {}), executed_at: new Date(Date.now() + 60_000).toISOString() };
    fs.writeFileSync(mirrorFile, JSON.stringify(mirrorFailRec, null, 2) + '\n');
    const rMirrorFail = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rMirrorFail.status).toBe(EXIT.ok);
    expect(rMirrorFail.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(2);

    // 2. Mirror-only pass never grants reuse.
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate.json'), { force: true });
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate-guards.json'), { force: true });
    const rMirrorOnly = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rMirrorOnly.status).toBe(EXIT.ok);
    expect(rMirrorOnly.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(3);

    // 3. External --out and in-repo veto-only --out (.git/gstack/pregate-guards.json) never grant reuse.
    const externalOut = path.join(tmp, 'external-pregate.json');
    const gitGuardsOut = path.join(repo.work, '.git/gstack/pregate-guards.json');
    fs.mkdirSync(path.dirname(gitGuardsOut), { recursive: true });
    fs.copyFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), externalOut);
    fs.copyFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), gitGuardsOut);
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate.json'), { force: true });
    const rExternalOut = pregate(['--allow-repo-commands', '--stage', 'preflight', '--out', externalOut]);
    expect(rExternalOut.status).toBe(EXIT.ok);
    expect(rExternalOut.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(4);
    const rVetoOnlyOut = pregate(['--allow-repo-commands', '--stage', 'preflight', '--out', gitGuardsOut]);
    expect(rVetoOnlyOut.status).toBe(EXIT.ok);
    expect(rVetoOnlyOut.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(5);
    fs.rmSync(gitGuardsOut, { force: true });

    // 4. Mirror copy staged under .gstack/tmp/pregate-carry-*/pregate.json (from another checkout) passed via --out never grants reuse.
    const carryDir = path.join(repo.work, '.gstack/tmp/pregate-carry-test');
    fs.mkdirSync(carryDir, { recursive: true });
    const carryCopy = path.join(carryDir, 'pregate.json');
    const foreignRec = structuredClone(outJson);
    foreignRec.checks.find(c => c.id === 'guards')!.inputs!.checkout = 'f'.repeat(64);
    fs.writeFileSync(carryCopy, JSON.stringify(foreignRec, null, 2) + '\n');
    const rCarryOut = pregate(['--allow-repo-commands', '--stage', 'preflight', '--out', carryCopy]);
    expect(rCarryOut.status).toBe(EXIT.ok);
    expect(rCarryOut.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(6);
    fs.rmSync(carryDir, { recursive: true, force: true });

    // 5. Symlink at default .gstack/tmp/pregate.json (both to the by-tree mirror and dangling) never grants reuse (fails closed).
    if (process.platform !== 'win32') {
      const pregateOut = path.join(repo.work, '.gstack/tmp/pregate.json');
      fs.rmSync(pregateOut, { force: true });
      fs.symlinkSync(mirrorFile, pregateOut);
      const rSymlink = pregate(['--allow-repo-commands', '--stage', 'preflight', '--out', path.join(repo.work, '.gstack/tmp/alt-out.json')]);
      expect(rSymlink.status).toBe(EXIT.ok);
      expect(rSymlink.out).not.toContain('GUARD_TREE_REUSE:');
      expect(runs()).toBe(7);
      fs.rmSync(pregateOut, { force: true });
      fs.symlinkSync(path.join(tmp, 'does-not-exist.json'), pregateOut);
      const rDangling = pregate(['--allow-repo-commands', '--stage', 'preflight', '--out', path.join(repo.work, '.gstack/tmp/alt-out.json')]);
      expect(rDangling.status).toBe(EXIT.ok);
      expect(rDangling.out).not.toContain('GUARD_TREE_REUSE:');
      expect(runs()).toBe(8);
      fs.rmSync(pregateOut, { force: true });
    }
  }, 90_000);
});
