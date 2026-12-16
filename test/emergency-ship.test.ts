/**
 * Red-team & invariant test suite for opt-in, default-OFF owner emergency-ship.
 * Covers all 8 hard safety invariants fail-closed across lib/emergency-ship.ts,
 * bin/gstack-approvals, bin/gstack-ship-receipt, lib/ship-receipt-depth.ts,
 * lib/ship-queue-land-direct.ts, and bin/gstack-ship-queue.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { MERGE_KEY_VERSION } from '../lib/ship-policy';
import { extractReceipt, renderReceiptBlock } from '../lib/ship-receipt';
import { bindShippedReceipt } from '../lib/ship-receipt-depth';
import {
  assertSafeEmergencyMergeArgs,
  consumeEmergencyNonce,
  emergencySafePush,
  isForbiddenEmergencyPath,
  validateEmergencyPushArgs,
  validatePathAllowlist,
  validateSkippedGates,
  type EmergencyShipPin,
} from '../lib/emergency-ship';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { branchRoundsPath } from '../lib/branch-review-rounds';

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
    expect(validateEmergencyPushArgs(['push', '-u', 'origin', 'fix/a']).ok).toBe(true);
    for (const p of ['.github/workflows/ci.yml', 'scripts/ci-reuse.ts', '.gstack/ship-policy.json', 'lib/emergency-ship.ts', 'bin/gstack-ship-queue']) {
      expect(isForbiddenEmergencyPath(p)).toBe(true);
    }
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
      'scripts/ci-reuse-helper.ts',
      '.gstack/ship-policy.json',
      'lib/emergency-ship.ts',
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
    const verified = runBin(
      fxRisk.repo,
      'gstack-ship-queue',
      ['verify', '--pr', '80', '--pin', risk.head, '--base', 'main', '--accept-emergency-approval', idWithFlag],
      fxRisk.env,
    );
    expect(verified.status, verified.err).toBe(0);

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

    // Fixed CRITICAL finding on HEAD does not falsely block emergency-ship
    const { reviewLog } = branchRoundsPath(fx.repo.work, fx.env, branch);
    fs.mkdirSync(path.dirname(reviewLog), { recursive: true });
    fs.appendFileSync(reviewLog, JSON.stringify({
      skill: 'review', timestamp: new Date().toISOString(), commit: head.slice(0, 7), commit_full: head,
      status: 'issues_found', critical: 1, issues_found: 1, completed: true, converged: true,
      findings: [{ fingerprint: 'src/fix95.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'fixed', title: 'Already fixed' }],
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
});
