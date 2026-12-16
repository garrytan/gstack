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
  test('reuses passing guards across stages, preserves failure vetoes across mergeSameTreeChecks, .git/gstack, corrupt siblings, and evidence ledger edge cases, and honors --no-ci-carry and Tier-1 secrets', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-guard-reuse-'));
    temps.push(tmp);
    const counterPath = path.join(tmp, 'guard-runs.log');
    const failFlagPath = path.join(tmp, 'force-fail');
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

    // 1. Fresh run in --stage guards executes once and passes.
    const r1 = pregate(['--allow-repo-commands', '--stage', 'guards']);
    expect(r1.status).toBe(EXIT.ok);
    expect(runs()).toBe(1);
    expect(r1.out).not.toContain('GUARD_TREE_REUSE:');

    // 2. Identical tree in --stage preflight reuses guards while Tier-1 secrets runs fresh.
    const r2 = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(r2.status).toBe(EXIT.ok);
    expect(runs()).toBe(1);
    expect(r2.out).toContain('GUARD_TREE_REUSE: reused 1 guard(s)');
    const outJson = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')) as PregateFile;
    expect(outJson.checks.find(c => c.id === 'secrets')?.status).toBe('pass');

    // 3. T2 forced failure + T3 --only secrets (mergeSameTreeChecks re-stamping cand.generated_at) still vetoes reuse!
    fs.writeFileSync(failFlagPath, '1');
    const rForcedFail = pregate(['--allow-repo-commands', '--stage', 'guards', '--no-ci-carry']);
    expect(rForcedFail.status).toBe(EXIT.fail);
    expect(runs()).toBe(2);
    expect(pregate(['--stage', 'preflight', '--only', 'secrets']).status).toBe(EXIT.ok);
    const rStillVetoed = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rStillVetoed.status).toBe(EXIT.fail);
    expect(rStillVetoed.out).toContain('PREGATE_GUARD_FAILED');
    expect(rStillVetoed.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(3);
    fs.rmSync(failFlagPath, { force: true });

    // 4. Fresh passing run supersedes the older failure; corrupt sibling disables reuse fail-closed.
    expect(pregate(['--allow-repo-commands', '--stage', 'preflight']).status).toBe(EXIT.ok);
    expect(runs()).toBe(4);
    fs.writeFileSync(path.join(repo.work, '.gstack/tmp/pregate-guards.json'), '{truncated');
    const rCorrupt = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rCorrupt.status).toBe(EXIT.ok);
    expect(rCorrupt.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(5);
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate-guards.json'), { force: true });

    // 5. Real gstack-evidence ledger veto: corrupt/null JSONL, un-timestamped failure, zero-run (tests_ran=0), and wrong-identity exit=0 all veto fail-closed.
    const slugOut = runBin(repo, 'gstack-slug', []);
    const slug = /^SLUG=(.+)$/m.exec(slugOut.out)?.[1]?.trim() ?? 'unknown';
    const branch = /^BRANCH=(.+)$/m.exec(slugOut.out)?.[1]?.trim() ?? 'no-branch';
    const ledgerFile = path.join(repo.home, 'projects', slug, `${branch}-evidence.jsonl`);
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    const cmdSha = createHash('sha256').update(guardCmd).digest('hex');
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
    fs.rmSync(ledgerFile, { force: true });

    // 6. Append-only .git/gstack/guard-vetoes.jsonl survives --only secrets mirror overwrite AND rmSync(.git/gstack/pregate-guards.json) (prepushGuards path).
    const gitGuardsOut = path.join(repo.work, '.git/gstack/pregate-guards.json');
    fs.writeFileSync(failFlagPath, '1');
    const runsBeforeGitVeto = runs();
    expect(pregate(['--allow-repo-commands', '--stage', 'guards', '--no-ci-carry', '--out', gitGuardsOut]).status).toBe(EXIT.fail);
    expect(runs()).toBe(runsBeforeGitVeto + 1);
    expect(pregate(['--stage', 'preflight', '--only', 'secrets']).status).toBe(EXIT.ok);
    fs.rmSync(gitGuardsOut, { force: true });
    const rGitVeto = pregate(['--allow-repo-commands', '--stage', 'guards', '--out', gitGuardsOut]);
    expect(rGitVeto.status).toBe(EXIT.fail);
    expect(rGitVeto.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforeGitVeto + 2);
    fs.rmSync(failFlagPath, { force: true });
    fs.rmSync(gitGuardsOut, { force: true });

    // 7. priorPass (gstack-evidence passed) obeys the same veto boundary: an evidence pass older than Step 6's guard-vetoes.jsonl failure is vetoed,
    //    while a newer counted evidence pass is reused with source='evidence' (and bypassed by --no-ci-carry).
    const tOlderEvidence = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(ledgerFile, JSON.stringify({
      label: 'guard-marker',
      cmd_sha256: cmdSha,
      wtree: outJson.tree,
      exit: 0,
      tests_ran: 1,
      identity: evidenceRuntimeIdentity(process.env),
      ts: tOlderEvidence,
    }) + '\n');
    const runsBeforeOlderPrior = runs();
    const rVetoedPrior = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rVetoedPrior.status).toBe(EXIT.ok);
    expect(rVetoedPrior.out).not.toContain('reused label=guard-marker');
    expect(runs()).toBe(runsBeforeOlderPrior + 1);

    // Clear local pregate files so only a strictly newer counted evidence pass exists (ts > Step 6's veto).
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate.json'), { force: true });
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate-guards.json'), { force: true });
    const tFreshEvidence = new Date(Date.now() - 1).toISOString();
    fs.writeFileSync(ledgerFile, JSON.stringify({
      label: 'guard-marker',
      cmd_sha256: cmdSha,
      wtree: outJson.tree,
      exit: 0,
      tests_ran: 1,
      identity: evidenceRuntimeIdentity(process.env),
      ts: tFreshEvidence,
    }) + '\n');
    const runsBeforePrior = runs();
    const rPriorPass = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rPriorPass.status).toBe(EXIT.ok);
    expect(rPriorPass.out).toContain('reused label=guard-marker');
    expect(runs()).toBe(runsBeforePrior);
    const afterPriorJson = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')) as PregateFile;
    expect(afterPriorJson.checks.find(c => c.id === 'guards')?.inputs?.source).toBe('evidence');
    const rNoCarryPrior = pregate(['--allow-repo-commands', '--stage', 'guards', '--no-ci-carry']);
    expect(rNoCarryPrior.status).toBe(EXIT.ok);
    expect(runs()).toBe(runsBeforePrior + 1);
    // Evidence recovery allow-path: a failure superseded by a strictly newer matching counted pass allows GUARD_TREE_REUSE.
    const tLedgerFail = new Date(Date.now() - 2_000).toISOString();
    const tLedgerRecover = new Date(Date.now() - 500).toISOString();
    fs.writeFileSync(ledgerFile, [
      JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 1, ts: tLedgerFail }),
      JSON.stringify({ cmd_sha256: cmdSha, wtree: outJson.tree, exit: 0, tests_ran: 1, identity: evidenceRuntimeIdentity(process.env), ts: tLedgerRecover }),
    ].join('\n') + '\n');
    const rRecoveredReuse = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rRecoveredReuse.status).toBe(EXIT.ok);
    expect(rRecoveredReuse.out).toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforePrior + 1);
    fs.rmSync(ledgerFile, { force: true });

    // Corrupt guard-vetoes.jsonl fails closed even when a fresh local pass exists.
    const vetoLedgerFile = path.join(repo.work, '.git/gstack/guard-vetoes.jsonl');
    const savedVetoLedger = fs.readFileSync(vetoLedgerFile, 'utf8');
    fs.appendFileSync(vetoLedgerFile, '{truncated\n');
    const runsBeforeCorruptVeto = runs();
    const rCorruptVeto = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rCorruptVeto.status).toBe(EXIT.ok);
    expect(rCorruptVeto.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforeCorruptVeto + 1);
    fs.writeFileSync(vetoLedgerFile, savedVetoLedger);

    // 8. Mirror-only pass never grants reuse, mirror-only fail vetoes a valid local pass, and external or in-repo veto-only --out never grants reuse.
    const mirrorFile = pregateMirrorPath(outJson.tree, { ...process.env, GSTACK_HOME: repo.home, GSTACK_STATE_ROOT: repo.home });
    expect(fs.existsSync(mirrorFile)).toBe(true);
    const localPassRec = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')) as PregateFile;
    const mirrorFailRec = structuredClone(localPassRec);
    const mg = mirrorFailRec.checks.find(c => c.id === 'guards')!;
    mg.status = 'fail';
    mg.inputs = { ...(mg.inputs ?? {}), executed_at: new Date(Date.now() + 60_000).toISOString() };
    fs.writeFileSync(mirrorFile, JSON.stringify(mirrorFailRec, null, 2) + '\n');
    const runsBeforeMirrorFail = runs();
    const rMirrorFail = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rMirrorFail.status).toBe(EXIT.ok);
    expect(rMirrorFail.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforeMirrorFail + 1);

    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate.json'), { force: true });
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate-guards.json'), { force: true });
    const runsBeforeMirrorPass = runs();
    const rMirrorOnly = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rMirrorOnly.status).toBe(EXIT.ok);
    expect(rMirrorOnly.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforeMirrorPass + 1);

    const externalOut = path.join(tmp, 'external-pregate.json');
    fs.copyFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), externalOut);
    fs.copyFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), gitGuardsOut);
    fs.rmSync(path.join(repo.work, '.gstack/tmp/pregate.json'), { force: true });
    const rExternalOut = pregate(['--allow-repo-commands', '--stage', 'preflight', '--out', externalOut]);
    expect(rExternalOut.status).toBe(EXIT.ok);
    expect(rExternalOut.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforeMirrorPass + 2);
    const rVetoOnlyOut = pregate(['--allow-repo-commands', '--stage', 'preflight', '--out', gitGuardsOut]);
    expect(rVetoOnlyOut.status).toBe(EXIT.ok);
    expect(rVetoOnlyOut.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforeMirrorPass + 3);
    fs.rmSync(gitGuardsOut, { force: true });

    // 9. Re-establish an active reusable local pass before proving --allow-repo-commands stays fail-closed and 1-byte working-tree edit invalidates reuse.
    expect(pregate(['--allow-repo-commands', '--stage', 'guards']).status).toBe(EXIT.ok);
    const rConfirmedReuse = pregate(['--allow-repo-commands', '--stage', 'preflight']);
    expect(rConfirmedReuse.status).toBe(EXIT.ok);
    expect(rConfirmedReuse.out).toContain('GUARD_TREE_REUSE:');
    const runsBeforeNoAllow = runs();
    const rNoAllow = pregate(['--stage', 'guards', '--out', path.join(repo.work, '.gstack/tmp/no-allow.json')]);
    expect(rNoAllow.status).toBe(EXIT.fail);
    expect(rNoAllow.out).toContain('REPO_COMMANDS_NOT_ALLOWED');
    expect(runs()).toBe(runsBeforeNoAllow);
    fs.rmSync(path.join(repo.work, '.gstack/tmp/no-allow.json'), { force: true });
    fs.writeFileSync(path.join(repo.work, 'lib/app.js'), 'export const value = 3;\n');
    const rEdit = pregate(['--allow-repo-commands', '--stage', 'guards']);
    expect(rEdit.status).toBe(EXIT.ok);
    expect(rEdit.out).not.toContain('GUARD_TREE_REUSE:');
    expect(runs()).toBe(runsBeforeNoAllow + 1);
  }, 60_000);
});
