/**
 * Lab setup isolation & two-way runtime provenance / rollback-safety tests.
 *
 * Verifies:
 *  1. Opt-in `./setup --lab-mode --claude-install-root <dir>` writes ONLY to
 *     the isolated lab state root and lab skills dir — leaving $HOME/.gstack,
 *     $HOME/.claude, $HOME/.codex, and tracked files in the lab checkout
 *     byte-for-byte untouched.
 *  2. Refusal guards: `--lab-mode` refuses default $HOME/.gstack state root;
 *     `--claude-install-root` refuses relative paths and '..' traversal.
 *  3. Two-way provenance & rollback safety across all 6 shared runtime stores:
 *     - lib/lab-provenance.ts (fail-closed channel resolution)
 *     - lib/review-evidence.ts (spoof stripping + lab reviewFreshness cannot certify stable)
 *     - lib/run-manifest.ts (provenance outside MANIFEST_FIELD_KEYS -> byte-identical manifest_sha)
 *     - lib/approval-record.ts + lib/review-convergence-approvals.ts (preserve stable rows,
 *       lab R4 approval never authorizes stable, unknown schema_version fails closed)
 *     - lib/branch-review-starts.ts (writeLedgerFileJson refuses v!=1, preserves stable
 *       external_prior_stop_locked, stable stops, and completed stable rounds under lab writes)
 *     - lib/branch-review-rounds.ts (rolling back from lab to stable preserves all history,
 *       retains stable open blockers even after a lab "clean" pass, refuses lab-only clean
 *       certification on stable, and keeps stable clean credit intact).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  extractRoundProvenance,
  guardBranchLedgerWrite,
  isAuthoritativeForChannel,
  isLabOriginatedRecord,
  isLabSession,
  parseRecordProvenance,
  resolveToolProvenance,
  stampToolProvenance,
  validateApprovalSchemaVersion,
} from '../lib/lab-provenance';
import { bindReview, reviewFreshness } from '../lib/review-evidence';
import { appendTelemetryRunManifest, buildTelemetryRunManifestRecord } from '../lib/run-manifest';
import { appendRows, buildRow, locate, readRecord } from '../lib/approval-record';
import { verifyR4ApprovalMirror } from '../lib/review-convergence-approvals';
import { writeLedgerFileJson } from '../lib/branch-review-starts';
import {
  branchRoundsPath,
  readBranchRoundSummary,
  recordBranchStop,
} from '../lib/branch-review-rounds';
import {
  cleanupFixtures,
  cleanupSeed,
  makeFixture,
  makeSource,
  put,
  tree,
} from './helpers/install-fixture';

const LAB_SHA = '1111111111111111111111111111111111111111';
const STABLE_SHA = '2222222222222222222222222222222222222222';
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanupFixtures();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(cleanupSeed);

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  }
  return r.stdout.trim();
}

function makeGitRepo(prefix: string): { repo: string; head: string; treeSha: string; branch: string } {
  const repo = makeTmp(prefix);
  git(repo, ['init', '-b', 'feat/lab-test']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/example/lab-test.git']);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const x = 1;\n', 'utf8');
  git(repo, ['add', 'app.ts']);
  git(repo, ['commit', '-m', 'init']);
  const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
  const treeSha = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();
  return { repo, head, treeSha, branch: 'feat/lab-test' };
}

describe('lib/lab-provenance core', () => {
  test('stable session emits empty stamped fields unless GSTACK_TOOL_SHA is set', () => {
    expect(isLabSession({})).toBe(false);
    expect(resolveToolProvenance({})).toEqual({ channel: 'stable' });
    expect(stampToolProvenance({})).toEqual({});
    expect(stampToolProvenance({ GSTACK_TOOL_SHA: STABLE_SHA })).toEqual({
      tool_channel: 'stable',
      tool_sha: STABLE_SHA,
    });
  });

  test('lab session stamps flat provenance and fails closed on malformed lab name', () => {
    const env = { GSTACK_LAB_ACTIVE: 'exp-prompt-1', GSTACK_LAB_HEAD: LAB_SHA };
    expect(isLabSession(env)).toBe(true);
    expect(stampToolProvenance(env)).toEqual({
      tool_channel: 'lab',
      lab_name: 'exp-prompt-1',
      tool_sha: LAB_SHA,
    });

    // Malformed GSTACK_LAB_ACTIVE must never silently escalate to stable authority.
    const badEnv = { GSTACK_LAB_ACTIVE: '../escape bad', GSTACK_LAB_HEAD: 'not-a-sha' };
    expect(isLabSession(badEnv)).toBe(true);
    expect(resolveToolProvenance(badEnv)).toEqual({
      channel: 'lab',
      lab_name: 'invalid',
    });
  });

  test('parseRecordProvenance & authority rules', () => {
    expect(isLabOriginatedRecord({ status: 'clean' })).toBe(false);
    expect(isAuthoritativeForChannel({ status: 'clean' }, {})).toBe(true);

    const labRow = { tool_channel: 'lab' as const, lab_name: 'exp-1', tool_sha: LAB_SHA };
    expect(isLabOriginatedRecord(labRow)).toBe(true);
    expect(parseRecordProvenance(labRow)).toEqual({
      channel: 'lab',
      lab_name: 'exp-1',
      tool_sha: LAB_SHA,
    });
    expect(extractRoundProvenance(labRow)).toEqual(labRow);
    expect(isAuthoritativeForChannel(labRow, {})).toBe(false);
    expect(isAuthoritativeForChannel(labRow, { GSTACK_LAB_ACTIVE: 'exp-1' })).toBe(true);

    expect(validateApprovalSchemaVersion({ schema_version: 1 }).ok).toBe(true);
    const badVer = validateApprovalSchemaVersion({ schema_version: 2 }, path.join(os.tmpdir(), 'ledger.jsonl'));
    expect(badVer.ok).toBe(false);
    if (!badVer.ok) expect(badVer.error).toContain('schema_version=2');
  });
});

describe('runtime state two-way provenance & rollback safety', () => {
  test('bindReview strips spoofed provenance and stamps lab channel; reviewFreshness blocks lab clean on stable', () => {
    const dir = makeTmp('gstack-rev-ev-');
    const reviewDir = path.join(dir, 'project');
    const startsDir = path.join(reviewDir, '.review-starts');
    fs.mkdirSync(startsDir, { recursive: true });
    const token = '12345678-1234-1234-1234-1234567890ab';
    const wtree = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    // Caller tries to spoof tool_channel='stable' during a lab session.
    fs.writeFileSync(
      path.join(startsDir, `${token}.json`),
      JSON.stringify({ skill: 'review', repo: dir, branch: 'feat/x', wtree, started_at: '2026-12-16T00:00:00Z' }),
      'utf8',
    );
    const labEnv = {
      GSTACK_REVIEW_DIR: reviewDir,
      GSTACK_REVIEW_REPO: dir,
      GSTACK_REVIEW_BRANCH: 'feat/x',
      GSTACK_STAMP_WTREE: wtree,
      GSTACK_LAB_ACTIVE: 'exp-review',
      GSTACK_LAB_HEAD: LAB_SHA,
    };
    const boundLab = bindReview(
      {
        skill: 'review',
        status: 'clean',
        completed: true,
        converged: true,
        issues_found: 0,
        critical: 0,
        tool_channel: 'stable',
        tool_provenance: { channel: 'stable' },
      },
      token,
      labEnv,
    );
    expect(boundLab.tool_channel).toBe('lab');
    expect(boundLab.lab_name).toBe('exp-review');
    expect(boundLab.tool_sha).toBe(LAB_SHA);
    expect(boundLab.tool_provenance).toBeUndefined();

    // Inside lab, the row reads CURRENT; after rolling back to stable, it reads UNVERIFIED.
    expect(reviewFreshness(boundLab, wtree, new Set(), new Set(), undefined, undefined, labEnv)?.status).toBe('CURRENT');
    const rolledBack = reviewFreshness(boundLab, wtree, new Set(), new Set(), undefined, undefined, {});
    expect(rolledBack?.status).toBe('UNVERIFIED');
    expect(rolledBack?.reason).toContain('lab-originated review pass cannot certify a stable checkout');

    // Spoofed tool_channel='lab' during a stable session is stripped too.
    fs.writeFileSync(
      path.join(startsDir, `${token}.json`),
      JSON.stringify({ skill: 'review', repo: dir, branch: 'feat/x', wtree, started_at: '2026-12-16T00:00:00Z' }),
      'utf8',
    );
    const stableEnv = {
      GSTACK_REVIEW_DIR: reviewDir,
      GSTACK_REVIEW_REPO: dir,
      GSTACK_REVIEW_BRANCH: 'feat/x',
      GSTACK_STAMP_WTREE: wtree,
    };
    const boundStable = bindReview(
      {
        skill: 'review',
        status: 'clean',
        completed: true,
        converged: true,
        issues_found: 0,
        critical: 0,
        tool_channel: 'lab',
        lab_name: 'fake',
      },
      token,
      stableEnv,
    );
    expect(boundStable.tool_channel).toBeUndefined();
    expect(boundStable.lab_name).toBeUndefined();
    expect(reviewFreshness(boundStable, wtree, new Set(), new Set(), undefined, undefined, {})?.status).toBe('CURRENT');
  });

  test('run-manifest stamps lab provenance outside MANIFEST_FIELD_KEYS so manifest_sha stays identical', () => {
    const baseInput = {
      ts: '2026-12-16T22:00:00Z',
      skill: 'review',
      resolved_model: 'google/gemini-4-neon',
      base_sha: STABLE_SHA,
      head: HEAD_SHA,
      cost_usd: '0',
      session_id: 'sess-lab-test',
    };
    const stableRec = buildTelemetryRunManifestRecord(baseInput, {});
    const labEnv = { GSTACK_LAB_ACTIVE: 'exp-1', GSTACK_LAB_HEAD: LAB_SHA };
    const labRec = buildTelemetryRunManifestRecord(baseInput, labEnv);

    expect(stableRec).not.toBeNull();
    expect(labRec).not.toBeNull();
    expect(labRec!.manifest_sha).toBe(stableRec!.manifest_sha);
    expect(stableRec!.tool_channel).toBeUndefined();
    expect(labRec!.tool_channel).toBe('lab');
    expect(labRec!.lab_name).toBe('exp-1');
    expect(labRec!.tool_sha).toBe(LAB_SHA);

    const outDir = makeTmp('gstack-rm-');
    const outFile = path.join(outDir, 'run-manifests.jsonl');
    expect(appendTelemetryRunManifest(outFile, baseInput, labEnv)).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(outFile, 'utf8').trim());
    expect(persisted.manifest_sha).toBe(stableRec!.manifest_sha);
    expect(persisted.tool_channel).toBe('lab');
    expect(persisted.lab_name).toBe('exp-1');
  });

  test('approvals preserve stable rows on lab append, ignore lab R4 overrides in stable mode, and reject schema_version > 1', () => {
    const { repo, head, branch } = makeGitRepo('gstack-appr-');
    const stateRoot = makeTmp('gstack-appr-state-');
    const baseEnv = { GSTACK_STATE_ROOT: stateRoot, GSTACK_APPROVALS_MIRROR: '0', HOME: stateRoot };
    const labEnv = { ...baseEnv, GSTACK_LAB_ACTIVE: 'exp-r4', GSTACK_LAB_HEAD: LAB_SHA };

    const loc = locate({ cwd: repo, branch, env: baseEnv });
    expect('code' in loc).toBe(false);
    if ('code' in loc) return;

    // 1. Append a stable non-R4 approval row.
    const stablePlan = buildRow(
      { ask: 'Approve feature plan', words: 'Build Option A', by: 'Owner', scope: 'plan-v2' },
      branch,
      new Date('2026-12-16T22:00:00Z'),
      undefined,
      baseEnv,
    );
    expect('code' in stablePlan).toBe(false);
    if ('code' in stablePlan) return;
    expect(stablePlan.tool_channel).toBeUndefined();
    const res1 = appendRows(loc, [stablePlan], baseEnv);
    expect('code' in res1).toBe(false);

    // 2. Append a lab-originated R4 approval row.
    const labR4 = buildRow(
      {
        ask: 'Authorize round 4 in lab',
        words: 'Proceed round 4',
        by: 'Captain',
        scope: `convergence_r4 ${branch} ${head}`,
      },
      branch,
      new Date('2026-12-16T22:05:00Z'),
      undefined,
      labEnv,
    );
    expect('code' in labR4).toBe(false);
    if ('code' in labR4) return;
    expect(labR4.tool_channel).toBe('lab');
    const res2 = appendRows(loc, [labR4], labEnv);
    expect('code' in res2).toBe(false);

    // Both rows survive intact.
    const all = readRecord(loc).rows;
    expect(all.length).toBe(2);
    expect(all[0]!.id).toBe(stablePlan.id);
    expect(all[1]!.tool_channel).toBe('lab');

    // Stable R4 verifier ignores lab-originated R4 approval; lab R4 verifier sees it.
    const stableCheck = verifyR4ApprovalMirror(repo, baseEnv, branch, head, {
      slug: loc.slug,
      nowMs: Date.parse('2026-12-16T22:10:00Z'),
    });
    expect(stableCheck.ok).toBe(true);
    expect(stableCheck.authorized).toBe(false);

    const labCheck = verifyR4ApprovalMirror(repo, labEnv, branch, head, {
      slug: loc.slug,
      nowMs: Date.parse('2026-12-16T22:10:00Z'),
    });
    expect(labCheck.ok).toBe(true);
    expect(labCheck.authorized).toBe(true);

    // A stable R4 row authorizes both stable and lab.
    const stableR4 = buildRow(
      {
        ask: 'Authorize round 4 in stable',
        words: 'Approved round 4',
        by: 'Captain',
        scope: `convergence_r4 ${branch} ${head}`,
      },
      branch,
      new Date('2026-12-16T22:06:00Z'),
      undefined,
      baseEnv,
    );
    expect('code' in stableR4).toBe(false);
    if ('code' in stableR4) return;
    appendRows(loc, [stableR4], baseEnv);
    const stableCheck2 = verifyR4ApprovalMirror(repo, baseEnv, branch, head, {
      slug: loc.slug,
      nowMs: Date.parse('2026-12-16T22:10:00Z'),
    });
    expect(stableCheck2.ok).toBe(true);
    expect(stableCheck2.authorized).toBe(true);

    // Unknown schema_version=2 fails closed with an explicit error.
    fs.appendFileSync(
      loc.file,
      JSON.stringify({ ...stableR4, schema_version: 2, id: 'a-future-v2' }) + '\n',
      'utf8',
    );
    const futureCheck = verifyR4ApprovalMirror(repo, baseEnv, branch, head, {
      slug: loc.slug,
      nowMs: Date.parse('2026-12-16T22:10:00Z'),
    });
    expect(futureCheck.ok).toBe(false);
    expect(futureCheck.error).toContain('schema_version=2');
  });

  test('writeLedgerFileJson rejects v!=1 and protects stable stop locks, stops, and completed rounds under lab writes', () => {
    const dir = makeTmp('gstack-ledger-guard-');
    const file = path.join(dir, 'branch.json');
    const labEnv = { GSTACK_LAB_ACTIVE: 'exp-ledger', GSTACK_LAB_HEAD: LAB_SHA };

    // Unsupported schema version throws fail-closed.
    expect(() =>
      writeLedgerFileJson(file, { v: 2, updated_at: '', rounds: [], stops: [] }, labEnv),
    ).toThrow('LAB_SCHEMA_VERSION_UNSUPPORTED');

    // Seed a stable ledger with external_prior_stop_locked, a stable stop, and a stable issues_found round.
    const stableRound = {
      id: 'stable-r1',
      round_kind: 'full',
      source: 'review-log',
      head: HEAD_SHA,
      tree: STABLE_SHA,
      started_at: '2026-12-16T21:00:00Z',
      completed_at: '2026-12-16T21:01:00Z',
      status: 'issues_found',
      blocking_open: ['src/auth.ts::sqli'],
      evidence_paths: [],
    };
    const stableStop = {
      at: '2026-12-16T21:02:00Z',
      head: HEAD_SHA,
      tree: STABLE_SHA,
      rounds: 2,
      cap: 2,
      reason: 'PR_ROUND_CAP',
      unresolved_blockers: ['src/auth.ts::sqli'],
      evidence_paths: [],
      source: 'stop',
    };
    writeLedgerFileJson(
      file,
      {
        v: 1,
        branch: 'feat/x',
        slug: 'owner-repo',
        updated_at: '2026-12-16T21:02:00Z',
        external_prior_stop_locked: true,
        rounds: [stableRound],
        stops: [stableStop],
      },
      {},
    );

    // Lab attempts a write that omits external_prior_stop_locked, drops stableStop & stableRound, and adds a new lab round.
    const labRound = {
      id: 'lab-r2',
      round_kind: 'full',
      source: 'dispatch',
      head: HEAD_SHA,
      tree: STABLE_SHA,
      started_at: '2026-12-16T22:00:00Z',
      status: 'clean',
      blocking_open: [],
      evidence_paths: [],
    };
    writeLedgerFileJson(
      file,
      {
        v: 1,
        branch: 'feat/x',
        slug: 'owner-repo',
        updated_at: '2026-12-16T22:00:00Z',
        rounds: [labRound],
        stops: [],
      },
      labEnv,
    );

    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.external_prior_stop_locked).toBe(true);
    expect(saved.stops.length).toBe(1);
    expect(saved.stops[0].reason).toBe('PR_ROUND_CAP');
    expect(saved.rounds.map((r: any) => r.id)).toContain('stable-r1');
    const savedLab = saved.rounds.find((r: any) => r.id === 'lab-r2');
    expect(savedLab.tool_channel).toBe('lab');
    expect(savedLab.lab_name).toBe('exp-ledger');
    expect(savedLab.tool_sha).toBe(LAB_SHA);
  });

  test('branch review rounds: rolling back from lab to stable preserves history, keeps stable blockers open, and rejects lab-only clean certification', () => {
    const { repo, head, treeSha, branch } = makeGitRepo('gstack-rounds-rollback-');
    const stateRoot = makeTmp('gstack-rounds-state-');
    const stableEnv = { GSTACK_STATE_ROOT: stateRoot, GSTACK_APPROVALS_MIRROR: '0', HOME: stateRoot };
    const labEnv = { ...stableEnv, GSTACK_LAB_ACTIVE: 'exp-review', GSTACK_LAB_HEAD: LAB_SHA };
    // Record a stable stop (claims the canonical project slug) holding the open blocker.
    const stopRes = recordBranchStop(repo, stableEnv, {
      run: 'run-stable-1',
      head,
      tree: treeSha,
      passes: 1,
      unresolvedBlockers: ['app.ts::sql-injection'],
      reason: 'CRITICAL_OPEN',
      branch,
    });
    expect(stopRes.ok).toBe(true);
    const loc = branchRoundsPath(repo, stableEnv, branch);
    fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });

    // Round 1 (STABLE): issues_found with an open CRITICAL blocker.
    const stableRow = {
      via: 'ship',
      skill: 'review',
      pass: 1,
      commit: head.slice(0, 7),
      commit_full: head,
      tree: treeSha,
      wtree: treeSha,
      status: 'issues_found',
      completed: true,
      converged: false,
      issues_found: 1,
      critical: 1,
      timestamp: '2026-12-16T22:00:00Z',
      review_binding: { state: 'incomplete', start_wtree: treeSha, end_wtree: treeSha, started_at: '2026-12-16T21:59:00Z' },
      findings: [
        {
          id: 'app.ts::sql-injection',
          severity: 'CRITICAL',
          blocking: true,
          action: 'open',
          path: 'app.ts',
          summary: 'Unsanitized query',
        },
      ],
    };
    fs.writeFileSync(loc.reviewLog, JSON.stringify(stableRow) + '\n', 'utf8');

    // Switch to LAB: Round 2 (LAB) logs a verified clean pass on the same HEAD/tree.
    const labRow = {
      via: 'ship',
      skill: 'review',
      pass: 2,
      commit: head.slice(0, 7),
      commit_full: head,
      tree: treeSha,
      wtree: treeSha,
      status: 'clean',
      completed: true,
      converged: true,
      issues_found: 0,
      critical: 0,
      timestamp: '2026-12-16T22:10:00Z',
      review_binding: { state: 'verified', start_wtree: treeSha, end_wtree: treeSha, started_at: '2026-12-16T22:09:00Z' },
      findings: [],
      tool_channel: 'lab',
      lab_name: 'exp-review',
      tool_sha: LAB_SHA,
    };
    fs.appendFileSync(loc.reviewLog, JSON.stringify(labRow) + '\n', 'utf8');

    // Roll back to STABLE: stable blocker MUST remain open, evidence MUST NOT certify clean,
    // and BOTH stable + lab rounds MUST remain in review history.
    const afterRollback = readBranchRoundSummary(repo, stableEnv, { branch });
    expect(afterRollback).not.toBeNull();
    expect(afterRollback!.unresolved_blockers).toContain('app.ts::sql-injection');
    expect(afterRollback!.evidence.valid).toBe(false);
    expect(afterRollback!.records.some((r) => r.tool_channel === 'lab')).toBe(true);
    expect(afterRollback!.records.some((r) => !r.tool_channel)).toBe(true);

    // Scenario B: lab-only clean pass (no prior stable issues) still cannot certify stable checkout.
    const { repo: repo2, head: head2, treeSha: tree2, branch: branch2 } = makeGitRepo('gstack-rounds-labonly-');
    const stateRoot2 = makeTmp('gstack-rounds-state2-');
    const stableEnv2 = { GSTACK_STATE_ROOT: stateRoot2, GSTACK_APPROVALS_MIRROR: '0', HOME: stateRoot2 };
    const labEnv2 = { ...stableEnv2, GSTACK_LAB_ACTIVE: 'exp-review', GSTACK_LAB_HEAD: LAB_SHA };
    const loc2 = branchRoundsPath(repo2, stableEnv2, branch2);
    fs.mkdirSync(path.dirname(loc2.reviewLog), { recursive: true });
    fs.writeFileSync(
      loc2.reviewLog,
      JSON.stringify({ ...labRow, pass: 1, commit: head2.slice(0, 7), commit_full: head2, tree: tree2, wtree: tree2, review_binding: { state: 'verified', start_wtree: tree2, end_wtree: tree2, started_at: '2026-12-16T22:09:00Z' } }) + '\n',
      'utf8',
    );
    const labSummary2 = readBranchRoundSummary(repo2, labEnv2, { branch: branch2 });
    expect(labSummary2!.evidence.valid).toBe(true);
    const stableSummary2 = readBranchRoundSummary(repo2, stableEnv2, { branch: branch2 });
    expect(stableSummary2!.evidence.valid).toBe(false);
    expect(stableSummary2!.evidence.reason).toContain('lab-originated review evidence cannot certify a stable checkout');

    // Scenario C: stable clean pass followed by a lab clean pass on the same pass/HEAD keeps stable clean credit intact.
    const { repo: repo3, head: head3, treeSha: tree3, branch: branch3 } = makeGitRepo('gstack-rounds-stable-kept-');
    const stateRoot3 = makeTmp('gstack-rounds-state3-');
    const stableEnv3 = { GSTACK_STATE_ROOT: stateRoot3, GSTACK_APPROVALS_MIRROR: '0', HOME: stateRoot3 };
    const loc3 = branchRoundsPath(repo3, stableEnv3, branch3);
    fs.mkdirSync(path.dirname(loc3.reviewLog), { recursive: true });
    const stableClean3 = {
      ...labRow,
      pass: 1,
      commit: head3.slice(0, 7),
      commit_full: head3,
      tree: tree3,
      wtree: tree3,
      review_binding: { state: 'verified', start_wtree: tree3, end_wtree: tree3, started_at: '2026-12-16T22:00:00Z' },
    };
    delete (stableClean3 as any).tool_channel;
    delete (stableClean3 as any).lab_name;
    delete (stableClean3 as any).tool_sha;
    const labClean3 = {
      ...labRow,
      pass: 1,
      commit: head3.slice(0, 7),
      commit_full: head3,
      tree: tree3,
      wtree: tree3,
      timestamp: '2026-12-16T22:15:00Z',
      review_binding: { state: 'verified', start_wtree: tree3, end_wtree: tree3, started_at: '2026-12-16T22:14:00Z' },
    };
    fs.writeFileSync(loc3.reviewLog, JSON.stringify(stableClean3) + '\n' + JSON.stringify(labClean3) + '\n', 'utf8');
    const stableSummary3 = readBranchRoundSummary(repo3, stableEnv3, { branch: branch3 });
    expect(stableSummary3!.evidence.valid).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('setup --lab-mode & --claude-install-root isolation', () => {
  test('refuses --lab-mode against default $HOME/.gstack and refuses bad --claude-install-root paths', () => {
    const f = makeFixture();
    const source = makeSource(f, path.join(f.dir, 'lab-src'));
    const homeBefore = tree(f.home);

    // --lab-mode without isolated GSTACK_STATE_ROOT refuses cleanly and touches nothing.
    const resDefaultSr = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resDefaultSr.status).toBe(1);
    expect(resDefaultSr.stderr).toContain('--lab-mode requires an isolated GSTACK_STATE_ROOT');
    expect(tree(f.home)).toEqual(homeBefore);

    // Relative --claude-install-root refuses cleanly.
    const resRel = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', 'relative/skills', '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resRel.status).toBe(1);
    expect(resRel.stderr).toContain('must be an absolute path');

    // '..' traversal in --claude-install-root refuses cleanly.
    const resDotDot = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', `${f.dir}/a/../b`, '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resDotDot.status).toBe(1);
    expect(resDotDot.stderr).toContain("must not contain '..'");
    expect(tree(f.home)).toEqual(homeBefore);
  }, 60_000);

  test('isolated ./setup --lab-mode --claude-install-root leaves $HOME/.gstack, $HOME/.claude, $HOME/.codex, and source checkout SKILL.md untouched', () => {
    const f = makeFixture();
    const source = makeSource(f, path.join(f.dir, 'lab-checkout'));

    // Populate realistic stable state in $HOME before running lab setup.
    put(path.join(f.home, '.gstack', '.last-setup-version'), '1.112.0.0\n');
    put(path.join(f.home, '.gstack', 'installs.tsv'), '# header\nclaude\tglobal\t-\t/stable\t/stable/gstack\t/stable\t1.112.0.0\tflat\tcommitted\n');
    put(path.join(f.home, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ _gstack_source: 'gstack-timeline-stop', hooks: [{ type: 'command', command: '/stable/timeline-stop-hook' }] }] } }, null, 2) + '\n');
    put(path.join(f.home, '.claude', 'skills', 'gstack', 'VERSION'), '1.112.0.0\n');
    put(path.join(f.home, '.codex', 'hooks.json'), JSON.stringify({ sentinel: 'stable-codex' }) + '\n');

    const homeGstackBefore = tree(path.join(f.home, '.gstack'));
    const homeClaudeBefore = tree(path.join(f.home, '.claude'));
    const homeCodexBefore = tree(path.join(f.home, '.codex'));
    const sourceSkillBefore = fs.readFileSync(path.join(source, 'review', 'SKILL.md'), 'utf8');

    const labRoot = path.join(f.dir, 'labs', 'exp-isolated');
    const labStateRoot = path.join(labRoot, 'state');
    const labClaudeSkills = path.join(labRoot, 'claude-skills');
    const labCodexHome = path.join(labRoot, 'codex-home');

    const res = spawnSync(
      'bash',
      [
        path.join(source, 'setup'),
        '--lab-mode',
        '--claude-install-root',
        labClaudeSkills,
        '--host',
        'claude',
        '--no-team',
        '--quiet',
      ],
      {
        cwd: f.home,
        env: {
          ...f.env,
          GSTACK_STATE_ROOT: labStateRoot,
          CODEX_HOME: labCodexHome,
        },
        encoding: 'utf8',
        timeout: 90_000,
        input: '',
      },
    );
    expect(res.status, res.stdout + '\n' + res.stderr).toBe(0);

    // 1. $HOME/.gstack, $HOME/.claude, and $HOME/.codex MUST be byte-for-byte unchanged!
    expect(tree(path.join(f.home, '.gstack'))).toEqual(homeGstackBefore);
    expect(tree(path.join(f.home, '.claude'))).toEqual(homeClaudeBefore);
    expect(tree(path.join(f.home, '.codex'))).toEqual(homeCodexBefore);

    // 2. Lab skills are installed into the isolated labClaudeSkills root!
    expect(fs.existsSync(path.join(labClaudeSkills, 'gstack'))).toBe(true);
    expect(fs.existsSync(path.join(labClaudeSkills, 'review', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(labStateRoot, 'installs.tsv'))).toBe(true);

    // 3. Tracked SKILL.md in source checkout was NOT mutated by gstack-patch-names!
    expect(fs.readFileSync(path.join(source, 'review', 'SKILL.md'), 'utf8')).toBe(sourceSkillBefore);
  }, 120_000);
});
