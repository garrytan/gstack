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
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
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
  retainStableOpenBlockers,
  stampToolProvenance,
  validateApprovalSchemaVersion,
} from '../lib/lab-provenance';
import { bindReview, isCrossChannelReviewToken, reviewFreshness } from '../lib/review-evidence';
import { appendTelemetryRunManifest, buildTelemetryRunManifestRecord } from '../lib/run-manifest';
import { appendRows, buildRow, importAutoplan, locate, readRecord, syncRecord } from '../lib/approval-record';
import { verifyR4ApprovalMirror } from '../lib/review-convergence-approvals';
import { discoverOpenPrHistory, isSupersededCapRefusal, readShipReviewRows, writeLedgerFileJson } from '../lib/branch-review-starts';
import {
  branchPreflightLines,
  branchRoundsPath,
  evaluateDispatchGate,
  formatCapEscalation,
  hydrateExternalPrHistory,
  readAuthorizedReadOnlyReview,
  readBranchRoundSummary,
  reconcileExternalPrHistoryFromBody,
  recordBranchReceiptRounds,
  recordBranchStop,
  retireCancelledZeroReaderRound,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { clearByTrailer } from '../lib/review-trailer-clearing';
import { summarizeReviewLoop } from '../lib/review-scope';
import { saveFinishReviewContext } from '../lib/recorded-review';
import { evaluateReviewRun } from '../lib/review-eligibility';
import { ledgerWords } from '../lib/autoplan-gate-items';
import { hasAuthoritativePriorStopLock } from '../lib/review-convergence-bridge';
import { readRuledNotes, ruledNoteRow, shiftedRulings } from '../lib/ruled-notes';
import { appliedGateDispositions, gateDispositions, gateDispositionRow, readGateDispositions, recordGateDisposition } from '../lib/gate-dispositions';
import { readTestLaneExceptions, testLaneExceptionRow } from '../lib/test-lane-exception';
import { approvalGrants } from '../lib/pregate/flaky-exception';
import { finishPlanLine, landPlan, readStore, readyPlan, recordFinishPlan } from '../lib/plan-record';
import { mirrorRun, mutateLedger, recordBlock, restoreRun, reviewPaths, unreservedDispatches, writeRecordBlock } from '../lib/ship-budget';
import { cmdResume, cmdStart } from '../lib/ship-budget-cli';
import { keepSameTreeClears, mergeSameTreeChecks, mirrorPregateFile, pregateMirrorPath, verifyPregate, writePregateFile } from '../lib/pregate/index';
import { bindReceipt, extractReceipt, orderReceipt, placeReceipt, receiptRuns } from '../lib/ship-receipt';
import { abandonMarker, otherPrPriorRounds, placeRunEntry, prExternalPriorRounds, prReviewHistory, priorMarker, removePriorEntry, retirePriorMarkInBody, runStub, stopMarker } from '../lib/pr-review-history';
import { verifiedOutputs } from '../lib/ship-receipt-patch';
import { runPost } from '../lib/gstack-post';
import { openRelease } from '../lib/release-stamp';
import { changeRunRecord, readRunRecord, runRecordPath } from '../lib/ship-run-record';
import { bindPreflightLedger, endClosedRun, liveRun } from '../lib/ship-run-live';
import { stopReviewLoop } from '../lib/pr-review-history';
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

const AMBIENT_LAB_KEYS = ['GSTACK_LAB_ACTIVE', 'GSTACK_LAB_HEAD', 'GSTACK_TOOL_SHA'] as const;
let savedAmbientLab: Record<string, string | undefined> = {};
beforeEach(() => {
  savedAmbientLab = {};
  for (const k of AMBIENT_LAB_KEYS) {
    savedAmbientLab[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of AMBIENT_LAB_KEYS) {
    if (savedAmbientLab[k] === undefined) delete process.env[k];
    else process.env[k] = savedAmbientLab[k];
  }
});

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

    // Explicit falsy GSTACK_LAB_ACTIVE values stay stable and never inherit stale GSTACK_LAB_HEAD.
    for (const falsy of ['0', 'false', 'FALSE', 'off', 'no', '']) {
      const env = { GSTACK_LAB_ACTIVE: falsy, GSTACK_LAB_HEAD: LAB_SHA };
      expect(isLabSession(env)).toBe(false);
      expect(resolveToolProvenance(env)).toEqual({ channel: 'stable' });
      expect(stampToolProvenance(env)).toEqual({});
    }

    // Unknown tool_channel or shadowed nested tool_provenance fails closed as lab.
    expect(isLabOriginatedRecord({ tool_channel: 'canary' })).toBe(true);
    expect(isLabOriginatedRecord({ tool_channel: 123 })).toBe(true);
    expect(isLabOriginatedRecord({ tool_channel: 'stable', tool_provenance: { channel: 'lab' } })).toBe(true);
    expect(isLabOriginatedRecord({ tool_channel: 'stable', lab_name: 'exp-sneaky' })).toBe(true);
    expect(isAuthoritativeForChannel({ tool_channel: 'canary' }, {})).toBe(false);
    expect(isAuthoritativeForChannel({ tool_channel: 'stable', tool_provenance: { channel: 'lab' } }, {})).toBe(false);

    // retainStableOpenBlockers keeps blockers and unlocated_blocking from stable 'stopped' rounds after a later lab clean pass.
    const labClean = { status: 'clean', blocking_open: [] as string[], head: HEAD_SHA, tree: STABLE_SHA, tool_channel: 'lab' as const };
    const stableStopped = {
      status: 'stopped',
      blocking_open: ['src/sec.ts::stopped-blocker'],
      unlocated_blocking: true,
      head: HEAD_SHA,
      tree: STABLE_SHA,
    };
    const candidates = new Set<string>();
    const retained = retainStableOpenBlockers([stableStopped, labClean], labClean, candidates, HEAD_SHA, STABLE_SHA, {});
    expect(retained.hasStableUnlocatedOpen).toBe(true);
    expect([...candidates]).toEqual(['src/sec.ts::stopped-blocker']);
    // Under a lab session, lab readers do not force stable rollback retention.
    const labCandidates = new Set<string>();
    const labRetained = retainStableOpenBlockers([stableStopped, labClean], labClean, labCandidates, HEAD_SHA, STABLE_SHA, { GSTACK_LAB_ACTIVE: 'exp-1' });
    expect(labRetained.hasStableUnlocatedOpen).toBe(false);
    expect([...labCandidates]).toEqual([]);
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
      JSON.stringify({ skill: 'review', repo: dir, branch: 'feat/x', wtree, started_at: '2026-12-16T00:00:00Z', tool_channel: 'lab', lab_name: 'exp-review', tool_sha: LAB_SHA }),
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

    // Multi-entry preservation keeps chronological order, blocks in-place mutation of stable
    // stops/rounds, strips lab-spoofed tool_channel='stable', and fails closed on unreadable files.
    const file2 = path.join(dir, 'branch-multi.json');
    const sr1 = { ...stableRound, id: 'stable-1', started_at: '2026-12-16T20:00:00Z' };
    const sr2 = { ...stableRound, id: 'stable-2', started_at: '2026-12-16T20:30:00Z', status: 'stopped' };
    const ss1 = { ...stableStop, at: '2026-12-16T20:05:00Z', reason: 'STOP_1' };
    const ss2 = { ...stableStop, at: '2026-12-16T20:35:00Z', reason: 'STOP_2' };
    writeLedgerFileJson(file2, { v: 1, branch: 'feat/x', slug: 'owner-repo', updated_at: '', rounds: [sr1, sr2], stops: [ss1, ss2] }, {});

    // Lab attempts to mutate sr1 to clean + empty blockers, drop sr2/ss2, and spoof tool_channel='stable' on lab-3.
    writeLedgerFileJson(
      file2,
      {
        v: 1,
        branch: 'feat/x',
        slug: 'owner-repo',
        updated_at: '',
        rounds: [
          { ...sr1, status: 'clean', blocking_open: [] },
          { ...labRound, id: 'lab-3', tool_channel: 'stable', tool_provenance: { channel: 'stable' } },
        ],
        stops: [{ ...ss1, unresolved_blockers: [] }],
      },
      labEnv,
    );
    const saved2 = JSON.parse(fs.readFileSync(file2, 'utf8'));
    expect(saved2.stops.find((s: any) => s.reason === 'STOP_1').unresolved_blockers).toEqual(['src/auth.ts::sqli']);
    expect(saved2.stops.find((s: any) => s.reason === 'STOP_2').unresolved_blockers).toEqual(['src/auth.ts::sqli']);
    expect(saved2.rounds.find((r: any) => r.id === 'stable-1').status).toBe('issues_found');
    expect(saved2.rounds.find((r: any) => r.id === 'stable-1').blocking_open).toEqual(['src/auth.ts::sqli']);
    expect(saved2.rounds.find((r: any) => r.id === 'stable-2').status).toBe('stopped');
    const savedLab3 = saved2.rounds.find((r: any) => r.id === 'lab-3');
    expect(savedLab3.tool_channel).toBe('lab');
    expect(savedLab3.tool_provenance).toBeUndefined();

    // Preserving multiple dropped stable entries keeps exact original chronological order [s1, s2].
    const file3 = path.join(dir, 'branch-order.json');
    writeLedgerFileJson(file3, { v: 1, branch: 'feat/x', slug: 'owner-repo', updated_at: '', rounds: [sr1, sr2], stops: [ss1, ss2] }, {});
    writeLedgerFileJson(file3, { v: 1, branch: 'feat/x', slug: 'owner-repo', updated_at: '', rounds: [{ ...labRound, id: 'lab-4' }], stops: [] }, labEnv);
    const saved3 = JSON.parse(fs.readFileSync(file3, 'utf8'));
    expect(saved3.rounds.map((r: any) => r.id)).toEqual(['stable-1', 'stable-2', 'lab-4']);
    expect(saved3.stops.map((s: any) => s.reason)).toEqual(['STOP_1', 'STOP_2']);

    // Unreadable / corrupt existing ledger fails closed under lab writes.
    const corruptFile = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corruptFile, '{not valid json', 'utf8');
    expect(() =>
      writeLedgerFileJson(corruptFile, { v: 1, branch: 'feat/x', slug: 'owner-repo', updated_at: '', rounds: [], stops: [] }, labEnv),
    ).toThrow('LAB_LEDGER_UNREADABLE');

    // Lab cannot launder an existing lab round/stop by stripping tool_channel, cannot
    // promote a stable in_progress round to stable clean, and cannot drop stable in_progress rounds.
    const file4 = path.join(dir, 'branch-launder.json');
    const stableInProg = {
      ...stableRound,
      id: 'stable-inprog',
      out: '/tmp/out-1',
      pass_id: 'p1',
      started_at: '2026-12-16T21:10:00Z',
      status: 'in_progress',
      blocking_open: [],
    };
    const existingLabRound = { ...labRound, id: 'lab-existing', started_at: '2026-12-16T21:20:00Z', tool_channel: 'lab', lab_name: 'exp-ledger' };
    const existingLabStop = { ...stableStop, at: '2026-12-16T21:25:00Z', reason: 'LAB_STOP', tool_channel: 'lab', lab_name: 'exp-ledger' };
    writeLedgerFileJson(
      file4,
      { v: 1, branch: 'feat/x', slug: 'owner-repo', updated_at: '', rounds: [stableInProg, existingLabRound], stops: [ss1, existingLabStop] },
      {},
    );
    const launderedLabRound = { ...existingLabRound };
    delete (launderedLabRound as any).tool_channel;
    delete (launderedLabRound as any).lab_name;
    const launderedLabStop = { ...existingLabStop };
    delete (launderedLabStop as any).tool_channel;
    delete (launderedLabStop as any).lab_name;
    writeLedgerFileJson(
      file4,
      {
        v: 1,
        branch: 'feat/x',
        slug: 'owner-repo',
        updated_at: '',
        rounds: [
          { ...stableInProg, status: 'clean', completed_at: '2026-12-16T21:30:00Z' },
          launderedLabRound,
        ],
        stops: [launderedLabStop],
      },
      labEnv,
    );
    const saved4 = JSON.parse(fs.readFileSync(file4, 'utf8'));
    const restoredInProg = saved4.rounds.find((r: any) => r.id === 'stable-inprog');
    expect(restoredInProg.tool_channel).toBeUndefined();
    expect(restoredInProg.status).toBe('in_progress');
    expect(saved4.rounds.find((r: any) => r.id === 'lab-existing').tool_channel).toBe('lab');
    expect(saved4.stops.find((s: any) => s.reason === 'LAB_STOP').tool_channel).toBe('lab');
    // Chronological order: ss1 (20:05) stays before LAB_STOP (21:25).
    expect(saved4.stops.map((s: any) => s.reason)).toEqual(['STOP_1', 'LAB_STOP']);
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

    // Scenario D: lab fix passes do NOT consume stable's 2-round cap, and an already-cleared
    // stable stop stays cleared even after a later lab pass.
    const { repo: repo4, head: head4, treeSha: tree4, branch: branch4 } = makeGitRepo('gstack-rounds-cap-');
    const stateRoot4 = makeTmp('gstack-rounds-state4-');
    const stableEnv4 = { GSTACK_STATE_ROOT: stateRoot4, GSTACK_APPROVALS_MIRROR: '0', HOME: stateRoot4 };
    const stopRes4 = recordBranchStop(repo4, stableEnv4, {
      run: 'run-stop-4',
      head: head4,
      tree: tree4,
      passes: 1,
      unresolvedBlockers: ['app.ts::old-bug'],
      reason: 'TRANSIENT_TIMEOUT',
      branch: branch4,
    });
    expect(stopRes4.ok).toBe(true);
    const loc4 = branchRoundsPath(repo4, stableEnv4, branch4);
    fs.mkdirSync(path.dirname(loc4.reviewLog), { recursive: true });
    // Stable clean pass AFTER stop clears the stop; then 2 lab passes run later.
    const tAfterStop = Date.now() + 60_000;
    const stableClearRow = {
      ...stableClean3,
      pass: 1,
      commit: head4.slice(0, 7),
      commit_full: head4,
      tree: tree4,
      wtree: tree4,
      timestamp: new Date(tAfterStop + 60_000).toISOString(),
      review_binding: { state: 'verified', start_wtree: tree4, end_wtree: tree4, started_at: new Date(tAfterStop).toISOString() },
    };
    const labPassA = {
      ...labRow,
      pass: 2,
      commit: head4.slice(0, 7),
      commit_full: head4,
      tree: tree4,
      wtree: tree4,
      timestamp: new Date(tAfterStop + 180_000).toISOString(),
      review_binding: { state: 'verified', start_wtree: tree4, end_wtree: tree4, started_at: new Date(tAfterStop + 120_000).toISOString() },
    };
    const labPassB = {
      ...labRow,
      pass: 3,
      commit: head4.slice(0, 7),
      commit_full: head4,
      tree: tree4,
      wtree: tree4,
      timestamp: new Date(tAfterStop + 300_000).toISOString(),
      review_binding: { state: 'verified', start_wtree: tree4, end_wtree: tree4, started_at: new Date(tAfterStop + 240_000).toISOString() },
    };
    fs.writeFileSync(
      loc4.reviewLog,
      [stableClearRow, labPassA, labPassB].map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );
    const stableSummary4 = readBranchRoundSummary(repo4, stableEnv4, { branch: branch4 });
    expect(stableSummary4).not.toBeNull();
    // Only the 1 stable round counts against stable's round counter (not the 2 lab passes).
    expect(stableSummary4!.rounds).toBe(1);
    // The stop already cleared by stableClearRow must stay cleared after later lab passes.
    expect(stableSummary4!.unresolved_blockers).not.toContain('app.ts::old-bug');
    expect(stableSummary4!.evidence.valid).toBe(true);

    // isSupersededCapRefusal ignores lab-only clean passes for stable readers.
    const capStop = {
      source: 'cap-refusal',
      head: head4,
      tree: tree4,
      at: '2026-12-17T01:30:00Z',
      unresolved_blockers: [] as string[],
      reversible_opt_out: true as const,
    };
    const labOnlyState = {
      rounds: 2,
      cap: 2,
      records: [
        {
          source: 'dispatch',
          status: 'clean',
          completed_at: '2026-12-17T02:00:00Z',
          head: head4,
          tree: tree4,
          started_at: '2026-12-17T01:55:00Z',
          tool_channel: 'lab' as const,
        },
      ],
    };
    expect(isSupersededCapRefusal(capStop, { head: head4, tree: tree4 }, labOnlyState, stableEnv4)).toBe(false);
    expect(isSupersededCapRefusal(capStop, { head: head4, tree: tree4 }, labOnlyState, { ...stableEnv4, GSTACK_LAB_ACTIVE: 'exp-1' })).toBe(true);

    // Scenario E: lab permanent stop never locks stable convergence/shipping on rollback,
    // and clearByTrailer + summarizeReviewLoop + evaluateReviewRun reject lab rows on stable.
    const labPermStop = {
      at: '2026-12-17T03:00:00Z',
      head: head4,
      tree: tree4,
      rounds: 2,
      cap: 2,
      reason: 'CONVERGENCE_CHURN',
      unresolved_blockers: ['app.ts::lab-only'],
      evidence_paths: [],
      source: 'stop' as const,
      tool_channel: 'lab' as const,
      lab_name: 'exp-1',
    };
    expect(hasAuthoritativePriorStopLock({ branch: branch4, slug: 'test', rounds: [], stops: [labPermStop] }, [labPermStop], undefined, undefined, stableEnv4)).toBe(false);
    expect(hasAuthoritativePriorStopLock({ branch: branch4, slug: 'test', rounds: [], stops: [labPermStop] }, [labPermStop], undefined, undefined, { ...stableEnv4, GSTACK_LAB_ACTIVE: 'exp-1' })).toBe(true);

    // unresolvedCapStopAt does not let a lab-only review satisfy allStopBlockersDispositioned on stable.
    const { repo: repo5, head: head5, treeSha: tree5, branch: branch5 } = makeGitRepo('gstack-cap-disp-');
    const stateRoot5 = makeTmp('gstack-cap-disp-state-');
    const stableEnv5 = { GSTACK_STATE_ROOT: stateRoot5, GSTACK_APPROVALS_MIRROR: '0', HOME: stateRoot5 };
    const apprLoc5 = locate({ cwd: repo5, branch: branch5, env: stableEnv5 });
    if (!('code' in apprLoc5)) {
      const rRow = buildRow({ ...ruledNoteRow('app.ts::blocker-5', head5, 'Waived'), words: 'Waive blocker', by: 'Owner' }, branch5, new Date('2026-12-17T01:05:00Z'), undefined, stableEnv5);
      if (!('code' in rRow)) appendRows(apprLoc5, [rRow], stableEnv5);
    }
    const loc5 = branchRoundsPath(repo5, stableEnv5, branch5);
    fs.mkdirSync(path.dirname(loc5.reviewLog), { recursive: true });
    fs.mkdirSync(path.dirname(loc5.file), { recursive: true });
    writeLedgerFileJson(
      loc5.file,
      {
        v: 1,
        branch: branch5,
        slug: loc5.slug,
        updated_at: '2026-12-17T01:00:00Z',
        rounds: [],
        stops: [{
          at: '2026-12-17T01:00:00Z',
          head: head5,
          tree: tree5,
          rounds: 2,
          cap: 2,
          reason: 'reviewer_coverage_missing',
          unresolved_blockers: ['app.ts::blocker-5'],
          evidence_paths: [],
          source: 'cap-refusal',
        }],
      },
      stableEnv5,
    );
    fs.writeFileSync(
      loc5.reviewLog,
      JSON.stringify({ ...labRow, pass: 1, commit: head5.slice(0, 7), commit_full: head5, tree: tree5, wtree: tree5, timestamp: '2026-12-17T01:10:00Z', review_binding: { state: 'verified', start_wtree: tree5, end_wtree: tree5, started_at: '2026-12-17T01:09:00Z' } }) + '\n',
      'utf8',
    );
    const capCheck5 = unresolvedCapStopAt(repo5, stableEnv5, { branch: branch5, head: head5, tree: tree5 });
    expect(capCheck5.blocked).toBe(true);

    // summarizeReviewLoop, evaluateReviewRun, and clearByTrailer ignore lab rows on stable.
    const labCleanLogRow = {
      ...labRow,
      pass: 1,
      commit: head5.slice(0, 7),
      commit_full: head5,
      tree: tree5,
      wtree: tree5,
      review_scope: 'all',
      timestamp: '2026-12-17T02:00:00Z',
      review_binding: { state: 'verified', start_wtree: tree5, end_wtree: tree5, started_at: '2026-12-17T01:59:00Z' },
    };
    const loopSum = summarizeReviewLoop([labCleanLogRow], '2026-12-17T00:00:00Z');
    expect(loopSum.passes).toBe(0);
    const elig = evaluateReviewRun({ summary: loopSum, rows: [labCleanLogRow], files: [], since: '2026-12-17T00:00:00Z', base: 'HEAD', unlogged: [], blockers: 0, allowLegacy: false });
    expect('refusal' in elig).toBe(true);
    const cleared = clearByTrailer(repo5, { head: head5, baseRef: head5, rows: [labCleanLogRow], open: ['app.ts::blocker-5'] });
    expect(cleared).toEqual([]);
  }, 45_000);

  test('same-day approval IDs do not collide across lab/stable, non-v1 lines survive sync, and all approval consumers reject lab rows on stable', () => {
    const { repo, head, branch } = makeGitRepo('gstack-appr-consumers-');
    const stateRoot = makeTmp('gstack-appr-consumers-state-');
    const mirrorDir = makeTmp('gstack-appr-consumers-mirror-');
    const stableEnv = { GSTACK_STATE_ROOT: stateRoot, GSTACK_APPROVALS_DIR: mirrorDir, HOME: stateRoot };
    const labEnv = { ...stableEnv, GSTACK_LAB_ACTIVE: 'exp-appr', GSTACK_LAB_HEAD: LAB_SHA };
    const loc = locate({ cwd: repo, branch, env: stableEnv });
    expect('code' in loc).toBe(false);
    if ('code' in loc) return;

    // 1. Same-day lab + stable approvals with identical wording produce distinct IDs so stable reapproval succeeds.
    const sameInput = {
      ask: 'Approve rollout',
      words: 'Ship it now',
      by: 'Owner',
      scope: 'read_only_review ' + head,
    };
    const now = new Date('2026-12-16T22:00:00Z');
    const labRow = buildRow(sameInput, branch, now, undefined, labEnv);
    const stableRow = buildRow(sameInput, branch, now, undefined, stableEnv);
    expect('code' in labRow).toBe(false);
    expect('code' in stableRow).toBe(false);
    if ('code' in labRow || 'code' in stableRow) return;
    expect(labRow.id).not.toBe(stableRow.id);
    expect(appendRows(loc, [labRow], labEnv)).toMatchObject({ added: [expect.objectContaining({ id: labRow.id })] });

    // Stable readAuthorizedReadOnlyReview rejects the lab-only authorization; lab sees it.
    expect(readAuthorizedReadOnlyReview(repo, stableEnv, branch, head)).toBeNull();
    expect(readAuthorizedReadOnlyReview(repo, labEnv, branch, head)?.id).toBe(labRow.id);

    // Stable reapproval with identical wording appends cleanly (not skipped as duplicate!).
    const reapprove = appendRows(loc, [stableRow], stableEnv);
    expect('code' in reapprove).toBe(false);
    if (!('code' in reapprove)) expect(reapprove.added.length).toBe(1);
    expect(readAuthorizedReadOnlyReview(repo, stableEnv, branch, head)?.id).toBe(stableRow.id);

    // 2. Lab ruled-note, gate-disposition, test-lane-exception, flaky-exception, and plan-record rows are rejected by stable readers.
    const ruledFields = ruledNoteRow('app.ts::bug-1', head, 'Accepted in lab');
    const labRuled = buildRow({ ...ruledFields, words: 'Waive in lab', by: 'Owner' }, branch, now, undefined, labEnv);
    const gateFields = gateDispositionRow('app.ts::gate-1', 'gate-hunk-1', head, 'Lab gate test');
    const labGate = buildRow({ ...gateFields, words: 'Allow gate in lab', by: 'Owner', source: 'gate' }, branch, now, undefined, labEnv);
    const laneFields = testLaneExceptionRow(head, ['test/foo.test.ts'], 'Imported test');
    const labLane = buildRow({ ...laneFields, words: 'Grant lane exception', by: 'Owner' }, branch, now, undefined, labEnv);
    const labFlaky = buildRow({ ask: 'Flaky grant', words: 'Allow flaky', by: 'Owner', scope: 'flaky_exception:abc' }, branch, now, undefined, labEnv);
    expect('code' in labRuled || 'code' in labGate || 'code' in labLane || 'code' in labFlaky).toBe(false);
    if ('code' in labRuled || 'code' in labGate || 'code' in labLane || 'code' in labFlaky) return;

    appendRows(loc, [labRuled, labLane, labFlaky], labEnv);
    const prevLab = process.env.GSTACK_LAB_ACTIVE;
    process.env.GSTACK_LAB_ACTIVE = 'exp-appr';
    try {
      const recGate = recordGateDisposition(repo, loc, labGate);
      expect('code' in recGate).toBe(false);
    } finally {
      if (prevLab === undefined) delete process.env.GSTACK_LAB_ACTIVE;
      else process.env.GSTACK_LAB_ACTIVE = prevLab;
    }

    // Stable readers reject all lab-originated rows; lab readers observe them.
    expect(readRuledNotes(repo, stableEnv, branch)).toEqual([]);
    expect(readRuledNotes(repo, labEnv, branch).length).toBe(1);
    expect(readGateDispositions(repo, stableEnv, branch)).toEqual([]);
    expect(readGateDispositions(repo, labEnv, branch).length).toBe(1);
    expect(appliedGateDispositions(repo, { branch, pin: head, env: stableEnv }).applied).toEqual([]);
    expect(appliedGateDispositions(repo, { branch, pin: head, env: labEnv }).applied.length).toBe(1);
    expect(readTestLaneExceptions(repo, stableEnv)).toEqual([]);
    expect(readTestLaneExceptions(repo, labEnv).length).toBe(1);
    expect(approvalGrants(repo, stableEnv)(labFlaky.id)).toBeNull();
    expect(approvalGrants(repo, labEnv)(labFlaky.id)?.id).toBe(labFlaky.id);
    expect(readStore(repo, stableEnv)?.rows.some((r) => r.id === labRuled.id)).toBe(false);
    expect(readStore(repo, labEnv)?.rows.some((r) => r.id === labRuled.id)).toBe(true);

    // Stripping tool_channel='lab' from a persisted lab gate disposition invalidates id/digest.
    const storedGate = readRecord(loc).rows.find((r) => r.id === labGate.id)!;
    const tamperedGate = { ...storedGate };
    delete (tamperedGate as any).tool_channel;
    delete (tamperedGate as any).lab_name;
    expect(gateDispositions([tamperedGate], branch)).toEqual([]);

    // 3. Non-v1 future schema lines survive in their originating file without replicating local non-v1 rows onto shared Drive mirrors.
    const futureLine = JSON.stringify({ schema_version: 2, id: 'a-future-v2', note: 'keep-me' });
    fs.appendFileSync(loc.file, futureLine + '\n', 'utf8');
    const synced = syncRecord(loc);
    expect(synced.error).toBeUndefined();
    expect(fs.readFileSync(loc.file, 'utf8')).toContain('"schema_version":2');
    expect(fs.readFileSync(loc.mirror!, 'utf8')).not.toContain('"schema_version":2');

    // 4. ledgerWords (autoplan) ignores lab-originated and non-v1 rows on stable.
    expect(ledgerWords(repo, stableEnv).some((w) => w.id === labRuled.id)).toBe(false);
    expect(ledgerWords(repo, labEnv).some((w) => w.id === labRuled.id)).toBe(true);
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

    // Filesystem root '/' and '///' refuse cleanly.
    const resSlash = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', '///', '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resSlash.status).toBe(1);
    expect(resSlash.stderr).toContain("must not be filesystem root '/'");

    // bin/gstack-claude-root.sh directly validates GSTACK_CLAUDE_INSTALL_ROOT (rejecting '/', newlines, relative, '..').
    for (const badRoot of ['/', '///', '/.', '/./.', 'relative/dir', '/tmp/a/../b', '/tmp/bad\nline']) {
      const check = spawnSync(
        'bash',
        ['-c', '. "$1/bin/gstack-claude-root.sh" && gstack_canonical_claude_root', '--', source],
        { cwd: f.home, env: { ...f.env, GSTACK_CLAUDE_INSTALL_ROOT: badRoot }, encoding: 'utf8', timeout: 15_000 },
      );
      expect(check.status).toBe(1);
    }

    // --lab-mode refuses missing --claude-install-root (even under --host auto with $HOME/.codex present)
    // and refuses pointing --claude-install-root at default $HOME/.claude/skills or --host cursor.
    put(path.join(f.home, '.codex', 'hooks.json'), '{"ok":true}\n');
    const homeWithCodex = tree(f.home);

    const resDefaultNoRoot = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resDefaultNoRoot.status).toBe(1);
    expect(resDefaultNoRoot.stderr).toContain('requires --claude-install-root');

    const resAutoNoRoot = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--host', 'auto', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resAutoNoRoot.status).toBe(1);
    expect(resAutoNoRoot.stderr).toContain('--lab-mode requires an isolated install destination');

    const resHomeClaude = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', f.home + '/.claude/skills/.', '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resHomeClaude.status).toBe(1);
    expect(resHomeClaude.stderr).toContain('requires --claude-install-root');

    const resDefaultCodex = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--host', 'codex', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resDefaultCodex.status).toBe(1);
    expect(resDefaultCodex.stderr).toContain('requires an isolated CODEX_HOME');

    const resCursor = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--host', 'cursor', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resCursor.status).toBe(1);
    expect(resCursor.stderr).toContain('only supports isolated Claude');

    expect(tree(f.home)).toEqual(homeWithCodex);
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
    // Lab mode must not advance or create .last-setup-version in the shared or isolated state root.
    expect(fs.existsSync(path.join(labStateRoot, '.last-setup-version'))).toBe(false);
    // Root _gstack-command/SKILL.md must point to the isolated lab install root, not ~/.claude/skills/gstack.
    const rootAliasSkill = fs.readFileSync(path.join(labClaudeSkills, '_gstack-command', 'SKILL.md'), 'utf8');
    expect(rootAliasSkill).toContain(path.join(labClaudeSkills, 'gstack'));
    expect(rootAliasSkill).not.toContain('~/.claude/skills/gstack/bin/gstack-skill-start');

    // 3. Tracked SKILL.md in source checkout was NOT mutated by gstack-patch-names!
    expect(fs.readFileSync(path.join(source, 'review', 'SKILL.md'), 'utf8')).toBe(sourceSkillBefore);

    // 4. --claude-install-root is honored even when the source checkout sits inside a skills/ directory.
    const nestedSource = makeSource(f, path.join(f.dir, 'nested', 'skills', 'gstack'));
    const nestedTarget = path.join(f.dir, 'nested-isolated-claude');
    const nestedState = path.join(f.dir, 'nested-isolated-state');
    const resNested = spawnSync(
      'bash',
      [path.join(nestedSource, 'setup'), '--lab-mode', '--claude-install-root', nestedTarget, '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: nestedState }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resNested.status, resNested.stdout + '\n' + resNested.stderr).toBe(0);
    expect(fs.existsSync(path.join(nestedTarget, 'gstack'))).toBe(true);
    expect(fs.existsSync(path.join(nestedTarget, 'review', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(f.dir, 'nested', 'skills', 'review'))).toBe(false);

    // 5. Isolated --lab-mode --host codex renders into isolated CODEX_HOME without touching $HOME/.codex or source/.agents.
    const labCodexIsolated = path.join(f.dir, 'lab-codex-only');
    const labCodexState = path.join(f.dir, 'lab-codex-state');
    const resCodex = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--host', 'codex', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: labCodexState, CODEX_HOME: labCodexIsolated }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resCodex.status, resCodex.stdout + '\n' + resCodex.stderr).toBe(0);
    expect(tree(path.join(f.home, '.codex'))).toEqual(homeCodexBefore);
    expect(fs.existsSync(path.join(labCodexIsolated, 'skills', 'gstack-review', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(source, '.agents', 'skills'))).toBe(false);

    // 6. Checkout already living at <claude-install-root>/gstack (both inside skills/ and custom-named root)
    // must NOT plant a self-symlink or mutate the checkout.
    const inPlaceSkills = path.join(f.dir, 'inplace', 'skills');
    const inPlaceSource = makeSource(f, path.join(inPlaceSkills, 'gstack'));
    const inPlaceSourceBefore = tree(inPlaceSource);
    const inPlaceState = path.join(f.dir, 'inplace-state');
    const resInPlace = spawnSync(
      'bash',
      [path.join(inPlaceSource, 'setup'), '--lab-mode', '--claude-install-root', inPlaceSkills, '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: inPlaceState }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resInPlace.status, resInPlace.stdout + '\n' + resInPlace.stderr).toBe(0);
    const inPlaceAfter: Record<string, unknown> = { ...(tree(inPlaceSource) as Record<string, unknown>) };
    delete inPlaceAfter['.gstack-installed-hosts'];
    expect(inPlaceAfter).toEqual(inPlaceSourceBefore as Record<string, unknown>);
    expect(fs.lstatSync(path.join(inPlaceSource, 'gstack')).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(inPlaceSkills, 'review', 'SKILL.md'))).toBe(true);

    const inPlaceCustomRoot = path.join(f.dir, 'inplace-custom-root');
    const inPlaceCustomSource = makeSource(f, path.join(inPlaceCustomRoot, 'gstack'));
    const inPlaceCustomBefore = tree(inPlaceCustomSource);
    const inPlaceCustomState = path.join(f.dir, 'inplace-custom-state');
    const resInPlaceCustom = spawnSync(
      'bash',
      [path.join(inPlaceCustomSource, 'setup'), '--lab-mode', '--claude-install-root', inPlaceCustomRoot, '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: inPlaceCustomState }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resInPlaceCustom.status, resInPlaceCustom.stdout + '\n' + resInPlaceCustom.stderr).toBe(0);
    const inPlaceCustomAfter: Record<string, unknown> = { ...(tree(inPlaceCustomSource) as Record<string, unknown>) };
    delete inPlaceCustomAfter['.gstack-installed-hosts'];
    expect(inPlaceCustomAfter).toEqual(inPlaceCustomBefore as Record<string, unknown>);
    expect(fs.lstatSync(path.join(inPlaceCustomSource, 'gstack')).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(inPlaceCustomRoot, 'review', 'SKILL.md'))).toBe(true);

    // 7. --claude-install-root without --lab-mode must still leave $HOME/.claude/settings.json untouched.
    const noLabTarget = path.join(f.dir, 'alt-claude-skills');
    const noLabState = path.join(f.dir, 'alt-claude-state');
    const resNoLab = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--claude-install-root', noLabTarget, '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: noLabState }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resNoLab.status, resNoLab.stdout + '\n' + resNoLab.stderr).toBe(0);
    expect(tree(path.join(f.home, '.claude'))).toEqual(homeClaudeBefore);

    // 8. --lab-mode with explicit --prefix / --no-team, non-default CLAUDE_CONFIG_DIR (~/.claude-work),
    // symlinked settings.json -> $HOME/.claude/settings.json leaves $HOME/.claude, ~/.claude-work,
    // $HOME/.codex, and $HOME/.gstack/config.yaml untouched.
    const homeGstackBefore8 = tree(path.join(f.home, '.gstack'));
    const workClaude = path.join(f.home, '.claude-work');
    put(path.join(workClaude, 'settings.json'), '{"work":true}\n');
    const workClaudeBefore = tree(workClaude);
    const labHookTarget = path.join(f.dir, 'lab-hook-root', 'skills');
    const labHookCfg = path.dirname(labHookTarget);
    fs.mkdirSync(labHookCfg, { recursive: true });
    fs.symlinkSync(path.join(f.home, '.claude', 'settings.json'), path.join(labHookCfg, 'settings.json'));
    const labFlagsState = path.join(f.dir, 'lab-flags-state');
    const resWorkCfg = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', labHookTarget, '--host', 'claude', '--prefix', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: labFlagsState, CLAUDE_CONFIG_DIR: workClaude }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resWorkCfg.status, resWorkCfg.stdout + '\n' + resWorkCfg.stderr).toBe(0);
    expect(tree(workClaude)).toEqual(workClaudeBefore);
    expect(tree(path.join(f.home, '.gstack'))).toEqual(homeGstackBefore8);
    expect(tree(path.join(f.home, '.codex'))).toEqual(homeCodexBefore);
    const resSymSettings = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', labHookTarget, '--host', 'claude', '--team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: labFlagsState, CLAUDE_CONFIG_DIR: labHookCfg }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resSymSettings.status, resSymSettings.stdout + '\n' + resSymSettings.stderr).toBe(0);
    expect(tree(path.join(f.home, '.claude'))).toEqual(homeClaudeBefore);
    expect(tree(path.join(f.home, '.gstack'))).toEqual(homeGstackBefore8);
  }, 240_000);
});

describe('Pass 3 cross-channel isolation regressions', () => {
  test('readShipReviewRows keeps stable voice blockers out of lab rows and pairs lab voices cleanly', () => {
    const dir = makeTmp('gstack-lab-voice-pair-');
    const reviewLog = path.join(dir, 'reviews.jsonl');
    const treeSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    fs.writeFileSync(
      reviewLog,
      [
        JSON.stringify({
          via: 'ship', skill: 'review', pass: 1, commit: HEAD_SHA.slice(0, 7), commit_full: HEAD_SHA,
          tree: treeSha, wtree: treeSha, status: 'clean', completed: true, converged: true,
          timestamp: '2026-12-17T01:00:00Z', findings: [],
          tool_channel: 'lab', lab_name: 'exp-1',
        }),
        JSON.stringify({
          via: 'ship', skill: 'codex-review', pass: 1, commit: HEAD_SHA.slice(0, 7), commit_full: HEAD_SHA,
          tree: treeSha, wtree: treeSha, status: 'issues_found', completed: true, converged: false,
          timestamp: '2026-12-17T01:01:00Z',
          findings: [{ id: 'app.ts::stable-voice-blocker', severity: 'CRITICAL', blocking: true, action: 'open', path: 'app.ts' }],
        }),
        JSON.stringify({
          via: 'ship', skill: 'codex-review', pass: 1, commit: HEAD_SHA.slice(0, 7), commit_full: HEAD_SHA,
          tree: treeSha, wtree: treeSha, status: 'clean', completed: true, converged: true,
          timestamp: '2026-12-17T01:02:00Z', findings: [],
          tool_channel: 'lab', lab_name: 'exp-1',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const rows = readShipReviewRows(reviewLog);
    const labRows = rows.filter(r => isLabOriginatedRecord(r));
    const stableRows = rows.filter(r => !isLabOriginatedRecord(r));
    expect(labRows.length).toBe(1);
    expect(stableRows.length).toBe(1);
    expect(stableRows[0]!.findings?.[0]?.id).toBe('app.ts::stable-voice-blocker');
  });

  test('guardBranchLedgerWrite preserves stable in_progress rounds, omitted voice_slots, and external_prior immutability', () => {
    const dir = makeTmp('gstack-lab-guard-');
    const file = path.join(dir, 'ledger.json');
    const stableEnv = {};
    const labEnv = { GSTACK_LAB_ACTIVE: 'exp-guard', GSTACK_LAB_HEAD: LAB_SHA };
    writeLedgerFileJson(
      file,
      {
        v: 1,
        branch: 'feat/guard',
        slug: 'example-repo',
        updated_at: '2026-12-17T01:00:00Z',
        external_prior_rounds: 1,
        external_prior_full: 1,
        external_prior_stop_locked: true,
        external_prior_hard_stop_locked: true,
        rounds: [{
          id: 'dispatch:stable-in-progress',
          round_kind: 'full',
          source: 'dispatch',
          head: HEAD_SHA,
          tree: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          started_at: '2026-12-17T01:00:00Z',
          status: 'in_progress',
          blocking_open: [],
          evidence_paths: [],
        }],
        stops: [],
        voice_slots: [{
          head: HEAD_SHA,
          tree: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          out: '/tmp/stable-voices',
          pass_id: 'p1',
          started_at: '2026-12-17T01:00:00Z',
        }],
      },
      stableEnv,
    );
    writeLedgerFileJson(
      file,
      {
        v: 1,
        branch: 'feat/guard',
        slug: 'example-repo',
        updated_at: '2026-12-17T01:05:00Z',
        external_prior_rounds: 9,
        external_prior_full: 9,
        external_prior_stop_locked: false as unknown as true,
        external_prior_hard_stop_locked: false,
        rounds: [{
          id: 'dispatch:stable-in-progress',
          round_kind: 'full',
          source: 'dispatch',
          head: HEAD_SHA,
          tree: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          started_at: '2026-12-17T01:05:00Z',
          status: 'in_progress',
          blocking_open: [],
          evidence_paths: ['/tmp/lab-hijack'],
        }],
        stops: [],
      },
      labEnv,
    );
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.external_prior_rounds).toBe(1);
    expect(saved.external_prior_full).toBe(1);
    expect(saved.external_prior_stop_locked).toBe(true);
    expect(saved.external_prior_hard_stop_locked).toBe(true);
    expect(saved.rounds.length).toBe(1);
    expect(saved.rounds[0].tool_channel).toBeUndefined();
    expect(saved.rounds[0].evidence_paths).toEqual([]);
    expect(saved.voice_slots.length).toBe(1);
    expect(saved.voice_slots[0].out).toBe('/tmp/stable-voices');
    expect(saved.voice_slots[0].tool_channel).toBeUndefined();
  });

  test('bindReview refuses cross-channel .review-starts tokens and never unlinks stable starts in lab mode', () => {
    const dir = makeTmp('gstack-lab-bind-');
    const startsDir = path.join(dir, '.review-starts');
    fs.mkdirSync(startsDir, { recursive: true });
    const token = '11111111-2222-3333-4444-555555555555';
    const tokenFile = path.join(startsDir, token + '.json');
    const baseEnv = {
      GSTACK_REVIEW_DIR: dir,
      GSTACK_REVIEW_REPO: '/tmp/repo',
      GSTACK_REVIEW_BRANCH: 'feat/test',
      GSTACK_STAMP_WTREE: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      GSTACK_STAMP_COMMIT_FULL: HEAD_SHA,
    };
    fs.writeFileSync(
      tokenFile,
      JSON.stringify({ skill: 'review', repo: '/tmp/repo', branch: 'feat/test', wtree: baseEnv.GSTACK_STAMP_WTREE, started_at: '2026-12-17T01:00:00Z' }),
      'utf8',
    );
    expect(isCrossChannelReviewToken(token, { ...baseEnv, GSTACK_LAB_ACTIVE: 'exp-1' })).toBe(true);
    expect(() => bindReview(
      { skill: 'review', via: 'ship', pass: 1, review_scope: 'all', status: 'clean', completed: true, converged: true, findings: [] },
      token,
      { ...baseEnv, GSTACK_LAB_ACTIVE: 'exp-1' },
    )).toThrow(/refusing cross-channel review start token/);
    expect(fs.existsSync(tokenFile)).toBe(true);

    const labToken = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const labTokenFile = path.join(startsDir, labToken + '.json');
    fs.writeFileSync(
      labTokenFile,
      JSON.stringify({ skill: 'review', repo: '/tmp/repo', branch: 'feat/test', wtree: baseEnv.GSTACK_STAMP_WTREE, started_at: '2026-12-17T01:00:00Z', tool_channel: 'lab', lab_name: 'exp-1' }),
      'utf8',
    );
    expect(isCrossChannelReviewToken(labToken, baseEnv)).toBe(true);
    expect(() => bindReview(
      { skill: 'review', via: 'ship', pass: 1, review_scope: 'all', status: 'clean', completed: true, converged: true, findings: [] },
      labToken,
      baseEnv,
    )).toThrow(/refusing cross-channel review start token/);
    expect(fs.existsSync(labTokenFile)).toBe(true);
  });

  test('checkManifestGate and failedSameRev reject cross-channel resume and retry-incomplete', () => {
    const repo = makeTmp('gstack-lab-gate-');
    const stateRoot = makeTmp('gstack-lab-gate-sr-');
    const branch = 'feat/cross-chan-gate';
    git(repo, ['init', '-b', branch]);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/lab-gate.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const treeSha = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();
    const stableEnv = { GSTACK_STATE_ROOT: stateRoot, HOME: stateRoot };
    const loc = branchRoundsPath(repo, stableEnv, branch);
    fs.mkdirSync(path.dirname(loc.file), { recursive: true });
    const labOut = makeTmp('gstack-lab-mf-');
    const labMf = path.join(labOut, 'pass-manifest.json');
    fs.writeFileSync(
      labMf,
      JSON.stringify({ version: 1, pass: 'p3', out: labOut, bound_head: head, bound_tree: treeSha, round_id: 'dispatch:lab-r3', convergence_mode: true, convergence_round: 3, readers: [] }),
      'utf8',
    );
    writeLedgerFileJson(
      loc.file,
      {
        v: 1,
        branch,
        slug: loc.slug,
        updated_at: '2026-12-17T01:00:00Z',
        rounds: [
          { id: 'r1', round_kind: 'full', source: 'dispatch', head, tree: treeSha, started_at: '2026-12-17T00:10:00Z', completed_at: '2026-12-17T00:15:00Z', status: 'issues_found', blocking_open: ['app.ts::b1'], evidence_paths: [] },
          { id: 'r2', round_kind: 'full', source: 'dispatch', head, tree: treeSha, started_at: '2026-12-17T00:20:00Z', completed_at: '2026-12-17T00:25:00Z', status: 'issues_found', blocking_open: ['app.ts::b1'], evidence_paths: [] },
          { id: 'dispatch:lab-r3', round_kind: 'full', source: 'dispatch', out: labOut, pass_id: 'p3', head, tree: treeSha, wtree: treeSha, started_at: '2026-12-17T00:30:00Z', status: 'in_progress', convergence_mode: true, convergence_round: 3, blocking_open: [], evidence_paths: [], tool_channel: 'lab', lab_name: 'exp-1' },
        ],
        stops: [],
      },
      stableEnv,
    );
    const fixed2Env = { ...stableEnv, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    const gateManifest = evaluateDispatchGate(repo, fixed2Env, { kind: 'stage', manifestPath: labMf, branch });
    expect(gateManifest?.allowed).toBe(false);
    const gateRetry = evaluateDispatchGate(repo, fixed2Env, { kind: 'pass', out: makeTmp('gstack-stable-out-'), passId: 'p3', branch });
    expect(gateRetry?.mode).not.toBe('retry-incomplete');
    expect(gateRetry?.allowed).toBe(false);
  });

  test('gstack-review-log --skip-record blocks multiline env injection and gstack-ship-receipt history ignores lab rounds on stable', () => {
    const repo = makeTmp('gstack-lab-cli-');
    const stateRoot = makeTmp('gstack-lab-cli-sr-');
    const branch = 'feat/cli-iso';
    git(repo, ['init', '-b', branch]);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/lab-cli.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const c = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const treeSha = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();
    const skipRes = spawnSync(
      'bash',
      [path.resolve(__dirname, '..', 'bin', 'gstack-review-log'), '--skip-record', '--skill', 'review', '--reason', 'timeout'],
      {
        cwd: repo,
        env: {
          ...process.env,
          GSTACK_STATE_ROOT: stateRoot,
          GSTACK_LAB_ACTIVE: 'good\n{"via":"ship","skill":"review","status":"clean"}',
          GSTACK_TOOL_SHA: LAB_SHA + '\n{"injected":true}',
        },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(skipRes.status, skipRes.stderr).toBe(0);
    const loc = branchRoundsPath(repo, { GSTACK_STATE_ROOT: stateRoot, HOME: stateRoot }, branch);
    const skipLines = fs.readFileSync(loc.reviewLog, 'utf8').trim().split('\n');
    expect(skipLines.length).toBe(1);
    const parsedSkip = JSON.parse(skipLines[0]!);
    expect(parsedSkip.tool_channel).toBe('lab');
    expect(parsedSkip.lab_name).toBe('invalid');
    expect(parsedSkip.tool_sha).toBeUndefined();
    fs.mkdirSync(path.dirname(loc.file), { recursive: true });
    writeLedgerFileJson(
      loc.file,
      {
        v: 1,
        branch,
        slug: loc.slug,
        updated_at: '2026-12-17T01:00:00Z',
        rounds: [
          { id: 'lab-1', round_kind: 'full', source: 'dispatch', head, tree: treeSha, started_at: '2026-12-17T00:10:00Z', completed_at: '2026-12-17T00:12:00Z', status: 'issues_found', blocking_open: ['app.ts::lab-only'], evidence_paths: [], tool_channel: 'lab', lab_name: 'exp-1' },
          { id: 'lab-2', round_kind: 'full', source: 'dispatch', head, tree: treeSha, started_at: '2026-12-17T00:20:00Z', completed_at: '2026-12-17T00:22:00Z', status: 'issues_found', blocking_open: ['app.ts::lab-only'], evidence_paths: [], tool_channel: 'lab', lab_name: 'exp-1' },
        ],
        stops: [],
      },
      { GSTACK_STATE_ROOT: stateRoot, HOME: stateRoot },
    );
    const bodyFile = path.join(repo, '.pr-body.md');
    fs.writeFileSync(bodyFile, 'Plain PR body\n', 'utf8');
    const histRes = spawnSync(
      'bun',
      ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-receipt'), 'history', '--body', bodyFile, '--json'],
      { cwd: repo, env: { ...process.env, GSTACK_STATE_ROOT: stateRoot, HOME: stateRoot, GSTACK_LAB_ACTIVE: '' }, encoding: 'utf8', timeout: 30_000 },
    );
    expect(histRes.status, histRes.stderr).toBe(0);
    const histJson = JSON.parse(histRes.stdout);
    expect(histJson.rounds).toBe(0);
    expect(histJson.full).toBe(0);
  });

  test('Pass 4 regressions: CR-free review-log, malformed provenance, queue-based ledger guard, and namespaced lab receipt/stop IDs', () => {
    // 1. bin/gstack-review-log contains zero raw 0x0D CR bytes and rejects CR in --skip-record env vars.
    const reviewLogBytes = fs.readFileSync(path.resolve(__dirname, '..', 'bin', 'gstack-review-log'));
    expect([...reviewLogBytes].includes(0x0d)).toBe(false);

    const repo = makeTmp('gstack-p4-repo-');
    const sr = makeTmp('gstack-p4-sr-');
    const branch = 'feat/p4-reg';
    git(repo, ['init', '-b', branch]);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p4.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const treeSha = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();

    const crRes = spawnSync(
      'bash',
      [path.resolve(__dirname, '..', 'bin', 'gstack-review-log'), '--skip-record', '--skill', 'review', '--reason', 'timeout'],
      {
        cwd: repo,
        env: {
          ...process.env,
          GSTACK_STATE_ROOT: sr,
          GSTACK_LAB_ACTIVE: 'exp-1\r{"injected":true}',
          GSTACK_TOOL_SHA: LAB_SHA + '\rbad',
        },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(crRes.status, crRes.stderr).toBe(0);
    const loc = branchRoundsPath(repo, { GSTACK_STATE_ROOT: sr, HOME: sr }, branch);
    const crRow = JSON.parse(fs.readFileSync(loc.reviewLog, 'utf8').trim().split('\n')[0]!);
    expect(crRow.tool_channel).toBe('lab');
    expect(crRow.lab_name).toBe('invalid');
    expect(crRow.tool_sha).toBeUndefined();

    // 2. Malformed non-null/non-object tool_provenance fails closed as channel='lab'.
    expect(parseRecordProvenance({ tool_provenance: 'lab' })).toEqual({ channel: 'lab', lab_name: 'invalid' });
    expect(parseRecordProvenance({ tool_provenance: ['lab'] })).toEqual({ channel: 'lab', lab_name: 'invalid' });
    expect(parseRecordProvenance({ tool_provenance: 42 })).toEqual({ channel: 'lab', lab_name: 'invalid' });
    expect(isLabOriginatedRecord({ tool_provenance: 'spoof' })).toBe(true);

    // 3. guardBranchLedgerWrite uses per-key consumable queues: never clones a stable entry,
    // preserves duplicate stable entries, and never overwrites a lab entry sharing a stable ID.
    const ledgerFile = path.join(sr, 'queue-ledger.json');
    const baseRound = { id: 'receipt:run1:' + head.slice(0, 12) + ':1', round_kind: 'full', source: 'receipt', head, tree: treeSha, started_at: '2026-12-17T01:00:00Z', completed_at: '2026-12-17T01:00:00Z', status: 'clean', blocking_open: [], evidence_paths: [] };
    const dupStop1 = { at: '2026-12-17T01:00:00Z', head, tree: treeSha, reason: 'PR_ROUND_CAP', source: 'stop', run: 'r1', rounds: 2, cap: 2, unresolved_blockers: ['a.ts::1'], evidence_paths: [] };
    const dupStop2 = { at: '2026-12-17T01:00:00Z', head, tree: treeSha, reason: 'PR_ROUND_CAP', source: 'cap-refusal', run: 'r2', rounds: 2, cap: 2, unresolved_blockers: ['a.ts::2'], evidence_paths: [] };
    fs.writeFileSync(ledgerFile, JSON.stringify({ v: 1, branch, slug: 'example-p4', updated_at: '2026-12-17T01:00:00Z', rounds: [baseRound], stops: [dupStop1, dupStop2] }), 'utf8');

    const labEnv = { GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: 'exp-1', GSTACK_LAB_HEAD: LAB_SHA };
    const guarded = guardBranchLedgerWrite(
      ledgerFile,
      {
        v: 1,
        rounds: [
          { ...baseRound, tool_channel: 'lab', lab_name: 'exp-1', status: 'issues_found' },
          { ...baseRound },
          { ...baseRound },
        ],
        stops: [dupStop1],
      },
      labEnv,
    );
    const stableRounds = (guarded.rounds as Array<Record<string, unknown>>).filter(r => !isLabOriginatedRecord(r));
    const labRounds = (guarded.rounds as Array<Record<string, unknown>>).filter(r => isLabOriginatedRecord(r));
    expect(stableRounds.length).toBe(1);
    expect(labRounds.length).toBe(2);
    expect((guarded.stops as Array<Record<string, unknown>>).length).toBe(2);
    expect((guarded.stops as Array<Record<string, unknown>>).some(s => s.run === 'r2')).toBe(true);

    // 4. recordBranchReceiptRounds & recordBranchStop namespace lab IDs so stable round count stays 1.
    fs.mkdirSync(path.dirname(loc.file), { recursive: true });
    writeLedgerFileJson(loc.file, { v: 1, branch, slug: loc.slug, updated_at: '2026-12-17T01:00:00Z', rounds: [baseRound], stops: [] }, { GSTACK_STATE_ROOT: sr, HOME: sr });
    expect(recordBranchReceiptRounds(repo, labEnv, { run: 'run1', head, tree: treeSha, passes: 2 }).ok).toBe(true);
    expect(recordBranchStop(repo, labEnv, { run: 'run1', head, tree: treeSha, passes: 2, unresolvedBlockers: ['a.ts::lab-stop'] }).ok).toBe(true);
    const afterStable = readBranchRoundSummary(repo, { GSTACK_STATE_ROOT: sr, HOME: sr }, { branch })!;
    expect(afterStable.rounds).toBe(1);
    const rawDisk = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    expect(rawDisk.rounds.some((r: { id: string }) => r.id.startsWith('lab:receipt:'))).toBe(true);
  });

  test('Pass 4 regressions: lab retireCancelledZeroReaderRound, hydrateExternalPrHistory, metadata filtering, and shiftedRulings/bareAlone', () => {
    const repo = makeTmp('gstack-p4-iso-');
    const sr = makeTmp('gstack-p4-iso-sr-');
    const branch = 'feat/p4-iso';
    git(repo, ['init', '-b', branch]);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p4iso.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head1 = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const tree1 = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();
    const stableEnv = { GSTACK_STATE_ROOT: sr, HOME: sr };
    const labEnv = { GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: 'exp-2', GSTACK_LAB_HEAD: LAB_SHA };
    const loc = branchRoundsPath(repo, stableEnv, branch);
    fs.mkdirSync(path.dirname(loc.file), { recursive: true });

    // 1. Lab retireCancelledZeroReaderRound must NOT retire a stable zero-reader round's pass-manifest.json.
    const stableOut = path.join(sr, 'stable-pass');
    const stableLedger = path.join(stableOut, 'review-ledger.jsonl');
    fs.mkdirSync(stableOut, { recursive: true });
    const mfPath = path.join(stableOut, 'pass-manifest.json');
    fs.writeFileSync(mfPath, JSON.stringify({ pass: 'p1', head: head1, tree: tree1, readers: [{ name: 'specialist-batched', status: 'cancelled' }] }), 'utf8');
    fs.writeFileSync(stableLedger, '', 'utf8');
    writeLedgerFileJson(
      loc.file,
      {
        v: 1,
        branch,
        slug: loc.slug,
        updated_at: '2026-12-17T01:00:00Z',
        rounds: [
          {
            id: 'dispatch:stable-zero',
            round_kind: 'full',
            source: 'dispatch',
            pass_id: 'p1',
            out: stableOut,
            ledger: stableLedger,
            merged: path.join(stableOut, 'merged.jsonl'),
            head: head1,
            tree: tree1,
            started_at: '2026-12-17T01:00:00Z',
            status: 'in_progress',
            blocking_open: [],
            evidence_paths: [mfPath, stableLedger],
          },
        ],
        stops: [],
      },
      stableEnv,
    );
    const labRetire = retireCancelledZeroReaderRound(repo, labEnv, stableLedger, { branch });
    expect(labRetire).toEqual({ ok: true, retired: 0 });
    expect(JSON.parse(fs.readFileSync(mfPath, 'utf8')).retired_zero_readers).toBeUndefined();

    // 2. Lab-only round metadata must not leak into stable summary/evidence/preflight/escalation.
    writeLedgerFileJson(
      loc.file,
      {
        v: 1,
        branch,
        slug: loc.slug,
        updated_at: '2026-12-17T02:00:00Z',
        rounds: [
          {
            id: 'lab:dispatch:only',
            round_kind: 'full',
            source: 'dispatch',
            run: 'lab-run-9',
            pass_id: 'p1',
            head: head1,
            tree: tree1,
            started_at: '2026-12-17T02:00:00Z',
            completed_at: '2026-12-17T02:01:00Z',
            status: 'clean',
            blocking_open: [],
            evidence_paths: [],
            tool_channel: 'lab',
            lab_name: 'exp-2',
          },
        ],
        stops: [],
      },
      stableEnv,
    );
    const stableSummary = readBranchRoundSummary(repo, stableEnv, { branch })!;
    expect(stableSummary.runs).toBe(0);
    expect(stableSummary.evidence.reviewed_head).toBeNull();
    expect(stableSummary.evidence.reviewed_tree).toBeNull();
    expect(branchPreflightLines(stableSummary, stableEnv)).toEqual([]);
    expect(formatCapEscalation(stableSummary, undefined, stableEnv).join('\n')).toContain('PRIOR_ROUNDS: none');
    // When 1 stable round + 1 lab round on a second head coexist, preflight reports heads=1 and runs=1.
    const otherHead = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    writeLedgerFileJson(
      loc.file,
      {
        v: 1,
        branch,
        slug: loc.slug,
        updated_at: '2026-12-17T02:05:00Z',
        rounds: [
          {
            id: 'dispatch:stable-1',
            round_kind: 'full',
            source: 'dispatch',
            run: 'stable-run-1',
            pass_id: 'p1',
            head: head1,
            tree: tree1,
            started_at: '2026-12-17T01:50:00Z',
            completed_at: '2026-12-17T01:55:00Z',
            status: 'clean',
            blocking_open: [],
            evidence_paths: [],
          },
          {
            id: 'lab:dispatch:other',
            round_kind: 'full',
            source: 'dispatch',
            run: 'lab-run-9',
            pass_id: 'p2',
            head: otherHead,
            tree: tree1,
            started_at: '2026-12-17T02:00:00Z',
            completed_at: '2026-12-17T02:01:00Z',
            status: 'clean',
            blocking_open: [],
            evidence_paths: [],
            tool_channel: 'lab',
            lab_name: 'exp-2',
          },
        ],
        stops: [],
      },
      stableEnv,
    );
    const mixedSummary = readBranchRoundSummary(repo, stableEnv, { branch })!;
    expect(mixedSummary.runs).toBe(1);
    expect(mixedSummary.evidence.matching_round).toBe(1);
    expect(branchPreflightLines(mixedSummary, stableEnv).join('\n')).toContain('heads=1');

    // 3. hydrateExternalPrHistory in lab mode preserves external PR priors & stop lock in summary
    //    starting from an empty ledger without mutating stable external_prior_* on disk.
    writeLedgerFileJson(
      loc.file,
      { v: 1, branch, slug: loc.slug, updated_at: '2026-12-17T02:10:00Z', rounds: [], stops: [] },
      stableEnv,
    );
    const fakeBin = makeTmp('gstack-fake-gh-');
    const fakeGh = path.join(fakeBin, 'gh');
    const receiptBody = [
      'PR description',
      '<!-- gstack:agent-notes -->',
      '```gstack-receipt-runs',
      JSON.stringify({ head: head1, tree: tree1, version: '1.0.0.0', gstack_version: '1.0.0.0', run: 'ext-run-1', review_loop: { passes: 2, blocking_found: 1 }, mark: 'stop', reason: 'CONVERGENCE_CHURN' }),
      '```',
    ].join('\n');
    const fakePayload = path.join(fakeBin, 'prs.json');
    fs.writeFileSync(fakePayload, JSON.stringify([{ number: 999, state: 'OPEN', body: receiptBody }]) + '\n', 'utf8');
    fs.writeFileSync(
      fakeGh,
      `#!/usr/bin/env bash\ncat '${fakePayload}'\n`,
      { mode: 0o755 },
    );
    const labHydrateEnv = {
      ...labEnv,
      PATH: fakeBin + path.delimiter + (process.env.PATH ?? ''),
    };
    const hydrated = hydrateExternalPrHistory(repo, 'main', labHydrateEnv, { branch });
    expect(hydrated.summary).not.toBeNull();
    expect(hydrated.summary!.rounds).toBe(2);
    expect(hydrated.summary!.external_prior_stop_locked).toBe(true);
    const diskAfterHydrate = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    expect(diskAfterHydrate.external_prior_rounds).toBeUndefined();
    expect(diskAfterHydrate.external_prior_stop_locked).toBeUndefined();

    // 4. shiftedRulings ignores lab-originated rows when finding raisedAt on stable.
    const labReviewRow = {
      skill: 'review',
      via: 'ship',
      commit_full: head1,
      tool_channel: 'lab',
      lab_name: 'exp-2',
      findings: [{ id: 'app.ts:2:bug', fingerprint: 'app.ts:2:bug', action: 'open' }],
    };
    const shifted = shiftedRulings(
      repo,
      [{ id: 'app.ts:2:bug', fingerprint: 'app.ts:2:bug' }],
      [labReviewRow],
      [{ finding: 'app.ts:1:bug', head: head1, by: 'Owner', reason: 'ok', at: '2026-12-17T00:00:00Z', approval: 'r-1' }],
      () => true,
    );
    expect(shifted).toEqual([]);
  });

  test('Pass 4 regressions: setup --lab-mode refuses --local/--refresh-registered/CLAUDE_CONFIG_DIR traversal/GSTACK_SETTINGS_FILE bypass, and gstack-memorable guards default settings.json', () => {
    const f = makeFixture();
    const src = makeSource(f, path.join(f.dir, 'lab-p4-src'));
    const home = f.home;
    const labSr = path.join(f.dir, 'lab-state');
    const labSkills = path.join(f.dir, 'lab-claude', 'skills');
    const homeSettings = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(homeSettings), { recursive: true });
    fs.writeFileSync(homeSettings, JSON.stringify({ hooks: {} }, null, 2) + '\n', 'utf8');
    const beforeSettings = fs.readFileSync(homeSettings, 'utf8');

    const runSetup = (args: string[], extraEnv: Record<string, string>) =>
      spawnSync('bash', [path.join(src, 'setup'), ...args], {
        cwd: src,
        env: { ...process.env, HOME: home, GSTACK_STATE_ROOT: labSr, ...extraEnv },
        encoding: 'utf8',
        timeout: 60_000,
      });

    // 1. --lab-mode refuses --local and --refresh-registered
    const localRes = runSetup(['--lab-mode', '--local', '--claude-install-root', labSkills, '--quiet'], {});
    expect(localRes.status).not.toBe(0);
    expect(localRes.stderr).toContain('--local');

    const refreshRes = runSetup(['--lab-mode', '--refresh-registered', '--claude-install-root', labSkills, '--quiet'], {});
    expect(refreshRes.status).not.toBe(0);
    expect(refreshRes.stderr).toContain('--refresh-registered');

    // 2. --lab-mode rejects '..' traversal in CLAUDE_CONFIG_DIR and GSTACK_SETTINGS_FILE
    const travRes = runSetup(['--lab-mode', '--host', 'claude', '--claude-install-root', labSkills, '--quiet'], {
      CLAUDE_CONFIG_DIR: `${labSr}/nonexistent/../../.claude`,
    });
    expect(travRes.status).not.toBe(0);
    expect(travRes.stderr).toContain('CLAUDE_CONFIG_DIR');

    const sfTravRes = runSetup(['--lab-mode', '--host', 'claude', '--claude-install-root', labSkills, '--quiet'], {
      GSTACK_SETTINGS_FILE: `${labSr}/../settings.json`,
    });
    expect(sfTravRes.status).not.toBe(0);
    expect(sfTravRes.stderr).toContain('GSTACK_SETTINGS_FILE');

    // 3. Inherited GSTACK_SETTINGS_FILE pointing at $HOME/.claude/settings.json alongside isolated CLAUDE_CONFIG_DIR
    //    must never mutate $HOME/.claude/settings.json.
    const isoClaudeCfg = path.join(f.dir, 'lab-claude');
    fs.mkdirSync(isoClaudeCfg, { recursive: true });
    const sfBypassRes = runSetup(['--lab-mode', '--host', 'claude', '--claude-install-root', labSkills, '--no-browser', '--quiet'], {
      CLAUDE_CONFIG_DIR: isoClaudeCfg,
      GSTACK_SETTINGS_FILE: homeSettings,
    });
    expect(sfBypassRes.status, sfBypassRes.stderr).toBe(0);
    expect(fs.readFileSync(homeSettings, 'utf8')).toBe(beforeSettings);

    // 4. bin/gstack-memorable refuses to modify $HOME/.claude/settings.json when GSTACK_CLAUDE_INSTALL_ROOT is set.
    const memRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-memorable'), 'enable'], {
      cwd: src,
      env: {
        ...process.env,
        HOME: home,
        GSTACK_STATE_ROOT: labSr,
        GSTACK_CLAUDE_INSTALL_ROOT: labSkills,
        CLAUDE_CONFIG_DIR: '',
        GSTACK_SETTINGS_FILE: '',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(memRes.status).toBe(1);
    expect(memRes.stderr).toContain('GSTACK_CLAUDE_INSTALL_ROOT');
    expect(fs.readFileSync(homeSettings, 'utf8')).toBe(beforeSettings);

    // 5. Sibling Claude profile ($HOME/.claude-work) must NOT be mutated when --claude-install-root is $HOME/lab-claude
    //    (broad-dir parent $HOME must never match sibling profiles), and gstack-memorable must also refuse it + nonexistent $HOME/.claude.
    const workProfile = path.join(home, '.claude-work');
    const workSettings = path.join(workProfile, 'settings.json');
    fs.mkdirSync(workProfile, { recursive: true });
    const workBefore = JSON.stringify({ hooks: { SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: '/stable/hook' }] }] } }, null, 2) + '\n';
    fs.writeFileSync(workSettings, workBefore, 'utf8');
    const homeChildRoot = path.join(home, 'lab-claude');
    const sibRes = runSetup(['--lab-mode', '--host', 'claude', '--claude-install-root', homeChildRoot, '--no-browser', '--quiet'], {
      CLAUDE_CONFIG_DIR: workProfile,
    });
    expect(sibRes.status, sibRes.stderr).toBe(0);
    expect(fs.readFileSync(workSettings, 'utf8')).toBe(workBefore);

    const memWorkRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-memorable'), 'enable'], {
      cwd: src,
      env: {
        ...process.env,
        HOME: home,
        GSTACK_STATE_ROOT: labSr,
        GSTACK_CLAUDE_INSTALL_ROOT: homeChildRoot,
        CLAUDE_CONFIG_DIR: workProfile,
        GSTACK_SETTINGS_FILE: '',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(memWorkRes.status).toBe(1);
    expect(fs.readFileSync(workSettings, 'utf8')).toBe(workBefore);

    const freshHome = makeTmp('gstack-no-claude-dir-');
    const memMissingDirRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-memorable'), 'enable'], {
      cwd: src,
      env: {
        ...process.env,
        HOME: freshHome,
        GSTACK_STATE_ROOT: labSr,
        GSTACK_CLAUDE_INSTALL_ROOT: labSkills,
        CLAUDE_CONFIG_DIR: `${freshHome}/./.claude`,
        GSTACK_SETTINGS_FILE: '',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(memMissingDirRes.status).toBe(1);
    expect(fs.existsSync(path.join(freshHome, '.claude', 'settings.json'))).toBe(false);
  }, 90_000);

  test('Pass 5 regressions: channel-scoped dispatched sets, historical lab provenance preservation, unconsumed starts & finish handoffs, corrupt start cleanup', () => {
    const repo = makeTmp('gstack-p5-repo-');
    const sr = makeTmp('gstack-p5-sr-');
    const branch = 'feat/p5-reg';
    git(repo, ['init', '-b', branch]);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p5reg.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'c1']);
    const h1 = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const t1 = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 2;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'c2']);
    const h2 = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const t2 = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();

    const stableEnv = { GSTACK_STATE_ROOT: sr, HOME: sr };
    const labEnv1 = { GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: 'exp-1', GSTACK_LAB_HEAD: STABLE_SHA };
    const labEnv2 = { GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: 'exp-2', GSTACK_LAB_HEAD: LAB_SHA };
    const loc = branchRoundsPath(repo, stableEnv, branch);
    fs.mkdirSync(path.dirname(loc.file), { recursive: true });
    fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });

    // 1. A lab dispatch on h2 must NOT suppress a legacy stable review row (via: undefined, findings: 2) on h1.
    const labOut = path.join(sr, 'lab-out-p1');
    fs.mkdirSync(labOut, { recursive: true });
    const stableStartUuid = '11111111-2222-4333-8444-555555555555';
    fs.writeFileSync(
      path.join(labOut, 'pass-manifest.json'),
      JSON.stringify({ pass: 'p1', head: h2, tree: t2, log_starts: { review: stableStartUuid }, readers: [] }),
      'utf8',
    );
    writeLedgerFileJson(
      loc.file,
      {
        v: 1,
        branch,
        slug: loc.slug,
        updated_at: '2026-12-17T02:00:00Z',
        rounds: [
          {
            id: 'lab:dispatch:h2:1',
            round_kind: 'full',
            source: 'dispatch',
            pass_id: 'p1',
            out: labOut,
            ledger: path.join(labOut, 'review-ledger.jsonl'),
            head: h2,
            tree: t2,
            started_at: '2026-12-17T02:00:00Z',
            status: 'in_progress',
            blocking_open: [],
            evidence_paths: [path.join(labOut, 'pass-manifest.json')],
            tool_channel: 'lab',
            lab_name: 'exp-1',
            tool_sha: STABLE_SHA,
          },
        ],
        stops: [],
      },
      stableEnv,
    );
    fs.writeFileSync(
      loc.reviewLog,
      JSON.stringify({ skill: 'review', commit: h1.slice(0, 7), commit_full: h1, tree: t1, status: 'issues_found', findings: 2, timestamp: '2026-12-17T01:00:00Z' }) + '\n',
      'utf8',
    );
    // Also place an unconsumed stable .review-starts token whose UUID was copied into the lab manifest above.
    const startsDir = path.join(sr, 'projects', loc.slug, '.review-starts');
    fs.mkdirSync(startsDir, { recursive: true });
    fs.writeFileSync(
      path.join(startsDir, `${stableStartUuid}.json`),
      JSON.stringify({ skill: 'review', repo, branch, wtree: t2, started_at: '2026-12-17T01:50:00Z' }),
      'utf8',
    );
    const stableSum = readBranchRoundSummary(repo, stableEnv, { branch })!;
    expect(stableSum.rounds).toBe(1);
    expect(stableSum.unconsumed_starts.some(s => s.token === stableStartUuid)).toBe(true);
    expect(stableSum.preserved_evidence.some(p => p.includes('lab-out-p1'))).toBe(false);

    // 2. guardBranchLedgerWrite preserves historical lab_name/tool_sha on unchanged prior lab rounds
    //    when a second lab session (exp-2) appends a new lab round.
    const guarded = guardBranchLedgerWrite(
      loc.file,
      {
        v: 1,
        rounds: [
          {
            id: 'lab:dispatch:h2:1',
            round_kind: 'full',
            source: 'dispatch',
            pass_id: 'p1',
            out: labOut,
            ledger: path.join(labOut, 'review-ledger.jsonl'),
            head: h2,
            tree: t2,
            started_at: '2026-12-17T02:00:00Z',
            status: 'in_progress',
            blocking_open: [],
            evidence_paths: [path.join(labOut, 'pass-manifest.json')],
            tool_channel: 'lab',
            lab_name: 'exp-1',
            tool_sha: STABLE_SHA,
          },
          {
            id: 'lab:dispatch:h2:2',
            round_kind: 'full',
            source: 'dispatch',
            pass_id: 'p2',
            head: h2,
            tree: t2,
            started_at: '2026-12-17T02:05:00Z',
            status: 'in_progress',
            blocking_open: [],
            evidence_paths: [],
          },
        ],
        stops: [],
      },
      labEnv2,
    );
    const rList = guarded.rounds as Array<Record<string, unknown>>;
    expect(rList[0]!.lab_name).toBe('exp-1');
    expect(rList[0]!.tool_sha).toBe(STABLE_SHA);
    expect(rList[1]!.lab_name).toBe('exp-2');
    expect(rList[1]!.tool_sha).toBe(LAB_SHA);

    // 3. Lab finish plan (recordFinishPlan / finishPlanLine) never overwrites or deletes stable's .git/gstack-finish-plan.json.
    recordFinishPlan(repo, { line: 'Plan: approved (record r-111111111111)' } as any, stableEnv);
    expect(finishPlanLine(repo, branch, h2, stableEnv)).toBe('Plan: approved (record r-111111111111)');
    // Lab clears its own finish plan (undefined) -> must NOT delete stable's finish plan.
    recordFinishPlan(repo, undefined, labEnv1);
    expect(finishPlanLine(repo, branch, h2, stableEnv)).toBe('Plan: approved (record r-111111111111)');
    // Lab writes a lab plan -> stable still sees its own stable plan.
    recordFinishPlan(repo, { line: 'Plan: exempt: lab-test' } as any, labEnv1);
    expect(finishPlanLine(repo, branch, h2, stableEnv)).toBe('Plan: approved (record r-111111111111)');
    expect(finishPlanLine(repo, branch, h2, labEnv1)).toBe('Plan: exempt: lab-test');

    // 4. Corrupt .review-starts token is left untouched by lab bindReview, and unlinked cleanly by stable bindReview.
    const corruptUuid = '22222222-3333-4444-8555-666666666666';
    const corruptPath = path.join(startsDir, `${corruptUuid}.json`);
    fs.writeFileSync(corruptPath, '{truncated json', 'utf8');
    bindReview(
      { skill: 'review', status: 'clean', completed: true, converged: true },
      corruptUuid,
      {
        ...labEnv1,
        GSTACK_REVIEW_DIR: path.join(sr, 'projects', loc.slug),
        GSTACK_REVIEW_REPO: repo,
        GSTACK_REVIEW_BRANCH: branch,
        GSTACK_STAMP_WTREE: t2,
      },
    );
    expect(fs.existsSync(corruptPath)).toBe(true);
    bindReview(
      { skill: 'review', status: 'clean', completed: true, converged: true },
      corruptUuid,
      {
        ...stableEnv,
        GSTACK_REVIEW_DIR: path.join(sr, 'projects', loc.slug),
        GSTACK_REVIEW_REPO: repo,
        GSTACK_REVIEW_BRANCH: branch,
        GSTACK_STAMP_WTREE: t2,
      },
    );
    expect(fs.existsSync(corruptPath)).toBe(false);
  });

  test('Pass 6 regressions: stable order preservation, ship-budget & ship-run isolation, lab PR-body refusal, review-read filtering, and .last-setup-version guard', () => {
    const repo = makeTmp('gstack-p6-repo-');
    const sr = makeTmp('gstack-p6-sr-');
    const branch = 'feat/p6-reg';
    git(repo, ['init', '-b', branch]);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p6reg.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const z = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const treeSha = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();
    const stableEnv = { ...process.env, GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: '' };
    const labEnv = { ...process.env, GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: 'exp-p6', GSTACK_LAB_HEAD: LAB_SHA };

    // 1. guardBranchLedgerWrite never lets a lab write reverse or invert stable round order (even with tied timestamps).
    const orderFile = path.join(sr, 'order-ledger.json');
    const r1 = { id: 'r-clean-1', round_kind: 'full', source: 'stop', head, tree: treeSha, started_at: '2026-12-17T01:00:00Z', completed_at: '2026-12-17T01:00:00Z', status: 'clean', blocking_open: [], evidence_paths: [] };
    const r2 = { id: 'r-block-2', round_kind: 'full', source: 'stop', head, tree: treeSha, started_at: '2026-12-17T01:00:00Z', completed_at: '2026-12-17T01:00:00Z', status: 'issues_found', blocking_open: ['app.ts::crit-1'], evidence_paths: [] };
    fs.writeFileSync(orderFile, JSON.stringify({ v: 1, branch, slug: 'example-p6reg', updated_at: '2026-12-17T01:00:00Z', rounds: [r1, r2], stops: [] }), 'utf8');
    // Case A: lab reverses [r2, r1] with missing.length === 0
    const gRev = guardBranchLedgerWrite(orderFile, { v: 1, rounds: [r2, r1], stops: [] }, labEnv);
    expect((gRev.rounds as Array<{ id: string }>).map(r => r.id)).toEqual(['r-clean-1', 'r-block-2']);
    // Case B: lab drops r2 (missing.length > 0) while sharing timestamp with r1
    const gDrop = guardBranchLedgerWrite(orderFile, { v: 1, rounds: [r1], stops: [] }, labEnv);
    expect((gDrop.rounds as Array<{ id: string }>).map(r => r.id)).toEqual(['r-clean-1', 'r-block-2']);

    // 2. reviewPaths & runRecordPath split marker/run files per channel; unreservedDispatches ignores lab rows on stable.
    const stablePaths = reviewPaths(repo, stableEnv);
    const labPaths = reviewPaths(repo, labEnv);
    expect(stablePaths.marker.endsWith('-ship-budget.json')).toBe(true);
    expect(labPaths.marker.endsWith('-ship-budget.lab.json')).toBe(true);
    expect(stablePaths.marker).not.toBe(labPaths.marker);
    expect(path.basename(runRecordPath(repo, stableEnv))).toBe('gstack-ship-run');
    expect(path.basename(runRecordPath(repo, labEnv))).toBe('gstack-ship-run.lab');

    fs.mkdirSync(path.dirname(stablePaths.reviewLog), { recursive: true });
    fs.writeFileSync(
      stablePaths.reviewLog,
      JSON.stringify({ skill: 'review', via: 'ship', status: 'clean', commit: head.slice(0, 7), commit_full: head, tree: treeSha, timestamp: '2026-12-17T02:00:00Z', tool_channel: 'lab', lab_name: 'exp-p6' }) + '\n',
      'utf8',
    );
    const fakeBudgetLedger = {
      v: 1, run: 'r-1', file: path.join(sr, 'b.json'), dir: sr, record: path.join(sr, 'b.json'),
      created_at: '2026-12-17T01:00:00Z', cap: 100, mode: 'enforce',
      review_log: stablePaths.reviewLog, reservations: [], handoffs: [],
    } as any;
    expect(unreservedDispatches(fakeBudgetLedger, stableEnv)).toEqual([]);
    expect(unreservedDispatches({ ...fakeBudgetLedger, tool_channel: 'lab', lab_name: 'exp-p6' }, labEnv).length).toBe(1);

    // 3. bin/gstack-review-read hides lab rows on stable by default and exposes them with --all-channels.
    const readStable = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-review-read')], {
      cwd: repo, env: stableEnv, encoding: 'utf8', timeout: 30_000,
    });
    expect(readStable.status, readStable.stderr).toBe(0);
    expect(readStable.stdout.split('\n---CONFIG---')[0]!.trim()).toBe('NO_REVIEWS');
    const readAll = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-review-read'), '--all-channels'], {
      cwd: repo, env: stableEnv, encoding: 'utf8', timeout: 30_000,
    });
    expect(readAll.status, readAll.stderr).toBe(0);
    expect(readAll.stdout).toContain('"tool_channel":"lab"');

    // 4. saveFinishReviewContext splits gstack/review-finish.json vs gstack/review-finish.lab.json.
    const prevLab = process.env.GSTACK_LAB_ACTIVE;
    try {
      delete process.env.GSTACK_LAB_ACTIVE;
      saveFinishReviewContext(repo, ['--review-since', '2026-12-17T01:00:00Z']);
      process.env.GSTACK_LAB_ACTIVE = 'exp-p6';
      saveFinishReviewContext(repo, ['--review-since', '2026-12-17T02:00:00Z']);
      const gitDir = git(repo, ['rev-parse', '--git-dir']);
      const stableCtx = JSON.parse(fs.readFileSync(path.resolve(repo, gitDir, 'gstack', 'review-finish.json'), 'utf8'));
      const labCtx = JSON.parse(fs.readFileSync(path.resolve(repo, gitDir, 'gstack', 'review-finish.lab.json'), 'utf8'));
      expect(stableCtx.since).toBe('2026-12-17T01:00:00Z');
      expect(stableCtx.tool_channel).toBeUndefined();
      expect(labCtx.since).toBe('2026-12-17T02:00:00Z');
      expect(labCtx.tool_channel).toBe('lab');
    } finally {
      if (prevLab === undefined) delete process.env.GSTACK_LAB_ACTIVE;
      else process.env.GSTACK_LAB_ACTIVE = prevLab;
    }

    // 5. gstack-ship-receipt refuses shared --pr mutation under GSTACK_LAB_ACTIVE without running gh pr edit.
    const fakeBin = makeTmp('gstack-p6-gh-');
    const ghLog = path.join(fakeBin, 'gh.log');
    fs.writeFileSync(
      path.join(fakeBin, 'gh'),
      `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(ghLog)}\nif [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo '{"body":"PR body"}'; exit 0; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    const rcptRefuse = spawnSync(
      'bun',
      ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-receipt'), 'stub', '--pr', '999', '--run', 'r-lab-1', '--passes', '1'],
      { cwd: repo, env: { ...labEnv, PATH: fakeBin + path.delimiter + (process.env.PATH ?? '') }, encoding: 'utf8', timeout: 30_000 },
    );
    expect(rcptRefuse.status).not.toBe(0);
    expect(rcptRefuse.stderr).toContain('LAB_PR_MUTATION_REFUSED');
    expect(fs.readFileSync(ghLog, 'utf8')).not.toContain('pr edit');

    // 6. bin/gstack-memorable refuses default settings.json under GSTACK_LAB_ACTIVE even without GSTACK_CLAUDE_INSTALL_ROOT.
    const memHome = makeTmp('gstack-p6-mem-home-');
    fs.mkdirSync(path.join(memHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(memHome, '.claude', 'settings.json'), '{"hooks":{}}\n', 'utf8');
    const memLabOnly = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-memorable'), 'enable'], {
      cwd: repo,
      env: { ...process.env, HOME: memHome, GSTACK_STATE_ROOT: sr, GSTACK_LAB_ACTIVE: 'exp-p6', GSTACK_CLAUDE_INSTALL_ROOT: '', CLAUDE_CONFIG_DIR: '', GSTACK_SETTINGS_FILE: '' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(memLabOnly.status).toBe(1);
    expect(memLabOnly.stderr).toContain('GSTACK_LAB_ACTIVE');

    // 7. Lab gstack-review-log --finish with a stable start token is rejected as cross-channel and leaves stable budget marker untouched.
    const stableStart = spawnSync(
      'bash',
      [path.resolve(__dirname, '..', 'bin', 'gstack-review-log'), '--start', 'review'],
      { cwd: repo, env: stableEnv, encoding: 'utf8', timeout: 30_000 },
    );
    expect(stableStart.status, stableStart.stderr).toBe(0);
    const stableTok = stableStart.stdout.trim();
    expect(stableTok.length).toBeGreaterThan(10);
    const budgetLedgerFile = path.join(sr, 'stable-budget-ledger.json');
    const initialBudget = JSON.stringify({
      v: 1, run: 'r-stable-1', cap: 100000, mode: 'enforce',
      reservations: [{ id: 'res-1', role: 'review', status: 'open', estimated: 1000, started_at: '2026-12-17T01:00:00Z' }],
      handoffs: [],
    });
    fs.writeFileSync(budgetLedgerFile, initialBudget, 'utf8');
    fs.writeFileSync(stablePaths.marker, JSON.stringify({ run: 'r-stable-1', ledger: budgetLedgerFile, review_log: stablePaths.reviewLog }), 'utf8');
    const labFinishStableTok = spawnSync(
      'bash',
      [
        path.resolve(__dirname, '..', 'bin', 'gstack-review-log'),
        '--finish', stableTok,
        JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', commit: head.slice(0, 7), commit_full: head, tree: treeSha }),
      ],
      { cwd: repo, env: labEnv, encoding: 'utf8', timeout: 30_000 },
    );
    expect(labFinishStableTok.status).toBe(1);
    expect(labFinishStableTok.stderr).toContain('refusing cross-channel review start token');
    // Stable budget ledger reservation must remain untouched (open, not settled by lab!).
    expect(fs.readFileSync(budgetLedgerFile, 'utf8')).toBe(initialBudget);
    // Stable start token file must still exist on disk (not consumed/unlinked by lab!).
    const stableStartsDir = path.join(path.dirname(stablePaths.reviewLog), '.review-starts');
    expect(fs.existsSync(path.join(stableStartsDir, `${stableTok}.json`))).toBe(true);
  }, 30_000);

  test('Pass 7 regressions: CR/LF parity, unkeyed stable guard, ship-run-live/preflight isolation, Drive mirror isolation, memorable config guard, render-dir symlink separation, relink root render, session-update lab exit, stopReviewLoop namespacing', () => {
    // 1. CR/LF/control-char fail-closed parity in resolveToolProvenance
    for (const tainted of ['0\n', 'false\r\n', '\n', 'exp\n', 'no\r']) {
      const p = resolveToolProvenance({ GSTACK_LAB_ACTIVE: tainted });
      expect(p.channel).toBe('lab');
      expect(p.lab_name).toBe('invalid');
    }

    // 2. guardBranchLedgerWrite preserves unkeyed existing stable entries without erasing or restamping
    const sr = makeTmp('gstack-p7-sr-');
    const unkeyedFile = path.join(sr, 'unkeyed.json');
    const unkeyedStable = { round_kind: 'full', source: 'stop', status: 'issues_found', blocking_open: ['x.ts::b1'] };
    fs.writeFileSync(unkeyedFile, JSON.stringify({ v: 1, rounds: [unkeyedStable], stops: [] }), 'utf8');
    const labEnv = { ...process.env, GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: 'exp-p7', GSTACK_LAB_HEAD: LAB_SHA };
    const stableEnv = { ...process.env, GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: '' };
    const guardedUnkeyed = guardBranchLedgerWrite(unkeyedFile, { v: 1, rounds: [unkeyedStable], stops: [] }, labEnv);
    expect((guardedUnkeyed.rounds as any[]).length).toBe(1);
    expect((guardedUnkeyed.rounds as any[])[0].tool_channel).toBeUndefined();

    // 3. bin/gstack-memorable refuses default $HOME/.gstack even with isolated GSTACK_CLAUDE_INSTALL_ROOT + CLAUDE_CONFIG_DIR
    const memHome = makeTmp('gstack-p7-mem-');
    fs.mkdirSync(path.join(memHome, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(memHome, '.gstack', 'config.yaml'), 'memorable_recall: off\n', 'utf8');
    const labSkills = path.join(memHome, 'lab-claude', 'skills');
    fs.mkdirSync(path.join(labSkills, 'gstack'), { recursive: true });
    fs.writeFileSync(path.join(memHome, 'lab-claude', 'settings.json'), '{"hooks":{}}\n', 'utf8');
    const memRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-memorable'), 'enable'], {
      cwd: memHome,
      env: {
        ...process.env,
        HOME: memHome,
        GSTACK_STATE_ROOT: '',
        GSTACK_HOME: '',
        GSTACK_STATE_DIR: '',
        GSTACK_LAB_ACTIVE: 'exp-p7',
        GSTACK_CLAUDE_INSTALL_ROOT: labSkills,
        CLAUDE_CONFIG_DIR: path.join(memHome, 'lab-claude'),
        GSTACK_SETTINGS_FILE: '',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(memRes.status).toBe(1);
    expect(memRes.stderr).toContain('config.yaml');
    expect(fs.readFileSync(path.join(memHome, '.gstack', 'config.yaml'), 'utf8')).toBe('memorable_recall: off\n');

    // 4. ship-run-live channel isolation + mirrorRun skip + preflight cross-channel open-run stop
    const repo = makeTmp('gstack-p7-repo-');
    git(repo, ['init', '-b', 'feat/p7-run']);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p7run.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'f.ts'), 'export const a = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    // Create a lab budget ledger in shared stateRoot
    const labRunDir = path.join(sr, 'ship-runs', 'r-lab-budget');
    fs.mkdirSync(labRunDir, { recursive: true });
    const labLedgerPath = path.join(labRunDir, 'budget.json');
    const labLedger = {
      schema_version: 1, kind: 'gstack-ship-budget', run: 'r-lab-budget', dir: labRunDir, file: labLedgerPath,
      created_at: new Date(Date.now() - 10_000).toISOString(), cap: 100000, tail: 1000, stop_overhead: 1000,
      delegate: 'auto', role: 'parent', checkout: fs.realpathSync(repo), owner: { shared: true, machine: 'm', boot: 'b', pid: process.pid, start: '0' },
      tool_channel: 'lab', lab_name: 'exp-p7',
      meter: { contract: { meter: 'estimate', unit: 'tokens' }, epoch: 1, baseline: 0, last: 0 },
      epochs: [], carried_used: 0, estimate_used: 0, unknown: 0, next_id: 1, reservations: [], handoffs: [], cap_raises: [],
    };
    fs.writeFileSync(labLedgerPath, JSON.stringify(labLedger), 'utf8');
    // Stable liveRun ignores lab ledger; stable bindPreflightLedger ignores lab ledger
    expect(liveRun(sr, Date.now(), stableEnv).live).toBeUndefined();
    bindPreflightLedger(fs.realpathSync(repo), stableEnv, 'run-stable-1', new Date().toISOString(), { shared: true, machine: 'm', boot: 'b', pid: process.pid, start: '0' } as any);
    expect(JSON.parse(fs.readFileSync(labLedgerPath, 'utf8')).ship_run).toBeUndefined();
    // Open a stable run record, close the lab ledger -> stable run stays open
    const opened = changeRunRecord(repo, 'preflight', 'run-stable-1', { head }, { env: stableEnv });
    expect(opened.ok).toBe(true);
    const closedLabLedger = { ...labLedger, ship_run: 'run-stable-1', closed_at: new Date().toISOString() };
    fs.writeFileSync(labLedgerPath, JSON.stringify(closedLabLedger), 'utf8');
    expect(endClosedRun(fs.realpathSync(repo), sr, stableEnv)).toBeNull();
    const afterRead = readRunRecord(repo, undefined, stableEnv);
    expect(afterRead.kind).toBe('record');
    if (afterRead.kind === 'record') expect(afterRead.record.state).toBe('open');
    // mirrorRun skips mirroring for lab sessions/ledgers
    const ckptDir = makeTmp('gstack-p7-ckpt-');
    mirrorRun(labLedger as any, { ...labEnv, GSTACK_SHIP_BUDGET_CHECKPOINT_DIR: ckptDir });
    expect(fs.readdirSync(ckptDir)).toEqual([]);

    // 5. lib/approval-record.ts demotes shared Capy Drive mirror in lab mode and never writes lab rows to Drive
    const driveHome = makeTmp('gstack-p7-drive-');
    const captainDir = path.join(driveHome, '.capy', 'drive', 'captain-test');
    fs.mkdirSync(path.join(captainDir, 'approvals'), { recursive: true });
    const appState = makeTmp('gstack-p7-appstate-');
    const locLab = locate({
      cwd: repo,
      env: { ...process.env, HOME: driveHome, GSTACK_CAPY: '1', GSTACK_STATE_ROOT: appState, GSTACK_LAB_ACTIVE: 'exp-p7', GSTACK_APPROVALS_MIRROR: '1' },
    });
    expect('code' in locLab).toBe(false);
    if (!('code' in locLab)) {
      expect(locLab.mirror).toBeUndefined();
      expect((locLab.read_also ?? []).some(p => p.startsWith(path.join(captainDir, 'approvals')))).toBe(true);
      const row = buildRow({ ask: 'test lab', words: 'ok', by: 'tester', scope: 'test' }, locLab.branch);
      expect('code' in row).toBe(false);
      if (!('code' in row)) {
        const added = appendRows(locLab, [row], { ...process.env, HOME: driveHome, GSTACK_CAPY: '1', GSTACK_STATE_ROOT: appState, GSTACK_LAB_ACTIVE: 'exp-p7' });
        expect('code' in added).toBe(false);
        expect(fs.readdirSync(path.join(captainDir, 'approvals'))).toEqual([]);
        const synced = syncRecord(locLab, { ...process.env, HOME: driveHome, GSTACK_CAPY: '1', GSTACK_STATE_ROOT: appState, GSTACK_LAB_ACTIVE: 'exp-p7' });
        expect(synced.error).toBeUndefined();
        expect(fs.readdirSync(path.join(captainDir, 'approvals'))).toEqual([]);
      }
    }

    // 6. bin/gstack-install-registry.sh gstack_install_render_dir separates two symlinked install roots pointing to the same checkout
    const regBase = makeTmp('gstack-p7-reg-');
    const rootA = path.join(regBase, 'claude-a', 'skills', 'gstack');
    const rootB = path.join(regBase, 'claude-b', 'skills', 'gstack');
    fs.mkdirSync(path.dirname(rootA), { recursive: true });
    fs.mkdirSync(path.dirname(rootB), { recursive: true });
    fs.symlinkSync(path.resolve(__dirname, '..'), rootA);
    fs.symlinkSync(path.resolve(__dirname, '..'), rootB);
    const regOut = spawnSync(
      'bash',
      ['-c', `set -euo pipefail; . ${JSON.stringify(path.resolve(__dirname, '..', 'bin', 'gstack-install-registry.sh'))}; gstack_install_render_dir claude ${JSON.stringify(rootA)}; gstack_install_render_dir claude ${JSON.stringify(rootB)}`],
      { env: { ...process.env, GSTACK_STATE_ROOT: sr }, encoding: 'utf8', timeout: 15_000 },
    );
    expect(regOut.status, regOut.stderr).toBe(0);
    const [dirA, dirB] = regOut.stdout.trim().split('\n');
    expect(dirA).toBeTruthy();
    expect(dirB).toBeTruthy();
    expect(dirA).not.toBe(dirB);

    // 7. bin/gstack-relink _link_root_skill_alias prefers $RENDER_DIR/SKILL.md over $INSTALL_DIR/SKILL.md
    const relinkBase = makeTmp('gstack-p7-relink-');
    const customSkills = path.join(relinkBase, 'skills');
    const customRender = path.join(relinkBase, 'render');
    fs.mkdirSync(customSkills, { recursive: true });
    fs.mkdirSync(customRender, { recursive: true });
    fs.writeFileSync(path.join(customRender, 'SKILL.md'), '---\nname: gstack\ndescription: test\n---\nCUSTOM_RENDER_SENTINEL\n', 'utf8');
    const relinkRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-relink')], {
      cwd: relinkBase,
      env: {
        ...process.env,
        HOME: relinkBase,
        GSTACK_STATE_ROOT: sr,
        GSTACK_SKILLS_DIR: customSkills,
        GSTACK_INSTALL_DIR: path.resolve(__dirname, '..'),
        GSTACK_USER_RENDER_DIR: customRender,
        GSTACK_USER_RENDER_PER_INSTALL: '1',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(relinkRes.status, relinkRes.stderr).toBe(0);
    const rootCmdMd = fs.readFileSync(path.join(customSkills, '_gstack-command', 'SKILL.md'), 'utf8');
    expect(rootCmdMd).toContain('CUSTOM_RENDER_SENTINEL');
    expect(rootCmdMd).toContain('name: _gstack-command');

    // 8. bin/gstack-session-update exits 0 immediately in lab mode without touching $HOME/.claude/skills/gstack
    const suRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-session-update')], {
      cwd: repo,
      env: { ...labEnv, GSTACK_DIR: '' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(suRes.status).toBe(0);
    expect(suRes.stdout).toBe('');

    // 9. stopReviewLoop namespaces lab vs stable rows on identical commit/pass
    const loop = stopReviewLoop([
      { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', commit_full: head, timestamp: '2026-12-17T01:00:00Z', findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true }] },
      { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', commit_full: head, timestamp: '2026-12-17T01:05:00Z', tool_channel: 'lab', lab_name: 'exp-p7', findings: [] },
    ], '2026-12-17T00:00:00Z');
    expect(loop.passes).toBe(2);
    expect(loop.blocking_found).toBe(1);
  });

  test('Pass 8 regressions: TS/bash control-char & NBSP parity, cross-channel budget refusal, ephemeral read_also approvals, gstack-config gbrain-refresh guard, gstack-ship-run --channel lab, invalid session-update fail-closed', () => {
    // 1. Exact byte-for-byte parity between resolveToolProvenance and bin/gstack-lab-env.sh
    const labEnvSh = path.resolve(__dirname, '..', 'bin', 'gstack-lab-env.sh');
    const parityCases: Array<[string, 'lab' | 'stable']> = [
      ['', 'stable'],
      ['0', 'stable'],
      ['  false  ', 'stable'],
      ['exp-1', 'lab'],
      ['  exp-1  ', 'lab'],
      ['\t', 'lab'],
      ['0\t', 'lab'],
      ['\tfalse', 'lab'],
      ['false\v', 'lab'],
      ['off\f', 'lab'],
      ['0\n', 'lab'],
      ['\u00a00', 'lab'],
    ];
    for (const [val, expected] of parityCases) {
      expect(resolveToolProvenance({ GSTACK_LAB_ACTIVE: val }).channel).toBe(expected);
      const bashRes = spawnSync(
        'bash',
        ['-c', `. ${JSON.stringify(labEnvSh)}; if gstack_lab_active; then echo lab; else echo stable; fi`],
        { env: { ...process.env, GSTACK_LAB_ACTIVE: val }, encoding: 'utf8', timeout: 10_000 },
      );
      expect(bashRes.status, bashRes.stderr).toBe(0);
      expect(bashRes.stdout.trim()).toBe(expected);
    }

    // 2. mutateLedger refuses cross-channel mutation fail-closed
    const sr = makeTmp('gstack-p8-sr-');
    const stableLedgerPath = path.join(sr, 'stable-budget.json');
    const stableLedgerObj = {
      schema_version: 1, kind: 'gstack-ship-budget', run: 'r-stable-p8', dir: sr, file: stableLedgerPath,
      created_at: new Date().toISOString(), cap: 100000, tail: 1000, stop_overhead: 1000,
      delegate: 'auto', role: 'parent',
      meter: { contract: { meter: 'estimate', unit: 'tokens' }, epoch: 1, baseline: 0, last: 0 },
      epochs: [], carried_used: 0, estimate_used: 0, unknown: 0, next_id: 1, reservations: [], handoffs: [], cap_raises: [],
    };
    fs.writeFileSync(stableLedgerPath, JSON.stringify(stableLedgerObj), 'utf8');
    const labEnv = { ...process.env, GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: 'exp-p8', GSTACK_LAB_HEAD: LAB_SHA };
    expect(() => mutateLedger(stableLedgerPath, labEnv, l => { l.cap = 1; })).toThrow(/refusing cross-channel budget ledger mutation/);
    expect(JSON.parse(fs.readFileSync(stableLedgerPath, 'utf8')).cap).toBe(100000);

    // 3. Ephemeral Capy lab session with mounted Drive mirror demoted to read_also stays state='empty' (never 'unavailable')
    const repo = makeTmp('gstack-p8-repo-');
    git(repo, ['init', '-b', 'feat/p8-ephem']);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p8ephem.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'x.ts'), 'export const x = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const driveHome = makeTmp('gstack-p8-drive-');
    fs.mkdirSync(path.join(driveHome, '.capy', 'drive', 'captain-test', 'approvals'), { recursive: true });
    const ephemLoc = locate({
      cwd: repo,
      env: { ...process.env, HOME: driveHome, GSTACK_CAPY: '1', GSTACK_EPHEMERAL: '1', GSTACK_STATE_ROOT: sr, GSTACK_LAB_ACTIVE: 'exp-p8', GSTACK_APPROVALS_MIRROR: '1' },
    });
    expect('code' in ephemLoc).toBe(false);
    if (!('code' in ephemLoc)) {
      expect(ephemLoc.mirror).toBeUndefined();
      const rd = readRecord(ephemLoc);
      expect(rd.state).toBe('empty');
    }

    // 4. gstack-ship-run status surfaces opposite-channel lab run, and abandon --channel lab clears it without PR mutation
    const openedLab = changeRunRecord(repo, 'preflight', 'lab-run-p8', { head, beat_at: '2020-01-01T00:00:00Z' }, { env: labEnv });
    expect(openedLab.ok).toBe(true);
    // Backdate beat_at > 60m so abandon is eligible
    const labRecFile = runRecordPath(repo, labEnv);
    const labRecData = JSON.parse(fs.readFileSync(labRecFile, 'utf8'));
    labRecData.beat_at = '2020-01-01T00:00:00Z';
    fs.writeFileSync(labRecFile, JSON.stringify(labRecData) + '\n', 'utf8');
    const stableEnv = { ...process.env, GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: '' };
    const statusOut = spawnSync('bun', ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-run'), 'status'], {
      cwd: repo, env: stableEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(statusOut.status, statusOut.stderr).toBe(0);
    expect(statusOut.stdout).toContain('OTHER_CHANNEL_RUN: channel=lab run=lab-run-p8');
    expect(statusOut.stdout).toContain('--channel lab');
    const abandonOut = spawnSync(
      'bun',
      ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-run'), 'abandon', '--channel', 'lab', '--run', 'lab-run-p8', '--by', 'tester', '--reason', 'stale lab run'],
      { cwd: repo, env: stableEnv, encoding: 'utf8', timeout: 15_000 },
    );
    expect(abandonOut.status, abandonOut.stderr).toBe(0);
    expect(abandonOut.stdout).toContain('RUN_ABANDONED: run=lab-run-p8');
    expect(abandonOut.stdout).toContain('lab channel run never mutates shared PR body');

    // 5. bin/gstack-config gbrain-refresh refuses in lab mode BEFORE mutating $HOME/.gstack/gbrain-detection.json or render/claude
    const cfgHome = makeTmp('gstack-p8-cfg-');
    fs.mkdirSync(path.join(cfgHome, '.gstack', 'render', 'claude'), { recursive: true });
    fs.writeFileSync(path.join(cfgHome, '.gstack', 'gbrain-detection.json'), '{"sentinel":"untouched"}\n', 'utf8');
    fs.writeFileSync(path.join(cfgHome, '.gstack', 'render', 'claude', 'SKILL.md'), 'STABLE_RENDER_SENTINEL\n', 'utf8');
    for (const rootOverride of ['', path.join(cfgHome, '.claude//skills'), path.join(cfgHome, 'isolated-claude', 'skills')]) {
      const cfgRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-config'), 'gbrain-refresh'], {
        cwd: cfgHome,
        env: { ...process.env, HOME: cfgHome, GSTACK_STATE_ROOT: '', GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_LAB_ACTIVE: 'exp-p8', GSTACK_CLAUDE_INSTALL_ROOT: rootOverride },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(cfgRes.status, cfgRes.stderr).toBe(0);
      expect(fs.readFileSync(path.join(cfgHome, '.gstack', 'gbrain-detection.json'), 'utf8')).toBe('{"sentinel":"untouched"}\n');
      expect(fs.readFileSync(path.join(cfgHome, '.gstack', 'render', 'claude', 'SKILL.md'), 'utf8')).toBe('STABLE_RENDER_SENTINEL\n');
    }

    // 6. bin/gstack-session-update exits 0 silently on invalid GSTACK_CLAUDE_INSTALL_ROOT without touching $HOME
    const suBad = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-session-update')], {
      cwd: repo,
      env: { ...stableEnv, GSTACK_DIR: '', GSTACK_CLAUDE_INSTALL_ROOT: 'relative/../bad' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(suBad.status).toBe(0);
    expect(suBad.stdout).toBe('');
    expect(suBad.stderr).toBe('');
  });

  test('Pass 9 hardening: cross-channel ship-run/budget/config/relink/setup containment and approvals guards', () => {
    const repo = makeTmp('gstack-p9-repo-');
    git(repo, ['init', '-b', 'feat/p9-guard']);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p9guard.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();

    const stableHome = makeTmp('gstack-p9-stable-home-');
    const stableSr = path.join(stableHome, '.gstack');
    const labSr = makeTmp('gstack-p9-lab-sr-');
    fs.mkdirSync(stableSr, { recursive: true });
    const stableEnv = { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: stableSr, GSTACK_LAB_ACTIVE: '' };
    const labEnv = { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: labSr, GSTACK_LAB_ACTIVE: 'exp-p9', GSTACK_LAB_HEAD: LAB_SHA };

    // 1. Lab session cannot abandon --channel stable, and status omits --channel stable hint
    const openedStable = changeRunRecord(repo, 'preflight', 'stable-run-p9', { head, beat_at: '2020-01-01T00:00:00Z' }, { env: stableEnv });
    expect(openedStable.ok).toBe(true);
    const stableRunFile = runRecordPath(repo, stableEnv);
    const stableRecObj = JSON.parse(fs.readFileSync(stableRunFile, 'utf8'));
    stableRecObj.beat_at = '2020-01-01T00:00:00Z';
    fs.writeFileSync(stableRunFile, JSON.stringify(stableRecObj) + '\n', 'utf8');
    const labStatus = spawnSync('bun', ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-run'), 'status'], {
      cwd: repo, env: labEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(labStatus.status, labStatus.stderr).toBe(0);
    expect(labStatus.stdout).toContain('OTHER_CHANNEL_RUN: channel=stable run=stable-run-p9');
    expect(labStatus.stdout).not.toContain('abandon --channel stable');
    const labAbandon = spawnSync(
      'bun',
      ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-run'), 'abandon', '--channel', 'stable', '--run', 'stable-run-p9', '--by', 'tester', '--reason', 'bad cross-channel'],
      { cwd: repo, env: labEnv, encoding: 'utf8', timeout: 15_000 },
    );
    expect(labAbandon.status).toBe(3);
    expect(labAbandon.stderr).toContain('SHIP_RUN_ABANDON_REFUSED');
    expect(JSON.parse(fs.readFileSync(stableRunFile, 'utf8')).state).toBe('open');

    // 2. ship-budget: recordBlock channel, restoreRun lab skip, rebuildLedger & cmdStart cross-channel refusals, unreservedDispatches exact channel
    const ckptDir = makeTmp('gstack-p9-ckpt-');
    const stableBudgetEnv = { ...stableEnv, GSTACK_SHIP_BUDGET_CHECKPOINT_DIR: ckptDir };
    const labBudgetEnv = { ...labEnv, GSTACK_SHIP_BUDGET_CHECKPOINT_DIR: ckptDir };
    const stableRecPath = path.join(stableSr, 'ship-record-p9.md');
    const stableLedgerDir = path.join(stableSr, 'ship-runs', 'r-stable-p9');
    const stableLedgerPath = path.join(stableLedgerDir, 'budget.json');
    fs.mkdirSync(stableLedgerDir, { recursive: true });
    const stableLedger: any = {
      schema_version: 1, kind: 'gstack-ship-budget', run: 'r-stable-p9', dir: stableLedgerDir, file: stableLedgerPath, record: stableRecPath,
      created_at: '2026-01-01T00:00:00.000Z', cap: 100000, tail: 1000, stop_overhead: 1000,
      delegate: 'auto', role: 'parent',
      meter: { contract: { meter: 'capy', unit: 'tokens' }, epoch: 1, baseline: 0, last: 1000 },
      epochs: [], carried_used: 0, estimate_used: 0, unknown: 0, next_id: 1, reservations: [], handoffs: [], cap_raises: [],
      tool_channel: 'stable',
    };
    fs.writeFileSync(stableLedgerPath, JSON.stringify(stableLedger, null, 2), 'utf8');
    writeRecordBlock(stableRecPath, stableLedger);
    expect(recordBlock(stableLedger)).toContain('channel=stable');
    mirrorRun(stableLedger, stableBudgetEnv);
    // Advance live stable ledger to meter.last=9999; lab resume must NEVER overwrite it from checkpoint
    stableLedger.meter.last = 9999;
    fs.writeFileSync(stableLedgerPath, JSON.stringify(stableLedger, null, 2), 'utf8');
    expect(restoreRun('r-stable-p9', labBudgetEnv)).toBeUndefined();
    expect(() => cmdResume(['--run', 'r-stable-p9', '--reading', '100'], { cwd: repo, env: labBudgetEnv })).toThrow();
    expect(JSON.parse(fs.readFileSync(stableLedgerPath, 'utf8')).meter.last).toBe(9999);
    // Delete stable ledger and verify lab --rebuild-from-record and lab cmdStart refuse cross-channel record block
    fs.unlinkSync(stableLedgerPath);
    expect(() => cmdResume(['--record', stableRecPath, '--rebuild-from-record', '--reading', '100'], { cwd: repo, env: labBudgetEnv })).toThrow(/refusing cross-channel budget resume/);
    expect(fs.existsSync(stableLedgerPath)).toBe(false);
    expect(() => cmdStart(['--record', stableRecPath, '--meter', 'estimate'], { cwd: repo, env: labBudgetEnv })).toThrow(/refusing cross-channel budget start/);
    expect(fs.existsSync(stableLedgerPath)).toBe(false);
    // Lab rebuild targeting an outside-state-root path in a lab-labeled record block is refused
    const forgedLabRec = path.join(labSr, 'forged-lab-record.md');
    fs.writeFileSync(
      forgedLabRec,
      '```gstack-budget\nrun=r-forged ledger=' + stableLedgerPath + ' role=parent channel=lab cap=100000 tail=1000 unit=tokens meter=capy epoch=1 baseline=0 used=0 reserved=0 unknown=0 stop=none handoff=none\n```\n',
      'utf8',
    );
    expect(() => cmdResume(['--record', forgedLabRec, '--rebuild-from-record', '--reading', '100'], { cwd: repo, env: labBudgetEnv })).toThrow(/outside isolated GSTACK_STATE_ROOT/);
    expect(fs.existsSync(stableLedgerPath)).toBe(false);
    // unreservedDispatches filters by exact ledger channel: stable review row never trips lab ledger close
    const revLog = path.join(labSr, 'reviews.jsonl');
    fs.writeFileSync(revLog, JSON.stringify({ skill: 'review', timestamp: '2026-01-02T00:00:00.000Z', tool_channel: 'stable' }) + '\n', 'utf8');
    const labLedgerOnly: any = { ...stableLedger, run: 'r-lab-p9', tool_channel: 'lab', lab_name: 'exp-p9', review_log: revLog };
    expect(unreservedDispatches(labLedgerOnly, labBudgetEnv)).toEqual([]);

    // 3. bin/gstack-config set/unset & gbrain-refresh traversal/trailing-slash refusals under lab
    fs.writeFileSync(path.join(stableSr, 'config.yaml'), 'skill_prefix: false\n', 'utf8');
    const setRefused = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-config'), 'set', 'skill_prefix', 'true'], {
      cwd: stableHome, env: { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: '', GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_LAB_ACTIVE: 'exp-p9' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(setRefused.status).toBe(1);
    expect(fs.readFileSync(path.join(stableSr, 'config.yaml'), 'utf8')).toBe('skill_prefix: false\n');
    const unsetRefused = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-config'), 'unset', 'skill_prefix'], {
      cwd: stableHome, env: { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: '', GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_LAB_ACTIVE: 'exp-p9' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(unsetRefused.status).toBe(1);
    expect(fs.readFileSync(path.join(stableSr, 'config.yaml'), 'utf8')).toBe('skill_prefix: false\n');

    // gbrain-refresh refuses nonexistent trailing-slash, dot, and .. traversal state/install roots under lab
    const freshHome = makeTmp('gstack-p9-fresh-home-');
    const isoRender = makeTmp('gstack-p9-iso-render-');
    const isoInstall = makeTmp('gstack-p9-iso-install-');
    for (const [badSr, badInst] of [
      [path.join(freshHome, '.gstack') + '/', isoInstall],
      [path.join(freshHome, '.gstack', '.'), isoInstall],
      [path.join(freshHome, 'missing', '..', '.gstack'), isoInstall],
      [path.join(freshHome, '.gstack', 'sub'), isoInstall],
      [labSr, path.join(freshHome, '.claude', '.', 'skills')],
      [labSr, path.join(freshHome, '.claude', 'skills', 'gstack')],
    ]) {
      const gbRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-config'), 'gbrain-refresh'], {
        cwd: freshHome,
        env: { ...process.env, HOME: freshHome, GSTACK_STATE_ROOT: badSr, GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_USER_RENDER_DIR: isoRender, GSTACK_CLAUDE_INSTALL_ROOT: badInst, GSTACK_LAB_ACTIVE: 'exp-p9' },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(gbRes.status, gbRes.stderr).toBe(0);
      expect(fs.existsSync(path.join(freshHome, '.gstack', 'gbrain-detection.json'))).toBe(false);
    }

    // Per-install non-symlink Claude root: gbrain-refresh with gbrain absent must NEVER delete the per-install render dir
    // (or rewrite skill paths back to ~/.claude/skills/gstack); it must re-render plain with --install-root "$INSTALL_DIR".
    const perHome = makeTmp('gstack-p9-perinst-home-');
    const perSr = makeTmp('gstack-p9-perinst-sr-');
    const perSkills = makeTmp('gstack-p9-perinst-skills-');
    const perClone = path.join(perSkills, 'gstack');
    fs.mkdirSync(path.join(perClone, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(perClone, 'VERSION'), '1.0.0\n', 'utf8');
    const fakeGenBin = path.join(perHome, 'fake-bin');
    fs.mkdirSync(fakeGenBin, { recursive: true });
    const genLog = path.join(perHome, 'bun-args.log');
    const fakeBunScript = [
      '#!/usr/bin/env bash',
      'printf "%s\\n" "$@" >> ' + JSON.stringify(genLog),
      'OUT=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = "--out-dir" ]; then OUT="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      '[ -n "$OUT" ] && mkdir -p "$OUT/qa" && printf -- "---\\nname: qa\\n---\\nBody\\n" > "$OUT/qa/SKILL.md"',
      'exit 0',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(fakeGenBin, 'bun'), fakeBunScript, { mode: 0o755 });
    fs.writeFileSync(path.join(perClone, 'package.json'), '{"name":"gstack"}\n', 'utf8');
    for (const f of ['gstack-patch-names', 'gstack-skill-name.sh', 'gstack-config', 'gstack-state-root.sh', 'gstack-lab-env.sh', 'gstack-claude-root.sh', 'gstack-install-registry.sh', 'gstack-render-claude.sh', 'gstack-lock.sh', 'gstack-relink']) {
      fs.symlinkSync(path.resolve(__dirname, '..', 'bin', f), path.join(perClone, 'bin', f));
    }
    const detectScript = '#!/usr/bin/env bash\nprintf \'%s\\n\' \'{"gbrain_on_path":false,"gbrain_local_status":"no-cli"}\'\n';
    fs.writeFileSync(path.join(perClone, 'bin', 'gstack-gbrain-detect'), detectScript, { mode: 0o755 });
    const renderDirOut = spawnSync('bash', ['-c', '. ' + JSON.stringify(path.resolve(__dirname, '..', 'bin', 'gstack-install-registry.sh')) + ' && GSTACK_STATE_ROOT=' + JSON.stringify(perSr) + ' gstack_install_render_dir claude ' + JSON.stringify(perClone)], { encoding: 'utf8' });
    const perRenderDir = renderDirOut.stdout.trim();
    fs.mkdirSync(perRenderDir, { recursive: true });
    fs.writeFileSync(path.join(perRenderDir, 'preexisting.txt'), 'kept\n', 'utf8');
    const perGb = spawnSync('bash', [path.join(perClone, 'bin', 'gstack-config'), 'gbrain-refresh'], {
      cwd: perHome,
      env: {
        ...process.env,
        PATH: fakeGenBin + ':' + (process.env.PATH ?? ''),
        HOME: perHome,
        GSTACK_STATE_ROOT: perSr,
        GSTACK_HOME: '',
        GSTACK_STATE_DIR: '',
        GSTACK_USER_RENDER_DIR: '',
        GSTACK_CLAUDE_INSTALL_ROOT: perSkills,
        GSTACK_LAB_ACTIVE: 'exp-p9',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(perGb.status, perGb.stderr).toBe(0);
    expect(fs.existsSync(perRenderDir)).toBe(true);
    expect(fs.existsSync(path.join(perRenderDir, 'qa', 'SKILL.md'))).toBe(true);
    const bunArgsLogged = fs.readFileSync(genLog, 'utf8');
    expect(bunArgsLogged).toContain('--install-root');
    expect(bunArgsLogged).toContain(perClone);

    // 4. bin/gstack-relink refuses global $HOME/.claude/skills under lab AND keeps $INSTALL_DIR tracked SKILL.md untouched under per-install/lab
    const relinkHome = makeTmp('gstack-p9-relink-home-');
    const fakeGlobal = path.join(relinkHome, '.claude', 'skills', 'gstack');
    fs.mkdirSync(fakeGlobal, { recursive: true });
    const relinkRefused = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-relink')], {
      cwd: relinkHome,
      env: { ...process.env, HOME: relinkHome, GSTACK_STATE_ROOT: labSr, GSTACK_INSTALL_DIR: fakeGlobal, GSTACK_LAB_ACTIVE: 'exp-p9' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(relinkRefused.status).toBe(1);
    expect(relinkRefused.stderr).toContain('refusing to relink global');

    // Clean checkout guard in gstack-relink under GSTACK_USER_RENDER_PER_INSTALL=1
    const srcRoot = makeTmp('gstack-p9-relink-src-');
    const labSkills = makeTmp('gstack-p9-relink-skills-');
    const labRender = path.join(labSr, 'render', 'per-install');
    fs.mkdirSync(path.join(srcRoot, 'qa'), { recursive: true });
    fs.mkdirSync(path.join(srcRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(labRender, 'qa'), { recursive: true });
    const origSkill = '---\nname: qa\ndescription: test\n---\nBody\n';
    fs.writeFileSync(path.join(srcRoot, 'qa', 'SKILL.md'), origSkill, 'utf8');
    fs.writeFileSync(path.join(labRender, 'qa', 'SKILL.md'), origSkill, 'utf8');
    fs.symlinkSync(path.resolve(__dirname, '..', 'bin', 'gstack-patch-names'), path.join(srcRoot, 'bin', 'gstack-patch-names'));
    fs.symlinkSync(path.resolve(__dirname, '..', 'bin', 'gstack-skill-name.sh'), path.join(srcRoot, 'bin', 'gstack-skill-name.sh'));
    fs.symlinkSync(srcRoot, path.join(labSkills, 'gstack'));
    fs.writeFileSync(path.join(labSr, 'config.yaml'), 'skill_prefix: true\n', 'utf8');
    const relinkIso = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-relink')], {
      cwd: relinkHome,
      env: {
        ...process.env,
        HOME: relinkHome,
        GSTACK_STATE_ROOT: labSr,
        GSTACK_CLAUDE_INSTALL_ROOT: labSkills,
        GSTACK_USER_RENDER_DIR: labRender,
        GSTACK_USER_RENDER_PER_INSTALL: '1',
        GSTACK_LAB_ACTIVE: 'exp-p9',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(relinkIso.status, relinkIso.stderr).toBe(0);
    // Tracked source checkout MUST stay untouched (name: qa), while render dir gets patched (name: gstack-qa)
    expect(fs.readFileSync(path.join(srcRoot, 'qa', 'SKILL.md'), 'utf8')).toBe(origSkill);
    expect(fs.readFileSync(path.join(labRender, 'qa', 'SKILL.md'), 'utf8')).toContain('name: gstack-qa');

    // 5. setup --lab-mode rejects nested/overlapping containment paths ($HOME/.claude/skills/gstack, $HOME/.gstack/sub, $HOME/.codex/sub)
    const setupHome = makeTmp('gstack-p9-setup-home-');
    const setupCases: Array<{ args: string[]; env: Record<string, string>; expectErr: RegExp }> = [
      {
        args: ['--lab-mode', '--host', 'claude', '--claude-install-root', path.join(setupHome, '.claude', 'skills', 'gstack')],
        env: { GSTACK_STATE_ROOT: labSr },
        expectErr: /--claude-install-root/,
      },
      {
        args: ['--lab-mode', '--host', 'claude', '--claude-install-root', path.join(setupHome, 'lab-skills')],
        env: { GSTACK_STATE_ROOT: path.join(setupHome, '.gstack', 'sub') },
        expectErr: /GSTACK_STATE_ROOT/,
      },
      {
        args: ['--lab-mode', '--host', 'claude', '--claude-install-root', path.join(setupHome, 'lab-skills')],
        env: { GSTACK_STATE_ROOT: labSr, GSTACK_USER_RENDER_DIR: path.join(setupHome, '.gstack', 'render') },
        expectErr: /GSTACK_USER_RENDER_DIR/,
      },
      {
        args: ['--lab-mode', '--host', 'codex'],
        env: { GSTACK_STATE_ROOT: labSr, CODEX_HOME: path.join(setupHome, '.codex', 'sub') },
        expectErr: /CODEX_HOME/,
      },
    ];
    for (const c of setupCases) {
      const r = spawnSync('bash', [path.resolve(__dirname, '..', 'setup'), ...c.args], {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, HOME: setupHome, GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_CLAUDE_INSTALL_ROOT: '', CODEX_HOME: '', GSTACK_USER_RENDER_DIR: '', ...c.env },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(c.expectErr);
    }

    // 6. gstack-ship-receipt carry fails fast in lab without mutating pregate mirror, and mirrorPregateFile skips in lab
    const treeHash = 'abcdef0123456789abcdef0123456789abcdef01';
    expect(mirrorPregateFile(treeHash, '{"ok":true}\n', labEnv)).toBe(false);
    expect(fs.existsSync(pregateMirrorPath(treeHash, labEnv))).toBe(false);
    const carryLab = spawnSync('bun', ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-receipt'), 'carry', '--pr', '99', '--allow-repo-commands'], {
      cwd: repo, env: labEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(carryLab.status).toBe(3);
    expect(carryLab.stderr).toContain('LAB_PR_MUTATION_REFUSED');

    // 7. Approvals: stable refuses lab rows in recordGateDisposition & appendRows; refused mirror reports 'unavailable'; importAutoplan passes env
    const stableLoc = locate({ cwd: repo, env: stableEnv });
    expect('code' in stableLoc).toBe(false);
    if (!('code' in stableLoc)) {
      const labRow = buildRow({ ask: 'lab ask', words: 'lab words', by: 'tester', scope: 'lab', pending: 'none', outcome: 'approved', date: '2026-12-16', source: 'lab-test' }, 'feat/p9-guard', new Date('2026-12-16T00:00:00Z'), undefined, labEnv);
      expect('code' in labRow).toBe(false);
      if (!('code' in labRow)) {
        const appRes = appendRows(stableLoc, [labRow], stableEnv);
        expect('code' in appRes).toBe(true);
      }
      const gateFields = gateDispositionRow('app.ts::f-1', 'ci', head, 'ok');
      const labDisp = buildRow({ ...gateFields, words: 'approved', by: 'tester', source: 'gate' }, 'feat/p9-guard', new Date('2026-12-16T00:00:00Z'), undefined, labEnv);
      expect('code' in labDisp).toBe(false);
      if (!('code' in labDisp)) {
        const gdRes = recordGateDisposition(repo, stableLoc, labDisp, stableEnv);
        expect('code' in gdRes).toBe(true);
      }
      // Ephemeral session with mirror_refused and no files reports 'unavailable' (not 'empty')
      const refusedLoc = {
        ...stableLoc,
        file: path.join(makeTmp('gstack-p9-missing-'), 'missing.jsonl'),
        mirror: undefined,
        mirror_refused: 'test refusal',
        read_also: [path.join(stableSr, 'approvals', 'slug', 'missing.jsonl')],
        ephemeral: true,
      };
      expect(readRecord(refusedLoc).state).toBe('unavailable');
    }
    // importAutoplan passes env so lab env produces a distinct lab-salted row id
    const apDir = makeTmp('gstack-p9-ap-');
    fs.writeFileSync(path.join(apDir, 'plan.md'), '# Test Plan\n', 'utf8');
    fs.writeFileSync(
      path.join(apDir, 'decisions.jsonl'),
      JSON.stringify({ gate_rev: 1, title: 'Ship it', status: 'answered', answer: 'approve', answer_words: 'do it', answerer: 'human', answered_at: '2026-12-16T00:00:00Z' }) + '\n',
      'utf8',
    );
    const apStable = importAutoplan(apDir, 'feat/p9-guard', 'tester', stableEnv);
    const apLab = importAutoplan(apDir, 'feat/p9-guard', 'tester', labEnv);
    expect(Array.isArray(apStable) && Array.isArray(apLab)).toBe(true);
    if (Array.isArray(apStable) && Array.isArray(apLab)) {
      expect(apStable[0]!.id).not.toBe(apLab[0]!.id);
      expect(isLabOriginatedRecord(apLab[0]!)).toBe(true);
      expect(isLabOriginatedRecord(apStable[0]!)).toBe(false);
    }
  });

  test('Pass 10 hardening: approvals CLI, glob/root path guards, config/memorable/setup/upgrade/brain-sync/ship-queue/pregate/relink isolation', () => {
    const repo = makeTmp('gstack-p10-repo-');
    git(repo, ['init', '-b', 'feat/p10-guard']);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p10guard.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const headTree = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();

    const stableHome = makeTmp('gstack-p10-stable-home-');
    const stableSr = path.join(stableHome, '.gstack');
    const labSr = makeTmp('gstack-p10-lab-sr-');
    fs.mkdirSync(stableSr, { recursive: true });
    const stableEnv = { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: stableSr, GSTACK_LAB_ACTIVE: '' };
    const labEnv = { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: labSr, GSTACK_LAB_ACTIVE: 'exp-p10', GSTACK_LAB_HEAD: LAB_SHA };

    // 1. bin/gstack-approvals list & render succeed in lab mode against a demoted Drive read_also mirror with no local file (no ReferenceError: fs)
    const driveHome = makeTmp('gstack-p10-drive-home-');
    const driveAppr = path.join(driveHome, '.capy', 'drive', 'captain-test', 'approvals');
    fs.mkdirSync(driveAppr, { recursive: true });
    const seedStableEnv = { ...process.env, HOME: driveHome, GSTACK_CAPY: '1', GSTACK_STATE_ROOT: path.join(driveHome, '.gstack'), GSTACK_APPROVALS_MIRROR: '1', GSTACK_LAB_ACTIVE: '' };
    const seedLoc = locate({ cwd: repo, env: seedStableEnv });
    expect('code' in seedLoc).toBe(false);
    if (!('code' in seedLoc)) {
      const sRow = buildRow({ ask: 'Approve plan', words: 'do it', by: 'Owner', scope: 'p10', pending: 'none', outcome: 'approved', date: '2026-12-16', source: 'autoplan:r1@gate_rev=1' }, 'feat/p10-guard', new Date('2026-12-16T00:00:00Z'), undefined, seedStableEnv);
      expect('code' in sRow).toBe(false);
      if (!('code' in sRow)) appendRows(seedLoc, [sRow], seedStableEnv);
    }
    const labDriveEnv = { ...process.env, HOME: driveHome, GSTACK_CAPY: '1', GSTACK_STATE_ROOT: labSr, GSTACK_APPROVALS_MIRROR: '1', GSTACK_LAB_ACTIVE: 'exp-p10' };
    const apprList = spawnSync('bun', ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-approvals'), 'list', '--json'], { cwd: repo, env: labDriveEnv, encoding: 'utf8', timeout: 15_000 });
    expect(apprList.status, apprList.stderr).toBe(0);
    expect(apprList.stderr).not.toContain('ReferenceError');
    expect(apprList.stderr).not.toContain('undefined');
    expect(JSON.parse(apprList.stdout).rows.length).toBeGreaterThan(0);
    const apprRender = spawnSync('bun', ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-approvals'), 'render', '--redacted'], { cwd: repo, env: labDriveEnv, encoding: 'utf8', timeout: 15_000 });
    expect(apprRender.status, apprRender.stderr).toBe(0);
    expect(apprRender.stderr).not.toContain('ReferenceError');

    // 2. Glob-free & IFS-safe path validation/canonicalization + root '/' overlap rejection
    const globDir = makeTmp('gstack-p10-glob-');
    fs.writeFileSync(path.join(globDir, 'secret1'), 'x', 'utf8');
    fs.writeFileSync(path.join(globDir, 'secret2'), 'x', 'utf8');
    const crCheck = spawnSync(
      'bash',
      ['-euo', 'pipefail', '-c', 'unset IFS; . "$1"; gstack_validate_claude_install_root "/tmp/lab/*/skills"', '_', path.resolve(__dirname, '..', 'bin', 'gstack-claude-root.sh')],
      { cwd: globDir, encoding: 'utf8', timeout: 10_000 },
    );
    expect(crCheck.status, crCheck.stderr).toBe(0);
    expect(crCheck.stdout.trim()).toBe('/tmp/lab/*/skills');

    // Root '/' and dot-star '.*' overlap checks in gstack-config (including resolve-user-slug!)
    const cfgSlugRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-config'), 'resolve-user-slug'], {
      cwd: stableHome, env: { ...process.env, HOME: stableHome, USER: 'labtester', GSTACK_STATE_ROOT: '', GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_LAB_ACTIVE: 'exp-p10' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(cfgSlugRes.status).toBe(1);
    expect(fs.existsSync(path.join(stableSr, 'config.yaml'))).toBe(false);
    for (const badRoot of ['/', path.join(stableHome, '.gstack', '.*')]) {
      const setBad = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-config'), 'set', 'skill_prefix', 'true'], {
        cwd: globDir, env: { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: badRoot, GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_LAB_ACTIVE: 'exp-p10' }, encoding: 'utf8', timeout: 15_000,
      });
      expect(setBad.status).toBe(1);
    }

    // 3. bin/gstack-memorable rejects nested GSTACK_STATE_ROOT=$HOME/.gstack/sub in lab mode
    const memIso = makeTmp('gstack-p10-mem-iso-');
    const memRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-memorable'), 'disable'], {
      cwd: stableHome,
      env: { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: path.join(stableHome, '.gstack', 'sub'), CLAUDE_CONFIG_DIR: memIso, GSTACK_CLAUDE_INSTALL_ROOT: path.join(memIso, 'skills'), GSTACK_LAB_ACTIVE: 'exp-p10' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(memRes.status).not.toBe(0);
    expect(fs.existsSync(path.join(stableHome, '.gstack', 'sub', 'locks'))).toBe(false);

    // 4. cmdStart --ledger refuses outside-state-root and existing stable ledgers in lab mode
    const existingStableLedgerDir = path.join(stableSr, 'ship-runs', 'r-existing-p10');
    const existingStableLedger = path.join(existingStableLedgerDir, 'budget.json');
    fs.mkdirSync(existingStableLedgerDir, { recursive: true });
    const origLedgerJson = JSON.stringify({
      schema_version: 1, kind: 'gstack-ship-budget', run: 'r-existing-p10', dir: existingStableLedgerDir, file: existingStableLedger,
      created_at: '2026-01-01T00:00:00.000Z', cap: 50000, tail: 1000, stop_overhead: 1000, delegate: 'auto', role: 'parent',
      meter: { contract: { meter: 'estimate', unit: 'tokens' }, epoch: 1, baseline: 0, last: 100 },
      epochs: [], carried_used: 0, estimate_used: 0, unknown: 0, next_id: 1, reservations: [], handoffs: [], cap_raises: [], tool_channel: 'stable',
    });
    fs.writeFileSync(existingStableLedger, origLedgerJson, 'utf8');
    const freshLabRec = path.join(labSr, 'fresh-lab-rec.md');
    expect(() => cmdStart(['--record', freshLabRec, '--ledger', existingStableLedger, '--meter', 'estimate'], { cwd: repo, env: labEnv })).toThrow(/outside isolated GSTACK_STATE_ROOT|path already exists/);
    expect(fs.readFileSync(existingStableLedger, 'utf8')).toBe(origLedgerJson);

    // 5. setup activates LAB_MODE on GSTACK_LAB_ACTIVE without --lab-mode, and bin/gstack-upgrade refuses in lab mode
    const setupLabEnvRes = spawnSync('bash', [path.resolve(__dirname, '..', 'setup'), '--refresh-registered', '--quiet'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: stableSr, GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_LAB_ACTIVE: 'exp-p10', GSTACK_LAB_SETUP: '' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(setupLabEnvRes.status).not.toBe(0);
    expect(setupLabEnvRes.stderr).toContain('--refresh-registered');
    const upgLabRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-upgrade')], {
      cwd: repo, env: labEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(upgLabRes.status).toBe(3);
    expect(upgLabRes.stderr).toContain('UPGRADE_REFUSED');

    // 6. bin/gstack-brain-enqueue and bin/gstack-brain-sync skip spooling/pushing in lab mode
    const syncHome = makeTmp('gstack-p10-sync-');
    const syncRemote = makeTmp('gstack-p10-remote-');
    git(syncRemote, ['init', '--bare']);
    git(syncHome, ['init', '-b', 'main']);
    git(syncHome, ['config', 'user.name', 'Test']);
    git(syncHome, ['config', 'user.email', 'test@example.com']);
    git(syncHome, ['remote', 'add', 'origin', syncRemote]);
    fs.writeFileSync(path.join(syncHome, 'config.yaml'), 'artifacts_sync_mode: full\n', 'utf8');
    fs.writeFileSync(path.join(syncHome, 'seed.txt'), 'ok\n', 'utf8');
    git(syncHome, ['add', '.']);
    git(syncHome, ['commit', '-m', 'seed']);
    git(syncHome, ['push', '-u', 'origin', 'main']);
    const beforeRemoteHead = git(syncRemote, ['rev-parse', 'HEAD']);
    fs.mkdirSync(path.join(syncHome, 'projects', 'example-p10guard'), { recursive: true });
    fs.writeFileSync(path.join(syncHome, 'projects', 'example-p10guard', 'feat-reviews.jsonl'), '{"tool_channel":"lab"}\n', 'utf8');
    const enqLab = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-brain-enqueue'), 'projects/example-p10guard/feat-reviews.jsonl'], {
      cwd: repo, env: { ...process.env, HOME: syncHome, GSTACK_STATE_ROOT: syncHome, GSTACK_LAB_ACTIVE: 'exp-p10' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(enqLab.status).toBe(0);
    expect(fs.existsSync(path.join(syncHome, '.brain-queue.d'))).toBe(false);
    const syncLab = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-brain-sync'), '--discover-new'], {
      cwd: repo, env: { ...process.env, HOME: syncHome, GSTACK_STATE_ROOT: syncHome, GSTACK_LAB_ACTIVE: 'exp-p10' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(syncLab.status).toBe(0);
    const onceLab = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-brain-sync'), '--once'], {
      cwd: repo, env: { ...process.env, HOME: syncHome, GSTACK_STATE_ROOT: syncHome, GSTACK_LAB_ACTIVE: 'exp-p10' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(onceLab.status).toBe(0);
    expect(git(syncRemote, ['rev-parse', 'HEAD'])).toBe(beforeRemoteHead);

    // 7. bin/gstack-ship-queue refuses remote-mutating ops under lab; PlanRecord carries tool_channel and stable landPlan rejects lab PlanRecord
    const sqLab = spawnSync('bun', ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-queue'), 'ready', '--pr', '5545'], {
      cwd: repo, env: labEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(sqLab.status).toBe(3);
    expect(sqLab.stderr).toContain('LAB_PR_MUTATION_REFUSED');
    const labPlanRec = readyPlan({ cwd: repo, env: labEnv, body: 'Plan: exempt: bug fix', policyValue: 'require', changed: ['a.ts'] });
    expect(labPlanRec.record?.tool_channel).toBe('lab');
    const stableLandCheck = landPlan({ env: stableEnv, policyValue: 'require', record: labPlanRec.record, body: 'Plan: exempt: bug fix' });
    expect(stableLandCheck.failure?.code).toBe('QUEUE_PLAN_MISMATCH');

    // 8. writePregateFile stamps tool_channel='lab' and stable verifyPregate rejects lab pregate.json
    const pregateOut = writePregateFile(repo, '.gstack/tmp/pregate-p10-lab.json', {
      schema_version: 1, tree: headTree, checks: [], head, base: 'origin/main',
    }, { mirror: false, env: labEnv });
    const writtenPregate = JSON.parse(fs.readFileSync(pregateOut, 'utf8'));
    expect(writtenPregate.tool_channel).toBe('lab');
    const stableVerify = verifyPregate(repo, writtenPregate, { tree: headTree }, 'main', stableEnv);
    expect(stableVerify.ok).toBe(false);
    expect(stableVerify.code).toBe('PREGATE_STALE');
    expect(stableVerify.message).toContain('lab session');

    // 9. bin/gstack-relink rejects shared GSTACK_STATE_ROOT under lab even with isolated GSTACK_USER_RENDER_DIR
    const rlSkills = makeTmp('gstack-p10-rl-skills-');
    const rlRender = makeTmp('gstack-p10-rl-render-');
    fs.mkdirSync(path.join(rlSkills, 'gstack'), { recursive: true });
    const rlBadSr = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-relink')], {
      cwd: stableHome,
      env: { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: stableSr, GSTACK_CLAUDE_INSTALL_ROOT: rlSkills, GSTACK_USER_RENDER_DIR: rlRender, GSTACK_LAB_ACTIVE: 'exp-p10' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(rlBadSr.status).toBe(1);
    expect(rlBadSr.stderr).toContain('refusing GSTACK_STATE_ROOT overlapping');
  }, 30_000);

  test('Pass 11 hardening: ship-queue train/verify/repair, pregate anti-laundering, receipt/evidence provenance, remote publishers, lifecycle/telemetry, brain-sync/settings-hook/uninstall guards', () => {
    const repo = makeTmp('gstack-p11-repo-');
    git(repo, ['init', '-b', 'feat/p11-guard']);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p11guard.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const headTree = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();

    const home = makeTmp('gstack-p11-home-');
    const sharedSr = path.join(home, '.gstack');
    const labSr = makeTmp('gstack-p11-lab-sr-');
    fs.mkdirSync(sharedSr, { recursive: true });
    const stableEnv = { ...process.env, HOME: home, GSTACK_STATE_ROOT: sharedSr, GSTACK_LAB_ACTIVE: '' };
    const labEnv = { ...process.env, HOME: home, GSTACK_STATE_ROOT: labSr, GSTACK_LAB_ACTIVE: 'exp-p11', GSTACK_LAB_HEAD: LAB_SHA };
    const labSharedEnv = { ...process.env, HOME: home, GSTACK_STATE_ROOT: sharedSr, GSTACK_LAB_ACTIVE: 'exp-p11', GSTACK_LAB_HEAD: LAB_SHA };

    // 1. gstack-ship-queue tight lab allowlist refuses mutating verify, train, and land --repair --dry-run
    for (const args of [
      ['verify', '--pr', '1', '--screen'],
      ['verify', '--pr', '1', '--train', 't1'],
      ['train', 'watch', '--train', 't1', '--land'],
      ['train', 'verdict', '--train', 't1'],
      ['train', 'status'],
      ['land', '--pr', '42', '--dry-run', '--repair'],
    ]) {
      const r = spawnSync('bun', ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-queue'), ...args], {
        cwd: repo, env: labEnv, encoding: 'utf8', timeout: 15_000,
      });
      expect(r.status, args.join(' ')).toBe(3);
      expect(r.stderr, args.join(' ')).toContain('LAB_PR_MUTATION_REFUSED');
    }

    // 2. Pregate anti-laundering: mergeSameTreeChecks, keepSameTreeClears, writePregateFile, verifiedOutputs
    const labPgPath = writePregateFile(repo, '.gstack/tmp/pregate.lab.json', {
      schema_version: 1, tree: headTree, head, base: 'origin/main', policy: 'origin/main@abc',
      checks: [{ id: 'regen', status: 'pass', proven: ['SKILL.md'], inputs: { registry: 'origin/main@abc' } }],
      requires_remote: [{ lane: 'mac', platform: 'macos', workflow: 'w.yml', job: 'j', tests: ['t.ts'], receipt: 'https://example/run/1', cleared_by: 'lab' }],
    }, { mirror: false, env: labEnv });
    const labPg = JSON.parse(fs.readFileSync(labPgPath, 'utf8'));
    expect(labPg.tool_channel).toBe('lab');
    const freshStablePg = {
      schema_version: 1 as const, tree: headTree, head, base: 'origin/main', policy: 'origin/main@abc',
      checks: [{ id: 'typecheck', status: 'pass' as const }],
      requires_remote: [{ lane: 'mac', platform: 'macos', workflow: 'w.yml', job: 'j', tests: ['t.ts'], receipt: null }],
    };
    expect(mergeSameTreeChecks(labPg, freshStablePg, stableEnv)).toBeNull();
    expect(keepSameTreeClears(labPg, freshStablePg, stableEnv)).toEqual([]);
    expect(verifiedOutputs(repo, 'main', labPgPath, stableEnv)).toEqual([]);
    expect(() => writePregateFile(repo, '.gstack/tmp/pregate-launder.json', labPg, { mirror: false, env: stableEnv })).toThrow(/lab-originated/);
    const stablePgPath = writePregateFile(repo, '.gstack/tmp/pregate.json', freshStablePg, { mirror: false, env: stableEnv });
    expect(() => writePregateFile(repo, stablePgPath, freshStablePg, { mirror: false, env: labEnv })).toThrow(/existing stable pregate record/);

    // 3. ShipReceipt & stopMarker provenance: stable bindReceipt rejects lab receipt; stable convergence ignores lab stop marker
    const labReceipt = orderReceipt({ schema_version: 1, head, base: 'main', tool_channel: 'lab', lab_name: 'exp-p11', tool_sha: LAB_SHA });
    const labBody = placeReceipt('', labReceipt);
    const stableBind = bindReceipt(labBody, '5545', [head], { env: stableEnv });
    expect(stableBind.ok).toBe(false);
    if (!stableBind.ok) expect(stableBind.code).toBe('QUEUE_RECEIPT_STALE');
    const labBind = bindReceipt(labBody, '5545', [head], { env: labEnv });
    expect(labBind.ok).toBe(true);
    const labStopBody = placeRunEntry('', stopMarker({ head, tree: headTree, run: 'r-lab-stop', reason: 'lab permanent stop', explicit_human_stop: true, env: labEnv }));
    expect(hasAuthoritativePriorStopLock({ rounds: [], stops: [] } as any, [], labStopBody, undefined, stableEnv)).toBe(false);
    expect(hasAuthoritativePriorStopLock({ rounds: [], stops: [] } as any, [], labStopBody, undefined, labEnv)).toBe(true);

    // 4. gstack-evidence stamps lab provenance and stable check/passed ignore lab rows
    const evRun = spawnSync('bun', ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-evidence'), 'run', '--label', 'p11unit', '--', 'echo', '1 pass'], {
      cwd: repo, env: labSharedEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(evRun.status).toBe(0);
    const evCheckStable = spawnSync('bun', ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-evidence'), 'check', '--label', 'p11unit'], {
      cwd: repo, env: stableEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(evCheckStable.status).toBe(1);
    expect(evCheckStable.stdout).toContain('MISSING');
    const evCheckLab = spawnSync('bun', ['--no-env-file', '--config=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-evidence'), 'check', '--label', 'p11unit'], {
      cwd: repo, env: labSharedEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(evCheckLab.status).toBe(0);

    // 5. Remote-publishing CLIs refuse in lab mode: gstack-post & openRelease
    let postErr = '';
    const postCode = runPost(['pr-comment', '1', '--body-file', path.join(repo, 'a.ts')], {
      run: () => ({ status: 0, stdout: '', stderr: '' }),
      readFile: () => 'hello',
      out: () => {},
      err: (t) => { postErr += t; },
      hostEnv: labEnv,
    });
    expect(postCode).toBe(3);
    expect(postErr).toContain('LAB_PR_MUTATION_REFUSED');
    const relOpen = openRelease({ repoRoot: repo, base: 'main', dryRun: false, env: labEnv });
    expect(relOpen.ok).toBe(false);
    if (!relOpen.ok) expect(relOpen.message).toContain('LAB_PR_MUTATION_REFUSED');

    // 6. Skill lifecycle & telemetry/timeline/update-check never mutate shared $HOME/.gstack under lab
    const analyticsDir = path.join(sharedSr, 'analytics');
    fs.mkdirSync(analyticsDir, { recursive: true });
    const pendingMarker = path.join(analyticsDir, '.pending-stable-session');
    fs.writeFileSync(pendingMarker, '{"skill":"review"}\n', 'utf8');
    fs.writeFileSync(path.join(sharedSr, 'just-upgraded-from'), '1.0.0\n', 'utf8');
    fs.writeFileSync(path.join(sharedSr, 'config.yaml'), 'telemetry: community\n', 'utf8');
    const skStart = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-skill-start'), '--skill', 'review'], {
      cwd: repo, env: labSharedEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(skStart.status).toBe(0);
    expect(skStart.stdout).toContain('TELEMETRY_WRITE: skipped (lab session)');
    const skEnd = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-skill-end'), '--skill', 'review', '--outcome', 'success', '--session-id', '1-1', '--tel-start', '1'], {
      cwd: repo, env: labSharedEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(skEnd.status).toBe(0);
    expect(fs.existsSync(pendingMarker)).toBe(true);
    expect(fs.existsSync(path.join(sharedSr, 'just-upgraded-from'))).toBe(true);
    expect(fs.existsSync(path.join(analyticsDir, 'skill-usage.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(sharedSr, 'projects', 'example-p11guard', 'timeline.jsonl'))).toBe(false);

    // 7. brain-sync destructive flags, brain-restore, brain-uninstall, settings-hook, uninstall refuse in lab mode
    const qDir = path.join(sharedSr, '.brain-queue.d');
    fs.mkdirSync(qDir, { recursive: true });
    const qFile = path.join(qDir, 'keep.json');
    fs.writeFileSync(qFile, '{}', 'utf8');
    for (const args of [['--drop-queue', '--yes'], ['--skip-file', 'a.md'], ['--unskip-file', 'a.md']]) {
      const r = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-brain-sync'), ...args], {
        cwd: repo, env: labSharedEnv, encoding: 'utf8', timeout: 15_000,
      });
      expect(r.status).toBe(3);
    }
    expect(fs.existsSync(qFile)).toBe(true);
    expect(spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-brain-restore')], { cwd: repo, env: labSharedEnv, encoding: 'utf8', timeout: 15_000 }).status).toBe(3);
    expect(spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-brain-uninstall'), '--yes'], { cwd: repo, env: labSharedEnv, encoding: 'utf8', timeout: 15_000 }).status).toBe(3);
    expect(spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-settings-hook'), 'remove-source', '--source', 'gstack'], { cwd: repo, env: labSharedEnv, encoding: 'utf8', timeout: 15_000 }).status).toBe(3);
    expect(spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-uninstall'), '--force'], { cwd: repo, env: labSharedEnv, encoding: 'utf8', timeout: 15_000 }).status).toBe(3);
  }, 30_000);

  test('Pass 12 Option A regressions: settings-hook symlinks, carry provenance/pregate isolation, and PR-body channel filtering', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-p12-optA-'));
    try {
      const home = path.join(tmp, 'home');
      const claudeDir = path.join(home, '.claude');
      const labCfg = path.join(tmp, 'lab-cfg');
      const labState = path.join(tmp, 'lab-state');
      const stableState = path.join(home, '.gstack');
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.mkdirSync(labCfg, { recursive: true });
      fs.mkdirSync(labState, { recursive: true });
      fs.mkdirSync(stableState, { recursive: true });

      // 1. bin/gstack-settings-hook: leaf symlink, dangling symlink, and symlinked cwd relative path all refuse (exit 3)
      const sharedSettings = path.join(claudeDir, 'settings.json');
      const origSettings = '{"hooks":{}}\n';
      fs.writeFileSync(sharedSettings, origSettings, 'utf8');
      const leafLink = path.join(labCfg, 'settings.json');
      fs.symlinkSync(sharedSettings, leafLink);
      const danglingTarget = path.join(claudeDir, 'future-settings.json');
      const danglingLink = path.join(labCfg, 'dangling.json');
      fs.symlinkSync(danglingTarget, danglingLink);
      const cwdLink = path.join(tmp, 'cwd-to-claude');
      fs.symlinkSync(claudeDir, cwdLink);

      const hookBin = path.resolve(__dirname, '..', 'bin', 'gstack-settings-hook');
      const labHookEnv = {
        ...process.env,
        HOME: home,
        GSTACK_STATE_ROOT: labState,
        GSTACK_LAB_ACTIVE: 'exp',
        GSTACK_LAB_HEAD: LAB_SHA,
      };
      const rLeaf = spawnSync('bash', [hookBin, 'add', '/tmp/lab-hook.sh'], {
        cwd: tmp, env: { ...labHookEnv, GSTACK_SETTINGS_FILE: leafLink }, encoding: 'utf8', timeout: 15_000,
      });
      expect(rLeaf.status).toBe(3);
      expect(rLeaf.stderr).toContain('LAB_SETTINGS_REFUSED');
      expect(fs.readFileSync(sharedSettings, 'utf8')).toBe(origSettings);

      const rDangling = spawnSync('bash', [hookBin, 'add', '/tmp/lab-hook.sh'], {
        cwd: tmp, env: { ...labHookEnv, GSTACK_SETTINGS_FILE: danglingLink }, encoding: 'utf8', timeout: 15_000,
      });
      expect(rDangling.status).toBe(3);
      expect(rDangling.stderr).toContain('LAB_SETTINGS_REFUSED');
      expect(fs.existsSync(danglingTarget)).toBe(false);

      const rCwd = spawnSync('bash', [hookBin, 'add', '/tmp/lab-hook.sh'], {
        cwd: cwdLink, env: { ...labHookEnv, GSTACK_SETTINGS_FILE: 'settings.json' }, encoding: 'utf8', timeout: 15_000,
      });
      expect(rCwd.status).toBe(3);
      expect(rCwd.stderr).toContain('LAB_SETTINGS_REFUSED');
      expect(fs.readFileSync(sharedSettings, 'utf8')).toBe(origSettings);

      // 2. lib/pr-review-history.ts: priorMarker provenance + channel-isolated place/retire/remove/reads
      const stableEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, GSTACK_STATE_ROOT: stableState };
      delete stableEnv.GSTACK_LAB_ACTIVE;
      delete stableEnv.GSTACK_LAB_HEAD;
      const labEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, GSTACK_STATE_ROOT: labState, GSTACK_LAB_ACTIVE: 'exp', GSTACK_LAB_HEAD: LAB_SHA };
      const pLab = priorMarker({ head: HEAD_SHA, rounds: 2, full: 2, run: 'prior-branch-history', coveredRuns: ['run-lab-1'], env: labEnv });
      expect((pLab as any).tool_channel).toBe('lab');
      expect((pLab as any).lab_name).toBe('exp');
      const pStable = priorMarker({ head: HEAD_SHA, rounds: 1, full: 1, run: 'prior-branch-history', coveredRuns: ['run-st-1'], env: stableEnv });
      expect((pStable as any).tool_channel).toBeUndefined();

      let histBody = 'PR summary\n';
      histBody = placeRunEntry(histBody, pStable);
      histBody = placeRunEntry(histBody, pLab);
      // Lab prior marker must NOT overwrite stable prior marker in the runs block
      expect(receiptRuns(histBody).filter(r => r.mark === 'prior').length).toBe(2);
      // Stable readers see only the stable prior (1 round), never the lab prior (2 rounds)
      expect(prReviewHistory(histBody, stableEnv).rounds).toBe(1);
      expect(otherPrPriorRounds(histBody, undefined, stableEnv).rounds).toBe(1);
      expect(prExternalPriorRounds(histBody, { env: stableEnv }).rounds).toBe(1);
      // Lab retire/remove only touches the lab prior, leaving the stable prior intact
      const afterLabRetire = retirePriorMarkInBody(histBody, { run: 'run-lab-1', head: HEAD_SHA, rounds: 2, full: 2 }, labEnv);
      expect(prReviewHistory(afterLabRetire, stableEnv).rounds).toBe(1);
      const afterLabRemove = removePriorEntry(histBody, 'prior-branch-history', labEnv);
      expect(receiptRuns(afterLabRemove).filter(r => r.mark === 'prior').length).toBe(1);
      expect(prReviewHistory(afterLabRemove, stableEnv).rounds).toBe(1);

      // Lab abandonMarker must not void/abandon a stable soleStartedStub under stable env
      let stubBody = placeRunEntry('PR summary\n', runStub({ head: HEAD_SHA, run: 'run-st-stub', status: 'started', loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }, env: stableEnv }));
      stubBody = placeRunEntry(stubBody, abandonMarker({ head: HEAD_SHA, run: 'run-st-stub', by: 'lab', reason: 'lab cancel', env: labEnv }));
      const extStub = prExternalPriorRounds(stubBody, {
        activeRun: 'run-st-stub',
        passedInRun: 1,
        localRecords: [{ run: 'run-st-stub', head: HEAD_SHA, round_kind: 'full' }],
        env: stableEnv,
      });
      expect(extStub.selfStubDeducted).toBe(true);
      expect(extStub.unmatchedRounds).toBe(0);

      // 3. lib/branch-review-rounds.ts & lib/branch-review-starts.ts + bin/gstack-ship-receipt carry
      const repo = path.join(tmp, 'repo');
      fs.mkdirSync(repo, { recursive: true });
      const git = (args: string[]) => {
        const res = spawnSync('git', args, { cwd: repo, env: stableEnv, encoding: 'utf8', timeout: 15_000 });
        if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
        return res.stdout.trim();
      };
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      git(['remote', 'add', 'origin', 'https://github.com/example/p12-optA.git']);
      fs.writeFileSync(path.join(repo, '.gitignore'), '.gstack/tmp/\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1;\n', 'utf8');
      git(['add', '.']);
      git(['commit', '-m', 'init']);
      git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      git(['checkout', '-b', 'feat/p12-optA']);
      fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 2;\n', 'utf8');
      git(['add', '.']);
      git(['commit', '-m', 'feat']);
      const h1 = git(['rev-parse', 'HEAD']);
      const t1 = git(['rev-parse', 'HEAD^{tree}']);
      // Test-only follow-up commit so carry is eligible on product diff
      fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'test', 'app.test.ts'), "import { expect, test } from 'bun:test';\nimport { v } from '../app';\ntest('v is 2', () => expect(v).toBe(2));\n", 'utf8');
      git(['add', '.']);
      git(['commit', '-m', 'test only']);
      const h2 = git(['rev-parse', 'HEAD']);
      const t2 = git(['rev-parse', 'HEAD^{tree}']);

      // 3a. unresolvedCapStopAt: lab clean receipt cannot clear stable stopAtHead, and lab permanent stop cannot lock stable
      const stableStopBody = placeRunEntry('PR body\n', stopMarker({
        head: h2, tree: t2, run: 'run-st-stop', reason: 'PR_ROUND_CAP',
        review_loop: { passes: 1, blocking_found: 2, deferred: 0, rounds: 1 },
        env: stableEnv,
      }));
      const labCleanReceipt = orderReceipt({
        schema_version: 1, head: h2, head_tree: t2, base: 'main', version: '1.0.0', run: 'run-lab-clean',
        gate: { status: 'pass' }, ci: { status: 'pass' },
        review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 },
        ruled_notes: ['owner: lab override'],
        ...stampToolProvenance(labEnv),
      } as any);
      const mixedBody = placeReceipt(stableStopBody, labCleanReceipt);
      const capStable = unresolvedCapStopAt(repo, stableEnv, { head: h2, tree: t2, body: mixedBody, base: 'main' });
      expect(capStable.blocked).toBe(true);
      if (capStable.blocked) expect(capStable.reason).toContain('unresolved stop record');

      const labPermStopBody = placeRunEntry('PR body\n', stopMarker({
        head: h2, tree: t2, run: 'run-lab-perm', reason: 'explicit stop', explicit_human_stop: true,
        review_loop: { passes: 1, blocking_found: 1, deferred: 0, rounds: 1 },
        env: labEnv,
      }));
      const capStablePerm = unresolvedCapStopAt(repo, stableEnv, { head: h2, tree: t2, body: labPermStopBody, base: 'main' });
      expect(capStablePerm.blocked).toBe(false);

      // 3b. reconcileExternalPrHistoryFromBody ignores lab-only PR body under stable env
      const recRes = reconcileExternalPrHistoryFromBody(repo, stableEnv, labPermStopBody);
      expect(recRes).toEqual({ ok: true, updated: false });

      // 3c. discoverOpenPrHistory with fake gh returning lab stop + lab receipt ignores lab entries under stable env
      const fakeBin = path.join(tmp, 'fake-bin');
      fs.mkdirSync(fakeBin, { recursive: true });
      const ghPayload = JSON.stringify([{ number: 77, state: 'OPEN', body: placeReceipt(labPermStopBody, labCleanReceipt) }]);
      const fakeGh = path.join(fakeBin, 'gh');
      fs.writeFileSync(fakeGh, `#!/usr/bin/env bash\nprintf '%s\\n' ${JSON.stringify(ghPayload)}\n`, { mode: 0o755 });
      const disc = discoverOpenPrHistory(repo, 'main', { ...stableEnv, PATH: `${fakeBin}:${stableEnv.PATH ?? ''}` });
      expect(disc).not.toBeNull();
      expect(disc!.hasStopLock).toBe(false);
      expect(disc!.hasHardStopLock).toBe(false);
      expect(disc!.priorRounds).toBe(0);
      expect(disc!.authoritative).toBe(false);

      // 3d. bin/gstack-ship-receipt carry --body in lab mode stamps tool_channel='lab' and never touches stable pregate.json
      const stablePregatePath = path.join(repo, '.gstack', 'tmp', 'pregate.json');
      fs.mkdirSync(path.dirname(stablePregatePath), { recursive: true });
      const stablePregateRaw = '{"sentinel":"stable-pregate-must-survive"}\n';
      fs.writeFileSync(stablePregatePath, stablePregateRaw, 'utf8');

      const stableReceiptAtH1 = orderReceipt({
        schema_version: 1, head: h1, head_tree: t1, base: 'main', version: 'none', run: 'run-st-h1',
        gate: { status: 'pass' }, ci: { status: 'pass' },
        pregate: 'pass',
        review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 },
      } as any);
      const bodyFile = path.join(tmp, 'carry-body.md');
      fs.writeFileSync(bodyFile, placeReceipt('PR body\n', stableReceiptAtH1), 'utf8');

      const receiptBin = path.resolve(__dirname, '..', 'bin', 'gstack-ship-receipt');
      const carryRes = spawnSync('bun', ['--no-env-file', '--config=/dev/null', receiptBin, 'carry', '--body', bodyFile, '--base', 'main', '--head', h2, '--allow-repo-commands'], {
        cwd: repo, env: labEnv, encoding: 'utf8', timeout: 30_000,
      });
      expect(carryRes.status).toBe(0);
      const carriedBody = fs.readFileSync(bodyFile, 'utf8');
      const carriedEx = extractReceipt(carriedBody);
      expect(carriedEx.found).toBe(true);
      expect(carriedEx.receipt?.head).toBe(h2);
      expect((carriedEx.receipt as any)?.tool_channel).toBe('lab');
      expect((carriedEx.receipt as any)?.lab_name).toBe('exp');
      // Stable bindReceipt must reject the lab-carried receipt
      expect(bindReceipt(carriedBody, undefined, [h2], { env: stableEnv }).ok).toBe(false);
      // Stable pregate.json must remain byte-for-byte intact while lab writes pregate.lab.json
      expect(fs.readFileSync(stablePregatePath, 'utf8')).toBe(stablePregateRaw);
      const labPregatePath = path.join(repo, '.gstack', 'tmp', 'pregate.lab.json');
      expect(fs.existsSync(labPregatePath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(labPregatePath, 'utf8')).tool_channel).toBe('lab');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
