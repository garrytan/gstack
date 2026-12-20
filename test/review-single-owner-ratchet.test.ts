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
import {
  classifyFindingState,
  findingBlocks,
  hasGateTag,
  hydrateRowFindings,
  isEnforcedGateFinding,
  isRank4Severity,
  stampGateFindings,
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
    // 2. lib/review-trailer-clearing.ts and lib/review-clean-row-dedupe.ts both delegate to classifyFindingState and drop local CLOSED_ACTIONS
    const rtcSrc = read('lib/review-trailer-clearing.ts');
    expect(rtcSrc).toContain('classifyFindingState(f,');
    expect(rtcSrc).not.toContain('const CLOSED_ACTIONS =');
    const dedupeSrc = read('lib/review-clean-row-dedupe.ts');
    expect(dedupeSrc).toContain('classifyFindingState(f,');
    expect(dedupeSrc).not.toContain('const CLOSED_ACTIONS =');
    // 3. Every isFindingClosed() call in lib/branch-review-rounds.ts passes the 6th gateIds argument (no rule-closes-gate gap)
    const brrSrc = read('lib/branch-review-rounds.ts');
    const isFindingClosedCalls = brrSrc.match(/isFindingClosed\((?:[^()]|\([^()]*\))*\)/g) ?? [];
    expect(isFindingClosedCalls.length).toBeGreaterThanOrEqual(8);
    for (const call of isFindingClosedCalls) {
      const inner = call.slice('isFindingClosed('.length, -1);
      // Skip function declaration header
      if (inner.includes('cwd: string')) continue;
      const argCount = inner.split(',').length;
      expect(argCount, `Every isFindingClosed call in lib/branch-review-rounds.ts must pass gateIds: ${call}`).toBe(6);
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

    // Interactive stampGateFindings allows ONLY string gate + restored; forces interactive kept and boolean gate:true open
    const stamped = [
      { fingerprint: 'src/a.ts:1:g', gate: true, gate_id: 'g-bool', action: 'restored', actor: 'interactive' },
      { fingerprint: 'src/a.ts:2:g', gate: 'pregate', gate_id: 'g-str', action: 'kept', actor: 'interactive', reason: 'forged' },
      { fingerprint: 'src/a.ts:3:g', gate: 'pregate', gate_id: 'g-ok', action: 'restored', actor: 'interactive' },
    ];
    stampGateFindings(stamped, undefined);
    expect(stamped[0]).toMatchObject({ actor: 'interactive', action: 'open' });
    expect(stamped[1]).toMatchObject({ actor: 'interactive', action: 'open' });
    expect(stamped[1].reason).toBeUndefined();
    expect(stamped[2]).toMatchObject({ actor: 'interactive', action: 'restored' });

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

  test('consolidated single-owner module stays compact within size headroom', () => {
    expect(lineCount('lib/review-finding-state.ts')).toBeLessThanOrEqual(300);
  });
});
