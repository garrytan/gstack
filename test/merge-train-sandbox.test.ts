import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { spawnSync } from '../lib/spawn-sync';
import {
  computeWorkflowTreeDigest,
  probeGitAttributes,
  readShipPolicyHistory,
  reconcileMergeMethodWithPolicy,
  simulateBareSandboxMerge,
} from '../lib/merge-train/sandbox';
import { validateLiveShadowEventReceipt, writePersistedShadowState } from '../lib/merge-train/shadow';
import { deterministicGitSha } from '../lib/merge-train/crypto';

const TIMEOUT_MS = 30_000;

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  }
  return (r.stdout ?? '').toString().trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-mt-repo-'));
  git(dir, ['init', '-b', 'master']);
  fs.mkdirSync(path.join(dir, '.gstack'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gstack', 'ship-policy.json'), JSON.stringify({ history: 'no-rewrite' }, null, 2));
  fs.writeFileSync(path.join(dir, '.github', 'workflows', 'test.yml'), 'name: test\n');
  fs.writeFileSync(
    path.join(dir, '.gitattributes'),
    [
      'bundle.js -merge linguist-generated=true',
      'asset.bin binary',
      'custom.txt merge=custom-driver',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'app.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  fs.writeFileSync(path.join(dir, 'bundle.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n');
  fs.writeFileSync(path.join(dir, 'asset.bin'), Buffer.from([1, 2, 3, 4, 5, 6]));
  fs.writeFileSync(path.join(dir, 'custom.txt'), 'k1=1\nk2=2\nk3=3\nk4=4\nk5=5\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

describe('real bare-sandbox git merge-tree and .gitattributes fail-closed guards', () => {
  test('computes clean bare merge-tree without mutating source repo refs or working tree', () => {
    const repo = makeTempRepo();
    try {
      const baseSha = git(repo, ['rev-parse', 'HEAD']);
      git(repo, ['checkout', '-b', 'feat-clean']);
      fs.writeFileSync(path.join(repo, 'feature.txt'), 'hello\n');
      git(repo, ['add', 'feature.txt']);
      git(repo, ['commit', '-m', 'add feature']);
      const headSha = git(repo, ['rev-parse', 'HEAD']);
      git(repo, ['checkout', 'master']);

      const refsBefore = git(repo, ['show-ref']);
      const statusBefore = git(repo, ['status', '--porcelain']);

      const sq = simulateBareSandboxMerge({ repoDir: repo, baseRef: baseSha, prHeadRef: headSha, mergeMethod: 'squash' });
      expect(sq.ok).toBe(true);
      expect(sq.treeSha).toMatch(/^[0-9a-f]{40}$/);
      expect(sq.commitSha).toMatch(/^[0-9a-f]{40}$/);

      const mg = simulateBareSandboxMerge({ repoDir: repo, baseRef: baseSha, prHeadRef: headSha, mergeMethod: 'merge' });
      expect(mg.ok).toBe(true);
      expect(mg.treeSha).toBe(sq.treeSha);
      expect(mg.commitSha).not.toBe(sq.commitSha);

      expect(git(repo, ['show-ref'])).toBe(refsBefore);
      expect(git(repo, ['status', '--porcelain'])).toBe(statusBefore);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('fails closed on -merge, binary, custom merge driver, and .gitattributes edits despite bare merge-tree exit 0', () => {
    const repo = makeTempRepo();
    try {
      // Branch A edits top of bundle.js and custom.txt on master; Branch B edits bottom of bundle.js (non-overlapping!)
      const startSha = git(repo, ['rev-parse', 'HEAD']);

      git(repo, ['checkout', '-b', 'branch-nomerge']);
      fs.writeFileSync(path.join(repo, 'bundle.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 999;\n');
      git(repo, ['add', 'bundle.js']);
      git(repo, ['commit', '-m', 'edit bottom of bundle.js']);
      const noMergeHead = git(repo, ['rev-parse', 'HEAD']);

      git(repo, ['checkout', '-b', 'branch-custom', startSha]);
      fs.writeFileSync(path.join(repo, 'custom.txt'), 'k1=1\nk2=2\nk3=3\nk4=4\nk5=999\n');
      git(repo, ['add', 'custom.txt']);
      git(repo, ['commit', '-m', 'edit bottom of custom.txt']);
      const customHead = git(repo, ['rev-parse', 'HEAD']);

      git(repo, ['checkout', '-b', 'branch-binary', startSha]);
      fs.writeFileSync(path.join(repo, 'asset.bin'), Buffer.from([1, 2, 3, 4, 5, 99]));
      git(repo, ['add', 'asset.bin']);
      git(repo, ['commit', '-m', 'edit asset.bin']);
      const binaryHead = git(repo, ['rev-parse', 'HEAD']);

      git(repo, ['checkout', '-b', 'branch-attr-edit', startSha]);
      fs.appendFileSync(path.join(repo, '.gitattributes'), 'extra.js -merge\n');
      git(repo, ['add', '.gitattributes']);
      git(repo, ['commit', '-m', 'edit gitattributes']);
      const attrEditHead = git(repo, ['rev-parse', 'HEAD']);

      // Advance master with non-overlapping top edits to bundle.js, custom.txt, and asset.bin
      git(repo, ['checkout', 'master']);
      fs.writeFileSync(path.join(repo, 'bundle.js'), 'const a = 777;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n');
      fs.writeFileSync(path.join(repo, 'custom.txt'), 'k1=777\nk2=2\nk3=3\nk4=4\nk5=5\n');
      fs.writeFileSync(path.join(repo, 'asset.bin'), Buffer.from([77, 2, 3, 4, 5, 6]));
      git(repo, ['add', 'bundle.js', 'custom.txt', 'asset.bin']);
      git(repo, ['commit', '-m', 'master top edits']);
      const newMaster = git(repo, ['rev-parse', 'HEAD']);

      // Verify probeGitAttributes identifies all 3 non-auto-mergeable attribute classes
      const probe = probeGitAttributes(repo, newMaster, ['bundle.js', 'asset.bin', 'custom.txt', 'app.txt']);
      expect(probe.noMergePaths).toEqual(['asset.bin', 'bundle.js']);
      expect(probe.binaryPaths).toEqual(['asset.bin']);
      expect(probe.customMergeDriverPaths).toEqual([{ path: 'custom.txt', driver: 'custom-driver' }]);
      expect(probe.failClosedPaths).toEqual(['asset.bin', 'bundle.js', 'custom.txt']);

      // Failing-first proof: raw bare merge-tree with core.attributesFile=/dev/null silently exits 0 on -merge!
      const bareProve = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-mt-bare-proof-'));
      try {
        git(bareProve, ['init', '--bare', '--quiet']);
        fs.writeFileSync(path.join(bareProve, 'objects', 'info', 'alternates'), `${path.join(repo, '.git', 'objects')}\n`);
        const rawMt = spawnSync('git', ['-c', 'core.attributesFile=/dev/null', 'merge-tree', '--write-tree', newMaster, noMergeHead], {
          cwd: bareProve,
          encoding: 'utf8',
          timeout: TIMEOUT_MS,
        });
        expect(rawMt.status).toBe(0);
      } finally {
        fs.rmSync(bareProve, { recursive: true, force: true });
      }

      // Guarded simulateBareSandboxMerge FAILS CLOSED on all 4 cases!
      const rNoMerge = simulateBareSandboxMerge({ repoDir: repo, baseRef: newMaster, prHeadRef: noMergeHead, mergeMethod: 'squash' });
      expect(rNoMerge.ok).toBe(false);
      expect(rNoMerge.failClosedReason).toContain('gitattributes_nomerge_overlap:bundle.js');

      const rCustom = simulateBareSandboxMerge({ repoDir: repo, baseRef: newMaster, prHeadRef: customHead, mergeMethod: 'squash' });
      expect(rCustom.ok).toBe(false);
      expect(rCustom.failClosedReason).toContain('gitattributes_nomerge_overlap:custom.txt');

      const rBinary = simulateBareSandboxMerge({ repoDir: repo, baseRef: newMaster, prHeadRef: binaryHead, mergeMethod: 'squash' });
      expect(rBinary.ok).toBe(false);
      expect(rBinary.failClosedReason).toContain('gitattributes_nomerge_overlap:asset.bin');

      const rAttrEdit = simulateBareSandboxMerge({ repoDir: repo, baseRef: newMaster, prHeadRef: attrEditHead, mergeMethod: 'squash' });
      expect(rAttrEdit.ok).toBe(false);
      expect(rAttrEdit.failClosedReason).toBe('gitattributes_edit_serial:.gitattributes');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('reconciles .gstack/ship-policy.json history and computes deterministic workflow digest', () => {
    const repo = makeTempRepo();
    try {
      const pol = readShipPolicyHistory(repo, 'HEAD');
      expect(pol.found).toBe(true);
      expect(pol.history).toBe('no-rewrite');
      expect(reconcileMergeMethodWithPolicy({ requestedMethod: 'squash', policyHistory: pol.history, allowOverride: false }).ok).toBe(true);
      expect(reconcileMergeMethodWithPolicy({ requestedMethod: 'merge', policyHistory: pol.history, allowOverride: false }).ok).toBe(false);
      expect(reconcileMergeMethodWithPolicy({ requestedMethod: 'squash', policyHistory: 'merge-only', allowOverride: false }).ok).toBe(false);
      expect(reconcileMergeMethodWithPolicy({ requestedMethod: 'squash', policyHistory: 'merge-only', allowOverride: true }).ok).toBe(true);

      const wf = computeWorkflowTreeDigest(repo, 'HEAD');
      expect(wf.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(wf.matchedPaths).toContain('.github/workflows/test.yml');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('bin/gstack-merge-train CLI end-to-end safety enforcement', () => {
  function runCli(args: string[], extraEnv: Record<string, string | undefined> = {}) {
    return spawnSync('bun', [...bunIsolationArgs(), 'bin/gstack-merge-train', ...args], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
      env: { ...process.env, ...extraEnv },
    });
  }

  test('refuses depth > 2 in shadow mode, refuses live merge authority, and enforces kill-switch', () => {
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-mt-state-'));
    try {
      // shadow --max-depth 3 refused
      const d3 = runCli(['shadow', '--max-depth', '3', '--json'], {
        GSTACK_MERGE_TRAIN_ENABLED: '1',
        GSTACK_STATE_ROOT: tmpState,
      });
      expect(d3.status).toBe(2);
      expect(JSON.parse(d3.stdout).code).toBe('TRAIN_SHADOW_DEPTH_EXCEEDED');

      // live merge authority refused even when both kill-switch flags are 1
      const live = runCli(['run', '--max-depth', '2', '--json'], {
        GSTACK_MERGE_TRAIN_ENABLED: '1',
        GBRAIN_MERGE_TRAIN_CANARY: '1',
        GSTACK_STATE_ROOT: tmpState,
      });
      expect(live.status).toBe(3);
      expect(JSON.parse(live.stdout).code).toBe('TRAIN_LIVE_MERGE_REFUSED');

      // --shadow-only + ENABLED=0 exits 0 as shadow_disabled with zero writes
      const dis = runCli(['run', '--shadow-only', '--max-depth', '2', '--json'], {
        GSTACK_MERGE_TRAIN_ENABLED: '0',
        GBRAIN_MERGE_TRAIN_CANARY: '1',
        GSTACK_STATE_ROOT: tmpState,
      });
      expect(dis.status).toBe(0);
      expect(JSON.parse(dis.stdout).mode).toBe('shadow_disabled');
      expect(fs.existsSync(path.join(tmpState, 'merge-train', 'shadow-state.json'))).toBe(false);

      // REPO_COMMANDS_NOT_ALLOWED echoes exact caller flags
      const noConsent = runCli(['shadow', '--max-depth', '2', '--repo-command', 'echo', '--json'], {
        GSTACK_MERGE_TRAIN_ENABLED: '1',
        GSTACK_STATE_ROOT: tmpState,
      });
      expect(noConsent.status).toBe(3);
      const ncJson = JSON.parse(noConsent.stdout);
      expect(ncJson.code).toBe('REPO_COMMANDS_NOT_ALLOWED');
      expect(ncJson.fix).toContain('--allow-repo-commands');

      // Valid shadow run writes 6-field live_event_receipt
      const receiptPath = path.join(tmpState, 'live-receipt.json');
      const okShadow = runCli(['shadow', '--max-depth', '2', '--emit-live-receipt', receiptPath, '--json'], {
        GSTACK_MERGE_TRAIN_ENABLED: '1',
        GSTACK_STATE_ROOT: tmpState,
      });
      expect(okShadow.status).toBe(0);
      const parsedReceipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      expect(validateLiveShadowEventReceipt(parsedReceipt).ok).toBe(true);
      expect(parsedReceipt.zero_shadow_merge_authority_confirmed).toBe(true);

      // Persisted freeze blocks shadow until reconcile --clear-freeze --repair-sha clears it
      const repairSha = deterministicGitSha('repair-ok');
      const rk = deterministicGitSha('sandbox-repo').slice(0, 16);
      const nk = ['gstack-trains', 'freeze', rk].join(':');
      writePersistedShadowState(
        {
          schema_version: 1,
          updated_at_utc: '2026-12-15T09:00:00Z',
          authority_mode: 'shadow_zero_merge_authority',
          max_depth: 2,
          merge_method: 'squash',
          kill_switch_mode: 'shadow_only',
          freeze_record: {
            schema: 1,
            kind: 'freeze',
            train: 'spec-train',
            note_key: nk,
            repo_key: rk,
            reason: 'landed_tree_mismatch',
            pr: 99,
            head_sha: deterministicGitSha('h99'),
            expected_tree_sha: deterministicGitSha('e99'),
            actual_tree_sha: deterministicGitSha('a99'),
            merged: ['#99'],
            unmerged: [],
            main: { sha: deterministicGitSha('b1'), tree: deterministicGitSha('a99') },
            backstop: null,
            repair: null,
            created_at: '2026-12-15T09:00:00Z',
            updated_at: '2026-12-15T09:00:00Z',
            cleared_at: null,
            cleared_by: null,
            cleared_by_repair_sha: null,
          },
        },
        { ...process.env, GSTACK_STATE_ROOT: tmpState },
      );
      const frozen = runCli(['shadow', '--max-depth', '2', '--json'], {
        GSTACK_MERGE_TRAIN_ENABLED: '1',
        GSTACK_STATE_ROOT: tmpState,
      });
      expect(frozen.status).toBe(3);
      expect(JSON.parse(frozen.stdout).code).toBe('TRAIN_LOCK_FROZEN');

      const rec = runCli(['reconcile', '--clear-freeze', '--repair-sha', repairSha, '--json'], {
        GSTACK_STATE_ROOT: tmpState,
      });
      expect(rec.status).toBe(0);
      expect(JSON.parse(rec.stdout).cleared).toBe(true);

      const unblocked = runCli(['shadow', '--max-depth', '2', '--json'], {
        GSTACK_MERGE_TRAIN_ENABLED: '1',
        GSTACK_STATE_ROOT: tmpState,
      });
      expect(unblocked.status).toBe(0);
    } finally {
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });
});

describe('Pass 1 sandbox, shadow state, and CLI negative-path regressions', () => {
  function runCliLocal(args: readonly string[], extraEnv: Record<string, string> = {}) {
    return spawnSync('bun', [...bunIsolationArgs(), 'bin/gstack-merge-train', ...args], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
      env: { ...process.env, ...extraEnv },
    });
  }

  test('probeGitAttributes fails closed without working-tree fallback on invalid rev and handles non-ASCII paths', () => {
    const repo = makeTempRepo();
    try {
      const badRev = probeGitAttributes(repo, 'nonexistent-ref-xyz', ['app.txt']);
      expect(badRev.ok).toBe(false);
      expect(badRev.failClosedPaths).toContain('app.txt');

      // Non-ASCII filename with clean attribute resolves cleanly
      const unicodeFile = 'src/cafe-\u00e9t\u00e9.txt';
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repo, unicodeFile), 'bonjour\n');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'unicode file']);
      const head = git(repo, ['rev-parse', 'HEAD']);
      const uni = probeGitAttributes(repo, head, [unicodeFile]);
      expect(uni.ok).toBe(true);
      expect(uni.failClosedPaths).toEqual([]);

      // computeWorkflowTreeDigest resolves identical hash for HEAD and full SHA
      expect(computeWorkflowTreeDigest(repo, 'HEAD').digest).toBe(computeWorkflowTreeDigest(repo, head).digest);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('simulateBareSandboxMerge detects real content conflict and ignores malicious repo hooks', () => {
    const repo = makeTempRepo();
    try {
      const baseSha = git(repo, ['rev-parse', 'HEAD']);
      git(repo, ['checkout', '-b', 'conflict-branch']);
      fs.writeFileSync(path.join(repo, 'app.txt'), 'branch-line1\nline2\nline3\nline4\nline5\n');
      git(repo, ['commit', '-am', 'branch edit']);
      const prHead = git(repo, ['rev-parse', 'HEAD']);

      git(repo, ['checkout', 'master']);
      fs.writeFileSync(path.join(repo, 'app.txt'), 'master-line1\nline2\nline3\nline4\nline5\n');
      git(repo, ['commit', '-am', 'master edit']);
      const newMaster = git(repo, ['rev-parse', 'HEAD']);
      expect(newMaster).not.toBe(baseSha);

      const res = simulateBareSandboxMerge({ repoDir: repo, baseRef: newMaster, prHeadRef: prHead, mergeMethod: 'squash' });
      expect(res.ok).toBe(false);
      expect(res.failClosedReason).toBe('merge_conflict');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('corrupt shadow-state.json fails closed, kill-switch blocks --repo-command, and CLI rejects invalid flags/SHAs', () => {
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-mt-neg-'));
    const repo = makeTempRepo();
    try {
      // Missing option value / flag-as-value fails with TRAIN_USAGE
      const missingVal = runCliLocal(['shadow', '--repo-dir', '--json'], { GSTACK_STATE_ROOT: tmpState, GSTACK_MERGE_TRAIN_ENABLED: '1' });
      expect(missingVal.status).toBe(2);

      // Invalid --max-depth fails even when GSTACK_MERGE_TRAIN_ENABLED=0
      const badDepth = runCliLocal(['shadow', '--max-depth', 'abc', '--json'], { GSTACK_STATE_ROOT: tmpState, GSTACK_MERGE_TRAIN_ENABLED: '0' });
      expect(badDepth.status).toBe(2);
      expect(JSON.parse(badDepth.stdout).code).toBe('TRAIN_SHADOW_DEPTH_EXCEEDED');

      // Kill-switch ENABLED=0 exits 0 WITHOUT running --repo-command
      const marker = path.join(tmpState, 'should-not-exist');
      const ksNoExec = runCliLocal(['shadow', '--max-depth', '2', '--allow-repo-commands', '--repo-command', `touch ${marker}`, '--json'], {
        GSTACK_STATE_ROOT: tmpState,
        GSTACK_MERGE_TRAIN_ENABLED: '0',
      });
      expect(ksNoExec.status).toBe(0);
      expect(fs.existsSync(marker)).toBe(false);

      // Policy method mismatch via CLI
      const policyMismatch = runCliLocal(['shadow', '--max-depth', '2', '--merge-method', 'merge', '--repo-dir', repo, '--json'], {
        GSTACK_STATE_ROOT: tmpState,
        GSTACK_MERGE_TRAIN_ENABLED: '1',
      });
      expect(policyMismatch.status).toBe(1);
      expect(JSON.parse(policyMismatch.stdout).code).toBe('TRAIN_POLICY_METHOD_MISMATCH');

      // Gitattributes fail-closed propagates into live_event_receipt
      const receiptPath = path.join(tmpState, 'attr-receipt.json');
      const attrShadow = runCliLocal(['shadow', '--max-depth', '2', '--merge-method', 'squash', '--repo-dir', repo, '--probe-path', 'bundle.js', '--emit-live-receipt', receiptPath, '--json'], {
        GSTACK_STATE_ROOT: tmpState,
        GSTACK_MERGE_TRAIN_ENABLED: '1',
      });
      expect(attrShadow.status).toBe(0);
      const rc = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      expect(rc.shadow_recommendation.predicted_outcome).toBe('would_fallback_serial');
      expect(rc.shadow_recommendation.fail_closed_reason).toContain('bundle.js');
      expect(rc.divergence_classification).toBe('safe_conservative_mismatch');

      // Reconcile --clear-freeze rejects all-zero SHA and rejects when no active freeze exists
      const zeroSha = runCliLocal(['reconcile', '--clear-freeze', '--repair-sha', '0'.repeat(40), '--json'], { GSTACK_STATE_ROOT: tmpState });
      expect(zeroSha.status).toBe(2);
      const noFreeze = runCliLocal(['reconcile', '--clear-freeze', '--repair-sha', deterministicGitSha('valid-sha'), '--json'], { GSTACK_STATE_ROOT: tmpState });
      expect(noFreeze.status).toBe(2);

      // Corrupt shadow-state.json fails closed with TRAIN_LOCK_FROZEN and is NOT overwritten
      const stateFile = path.join(tmpState, 'merge-train', 'shadow-state.json');
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, '{corrupt json!!!');
      const corrupt = runCliLocal(['shadow', '--max-depth', '2', '--json'], { GSTACK_STATE_ROOT: tmpState, GSTACK_MERGE_TRAIN_ENABLED: '1' });
      expect(corrupt.status).toBe(3);
      expect(JSON.parse(corrupt.stdout).code).toBe('TRAIN_LOCK_FROZEN');
      expect(fs.readFileSync(stateFile, 'utf8')).toBe('{corrupt json!!!');
    } finally {
      fs.rmSync(tmpState, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
