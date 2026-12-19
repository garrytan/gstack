/**
 * Single-owner consolidation ratchet for review policy helpers.
 *
 * Prevents duplicate drift across review policy modules by pinning canonical
 * owners for finding openness/hydration, git ancestry/stop-clearing, and
 * write-time hybrid findings refusal, along with module-size headroom ceilings.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { deriveFromFindings } from '../lib/review-evidence';
import { classifyFindingState, hydrateRowFindings, isRank4Severity } from '../lib/review-finding-state';
import { doesRecordClearStop, isVerifiedCleanRecord } from '../lib/review-stop-clearing';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const lineCount = (rel: string) => read(rel).split('\n').length - (read(rel).endsWith('\n') ? 1 : 0);

const REVIEW_LIB_FILES = fs.readdirSync(path.join(ROOT, 'lib'))
  .filter(f => f.endsWith('.ts') && (f.startsWith('review-') || f.startsWith('branch-review-')))
  .map(f => `lib/${f}`);

describe('single-owner review policy helper ratchet', () => {
  test('lib/review-finding-state.ts is the sole owner of finding openness classification and findings_file hydration', () => {
    const ownedDefs = [
      'function classifyFindingState(',
      'export function classifyFindingOpenState(',
      'export const classifyFindingOpenState',
      'function rowHasOpenBlockingFinding(',
      'function rowHasAnonymousOpenBlocker(',
      'function rowOpenBlockers(',
      'function classifyReviewLogRowStatus(',
      'function hydrateRowFindings(',
      'function resolveAuthoritativeRowFindings(',
      'function stampGateFindings(',
    ];
    for (const file of REVIEW_LIB_FILES) {
      if (file === 'lib/review-finding-state.ts') continue;
      const src = read(file);
      for (const sig of ownedDefs) {
        expect(src.includes(sig), `${file} must delegate ${sig} to lib/review-finding-state.ts`).toBe(false);
      }
      // Only lib/review-finding-state.ts (read-time hydration) and lib/review-evidence.ts (write-time derivation)
      // may call deriveReviewStatus() directly inside review modules.
      if (file !== 'lib/review-evidence.ts') {
        expect(src.includes('deriveReviewStatus('), `${file} must hydrate derived rows via hydrateRowFindings() instead of calling deriveReviewStatus() directly`).toBe(false);
      }
    }
    const consumers = [
      'lib/review-evidence.ts',
      'lib/review-eligibility.ts',
      'lib/review-convergence-approvals.ts',
      'lib/branch-review-starts.ts',
      'lib/review-trailer-clearing.ts',
      'lib/review-clean-row-dedupe.ts',
    ];
    for (const file of consumers) {
      expect(read(file), `${file} must import from ./review-finding-state`).toContain('./review-finding-state');
    }
  });

  test('lib/review-stop-clearing.ts is the sole owner of cached git ancestry and stop-clearing predicates', () => {
    const ownedDefs = [
      'function isAncestorCached(',
      'function isStrictAncestorCached(',
      'function doesRecordClearStop(',
      'function isStopClearedByRecords(',
      'function isSupersededCapRefusalStop(',
      'function findBlockingStopAt(',
    ];
    for (const file of REVIEW_LIB_FILES) {
      if (file === 'lib/review-stop-clearing.ts') continue;
      const src = read(file);
      for (const sig of ownedDefs) {
        expect(src.includes(sig), `${file} must delegate ${sig} to lib/review-stop-clearing.ts`).toBe(false);
      }
    }
    const stopConsumers = [
      'lib/branch-review-rounds.ts',
      'lib/branch-review-starts.ts',
      'lib/review-convergence-voices.ts',
      'lib/review-task-continuity.ts',
      'lib/review-evidence.ts',
      'lib/review-trailer-clearing.ts',
    ];
    for (const file of stopConsumers) {
      expect(read(file), `${file} must import from ./review-stop-clearing`).toContain('./review-stop-clearing');
    }
  });

  test('lib/review-evidence.ts owns write-time REVIEW_HYBRID_FINDINGS_REFUSED and canonical exports behave consistently', () => {
    expect(read('lib/review-evidence.ts')).toContain('REVIEW_HYBRID_FINDINGS_REFUSED');
    expect(read('lib/result-codes-release.ts')).toContain('REVIEW_HYBRID_FINDINGS_REFUSED');
    expect(isRank4Severity('CRITICAL')).toBe(true);
    expect(classifyFindingState({ severity: 'CRITICAL', action: 'open' }, { mode: 'disposition' }).isOpen).toBe(true);
    expect(hydrateRowFindings({ status_source: 'claimed', findings_file: 'missing.jsonl' }).ok).toBe(false);
    expect(isVerifiedCleanRecord({ status: 'clean', blocking_open: [] })).toBe(true);
    expect(doesRecordClearStop(
      { source: 'stop', explicit_human_stop: true, at: '2026-12-18T10:00:00Z', head: '1'.repeat(40), tree: 'a'.repeat(40) },
      { status: 'clean', head: '2'.repeat(40), tree: 'b'.repeat(40), completed_at: '2026-12-18T10:05:00Z', blocking_open: [] },
      () => true,
    )).toBe(false);
    expect(() => deriveFromFindings({ skill: 'review', findings: [{ id: 'x' }] }, 'missing.jsonl')).toThrow('REVIEW_HYBRID_FINDINGS_REFUSED');
  });

  test('consolidated modules stay within their size and headroom ceilings', () => {
    expect(lineCount('lib/review-finding-state.ts')).toBeLessThanOrEqual(170);
    expect(lineCount('lib/review-stop-clearing.ts')).toBeLessThanOrEqual(90);
    expect(lineCount('lib/review-finding-state.ts') + lineCount('lib/review-stop-clearing.ts')).toBeLessThanOrEqual(260);
    expect(lineCount('lib/review-convergence-approvals.ts')).toBeLessThanOrEqual(685);
    expect(lineCount('lib/review-task-continuity.ts')).toBeLessThanOrEqual(498);
  });
});
