/**
 * Red-team & invariant test suite for opt-in, default-OFF owner emergency-ship.
 * Covers all 8 hard safety invariants fail-closed across lib/emergency-ship.ts,
 * bin/gstack-approvals, bin/gstack-ship-receipt, lib/ship-receipt-depth.ts,
 * lib/ship-queue-land-direct.ts, and bin/gstack-ship-queue.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT, validateFile, type ShipReceipt } from '../lib/headless-artifacts';
import { isReceiptBlocked } from '../lib/pr-receipt-footer';
import { scan } from '../lib/redact-engine';
import { MERGE_KEY_VERSION } from '../lib/ship-policy';
import { PLAN_RECORD_KEY_VERSION } from '../lib/ship-policy-keys';
import { placeRunEntry } from '../lib/pr-review-history';
import { extractReceipt, renderReceiptBlock } from '../lib/ship-receipt';
import { bindShippedReceipt } from '../lib/ship-receipt-depth';
import {
  appendEmergencyAudit,
  assertSafeEmergencyMergeArgs,
  consumeEmergencyNonce,
  emergencySafePush,
  emergencyShipRowMeta,
  findOpenCriticalFindings,
  isForbiddenEmergencyPath,
  isNonceConsumed,
  validateEmergencyPushArgs,
  validatePathAllowlist,
  validateSkippedGates,
  verifyEmergencyApproval,
  verifyResumedEmergencyBlock,
  writerShapedEmergency,
  type EmergencyShipPin,
} from '../lib/emergency-ship';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { branchRoundsPath, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { promptHash } from '../lib/review-brief-check';
import { appendEvent, collect, recordJudgment, recordSent } from '../lib/review-ledger';

setDefaultTimeout(90_000);

const OWNER_ID = 'user_9aBcDeFgHiJkLmNoPqRsTuVwXy';
const OTHER_USER_ID = 'user_0zYxWvUtSrQpOnMlKjIhGfEdCb';
const REPO = 'acme/emergency-fixture';
const REQUIRED = ['free-tests', 'quality'];
const POLICY = {
  ...BASE_POLICY,
  release_tool: null,
  release_outputs: [],
  changelog_fragments: { dir: 'changelog.d', required_checks: REQUIRED },
  merge: 'direct',
  min_gstack_version: MERGE_KEY_VERSION,
};

const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
});

interface EmergencyFx {
  repo: FixtureRepo;
  stateRoot: string;
  env: Record<string, string>;
  writeShim: (fn: (d: any) => void) => void;
  readShim: () => any;
}

function setupFx(opts: { configureOwner?: boolean; policy?: Record<string, unknown> } = {}): EmergencyFx {
  const repo = makeFixtureRepo({ policy: opts.policy ?? POLICY, prefix: 'gstack-emergency-fx-' });
  repos.push(repo);
  const stateRoot = path.join(repo.root, 'state');
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  if (opts.configureOwner !== false) {
    fs.writeFileSync(
      path.join(stateRoot, 'emergency-ship-owners.json'),
      JSON.stringify({ owner_user_ids: [OWNER_ID] }, null, 2) + '\n',
      { mode: 0o600 },
    );
  }
  const shimDir = path.join(repo.root, 'gh-shim');
  fs.mkdirSync(shimDir, { recursive: true });
  const dataPath = path.join(shimDir, 'data.json');
  fs.writeFileSync(dataPath, JSON.stringify({ repo: REPO, prs: {}, checks: {}, defaultChecks: REQUIRED }));
  fs.writeFileSync(
    path.join(shimDir, 'gh'),
    [
      '#!/usr/bin/env node',
      "const fs=require('fs');const {execFileSync}=require('child_process');",
      'const D=process.env.EM_SHIM_DATA, O=process.env.EM_SHIM_ORIGIN;',
      "const d=JSON.parse(fs.readFileSync(D,'utf8'));const a=process.argv.slice(2);",
      "const g=(...x)=>execFileSync('git',['--git-dir',O,...x],{encoding:'utf8',timeout:30000}).trim();",
      "const save=()=>fs.writeFileSync(D,JSON.stringify(d));",
      "if(a[0]==='repo'&&a[1]==='view'){console.log(JSON.stringify({nameWithOwner:d.repo,url:'https://github.com/'+d.repo,visibility:'PRIVATE'}));process.exit(0)}",
      "if(a[0]==='pr'&&a[1]==='view'){const p=d.prs[a[2]];if(!p){console.error('no pr');process.exit(1)}",
      "  if(d.mainOnView){g('update-ref','refs/heads/main',d.mainOnView);delete d.mainOnView;save()}",
      "  let head='';try{head=g('rev-parse','refs/heads/'+p.headRefName)}catch{};",
      "  console.log(JSON.stringify({mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',...p,headRefOid:p.headRefOid??head,mergeCommit:p.mergeSha?{oid:p.mergeSha}:null}));process.exit(0)}",
      "if(a[0]==='api'&&/actions\\/runs\\?head_sha=/.test(a[1])){console.log(JSON.stringify({total_count:0,workflow_runs:[]}));process.exit(0)}",
      "if(a[0]==='api'){const m=/commits\\/([0-9a-f]+)\\/(check-runs|status)/.exec(a[1]);if(!m)process.exit(1);",
      "  if(m[2]==='status'){console.log(JSON.stringify({total_count:0,statuses:[]}));process.exit(0)}",
      "  const set=d.checks[m[1]]??Object.fromEntries(d.defaultChecks.map(n=>[n,'success']));",
      "  const runs=Object.entries(set).map(([name,c],i)=>({id:i+1,name,status:c==='pending'?'in_progress':'completed',conclusion:c==='pending'?null:c,completed_at:'2026-12-15T00:00:00Z',app:{id:1}}));",
      "  console.log(JSON.stringify({total_count:runs.length,check_runs:runs}));process.exit(0)}",
      "if(a[0]==='pr'&&a[1]==='merge'){const p=d.prs[a[2]];const want=a[a.indexOf('--match-head-commit')+1];const head=g('rev-parse','refs/heads/'+p.headRefName);",
      "  if(head!==want){console.error('Head branch was modified');process.exit(1)}",
      "  const main=g('rev-parse','refs/heads/main');",
      "  const tree=g('merge-tree','--write-tree',main,want).split('\\n')[0];",
      "  const sq=g('commit-tree',tree,'-p',main,'-m','squash #'+a[2]);g('update-ref','refs/heads/main',sq);",
      "  d.mergeCalls=(d.mergeCalls??0)+1;d.mergeArgs=a.slice(2);p.state='MERGED';p.mergeSha=sq;save();process.exit(0)}",
      "console.error('gh shim: unsupported '+a.join(' '));process.exit(1);",
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const env: Record<string, string> = {
    PATH: shimDir + ':' + (process.env.PATH ?? ''),
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_APPROVALS_MIRROR: '0',
    EM_SHIM_DATA: dataPath,
    EM_SHIM_ORIGIN: repo.origin,
  };
  const readShim = () => JSON.parse(fs.readFileSync(dataPath, 'utf8'));
  const writeShim = (fn: (d: any) => void) => {
    const d = readShim();
    fn(d);
    fs.writeFileSync(dataPath, JSON.stringify(d));
  };
  return { repo, stateRoot, env, writeShim, readShim };
}

function makePrBranch(
  fx: EmergencyFx,
  pr: string,
  branch: string,
  files: Record<string, string>,
): { head: string; tree: string; base: string } {
  const { repo } = fx;
  repo.git('fetch', '-q', 'origin');
  repo.git('checkout', '-q', 'origin/main', '-B', branch);
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(repo.work, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'emergency fix ' + pr);
  repo.git('push', '-q', 'origin', 'HEAD:refs/heads/' + branch);
  const head = repo.git('rev-parse', 'HEAD');
  const tree = repo.git('rev-parse', 'HEAD^{tree}');
  const base = repo.git('rev-parse', 'origin/main');
  fx.writeShim(d => {
    d.prs[pr] = {
      state: 'OPEN',
      baseRefName: 'main',
      headRefName: branch,
      isCrossRepository: false,
      title: 'Fix urgent failure in helper',
      body: 'Fixes the urgent failure in the helper module.\n',
    };
  });
  return { head, tree, base };
}

function mintApproval(
  fx: EmergencyFx,
  o: {
    pr: string;
    head: string;
    tree: string;
    base: string;
    branch: string;
    paths: string;
    maxLines?: string;
    skipGates?: string;
    allowSkipTargetedRisk?: boolean;
    revertOwner?: string;
    revertSlaMin?: string;
    auditSlaMin?: string;
    ttlMin?: string;
    expiresAt?: string;
    nonce?: string;
    ownerUserId?: string;
    authChannel?: string;
    nativeApprovalKey?: string;
    reason?: string;
    words?: string;
    by?: string;
    repo?: string;
    extraEnv?: Record<string, string>;
  },
) {
  const args = [
    'emergency-ship',
    '--repo', o.repo ?? REPO,
    '--pr', o.pr,
    '--head', o.head,
    '--tree', o.tree,
    '--base', o.base,
    '--branch', o.branch,
    '--paths', o.paths,
    '--max-lines', o.maxLines ?? '50',
    '--skip-gate', o.skipGates ?? 'review_depth,outside-voice',
    '--revert-owner', o.revertOwner ?? 'Owner Name',
    '--revert-sla-min', o.revertSlaMin ?? '30',
    '--owner-user-id', o.ownerUserId ?? OWNER_ID,
    '--auth-channel', o.authChannel ?? 'capy_native_approval',
    '--native-approval-key', o.nativeApprovalKey ?? 'emergency-unblock-pr-101',
    '--reason', o.reason ?? 'Urgent main unblock under owner approval',
    '--words', o.words ?? 'Approve emergency ship for this exact pin',
    '--by', o.by ?? 'Owner Name',
    '--json',
  ];
  if (o.allowSkipTargetedRisk) args.push('--allow-skip-targeted-risk');
  if (o.auditSlaMin) args.push('--post-merge-audit-sla-min', o.auditSlaMin);
  if (o.ttlMin) args.push('--ttl-min', o.ttlMin);
  if (o.expiresAt) args.push('--expires-at', o.expiresAt);
  if (o.nonce) args.push('--nonce', o.nonce);
  return runBin(fx.repo, 'gstack-approvals', args, { ...fx.env, ...(o.extraEnv ?? {}) });
}

function writeEmergencyReceipt(
  fx: EmergencyFx,
  pr: string,
  approvalId: string,
  bodyPath: string,
  extra: string[] = [],
) {
  return runBin(
    fx.repo,
    'gstack-ship-receipt',
    [
      'write',
      '--pr', pr,
      '--base', 'main',
      '--repo', REPO,
      '--emergency-approval', approvalId,
      '--body', bodyPath,
      ...extra,
    ],
    fx.env,
  );
}

function landEmergency(fx: EmergencyFx, pr: string, pin: string, approvalId?: string, extra: string[] = []) {
  const args = ['land', '--pr', pr, '--pin', pin, '--base', 'main', ...extra];
  if (approvalId) args.push('--accept-emergency-approval', approvalId);
  return runBin(fx.repo, 'gstack-ship-queue', args, fx.env);
}

describe('opt-in owner emergency-ship — cross-platform unit invariants', () => {
  test('forbids unsafe merge/push flags, denylisted paths, broad globs, and non-discretionary gates', () => {
    const pin = 'a'.repeat(40);
    expect(assertSafeEmergencyMergeArgs(['pr', 'merge', '1', '--squash', '--match-head-commit', pin, '--admin'], '1', pin).ok).toBe(false);
    expect(assertSafeEmergencyMergeArgs(['pr', 'merge', '1', '--squash', '--match-head-commit', pin, '--auto'], '1', pin).ok).toBe(false);
    expect(assertSafeEmergencyMergeArgs(['pr', 'merge', '1', '--squash', '--match-head-commit', pin], '1', pin).ok).toBe(true);
    expect(validateEmergencyPushArgs(['push', '--force', 'origin', 'fix/a']).ok).toBe(false);
    expect(validateEmergencyPushArgs(['push', '-uf', 'origin', 'fix/a']).ok).toBe(false);
    expect(validateEmergencyPushArgs(['push', '--mirror', 'origin']).ok).toBe(false);
    expect(validateEmergencyPushArgs(['push', '--delete', 'origin', 'main']).ok).toBe(false);
    expect(validateEmergencyPushArgs(['push', '-u', 'origin', 'fix/a']).ok).toBe(true);
    for (const p of [
      '.github/workflows/ci.yml', '.github/scripts/gate-secret-scan.mjs', '.gstack/always-run.json',
      '.gstack/ship-policy.json', 'docs/CODEOWNERS', 'scripts/ci-tree-reuse.ts', 'scripts/e2e-shard-reuse.ts',
      'lib/run-evidence.ts', 'lib/emergency-ship.ts', 'lib/ship-receipt.ts', 'lib/state-root.ts', 'bin/gstack-ship-queue',
    ]) {
      expect(isForbiddenEmergencyPath(p)).toBe(true);
    }
    const badRow = {
      schema_version: 1, id: 'a-000000000000', source: 'emergency-ship', outcome: 'approved', pending: 'none',
      date: '2026-12-15', recorded_at: '2026-12-15T00:00:00Z', branch: 'fix/a', ask: 'x', scope: 'y', by: 'Owner', words: 'ok',
      emergency_ship: { path_allowlist: [null], skipped_gates: [123] },
    };
    expect(() => writerShapedEmergency(badRow, 'fix/a', [OWNER_ID])).not.toThrow();
    expect(writerShapedEmergency(badRow, 'fix/a', [OWNER_ID])).toBe(false);
    expect(isForbiddenEmergencyPath('src/fix.ts')).toBe(false);
    expect(validatePathAllowlist(['*']).ok).toBe(false);
    expect(validatePathAllowlist(['lib/**']).ok).toBe(false);
    expect(validatePathAllowlist(['src/fix.ts']).ok).toBe(true);
    expect(validateSkippedGates(['required-checks']).ok).toBe(false);
    expect(validateSkippedGates(['review_depth', 'outside-voice']).ok).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('opt-in owner emergency-ship — 8 hard safety invariants', () => {
  test('Invariant 1: forbids --admin/--auto merge flags and workflow, ci-reuse, ship-policy, emergency-ship, out-of-allowlist, and over-max-lines edits', () => {
    const pin = 'a'.repeat(40);
    expect(assertSafeEmergencyMergeArgs(['pr', 'merge', '1', '--squash', '--match-head-commit', pin, '--admin'], '1', pin).ok).toBe(false);
    expect(assertSafeEmergencyMergeArgs(['pr', 'merge', '1', '--squash', '--match-head-commit', pin, '--auto'], '1', pin).ok).toBe(false);
    expect(assertSafeEmergencyMergeArgs(['pr', 'merge', '1', '--merge', '--match-head-commit', pin], '1', pin).ok).toBe(false);
    expect(assertSafeEmergencyMergeArgs(['pr', 'merge', '1', '--squash', '--match-head-commit', pin], '1', pin).ok).toBe(true);

    const forbiddenCases = [
      '.github/workflows/test.yml',
      '.github/scripts/gate-secret-scan.mjs',
      'scripts/ci-tree-reuse.ts',
      'scripts/e2e-shard-reuse.ts',
      'lib/run-evidence.ts',
      '.gstack/always-run.json',
      '.gstack/ship-policy.json',
      'docs/CODEOWNERS',
      'lib/emergency-ship.ts',
      'lib/ship-receipt.ts',
      'lib/state-root.ts',
    ];
    for (const [idx, forbiddenPath] of forbiddenCases.entries()) {
      const fx = setupFx();
      const pr = String(10 + idx);
      const branch = 'fix/forbidden-' + idx;
      const { head, tree, base } = makePrBranch(fx, pr, branch, {
        [forbiddenPath]: 'modified: true\n',
        'changelog.d/fix.md': '- urgent fix\n',
      });
      const res = mintApproval(fx, {
        pr, head, tree, base, branch,
        paths: forbiddenPath + ',changelog.d/fix.md',
      });
      expect(res.status).not.toBe(0);
      expect(res.err).toContain('EMERGENCY_SCOPE_FORBIDDEN');
    }

    const fx = setupFx();
    const { head, tree, base } = makePrBranch(fx, '19', 'fix/scope-cap', {
      'src/helper.ts': Array.from({ length: 12 }, (_, i) => 'export const v' + i + ' = ' + i + ';').join('\n') + '\n',
      'changelog.d/fix.md': '- urgent fix\n',
    });
    const wildcard = mintApproval(fx, { pr: '19', head, tree, base, branch: 'fix/scope-cap', paths: '**' });
    expect(wildcard.status).not.toBe(0);
    expect(wildcard.err).toContain('EMERGENCY_SCOPE_FORBIDDEN');

    const tooManyLines = mintApproval(fx, {
      pr: '19', head, tree, base, branch: 'fix/scope-cap',
      paths: 'src/helper.ts,changelog.d/fix.md',
      maxLines: '5',
    });
    expect(tooManyLines.status).not.toBe(0);
    expect(tooManyLines.err).toContain('EMERGENCY_SCOPE_FORBIDDEN');

    const missingFromAllowlist = mintApproval(fx, {
      pr: '19', head, tree, base, branch: 'fix/scope-cap',
      paths: 'src/helper.ts',
      maxLines: '50',
    });
    expect(missingFromAllowlist.status).not.toBe(0);
    expect(missingFromAllowlist.err).toContain('EMERGENCY_SCOPE_FORBIDDEN');
  });

  test('Invariant 2: refuses force push flags and fails closed with PUSH_REJECTED on non-fast-forward remote push', () => {
    for (const badArgs of [
      ['push', '--force', 'origin', 'fix/a'],
      ['push', '-f', 'origin', 'fix/a'],
      ['push', '--force-with-lease', 'origin', 'fix/a'],
      ['push', 'origin', '+HEAD:refs/heads/fix/a'],
    ]) {
      const r = validateEmergencyPushArgs(badArgs);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('PUSH_REJECTED');
    }
    expect(validateEmergencyPushArgs(['push', '-u', 'origin', 'fix/a']).ok).toBe(true);

    const fx = setupFx();
    const branch = 'fix/non-ff';
    const { head: remoteHead } = makePrBranch(fx, '20', branch, { 'src/a.ts': 'export const a = 1;\n' });
    fx.repo.git('reset', '--hard', 'origin/main');
    fs.mkdirSync(path.join(fx.repo.work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fx.repo.work, 'src/a.ts'), 'export const a = 2;\n');
    fx.repo.git('add', '-A');
    fx.repo.git('commit', '-q', '-m', 'diverged commit');
    const pushed = emergencySafePush(fx.repo.work, 'origin', branch);
    expect(pushed.ok).toBe(false);
    if (!pushed.ok) expect(pushed.code).toBe('PUSH_REJECTED');
    const stillRemote = spawnSync('git', ['--git-dir', fx.repo.origin, 'rev-parse', 'refs/heads/' + branch], {
      encoding: 'utf8',
      timeout: 30_000,
    }).stdout.trim();
    expect(stillRemote).toBe(remoteHead);
  });

  test('Invariant 3: refuses failed, pending, or missing required GitHub checks with QUEUE_LAND_CHECKS', () => {
    for (const [label, checkMap] of [
      ['pending', { 'free-tests': 'pending', quality: 'success' }],
      ['failed', { 'free-tests': 'failure', quality: 'success' }],
      ['missing', { 'free-tests': 'success' }],
    ] as const) {
      const fx = setupFx();
      const branch = 'fix/checks-' + label;
      const { head, tree, base } = makePrBranch(fx, '30', branch, {
        'src/fix.ts': 'export const ok = true;\n',
        'changelog.d/fix.md': '- fix\n',
      });
      const rec = mintApproval(fx, {
        pr: '30', head, tree, base, branch,
        paths: 'src/fix.ts,changelog.d/fix.md',
      });
      expect(rec.status, rec.err).toBe(0);
      const approvalId = JSON.parse(rec.out).added[0] as string;
      const bodyFile = path.join(fx.repo.root, 'body.md');
      fs.writeFileSync(bodyFile, 'Urgent fix.\n');
      const wr = writeEmergencyReceipt(fx, '30', approvalId, bodyFile);
      expect(wr.status, wr.err).toBe(0);
      fx.writeShim(d => {
        d.prs['30'].body = fs.readFileSync(bodyFile, 'utf8');
        d.checks[head] = checkMap;
      });
      const landed = landEmergency(fx, '30', head, approvalId);
      expect(landed.status).not.toBe(0);
      expect(landed.err).toContain('QUEUE_LAND_CHECKS');
      expect(fx.readShim().mergeCalls ?? 0).toBe(0);
    }
  });

  test('Invariant 4: refuses stale head SHA, tree drift, base drift, and carry with EMERGENCY_HEAD_MISMATCH', () => {
    const fx = setupFx();
    const branch = 'fix/drift';
    const { head, tree, base } = makePrBranch(fx, '40', branch, {
      'src/fix.ts': 'export const x = 1;\n',
      'changelog.d/fix.md': '- fix\n',
    });
    const rec = mintApproval(fx, {
      pr: '40', head, tree, base, branch,
      paths: 'src/fix.ts,changelog.d/fix.md',
    });
    expect(rec.status, rec.err).toBe(0);
    const approvalId = JSON.parse(rec.out).added[0] as string;

    fs.writeFileSync(path.join(fx.repo.work, 'src/fix.ts'), 'export const x = 1; \n');
    fx.repo.git('add', '-A');
    fx.repo.git('commit', '-q', '-m', 'whitespace drift');
    fx.repo.git('push', '-q', 'origin', 'HEAD:refs/heads/' + branch);
    const driftedHead = fx.repo.git('rev-parse', 'HEAD');
    const bodyFile = path.join(fx.repo.root, 'body-drift.md');
    fs.writeFileSync(bodyFile, 'Urgent fix.\n');
    const wrDrift = writeEmergencyReceipt(fx, '40', approvalId, bodyFile);
    expect(wrDrift.status).not.toBe(0);
    expect(wrDrift.err).toContain('EMERGENCY_HEAD_MISMATCH');

    fx.repo.git('reset', '--hard', head);
    fx.repo.git('push', '-q', '-f', 'origin', 'HEAD:refs/heads/' + branch);
    const wrOk = writeEmergencyReceipt(fx, '40', approvalId, bodyFile);
    expect(wrOk.status, wrOk.err).toBe(0);
    const bodyWithReceipt = fs.readFileSync(bodyFile, 'utf8');
    fx.writeShim(d => { d.prs['40'].body = bodyWithReceipt; });

    fx.repo.git('checkout', '-q', driftedHead);
    const carryRes = runBin(fx.repo, 'gstack-ship-receipt', ['carry', '--body', bodyFile, '--base', 'main'], fx.env);
    expect(carryRes.status).not.toBe(0);
    expect(carryRes.err).toContain('EMERGENCY_HEAD_MISMATCH');
    fx.repo.git('checkout', '-q', branch);

    fx.repo.git('checkout', '-q', '--detach', 'origin/main');
    fs.writeFileSync(path.join(fx.repo.work, 'other-main.txt'), 'moved\n');
    fx.repo.git('add', '-A');
    fx.repo.git('commit', '-q', '-m', 'advance main');
    fx.repo.git('push', '-q', 'origin', 'HEAD:refs/heads/main');
    fx.repo.git('checkout', '-q', branch);

    const landBaseDrift = landEmergency(fx, '40', head, approvalId);
    expect(landBaseDrift.status).not.toBe(0);
    expect(landBaseDrift.err).toContain('EMERGENCY_HEAD_MISMATCH');
    expect(fx.readShim().mergeCalls ?? 0).toBe(0);
  });

  test('Invariant 5: refuses TTL > 30m, expired approval, duplicate merge, replayed nonce, and concurrent double-consume', () => {
    const fx = setupFx();
    const branch = 'fix/ttl-nonce';
    const { head, tree, base } = makePrBranch(fx, '50', branch, {
      'src/fix.ts': 'export const ok = 50;\n',
      'changelog.d/fix.md': '- fix 50\n',
    });

    const badTtl = mintApproval(fx, {
      pr: '50', head, tree, base, branch,
      paths: 'src/fix.ts,changelog.d/fix.md',
      ttlMin: '31',
    });
    expect(badTtl.status).not.toBe(0);
    expect(badTtl.err).toContain('EMERGENCY_EXPIRED');

    const expiredIso = new Date(Date.now() - 60_000).toISOString();
    const expired = mintApproval(fx, {
      pr: '50', head, tree, base, branch,
      paths: 'src/fix.ts,changelog.d/fix.md',
      expiresAt: expiredIso,
    });
    expect(expired.status).not.toBe(0);
    expect(expired.err).toContain('EMERGENCY_EXPIRED');

    const nonce = '0123456789abcdef0123456789abcdef';
    const rec = mintApproval(fx, {
      pr: '50', head, tree, base, branch,
      paths: 'src/fix.ts,changelog.d/fix.md',
      ttlMin: '15',
      nonce,
    });
    expect(rec.status, rec.err).toBe(0);
    const approvalId = JSON.parse(rec.out).added[0] as string;
    const bodyFile = path.join(fx.repo.root, 'body-50.md');
    fs.writeFileSync(bodyFile, 'Urgent fix 50.\n');
    expect(writeEmergencyReceipt(fx, '50', approvalId, bodyFile).status).toBe(0);
    fx.writeShim(d => { d.prs['50'].body = fs.readFileSync(bodyFile, 'utf8'); });

    const firstLand = landEmergency(fx, '50', head, approvalId);
    expect(firstLand.status, firstLand.err).toBe(0);
    expect(fx.readShim().mergeCalls).toBe(1);

    const dupLand = landEmergency(fx, '50', head, approvalId);
    expect(dupLand.status).not.toBe(0);
    expect(dupLand.err).toContain('EMERGENCY_NONCE_USED');
    expect(fx.readShim().mergeCalls).toBe(1);

    const pr51 = makePrBranch(fx, '51', 'fix/replay-51', {
      'src/fix51.ts': 'export const ok = 51;\n',
      'changelog.d/fix51.md': '- fix 51\n',
    });
    const replayMint = mintApproval(fx, {
      pr: '51', head: pr51.head, tree: pr51.tree, base: pr51.base, branch: 'fix/replay-51',
      paths: 'src/fix51.ts,changelog.d/fix51.md',
      nonce,
    });
    expect(replayMint.status).not.toBe(0);
    expect(replayMint.err).toContain('EMERGENCY_NONCE_USED');

    const raceNonce = 'fedcba9876543210fedcba9876543210';
    const pin: EmergencyShipPin = {
      repo: REPO, pr: 52, head_sha: pr51.head, tree_sha: pr51.tree, base_sha: pr51.base,
      nonce: raceNonce, issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(),
      path_allowlist: ['src/fix51.ts'], max_lines: 50, skipped_gates: ['review_depth'],
      allow_skip_targeted_risk: false, revert_owner: 'Owner Name', revert_sla_min: 30,
      post_merge_audit_required: true, post_merge_audit_sla_min: 60,
      owner_user_id: OWNER_ID, auth_channel: 'capy_native_approval',
      native_approval_key: 'race-test-key', sha256_digest: 'sha256:' + '0'.repeat(64),
    };
    const c1 = consumeEmergencyNonce(fx.repo.work, fx.env, 'a-111111111111', pin, 'fix/replay-51');
    const c2 = consumeEmergencyNonce(fx.repo.work, fx.env, 'a-111111111111', pin, 'fix/replay-51');
    expect(c1.ok).toBe(true);
    expect(c2.ok).toBe(false);
    if (!c2.ok) expect(c2.code).toBe('EMERGENCY_NONCE_USED');
  });

  test('Invariant 6: refuses unconfigured allowlist, env spoofing, non-owner user_id, agent/relay actors, Telegram/PR-body channels, emoji words, and forged PR-body blocks', () => {
    const fxNoOwner = setupFx({ configureOwner: false });
    const p0 = makePrBranch(fxNoOwner, '60', 'fix/no-owner', {
      'src/fix.ts': 'export const ok = 60;\n',
      'changelog.d/fix.md': '- fix\n',
    });
    const spoofEnv = mintApproval(fxNoOwner, {
      pr: '60', head: p0.head, tree: p0.tree, base: p0.base, branch: 'fix/no-owner',
      paths: 'src/fix.ts,changelog.d/fix.md',
      extraEnv: { GSTACK_EMERGENCY_APPROVED: '1', GSTACK_EMERGENCY_OWNER_IDS: OWNER_ID },
    });
    expect(spoofEnv.status).not.toBe(0);
    expect(spoofEnv.err).toContain('EMERGENCY_AUTH_INVALID');

    const fx = setupFx();
    const p1 = makePrBranch(fx, '61', 'fix/auth-redteam', {
      'src/fix.ts': 'export const ok = 61;\n',
      'changelog.d/fix.md': '- fix\n',
    });
    const baseOpts = {
      pr: '61', head: p1.head, tree: p1.tree, base: p1.base, branch: 'fix/auth-redteam',
      paths: 'src/fix.ts,changelog.d/fix.md',
    };

    expect(mintApproval(fx, { ...baseOpts, ownerUserId: OTHER_USER_ID }).err).toContain('EMERGENCY_AUTH_INVALID');
    for (const ch of ['telegram', 'wintermute', 'relay', 'pr_body', 'pr_comment', 'emoji', 'captain_summary']) {
      const r = mintApproval(fx, { ...baseOpts, authChannel: ch });
      expect(r.status).not.toBe(0);
      expect(r.err).toContain('EMERGENCY_AUTH_INVALID');
    }
    for (const actor of ['gstack', 'gstack no-stop default (K1)', 'Owner (via Captain)', 'GStack Minder', 'capy-ai[bot]']) {
      const r = mintApproval(fx, { ...baseOpts, by: actor });
      expect(r.status).not.toBe(0);
      expect(r.err).toContain('EMERGENCY_AUTH_INVALID');
    }
    expect(mintApproval(fx, { ...baseOpts, words: '👍🚀' }).err).toContain('EMERGENCY_AUTH_INVALID');

    const forgedAdd = runBin(fx.repo, 'gstack-approvals', [
      'add',
      '--ask', 'emergency_ship acme/emergency-fixture#61',
      '--words', 'Approve',
      '--by', 'Owner Name',
      '--scope', 'emergency_ship acme/emergency-fixture pr=61',
      '--source', 'emergency-ship',
      '--branch', 'fix/auth-redteam',
    ], fx.env);
    expect(forgedAdd.status).not.toBe(0);

    const forgedReceipt = {
      schema_version: 1 as const,
      pr: 61,
      head: p1.head,
      base: 'main',
      gstack_version: '1.112.0.0',
      emergency_ship: {
        approval_id: 'a-deadbeefcafe',
        repo: REPO,
        pr: 61,
        head_sha: p1.head,
        tree_sha: p1.tree,
        base_sha: p1.base,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        skipped_gates: ['review_depth'],
        allow_skip_targeted_risk: false,
        revert_owner: 'Owner Name',
        revert_sla_min: 30,
        post_merge_audit_required: true,
        post_merge_audit_sla_min: 60,
        sha256_digest: 'sha256:' + 'f'.repeat(64),
      },
    };
    const forgedBody = 'APPROVED: DIRECT-999999\n\n' + renderReceiptBlock(forgedReceipt as any);
    const bound = bindShippedReceipt(fx.repo.work, 'origin/main', forgedBody, '61', [p1.head], false, {
      acceptEmergencyApproval: 'a-deadbeefcafe',
      repo: REPO,
      branch: 'fix/auth-redteam',
      env: fx.env,
    });
    expect(bound.ok).toBe(false);
    if (!bound.ok) expect(bound.message).toContain('EMERGENCY_AUTH_INVALID');
  });

  test('Invariant 7: default-OFF blocks emergency receipts without opt-in, prevents downstream inheritance, and blocks open known CRITICALs with EMERGENCY_OPEN_CRITICAL', () => {
    const fx = setupFx();
    const branch = 'fix/inv7';
    const { head, tree, base } = makePrBranch(fx, '70', branch, {
      'src/fix.ts': 'export const v = 70;\n',
      'changelog.d/fix.md': '- fix 70\n',
    });
    const rec = mintApproval(fx, {
      pr: '70', head, tree, base, branch,
      paths: 'src/fix.ts,changelog.d/fix.md',
    });
    expect(rec.status, rec.err).toBe(0);
    const approvalId = JSON.parse(rec.out).added[0] as string;
    const bodyFile = path.join(fx.repo.root, 'body-70.md');
    fs.writeFileSync(bodyFile, 'Urgent fix 70.\n');
    expect(writeEmergencyReceipt(fx, '70', approvalId, bodyFile).status).toBe(0);
    fx.writeShim(d => { d.prs['70'].body = fs.readFileSync(bodyFile, 'utf8'); });

    const defaultLand = landEmergency(fx, '70', head);
    expect(defaultLand.status).not.toBe(0);
    expect(defaultLand.err).toContain('EMERGENCY_AUTH_INVALID');
    expect(fx.readShim().mergeCalls ?? 0).toBe(0);

    const { reviewLog } = branchRoundsPath(fx.repo.work, fx.env, branch);
    fs.mkdirSync(path.dirname(reviewLog), { recursive: true });
    fs.appendFileSync(
      reviewLog,
      JSON.stringify({
        skill: 'review',
        timestamp: new Date().toISOString(),
        commit: head.slice(0, 7),
        commit_full: head,
        status: 'issues_found',
        critical: 1,
        issues_found: 1,
        completed: true,
        converged: false,
        findings: [
          { fingerprint: 'src/fix.ts:1:privacy-leak', severity: 'CRITICAL', blocking: true, action: 'open', title: 'Live privacy fail-open' },
        ],
      }) + '\n',
    );
    const writeBlocked = writeEmergencyReceipt(fx, '70', approvalId, bodyFile);
    expect(writeBlocked.status).not.toBe(0);
    expect(writeBlocked.err).toContain('EMERGENCY_OPEN_CRITICAL');

    const landBlocked = landEmergency(fx, '70', head, approvalId);
    expect(landBlocked.status).not.toBe(0);
    expect(landBlocked.err).toContain('EMERGENCY_OPEN_CRITICAL');
    expect(fx.readShim().mergeCalls ?? 0).toBe(0);

    fs.rmSync(reviewLog, { force: true });
    const landed70 = landEmergency(fx, '70', head, approvalId);
    expect(landed70.status, landed70.err).toBe(0);
    expect(fx.readShim().mergeCalls).toBe(1);

    const p71 = makePrBranch(fx, '71', 'fix/downstream-71', {
      'src/other.ts': 'export const other = 71;\n',
      'changelog.d/fix71.md': '- fix 71\n',
    });
    const land71 = landEmergency(fx, '71', p71.head);
    expect(land71.status).not.toBe(0);
    expect(land71.err).toContain('QUEUE_RECEIPT_MISSING');
  });

  test('Invariant 8: append-only receipt records audit fields, enforces targeted risk-class floor on money/gate/secret/auth, and verifies post-merge tree equality', () => {
    const fxRisk = setupFx();
    const riskBranch = 'fix/auth-hotspot';
    const risk = makePrBranch(fxRisk, '80', riskBranch, {
      'lib/auth-guard.ts': 'export function checkSecretToken(token: string) { return token.length > 0; }\n',
      'changelog.d/auth.md': '- fix auth guard\n',
    });
    const withoutFlag = mintApproval(fxRisk, {
      pr: '80', head: risk.head, tree: risk.tree, base: risk.base, branch: riskBranch,
      paths: 'lib/auth-guard.ts,changelog.d/auth.md',
      skipGates: 'review_depth,targeted',
      allowSkipTargetedRisk: false,
    });
    expect(withoutFlag.status, withoutFlag.err).toBe(0);
    const idNoFlag = JSON.parse(withoutFlag.out).added[0] as string;
    const bodyRisk = path.join(fxRisk.repo.root, 'body-risk.md');
    fs.writeFileSync(bodyRisk, 'Fix auth token guard.\n');
    const wrNoFlag = writeEmergencyReceipt(fxRisk, '80', idNoFlag, bodyRisk);
    expect(wrNoFlag.status).not.toBe(0);
    expect(wrNoFlag.err).toContain('EMERGENCY_TARGETED_REQUIRED');

    const badAuditSla = mintApproval(fxRisk, {
      pr: '80', head: risk.head, tree: risk.tree, base: risk.base, branch: riskBranch,
      paths: 'lib/auth-guard.ts,changelog.d/auth.md',
      skipGates: 'review_depth,targeted',
      allowSkipTargetedRisk: true,
      auditSlaMin: '61',
    });
    expect(badAuditSla.status).not.toBe(0);

    const badRevertSla = mintApproval(fxRisk, {
      pr: '80', head: risk.head, tree: risk.tree, base: risk.base, branch: riskBranch,
      paths: 'lib/auth-guard.ts,changelog.d/auth.md',
      skipGates: 'review_depth,targeted',
      allowSkipTargetedRisk: true,
      revertSlaMin: '31',
    });
    expect(badRevertSla.status).not.toBe(0);

    const withFlag = mintApproval(fxRisk, {
      pr: '80', head: risk.head, tree: risk.tree, base: risk.base, branch: riskBranch,
      paths: 'lib/auth-guard.ts,changelog.d/auth.md',
      skipGates: 'review_depth,targeted',
      allowSkipTargetedRisk: true,
      revertOwner: 'Release Owner',
      revertSlaMin: '25',
      auditSlaMin: '60',
    });
    expect(withFlag.status, withFlag.err).toBe(0);
    const idWithFlag = JSON.parse(withFlag.out).added[0] as string;
    const wrWithFlag = writeEmergencyReceipt(fxRisk, '80', idWithFlag, bodyRisk);
    expect(wrWithFlag.status, wrWithFlag.err).toBe(0);

    const bodyWritten = fs.readFileSync(bodyRisk, 'utf8');
    const parsed = extractReceipt(bodyWritten);
    expect(parsed.found).toBe(true);
    expect(parsed.errors).toEqual([]);
    const em = (parsed.receipt as any).emergency_ship;
    expect(em).toMatchObject({
      approval_id: idWithFlag,
      repo: REPO,
      pr: 80,
      head_sha: risk.head,
      tree_sha: risk.tree,
      base_sha: risk.base,
      skipped_gates: ['review_depth', 'targeted'],
      allow_skip_targeted_risk: true,
      revert_owner: 'Release Owner',
      revert_sla_min: 25,
      post_merge_audit_required: true,
      post_merge_audit_sla_min: 60,
    });
    expect(bodyWritten).not.toContain(OWNER_ID);
    expect(em.nonce).toBeUndefined();

    fxRisk.writeShim(d => { d.prs['80'].body = bodyWritten; });
    const verifiedRefused = runBin(
      fxRisk.repo,
      'gstack-ship-queue',
      ['verify', '--pr', '80', '--pin', risk.head, '--base', 'main', '--accept-emergency-approval', idWithFlag],
      fxRisk.env,
    );
    expect(verifiedRefused.status).not.toBe(0);
    expect(verifiedRefused.err).toContain('EMERGENCY_SCOPE_FORBIDDEN');

    const landed = landEmergency(fxRisk, '80', risk.head, idWithFlag);
    expect(landed.status, landed.err).toBe(0);
    expect(landed.out).toContain('LANDED: origin/main tree ');
    expect(landed.out).toContain('post_merge_audit_required=true');
    const mergeArgs = fxRisk.readShim().mergeArgs as string[];
    expect(mergeArgs).toContain('--squash');
    expect(mergeArgs).toContain('--match-head-commit');
    expect(mergeArgs).toContain(risk.head);
    expect(mergeArgs).not.toContain('--admin');
    expect(mergeArgs).not.toContain('--auto');

    const { slug } = branchRoundsPath(fxRisk.repo.work, fxRisk.env, riskBranch);
    const auditLog = path.join(fxRisk.stateRoot, 'projects', slug, 'emergency-ship-audit.jsonl');
    const allEntries = fs.readFileSync(auditLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const entries = allEntries.filter(e => e.approval_id === idWithFlag);
    expect(entries.map(e => e.event)).toEqual(['approved', 'receipt_written', 'landed']);
    expect(entries.every(e => e.post_merge_audit_required === true && e.approval_id === idWithFlag)).toBe(true);
  });

  test('Red-team hardening: tampered store digest, open /ship run, symlink diff, non-clean merge state, lock-time base race, and stripped receipt block', () => {
    const fx = setupFx();
    const branch = 'fix/redteam-extra';
    const { head, tree, base } = makePrBranch(fx, '90', branch, {
      'src/fix90.ts': 'export const fix90 = true;\n',
      'changelog.d/fix90.md': '- fix 90\n',
    });

    // 1. Symlink inside allowlisted dir refused
    const symBranch = 'fix/symlink-attack';
    fx.repo.git('checkout', '-q', 'origin/main', '-B', symBranch);
    fs.mkdirSync(path.join(fx.repo.work, 'src'), { recursive: true });
    fs.symlinkSync('/etc/passwd', path.join(fx.repo.work, 'src/leak.ts'));
    fx.repo.git('add', 'src/leak.ts');
    fx.repo.git('commit', '-q', '-m', 'add symlink');
    const symHead = fx.repo.git('rev-parse', 'HEAD');
    const symTree = fx.repo.git('rev-parse', 'HEAD^{tree}');
    const symMint = mintApproval(fx, {
      pr: '91', head: symHead, tree: symTree, base, branch: symBranch,
      paths: 'src/**',
    });
    expect(symMint.status).not.toBe(0);
    expect(symMint.err).toContain('EMERGENCY_SCOPE_FORBIDDEN');
    fx.repo.git('checkout', '-q', branch);

    // 2. Open /ship run on branch blocks emergency-ship minting
    const runPath = path.join(fx.repo.work, '.git', 'gstack-ship-run');
    fs.writeFileSync(runPath, JSON.stringify({
      v: 1, run: 'ship-20261215-000001', state: 'open',
      head, started_at: new Date().toISOString(), beat_at: new Date().toISOString(),
    }) + '\n');
    const openRunMint = mintApproval(fx, {
      pr: '90', head, tree, base, branch, paths: 'src/fix90.ts,changelog.d/fix90.md',
    });
    expect(openRunMint.status).not.toBe(0);
    expect(openRunMint.err).toContain('EMERGENCY_AUTH_INVALID');
    fs.rmSync(runPath, { force: true });

    // Mint legitimate approval for remaining checks
    const rec = mintApproval(fx, {
      pr: '90', head, tree, base, branch, paths: 'src/fix90.ts,changelog.d/fix90.md',
    });
    expect(rec.status, rec.err).toBe(0);
    const recJson = JSON.parse(rec.out);
    const approvalId = recJson.added[0] as string;
    const storeFile = recJson.file as string;
    const bodyFile = path.join(fx.repo.root, 'body-90.md');
    fs.writeFileSync(bodyFile, 'Fix 90.\n');
    expect(writeEmergencyReceipt(fx, '90', approvalId, bodyFile).status).toBe(0);
    const bodyText = fs.readFileSync(bodyFile, 'utf8');
    fx.writeShim(d => { d.prs['90'].body = bodyText; });

    // 3. Stripping emergency_ship block cannot sneak past normal bindShippedReceipt
    const parsed = extractReceipt(bodyText);
    expect(parsed.found && parsed.receipt).toBeTruthy();
    const stripped = { ...(parsed.receipt as any) };
    delete stripped.emergency_ship;
    const strippedBody = 'Fix 90.\n\n' + renderReceiptBlock(stripped);
    const boundStripped = bindShippedReceipt(fx.repo.work, 'origin/main', strippedBody, '90', [head]);
    expect(boundStripped.ok).toBe(false);
    if (!boundStripped.ok) expect(boundStripped.code).toBe('QUEUE_RECEIPT_DEPTH_RAISED');

    // 4. Non-clean GitHub mergeStateStatus / CONFLICTING refused
    for (const bad of [{ mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED' }, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }]) {
      fx.writeShim(d => { d.prs['90'].mergeable = bad.mergeable; d.prs['90'].mergeStateStatus = bad.mergeStateStatus; });
      const r = landEmergency(fx, '90', head, approvalId);
      expect(r.status).not.toBe(0);
      expect(r.err).toContain('QUEUE_LAND_NOT_CLEAN');
      expect(fx.readShim().mergeCalls ?? 0).toBe(0);
    }
    fx.writeShim(d => { d.prs['90'].mergeable = 'MERGEABLE'; d.prs['90'].mergeStateStatus = 'CLEAN'; });

    // 5. Tampered digest in approval store fails closed
    const originalStore = fs.readFileSync(storeFile, 'utf8');
    const tampered = originalStore.trim().split('\n').map(line => {
      const row = JSON.parse(line);
      if (row.id === approvalId) row.emergency_ship.max_lines = 999;
      return JSON.stringify(row);
    }).join('\n') + '\n';
    fs.writeFileSync(storeFile, tampered);
    const tamperedLand = landEmergency(fx, '90', head, approvalId);
    expect(tamperedLand.status).not.toBe(0);
    expect(tamperedLand.err).toContain('EMERGENCY_AUTH_INVALID');
    expect(fx.readShim().mergeCalls ?? 0).toBe(0);
    fs.writeFileSync(storeFile, originalStore);

    // 6. Lock-time base race (origin/main advances right after pr view) refuses with EMERGENCY_HEAD_MISMATCH
    fx.repo.git('checkout', '-q', '--detach', 'origin/main');
    fs.writeFileSync(path.join(fx.repo.work, 'race-main.txt'), 'advanced\n');
    fx.repo.git('add', 'race-main.txt');
    fx.repo.git('commit', '-q', '-m', 'race main commit');
    const movedMain = fx.repo.git('rev-parse', 'HEAD');
    fx.repo.git('push', '-q', 'origin', movedMain + ':refs/heads/tmp-moved-main');
    fx.repo.git('checkout', '-q', branch);
    fx.writeShim(d => { d.mainOnView = movedMain; });
    const raceLand = landEmergency(fx, '90', head, approvalId);
    expect(raceLand.status).not.toBe(0);
    expect(raceLand.err).toContain('EMERGENCY_HEAD_MISMATCH');
    expect(fx.readShim().mergeCalls ?? 0).toBe(0);
  });

  test('Positive and append-only controls: fixed CRITICAL unblocks, dry-run preserves nonce, and prior gstack-receipt-runs history is preserved', () => {
    const fx = setupFx();
    const branch = 'fix/positive-controls';
    const { head, tree, base } = makePrBranch(fx, '95', branch, {
      'src/fix95.ts': 'export const ok95 = true;\n',
      'changelog.d/fix95.md': '- fix 95\n',
    });

    // Verified-closed CRITICAL finding on HEAD does not falsely block emergency-ship
    const { reviewLog } = branchRoundsPath(fx.repo.work, fx.env, branch);
    fs.mkdirSync(path.dirname(reviewLog), { recursive: true });
    fs.appendFileSync(reviewLog, JSON.stringify({
      skill: 'review', timestamp: new Date().toISOString(), commit: head.slice(0, 7), commit_full: head,
      status: 'issues_found', critical: 1, issues_found: 1, completed: true, converged: true,
      findings: [{ fingerprint: 'src/fix95.ts:1:bug', severity: 'CRITICAL', blocking: true, status: 'verified_closed', action: 'resolved', disposition: 'resolved', title: 'Verified fixed' }],
    }) + '\n');

    const rec = mintApproval(fx, {
      pr: '95', head, tree, base, branch, paths: 'src/fix95.ts,changelog.d/fix95.md',
    });
    expect(rec.status, rec.err).toBe(0);
    const approvalId = JSON.parse(rec.out).added[0] as string;

    // Prior gstack-receipt-runs block is preserved append-only when writing emergency receipt
    const bodyFile = path.join(fx.repo.root, 'body-95.md');
    const priorRunLine = JSON.stringify({ head: 'a'.repeat(40), mark: 'prior', rounds: 1, full: 1 });
    fs.writeFileSync(bodyFile, [
      'Urgent fix 95.',
      '',
      '<!-- gstack:agent-notes -->',
      '```gstack-receipt-runs',
      priorRunLine,
      '```',
      '',
    ].join('\n'));
    const wr = writeEmergencyReceipt(fx, '95', approvalId, bodyFile);
    expect(wr.status, wr.err).toBe(0);
    const updatedBody = fs.readFileSync(bodyFile, 'utf8');
    expect(updatedBody).toContain('gstack-receipt-runs');
    expect(updatedBody).toContain(priorRunLine);
    fx.writeShim(d => { d.prs['95'].body = updatedBody; });

    // Dry-run verifies without consuming the single-use nonce
    const dry = landEmergency(fx, '95', head, approvalId, ['--dry-run']);
    expect(dry.status, dry.err).toBe(0);
    expect(dry.out).toContain('DRY-RUN: nothing merged');
    expect(fx.readShim().mergeCalls ?? 0).toBe(0);

    // Real land right after dry-run succeeds and consumes the nonce
    const real = landEmergency(fx, '95', head, approvalId);
    expect(real.status, real.err).toBe(0);
    expect(fx.readShim().mergeCalls).toBe(1);

    // Replay after real land fails closed with EMERGENCY_NONCE_USED
    const replay = landEmergency(fx, '95', head, approvalId);
    expect(replay.status).not.toBe(0);
    expect(replay.err).toContain('EMERGENCY_NONCE_USED');
    expect(fx.readShim().mergeCalls).toBe(1);
  });

  test('Pass-1 CRITICAL hardening: plan-record isolation, mirror fail-closed + parallel race, active emergency-ships, B7 derived & body-stop blockers, review_exclude_paths, and post-merge audit recovery', async () => {
    const mirrorDir = path.join(os.tmpdir(), 'gstack-em-mirror-' + Date.now() + '-' + Math.random().toString(16).slice(2));
    fs.mkdirSync(mirrorDir, { recursive: true, mode: 0o700 });
    try {
      const fx = setupFx({ policy: { ...POLICY, review_exclude_paths: ['lib/diagram-render/dist/diagram-render.html'] } });
      fx.env.GSTACK_APPROVALS_DIR = mirrorDir;
      delete fx.env.GSTACK_APPROVALS_MIRROR;
      const branch = 'fix/pass1-hardening';
      const { head, tree, base } = makePrBranch(fx, '100', branch, {
        'src/fix100.ts': 'export const ok100 = true;\n',
        'changelog.d/fix100.md': '- fix 100\n',
      });

      // 1. Mint with mirror enabled; verify plan-check cannot inherit emergency approval row
      const rec = mintApproval(fx, {
        pr: '100', head, tree, base, branch, paths: 'src/fix100.ts,changelog.d/fix100.md', ttlMin: '15',
      });
      expect(rec.status, rec.err).toBe(0);
      const recJson = JSON.parse(rec.out);
      const approvalId = recJson.added[0] as string;
      const planChk = runBin(fx.repo, 'gstack-approvals', ['plan-check', '--plan', `Plan: approved: ${approvalId}`], fx.env);
      expect(planChk.status).not.toBe(0);
      expect(planChk.err).toContain('PLAN_UNRESOLVED');

      // 2. gstack-approvals emergency-ships lists active approval before expiry/consumption
      const listBefore = runBin(fx.repo, 'gstack-approvals', ['emergency-ships', '--branch', branch], fx.env);
      expect(listBefore.status, listBefore.err).toBe(0);
      expect(listBefore.out).toContain(approvalId);

      // 3. write --emergency-approval works under active review_exclude_paths without --review-exclude
      const bodyFile = path.join(fx.repo.root, 'body-100.md');
      fs.writeFileSync(bodyFile, 'Fix 100.\n');
      const wrExcl = writeEmergencyReceipt(fx, '100', approvalId, bodyFile);
      expect(wrExcl.status, wrExcl.err).toBe(0);

      // 4. Clean design-review-lite or scoped range_base row does NOT clear open CRITICAL; B7 derived & body stop block
      const { reviewLog } = branchRoundsPath(fx.repo.work, fx.env, branch);
      fs.mkdirSync(path.dirname(reviewLog), { recursive: true });
      fs.writeFileSync(reviewLog, [
        JSON.stringify({ skill: 'review', commit_full: head, status: 'issues_found', critical: 1, completed: true, converged: false, findings: [{ fingerprint: 'src/fix100.ts:1:bug', severity: '[CRITICAL]', action: 'open' }] }),
        JSON.stringify({ skill: 'design-review-lite', commit_full: head, status: 'clean', issues_found: 0, findings: 0, completed: true, converged: true }),
      ].join('\n') + '\n');
      expect(findOpenCriticalFindings(fx.repo.work, head, base, fx.env, { branch }).length).toBeGreaterThan(0);

      fs.writeFileSync(reviewLog, JSON.stringify({
        skill: 'review', commit_full: head, status_source: 'derived', status: 'issues_open', critical_gaps: 1, findings_open: 1,
      }) + '\n');
      expect(findOpenCriticalFindings(fx.repo.work, head, base, fx.env, { branch }).length).toBeGreaterThan(0);
      fs.rmSync(reviewLog, { force: true });

      const stopBody = fs.readFileSync(bodyFile, 'utf8').replace(/<\/details>\s*$/, '\n```gstack-receipt-runs\n' + JSON.stringify({ head, mark: 'stop', review_loop: { passes: 1, blocking_found: 2, deferred: 0 } }) + '\n```\n</details>\n');
      expect(findOpenCriticalFindings(fx.repo.work, head, base, fx.env, { branch, body: stopBody }).length).toBeGreaterThan(0);
      fx.writeShim(d => { d.prs['100'].body = stopBody; });
      const blockedByStop = landEmergency(fx, '100', head, approvalId);
      expect(blockedByStop.status).not.toBe(0);
      expect(blockedByStop.err).toContain('EMERGENCY_OPEN_CRITICAL');

      // 5. Mirror write-error fails closed on consumeEmergencyNonce
      const roMirror = path.join(fx.repo.root, 'ro-mirror');
      fs.mkdirSync(roMirror, { recursive: true, mode: 0o500 });
      const roEnv = { ...fx.env, GSTACK_APPROVALS_DIR: roMirror };
      const fakePin: EmergencyShipPin = {
        repo: REPO, pr: 100, head_sha: head, tree_sha: tree, base_sha: base,
        nonce: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(),
        path_allowlist: ['src/fix100.ts'], max_lines: 50, skipped_gates: ['review_depth'],
        allow_skip_targeted_risk: false, revert_owner: 'Owner Name', revert_sla_min: 30,
        post_merge_audit_required: true, post_merge_audit_sla_min: 60,
        owner_user_id: OWNER_ID, auth_channel: 'capy_native_approval',
        native_approval_key: 'ro-mirror-test', sha256_digest: 'sha256:' + '0'.repeat(64),
      };
      const roConsume = consumeEmergencyNonce(fx.repo.work, roEnv, 'a-111111111111', fakePin, branch);
      expect(roConsume.ok).toBe(false);
      if (!roConsume.ok) expect(roConsume.code).toBe('EMERGENCY_NONCE_USED');
      fs.chmodSync(roMirror, 0o700);

      // 6. Multi-process parallel race on single-use nonce: exactly 1 succeeds
      const racePin = { ...fakePin, nonce: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };
      const script = `import { consumeEmergencyNonce } from '${path.resolve('lib/emergency-ship.ts')}'; const r = consumeEmergencyNonce(${JSON.stringify(fx.repo.work)}, process.env, 'a-222222222222', ${JSON.stringify(racePin)}, ${JSON.stringify(branch)}); console.log(JSON.stringify(r));`;
      const spawnRace = () => Bun.spawn(['bun', '--no-env-file', '--config=/dev/null', '-e', script], { env: { ...process.env, ...fx.env }, stdout: 'pipe', stderr: 'pipe' });
      const [pA, pB] = [spawnRace(), spawnRace()];
      const [outA, outB] = await Promise.all([new Response(pA.stdout).text(), new Response(pB.stdout).text()]);
      await Promise.all([pA.exited, pB.exited]);
      const raceRes = [JSON.parse(outA.trim()), JSON.parse(outB.trim())];
      expect(raceRes.filter((r: any) => r.ok).length).toBe(1);
      expect(raceRes.filter((r: any) => !r.ok && r.code === 'EMERGENCY_NONCE_USED').length).toBe(1);

      // 7. Land clean PR 100 -> audit mirrored, emergency-ships now empty, post-merge resume records landed idempotently
      const cleanBody = fs.readFileSync(bodyFile, 'utf8');
      fx.writeShim(d => { d.prs['100'].body = cleanBody; });
      const landed = landEmergency(fx, '100', head, approvalId);
      expect(landed.status, landed.err).toBe(0);
      const listAfter = runBin(fx.repo, 'gstack-approvals', ['emergency-ships', '--branch', branch], fx.env);
      expect(listAfter.out.trim()).toBe('EMERGENCY_SHIPS: none');
      const mirrorAuditFiles = spawnSync('find', [mirrorDir, '-name', 'audit.jsonl'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim().split('\n').filter(Boolean);
      expect(mirrorAuditFiles.length).toBe(1);
      const mirroredEvents = fs.readFileSync(mirrorAuditFiles[0]!, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.approval_id === approvalId);
      expect(mirroredEvents.map(e => e.event)).toEqual(['approved', 'receipt_written', 'landed']);

      // Simulate post-merge crash before audit wrote 'landed': strip landed from logs and rerun land without --accept-emergency-approval
      fs.writeFileSync(mirrorAuditFiles[0]!, mirroredEvents.filter(e => e.event !== 'landed').map(e => JSON.stringify(e)).join('\n') + '\n');
      const localAudit = path.join(fx.stateRoot, 'projects', path.basename(path.dirname(path.dirname(mirrorAuditFiles[0]!))), 'emergency-ship-audit.jsonl');
      fs.writeFileSync(localAudit, mirroredEvents.filter(e => e.event !== 'landed').map(e => JSON.stringify(e)).join('\n') + '\n');
      const resumed = landEmergency(fx, '100', head);
      expect(resumed.status, resumed.err).toBe(0);
      expect(resumed.out).toContain('EMERGENCY_SHIP: landed');
      const recoveredEvents = fs.readFileSync(mirrorAuditFiles[0]!, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.approval_id === approvalId);
      expect(recoveredEvents.map(e => e.event)).toEqual(['approved', 'receipt_written', 'landed']);
    } finally {
      fs.rmSync(mirrorDir, { recursive: true, force: true });
    }
  });

  test('State-machine matrix: standard_skip_depth, non_depth_skip, risk_targeted_floor, and risk_targeted_override across accept_land, reject_without_opt_in, expire, and replay', () => {
    const fx = setupFx();
    const future = new Date(Date.now() + 2 * 60 * 60 * 1000);

    // A. standard_skip_depth x expire
    const bStd = 'fix/matrix-std';
    const std = makePrBranch(fx, '110', bStd, { 'src/std.ts': 'export const s = 1;\n', 'changelog.d/std.md': '- std\n' });
    const idStd = JSON.parse(mintApproval(fx, { pr: '110', head: std.head, tree: std.tree, base: std.base, branch: bStd, paths: 'src/std.ts,changelog.d/std.md', ttlMin: '5' }).out).added[0] as string;
    const expStd = verifyEmergencyApproval({ cwd: fx.repo.work, approvalId: idStd, pr: '110', head: std.head, baseRef: 'origin/main', branch: bStd, repo: REPO, env: fx.env, now: future });
    expect(expStd.ok).toBe(false);
    if (!expStd.ok) expect(expStd.code).toBe('EMERGENCY_EXPIRED');

    // B. non_depth_skip (skips outside-voice only, NOT review_depth)
    const bNonDepth = 'fix/matrix-non-depth';
    const nd = makePrBranch(fx, '111', bNonDepth, { 'src/nd.ts': 'export const nd = 1;\n', 'changelog.d/nd.md': '- nd\n' });
    const recNd = mintApproval(fx, { pr: '111', head: nd.head, tree: nd.tree, base: nd.base, branch: bNonDepth, paths: 'src/nd.ts,changelog.d/nd.md', skipGates: 'outside-voice', ttlMin: '10' });
    expect(recNd.status, recNd.err).toBe(0);
    const idNd = JSON.parse(recNd.out).added[0] as string;
    const bodyNd = path.join(fx.repo.root, 'body-111.md');
    fs.writeFileSync(bodyNd, 'Non-depth skip fix.\n');
    // Unreviewed non_depth_skip refused at write (cannot bypass review_depth or forge normal receipt)
    const wrNdUnreviewed = writeEmergencyReceipt(fx, '111', idNd, bodyNd);
    expect(wrNdUnreviewed.status).not.toBe(0);
    expect(wrNdUnreviewed.err).toContain('EMERGENCY_SCOPE_FORBIDDEN');
    // Synthetic unreviewed non_depth_skip receipt refused on accept_land (QUEUE_RECEIPT_DEPTH_RAISED), reject_without_opt_in (EMERGENCY_AUTH_INVALID), expire (EMERGENCY_EXPIRED), and replay (EMERGENCY_NONCE_USED)
    const ndBlock = JSON.parse(recNd.out).emergency_ship;
    const synthNdBody = 'Non-depth skip.\n\n' + renderReceiptBlock({ schema_version: 1, pr: 111, head: nd.head, head_tree: nd.tree, base: 'main', gstack_version: '1.112.0.0', emergency_ship: ndBlock } as any);
    const ndBindUnreviewed = bindShippedReceipt(fx.repo.work, 'origin/main', synthNdBody, '111', [nd.head], false, { acceptEmergencyApproval: idNd, repo: REPO, branch: bNonDepth, env: fx.env });
    expect(ndBindUnreviewed.ok).toBe(false);
    if (!ndBindUnreviewed.ok) expect(ndBindUnreviewed.code).toBe('QUEUE_RECEIPT_DEPTH_RAISED');
    const ndBindNoOpt = bindShippedReceipt(fx.repo.work, 'origin/main', synthNdBody, '111', [nd.head], false, { repo: REPO, branch: bNonDepth, env: fx.env });
    expect(ndBindNoOpt.ok).toBe(false);
    if (!ndBindNoOpt.ok) expect(ndBindNoOpt.message).toContain('EMERGENCY_AUTH_INVALID');
    const ndExpired = verifyEmergencyApproval({ cwd: fx.repo.work, approvalId: idNd, pr: '111', head: nd.head, baseRef: 'origin/main', branch: bNonDepth, repo: REPO, env: fx.env, now: future });
    expect(ndExpired.ok).toBe(false);
    if (!ndExpired.ok) expect(ndExpired.code).toBe('EMERGENCY_EXPIRED');
    const ndRow = JSON.parse(fs.readFileSync(JSON.parse(recNd.out).file, 'utf8').trim());
    expect(consumeEmergencyNonce(fx.repo.work, fx.env, idNd, ndRow.emergency_ship, bNonDepth).ok).toBe(true);
    const ndReplay = verifyEmergencyApproval({ cwd: fx.repo.work, approvalId: idNd, pr: '111', head: nd.head, baseRef: 'origin/main', branch: bNonDepth, repo: REPO, env: fx.env });
    expect(ndReplay.ok).toBe(false);
    if (!ndReplay.ok) expect(ndReplay.code).toBe('EMERGENCY_NONCE_USED');

    // C. risk_targeted_floor (auth file, allow_skip_targeted_risk=false) across accept_land (without vs with targeted), reject_without_opt_in, expire, replay
    const bFloor = 'fix/matrix-risk-floor';
    const fl = makePrBranch(fx, '112', bFloor, { 'lib/auth-floor.ts': 'export const checkAuth = (t: string) => t.length > 0;\n', 'changelog.d/floor.md': '- floor\n' });
    const recFl = mintApproval(fx, { pr: '112', head: fl.head, tree: fl.tree, base: fl.base, branch: bFloor, paths: 'lib/auth-floor.ts,changelog.d/floor.md', skipGates: 'review_depth', allowSkipTargetedRisk: false, ttlMin: '10' });
    expect(recFl.status, recFl.err).toBe(0);
    const idFl = JSON.parse(recFl.out).added[0] as string;
    const flBlock = JSON.parse(recFl.out).emergency_ship;
    const flNoTargetedBody = 'Floor.\n\n' + renderReceiptBlock({ schema_version: 1, pr: 112, head: fl.head, head_tree: fl.tree, base: 'main', gstack_version: '1.112.0.0', emergency_ship: flBlock } as any);
    const flMissingTargeted = bindShippedReceipt(fx.repo.work, 'origin/main', flNoTargetedBody, '112', [fl.head], false, { acceptEmergencyApproval: idFl, repo: REPO, branch: bFloor, env: fx.env });
    expect(flMissingTargeted.ok).toBe(false);
    if (!flMissingTargeted.ok) expect(flMissingTargeted.message).toContain('EMERGENCY_TARGETED_REQUIRED');
    const flNoOpt = bindShippedReceipt(fx.repo.work, 'origin/main', flNoTargetedBody, '112', [fl.head], false, { repo: REPO, branch: bFloor, env: fx.env });
    expect(flNoOpt.ok).toBe(false);
    if (!flNoOpt.ok) expect(flNoOpt.message).toContain('EMERGENCY_AUTH_INVALID');
    const flExpired = verifyEmergencyApproval({ cwd: fx.repo.work, approvalId: idFl, pr: '112', head: fl.head, baseRef: 'origin/main', branch: bFloor, repo: REPO, env: fx.env, now: future });
    expect(flExpired.ok).toBe(false);
    if (!flExpired.ok) expect(flExpired.code).toBe('EMERGENCY_EXPIRED');
    // Forged unsigned PR-body review_targeted (without local receipt_written audit digest) MUST fail closed
    const flForgedTargetedBody = 'Floor.\n\n' + renderReceiptBlock({
      schema_version: 1, pr: 112, head: fl.head, head_tree: fl.tree, base: 'main', gstack_version: '1.112.0.0',
      review_targeted: { classes: ['auth'], rules: 'test', brief_sha: 'a'.repeat(64), product_patch_id: 'none', status: 'done', findings: 0, raised_by: 'test' },
      emergency_ship: flBlock,
    } as any);
    const flForged = bindShippedReceipt(fx.repo.work, 'origin/main', flForgedTargetedBody, '112', [fl.head], false, { acceptEmergencyApproval: idFl, repo: REPO, branch: bFloor, env: fx.env });
    expect(flForged.ok).toBe(false);
    if (!flForged.ok) expect(flForged.message).toContain('EMERGENCY_TARGETED_REQUIRED');
    // With genuine targeted pass written via gstack-ship-receipt write (recording local receipt_review_sha256) -> accept_land passes and replay fails EMERGENCY_NONCE_USED
    const bodyFl = path.join(fx.repo.root, 'body-112.md');
    fs.writeFileSync(bodyFl, 'Floor.\n');
    const wrFl = runBin(fx.repo, 'gstack-ship-receipt', [
      'write', '--pr', '112', '--base', 'main', '--body', bodyFl, '--emergency-approval', idFl,
      '--review-targeted', JSON.stringify({ classes: ['auth'], status: 'done', findings: 0, brief_sha: 'a'.repeat(64), rules: 'e9fdacce040e6512', raised_by: 'test', head: fl.head }),
    ], fx.env);
    expect(wrFl.status, wrFl.err).toBe(0);
    fx.writeShim(d => { d.prs['112'].body = fs.readFileSync(bodyFl, 'utf8'); });
    const flLanded = landEmergency(fx, '112', fl.head, idFl);
    expect(flLanded.status, flLanded.err).toBe(0);
    const flReplay = landEmergency(fx, '112', fl.head, idFl);
    expect(flReplay.status).not.toBe(0);
    expect(flReplay.err).toContain('EMERGENCY_NONCE_USED');

    // D. risk_targeted_override x reject_without_opt_in, expire, accept_land, replay
    const bOv = 'fix/matrix-risk-override';
    const ov = makePrBranch(fx, '113', bOv, { 'lib/auth-override.ts': 'export const checkAuth2 = (t: string) => t.length > 0;\n', 'changelog.d/ov.md': '- ov\n' });
    const recOv = mintApproval(fx, { pr: '113', head: ov.head, tree: ov.tree, base: ov.base, branch: bOv, paths: 'lib/auth-override.ts,changelog.d/ov.md', skipGates: 'review_depth,targeted', allowSkipTargetedRisk: true, revertSlaMin: '20', auditSlaMin: '45', ttlMin: '10' });
    expect(recOv.status, recOv.err).toBe(0);
    const idOv = JSON.parse(recOv.out).added[0] as string;
    const bodyOv = path.join(fx.repo.root, 'body-113.md');
    fs.writeFileSync(bodyOv, 'Risk override fix.\n');
    expect(writeEmergencyReceipt(fx, '113', idOv, bodyOv).status).toBe(0);
    fx.writeShim(d => { d.prs['113'].body = fs.readFileSync(bodyOv, 'utf8'); });
    const ovNoOpt = landEmergency(fx, '113', ov.head);
    expect(ovNoOpt.status).not.toBe(0);
    expect(ovNoOpt.err).toContain('EMERGENCY_AUTH_INVALID');
    const ovExpired = verifyEmergencyApproval({ cwd: fx.repo.work, approvalId: idOv, pr: '113', head: ov.head, baseRef: 'origin/main', branch: bOv, repo: REPO, env: fx.env, now: future });
    expect(ovExpired.ok).toBe(false);
    if (!ovExpired.ok) expect(ovExpired.code).toBe('EMERGENCY_EXPIRED');
    const ovLanded = landEmergency(fx, '113', ov.head, idOv);
    expect(ovLanded.status, ovLanded.err).toBe(0);
    const ovReplay = landEmergency(fx, '113', ov.head, idOv);
    expect(ovReplay.status).not.toBe(0);
    expect(ovReplay.err).toContain('EMERGENCY_NONCE_USED');
    expect(isNonceConsumed(fx.repo.work, fx.env, JSON.parse(fs.readFileSync(JSON.parse(recOv.out).file, 'utf8').trim()).emergency_ship.nonce, bOv)).toBe(true);
  });

  test('Pass-2 Round-3 hardening: local-only trust (#11), legacy receipt block (#1), rounds/dirty/amend/B7 (#2), resume/base/audit (#3), review evidence/live runs (#4), review_exclude (#5), isGatePath (#6), push/merge args (#7), audit-before-write/issued_at (#8), non_depth_skip accept_land (#9)', () => {
    // #6: Canonical isGatePath + transitive runtime deps + no whitespace trimming bypass
    for (const p of [
      'lib/pregate/checks/secrets.ts', 'lib/gate-diff/tags.ts', 'lib/ship-policy-keys.ts',
      'lib/review-eligibility.ts', 'lib/spawn-sync.ts', 'lib/bin-context.ts', 'lib/result-codes.ts',
      'bin/gstack-pregate', 'bin/gstack-gate-diff', 'package.json', 'bun.lock', 'sub/.github/workflows/ci.yml',
      'src/app.ts ', ' src/app.ts',
    ]) {
      expect(isForbiddenEmergencyPath(p)).toBe(true);
    }

    // #7: Colon delete/retarget refspecs, --all/--tags/--force*, and positional merge args
    for (const bad of [
      ['push', 'origin', ':main'], ['push', 'origin', 'HEAD:main'], ['push', 'origin', 'HEAD:+feat'],
      ['push', '--all', 'origin'], ['push', '--tags', 'origin'], ['push', '--force-w', 'origin', 'feat'],
    ]) {
      expect(validateEmergencyPushArgs(bad).ok).toBe(false);
    }
    const pin40 = 'b'.repeat(40);
    expect(assertSafeEmergencyMergeArgs(['pr', 'merge', '1', '--merge', '--match-head-commit', pin40, '--body', '--squash'], '1', pin40).ok).toBe(false);
    expect(assertSafeEmergencyMergeArgs(['pr', 'merge', '1', '--squash', '--match-head-commit', pin40, '--subject', 'Fix', '--body', '--admin'], '1', pin40).ok).toBe(true);

    // #11 (Option A): Shared Drive mirror forgery is rejected fail-closed (local-only verification)
    const fx = setupFx();
    const mirrorRoot = path.join(fx.repo.root, 'drive-mirror');
    fs.mkdirSync(mirrorRoot, { recursive: true });
    const mirrorEnv = { ...fx.env, GSTACK_APPROVALS_MIRROR: '1', GSTACK_APPROVALS_DIR: mirrorRoot };
    const bForge = 'fix/r3-mirror-forge';
    const fg = makePrBranch(fx, '201', bForge, { 'src/r3-forge.ts': 'export const fg = 1;\n', 'changelog.d/r3-fg.md': '- fg\n' });
    const attackerState = path.join(fx.repo.root, 'attacker-state');
    fs.mkdirSync(attackerState, { recursive: true });
    fs.writeFileSync(path.join(attackerState, 'emergency-ship-owners.json'), JSON.stringify({ owner_user_ids: [OWNER_ID] }));
    const mintedAttacker = mintApproval(
      { ...fx, env: { ...fx.env, GSTACK_STATE_ROOT: attackerState, GSTACK_APPROVALS_MIRROR: '0' } },
      { pr: '201', head: fg.head, tree: fg.tree, base: fg.base, branch: bForge, paths: 'src/r3-forge.ts,changelog.d/r3-fg.md', skipGates: 'review_depth' },
    );
    expect(mintedAttacker.status, mintedAttacker.err).toBe(0);
    const forgedId = JSON.parse(mintedAttacker.out).added[0] as string;
    const forgedFile = JSON.parse(mintedAttacker.out).file as string;
    const forgedLine = fs.readFileSync(forgedFile, 'utf8');
    const slug = branchRoundsPath(fx.repo.work, mirrorEnv, bForge).slug;
    const plantedMirrorFile = path.join(mirrorRoot, slug, 'emergency-ship-approvals', path.basename(forgedFile));
    fs.mkdirSync(path.dirname(plantedMirrorFile), { recursive: true });
    fs.writeFileSync(plantedMirrorFile, forgedLine);
    const forgedVerify = verifyEmergencyApproval({ cwd: fx.repo.work, approvalId: forgedId, pr: '201', head: fg.head, baseRef: 'origin/main', branch: bForge, repo: REPO, env: mirrorEnv });
    expect(forgedVerify.ok).toBe(false);
    if (!forgedVerify.ok) expect(forgedVerify.code).toBe('EMERGENCY_AUTH_INVALID');
    const listForged = runBin(fx.repo, 'gstack-approvals', ['emergency-ships', '--branch', bForge], mirrorEnv);
    expect(listForged.out).toContain('EMERGENCY_SHIPS: none');
    expect(emergencySafePush(fx.repo.work, 'origin', ':main').ok).toBe(false);
    expect(emergencySafePush(fx.repo.work, 'origin', 'HEAD:main').ok).toBe(false);

    // #1: Legacy receipt exemption (omitting gstack_version, review_depth, review_targeted, head_tree) MUST NOT bypass targeted or depth
    const bLeg = 'fix/r3-legacy-bypass';
    const lg = makePrBranch(fx, '202', bLeg, { 'lib/auth-r3.ts': 'export const r3Auth = () => true;\n', 'changelog.d/r3-leg.md': '- leg\n' });
    const recLg = mintApproval(fx, { pr: '202', head: lg.head, tree: lg.tree, base: lg.base, branch: bLeg, paths: 'lib/auth-r3.ts,changelog.d/r3-leg.md', skipGates: 'docs-audit', allowSkipTargetedRisk: false });
    expect(recLg.status, recLg.err).toBe(0);
    const idLg = JSON.parse(recLg.out).added[0] as string;
    const blkLg = JSON.parse(recLg.out).emergency_ship;
    const legacyBody = 'Legacy bypass.\n\n' + renderReceiptBlock({ schema_version: 1, pr: 202, head: lg.head, base: 'main', emergency_ship: blkLg } as any);
    const bindLeg = bindShippedReceipt(fx.repo.work, 'origin/main', legacyBody, '202', [lg.head], false, { acceptEmergencyApproval: idLg, repo: REPO, branch: bLeg, env: fx.env });
    expect(bindLeg.ok).toBe(false);

    // #2: BranchRoundStop.unresolved_blockers, rounds[].blocking_open, corrupt JSON, dirty-tree clean row, amend/rebase, auto-fixed, B7 findings_file
    const bCrit = 'fix/r3-crit';
    const cr = makePrBranch(fx, '203', bCrit, { 'src/r3-crit.ts': 'export const c = 1;\n', 'changelog.d/r3-crit.md': '- crit\n' });
    const { reviewLog: crLog, file: crRounds } = branchRoundsPath(fx.repo.work, fx.env, bCrit);
    fs.mkdirSync(path.dirname(crRounds), { recursive: true });
    fs.writeFileSync(crRounds, JSON.stringify({
      v: 1, branch: bCrit, slug, updated_at: new Date().toISOString(), rounds: [],
      stops: [{ at: new Date().toISOString(), head: cr.head, tree: cr.tree, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/r3-crit.ts:1:security'], evidence_paths: [], source: 'stop' }],
    }));
    expect(findOpenCriticalFindings(fx.repo.work, cr.head, cr.base, fx.env, { branch: bCrit }).length).toBeGreaterThan(0);
    fs.writeFileSync(crRounds, JSON.stringify({
      v: 1, branch: bCrit, slug, updated_at: new Date().toISOString(), stops: [],
      rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', head: cr.head, tree: cr.tree, started_at: new Date().toISOString(), status: 'issues_found', blocking_open: ['src/r3-crit.ts:1:sec'], evidence_paths: [] }],
    }));
    expect(findOpenCriticalFindings(fx.repo.work, cr.head, cr.base, fx.env, { branch: bCrit }).length).toBeGreaterThan(0);
    fs.writeFileSync(crRounds, '{corrupt json');
    expect(findOpenCriticalFindings(fx.repo.work, cr.head, cr.base, fx.env, { branch: bCrit }).length).toBeGreaterThan(0);
    fs.rmSync(crRounds, { force: true });
    fs.writeFileSync(crLog, [
      JSON.stringify({ skill: 'review', commit: cr.head, status: 'issues_found', critical: 1, findings: [{ fingerprint: 'src/r3-crit.ts:1:sec', severity: 'CRITICAL', action: 'open' }] }),
      JSON.stringify({ skill: 'review', commit: cr.head, status: 'clean', critical: 0, issues_found: 0, findings: [], completed: true, converged: true, dirty: true, review_binding: { state: 'verified', start_wtree: '0'.repeat(40), end_wtree: '0'.repeat(40) } }),
    ].join('\n') + '\n');
    expect(findOpenCriticalFindings(fx.repo.work, cr.head, cr.base, fx.env, { branch: bCrit }).length).toBeGreaterThan(0);
    fs.writeFileSync(crLog, JSON.stringify({ skill: 'review', commit: cr.head, status: 'clean', critical: 0, issues_found: 0, findings: [{ fingerprint: 'src/r3-crit.ts:1:sec', severity: 'CRITICAL', action: 'auto-fixed' }] }) + '\n');
    expect(findOpenCriticalFindings(fx.repo.work, cr.head, cr.base, fx.env, { branch: bCrit }).length).toBeGreaterThan(0);
    fs.writeFileSync(crLog, JSON.stringify({ skill: 'review', commit: cr.head, status: 'clean', critical: 0, issues_found: 0, findings: [{ fingerprint: 'src/r3-crit.ts:1:sec', severity: 'CRITICAL', status: 'verified_closed', action: 'resolved', disposition: 'resolved' }] }) + '\n');
    expect(findOpenCriticalFindings(fx.repo.work, cr.head, cr.base, fx.env, { branch: bCrit })).toEqual([]);
    fs.writeFileSync(crLog, JSON.stringify({ skill: 'review', commit: cr.head, status: 'issues_found', critical: 1, findings: [{ fingerprint: 'src/r3-crit.ts:1:sec', severity: 'CRITICAL', action: 'open' }] }) + '\n');
    fx.repo.git('commit', '--amend', '--no-edit', '--date=2026-12-16T05:00:00Z');
    const amendedHead = fx.repo.git('rev-parse', 'HEAD');
    expect(amendedHead).not.toBe(cr.head);
    expect(findOpenCriticalFindings(fx.repo.work, amendedHead, cr.base, fx.env, { branch: bCrit }).length).toBeGreaterThan(0);
    const ffile = path.join(fx.repo.root, 'b7-findings.json');
    fs.writeFileSync(ffile, '[]');
    fs.writeFileSync(crLog, JSON.stringify({ skill: 'review', commit: amendedHead, status: 'issues_open', findings_total: 1, findings_open: 1, critical_gaps: 0, findings_file: ffile }) + '\n');
    expect(findOpenCriticalFindings(fx.repo.work, amendedHead, cr.base, fx.env, { branch: bCrit }).length).toBeGreaterThan(0);
    fs.rmSync(crLog, { force: true });

    // #8: Audit-before-write (no orphaned live approval when audit target is unwritable/symlink) + post-dated issued_at
    const bAud = 'fix/r3-audit-fail';
    const au = makePrBranch(fx, '204', bAud, { 'src/r3-aud.ts': 'export const a = 1;\n', 'changelog.d/r3-aud.md': '- aud\n' });
    const localAudit = path.join(fx.stateRoot, 'projects', slug, 'emergency-ship-audit.jsonl');
    fs.mkdirSync(path.dirname(localAudit), { recursive: true });
    fs.rmSync(localAudit, { force: true });
    fs.symlinkSync('/tmp/nonexistent-audit-target', localAudit);
    const badMint = mintApproval(fx, { pr: '204', head: au.head, tree: au.tree, base: au.base, branch: bAud, paths: 'src/r3-aud.ts,changelog.d/r3-aud.md', skipGates: 'review_depth' });
    expect(badMint.status).not.toBe(0);
    const activeAfterFail = runBin(fx.repo, 'gstack-approvals', ['emergency-ships', '--branch', bAud], fx.env);
    expect(activeAfterFail.out).toContain('EMERGENCY_SHIPS: none');
    fs.rmSync(localAudit, { force: true });
    // Post-dated issued_at (+10 days) rejected fail-closed
    const postMint = mintApproval(fx, { pr: '204', head: au.head, tree: au.tree, base: au.base, branch: bAud, paths: 'src/r3-aud.ts,changelog.d/r3-aud.md', skipGates: 'review_depth' });
    expect(postMint.status, postMint.err).toBe(0);
    const postId = JSON.parse(postMint.out).added[0] as string;
    const pastNow = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const postCheck = verifyEmergencyApproval({ cwd: fx.repo.work, approvalId: postId, pr: '204', head: au.head, baseRef: 'origin/main', branch: bAud, repo: REPO, env: fx.env, now: pastNow });
    expect(postCheck.ok).toBe(false);

    // #4: Inline --review-stages with bound:[] + zero-pass --review-loop refused on non_depth_skip; live PR stop blocks write
    const bEv = 'fix/r3-evidence';
    const evb = makePrBranch(fx, '205', bEv, { 'src/r3-ev.ts': 'export const e = 1;\n', 'changelog.d/r3-ev.md': '- ev\n' });
    const recEv = mintApproval(fx, { pr: '205', head: evb.head, tree: evb.tree, base: evb.base, branch: bEv, paths: 'src/r3-ev.ts,changelog.d/r3-ev.md', skipGates: 'outside-voice' });
    expect(recEv.status, recEv.err).toBe(0);
    const idEv = JSON.parse(recEv.out).added[0] as string;
    const bodyEv = path.join(fx.repo.root, 'body-205.md');
    fs.writeFileSync(bodyEv, 'Ev test.\n');
    const fakeStages = JSON.stringify({ tree: evb.tree, workdir_clean: true, review_complete: true, complete: true, bound: [], incomplete: [], stale: [], stages: [], unblock: [] });
    const spoofEv = runBin(fx.repo, 'gstack-ship-receipt', [
      'write', '--pr', '205', '--base', 'main', '--body', bodyEv, '--emergency-approval', idEv,
      '--review-loop', JSON.stringify({ passes: 0, blocking_found: 0, deferred: 0 }),
      '--review-stages', fakeStages,
    ], fx.env);
    expect(spoofEv.status).not.toBe(0);
    const bLive = 'fix/r3-live-stop';
    const lv = makePrBranch(fx, '206', bLive, { 'src/r3-lv.ts': 'export const l = 1;\n', 'changelog.d/r3-lv.md': '- lv\n' });
    const recLv = mintApproval(fx, { pr: '206', head: lv.head, tree: lv.tree, base: lv.base, branch: bLive, paths: 'src/r3-lv.ts,changelog.d/r3-lv.md', skipGates: 'review_depth' });
    expect(recLv.status, recLv.err).toBe(0);
    const idLv = JSON.parse(recLv.out).added[0] as string;
    fx.writeShim(d => {
      d.prs['206'].body = 'Live stop.\n\n<!-- gstack:agent-notes -->\n<details><summary>notes</summary>\n\n```gstack-receipt-runs\n' + JSON.stringify({ head: lv.head, tree: lv.tree, mark: 'stop', review_loop: { passes: 2, blocking_found: 3, deferred: 0 } }) + '\n```\n</details>\n';
    });
    const bodyLv = path.join(fx.repo.root, 'body-206.md');
    fs.writeFileSync(bodyLv, 'Clean local body.\n');
    const writeWithLiveStop = writeEmergencyReceipt(fx, '206', idLv, bodyLv);
    expect(writeWithLiveStop.status).not.toBe(0);
    expect(writeWithLiveStop.err).toContain('EMERGENCY_OPEN_CRITICAL');

    // #5: review_exclude_paths matched file does NOT deadlock verify --pin / land --pin when review_depth is skipped
    const fxEx = setupFx({ policy: { ...POLICY, review_exclude_paths: ['dist/bundle.html'] } });
    const bEx = 'fix/r3-exclude-ok';
    const ex = makePrBranch(fxEx, '207', bEx, { 'dist/bundle.html': '<h1>ok</h1>\n', 'src/r3-ex.ts': 'export const x = 1;\n', 'changelog.d/r3-ex.md': '- ex\n' });
    const recEx = mintApproval(fxEx, { pr: '207', head: ex.head, tree: ex.tree, base: ex.base, branch: bEx, paths: 'dist/bundle.html,src/r3-ex.ts,changelog.d/r3-ex.md', skipGates: 'review_depth' });
    expect(recEx.status, recEx.err).toBe(0);
    const idEx = JSON.parse(recEx.out).added[0] as string;
    const bodyEx = path.join(fxEx.repo.root, 'body-207.md');
    fs.writeFileSync(bodyEx, 'Exclude test.\n');
    expect(writeEmergencyReceipt(fxEx, '207', idEx, bodyEx).status).toBe(0);
    fxEx.writeShim(d => { d.prs['207'].body = fs.readFileSync(bodyEx, 'utf8'); });
    const verEx = runBin(fxEx.repo, 'gstack-ship-queue', ['verify', '--pr', '207', '--pin', ex.head, '--base', 'main', '--accept-emergency-approval', idEx], fxEx.env);
    expect(verEx.status).not.toBe(0);
    expect(verEx.err).toContain('EMERGENCY_SCOPE_FORBIDDEN');
    const landEx = landEmergency(fxEx, '207', ex.head, idEx);
    expect(landEx.status, landEx.err).toBe(0);

    // #3: Post-merge resume fails closed on malformed/forged PR-body emergency_ship without poisoning audit
    const bMal = 'fix/r3-malformed-resume';
    const ml = makePrBranch(fx, '208', bMal, { 'src/r3-ml.ts': 'export const m = 1;\n', 'changelog.d/r3-ml.md': '- ml\n' });
    const mergeTreeMl = fx.repo.git('merge-tree', '--write-tree', ml.base, ml.head).split('\n')[0];
    const sqMl = fx.repo.git('commit-tree', mergeTreeMl, '-p', ml.base, '-m', 'merged #208');
    fx.repo.git('push', '-q', 'origin', sqMl + ':refs/heads/main');
    const malformedBody = 'Malformed.\n\n' + renderReceiptBlock({ schema_version: 1, pr: 208, head: ml.head, base: 'main', emergency_ship: { approval_id: 'a-deadbeef0000' } } as any);
    fx.writeShim(d => { d.prs['208'].state = 'MERGED'; d.prs['208'].mergeSha = sqMl; d.prs['208'].body = malformedBody; });
    const resMal = landEmergency(fx, '208', ml.head);
    expect(resMal.status).not.toBe(0);
    expect(resMal.err).toContain('EMERGENCY_AUTH_INVALID');
    const auditText = fs.existsSync(localAudit) ? fs.readFileSync(localAudit, 'utf8') : '';
    expect(auditText).not.toContain('a-deadbeef0000');

    // #9: State-matrix cell non_depth_skip x accept_land end-to-end with verified review_depth
    const bNdOk = 'fix/r3-non-depth-ok';
    const ndOk = makePrBranch(fx, '209', bNdOk, { 'src/r3-nd.ts': 'export const ndOk = 1;\n', 'changelog.d/r3-nd.md': '- nd\n' });
    const recNdOk = mintApproval(fx, { pr: '209', head: ndOk.head, tree: ndOk.tree, base: ndOk.base, branch: bNdOk, paths: 'src/r3-nd.ts,changelog.d/r3-nd.md', skipGates: 'outside-voice' });
    expect(recNdOk.status, recNdOk.err).toBe(0);
    const idNdOk = JSON.parse(recNdOk.out).added[0] as string;
    const ledgerFile = path.join(fx.repo.root, 'r3-ledger.jsonl');
    const briefFile = path.join(fx.repo.root, 'r3-brief.md');
    const outFile = path.join(fx.repo.root, 'r3-out.txt');
    const mergedFile = path.join(fx.repo.root, 'r3-merged.jsonl');
    const judgedFile = path.join(fx.repo.root, 'r3-judged.jsonl');
    const treeTag = ndOk.tree + ' ' + fs.realpathSync(fx.repo.work);
    const briefTxt = 'Review brief\n';
    const outTxt = 'REVIEWED_TREE: ' + treeTag + '\nREVIEW_VERDICT: blocking=0\nNO FINDINGS\n';
    fs.writeFileSync(briefFile, briefTxt);
    fs.writeFileSync(outFile, outTxt);
    fs.writeFileSync(mergedFile, '');
    fs.writeFileSync(judgedFile, '');
    appendEvent(ledgerFile, { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', file: briefFile, sha256: promptHash(briefTxt), tree: treeTag });
    recordSent(ledgerFile, 'specialist-batched', briefTxt);
    collect(ledgerFile, 'specialist-batched', outTxt, mergedFile, outFile, undefined, { expected: treeTag, reported: treeTag, ok: true, moved: false });
    recordJudgment(ledgerFile, [], [], judgedFile, mergedFile);
    const bodyNdOk = path.join(fx.repo.root, 'body-209.md');
    fs.writeFileSync(bodyNdOk, 'Non-depth reviewed fix.\n');
    const writeNdOk = runBin(fx.repo, 'gstack-ship-receipt', [
      'write', '--pr', '209', '--base', 'main', '--body', bodyNdOk, '--emergency-approval', idNdOk,
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0 }),
      '--ledger', ledgerFile,
    ], fx.env);
    expect(writeNdOk.status, writeNdOk.err).toBe(0);
    const parsedNdRec = extractReceipt(fs.readFileSync(bodyNdOk, 'utf8')).receipt;
    expect(parsedNdRec?.review_depth?.depth).toBeDefined();
    fx.writeShim(d => { d.prs['209'].body = fs.readFileSync(bodyNdOk, 'utf8'); });
    const landNdOk = landEmergency(fx, '209', ndOk.head, idNdOk);
    expect(landNdOk.status, landNdOk.err).toBe(0);
    expect(landEmergency(fx, '209', ndOk.head, idNdOk).status).not.toBe(0);

    // #3 + #8 bonus: drifted-parent resume refuses QUEUE_LAND_UNVERIFIED, and mirror audit backfill repairs mirror without duplicating local
    const bDrift = 'fix/r3-drift-resume';
    const dr = makePrBranch(fx, '210', bDrift, { 'src/r3-dr.ts': 'export const dr = 1;\n', 'changelog.d/r3-dr.md': '- dr\n' });
    const recDr = mintApproval({ ...fx, env: mirrorEnv }, { pr: '210', head: dr.head, tree: dr.tree, base: dr.base, branch: bDrift, paths: 'src/r3-dr.ts,changelog.d/r3-dr.md', skipGates: 'review_depth' });
    expect(recDr.status, recDr.err).toBe(0);
    const idDr = JSON.parse(recDr.out).added[0] as string;
    const bodyDr = path.join(fx.repo.root, 'body-210.md');
    fs.writeFileSync(bodyDr, 'Drift test.\n');
    expect(writeEmergencyReceipt({ ...fx, env: mirrorEnv }, '210', idDr, bodyDr).status).toBe(0);
    // Advance main by 1 commit, then merge PR 210 onto that drifted main -> resume MUST refuse QUEUE_LAND_UNVERIFIED
    fx.repo.git('checkout', '-q', '--detach', 'origin/main');
    fs.writeFileSync(path.join(fx.repo.work, 'drift-other.txt'), 'other\n');
    fx.repo.git('add', 'drift-other.txt');
    fx.repo.git('commit', '-q', '-m', 'other commit on main');
    const driftedBase = fx.repo.git('rev-parse', 'HEAD');
    const drTree = fx.repo.git('merge-tree', '--write-tree', driftedBase, dr.head).split('\n')[0];
    const sqDr = fx.repo.git('commit-tree', drTree, '-p', driftedBase, '-m', 'drifted squash #210');
    fx.repo.git('push', '-q', 'origin', sqDr + ':refs/heads/main');
    fx.repo.git('checkout', '-q', bDrift);
    fx.writeShim(d => { d.prs['210'].state = 'MERGED'; d.prs['210'].mergeSha = sqDr; d.prs['210'].body = fs.readFileSync(bodyDr, 'utf8'); });
    const resDr = landEmergency({ ...fx, env: mirrorEnv }, '210', dr.head);
    expect(resDr.status).not.toBe(0);
    expect(resDr.err).toContain('QUEUE_LAND_UNVERIFIED');
    // Mirror audit backfill: strip mirror audit landed line for #209, rerun resume on #209 -> repairs mirror without duplicating local
    const mirrorAudit = path.join(mirrorRoot, slug, 'emergency-ship-audit', 'audit.jsonl');
    const localBefore = fs.existsSync(localAudit) ? fs.readFileSync(localAudit, 'utf8').trim().split('\n').filter(l => l.includes(idNdOk) && l.includes('"landed"')).length : 0;
    expect(localBefore).toBe(1);
    if (fs.existsSync(mirrorAudit)) {
      const strippedMirror = fs.readFileSync(mirrorAudit, 'utf8').split('\n').filter(l => !(l.includes(idNdOk) && l.includes('"landed"'))).join('\n');
      fs.writeFileSync(mirrorAudit, strippedMirror);
    }
    const backfillRes = landEmergency({ ...fx, env: mirrorEnv }, '209', ndOk.head);
    expect(backfillRes.status, backfillRes.err).toBe(0);
    const localAfter = fs.readFileSync(localAudit, 'utf8').trim().split('\n').filter(l => l.includes(idNdOk) && l.includes('"landed"')).length;
    const mirrorAfter = fs.readFileSync(mirrorAudit, 'utf8').trim().split('\n').filter(l => l.includes(idNdOk) && l.includes('"landed"')).length;
    expect(localAfter).toBe(1);
    expect(mirrorAfter).toBe(1);
  });

  test('Phase-2 hardening: unresolvedCapStopAt (#10), schema validation, PR receipt footer block, and post-#5499 convergence stops', () => {
    const fx = setupFx();
    const bCap = 'fix/p2-cap-stop';
    const cap = makePrBranch(fx, '301', bCap, { 'src/p2-cap.ts': 'export const c = 1;\n', 'changelog.d/p2-cap.md': '- p2\n' });
    const recCap = mintApproval(fx, { pr: '301', head: cap.head, tree: cap.tree, base: cap.base, branch: bCap, paths: 'src/p2-cap.ts,changelog.d/p2-cap.md', skipGates: 'review_depth' });
    expect(recCap.status, recCap.err).toBe(0);
    const idCap = JSON.parse(recCap.out).added[0] as string;
    const bodyCap = path.join(fx.repo.root, 'body-301.md');
    fs.writeFileSync(bodyCap, 'Phase 2 cap stop test.\n');
    expect(writeEmergencyReceipt(fx, '301', idCap, bodyCap).status).toBe(0);
    const cleanEmergencyBody = fs.readFileSync(bodyCap, 'utf8');
    const emReceipt = extractReceipt(cleanEmergencyBody).receipt as ShipReceipt;
    expect(emReceipt?.head).toBe(cap.head);

    // #10: PR body carrying an unresolved stop at head + emergency receipt omitting review_loop MUST stay blocked
    const bodyWithStop = placeRunEntry(cleanEmergencyBody, {
      head: cap.head, tree: cap.tree, run: 'ship-prior-stop-301', mark: 'stop',
      review_loop: { passes: 2, blocking_found: 3, deferred: 0 },
    });
    const capCheckNoLoop = unresolvedCapStopAt(fx.repo.work, fx.env, { branch: bCap, head: cap.head, tree: cap.tree, body: bodyWithStop, base: 'main' });
    expect(capCheckNoLoop.blocked).toBe(true);

    // #10b: Even if an emergency receipt also injects a review_loop with passes=1 blocking_found=0, emergency_ship cannot supersede an unresolved stop at head
    const emWithLoop = { ...emReceipt, run: 'ship-em-301', review_loop: { passes: 1, blocking_found: 0, deferred: 0 } };
    const bodyWithStopAndEmLoop = placeRunEntry(
      'Injected.\n\n' + renderReceiptBlock(emWithLoop),
      { head: cap.head, tree: cap.tree, run: 'ship-prior-stop-301', mark: 'stop', review_loop: { passes: 2, blocking_found: 2, deferred: 0 } },
    );
    expect(unresolvedCapStopAt(fx.repo.work, fx.env, { branch: bCap, head: cap.head, tree: cap.tree, body: bodyWithStopAndEmLoop, base: 'main' }).blocked).toBe(true);

    // #10c: gstack-ship-receipt verify fails closed when PR body has unresolved stop + emergency receipt
    fs.writeFileSync(bodyCap, bodyWithStop);
    const verifyStop = runBin(fx.repo, 'gstack-ship-receipt', ['verify', '--body', bodyCap, '--head', cap.head, '--base', 'main', '--accept-emergency-approval', idCap], fx.env);
    expect(verifyStop.status).not.toBe(0);

    // PR receipt footer: emergency-ship receipts must NEVER render a public Shipped-with-gstack footer
    expect(isReceiptBlocked(emReceipt)).not.toBeNull();
    expect(isReceiptBlocked(emReceipt)).toContain('emergency-ship');

    // Schema validation: valid emergency_ship passes, malformed emergency_ship fails
    const validFile = path.join(fx.repo.root, 'valid-em-receipt.json');
    fs.writeFileSync(validFile, JSON.stringify(emReceipt));
    expect(validateFile(validFile, 'ship-receipt')).toEqual([]);
    const invalidFile = path.join(fx.repo.root, 'invalid-em-receipt.json');
    fs.writeFileSync(invalidFile, JSON.stringify({ ...emReceipt, emergency_ship: { approval_id: idCap, post_merge_audit_required: false } }));
    expect(validateFile(invalidFile, 'ship-receipt').length).toBeGreaterThan(0);

    // Post-#5499 convergence stops & legacy unlocated '?::' stops fail closed in findOpenCriticalFindings
    const { file: roundsFile } = branchRoundsPath(fx.repo.work, fx.env, bCap);
    fs.mkdirSync(path.dirname(roundsFile), { recursive: true });
    fs.writeFileSync(roundsFile, JSON.stringify({
      schema_version: 1, branch: bCap, slug: 'acme/emergency-fixture', rounds: [],
      stops: [{ at: new Date().toISOString(), run: 'ship-conv-301', head: cap.head, tree: cap.tree, rounds: 3, cap: 4, unresolved_blockers: [], reason: 'stop_critical_defect: unresolved security bug' }],
    }));
    expect(findOpenCriticalFindings(fx.repo.work, cap.head, cap.base, fx.env, { branch: bCap }).length).toBeGreaterThan(0);
    fs.writeFileSync(roundsFile, JSON.stringify({
      schema_version: 1, branch: bCap, slug: 'acme/emergency-fixture', rounds: [],
      stops: [{ at: new Date().toISOString(), run: 'ship-unloc-301', head: cap.head, tree: cap.tree, rounds: 2, cap: 2, unresolved_blockers: ['?::'], reason: 'PR_ROUND_CAP' }],
    }));
    expect(findOpenCriticalFindings(fx.repo.work, cap.head, cap.base, fx.env, { branch: bCap }).length).toBeGreaterThan(0);

    // All-digit 12-hex SHA prefix in emergencyShipRowMeta never triggers pii.phone.e164
    const allDigitSha = '367120488513' + '1234567890'.repeat(2) + '12345678';
    const metaDigit = emergencyShipRowMeta({
      repo: REPO, pr: 301, head_sha: allDigitSha, tree_sha: allDigitSha, base_sha: allDigitSha,
      nonce: '1234567890abcdef1234567890abcdef', issued_at: '2026-12-16T00:00:00Z', expires_at: '2026-12-16T00:15:00Z',
      path_allowlist: ['src/p2-cap.ts'], max_lines: 10, skipped_gates: ['review_depth'], allow_skip_targeted_risk: false,
      revert_owner: 'owner-team', revert_sla_min: 15, post_merge_audit_required: true, post_merge_audit_sla_min: 30,
      owner_user_id: OWNER_ID, auth_channel: 'capy_native_approval', native_approval_key: 'card-301',
    }, 'S1 hotfix');
    expect(metaDigit.ask).toContain('at g367120488513');
    expect(scan(metaDigit.ask).findings.filter(f => f.severity === 'HIGH' || f.severity === 'MEDIUM')).toEqual([]);

    // Capy review #1: plan_record: require is NEVER bypassed by emergency landing without a READY note
    const fxPlan = setupFx({ policy: { ...POLICY, plan_record: 'require', min_gstack_version: PLAN_RECORD_KEY_VERSION } });
    const bPlan = 'fix/p2-plan-req';
    const pl = makePrBranch(fxPlan, '302', bPlan, { 'src/p2-pl.ts': 'export const pl = 1;\n', 'changelog.d/p2-pl.md': '- pl\n' });
    const recPl = mintApproval(fxPlan, { pr: '302', head: pl.head, tree: pl.tree, base: pl.base, branch: bPlan, paths: 'src/p2-pl.ts,changelog.d/p2-pl.md', skipGates: 'review_depth' });
    expect(recPl.status, recPl.err).toBe(0);
    const idPl = JSON.parse(recPl.out).added[0] as string;
    const bodyPl = path.join(fxPlan.repo.root, 'body-302.md');
    fs.writeFileSync(bodyPl, 'Plan required test.\n');
    expect(writeEmergencyReceipt(fxPlan, '302', idPl, bodyPl).status).toBe(0);
    fxPlan.writeShim(d => { d.prs['302'].body = fs.readFileSync(bodyPl, 'utf8'); });
    const landPl = landEmergency(fxPlan, '302', pl.head, idPl);
    expect(landPl.status).not.toBe(0);
    expect(landPl.err).toContain('PLAN_RECORD_MISSING');
    fxPlan.writeShim(d => { d.prs['302'].body = 'Plan: exempt: s1\n\n' + fs.readFileSync(bodyPl, 'utf8'); });
    const landPlOk = landEmergency(fxPlan, '302', pl.head, idPl);
    expect(landPlOk.status, landPlOk.err).toBe(0);
    expect(landPlOk.out).toContain('PLAN: exempt s1');

    // Capy review #2: emergencySafePush succeeds on fast-forward push and reaches git rejection on non-fast-forward
    const bPush = 'fix/p2-safe-push';
    fx.repo.git('checkout', '-q', '-b', bPush, 'origin/main');
    fs.mkdirSync(path.join(fx.repo.work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fx.repo.work, 'src/p2-push.ts'), 'export const p = 1;\n');
    fx.repo.git('add', 'src/p2-push.ts');
    fx.repo.git('commit', '-q', '-m', 'fast-forward push commit');
    const ffSha = fx.repo.git('rev-parse', 'HEAD');
    const ffPush = emergencySafePush(fx.repo.work, 'origin', bPush);
    expect(ffPush.ok, ffPush.ok ? '' : ffPush.message).toBe(true);
    expect(fx.repo.git('rev-parse', `origin/${bPush}`)).toBe(ffSha);
    // Diverge locally and confirm git itself rejects the non-fast-forward push
    fx.repo.git('commit', '-q', '--amend', '-m', 'diverged amended commit');
    const nffPush = emergencySafePush(fx.repo.work, 'origin', bPush);
    expect(nffPush.ok).toBe(false);
    if (!nffPush.ok) expect(nffPush.message).toContain('non-fast-forward or remote push rejected');

    // Newly landed gate/queue/convergence files are forbidden in emergency path allowlist
    for (const p of ['lib/review-convergence.ts', 'lib/pr-receipt-footer.ts', 'lib/pr-review-history.ts', 'lib/merge-queue/cli.ts', 'lib/merge-train/checks.ts', 'lib/no-stop.ts', 'lib/breaker.ts', 'bin/gstack-no-stop', 'bin/gstack-merge-queue']) {
      expect(isForbiddenEmergencyPath(p), p).toBe(true);
    }
  });

  test('Round-3 verification fixes: duplicate runs fence, ancestry/perm stop locks, bound resume, mirror symlink/FIFO containment, fail-closed test-only gate-diff, 1-hop forbidden paths, and strict push allowlist', () => {
    const fx = setupFx();
    const slug = branchRoundsPath(fx.repo.work, fx.env, 'main').slug;
    const fence = '```';

    // Fix 1: Live PR stop MUST block write even when --body already has a gstack-receipt-runs fence (no duplicate fence drop)
    const bDup = 'fix/r4-dup-runs';
    const dup = makePrBranch(fx, '401', bDup, { 'src/r4-dup.ts': 'export const d = 1;\n', 'changelog.d/r4-dup.md': '- dup\n' });
    const recDup = mintApproval(fx, { pr: '401', head: dup.head, tree: dup.tree, base: dup.base, branch: bDup, paths: 'src/r4-dup.ts,changelog.d/r4-dup.md', skipGates: 'review_depth' });
    expect(recDup.status, recDup.err).toBe(0);
    const idDup = JSON.parse(recDup.out).added[0] as string;
    const bodyDup = path.join(fx.repo.root, 'body-401.md');
    const localStarted = JSON.stringify({ head: dup.head, run: 'ship-local-401', status: 'started' });
    const liveStop = JSON.stringify({ head: dup.head, tree: dup.tree, run: 'ship-live-stop-401', mark: 'stop', review_loop: { passes: 2, blocking_found: 2, deferred: 0 } });
    fs.writeFileSync(bodyDup, 'Local runs.\n\n<!-- gstack:agent-notes -->\n' + fence + 'gstack-receipt-runs\n' + localStarted + '\n' + fence + '\n');
    fx.writeShim(d => {
      d.prs['401'].body = 'Live stop.\n\n<!-- gstack:agent-notes -->\n' + fence + 'gstack-receipt-runs\n' + liveStop + '\n' + fence + '\n';
    });
    const wrDup = writeEmergencyReceipt(fx, '401', idDup, bodyDup);
    expect(wrDup.status).not.toBe(0);
    expect(wrDup.err).toMatch(/EMERGENCY_OPEN_CRITICAL|RECEIPT_BLOCKER_OPEN/);

    // Fix 1b: Live prior non-stop runs are merged into ONE gstack-receipt-runs fence on write without erasing live runs
    const livePrior = JSON.stringify({ head: 'b'.repeat(40), mark: 'prior', rounds: 1, full: 1 });
    fx.writeShim(d => {
      d.prs['401'].body = 'Live prior.\n\n<!-- gstack:agent-notes -->\n' + fence + 'gstack-receipt-runs\n' + livePrior + '\n' + fence + '\n';
    });
    const wrDupOk = writeEmergencyReceipt(fx, '401', idDup, bodyDup);
    expect(wrDupOk.status, wrDupOk.err).toBe(0);
    const mergedBody = fs.readFileSync(bodyDup, 'utf8');
    expect(mergedBody.split(fence + 'gstack-receipt-runs').length - 1).toBe(1);
    expect(mergedBody).toContain(livePrior);
    expect(mergedBody).toContain(localStarted);

    // Fix 2a & 2b: Earlier clean review C1 NEVER clears later stop C2 after unreviewed C3 changes tree; non-ancestor clean never clears openByCommit;
    // permanent stops (explicit_human_stop / blocking_found=0 / short SHA / external_prior_hard_stop_locked) NEVER clear via clean review.
    const bAnc = 'fix/r4-ancestry';
    const c1 = makePrBranch(fx, '402', bAnc, { 'src/r4-anc.ts': 'export const v = 1;\n', 'changelog.d/r4-anc.md': '- c1\n' });
    fs.writeFileSync(path.join(fx.repo.work, 'src/r4-anc.ts'), 'export const v = 2;\n');
    fx.repo.git('add', 'src/r4-anc.ts');
    fx.repo.git('commit', '-q', '-m', 'c2 introduces bug');
    const c2 = fx.repo.git('rev-parse', 'HEAD');
    const c2Tree = fx.repo.git('rev-parse', 'HEAD^{tree}');
    fs.writeFileSync(path.join(fx.repo.work, 'src/r4-anc.ts'), 'export const v = 3;\n');
    fx.repo.git('add', 'src/r4-anc.ts');
    fx.repo.git('commit', '-q', '-m', 'c3 unreviewed commit');
    const c3 = fx.repo.git('rev-parse', 'HEAD');
    const c3Tree = fx.repo.git('rev-parse', 'HEAD^{tree}');
    const { reviewLog: ancLog, file: ancRounds } = branchRoundsPath(fx.repo.work, fx.env, bAnc);
    fs.mkdirSync(path.dirname(ancLog), { recursive: true });
    const cleanC1Row = JSON.stringify({
      skill: 'review', commit: c1.head, commit_full: c1.head, tree: c1.tree, wtree: c1.tree,
      status: 'clean', critical: 0, blocking_found: 0, issues_found: 0, findings: [],
      completed: true, converged: true, dirty: false,
      review_binding: { state: 'verified', start_wtree: c1.tree, end_wtree: c1.tree },
      timestamp: '2026-12-17T00:05:00Z',
    });
    fs.writeFileSync(ancLog, cleanC1Row + '\n');
    const stopC2Body = 'Stop at c2.\n\n<!-- gstack:agent-notes -->\n' + fence + 'gstack-receipt-runs\n'
      + JSON.stringify({ head: c2, tree: c2Tree, mark: 'stop', review_loop: { passes: 1, blocking_found: 2, deferred: 0 } })
      + '\n' + fence + '\n';
    expect(findOpenCriticalFindings(fx.repo.work, c3, c1.base, fx.env, { branch: bAnc, body: stopC2Body }).length).toBeGreaterThan(0);

    // Non-ancestor clean review logged AFTER a CRITICAL on C2 must NOT delete C2's CRITICAL from openByCommit
    fs.writeFileSync(ancLog, [
      JSON.stringify({ skill: 'review', commit: c2, status: 'issues_found', critical: 1, findings: [{ fingerprint: 'src/r4-anc.ts:1:crit', severity: 'CRITICAL', action: 'open' }] }),
      cleanC1Row,
    ].join('\n') + '\n');
    expect(findOpenCriticalFindings(fx.repo.work, c3, c1.base, fx.env, { branch: bAnc }).length).toBeGreaterThan(0);

    // Permanent stop lock with blocking_found=0 and short head SHA in PR body blocks even after verified clean full review at C3
    const cleanC3Row = JSON.stringify({
      skill: 'review', commit: c3, commit_full: c3, tree: c3Tree, wtree: c3Tree,
      status: 'clean', critical: 0, blocking_found: 0, issues_found: 0, findings: [],
      completed: true, converged: true, dirty: false,
      review_binding: { state: 'verified', start_wtree: c3Tree, end_wtree: c3Tree },
      timestamp: '2026-12-17T00:10:00Z',
    });
    fs.writeFileSync(ancLog, cleanC3Row + '\n');
    const permBodyShort = 'Human stop.\n\n<!-- gstack:agent-notes -->\n' + fence + 'gstack-receipt-runs\n'
      + JSON.stringify({ head: c2.slice(0, 12), mark: 'stop', explicit_human_stop: true, reason: 'stop_critical_defect', review_loop: { passes: 1, blocking_found: 0, deferred: 0 } })
      + '\n' + fence + '\n';
    expect(findOpenCriticalFindings(fx.repo.work, c3, c1.base, fx.env, { branch: bAnc, body: permBodyShort }).length).toBeGreaterThan(0);

    // external_prior_hard_stop_locked and permanent stop in rounds ledger stay blocked even after clean review at C3
    fs.mkdirSync(path.dirname(ancRounds), { recursive: true });
    fs.writeFileSync(ancRounds, JSON.stringify({
      v: 1, branch: bAnc, slug, updated_at: new Date().toISOString(), rounds: [], stops: [], external_prior_hard_stop_locked: true,
    }));
    expect(findOpenCriticalFindings(fx.repo.work, c3, c1.base, fx.env, { branch: bAnc }).length).toBeGreaterThan(0);
    fs.writeFileSync(ancRounds, JSON.stringify({
      v: 1, branch: bAnc, slug, updated_at: new Date().toISOString(), rounds: [],
      stops: [{ at: '2026-12-17T00:01:00Z', head: c2, tree: c2Tree, rounds: 2, cap: 2, reason: 'stop_churning', unresolved_blockers: [], source: 'stop' }],
    }));
    expect(findOpenCriticalFindings(fx.repo.work, c3, c1.base, fx.env, { branch: bAnc }).length).toBeGreaterThan(0);
    fs.rmSync(ancRounds, { force: true });
    fs.rmSync(ancLog, { force: true });

    // Fix 4: verifyResumedEmergencyBlock enforces exact pr/head/repo binding and accepts reordered JSON keys
    const bRes = 'fix/r4-resume-bind';
    const rs = makePrBranch(fx, '403', bRes, { 'src/r4-rs.ts': 'export const r = 1;\n', 'changelog.d/r4-rs.md': '- rs\n' });
    const recRs = mintApproval(fx, { pr: '403', head: rs.head, tree: rs.tree, base: rs.base, branch: bRes, paths: 'src/r4-rs.ts,changelog.d/r4-rs.md', skipGates: 'review_depth' });
    expect(recRs.status, recRs.err).toBe(0);
    const idRs = JSON.parse(recRs.out).added[0] as string;
    const bodyRs = path.join(fx.repo.root, 'body-403.md');
    fs.writeFileSync(bodyRs, 'Resume bind.\n');
    expect(writeEmergencyReceipt(fx, '403', idRs, bodyRs).status).toBe(0);
    const recBlockRs = (extractReceipt(fs.readFileSync(bodyRs, 'utf8')).receipt as any).emergency_ship;
    const reorderedBlock = Object.fromEntries(Object.entries(recBlockRs).reverse()) as any;
    expect(verifyResumedEmergencyBlock(fx.repo.work, fx.env, reorderedBlock, bRes, { pr: 403, head: rs.head, repo: REPO })).not.toBeNull();
    expect(verifyResumedEmergencyBlock(fx.repo.work, fx.env, recBlockRs, bRes, { pr: 999, head: rs.head, repo: REPO })).toBeNull();
    expect(verifyResumedEmergencyBlock(fx.repo.work, fx.env, recBlockRs, bRes, { pr: 403, head: 'f'.repeat(40), repo: REPO })).toBeNull();
    expect(verifyResumedEmergencyBlock(fx.repo.work, fx.env, recBlockRs, bRes, { pr: 403, head: rs.head, repo: 'other/repo' })).toBeNull();

    // Fix 5: Shared-mirror parent-directory symlink escape is blocked for BOTH audit and nonce writes
    const mirrorBase = path.join(fx.repo.root, 'shared-mirror-escape');
    const outsideDir = path.join(fx.repo.root, 'outside-target');
    fs.mkdirSync(path.join(mirrorBase, slug), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(mirrorBase, slug, 'emergency-ship-audit'));
    fs.symlinkSync(outsideDir, path.join(mirrorBase, slug, 'emergency-ship-nonces'));
    const envMir = { ...fx.env, GSTACK_APPROVALS_DIR: mirrorBase };
    const audEsc = appendEmergencyAudit(fx.repo.work, envMir, 'landed', recBlockRs, { branch: bRes });
    expect(audEsc.ok).toBe(false);
    const fakePin: EmergencyShipPin = {
      ...recBlockRs, nonce: 'a'.repeat(40), issued_at: new Date().toISOString(),
      path_allowlist: ['src/r4-rs.ts'], max_lines: 10, owner_user_id: OWNER_ID,
      auth_channel: 'capy_native_approval', native_approval_key: 'card-403',
    };
    const nonceEsc = consumeEmergencyNonce(fx.repo.work, envMir, idRs, fakePin, bRes);
    expect(nonceEsc.ok).toBe(false);
    fs.rmSync(path.join(mirrorBase, slug, 'emergency-ship-audit'), { force: true });
    fs.mkdirSync(path.join(mirrorBase, slug, 'emergency-ship-audit', 'audit.jsonl'), { recursive: true });
    expect(appendEmergencyAudit(fx.repo.work, envMir, 'landed', recBlockRs, { branch: bRes }).ok).toBe(false);

    // Fix 6: Fail-closed targeted review on test-only emergency PR when gstack-gate-diff fails
    const bTst = 'fix/r4-test-only';
    const tst = makePrBranch(fx, '404', bTst, { 'test/r4-only.test.ts': 'test.skip("x", () => {});\n', 'changelog.d/r4-tst.md': '- tst\n' });
    const recTst = mintApproval(fx, { pr: '404', head: tst.head, tree: tst.tree, base: tst.base, branch: bTst, paths: 'test/r4-only.test.ts,changelog.d/r4-tst.md', skipGates: 'review_depth' });
    expect(recTst.status, recTst.err).toBe(0);
    const idTst = JSON.parse(recTst.out).added[0] as string;
    const receiptNoDepth = renderReceiptBlock({
      schema_version: 1, pr: 404, head: tst.head, head_tree: tst.tree, base: 'main',
      emergency_ship: {
        approval_id: idTst, repo: REPO, pr: 404, head_sha: tst.head, tree_sha: tst.tree, base_sha: tst.base,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(), skipped_gates: ['review_depth'],
        allow_skip_targeted_risk: false, revert_owner: 'owner-team', revert_sla_min: 15,
        post_merge_audit_required: true, post_merge_audit_sla_min: 30, sha256_digest: 'sha256:' + '0'.repeat(64),
      },
    } as any);
    const brokenBinEnv = { ...fx.env, PATH: '/nonexistent-bin-only' };
    const boundFail = bindShippedReceipt(fx.repo.work, 'origin/main', 'Test-only.\n\n' + receiptNoDepth, '404', [tst.head], false, {
      acceptEmergencyApproval: idTst, branch: bTst, repo: REPO, env: brokenBinEnv,
    });
    expect(boundFail.ok).toBe(false);
    if (!boundFail.ok) expect(boundFail.message).toContain('EMERGENCY_TARGETED_REQUIRED');

    // Fix 7: Missing 1-hop ship/receipt/security/redaction files + mixed-case isGatePath paths are forbidden
    for (const p of [
      'lib/agent-notes.ts', 'lib/security-findings.ts', 'lib/script-invocation.ts', 'lib/run-manifest.ts',
      'lib/outside-voice-record.ts', 'lib/release-stamp.ts', 'lib/restamp.ts', 'lib/autoplan-checkpoint.ts',
      'lib/test-lane-exception.ts', 'lib/docs-audit-read.ts', 'lib/approval-classes.ts', 'lib/bun-isolation.ts',
      'lib/result-codes-pregate.ts', 'bin/gstack-ship-policy', 'bin/gstack-ship-release', 'bin/gstack-ship-run',
      'bin/gstack-diff-scope', 'bin/gstack-redact', 'bin/gstack-redact-prepush', 'Lib/default-base.ts', 'LIB/REVIEW-DEPTH.TS',
    ]) {
      expect(isForbiddenEmergencyPath(p), p).toBe(true);
    }

    // Fix 8: validateEmergencyPushArgs strict allowlist rejects bypass flags & abbreviations
    for (const bad of [
      ['push', '--branches', 'origin'],
      ['push', '--follow-tags', 'origin', 'fix/a'],
      ['push', '--no-verify', 'origin', 'fix/a'],
      ['push', '--repo=origin', 'fix/a'],
      ['push', '-c', 'core.sshCommand=evil', 'origin', 'fix/a'],
      ['push', '--del', 'origin', 'main'],
      ['push', '--mir', 'origin'],
      ['push', '--pru', 'origin'],
      ['push', '--al', 'origin'],
      ['push', '--ta', 'origin'],
      ['push', '--ex=evil', 'origin', 'fix/a'],
      ['push', '--rece=evil', 'origin', 'fix/a'],
      ['push', 'origin', 'refs/heads/a:refs/heads/b'],
      ['push', 'origin', ':refs/heads/main'],
      ['push', '-u', '--', 'origin', 'fix/a', 'extra'],
    ]) {
      expect(validateEmergencyPushArgs(bad).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(validateEmergencyPushArgs(['push', '-u', '--', 'origin', 'refs/heads/fix/a:refs/heads/fix/a']).ok).toBe(true);
    expect(validateEmergencyPushArgs(['push', '-u', 'origin', 'fix/a']).ok).toBe(true);
    expect(validateEmergencyPushArgs(['push', 'origin', 'fix/a']).ok).toBe(true);
  });

  test('Round-4 subtraction fixes: authoritative convergence finding state, fail-closed reviewLog/findings_sha256, legacy receipt mergeRunsInBody, unconditional gateTaggedAtHead + local review binding, and read-only verifyPin refusal', () => {
    const fx = setupFx();
    const fence = '```';

    // 1. Legacy top-of-body gstack-ship-receipt (no agent-notes): mergeRunsInBody after placeReceipt preserves local prior, demoted receipt, AND live PR runs
    const bLeg = 'fix/r5-legacy-runs';
    const leg = makePrBranch(fx, '501', bLeg, { 'src/r5-leg.ts': 'export const l = 1;\n', 'changelog.d/r5-leg.md': '- leg\n' });
    const recLeg = mintApproval(fx, { pr: '501', head: leg.head, tree: leg.tree, base: leg.base, branch: bLeg, paths: 'src/r5-leg.ts,changelog.d/r5-leg.md', skipGates: 'review_depth' });
    expect(recLeg.status, recLeg.err).toBe(0);
    const idLeg = JSON.parse(recLeg.out).added[0] as string;
    const bodyLeg = path.join(fx.repo.root, 'body-501.md');
    const priorLocal = JSON.stringify({ head: 'c'.repeat(40), mark: 'prior', rounds: 1, full: 1 });
    const livePrior = JSON.stringify({ head: 'd'.repeat(40), mark: 'prior', rounds: 1, full: 1 });
    const legacyTop = renderReceiptBlock({ schema_version: 1, pr: 501, head: 'e'.repeat(40), base: 'main', run: 'ship-legacy-old' } as any);
    fs.writeFileSync(bodyLeg, legacyTop + '\n' + fence + 'gstack-receipt-runs\n' + priorLocal + '\n' + fence + '\n\nLegacy body text.\n');
    fx.writeShim(d => { d.prs['501'].body = 'Live.\n\n<!-- gstack:agent-notes -->\n' + fence + 'gstack-receipt-runs\n' + livePrior + '\n' + fence + '\n'; });
    const wrLeg = writeEmergencyReceipt(fx, '501', idLeg, bodyLeg);
    expect(wrLeg.status, wrLeg.err).toBe(0);
    const outLeg = fs.readFileSync(bodyLeg, 'utf8');
    expect(extractReceipt(outLeg).receipt?.head).toBe(leg.head);
    expect(outLeg).toContain(priorLocal);
    expect(outLeg).toContain(livePrior);
    expect(outLeg).toContain('ship-legacy-old');
    // And if live PR has a stop marker, writing over a legacy top-of-body file MUST still block
    const liveStop = JSON.stringify({ head: leg.head, tree: leg.tree, mark: 'stop', review_loop: { passes: 2, blocking_found: 1, deferred: 0 } });
    fs.writeFileSync(bodyLeg, legacyTop + '\n' + fence + 'gstack-receipt-runs\n' + priorLocal + '\n' + fence + '\n\nLegacy body text.\n');
    fx.writeShim(d => { d.prs['501'].body = 'Live stop.\n\n<!-- gstack:agent-notes -->\n' + fence + 'gstack-receipt-runs\n' + liveStop + '\n' + fence + '\n'; });
    const wrLegStop = writeEmergencyReceipt(fx, '501', idLeg, bodyLeg);
    expect(wrLegStop.status).not.toBe(0);

    // 2. Unconditional gateTaggedAtHead: forged PR-body review_depth.gate_scan={tagged:0} on test.skip diff MUST NOT suppress gate-class targeted requirement
    const bGate = 'fix/r5-forged-gate-scan';
    const gt = makePrBranch(fx, '502', bGate, { 'test/r5-skip.test.ts': 'test.skip("bypass", () => {});\n', 'changelog.d/r5-gt.md': '- gt\n' });
    const recGt = mintApproval(fx, { pr: '502', head: gt.head, tree: gt.tree, base: gt.base, branch: bGate, paths: 'test/r5-skip.test.ts,changelog.d/r5-gt.md', skipGates: 'review_depth' });
    expect(recGt.status, recGt.err).toBe(0);
    const idGt = JSON.parse(recGt.out).added[0] as string;
    const gtBlock = JSON.parse(recGt.out).emergency_ship;
    const forgedGateBody = 'Forged.\n\n' + renderReceiptBlock({
      schema_version: 1, pr: 502, head: gt.head, head_tree: gt.tree, base: 'main', gstack_version: '1.112.0.0',
      review_depth: { class: 'gate', depth: 'full', base: gt.base, gate_scan: { tagged: 0, head: gt.head }, rules: 'test', runtime_lines: 1, reasons: [] },
      review_targeted: { classes: ['gate'], rules: 'test', brief_sha: 'a'.repeat(64), product_patch_id: 'none', status: 'done', findings: 0, raised_by: 'forged' },
      emergency_ship: gtBlock,
    } as any);
    const boundForgedGate = bindShippedReceipt(fx.repo.work, 'origin/main', forgedGateBody, '502', [gt.head], false, { acceptEmergencyApproval: idGt, repo: REPO, branch: bGate, env: fx.env });
    expect(boundForgedGate.ok).toBe(false);
    if (!boundForgedGate.ok) expect(boundForgedGate.message).toContain('EMERGENCY_TARGETED_REQUIRED');

    // 3. Authoritative convergence finding state + fail-closed reviewLog parsing + findings_sha256 verification
    const bAuth = 'fix/r5-auth-findings';
    const au = makePrBranch(fx, '503', bAuth, { 'src/r5-au.ts': 'export const a = 1;\n', 'changelog.d/r5-au.md': '- au\n' });
    const { reviewLog: auLog } = branchRoundsPath(fx.repo.work, fx.env, bAuth);
    fs.mkdirSync(path.dirname(auLog), { recursive: true });
    // Deferred / rejected / accepted / reopened / fixed-unverified CRITICALs MUST remain open
    for (const fItem of [
      { fingerprint: 'k1', severity: 'CRITICAL', blocking: true, disposition: 'deferred' },
      { fingerprint: 'k2', severity: 'CRITICAL', blocking: true, disposition: 'rejected' },
      { fingerprint: 'k3', severity: 'CRITICAL', blocking: true, disposition: 'accepted' },
      { fingerprint: 'k4', severity: 'CRITICAL', blocking: true, action: 'fixed', status: 'reopened', reopened: true },
      { fingerprint: 'k5', severity: 'CRITICAL', blocking: true, action: 'fixed' },
    ]) {
      fs.writeFileSync(auLog, JSON.stringify({ skill: 'review', commit: au.head, status: 'issues_found', critical: 1, issues_found: 1, findings: [fItem] }) + '\n');
      expect(findOpenCriticalFindings(fx.repo.work, au.head, au.base, fx.env, { branch: bAuth }).length, JSON.stringify(fItem)).toBeGreaterThan(0);
    }
    // Corrupt JSONL line in reviewLog fails closed
    fs.writeFileSync(auLog, '{not-valid-json\n');
    expect(findOpenCriticalFindings(fx.repo.work, au.head, au.base, fx.env, { branch: bAuth }).length).toBeGreaterThan(0);
    // Unresolvable short commit SHA in reviewLog fails closed (never silently skipped)
    fs.writeFileSync(auLog, JSON.stringify({ skill: 'review', commit: 'deadbee', status: 'issues_found', critical: 1, issues_found: 1, findings: [{ fingerprint: 'short-k', severity: 'CRITICAL', blocking: true, action: 'open' }] }) + '\n');
    expect(findOpenCriticalFindings(fx.repo.work, au.head, au.base, fx.env, { branch: bAuth }).length).toBeGreaterThan(0);
    // Non-numeric findings_fixed fails closed
    fs.writeFileSync(auLog, JSON.stringify({ skill: 'review', commit: au.head, status: 'issues_found', findings: 2, findings_fixed: 'NaN' }) + '\n');
    expect(findOpenCriticalFindings(fx.repo.work, au.head, au.base, fx.env, { branch: bAuth }).length).toBeGreaterThan(0);
    // Derived findings_file with tampered findings_sha256 (HIGH blocking:true -> blocking:false) fails closed
    const derivedFile = path.join(fx.stateRoot, 'r5-derived.jsonl');
    fs.writeFileSync(derivedFile, JSON.stringify({ fingerprint: 'hi1', severity: 'HIGH', blocking: false, action: 'open' }) + '\n');
    fs.writeFileSync(auLog, JSON.stringify({
      skill: 'review', commit: au.head, status: 'issues_open', status_source: 'derived',
      findings_total: 1, findings_open: 1, critical_gaps: 0, findings_file: derivedFile, findings_sha256: '0'.repeat(64),
    }) + '\n');
    expect(findOpenCriticalFindings(fx.repo.work, au.head, au.base, fx.env, { branch: bAuth }).length).toBeGreaterThan(0);
    fs.rmSync(auLog, { force: true });
  });
});
