/**
 * Single-owner consolidation ratchet for review policy helpers.
 *
 * Prevents duplicate drift across review policy modules and CLIs by pinning
 * lib/review-finding-state.ts as the sole owner of finding-state classification
 * and authoritative findings_file hydration, verifying fail-closed containment
 * when roots are empty/omitted, and verifying write-time hybrid refusal.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isSupersededCapRefusal } from '../lib/branch-review-starts';
import { isPreservedMachineLocalStopReason } from '../lib/review-stop-policy';
import { deriveFromFindings, reviewFreshness, unresolvedFinding, withCollectedFindings } from '../lib/review-evidence';
import { isOpenFindingEntry, isVerifiedCleanPassRow } from '../lib/review-clean-row-dedupe';
import { stopReviewLoop } from '../lib/pr-review-history';
import { isBlocking, kindOf, summarizeReviewLoop } from '../lib/review-scope';
import { validateShipRow } from '../lib/review-eligibility';
import { rank } from '../lib/review-ledger';
import {
  classifyFindingState,
  deriveReviewStatus,
  findingBlocks,
  hasGateTag,
  hasInvalidSeverity,
  hydrateRowFindings,
  isAuthorizedNonBlockingNote,
  isCatastrophicOrOneWayFinding,
  isCriticalFinding,
  isEnforcedGateFinding,
  isOpenByAction,
  isOpenFinding,
  isRank4Severity,
  isVerifiedInteractiveGateAcceptance,
  mapSeverity,
  resolveFindingBlockingAndSeverity,
  stampGateFindings,
  visibleNonBlockingNotes,
} from '../lib/review-finding-state';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const lineCount = (rel: string) => read(rel).split('\n').length - (read(rel).endsWith('\n') ? 1 : 0);

const REVIEW_LIB_FILES = fs.readdirSync(path.join(ROOT, 'lib'))
  .filter(f => f.endsWith('.ts') && (f.startsWith('review-') || f.startsWith('branch-review-')))
  .map(f => `lib/${f}`);

describe('single-owner review policy helper ratchet', () => {
  test('lib/review-finding-state.ts is the sole owner of finding classification and findings_file hydration', () => {
    const ownedDefs = [
      'function classifyFindingState(',
      'function classifyFindingOpenState(',
      'export function classifyFindingOpenState(',
      'export const classifyFindingOpenState',
      'function findingBlocks(',
      'function rowHasOpenBlockingFinding(',
      'function rowHasAnonymousOpenBlocker(',
      'function rowOpenBlockers(',
      'function classifyReviewLogRowStatus(',
      'function hydrateRowFindings(',
      'function resolveAuthoritativeRowFindings(',
      'function stampGateFindings(',
      'function hasGateTag(',
      'function isEnforcedGateFinding(',
    ];
    for (const file of REVIEW_LIB_FILES) {
      if (file === 'lib/review-finding-state.ts') continue;
      const src = read(file);
      for (const sig of ownedDefs) {
        expect(src.includes(sig), `${file} must delegate ${sig} to lib/review-finding-state.ts`).toBe(false);
      }
      if (file !== 'lib/review-evidence.ts') {
        expect(src.includes('deriveReviewStatus('), `${file} must hydrate derived rows via hydrateRowFindings() instead of calling deriveReviewStatus() directly`).toBe(false);
      }
    }

    // Deleted split-brain patterns must never return in review-scope or ship-receipt
    const scopeSrc = read('lib/review-scope.ts');
    expect(scopeSrc).not.toContain('const rowBlocks =');
    expect(scopeSrc).not.toContain('!s.enforcedGate');
    const receiptSrc = read('bin/gstack-ship-receipt');
    expect(receiptSrc).toContain('foldAuthoritativeReviewLogBlockers(');

    const consumers = [
      'lib/review-evidence.ts',
      'lib/review-scope.ts',
      'lib/review-eligibility.ts',
      'lib/review-convergence-approvals.ts',
      'lib/branch-review-starts.ts',
      'lib/branch-review-rounds.ts',
      'lib/review-trailer-clearing.ts',
      'lib/review-clean-row-dedupe.ts',
      'lib/pr-review-history.ts',
    ];
    for (const file of consumers) {
      expect(read(file), `${file} must import from ./review-finding-state`).toContain('./review-finding-state');
    }

    // Structural whole-repo architectural guard across ALL lib/ and bin/:
    // prohibits duplicated finding-openness, reopened, gate, and findings_file hydration logic
    const allLibFiles = fs.readdirSync(path.join(ROOT, 'lib')).filter(f => f.endsWith('.ts')).map(f => `lib/${f}`);
    const allBinFiles = fs.readdirSync(path.join(ROOT, 'bin'))
      .filter(f => {
        const p = path.join(ROOT, 'bin', f);
        return fs.statSync(p).isFile();
      })
      .map(f => `bin/${f}`);
    const allProdFiles = [...allLibFiles, ...allBinFiles];

    const duplicateConstants = [
      /\bconst\s+REOPENED_VALUES\s*=/,
      /\bconst\s+CLOSED_DISP\s*=/,
      /\bfunction\s+isOpenFindingLocal\s*\(/,
      /\bfunction\s+isFindingOpenLocal\s*\(/,
      /\bconst\s+rowBlocks\s*=/,
    ];
    // Explicit allowlist of schema/derivation producers that construct or parse raw finding schemas
    const rawReopenedFieldAllowlist = new Set([
      'lib/review-finding-state.ts',
      'lib/headless-artifacts.ts',
      'lib/review-convergence.ts',
      'lib/review-convergence-types.ts',
      'lib/review-convergence-log.ts',
      'lib/review-clean-row-dedupe.ts',
      'lib/review-ledger.ts',
    ]);

    for (const file of allProdFiles) {
      const src = read(file);
      if (file !== 'lib/review-finding-state.ts') {
        for (const pat of duplicateConstants) {
          expect(pat.test(src), `${file} must not redefine canonical finding-state rule matching ${pat}`).toBe(false);
        }
        // Direct readJsonl on row.findings_file outside review-finding-state.ts is prohibited
        expect(/readJsonl\([^\n)]*\.findings_file\b/.test(src), `${file} must hydrate findings_file via hydrateRowFindings(), not raw readJsonl()`).toBe(false);
      }
      if (!rawReopenedFieldAllowlist.has(file)) {
        // Inline finding-field reopened/is_regression checks must delegate to classifyFindingState / isReopenedFinding
        expect(/\.(?:reopened|is_regression)\s*===\s*true/.test(src), `${file} must check reopened/is_regression via lib/review-finding-state.ts`).toBe(false);
      }
    }

    // Specific structural invariants on consolidated consumers:
    // 1. lib/review-evidence.ts delegates unresolvedFinding to classifyFindingState and has no cleanHydrated status bypass
    const evSrc = read('lib/review-evidence.ts');
    expect(evSrc).toContain('classifyFindingState(f,');
    expect(evSrc).not.toContain('const cleanHydrated =');
    expect(evSrc).not.toContain("f.actor === 'interactive' && (f.action === 'kept'");
    expect(evSrc).not.toMatch(/findingBlocks\(f\)\s*\|\|\s*isCriticalFinding\(f\)/);
    expect(evSrc).not.toContain('const isNonBlockingInformationalNote =');
    // 2. lib/review-trailer-clearing.ts, lib/review-clean-row-dedupe.ts, and lib/headless-artifacts.ts delegate to lib/review-finding-state.ts
    const rtcSrc = read('lib/review-trailer-clearing.ts');
    expect(rtcSrc).toContain('classifyFindingState(f,');
    expect(rtcSrc).not.toContain('const CLOSED_ACTIONS =');
    expect(rtcSrc).not.toContain('const BELOW_FLOOR_ACTIONS =');
    expect(rtcSrc).not.toContain('const CLOSED_DERIVED =');
    expect(rtcSrc).not.toContain('const isKnownBelowFloorSeverity =');
    expect(rtcSrc).not.toContain('const isNonBlockingAllowedSeverity =');
    expect(rtcSrc).not.toContain('const isNonBlockingInformationalNote =');
    const dedupeSrc = read('lib/review-clean-row-dedupe.ts');
    expect(dedupeSrc).toContain('classifyFindingState(f,');
    expect(dedupeSrc).not.toContain('const CLOSED_ACTIONS =');
    expect(dedupeSrc).not.toContain("['fixed', 'auto-fixed', 'deferred', 'noted']");
    const haSrc = read('lib/headless-artifacts.ts');
    expect(haSrc).not.toContain('export function isOpenFinding(');
    expect(haSrc).not.toContain('export function isOpenByAction(');
    expect(haSrc).not.toContain('export function deriveReviewStatus(');
    // 3. Every isFindingClosed() call in lib/branch-review-rounds.ts passes the 6th gateIds argument (no rule-closes-gate gap)
    const brrSrc = read('lib/branch-review-rounds.ts');
    const isFindingClosedCalls = brrSrc.match(/isFindingClosed\((?:[^()]|\([^()]*\))*\)/g) ?? [];
    expect(isFindingClosedCalls.length).toBeGreaterThanOrEqual(8);
    for (const call of isFindingClosedCalls) {
      const inner = call.slice('isFindingClosed('.length, -1);
      // Skip function declaration header
      if (inner.includes('cwd: string')) continue;
      const argCount = inner.split(',').length;
      expect(argCount, `Every isFindingClosed call in lib/branch-review-rounds.ts must pass gateIds and uncertifiableIds: ${call}`).toBe(7);
    }
  });

  test('hydrateRowFindings and withCollectedFindings fail closed when stateRoot or cwd is empty or omitted', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rfs-contain-'));
    try {
      const fPath = path.join(tmpDir, 'findings.jsonl');
      const item = { fingerprint: 'src/a.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'fixed' };
      fs.writeFileSync(fPath, JSON.stringify(item) + '\n');
      const row = {
        skill: 'review',
        via: 'ship',
        status: 'clean',
        status_source: 'derived',
        findings_file: fPath,
        issues_found: 1,
        findings_total: 1,
        findings_open: 0,
        unresolved: 0,
        critical_gaps: 0,
        findings_resolved: 1,
      };
      // Empty stateRoot, empty cwd, or both MUST fail closed with findings_file_escapes_roots (never fail open via os.tmpdir)
      expect(hydrateRowFindings(row, { stateRoot: '', cwd: '' })).toMatchObject({ ok: false, reason: 'findings_file_escapes_roots' });
      expect(hydrateRowFindings(row, { stateRoot: tmpDir, cwd: '' })).toMatchObject({ ok: false, reason: 'findings_file_escapes_roots' });
      expect(hydrateRowFindings(row, { stateRoot: '', cwd: tmpDir })).toMatchObject({ ok: false, reason: 'findings_file_escapes_roots' });
      // Valid non-empty roots succeed
      expect(hydrateRowFindings(row, { stateRoot: tmpDir, cwd: tmpDir }).ok).toBe(true);
      // withCollectedFindings sets findings_unread on empty roots even on status=clean
      const copy: Record<string, any> = structuredClone(row);
      withCollectedFindings([copy], { stateRoot: '', cwd: '' });
      expect(copy.findings).toBeUndefined();
      expect(copy.findings_unread).toBeTruthy();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('canonical finding-state predicates and write-time hybrid refusal enforce unified policy', () => {
    expect(read('lib/review-evidence.ts')).toContain('REVIEW_HYBRID_FINDINGS_REFUSED');
    expect(read('lib/result-codes-release.ts')).toContain('REVIEW_HYBRID_FINDINGS_REFUSED');
    expect(isRank4Severity('CRITICAL')).toBe(true);
    expect(isRank4Severity('P0')).toBe(true);
    // Boolean gate:true is an enforced gate finding everywhere
    expect(isEnforcedGateFinding({ gate: true })).toBe(true);
    expect(hasGateTag({ gate: true })).toBe(true);
    expect(findingBlocks({ gate: true, blocking: false, action: 'deferred' })).toBe(true);
    expect(classifyFindingState({ gate: true, blocking: false, action: 'deferred' }, { mode: 'disposition' }).isOpen).toBe(true);
    // CRITICAL + blocking:false + action:deferred blocks and stays open without verified outsideDiff
    expect(findingBlocks({ severity: 'CRITICAL', blocking: false, action: 'deferred' })).toBe(true);
    expect(classifyFindingState({ severity: 'CRITICAL', blocking: false, action: 'deferred' }, { mode: 'disposition' }).isOpen).toBe(true);
    // fixed + reopened and fixed + disposition:deferred both stay open
    expect(classifyFindingState({ severity: 'CRITICAL', blocking: true, action: 'fixed', reopened: true }, { mode: 'disposition' }).isOpen).toBe(true);
    expect(classifyFindingState({ severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'deferred' }, { mode: 'disposition' }).isOpen).toBe(true);
    // Hybrid derived + inline findings refused at write time
    expect(() => deriveFromFindings({ skill: 'review', findings: [{ id: 'x' }] }, 'missing.jsonl')).toThrow('REVIEW_HYBRID_FINDINGS_REFUSED');

    // Interactive stampGateFindings allows string gate + restored OR kept with non-empty reason;
    // refuses bare kept (missing/blank reason), boolean gate:true, and unattended/spawned/headless sessions.
    const stamped = [
      { fingerprint: 'src/a.ts:1:g', gate: true, gate_id: 'g-bool', action: 'restored', actor: 'interactive' },
      { fingerprint: 'src/a.ts:2:g', gate: true, gate_id: 'g-bool2', action: 'kept', actor: 'interactive', reason: 'cannot waive bool gate' },
      { fingerprint: 'src/a.ts:3:g', gate: 'pregate', gate_id: 'g-bare', action: 'kept', actor: 'interactive' },
      { fingerprint: 'src/a.ts:4:g', gate: 'pregate', gate_id: 'g-blank', action: 'kept', actor: 'interactive', reason: '   ' },
      { fingerprint: 'src/a.ts:5:g', gate: 'pregate', gate_id: 'g-kept', action: 'kept', actor: 'human', reason: 'approved in interactive session' },
      { fingerprint: 'src/a.ts:6:g', gate: 'pregate', gate_id: 'g-ok', action: 'restored', actor: 'human' },
    ];
    stampGateFindings(stamped, undefined);
    expect(stamped[0]).toMatchObject({ actor: 'interactive', action: 'open' });
    expect(stamped[1]).toMatchObject({ actor: 'interactive', action: 'open' });
    expect(stamped[1].reason).toBeUndefined();
    expect(stamped[2]).toMatchObject({ actor: 'interactive', action: 'open' });
    expect(stamped[3]).toMatchObject({ actor: 'interactive', action: 'open' });
    expect(stamped[3].reason).toBeUndefined();
    expect(stamped[4]).toMatchObject({ actor: 'interactive', action: 'kept', reason: 'approved in interactive session' });
    expect(stamped[5]).toMatchObject({ actor: 'interactive', action: 'restored' });
    for (const kind of ['unattended', 'spawned', 'headless'] as const) {
      const u = [{ fingerprint: 'src/a.ts:7:g', gate: 'pregate', gate_id: 'g-unatt', action: 'kept', actor: 'interactive', reason: 'cannot self-certify' }];
      stampGateFindings(u, kind);
      expect(u[0]).toMatchObject({ actor: kind, action: 'open' });
      expect(u[0].reason).toBeUndefined();
    }

    // reviewFreshness / unresolvedFinding reject forged interactive gates and fixed+open/deferred status mismatches
    const w = 'c'.repeat(40);
    const cleanRowWith = (f: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      skill: 'review', status: 'clean', issues_found: 0, critical: 0, completed: true, converged: true, wtree: w,
      review_binding: { state: 'verified', start_wtree: w, end_wtree: w }, findings: [f], status_source: 'claimed', ...extra,
    });
    for (const bad of [
      { fingerprint: 'src/app.ts:1:g', severity: 'LOW', blocking: false, gate: true, gate_id: 'g-bool', actor: 'interactive', action: 'restored' },
      { fingerprint: 'src/app.ts:1:g', severity: 'LOW', blocking: false, gate: 'pregate', gate_id: 'g-str', actor: 'interactive', action: 'kept' },
      { fingerprint: 'src/app.ts:1:b', severity: 'CRITICAL', blocking: true, action: 'fixed', status: 'open' },
      { fingerprint: 'src/app.ts:1:b', severity: 'CRITICAL', blocking: true, action: 'fixed', status: 'deferred' },
      { fingerprint: 'src/app.ts:1:b', severity: 'CRITICAL', blocking: true, disposition: 'fixed', status: 'open' },
    ]) {
      expect(unresolvedFinding(bad)).toBe(true);
      expect(reviewFreshness(cleanRowWith(bad), w)?.status).toBe('UNVERIFIED');
    }

    // review-clean-row-dedupe rejects inline fixed + disposition/status:deferred on blocking findings
    const defFixed = { id: 'F1', severity: 'HIGH', blocking: true, action: 'fixed', disposition: 'deferred' };
    const stDefFixed = { id: 'F2', severity: 'HIGH', blocking: true, action: 'fixed', status: 'deferred' };
    expect(isOpenFindingEntry(defFixed)).toBe(true);
    expect(isOpenFindingEntry(stDefFixed)).toBe(true);
    expect(isVerifiedCleanPassRow({
      skill: 'review', via: 'ship', status: 'clean', completed: true, converged: true, review_scope: 'frozen',
      commit_full: 'a'.repeat(40), tree: 'b'.repeat(40), wtree: 'b'.repeat(40), findings: [defFixed],
    })).toBe(false);
    expect(isVerifiedCleanPassRow({
      skill: 'review', via: 'ship', status: 'clean', completed: true, converged: true, review_scope: 'frozen',
      commit_full: 'a'.repeat(40), tree: 'b'.repeat(40), wtree: 'b'.repeat(40), findings: [stDefFixed],
    })).toBe(false);
  });

  test('stop-lock caller paths preserve spend-cap stops and refuse voice, scoped, or non-ancestor clearing', () => {
    const headA = 'a'.repeat(40);
    const headB = 'b'.repeat(40);
    const treeA = '1'.repeat(40);
    const treeB = '2'.repeat(40);
    const revA = { head: headA, tree: treeA };
    const costStop = {
      source: 'cap-refusal',
      head: headA,
      tree: treeA,
      at: '2026-12-20T10:00:00Z',
      unresolved_blockers: [] as string[],
      reason: 'convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached)',
    };
    const capStop = {
      source: 'cap-refusal',
      head: headA,
      tree: treeA,
      at: '2026-12-20T10:00:00Z',
      unresolved_blockers: [] as string[],
      reason: 'PR_ROUND_CAP: branch reached the 2-round review cap (2/2)',
    };
    // Spend-cap / churning stops are preserved machine-local stops and never superseded by clean records
    expect(isPreservedMachineLocalStopReason(costStop.reason)).toBe(true);
    expect(isSupersededCapRefusal(costStop, revA, {
      rounds: 1, cap: 2,
      records: [{ source: 'dispatch', head: headA, tree: treeA, started_at: '2026-12-20T10:05:00Z', status: 'clean' }],
    })).toBe(false);
    // Standalone review-log voice rows, voices_only rows, and non-matching/non-ancestor heads cannot supersede stops
    for (const badRec of [
      { source: 'review-log', head: headA, tree: treeA, started_at: '2026-12-20T10:05:00Z', status: 'clean' },
      { source: 'dispatch', voices_only: true as const, head: headA, tree: treeA, started_at: '2026-12-20T10:05:00Z', status: 'clean' },
      { source: 'dispatch', head: headB, tree: treeB, started_at: '2026-12-20T10:05:00Z', status: 'clean' },
    ]) {
      expect(isSupersededCapRefusal(capStop, revA, { rounds: 2, cap: 2, records: [badRec] })).toBe(false);
    }
    // Live convergence bridge keeps strict same-head/same-tree guard intact
    const bridgeSrc = read('lib/review-convergence-bridge.ts');
    expect(bridgeSrc).toContain('unfixed_blockers_on_reviewed_head');
    expect(bridgeSrc).toContain('summary.revision.tree === derived.input.current_tree_sha');
  });

  test('cross-consumer behavioral parity matrix agrees across all finding consumers and separates visibility from blocking', () => {
    const w = 'd'.repeat(40);
    const ts = '2026-12-20T12:00:00.000Z';
    const cleanRow = (f: Record<string, unknown>) => ({
      skill: 'review', via: 'ship', pass: 1, status: 'clean', issues_found: 0, critical: 0,
      completed: true, converged: true, review_scope: 'frozen', timestamp: ts,
      commit_full: 'a'.repeat(40), tree: w, wtree: w,
      review_binding: { state: 'verified', started_at: ts, start_wtree: w, end_wtree: w },
      findings: [f], status_source: 'claimed',
    });

    interface MatrixCase {
      label: string;
      finding: Record<string, unknown>;
      expectOpen: boolean;
      expectVisibleNote: boolean;
      expectCatastrophic?: boolean;
      expectInteractiveGate?: boolean;
      expectLoopBlocks?: boolean;
    }

    const matrix: MatrixCase[] = [
      { label: 'authorized nonblocking CRITICAL note for ordinary reversible risk', finding: { fingerprint: 'src/app.ts:10:logic', path: 'src/app.ts', line: 10, severity: 'CRITICAL', blocking: false, action: 'noted', raised_by: 'specialist' }, expectOpen: false, expectVisibleNote: true, expectCatastrophic: false, expectLoopBlocks: false },
      { label: 'authorized nonblocking INFORMATIONAL note', finding: { fingerprint: 'src/app.ts:11:style', path: 'src/app.ts', line: 11, severity: 'INFORMATIONAL', blocking: false, action: 'noted', raised_by: 'specialist' }, expectOpen: false, expectVisibleNote: true, expectCatastrophic: false, expectLoopBlocks: false },
      { label: 'verified interactive string gate kept with non-empty reason', finding: { fingerprint: 'test/a.test.ts:5:gate-integrity', path: 'test/a.test.ts', line: 5, severity: 'CRITICAL', blocking: true, gate: 'RH-15', gate_id: 'g-int1', actor: 'interactive', action: 'kept', reason: 'verified timeout bump' }, expectOpen: false, expectVisibleNote: false, expectInteractiveGate: true, expectLoopBlocks: true },
      { label: 'verified interactive string gate restored', finding: { fingerprint: 'test/a.test.ts:6:gate-integrity', path: 'test/a.test.ts', line: 6, severity: 'CRITICAL', blocking: true, gate: 'RH-15', gate_id: 'g-int2', actor: 'interactive', action: 'restored' }, expectOpen: false, expectVisibleNote: false, expectInteractiveGate: false, expectLoopBlocks: true },
      { label: 'catastrophic data-loss CRITICAL noted with blocking:false', finding: { fingerprint: 'src/db.ts:20:data-loss', path: 'src/db.ts', line: 20, severity: 'CRITICAL', blocking: false, action: 'noted', category: 'data-loss' }, expectOpen: true, expectVisibleNote: false, expectCatastrophic: true, expectLoopBlocks: true },
      { label: 'catastrophic security/intrusion CRITICAL noted with blocking:false', finding: { fingerprint: 'src/auth.ts:21:security', path: 'src/auth.ts', line: 21, severity: 'CRITICAL', blocking: false, action: 'noted', category: 'intrusion' }, expectOpen: true, expectVisibleNote: false, expectCatastrophic: true, expectLoopBlocks: true },
      { label: 'canonical cross-cutting specialist CRITICAL noted with blocking:false', finding: { fingerprint: 'src/boundary.ts:21:logic', path: 'src/boundary.ts', line: 21, severity: 'CRITICAL', blocking: false, action: 'noted', specialist: 'cross-cutting', category: 'cross-cutting' }, expectOpen: true, expectVisibleNote: false, expectCatastrophic: true, expectLoopBlocks: true },
      { label: 'canonical red-team fingerprint CRITICAL noted with blocking:false', finding: { fingerprint: 'src/boundary.ts:22:red-team', path: 'src/boundary.ts', line: 22, severity: 'CRITICAL', blocking: false, action: 'noted' }, expectOpen: true, expectVisibleNote: false, expectCatastrophic: true, expectLoopBlocks: true },
      { label: 'canonical multi-segment red-team fingerprint CRITICAL noted with blocking:false', finding: { fingerprint: 'src/boundary.ts:23:red-team:bypass', path: 'src/boundary.ts', line: 23, severity: 'CRITICAL', blocking: false, action: 'noted' }, expectOpen: true, expectVisibleNote: false, expectCatastrophic: true, expectLoopBlocks: true },
      { label: 'catastrophic privacy/authority CRITICAL noted with blocking:false', finding: { fingerprint: 'src/acl.ts:22:privacy', path: 'src/acl.ts', line: 22, severity: 'CRITICAL', blocking: false, action: 'noted', category: 'authority' }, expectOpen: true, expectVisibleNote: false, expectCatastrophic: true, expectLoopBlocks: true },
      { label: 'explicit one_way:true on HIGH noted with blocking:false', finding: { fingerprint: 'src/mig.ts:23:schema', path: 'src/mig.ts', line: 23, severity: 'HIGH', blocking: false, action: 'noted', one_way: true }, expectOpen: true, expectVisibleNote: false, expectCatastrophic: true, expectLoopBlocks: true },
      { label: 'explicit catastrophic:true on MEDIUM noted with blocking:false', finding: { fingerprint: 'src/billing.ts:24:charge', path: 'src/billing.ts', line: 24, severity: 'MEDIUM', blocking: false, action: 'noted', catastrophic: true }, expectOpen: true, expectVisibleNote: false, expectCatastrophic: true, expectLoopBlocks: true },
      { label: 'explicit reversibility:irreversible on HIGH noted with blocking:false', finding: { fingerprint: 'src/drop.ts:25:cleanup', path: 'src/drop.ts', line: 25, severity: 'HIGH', blocking: false, action: 'noted', reversibility: 'irreversible' }, expectOpen: true, expectVisibleNote: false, expectCatastrophic: true, expectLoopBlocks: true },
      { label: 'unclassified CRITICAL noted without blocking:false', finding: { fingerprint: 'src/app.ts:30:logic', path: 'src/app.ts', line: 30, severity: 'CRITICAL', action: 'noted' }, expectOpen: true, expectVisibleNote: false, expectLoopBlocks: true },
      { label: 'in-diff deferred CRITICAL with blocking:false', finding: { fingerprint: 'src/app.ts:31:logic', path: 'src/app.ts', line: 31, severity: 'CRITICAL', blocking: false, action: 'deferred' }, expectOpen: true, expectVisibleNote: false, expectLoopBlocks: true },
      { label: 'reopened CRITICAL even with blocking:false and action:noted', finding: { fingerprint: 'src/app.ts:32:logic', path: 'src/app.ts', line: 32, severity: 'CRITICAL', blocking: false, action: 'noted', reopened: true }, expectOpen: true, expectVisibleNote: false, expectLoopBlocks: true },
      { label: 'bare interactive kept without reason', finding: { fingerprint: 'test/a.test.ts:40:gate-integrity', path: 'test/a.test.ts', line: 40, severity: 'LOW', blocking: false, gate: 'RH-15', gate_id: 'g-bare', actor: 'interactive', action: 'kept' }, expectOpen: true, expectVisibleNote: false, expectInteractiveGate: false, expectLoopBlocks: true },
      { label: 'boolean gate:true with interactive kept+reason', finding: { fingerprint: 'test/a.test.ts:41:gate-integrity', path: 'test/a.test.ts', line: 41, severity: 'LOW', blocking: false, gate: true, gate_id: 'g-bool', actor: 'interactive', action: 'kept', reason: 'attempted bypass' }, expectOpen: true, expectVisibleNote: false, expectInteractiveGate: false, expectLoopBlocks: true },
      { label: 'unattended string gate kept+reason without verified approval', finding: { fingerprint: 'test/a.test.ts:42:gate-integrity', path: 'test/a.test.ts', line: 42, severity: 'LOW', blocking: false, gate: 'RH-15', gate_id: 'g-unatt', actor: 'unattended', action: 'kept', reason: 'attempted self-cert' }, expectOpen: true, expectVisibleNote: false, expectInteractiveGate: false, expectLoopBlocks: true },
    ];

    for (const tc of matrix) {
      const f = tc.finding;
      const row = cleanRow(f);
      if (tc.expectCatastrophic !== undefined) expect(isCatastrophicOrOneWayFinding(f), tc.label).toBe(tc.expectCatastrophic);
      if (tc.expectInteractiveGate !== undefined) expect(isVerifiedInteractiveGateAcceptance(f), tc.label).toBe(tc.expectInteractiveGate);
      expect(isAuthorizedNonBlockingNote(f), tc.label).toBe(tc.expectVisibleNote);
      expect(visibleNonBlockingNotes(row).length > 0, tc.label + ': visibility').toBe(tc.expectVisibleNote);
      expect(isOpenFinding(f), tc.label + ': isOpenFinding').toBe(tc.expectOpen);
      expect(unresolvedFinding(f), tc.label + ': unresolvedFinding').toBe(tc.expectOpen);
      expect(reviewFreshness(row, w)?.status, tc.label + ': reviewFreshness').toBe(tc.expectOpen ? 'UNVERIFIED' : 'CURRENT');
      expect(isOpenFindingEntry(f), tc.label + ': isOpenFindingEntry').toBe(tc.expectOpen);
      const scopeSummary = summarizeReviewLoop([row], '2026-12-20T00:00:00.000Z', [], []);
      expect(Boolean(scopeSummary.open && scopeSummary.open.length > 0), tc.label + ': summarizeReviewLoop.open').toBe(tc.expectOpen);
      if (tc.expectVisibleNote) {
        expect(scopeSummary.blocking_found, tc.label + ': scope blocking_found').toBe(0);
        expect(scopeSummary.noted, tc.label + ': scope noted').toBe(1);
      }
      if (tc.expectLoopBlocks !== undefined) {
        expect(findingBlocks(f), tc.label + ': findingBlocks').toBe(tc.expectLoopBlocks);
        const loop = stopReviewLoop([row], '2026-12-20T00:00:00.000Z');
        expect(loop.blocking_found, tc.label + ': stopReviewLoop.blocking_found').toBe(tc.expectLoopBlocks ? 1 : 0);
      }
    }
  });

  test('unified single-row blocking predicates handle advisory CRITICAL, severity_tier, prototype keys, tagless gates, and cross-cutting non-security topics', () => {
    // 1. advisory:true + severity:CRITICAL parity across kindOf / isBlocking / findingBlocks / isOpenFindingEntry / summarizeReviewLoop / stopReviewLoop
    const w = 'e'.repeat(40);
    const ts = '2026-12-20T12:00:00.000Z';
    const wrapRow = (f: Record<string, unknown>) => ({
      skill: 'review', via: 'ship', pass: 1, status: 'issues_found', completed: true, converged: true,
      review_scope: 'frozen', timestamp: ts, commit_full: 'a'.repeat(40), tree: w, wtree: w,
      review_binding: { state: 'verified', started_at: ts, start_wtree: w, end_wtree: w }, findings: [f],
    });
    const advNoted = { fingerprint: 'src/a.ts:1:logic', path: 'src/a.ts', line: 1, category: 'logic', severity: 'CRITICAL', advisory: true, action: 'noted' };
    expect(kindOf(advNoted)).toBe('advisory');
    expect(isBlocking(advNoted)).toBe(false);
    expect(findingBlocks(advNoted)).toBe(false);
    expect(isAuthorizedNonBlockingNote(advNoted)).toBe(true);
    expect(isOpenFindingEntry(advNoted)).toBe(false);
    expect(summarizeReviewLoop([wrapRow(advNoted)], '2026-12-20T00:00:00.000Z')).toMatchObject({ blocking_found: 0, noted: 1 });
    expect(stopReviewLoop([wrapRow(advNoted)], '2026-12-20T00:00:00.000Z')).toMatchObject({ blocking_found: 0, noted: 1 });

    for (const [label, f] of [
      ['advisory CRITICAL action:open', { fingerprint: 'src/a.ts:2:logic', category: 'logic', severity: 'CRITICAL', advisory: true, action: 'open' }],
      ['advisory CRITICAL severity_tier:CRITICAL noted', { fingerprint: 'src/a.ts:3:logic', category: 'logic', severity: 'CRITICAL', severity_tier: 'CRITICAL', advisory: true, action: 'noted' }],
      ['advisory CRITICAL category:security noted', { fingerprint: 'src/a.ts:4:security', category: 'security', severity: 'CRITICAL', advisory: true, action: 'noted' }],
      ['advisory CRITICAL blocking:false action:deferred', { fingerprint: 'src/a.ts:5:logic', category: 'logic', severity: 'CRITICAL', advisory: true, blocking: false, action: 'deferred' }],
    ] as const) {
      expect(findingBlocks(f), label + ': findingBlocks').toBe(true);
      expect(isOpenFindingEntry(f), label + ': isOpenFindingEntry').toBe(true);
      expect(summarizeReviewLoop([wrapRow(f)], '2026-12-20T00:00:00.000Z').blocking_found, label + ': summarize').toBe(1);
      expect(stopReviewLoop([wrapRow(f)], '2026-12-20T00:00:00.000Z').blocking_found, label + ': stop').toBe(1);
    }
    expect(kindOf({ severity: 'CRITICAL', severity_tier: 'CRITICAL', advisory: true })).toBe('defect');
    expect(isBlocking({ severity: 'CRITICAL', severity_tier: 'CRITICAL', advisory: true })).toBe(true);

    // 2. Non-security cross-cutting / red-team CRITICALs with explicit non-security topic are NOT over-blocked from ship-with-known-issues,
    //    while opaque sf- hashes, dedicated security/auth/secret reader IDs, untyped cross-cutting CRITICALs, and unrated security rows stay blocked.
    for (const nonSec of [
      { id: 'cross-cutting#2', ledger_id: 'p1/cross-cutting#2', raised_by: 'cross-cutting', category: 'logic', fingerprint: 'src/a.ts:10:logic', severity: 'CRITICAL', blocking: false, action: 'noted' },
      { id: 'red-team#1', ledger_id: 'p1/red-team#1', raised_by: 'red-team', category: 'correctness', fingerprint: 'src/a.ts:11:correctness', severity: 'CRITICAL', blocking: false, action: 'noted' },
      { fingerprint: 'src/c.ts:1:logic', severity: 'CRITICAL', advisory: true, action: 'noted', raised_by: 'security' },
      { id: 'specialist/testing#1', severity: 'INVESTIGATE' },
      { raised_by: 'src/security.ts:10', severity: 'INVESTIGATE' },
      { id: 'p1/cross-cutting#2', category: 'logic', severity: 'INVESTIGATE', blocking: false, action: 'noted' },
      { id: 'p1/cross-cutting#2', category: 'logic', severity: 'FIXABLE', blocking: false, action: 'noted' },
    ]) {
      expect(isCatastrophicOrOneWayFinding(nonSec), JSON.stringify(nonSec) + ': not catastrophic').toBe(false);
    }
    for (const secRow of [
      { id: 'p1/cross-cutting#2', severity: 'CRITICAL', blocking: false, action: 'noted' },
      { id: 'p1/cross-cutting#2', category: 'security', fingerprint: 'src/a.ts:1:logic', severity: 'CRITICAL', blocking: false, action: 'noted' },
      { id: 'p1/cross-cutting#2', category: 'logic', severity: 'BOGUS', blocking: false, action: 'noted' },
      { id: 'sf-0123456789ab', category: 'logic', fingerprint: 'src/a.ts:1:logic', severity: 'CRITICAL', blocking: false, action: 'noted' },
      { id: 'specialist/security#1', fingerprint: 'src/a.ts:1:logic', severity: 'CRITICAL', blocking: false, action: 'noted' },
      { fingerprint: 'src/c.ts:1:logic', severity: 'CRITICAL', blocking: false, action: 'noted', raised_by: 'security' },
      { fingerprint: 'src/c.ts:2:logic', severity: 'CRITICAL', blocking: false, action: 'noted', raised_by: 'auth' },
      { fingerprint: 'src/c.ts:3:logic', severity: 'CRITICAL', blocking: false, action: 'noted', raised_by: 'secret' },
      { id: 'targeted/auth#1', severity: 'BOGUS' },
      { id: 'targeted/secret#1', severity: 'BOGUS' },
      { category: 'xss', severity: 'CRITICAL', blocking: false, action: 'noted' },
      { category: 'security', status: 'resolved', blocking: false },
    ]) {
      expect(isCatastrophicOrOneWayFinding(secRow), JSON.stringify(secRow) + ': catastrophic').toBe(true);
      expect(findingBlocks(secRow), JSON.stringify(secRow) + ': findingBlocks').toBe(true);
      expect(isAuthorizedNonBlockingNote(secRow), JSON.stringify(secRow) + ': not authorized note').toBe(false);
    }

    // 3. severity_tier:CRITICAL, prototype-key severities, and tagless gate findings
    expect(isCriticalFinding({ severity: 'high', severity_tier: 'critical' })).toBe(true);
    expect(deriveReviewStatus([{ severity: 'high', severity_tier: 'critical', action: 'open' }]).critical_gaps).toBe(1);
    expect(findingBlocks({ severity: 'MEDIUM', severity_tier: 'CRITICAL', stated: { blocks: 'no' } })).toBe(true);
    expect(() => validateShipRow({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true,
      status: 'issues_found', issues_found: 1, critical: 1,
      findings: [{ ledger_id: 'p1/s#1', severity: 'high', severity_tier: 'critical', action: 'fixed' }],
    })).not.toThrow();

    for (const badKey of ['constructor', '__proto__', '[CONSTRUCTOR]']) {
      expect(mapSeverity(badKey), badKey + ': mapSeverity').toBeNull();
      expect(rank(badKey), badKey + ': rank').toBeNull();
      const protoFinding = { category: 'security', severity: badKey, blocking: false, action: 'noted' };
      expect(hasInvalidSeverity(protoFinding), badKey + ': hasInvalidSeverity').toBe(true);
      expect(findingBlocks(protoFinding), badKey + ': findingBlocks').toBe(true);
      expect(isOpenFindingEntry(protoFinding), badKey + ': isOpenFindingEntry').toBe(true);
      expect(resolveFindingBlockingAndSeverity(protoFinding), badKey + ': resolver').toEqual({ isBlocking: true, severity: null });
    }

    expect(isOpenByAction({ category: 'gate-integrity', severity: 'informational', blocking: false, action: 'deferred' })).toBe(true);
    expect(isOpenFinding({ category: 'gate-integrity', severity: 'CRITICAL', disposition: 'deferred' })).toBe(true);
    expect(isOpenFinding({ category: 'prereg-with-results', severity: 'CRITICAL', disposition: 'rejected' })).toBe(true);
    const taglessGateDef = { ledger_id: 'p1/s#1', fingerprint: 'outside.ts:1:gate-integrity', path: 'outside.ts', line: 1, category: 'gate-integrity', severity: 'CRITICAL', action: 'deferred', locus: 'outside', scope: 'defer' };
    expect(classifyFindingState(taglessGateDef, { mode: 'disposition', outsideDiff: p => p === 'outside.ts' }).isVerifiedOutsideDeferred).toBe(false);
    expect(classifyFindingState(taglessGateDef, { mode: 'disposition', outsideDiff: p => p === 'outside.ts' }).isOpen).toBe(true);
  });

  test('consolidated single-owner module stays compact within size headroom', () => {
    expect(lineCount('lib/review-finding-state.ts')).toBeLessThanOrEqual(300);
  });
});
