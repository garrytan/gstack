/**
 * Truth-table and integration tests for unified safe non-blocking review note
 * classification (lib/finding-state.ts) across headless-artifacts,
 * review-outside-defer, review-evidence, review-trailer-clearing,
 * review-convergence-approvals, review-convergence-shadow, and
 * branch-review-starts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  hasBlockingEscalation,
  hasGateTag,
  hasNonRank4Escalation,
  hasOpenStateField,
  hasReopenedOrRegression,
  isFindingRank4,
  isFlagSet,
  isKnownBelowFloorSeverity,
  isNonBlockingAllowedSeverity,
  isRank4Severity,
  isSafeNonBlockingNote,
  mapFindingSeverity,
  shadowSeverityBucket,
  unwrapSeverityToken,
} from '../lib/finding-state';
import {
  classifyReviewLogRowStatus,
  findingBlocks,
  rowHasAnonymousOpenBlocker,
  rowHasOpenBlockingFinding,
  rowOpenBlockers,
} from '../lib/branch-review-starts';
import { deriveReviewStatus, isCriticalFinding, isOpenByAction, isOpenFinding } from '../lib/headless-artifacts';
import {
  classifyFindingOpenState,
  mapSeverity,
  resolveAuthoritativeRowFindings,
  resolveFindingBlockingAndSeverity,
} from '../lib/review-convergence-approvals';
import { recordShadowConvergenceTelemetry } from '../lib/review-convergence-shadow';
import { readBranchRoundLedger, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { bindReview, holdsOpen, reviewFreshness, rulingGap, unresolvedFinding } from '../lib/review-evidence';
import { isVerifiedOutsideDeferred } from '../lib/review-outside-defer';
import { appendRows, buildRow, locate } from '../lib/approval-record';
import { clearByReview, clearByTrailer } from '../lib/review-trailer-clearing';
import { ruledNoteRow } from '../lib/ruled-notes';

// Hardcoded literal allowlists so dropping any severity fails tests loudly.
const ADVISORY_SEVS = ['minor', 'info', 'informational', 'nit', 'advisory', 'non_blocking', 'non-blocking'] as const;
const SAFE_SEVS = [...ADVISORY_SEVS, 'low', 'p3'] as const;
const W = 'a'.repeat(64);
const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000, env });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return (r.stdout ?? '').trim();
}

function makeGitRepo(prefix: string): { root: string; work: string; state: string; env: NodeJS.ProcessEnv; head: () => string; tree: () => string } {
  const root = mkTmp(prefix);
  const work = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: state,
    GSTACK_HOME: state,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  git(work, ['init', '-b', 'main'], env);
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, 'src/a.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(work, 'src/b.ts'), 'export const b = 1;\n');
  git(work, ['add', '-A'], env);
  git(work, ['commit', '-qm', 'base'], env);
  git(work, ['update-ref', 'refs/remotes/origin/main', 'HEAD'], env);
  git(work, ['checkout', '-qb', 'feat/notes'], env);
  const head = () => git(work, ['rev-parse', 'HEAD'], env);
  const tree = () => git(work, ['rev-parse', 'HEAD^{tree}'], env);
  return { root, work, state, env, head, tree };
}

function withIsolatedState<T>(stateRoot: string, fn: () => T): T {
  const keys = [
    'GSTACK_STATE_ROOT',
    'GSTACK_HOME',
    'GSTACK_STATE_DIR',
    'GSTACK_APPROVALS_DIR',
    'GSTACK_APPROVALS_MIRROR',
    'GSTACK_CAPY',
    'CLAUDE_PLUGIN_DATA',
  ] as const;
  const saved: Partial<Record<(typeof keys)[number], string | undefined>> = {};
  for (const k of keys) saved[k] = process.env[k];
  try {
    for (const k of keys) delete process.env[k];
    process.env.GSTACK_STATE_ROOT = stateRoot;
    process.env.GSTACK_HOME = stateRoot;
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

describe('lib/finding-state pure allowlist truth table', () => {
  test('every literal safe non-blocking severity across case, whitespace, and single brackets classifies safely for noted and skipped', () => {
    for (const sev of SAFE_SEVS) {
      const variants = [sev, sev.toUpperCase(), `  ${sev}  `, `[${sev}]`, `  [${sev.toUpperCase()}]  `];
      for (const raw of variants) {
        expect(isRank4Severity(raw)).toBe(false);
        expect(isKnownBelowFloorSeverity(raw)).toBe(true);
        expect(isNonBlockingAllowedSeverity(raw)).toBe(true);
        for (const action of ['noted', 'skipped'] as const) {
          expect(isSafeNonBlockingNote({ severity: raw, action })).toBe(true);
          expect(isSafeNonBlockingNote({ severity: raw, action, blocking: false })).toBe(true);
          expect(isSafeNonBlockingNote({ severity: raw, action, blocking: null })).toBe(true);
          expect(isSafeNonBlockingNote({ severity: raw, action, severity_tier: sev })).toBe(true);
          expect(isSafeNonBlockingNote({ severity: raw, action, stated: { blocks: 'no' } })).toBe(true);
        }
      }
    }
  });

  test('mapFindingSeverity and shadowSeverityBucket align across severities, tier guards, and unknowns', () => {
    for (const sev of ADVISORY_SEVS) {
      expect(mapFindingSeverity(sev)).toBe('advisory');
      expect(mapFindingSeverity(`[${sev.toUpperCase()}]`)).toBe('advisory');
      expect(shadowSeverityBucket({ severity: sev })).toBe('cosmetic');
    }
    expect(mapFindingSeverity('low')).toBe('low');
    expect(mapFindingSeverity('p3')).toBe('low');
    expect(mapFindingSeverity('medium')).toBe('medium');
    expect(mapFindingSeverity('p2')).toBe('medium');
    expect(mapFindingSeverity('high')).toBe('high');
    expect(mapFindingSeverity('p1')).toBe('high');
    expect(mapFindingSeverity('CRITICAL')).toBe('high');
    expect(mapFindingSeverity('[CRITICAL]')).toBe('high');
    expect(mapFindingSeverity('CRITICAL', 'medium')).toBe('medium');
    expect(mapFindingSeverity('CRITICAL', 'advisory')).toBe('advisory');
    expect(mapFindingSeverity('critical')).toBe('critical');
    expect(mapFindingSeverity('p0')).toBe('critical');
    expect(mapFindingSeverity('minor', 'high')).toBe('high');
    expect(mapFindingSeverity('minor', 'critical')).toBe('critical');
    // Tier override never downgrades non-legacy-CRITICAL raw severity and never masks unknown raw severity
    expect(mapFindingSeverity('high', 'minor')).toBe('high');
    expect(mapFindingSeverity('p1', 'non-blocking')).toBe('high');
    expect(mapFindingSeverity('medium', 'advisory')).toBe('medium');
    expect(mapFindingSeverity('Blocker', 'minor')).toBeNull();
    expect(mapFindingSeverity('minor', '   ')).toBeNull();
    expect(mapFindingSeverity('minor', 123)).toBeNull();
    expect(mapFindingSeverity('minor', 'Blocker')).toBeNull();
    expect(mapFindingSeverity('[[minor]]')).toBeNull();
    expect(mapFindingSeverity('[minor')).toBeNull();
    expect(mapFindingSeverity('minor]')).toBeNull();
    expect(mapFindingSeverity('Blocker')).toBeNull();
    expect(mapFindingSeverity('')).toBeNull();
    expect(mapFindingSeverity(null)).toBeNull();

    expect(shadowSeverityBucket({ severity: 'CRITICAL' })).toBe('critical');
    expect(shadowSeverityBucket({ severity: '[CRITICAL' })).toBe('critical');
    expect(shadowSeverityBucket({ severity: '[ [CRITICAL] ]' })).toBe('critical');
    expect(shadowSeverityBucket({ severity: '[ [P0] ]' })).toBe('critical');
    expect(shadowSeverityBucket({ severity: '[[P0]]' })).toBe('critical');
    expect(shadowSeverityBucket({ severity: 'minor', severity_tier: 'p0' })).toBe('critical');
    expect(shadowSeverityBucket({ severity: 'Blocker', severity_tier: 'minor' })).toBe('unknown');
    expect(shadowSeverityBucket({ severity: 'low' })).toBe('low');
    expect(shadowSeverityBucket({ severity: 'weird-sev' })).toBe('unknown');
    expect(unwrapSeverityToken(' [minor] ')).toBe('minor');
    expect(unwrapSeverityToken('[minor')).toBe('[minor');
    expect(unwrapSeverityToken('   ')).toBeNull();
  });

  test('every blocking escalation, rank-4 variant (including inner bracket whitespace), non-safe severity, malformed field, and explicit status/disposition fails closed', () => {
    const escalations: Array<[string, Record<string, unknown>]> = [
      ['blocking:true', { severity: 'minor', action: 'noted', blocking: true }],
      ['blocking:"false"', { severity: 'minor', action: 'noted', blocking: 'false' }],
      ['blocking:1', { severity: 'minor', action: 'noted', blocking: 1 }],
      ['blocking:{}', { severity: 'minor', action: 'noted', blocking: {} }],
      ['gate:RH1', { severity: 'minor', action: 'noted', gate: 'RH1' }],
      ['gate:true', { severity: 'minor', action: 'noted', gate: true }],
      ['gate:" "', { severity: 'minor', action: 'noted', gate: ' ' }],
      ['gate:0', { severity: 'minor', action: 'noted', gate: 0 }],
      ['gate_id:g1', { severity: 'minor', action: 'noted', gate_id: 'g1' }],
      ['gate_id:1', { severity: 'minor', action: 'noted', gate_id: 1 }],
      ['stated.blocks:yes', { severity: 'minor', action: 'noted', stated: { blocks: 'yes' } }],
      ['stated.blocks:YES', { severity: 'minor', action: 'noted', stated: { blocks: ' YES ' } }],
      ['stated.blocks:true', { severity: 'minor', action: 'noted', stated: { blocks: true } }],
      ['stated.blocks:maybe', { severity: 'minor', action: 'noted', stated: { blocks: 'maybe' } }],
      ['stated:malformed', { severity: 'minor', action: 'noted', stated: 'bad' }],
      ['reopened:true', { severity: 'minor', action: 'noted', reopened: true }],
      ['reopened:"true"', { severity: 'minor', action: 'noted', reopened: 'true' }],
      ['is_regression:true', { severity: 'minor', action: 'noted', is_regression: true }],
      ['is_regression:1', { severity: 'minor', action: 'noted', is_regression: 1 }],
      ['urgent:true', { severity: 'minor', action: 'noted', urgent: true }],
      ['outside_plan:true', { severity: 'minor', action: 'noted', outside_plan: true }],
      ['action:reopened', { severity: 'minor', action: 'reopened' }],
      ['status:reopened', { severity: 'minor', action: 'noted', status: 'reopened' }],
      ['status:new_regression', { severity: 'minor', action: 'noted', status: 'new_regression' }],
    ];
    for (const [label, item] of escalations) {
      expect([label, isSafeNonBlockingNote(item)]).toEqual([label, false]);
      expect([label, hasBlockingEscalation(item)]).toEqual([label, true]);
      expect([label, hasNonRank4Escalation(item)]).toEqual([label, true]);
    }

    const rank4Cases = [
      'CRITICAL', 'critical', '[CRITICAL]', '[CRITICAL', 'CRITICAL]', '[[CRITICAL]]',
      '[ [CRITICAL] ]', '[ [CRITICAL]', '[[CRITICAL] ]',
      'P0', 'p0', '[p0', '[[P0]]', '[ [P0] ]',
    ];
    for (const raw of rank4Cases) {
      expect(isRank4Severity(raw)).toBe(true);
      expect(isKnownBelowFloorSeverity(raw)).toBe(false);
      expect(isNonBlockingAllowedSeverity(raw)).toBe(false);
      expect(isFindingRank4({ severity: raw })).toBe(true);
      expect(isFindingRank4({ severity: 'minor', severity_tier: raw })).toBe(true);
      expect(isSafeNonBlockingNote({ severity: raw, action: 'noted', blocking: false })).toBe(false);
      expect(isSafeNonBlockingNote({ severity: 'minor', severity_tier: raw, action: 'noted', blocking: false })).toBe(false);
    }

    const nonSafeControls: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['string', 'minor'],
      ['array', []],
      ['HIGH noted', { severity: 'HIGH', action: 'noted' }],
      ['MEDIUM noted', { severity: 'MEDIUM', action: 'noted' }],
      ['P1 noted', { severity: 'P1', action: 'noted' }],
      ['Blocker noted', { severity: 'Blocker', action: 'noted' }],
      ['empty severity', { severity: '', action: 'noted' }],
      ['missing severity', { action: 'noted', blocking: false }],
      ['nested brackets', { severity: '[[minor]]', action: 'noted' }],
      ['unbalanced left bracket', { severity: '[minor', action: 'noted' }],
      ['unbalanced right bracket', { severity: 'minor]', action: 'noted' }],
      ['padded uppercase action', { severity: 'low', action: ' NOTED ' }],
      ['action:open', { severity: 'minor', action: 'open' }],
      ['action:deferred', { severity: 'minor', action: 'deferred' }],
      ['action:fixed', { severity: 'minor', action: 'fixed' }],
      ['missing action', { severity: 'minor', blocking: false }],
      ['status:open', { severity: 'minor', action: 'noted', status: 'open' }],
      ['status:closed', { severity: 'minor', action: 'noted', status: 'closed' }],
      ['disposition:open', { severity: 'minor', action: 'noted', disposition: 'open' }],
      ['disposition:null', { severity: 'minor', action: 'noted', disposition: null }],
      ['tier:high', { severity: 'minor', severity_tier: 'high', action: 'noted' }],
      ['tier:Blocker', { severity: 'minor', severity_tier: 'Blocker', action: 'noted' }],
      ['tier:number', { severity: 'minor', severity_tier: 9, action: 'noted' }],
    ];
    for (const [label, item] of nonSafeControls) {
      expect([label, isSafeNonBlockingNote(item)]).toEqual([label, false]);
    }

    expect(hasGateTag({ gate: '' })).toBe(false);
    expect(hasGateTag({ gate: false })).toBe(false);
    expect(isFlagSet(false)).toBe(false);
    expect(isFlagSet(undefined)).toBe(false);
    expect(isFlagSet('true')).toBe(true);
    expect(hasReopenedOrRegression({ reopened: 'true' })).toBe(true);
    expect(hasOpenStateField({ disposition: ' OPEN ' })).toBe(true);
  });
});

describe('headless-artifacts and derived --findings fail-closed alignment', () => {
  test('isOpenFinding, isOpenByAction, isCriticalFinding, deriveReviewStatus, and bindReview(--findings) fail closed on rank-4, gates, escalations, and unknown severities', () => {
    const baseEnv = { GSTACK_STAMP_WTREE: W, GSTACK_STAMP_TREE: W, GSTACK_REVIEW_REPO: '/tmp/repo', GSTACK_REVIEW_BRANCH: 'feat/notes' };
    const tmp = mkTmp('gstack-derived-notes-');

    // Positive: safe notes with blocking:false derive clean
    const cleanFile = path.join(tmp, 'clean.jsonl');
    const cleanRows = SAFE_SEVS.map((sev, i) => ({
      fingerprint: `src/a.ts:${i + 1}:n`,
      severity: sev,
      blocking: false,
      action: 'noted',
    }));
    fs.writeFileSync(cleanFile, cleanRows.map(r => JSON.stringify(r)).join('\n') + '\n');
    expect(deriveReviewStatus(cleanRows).status).toBe('clean');
    const cleanBound = bindReview(
      { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true },
      '',
      baseEnv,
      cleanFile,
    );
    expect([cleanBound.status, cleanBound.findings_open]).toEqual(['clean', 0]);

    // Negative controls: every single bypass must stay open and never derive clean
    const bypassRows: Array<[string, Record<string, unknown>, boolean]> = [
      ['P0 blocking:false noted', { fingerprint: 'src/a.ts:1:p0', severity: 'P0', blocking: false, action: 'noted' }, true],
      ['[CRITICAL] blocking:false noted', { fingerprint: 'src/a.ts:2:bc', severity: '[CRITICAL]', blocking: false, action: 'noted' }, true],
      ['[ [CRITICAL] ] blocking:false noted', { fingerprint: 'src/a.ts:3:wbc', severity: '[ [CRITICAL] ]', blocking: false, action: 'noted' }, true],
      ['minor tier:critical blocking:false noted', { fingerprint: 'src/a.ts:4:tc', severity: 'minor', severity_tier: 'critical', blocking: false, action: 'noted' }, true],
      ['minor gate_id blocking:false noted', { fingerprint: 'src/a.ts:5:gid', severity: 'minor', gate_id: 'g1', blocking: false, action: 'noted' }, false],
      ['minor gate:true blocking:false noted', { fingerprint: 'src/a.ts:6:gt', severity: 'minor', gate: true, blocking: false, action: 'noted' }, false],
      ['CRITICAL gate:true action:fixed', { fingerprint: 'src/a.ts:7:gf', severity: 'CRITICAL', gate: true, action: 'fixed' }, true],
      ['minor stated.blocks:yes blocking:false noted', { fingerprint: 'src/a.ts:8:sb', severity: 'minor', stated: { blocks: 'yes' }, blocking: false, action: 'noted' }, false],
      ['minor reopened:true blocking:false noted', { fingerprint: 'src/a.ts:9:re', severity: 'minor', reopened: true, blocking: false, action: 'noted' }, false],
      ['minor is_regression:1 blocking:false fixed', { fingerprint: 'src/a.ts:10:rg', severity: 'minor', is_regression: 1, blocking: false, action: 'fixed' }, false],
      ['Blocker blocking:false noted', { fingerprint: 'src/a.ts:11:uk', severity: 'Blocker', blocking: false, action: 'noted' }, false],
      ['minor tier:Blocker blocking:false noted', { fingerprint: 'src/a.ts:12:tb', severity: 'minor', severity_tier: 'Blocker', blocking: false, action: 'noted' }, false],
    ];
    for (const [label, item, expectCrit] of bypassRows) {
      expect([label, isOpenFinding(item)]).toEqual([label, true]);
      expect([label, isOpenByAction(item)]).toEqual([label, true]);
      expect([label, isCriticalFinding(item)]).toEqual([label, expectCrit]);
      const fPath = path.join(tmp, `bad-${label.replace(/[^a-z0-9]+/gi, '-')}.jsonl`);
      fs.writeFileSync(fPath, JSON.stringify(item) + '\n');
      const bound = bindReview(
        { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true },
        '',
        baseEnv,
        fPath,
      );
      expect([label, bound.status, bound.findings_open]).toEqual([label, 'issues_open', 1]);
    }
  });
});

describe('convergence, shadow telemetry, and branch-review-starts alignment', () => {
  test('resolveFindingBlockingAndSeverity keeps safe notes non-blocking and escalations/rank-4/unknown/tier-downgrades fail-closed', () => {
    for (const sev of ADVISORY_SEVS) {
      expect(mapSeverity(sev)).toBe('advisory');
      expect(resolveFindingBlockingAndSeverity({ severity: sev, action: 'noted' })).toEqual({ isBlocking: false, severity: 'advisory' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, action: 'open' })).toEqual({ isBlocking: false, severity: 'advisory' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, blocking: true, action: 'noted' })).toEqual({ isBlocking: true, severity: 'medium' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, gate: 'RH1', action: 'noted' })).toEqual({ isBlocking: true, severity: 'medium' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, blocking: 'false', action: 'noted' })).toEqual({ isBlocking: true, severity: 'medium' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, stated: { blocks: 'yes' }, action: 'noted' })).toEqual({ isBlocking: true, severity: 'medium' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, is_regression: true, action: 'open' })).toEqual({ isBlocking: true, severity: 'medium' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, reopened: true, action: 'open' })).toEqual({ isBlocking: true, severity: 'medium' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, urgent: true, action: 'open' })).toEqual({ isBlocking: true, severity: 'medium' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, severity_tier: 'critical', blocking: false })).toEqual({ isBlocking: true, severity: 'critical' });
    }
    for (const sev of ['low', 'p3']) {
      expect(resolveFindingBlockingAndSeverity({ severity: sev, action: 'noted' })).toEqual({ isBlocking: false, severity: 'low' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, action: 'skipped' })).toEqual({ isBlocking: false, severity: 'low' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, blocking: false, action: 'open' })).toEqual({ isBlocking: false, severity: 'low' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, action: 'open' })).toEqual({ isBlocking: true, severity: 'low' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, action: 'noted', reopened: true })).toEqual({ isBlocking: true, severity: 'low' });
      expect(resolveFindingBlockingAndSeverity({ severity: sev, action: 'noted', severity_tier: 'high' })).toEqual({ isBlocking: true, severity: 'high' });
    }
    // Rank-4 floor survives malformed brackets & inner whitespace; unknown/malformed severity fails closed even with blocking:false
    expect(resolveFindingBlockingAndSeverity({ severity: '[CRITICAL', blocking: false })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: '[ [CRITICAL] ]', blocking: false })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: '[ [P0] ]', blocking: false })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: '[[P0]]', blocking: false })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'CRITICAL', severity_tier: 'minor', blocking: false })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'high', severity_tier: 'minor', action: 'open' })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'P1', severity_tier: 'non-blocking', action: 'open' })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'Blocker', blocking: false, action: 'open' })).toEqual({ isBlocking: true, severity: null });
    expect(resolveFindingBlockingAndSeverity({ severity: 'high', severity_tier: 'Blocker', blocking: false, action: 'open' })).toEqual({ isBlocking: true, severity: null });
    expect(resolveFindingBlockingAndSeverity({ severity: 'high', severity_tier: 123, blocking: false, action: 'open' })).toEqual({ isBlocking: true, severity: null });
    expect(resolveFindingBlockingAndSeverity({ severity: 'Blocker', severity_tier: 'minor', action: 'open' })).toEqual({ isBlocking: true, severity: null });
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', severity_tier: '   ', blocking: false, action: 'noted' })).toEqual({ isBlocking: true, severity: null });

    // classifyFindingOpenState & validateClaimedInlineFindings hardening
    expect(classifyFindingOpenState({ severity: 'CRITICAL', gate: true, status: 'verified_closed' }).isOpen).toBe(true);
    expect(classifyFindingOpenState({ severity: 'CRITICAL', gate: '   ', disposition: 'fixed' }).isOpen).toBe(true);
    expect(classifyFindingOpenState({ severity: 'CRITICAL', gate_id: 1, status: 'resolved' }).isOpen).toBe(true);
    expect(classifyFindingOpenState({ severity: 'CRITICAL', reopened: 'true', status: 'verified_closed' }).isOpen).toBe(true);
    expect(classifyFindingOpenState({ severity: 'CRITICAL', is_regression: 1, status: 'verified_closed' }).isOpen).toBe(true);
    const spacedCrit = resolveAuthoritativeRowFindings(
      { status: 'issues_found', issues_found: 1, critical: 1, findings: [{ severity: '[ CRITICAL ]', action: 'open', path: 'src/a.ts', line: 1 }] },
      '/tmp/none',
      '/tmp/none',
    );
    expect(spacedCrit.ok).toBe(true);
  });

  test('shadow telemetry counts minor/non_blocking/non-blocking notes as cosmetic with zero unknown_severity and preserves P0/[CRITICAL] open_critical', () => {
    const repo = makeGitRepo('gstack-shadow-notes-');
    const summary = readBranchRoundSummary(repo.work, repo.env, { base: 'main' })!;
    const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
    fs.mkdirSync(path.dirname(summary.review_log), { recursive: true });
    fs.writeFileSync(
      summary.review_log,
      JSON.stringify({
        skill: 'review',
        via: 'ship',
        status: 'issues_found',
        timestamp: '2026-12-16T10:00:00.000Z',
        commit_full: repo.head(),
        tree: repo.tree(),
        findings: [
          { severity: 'minor', action: 'noted' },
          { severity: 'non_blocking', action: 'noted' },
          { severity: 'non-blocking', action: 'skipped' },
          { severity: 'nit', action: 'noted' },
          { severity: 'info', action: 'noted' },
          { severity: 'advisory', action: 'noted' },
          { severity: 'low', action: 'noted' },
          { severity: 'P0', blocking: false, action: 'noted' },
          { severity: '[ [CRITICAL] ]', blocking: false, action: 'noted' },
        ],
      }) + '\n',
    );
    const entry = recordShadowConvergenceTelemetry(repo.work, repo.env, {
      summary,
      ledger,
      eventKind: 'pass',
      nextStep: 'done',
      standingAllowed: true,
      standingMode: 'non-round',
      allowCreateProjectDir: true,
      nowMs: Date.parse('2026-12-16T10:01:00.000Z'),
    });
    expect(entry!.findings.observed).toBe(true);
    expect(entry!.findings.cosmetic_only_findings).toBe(6);
    expect(entry!.findings.open_low).toBe(1);
    expect(entry!.findings.open_critical).toBe(2);
    expect(entry!.findings.unknown_severity).toBe(0);
    expect(entry!.missing_fields).not.toContain('findings.unknown_severity');
  });

  test('findingBlocks, rowOpenBlockers, and rowHasOpenBlockingFinding enforce rank-4/gate/unknown/malformed fail-closed invariants', () => {
    for (const sev of SAFE_SEVS) {
      expect(findingBlocks({ severity: sev, action: 'noted' })).toBe(false);
      expect(findingBlocks({ severity: sev, action: 'skipped', blocking: false })).toBe(false);
      expect(findingBlocks({ severity: sev, blocking: true, action: 'noted' })).toBe(true);
      expect(findingBlocks({ severity: sev, blocking: 'yes', action: 'noted' })).toBe(true);
      expect(findingBlocks({ severity: sev, gate: 'RH1', blocking: false })).toBe(true);
      expect(findingBlocks({ severity: sev, gate_id: 'g1', blocking: false })).toBe(true);
      expect(findingBlocks({ severity: sev, stated: { blocks: 'yes' }, blocking: false })).toBe(true);
      expect(findingBlocks({ severity: sev, severity_tier: 'critical', blocking: false })).toBe(true);
      expect(findingBlocks({ severity: sev, severity_tier: 'critical', stated: { blocks: 'no' } })).toBe(true);
      expect(findingBlocks({ severity: sev, reopened: true, blocking: false })).toBe(true);
      expect(findingBlocks({ severity: sev, is_regression: true, blocking: false })).toBe(true);
      expect(findingBlocks({ severity: sev, urgent: true, blocking: false })).toBe(true);
      expect(findingBlocks({ severity: sev, outside_plan: true, blocking: false })).toBe(true);
    }
    expect(findingBlocks({ severity: 'CRITICAL', blocking: false })).toBe(true);
    expect(findingBlocks({ severity: 'P0', advisory: true })).toBe(true);
    expect(findingBlocks({ severity: '[CRITICAL', blocking: false })).toBe(true);
    expect(findingBlocks({ severity: '[ [CRITICAL] ]', blocking: false })).toBe(true);
    expect(findingBlocks({ severity: 'CRITICAL', stated: { blocks: 'no' } })).toBe(false);
    // P0, lowercase critical, and unknown severities never waive via stated.blocks:no
    expect(findingBlocks({ severity: 'P0', stated: { blocks: 'no' } })).toBe(true);
    expect(findingBlocks({ severity: 'critical', stated: { blocks: 'no' } })).toBe(true);
    expect(findingBlocks({ severity: 'Blocker', action: 'open' })).toBe(true);
    expect(findingBlocks({ severity: 'CRITICAL', stated: { blocks: 'no' }, gate: 'RH1' })).toBe(true);
    expect(findingBlocks({ severity: 'CRITICAL', stated: { blocks: 'no' }, blocking: true })).toBe(true);

    expect(rowOpenBlockers({
      findings: [
        { fingerprint: 'src/a.ts:1:minor', severity: 'minor', action: 'noted' },
        { fingerprint: 'src/a.ts:2:nb', severity: 'non_blocking', action: 'skipped' },
        { fingerprint: 'src/a.ts:3:crit', severity: 'P0', blocking: false, action: 'open' },
        { fingerprint: 'src/a.ts:4:esc', severity: 'minor', stated: { blocks: 'yes' }, action: 'open' },
        { fingerprint: 'src/a.ts:5:gt', severity: 'CRITICAL', gate: true, action: 'fixed' },
        { fingerprint: 'src/a.ts:6:re', severity: 'CRITICAL', reopened: 'true', action: 'fixed' },
        { fingerprint: 'src/a.ts:7:uk', severity: 'Blocker', action: 'open' },
      ],
    })).toEqual(['src/a.ts:3:crit', 'src/a.ts:4:esc', 'src/a.ts:5:gt', 'src/a.ts:6:re', 'src/a.ts:7:uk']);

    // Non-object / array finding entries fail closed
    expect(rowHasOpenBlockingFinding({ findings: [null] })).toBe(true);
    expect(rowHasAnonymousOpenBlocker({ findings: [['CRITICAL']] })).toBe(true);
    expect(classifyReviewLogRowStatus({
      status: 'clean', completed: true, converged: true, review_binding: { state: 'verified' }, findings: [null, ['CRITICAL']],
    }, [])).toBe('issues_found');
  });
});

describe('review-evidence and review-outside-defer integration for safe non-blocking notes', () => {
  test('bindReview, unresolvedFinding, holdsOpen, isRuledBy, and isVerifiedOutsideDeferred enforce all fail-closed boundaries', () => {
    const baseEnv = { GSTACK_STAMP_WTREE: W, GSTACK_STAMP_TREE: W, GSTACK_REVIEW_REPO: '/tmp/repo', GSTACK_REVIEW_BRANCH: 'feat/notes' };
    const safeRec = bindReview(
      {
        skill: 'review',
        via: 'ship',
        pass: 1,
        review_scope: 'frozen',
        status: 'issues_found',
        issues_found: SAFE_SEVS.length,
        critical: 0,
        informational: SAFE_SEVS.length,
        completed: true,
        converged: true,
        findings: SAFE_SEVS.map((sev, i) => ({
          fingerprint: `src/a.ts:${i + 1}:note`,
          severity: sev,
          action: 'noted',
          blocking: false,
        })),
      },
      '',
      baseEnv,
    );
    expect([safeRec.status, safeRec.issues_found, safeRec.critical]).toEqual(['clean', 0, 0]);

    const blockedItems: Array<[string, Record<string, unknown>]> = [
      ['P0 noted blocking:false', { fingerprint: 'src/a.ts:1:p0', severity: 'P0', action: 'noted', blocking: false }],
      ['[ [CRITICAL] ] noted blocking:false', { fingerprint: 'src/a.ts:1b:wbc', severity: '[ [CRITICAL] ]', action: 'noted', blocking: false }],
      ['tier critical noted blocking:false', { fingerprint: 'src/a.ts:2:tc', severity: 'minor', severity_tier: 'critical', action: 'noted', blocking: false }],
      ['gate_id noted blocking:false', { fingerprint: 'src/a.ts:3:g', severity: 'minor', gate_id: 'g1', action: 'noted', blocking: false }],
      ['gate:true fixed', { fingerprint: 'src/a.ts:3b:gtf', severity: 'CRITICAL', gate: true, action: 'fixed' }],
      ['stated blocks:yes noted blocking:false', { fingerprint: 'src/a.ts:4:sb', severity: 'minor', stated: { blocks: 'yes' }, action: 'noted', blocking: false }],
      ['reopened noted blocking:false', { fingerprint: 'src/a.ts:5:re', severity: 'minor', reopened: true, action: 'noted', blocking: false }],
      ['reopened fixed', { fingerprint: 'src/a.ts:5b:ref', severity: 'minor', reopened: true, action: 'fixed' }],
      ['action:reopened', { fingerprint: 'src/a.ts:6:ar', severity: 'HIGH', action: 'reopened' }],
      ['skipped gate_id', { fingerprint: 'src/a.ts:7:sg', severity: 'minor', action: 'skipped', gate_id: 'g1' }],
      ['skipped stated.blocks:yes', { fingerprint: 'src/a.ts:8:ss', severity: 'minor', action: 'skipped', stated: { blocks: 'yes' } }],
      ['skipped malformed blocking', { fingerprint: 'src/a.ts:9:smb', severity: 'minor', action: 'skipped', blocking: 'false' }],
      ['noted status:open blocking:false', { fingerprint: 'src/a.ts:10:so', severity: 'minor', action: 'noted', blocking: false, status: 'open' }],
      ['action:OPEN gate_id', { fingerprint: 'src/a.ts:11:ao', severity: 'minor', action: 'OPEN', gate_id: 'g1' }],
      ['Blocker noted blocking:false', { fingerprint: 'src/a.ts:12:uk', severity: 'Blocker', action: 'noted', blocking: false }],
    ];
    for (const [label, f] of blockedItems) {
      let status: string = 'rejected';
      try {
        const rec = bindReview(
          { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_found', issues_found: 1, critical: 0, completed: true, converged: true, findings: [f] },
          '',
          baseEnv,
        );
        status = rec.status;
      } catch {
        status = 'rejected';
      }
      expect([label, status !== 'clean']).toEqual([label, true]);
      expect([label, unresolvedFinding(f)]).toEqual([label, true]);
      expect([label, holdsOpen(f)]).toEqual([label, true]);
    }

    // gate_id-only finding must NEVER clear via regular owner ruling (without gate disposition)
    const gateIdOnly = { fingerprint: 'src/a.ts:20:gid', severity: 'minor', action: 'open', gate_id: 'g1' };
    const gateRow = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_found',
      issues_found: 1, critical: 0, completed: true, converged: false,
      review_binding: { state: 'incomplete', start_wtree: W, end_wtree: W }, findings: [gateIdOnly],
    };
    expect(reviewFreshness(gateRow, W, new Set(['src/a.ts:20:gid']), new Set())?.status).toBe('UNVERIFIED');
    expect(rulingGap(gateRow, new Set(['src/a.ts:20:gid']), new Set())).toContain('needs a gate disposition');

    // Non-finite counts and non-object findings fail closed in reviewFreshness / rulingGap
    const corruptRow = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_found',
      issues_found: 'corrupt', critical: 'corrupt', completed: true, converged: false,
      review_binding: { state: 'incomplete', start_wtree: W, end_wtree: W },
      findings: [{ fingerprint: 'src/a.ts:21:c', severity: 'CRITICAL', action: 'open' }],
    };
    expect(reviewFreshness(corruptRow, W, new Set(['src/a.ts:21:c']), new Set())?.status).toBe('UNVERIFIED');
    expect(rulingGap(corruptRow, new Set(['src/a.ts:21:c']), new Set())).toBeDefined();

    // Outside-deferred rejects gate:0, reopened, is_regression, status:open, disposition:open
    const emptyDiff = (p: string) => p === 'src/untouched.ts';
    const baseOut = { fingerprint: 'src/untouched.ts:1:bug', path: 'src/untouched.ts', severity: 'CRITICAL', locus: 'outside', scope: 'defer', action: 'deferred' };
    expect(isVerifiedOutsideDeferred(baseOut, emptyDiff)).toBe(true);
    for (const extra of [{ gate: 0 }, { gate_id: 0 }, { reopened: true }, { is_regression: true }, { status: 'open' }, { disposition: 'open' }]) {
      expect(isVerifiedOutsideDeferred({ ...baseOut, ...extra }, emptyDiff)).toBe(false);
    }
  });

  test('stopped derived row clears CURRENT once blockers are ruled alongside any safe non-blocking note severity', () => {
    const crit = { fingerprint: 'src/a.ts:10:bug', path: 'src/a.ts', severity: 'CRITICAL', blocking: true, locus: 'diff', action: 'open' };
    const safeNotes = SAFE_SEVS.flatMap((sev, i) => [
      { fingerprint: `src/a.ts:${20 + i * 2}:n`, path: 'src/a.ts', severity: sev, locus: 'diff', action: 'noted' },
      { fingerprint: `src/a.ts:${21 + i * 2}:s`, path: 'src/a.ts', severity: sev, locus: 'diff', action: 'skipped' },
    ]);
    const stoppedDerived = {
      skill: 'review',
      via: 'ship',
      status: 'issues_open',
      status_source: 'derived',
      issues_found: 1 + safeNotes.length,
      critical: 1,
      unresolved: 1 + safeNotes.length,
      critical_gaps: 1,
      findings_total: 1 + safeNotes.length,
      findings_open: 1 + safeNotes.length,
      completed: true,
      converged: false,
      review_scope: 'frozen',
      review_binding: { state: 'incomplete', start_wtree: W, end_wtree: W },
      findings: [crit, ...safeNotes],
    };

    const gapBefore = rulingGap(stoppedDerived, new Set(), new Set());
    expect(gapBefore).toContain('1 finding(s) still need an owner ruling');
    expect(gapBefore).toContain('src/a.ts:10:bug');
    for (const n of safeNotes) expect(gapBefore).not.toContain(n.fingerprint);

    const ruled = new Set(['src/a.ts:10:bug']);
    expect(rulingGap(stoppedDerived, ruled, new Set())).toBeUndefined();
    expect(reviewFreshness(stoppedDerived, W, ruled, new Set())?.status).toBe('CURRENT');

    const failClosedExtras: Array<[string, Record<string, unknown>]> = [
      ['minor deferred without blocking:false', { fingerprint: 'src/a.ts:90:def', severity: 'minor', action: 'deferred' }],
      ['minor open', { fingerprint: 'src/a.ts:91:op', severity: 'minor', action: 'open' }],
      ['minor blocking:true', { fingerprint: 'src/a.ts:92:blk', severity: 'minor', action: 'noted', blocking: true }],
      ['minor tier:high', { fingerprint: 'src/a.ts:93:th', severity: 'minor', severity_tier: 'high', action: 'noted' }],
      ['minor gate_id', { fingerprint: 'src/a.ts:94:gid', severity: 'minor', gate_id: 'g1', action: 'noted' }],
      ['minor stated blocks:yes', { fingerprint: 'src/a.ts:95:sb', severity: 'minor', stated: { blocks: 'yes' }, action: 'noted' }],
      ['minor status:open', { fingerprint: 'src/a.ts:96:so', severity: 'minor', action: 'noted', status: 'open' }],
      ['minor disposition:open', { fingerprint: 'src/a.ts:97:do', severity: 'minor', action: 'noted', disposition: 'open' }],
      ['unknown Blocker noted', { fingerprint: 'src/a.ts:98:uk', severity: 'Blocker', action: 'noted' }],
    ];
    for (const [label, extra] of failClosedExtras) {
      const mixed = {
        ...stoppedDerived,
        issues_found: 2,
        unresolved: 2,
        findings_total: 2,
        findings_open: 2,
        findings: [crit, extra],
      };
      expect([label, reviewFreshness(mixed, W, ruled, new Set())?.status]).toEqual([label, 'UNVERIFIED']);
      expect([label, rulingGap(mixed, ruled, new Set()) ?? '']).toEqual([label, expect.stringContaining(String(extra.fingerprint))]);
    }
  });
});

describe('review-trailer-clearing integration for safe non-blocking notes', () => {
  test('claimed and derived safe notes clear while escalated, reopened-fixed, rank-4, and unknown findings fail closed', () => {
    const repo = makeGitRepo('gstack-trailer-notes-');
    const id = 'p1/outside-voice#1';
    const fp = 'src/a.ts:1:bug';
    fs.writeFileSync(path.join(repo.work, 'src/a.ts'), 'export const a = 2;\n');
    git(repo.work, ['add', '-A'], repo.env);
    git(repo.work, ['commit', '-qm', 'raise'], repo.env);
    const raiseHead = repo.head();
    const raiseTree = repo.tree();

    fs.writeFileSync(path.join(repo.work, 'src/a.ts'), 'export const a = 3;\n');
    git(repo.work, ['add', '-A'], repo.env);
    git(repo.work, ['commit', '-qm', 'fix a', '--trailer', `Review-Finding: ${id} reader=outside-voice`], repo.env);
    const fixHead = repo.head();
    const fixTree = repo.tree();

    const t1 = '2026-12-16T10:00:00.000Z';
    const t2 = '2026-12-16T10:05:00.000Z';
    const t3 = '2026-12-16T10:06:00.000Z';
    const raiseRow = {
      skill: 'adversarial-review',
      via: 'ship',
      status: 'issues_found',
      commit_full: raiseHead,
      tree: raiseTree,
      completed: true,
      timestamp: t1,
      findings: [{ ledger_id: id, fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'open' }],
    };
    const pass2 = {
      skill: 'review',
      via: 'ship',
      pass: 2,
      status: 'clean',
      issues_found: 0,
      critical: 0,
      completed: true,
      converged: true,
      commit_full: fixHead,
      tree: fixTree,
      wtree: fixTree,
      range_base: null,
      review_scope: 'frozen',
      review_binding: { state: 'verified', start_wtree: fixTree, end_wtree: fixTree },
      timestamp: t2,
      findings: [],
    };
    const open = [{ id, fingerprint: fp }];

    withIsolatedState(repo.state, () => {
      // 1. Claimed sibling with ALL 9 safe severities (noted and deferred) clears both review and trailer
      const claimedSafeSibling = {
        skill: 'adversarial-review',
        via: 'ship',
        status: 'issues_found',
        commit_full: fixHead,
        tree: fixTree,
        completed: true,
        timestamp: t3,
        findings: SAFE_SEVS.flatMap((sev, i) => [
          { fingerprint: `src/b.ts:${i * 2 + 1}:n`, severity: sev, action: 'noted' },
          { fingerprint: `src/b.ts:${i * 2 + 2}:d`, severity: sev, action: 'deferred' },
        ]),
      };
      expect(clearByReview(repo.work, { head: fixHead, baseRef: 'origin/main', rows: [raiseRow, pass2, claimedSafeSibling], open })).toHaveLength(1);
      expect(clearByTrailer(repo.work, { head: fixHead, baseRef: 'origin/main', rows: [raiseRow, pass2, claimedSafeSibling], open })).toHaveLength(1);

      // 2. Derived clean sibling with blocking:false noted across all 9 safe severities clears
      const cleanDerivedFile = path.join(repo.root, 'safe-clean.jsonl');
      const cleanRows = SAFE_SEVS.map((sev, i) => ({
        fingerprint: `src/b.ts:${i + 1}:dn`,
        severity: sev,
        blocking: false,
        action: 'noted',
      }));
      fs.writeFileSync(cleanDerivedFile, cleanRows.map(r => JSON.stringify(r)).join('\n') + '\n');
      const derivedCleanSibling = {
        skill: 'adversarial-review',
        via: 'ship',
        status: 'clean',
        status_source: 'derived',
        findings_file: cleanDerivedFile,
        unresolved: 0,
        issues_found: cleanRows.length,
        critical: 0,
        critical_gaps: 0,
        findings_total: cleanRows.length,
        findings_open: 0,
        findings_resolved: cleanRows.length,
        commit_full: fixHead,
        tree: fixTree,
        completed: true,
        timestamp: t3,
      };
      expect(clearByReview(repo.work, { head: fixHead, baseRef: 'origin/main', rows: [raiseRow, pass2, derivedCleanSibling], open })).toHaveLength(1);
      expect(clearByTrailer(repo.work, { head: fixHead, baseRef: 'origin/main', rows: [raiseRow, pass2, derivedCleanSibling], open })).toHaveLength(1);

      // 3. Derived sibling with owner-ruled P1 alongside unflagged minor/non_blocking noted & skipped clears once ruled
      const p1Fp = 'src/b.ts:50:p1';
      const mixedFile = path.join(repo.root, 'mixed-ruled.jsonl');
      const mixedItems = [
        { fingerprint: p1Fp, severity: 'P1', action: 'deferred' },
        { fingerprint: 'src/b.ts:51:minor', severity: 'minor', action: 'noted' },
        { fingerprint: 'src/b.ts:52:nb', severity: 'non_blocking', action: 'skipped' },
        { fingerprint: 'src/b.ts:53:low', severity: 'low', action: 'noted' },
        { fingerprint: 'src/b.ts:54:nit', severity: 'nit', action: 'skipped' },
      ];
      fs.writeFileSync(mixedFile, mixedItems.map(r => JSON.stringify(r)).join('\n') + '\n');
      const mixedSibling = {
        skill: 'adversarial-review',
        via: 'ship',
        status: 'issues_open',
        status_source: 'derived',
        findings_file: mixedFile,
        unresolved: mixedItems.length,
        issues_found: mixedItems.length,
        critical: 0,
        critical_gaps: 0,
        findings_total: mixedItems.length,
        findings_open: mixedItems.length,
        findings_resolved: 0,
        commit_full: fixHead,
        tree: fixTree,
        completed: true,
        timestamp: t3,
      };
      expect(clearByReview(repo.work, { head: fixHead, baseRef: 'origin/main', rows: [raiseRow, pass2, mixedSibling], open })).toEqual([]);
      const loc = locate({ cwd: repo.work, env: process.env });
      if ('code' in loc) throw new Error(loc.message);
      const built = buildRow(
        { ...ruledNoteRow(p1Fp, fixHead, 'disclosed follow-up'), words: 'ship as note', by: 'Owner', outcome: 'approved' },
        loc.branch,
      );
      if ('code' in built) throw new Error(built.message);
      const appended = appendRows(loc, [built]);
      if ('code' in appended) throw new Error(appended.message);
      expect(clearByReview(repo.work, { head: fixHead, baseRef: 'origin/main', rows: [raiseRow, pass2, mixedSibling], open })).toHaveLength(1);
      expect(clearByTrailer(repo.work, { head: fixHead, baseRef: 'origin/main', rows: [raiseRow, pass2, mixedSibling], open })).toHaveLength(1);

      // 4. Negative controls on claimed sibling fail closed (including reopened/is_regression + fixed)
      const badItems: Array<[string, Record<string, unknown>]> = [
        ['minor blocking:true', { fingerprint: 'src/b.ts:80:blk', severity: 'minor', blocking: true, action: 'noted' }],
        ['minor malformed blocking', { fingerprint: 'src/b.ts:81:mb', severity: 'minor', blocking: 'false', action: 'noted' }],
        ['minor gate_id', { fingerprint: 'src/b.ts:82:gid', severity: 'minor', gate_id: 'g1', action: 'noted' }],
        ['minor stated blocks:yes', { fingerprint: 'src/b.ts:83:sb', severity: 'minor', stated: { blocks: 'yes' }, action: 'noted' }],
        ['minor reopened:true', { fingerprint: 'src/b.ts:84:re', severity: 'minor', reopened: true, action: 'noted' }],
        ['CRITICAL fixed reopened:true', { fingerprint: 'src/b.ts:84b:ref', severity: 'CRITICAL', action: 'fixed', reopened: true }],
        ['CRITICAL fixed is_regression:true', { fingerprint: 'src/b.ts:84c:rgf', severity: 'CRITICAL', action: 'fixed', is_regression: true }],
        ['minor tier:critical', { fingerprint: 'src/b.ts:85:tc', severity: 'minor', severity_tier: 'critical', blocking: false, action: 'noted' }],
        ['minor tier:Blocker', { fingerprint: 'src/b.ts:86:tb', severity: 'minor', severity_tier: 'Blocker', blocking: false, action: 'noted' }],
        ['P0 blocking:false', { fingerprint: 'src/b.ts:87:p0', severity: 'P0', blocking: false, action: 'noted' }],
        ['Blocker noted', { fingerprint: 'src/b.ts:88:uk', severity: 'Blocker', action: 'noted' }],
      ];
      for (const [label, item] of badItems) {
        const badSibling = { ...claimedSafeSibling, findings: [item] };
        expect(clearByReview(repo.work, { head: fixHead, baseRef: 'origin/main', rows: [raiseRow, pass2, badSibling], open }), 'review ' + label).toEqual([]);
        expect(clearByTrailer(repo.work, { head: fixHead, baseRef: 'origin/main', rows: [raiseRow, pass2, badSibling], open }), 'trailer ' + label).toEqual([]);
      }
    });
  }, 60_000);
});
