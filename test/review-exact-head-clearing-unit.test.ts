import { afterEach, describe, expect, test } from 'bun:test';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  collapseVerifiedCleanPassRowsInPlace,
  dedupeVerifiedCleanPassRows,
  isEnforcedGateFinding,
  isGateFinding,
  isOpenFindingEntry,
  hasRealCodeChangeSincePriorPass,
  isRealInside,
  hasZeroBlockersInFindingsFile,
  isVerifiedCleanPassRow,
  mergedFileHasReopenedOrGate,
} from '../lib/review-clean-row-dedupe';
import { promptHash } from '../lib/review-brief-check';
import { computeExactHeadClearedPasses, resolveEffectiveRunDir } from '../lib/review-exact-head-clearing';
import { clearByReview } from '../lib/review-trailer-clearing';
import { summarizeReviewLoop, type LedgerPass } from '../lib/review-scope';
import { spawnSync } from '../lib/spawn-sync';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const HEAD = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const SINCE = '2026-12-17T00:00:00.000Z';

function cleanReviewRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    skill: 'review',
    via: 'ship',
    pass: 2,
    review_scope: 'all',
    commit_full: HEAD,
    tree: TREE,
    wtree: TREE,
    completed: true,
    converged: true,
    status: 'clean',
    critical: 0,
    critical_gaps: 0,
    informational: 0,
    findings: [],
    timestamp: '2026-12-17T01:00:00.000Z',
    review_binding: {
      state: 'verified',
      started_at: '2026-12-17T00:59:00.000Z',
      start_wtree: TREE,
      end_wtree: TREE,
    },
    ...overrides,
  };
}

function writeDerivedJsonl(file: string, rows: Record<string, unknown>[]): string {
  const body = rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return crypto.createHash('sha256').update(Buffer.from(body)).digest('hex');
}

describe('review-clean-row-dedupe & review-scope unit hardening', () => {
  test('collapseVerifiedCleanPassRowsInPlace preserves relative order of intervening non-review rows', () => {
    const r1 = cleanReviewRow({ pass: 1, timestamp: '2026-12-17T00:10:00.000Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00.000Z', start_wtree: TREE, end_wtree: TREE } });
    const fc = {
      skill: 'review-fix-check',
      via: 'ship',
      pass: 1,
      commit_full: HEAD,
      timestamp: '2026-12-17T00:15:00.000Z',
      findings: [{ fingerprint: 'worker.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    };
    const r2a = cleanReviewRow({ pass: 2, timestamp: '2026-12-17T00:20:00.000Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:19:00.000Z', start_wtree: TREE, end_wtree: TREE } });
    const adv = {
      skill: 'adversarial-review',
      via: 'ship',
      commit_full: HEAD,
      timestamp: '2026-12-17T00:22:00.000Z',
      findings: [{ fingerprint: 'worker.ts:9:auth', severity: 'CRITICAL', blocking: true, action: 'open' }],
    };
    const r2b = cleanReviewRow({ pass: 2, timestamp: '2026-12-17T00:25:00.000Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:24:00.000Z', start_wtree: TREE, end_wtree: TREE } });
    const lateDefer = {
      skill: 'review-late-defer',
      via: 'ship',
      commit_full: HEAD,
      timestamp: '2026-12-17T00:26:00.000Z',
      findings: [{ fingerprint: 'worker.ts:9:auth', action: 'deferred' }],
    };

    const collapsed = collapseVerifiedCleanPassRowsInPlace([r1, fc, r2a, adv, r2b, lateDefer], { keyByChannel: true });
    // r2a and r2b collapse at r2b's position (last in group), keeping fc before adv and lateDefer after r2b.
    expect(collapsed.map(r => `${r.skill}:${r.pass ?? ''}`)).toEqual([
      'review:1',
      'review-fix-check:1',
      'adversarial-review:',
      'review:2',
      'review-late-defer:',
    ]);
  });

  test('exact-timestamp rows with differing findings are never silently dropped in step 1 dedupe', () => {
    const ts = '2026-12-17T01:00:00.000Z';
    const a = cleanReviewRow({
      status: 'issues_open',
      converged: false,
      critical: 1,
      timestamp: ts,
      review_binding: { state: 'verified', started_at: ts, start_wtree: TREE, end_wtree: TREE },
      findings: [{ id: 'f1', fingerprint: 'a.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'open' }],
    });
    const b = cleanReviewRow({
      status: 'issues_open',
      converged: false,
      critical: 1,
      timestamp: ts,
      review_binding: { state: 'verified', started_at: ts, start_wtree: TREE, end_wtree: TREE },
      findings: [{ id: 'f2', fingerprint: 'b.ts:2:bug', severity: 'CRITICAL', blocking: true, action: 'open' }],
    });

    const out = dedupeVerifiedCleanPassRows([a, b], { keyByChannel: true });
    expect(out.length).toBe(2);
  });

  test('keyByChannel keeps lab and stable duplicate clean rows separate', () => {
    const stableRow = cleanReviewRow({ timestamp: '2026-12-17T01:00:00.000Z' });
    const labRow = cleanReviewRow({ timestamp: '2026-12-17T01:01:00.000Z', tool_channel: 'lab' });
    expect(dedupeVerifiedCleanPassRows([stableRow, labRow], { keyByChannel: true }).length).toBe(2);
  });

  test('consistent duplicate clean rows reject missing-field overwrite, cross-key collision, and findings_from wipe', () => {
    const dir = mkTmp('exact-head-unit-');
    const p2File = path.join(dir, 'p2', 'judged.jsonl');
    const p2Sha = writeDerivedJsonl(p2File, [
      { id: 'info-1', fingerprint: 'worker.ts:2:style', severity: 'LOW', blocking: false, action: 'noted' },
    ]);

    // Case A: missing action on one row must NOT be overwritten by the other row.
    const rowMissingAction = cleanReviewRow({
      findings: [{ fingerprint: 'worker.ts:2:style', severity: 'LOW', blocking: false }],
      timestamp: '2026-12-17T01:00:00.000Z',
    });
    const rowWithAction = cleanReviewRow({
      findings: [{ fingerprint: 'worker.ts:2:style', severity: 'LOW', blocking: false, action: 'noted' }],
      timestamp: '2026-12-17T01:01:00.000Z',
    });
    expect(dedupeVerifiedCleanPassRows([rowMissingAction, rowWithAction], { runDirReal: dir, keyByChannel: true }).length).toBe(2);

    // Case B: differing derived files/hashes do NOT collapse.
    const p2AltFile = path.join(dir, 'p2', 'judged-alt.jsonl');
    const p2AltSha = writeDerivedJsonl(p2AltFile, [
      { id: 'info-2', fingerprint: 'worker.ts:3:style', severity: 'LOW', blocking: false, action: 'noted' },
    ]);
    const derivedA = cleanReviewRow({
      status_source: 'derived',
      status: 'issues_open',
      informational: 1,
      findings: undefined,
      findings_file: p2File,
      findings_sha256: p2Sha,
      timestamp: '2026-12-17T01:00:00.000Z',
    });
    const derivedB = cleanReviewRow({
      status_source: 'derived',
      status: 'issues_open',
      informational: 1,
      findings: undefined,
      findings_file: p2AltFile,
      findings_sha256: p2AltSha,
      timestamp: '2026-12-17T01:01:00.000Z',
    });
    expect(dedupeVerifiedCleanPassRows([derivedA, derivedB], { runDirReal: dir, keyByChannel: true }).length).toBe(2);

    // Case C: findings_from rows with matching findings collapse and keep non-empty findings instead of wiping.
    const fromA = cleanReviewRow({
      findings_from: p2File,
      findings: [{ ledger_id: 'p2/info-1', fingerprint: 'worker.ts:2:style', severity: 'LOW', blocking: false, action: 'noted' }],
      timestamp: '2026-12-17T01:00:00.000Z',
    });
    const fromB = cleanReviewRow({
      findings_from: p2File,
      findings: [{ ledger_id: 'p2/info-1', fingerprint: 'worker.ts:2:style', severity: 'LOW', blocking: false, action: 'noted' }],
      timestamp: '2026-12-17T01:01:00.000Z',
    });
    const mergedFrom = dedupeVerifiedCleanPassRows([fromA, fromB], { runDirReal: dir, keyByChannel: true });
    expect(mergedFrom.length).toBe(1);
    expect(mergedFrom[0]!.findings).toHaveLength(1);

    // Case D: cross-key collision (same fingerprint, different ledger_id) must NOT collapse.
    const crossA = cleanReviewRow({
      findings: [{ ledger_id: 'p2/r1', fingerprint: 'worker.ts:2:style', severity: 'LOW', blocking: false, action: 'noted' }],
      timestamp: '2026-12-17T01:00:00.000Z',
    });
    const crossB = cleanReviewRow({
      findings: [{ ledger_id: 'p2/r2', fingerprint: 'worker.ts:2:style', severity: 'LOW', blocking: false, action: 'noted' }],
      timestamp: '2026-12-17T01:01:00.000Z',
    });
    expect(dedupeVerifiedCleanPassRows([crossA, crossB], { runDirReal: dir, keyByChannel: true }).length).toBe(2);
  });

  test('isVerifiedCleanPassRow rejects unclassified CRITICAL, blocking noted/deferred/skipped, derived count mismatch, and missing wtree', () => {
    const dir = mkTmp('exact-head-clean-');
    // Unclassified CRITICAL (no blocking boolean) -> NOT clean
    expect(isVerifiedCleanPassRow(cleanReviewRow({
      findings: [{ fingerprint: 'worker.ts:1:bug', severity: 'CRITICAL', action: 'open' }],
    }), dir)).toBe(false);

    // Blocking finding marked noted/skipped/deferred -> NOT clean
    for (const action of ['noted', 'skipped', 'deferred']) {
      expect(isVerifiedCleanPassRow(cleanReviewRow({
        findings: [{ fingerprint: 'worker.ts:1:bug', severity: 'CRITICAL', blocking: true, action }],
      }), dir)).toBe(false);
    }

    // Missing wtree on findings_from row -> NOT clean
    expect(isVerifiedCleanPassRow(cleanReviewRow({
      wtree: undefined,
      findings_from: path.join(dir, 'p2', 'judged.jsonl'),
    }), dir)).toBe(false);

    // Derived row whose issues_found/status disagrees with deriveReviewStatus -> NOT clean
    const file = path.join(dir, 'p2', 'judged.jsonl');
    const sha = writeDerivedJsonl(file, [
      { id: 'info-1', fingerprint: 'worker.ts:1:note', severity: 'LOW', blocking: false, action: 'noted' },
    ]);
    expect(isVerifiedCleanPassRow(cleanReviewRow({
      status_source: 'derived',
      status: 'clean',
      issues_found: 0, // disagrees with deriveReviewStatus (1)
      findings: undefined,
      findings_file: file,
      findings_sha256: sha,
    }), dir)).toBe(false);

    // Matching derived row -> clean
    expect(isVerifiedCleanPassRow(cleanReviewRow({
      status_source: 'derived',
      status: 'clean',
      issues_found: 1,
      unresolved: 0,
      findings_total: 1,
      findings_open: 0,
      findings_resolved: 1,
      findings: undefined,
      findings_file: file,
      findings_sha256: sha,
    }), dir)).toBe(true);
  });

  test('isGateFinding rejects falsy/empty gate fields so real open blockers stay in summary.open', () => {
    expect(isGateFinding({ gate: false })).toBe(false);
    expect(isGateFinding({ gate: '' })).toBe(false);
    expect(isGateFinding({ gate: null })).toBe(false);
    expect(isGateFinding({ gate: 0 })).toBe(false);
    expect(isGateFinding({ gate_id: '' })).toBe(false);
    expect(isGateFinding({ gate: true })).toBe(true);
    expect(isGateFinding({ gate: 'prereg-with-results' })).toBe(true);
    expect(isGateFinding({ gate_id: 'G-1' })).toBe(true);
    expect(isGateFinding({ category: 'gate-integrity' })).toBe(true);

    const summary = summarizeReviewLoop([
      cleanReviewRow({
        pass: 1,
        status: 'issues_open',
        converged: false,
        critical: 2,
        findings: [
          { fingerprint: 'a.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'open', gate: false },
          { fingerprint: 'b.ts:2:bug', severity: 'CRITICAL', blocking: true, action: 'open', gate: '' },
        ],
      }),
    ], SINCE);
    expect(summary.open?.length).toBe(2);
    expect(summary.blocking_found).toBe(2);
    expect(summary.fixed).toBe(0);
  });

  test('reopening a previously fixed finding resets disposed, removes from fixed, and surfaces in unrecorded and open', () => {
    const pass1 = cleanReviewRow({
      pass: 1,
      timestamp: '2026-12-17T00:10:00.000Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00.000Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ ledger_id: 'p1/f1', fingerprint: 'worker.ts:10:auth', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    });
    const pass2 = cleanReviewRow({
      pass: 2,
      status: 'issues_open',
      converged: false,
      critical: 1,
      timestamp: '2026-12-17T00:20:00.000Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:19:00.000Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ ledger_id: 'p1/f1', fingerprint: 'worker.ts:10:auth', severity: 'CRITICAL', blocking: true, reopened: true }],
    });

    const summary = summarizeReviewLoop([pass1, pass2], SINCE);
    expect(summary.fixed).toBe(0);
    expect(summary.unrecorded).toBe(1);
    expect(summary.open?.length).toBe(1);
  });

  test('clearedFileIndices maps cleanly across voided ledgers and never clears gate, reopened, or open blockers', () => {
    const passes: LedgerPass[] = [
      // index 0: abandoned unjudged pass -> voided
      { name: 'p1', started: 1000, fixCheck: false, judged: false, ids: ['p1/abandoned'] },
      // index 1: real pass 2 -> cleared by clearedFileIndices = { 1 }
      { name: 'p2', started: 2000, fixCheck: false, judged: true, ids: ['p2/r1', 'p2/gate1'] },
      // index 2: real pass 3 -> clean
      { name: 'p3', started: 3000, fixCheck: false, judged: true, ids: [] },
    ];
    const ledgers = [
      [{ id: 'abandoned', key: 'p1/abandoned', locus: 'x.ts:1', text: 'abandoned' }],
      [
        { id: 'r1', key: 'p2/r1', locus: 'worker.ts:1', text: 'normal blocker' },
        { id: 'gate1', key: 'p2/gate1', locus: 'worker.ts:2', text: 'gate blocker' },
      ],
      [],
    ];
    const rows = [
      cleanReviewRow({
        pass: 2,
        status: 'issues_open',
        converged: false,
        critical: 2,
        timestamp: '2026-12-17T00:10:00.000Z',
        review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00.000Z', start_wtree: TREE, end_wtree: TREE },
        findings: [
          { ledger_id: 'p2/gate1', fingerprint: 'worker.ts:2:gate', severity: 'CRITICAL', blocking: true, gate: 'prereg-with-results' },
        ],
      }),
      cleanReviewRow({ pass: 3, timestamp: '2026-12-17T00:20:00.000Z' }),
    ];

    const summary = summarizeReviewLoop(rows, SINCE, ledgers, passes, [], { clearedFileIndices: new Set([1]) });
    // p2/r1 cleared (ledger-only), p2/gate1 MUST NOT clear because gate=true!
    expect(summary.fixed).toBe(1);
    expect(summary.unrecorded).toBe(1);
    expect(summary.voided?.length).toBe(1);
  });

  test('open CRITICAL findings with category:gate, gate-integrity, prereg-with-results, gate_id, boolean gate:true, and string f.gate all stay in summary.open until verified gate disposition closes them', () => {
    expect(isEnforcedGateFinding({ category: 'gate' })).toBe(false);
    expect(isEnforcedGateFinding({ category: 'gate-integrity' })).toBe(false);
    expect(isEnforcedGateFinding({ category: 'prereg-with-results' })).toBe(false);
    expect(isEnforcedGateFinding({ gate_id: 'G-1' })).toBe(false);
    expect(isEnforcedGateFinding({ gate: true })).toBe(true);
    expect(isEnforcedGateFinding({ gate: 'prereg-with-results' })).toBe(true);

    const summary = summarizeReviewLoop([
      cleanReviewRow({
        pass: 1,
        status: 'issues_open',
        converged: false,
        critical: 5,
        findings: [
          { fingerprint: 'a.ts:1:gate', severity: 'CRITICAL', blocking: true, action: 'open', category: 'gate' },
          { fingerprint: 'b.ts:2:gate-integrity', severity: 'CRITICAL', blocking: true, action: 'open', category: 'gate-integrity' },
          { fingerprint: 'c.ts:3:prereg', severity: 'CRITICAL', blocking: true, action: 'open', category: 'prereg-with-results' },
          { fingerprint: 'd.ts:4:gateid', severity: 'CRITICAL', blocking: true, action: 'open', gate_id: 'G-1' },
          { fingerprint: 'e.ts:5:enforced', severity: 'CRITICAL', blocking: true, action: 'open', gate: 'prereg-with-results' },
        ],
      }),
    ], SINCE);
    // All 5 open findings (including string f.gate) stay in summary.open until closed by a verified gate_dispositions record.
    expect(summary.open?.length).toBe(5);
  });

  test('re-logging previously fixed blocker with action:open or derived status:open resets disposed and blocks auto-clear', () => {
    const p1Fixed = cleanReviewRow({
      pass: 1,
      timestamp: '2026-12-17T00:10:00.000Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00.000Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ ledger_id: 'p1/f1', fingerprint: 'worker.ts:10:auth', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    });
    const p2ActionOpen = cleanReviewRow({
      pass: 2,
      status: 'issues_open',
      converged: false,
      critical: 1,
      timestamp: '2026-12-17T00:20:00.000Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:19:00.000Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ ledger_id: 'p1/f1', fingerprint: 'worker.ts:10:auth', severity: 'CRITICAL', blocking: true, action: 'open' }],
    });
    const s1 = summarizeReviewLoop([p1Fixed, p2ActionOpen], SINCE);
    expect(s1.fixed).toBe(0);
    expect(s1.unrecorded).toBeUndefined();
    expect(s1.open?.length).toBe(1);

    const p2StatusOpen = cleanReviewRow({
      pass: 2, status: 'issues_open', converged: false, critical: 1,
      timestamp: '2026-12-17T00:20:00.000Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:19:00.000Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ ledger_id: 'p1/f1', fingerprint: 'worker.ts:10:auth', severity: 'CRITICAL', blocking: true, status: 'open' }],
    });
    const s1Unrec = summarizeReviewLoop([p1Fixed, p2StatusOpen], SINCE);
    expect(s1Unrec.fixed).toBe(0);
    expect(s1Unrec.unrecorded).toBe(1);
    expect(s1Unrec.open?.length).toBe(1);

    // Derived row with status:'open' (no action field) stays open and is never auto-cleared by verifiedClearedIds
    const derivedStatusOpen = cleanReviewRow({
      pass: 1,
      status: 'issues_open',
      converged: false,
      critical: 1,
      timestamp: '2026-12-17T00:10:00.000Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00.000Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ ledger_id: 'p1/f2', fingerprint: 'worker.ts:20:sec', severity: 'CRITICAL', blocking: true, status: 'open' }],
    });
    const s2 = summarizeReviewLoop(
      [derivedStatusOpen, cleanReviewRow({ pass: 2, timestamp: '2026-12-17T00:20:00.000Z' })],
      SINCE,
      [[{ id: 'f2', key: 'p1/f2', locus: 'worker.ts:20' }], []],
      [
        { name: 'p1', started: 1000, fixCheck: false, judged: true, ids: ['p1/f2'] },
        { name: 'p2', started: 2000, fixCheck: false, judged: true, ids: [] },
      ],
      [],
      { clearedFileIndices: new Set([0]) },
    );
    expect(s2.open?.length).toBe(1);
    expect(s2.unrecorded).toBe(1);
  });

  test('non-adjacent duplicate clean rows never teleport earlier inline findings past intervening open rows, null findings never throw, and unknown severity fails closed', () => {
    const p1CleanFixed = cleanReviewRow({
      pass: 1,
      timestamp: '2026-12-17T00:10:00.000Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00.000Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ ledger_id: 'p1/sec#1', fingerprint: 'worker.ts:5:sec', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    });
    const advOpen = {
      skill: 'adversarial-review',
      via: 'ship',
      commit_full: HEAD,
      timestamp: '2026-12-17T00:15:00.000Z',
      findings: [{ ledger_id: 'p1/sec#1', fingerprint: 'worker.ts:5:sec', severity: 'CRITICAL', blocking: true, action: 'open' }],
    };
    const p1DupEmpty = cleanReviewRow({
      pass: 1,
      timestamp: '2026-12-17T00:20:00.000Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:19:00.000Z', start_wtree: TREE, end_wtree: TREE },
      findings: [],
    });
    const summary = summarizeReviewLoop([p1CleanFixed, advOpen, p1DupEmpty], SINCE);
    expect(summary.open?.length).toBe(1);
    expect(summary.fixed).toBe(0);

    // Null element in findings never throws TypeError in dedupeVerifiedCleanPassRows
    expect(() => dedupeVerifiedCleanPassRows([cleanReviewRow({ findings: [null] })], { keyByChannel: true })).not.toThrow();

    // Same-second conflicting completed/gate rows are never overwritten in step 1 exact dedupe
    const ts = '2026-12-17T01:00:00.000Z';
    const incompleteRow = cleanReviewRow({ completed: false, converged: false, timestamp: ts, review_binding: { state: 'verified', started_at: ts, start_wtree: TREE, end_wtree: TREE } });
    const completeRow = cleanReviewRow({ completed: true, converged: true, timestamp: ts, review_binding: { state: 'verified', started_at: ts, start_wtree: TREE, end_wtree: TREE } });
    expect(dedupeVerifiedCleanPassRows([incompleteRow, completeRow], { keyByChannel: true }).length).toBe(2);

    // Unknown or missing severity fails closed in isOpenFindingEntry
    expect(isOpenFindingEntry({ path: 'src/a.ts', line: 10, summary: 'bug' })).toBe(true);
    expect(isOpenFindingEntry({ path: 'src/a.ts', line: 10, severity: 'BLOCKER' })).toBe(true);
    expect(isOpenFindingEntry({ path: 'src/a.ts', line: 10, severity: 'LOW', blocking: false })).toBe(false);
  });

  test('mergedFileHasReopenedOrGate catches raw JSON, continuation-suffixed JSON, and prose gate/reopened markers; resolveEffectiveRunDir rejects disjoint dirs', () => {
    const dir = mkTmp('exact-head-merged-');
    const mergedFile = path.join(dir, 'merged.jsonl');
    fs.writeFileSync(mergedFile, JSON.stringify({
      id: 'targeted#1',
      reader: 'targeted',
      label: 'CRITICAL',
      raw: JSON.stringify({ severity: 'CRITICAL', category: 'gate', summary: 'gate violation' }),
    }) + '\n');
    expect(mergedFileHasReopenedOrGate(mergedFile)).toBe(true);
    expect(mergedFileHasReopenedOrGate(mergedFile, new Set(['targeted#1']))).toBe(false);

    // Continuation-suffixed JSON ("{...} | Blocks: yes") with gate/gate_id must still parse and fail closed
    const contFile = path.join(dir, 'merged-cont.jsonl');
    fs.writeFileSync(contFile, JSON.stringify({
      id: 'targeted#2',
      reader: 'targeted',
      label: 'CRITICAL',
      raw: JSON.stringify({ severity: 'CRITICAL', gate: 'threshold-lowered', gate_id: 'G-1' }) + ' | Blocks: yes',
    }) + '\n');
    expect(mergedFileHasReopenedOrGate(contFile)).toBe(true);

    // Prose status: new_regression and gate_id: G-2 must fail closed
    const proseFile = path.join(dir, 'merged-prose.jsonl');
    fs.writeFileSync(proseFile, JSON.stringify({
      id: 'red-team#1',
      reader: 'red-team',
      label: 'CRITICAL',
      raw: 'Regression on line 10 | status: new_regression',
    }) + '\n');
    expect(mergedFileHasReopenedOrGate(proseFile)).toBe(true);

    // Nonexistent explicit --run returns undefined (never falls through to files)
    const runA = path.join(dir, 'runA', 'p1', 'review-ledger.jsonl');
    const runB = path.join(dir, 'runB', 'p2', 'review-ledger.jsonl');
    fs.mkdirSync(path.dirname(runA), { recursive: true });
    fs.mkdirSync(path.dirname(runB), { recursive: true });
    fs.writeFileSync(runA, '');
    fs.writeFileSync(runB, '');
    expect(resolveEffectiveRunDir(path.join(dir, 'does-not-exist'), [runA])).toBeUndefined();
    expect(resolveEffectiveRunDir(undefined, [runA, runB])).toBeUndefined();
    const runA2 = path.join(dir, 'runA', 'p2', 'review-ledger.jsonl');
    fs.mkdirSync(path.dirname(runA2), { recursive: true });
    fs.writeFileSync(runA2, '');
    expect(resolveEffectiveRunDir(undefined, [runA, runA2])).toBe(fs.realpathSync(path.join(dir, 'runA')));
  });

  test('hasRealCodeChangeSincePriorPass enforces net PR patch-delta across base merges, manifest exclusions, and per-blocker file changes', () => {
    const repo = mkTmp('exact-head-git-');
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(['git', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
      expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0);
      return new TextDecoder().decode(r.stdout).trim();
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test User');
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n');
    fs.writeFileSync(path.join(repo, 'other.ts'), 'export const o = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const baseRef = git('rev-parse', 'main');

    git('checkout', '-qb', 'feat');
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 50;\n');
    git('add', 'worker.ts');
    git('commit', '-qm', 'initial feature');
    const c1 = git('rev-parse', 'HEAD');
    const t1 = git('rev-parse', 'HEAD^{tree}');

    // 1. Add dummy edit C2 -> base merge M1 touching worker.ts line 1 -> revert C2 (net zero PR delta!) fails closed
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 51;\n');
    git('add', 'worker.ts');
    git('commit', '-qm', 'dummy edit');
    git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 100;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n');
    git('add', 'worker.ts');
    git('commit', '-qm', 'main edits line 1');
    const mainHead = git('rev-parse', 'main');
    git('checkout', '-q', 'feat');
    git('merge', '--no-edit', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 100;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 50;\n');
    git('add', 'worker.ts');
    git('commit', '-qm', 'revert dummy edit');
    const revertHead = git('rev-parse', 'HEAD');
    const revertTree = git('rev-parse', 'HEAD^{tree}');
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: mainHead, priorCommit: c1, expectedHead: revertHead, expectedTree: revertTree,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#1', locus: 'worker.ts:5' }], latestManifests: [],
    })).toBe(false);

    // 2. Edit unrelated file other.ts while blocker is in worker.ts:5 fails closed (outside-voice#1),
    //    whereas pathless derived blocker clears on real code change in other.ts
    fs.writeFileSync(path.join(repo, 'other.ts'), 'export const o = 2;\n');
    git('add', 'other.ts');
    git('commit', '-qm', 'edit unrelated file');
    const otherHead = git('rev-parse', 'HEAD');
    const otherTree = git('rev-parse', 'HEAD^{tree}');
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: mainHead, priorCommit: c1, expectedHead: otherHead, expectedTree: otherTree,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#1', locus: 'worker.ts:5' }], latestManifests: [],
    })).toBe(false);
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: mainHead, priorCommit: c1, expectedHead: otherHead, expectedTree: otherTree,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#1', locus: null }], latestManifests: [],
    })).toBe(true);

    // 3. Manifest exclusions: head-only & unapplied patterns do NOT exclude; active applied/specs/:^ & forbid_paths DO exclude while keep keeps
    const headOnlyManifest = { review_exclude: { state: 'head-only', patterns: ['other.ts'] } } as any;
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: mainHead, priorCommit: c1, expectedHead: otherHead, expectedTree: otherTree,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#1', locus: null }], latestManifests: [headOnlyManifest],
    })).toBe(true);
    const activeExcludedManifest = { review_exclude: { state: 'active', specs: [':^other.ts'] } } as any;
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: mainHead, priorCommit: c1, expectedHead: otherHead, expectedTree: otherTree,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#1', locus: null }], latestManifests: [activeExcludedManifest],
    })).toBe(false);
    const activeKeptManifest = { review_exclude: { state: 'active', applied: ['other.ts'], keep: [':(top,literal)other.ts'] } } as any;
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: mainHead, priorCommit: c1, expectedHead: otherHead, expectedTree: otherTree,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#1', locus: null }], latestManifests: [activeKeptManifest],
    })).toBe(true);
    const forbidManifest = { fetch_policy: { forbid_paths: ['other.ts'] } } as any;
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: mainHead, priorCommit: c1, expectedHead: otherHead, expectedTree: otherTree,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#1', locus: null }], latestManifests: [forbidManifest],
    })).toBe(false);

    // 4. Real fix to worker.ts followed by a base merge touching worker.ts passes!
    git('checkout', '-qb', 'feat-fix-then-merge', c1);
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 99;\n');
    git('add', 'worker.ts');
    git('commit', '-qm', 'real fix to worker.ts');
    git('merge', '--no-edit', '-q', 'main');
    const fixMergedHead = git('rev-parse', 'HEAD');
    const fixMergedTree = git('rev-parse', 'HEAD^{tree}');
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: mainHead, priorCommit: c1, expectedHead: fixMergedHead, expectedTree: fixMergedTree,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#1', locus: 'worker.ts:5' }], latestManifests: [],
    })).toBe(true);
    void baseRef;
  }, 30_000);

  test('summarizeReviewLoop clears pathless derived judged.jsonl findings via clearedFindingFiles and fails closed on uncleared or reopened rows', () => {
    const dir = mkTmp('exact-head-pathless-');
    const p1Judged = path.join(dir, 'p1-judged.jsonl');
    const p2Judged = path.join(dir, 'p2-judged.jsonl');
    fs.writeFileSync(p1Judged, JSON.stringify({ id: 'specialist-batched#1', severity: 'CRITICAL', status: 'open', reason: 'defect' }) + '\n');
    fs.writeFileSync(p2Judged, JSON.stringify({ id: 'specialist-batched#1', severity: 'CRITICAL', status: 'open', reason: 'still open' }) + '\n');
    const p1Real = fs.realpathSync(p1Judged);

    const p1Row = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
      status: 'issues_open', status_source: 'derived', findings_file: p1Judged, findings_from: p1Judged,
      commit_full: 'a'.repeat(40), tree: '1'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:01:00Z' },
      findings: [{ id: 'specialist-batched#1', severity: 'CRITICAL', status: 'open', reason: 'defect' }],
    };
    const p3Clean = {
      skill: 'review', via: 'ship', pass: 3, review_scope: 'all', completed: true, converged: true,
      status: 'clean', issues_found: 0, critical: 0, critical_gaps: 0, unresolved: 0, findings_open: 0,
      commit_full: 'c'.repeat(40), tree: '3'.repeat(40), wtree: '3'.repeat(40),
      review_binding: { state: 'verified', started_at: '2026-12-17T00:03:00Z', start_wtree: '3'.repeat(40), end_wtree: '3'.repeat(40) },
      findings: [],
    };
    const p1Ledger = [{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: null }];
    const p3Ledger: never[] = [];
    const ledgerPasses = [
      { name: 'p1', started: Date.parse('2026-12-17T00:01:00Z'), fixCheck: false, ids: ['p1/specialist-batched#1'] },
      { name: 'p3', started: Date.parse('2026-12-17T00:03:00Z'), fixCheck: false, ids: [] },
    ];

    // Without clearedFindingFiles, the pathless derived finding leaves unrecorded=1 and does NOT inject spurious summary.open
    const withoutClear = summarizeReviewLoop([p1Row, p3Clean], SINCE, [p1Ledger, p3Ledger], ledgerPasses, [], {
      clearedFileIndices: new Set([0]),
    });
    expect(withoutClear.unrecorded).toBe(1);
    expect(withoutClear.open).toBeUndefined();

    // With clearedFindingFiles + clearedPassNumbers holding pass 1, unrecorded drops to 0 and open stays absent
    const withClear = summarizeReviewLoop([p1Row, p3Clean], SINCE, [p1Ledger, p3Ledger], ledgerPasses, [], {
      clearedFileIndices: new Set([0]),
      clearedFindingFiles: new Set([p1Real]),
      clearedPassNumbers: new Set([1]),
    });
    expect(withClear.unrecorded).toBeUndefined();
    expect(withClear.open).toBeUndefined();

    // Negative control (adversarial-native#1): uncleared pass 2 reusing p1/judged.jsonl cannot borrow pass 1 clearance
    const p2Borrow = { ...p1Row, pass: 2, commit_full: 'b'.repeat(40), tree: '2'.repeat(40), review_binding: { state: 'changed', started_at: '2026-12-17T00:02:00Z' } };
    const borrowRes = summarizeReviewLoop([p1Row, p2Borrow, p3Clean], SINCE, [p1Ledger, p3Ledger], ledgerPasses, [], {
      clearedFileIndices: new Set([0]),
      clearedFindingFiles: new Set([p1Real]),
      clearedPassNumbers: new Set([1]),
    });
    expect(borrowRes.unrecorded).toBe(1);

    // Negative control: a second non-cleared hydrated pass with a pathless CRITICAL keeps unrecorded=1
    const p2Unclean = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: false,
      status: 'issues_open', status_source: 'derived', findings_file: p2Judged, findings_from: p2Judged,
      commit_full: 'b'.repeat(40), tree: '2'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:02:00Z' },
      findings: [{ id: 'specialist-batched#1', severity: 'CRITICAL', status: 'open', reason: 'still open' }],
    };
    const unclearedLater = summarizeReviewLoop([p1Row, p2Unclean, p3Clean], SINCE, [p1Ledger, p3Ledger], ledgerPasses, [], {
      clearedFileIndices: new Set([0]),
      clearedFindingFiles: new Set([p1Real]),
    });
    expect(unclearedLater.unrecorded).toBe(1);
  });

  test('Pass 3 security hardening: strict rowHydratedFindingFile, ARTIFACT_SCHEMAS disposition:open, cross-pass uncleared guard, dedupe intervening rows, and derived base preservation', () => {
    const dir = mkTmp('exact-head-p3-');
    const p1Judged = path.join(dir, 'p1-judged.jsonl');
    fs.writeFileSync(p1Judged, JSON.stringify({ id: 'specialist-batched#1', severity: 'CRITICAL', disposition: 'open', reason: 'defect' }) + '\n');
    const p1Real = fs.realpathSync(p1Judged);
    const p3Clean = cleanReviewRow({ pass: 3, commit_full: 'c'.repeat(40), tree: '3'.repeat(40), wtree: '3'.repeat(40), review_binding: { state: 'verified', started_at: '2026-12-17T00:03:00Z', start_wtree: '3'.repeat(40), end_wtree: '3'.repeat(40) } });
    const p1Ledger = [{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: null }];
    const lp: LedgerPass[] = [
      { name: 'p1', started: Date.parse('2026-12-17T00:01:00Z'), fixCheck: false, ids: ['p1/specialist-batched#1'] },
      { name: 'p3', started: Date.parse('2026-12-17T00:03:00Z'), fixCheck: false, ids: [] },
    ];

    // 1. ARTIFACT_SCHEMAS.findings disposition:'open' on verified-hydrated derived row clears cleanly without summary.open
    const p1HydratedDisp = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
      status: 'issues_open', status_source: 'derived', findings_file: p1Judged, findings_from: p1Judged,
      commit_full: 'a'.repeat(40), tree: '1'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:01:00Z' },
      findings: [{ id: 'specialist-batched#1', severity: 'CRITICAL', disposition: 'open', reason: 'defect' }],
    };
    const dispRes = summarizeReviewLoop([p1HydratedDisp, p3Clean], SINCE, [p1Ledger, []], lp, [], {
      clearedFileIndices: new Set([0]), clearedFindingFiles: new Set([p1Real]), clearedPassNumbers: new Set([1]),
    });
    expect(dispRes.unrecorded).toBeUndefined();
    expect(dispRes.open).toBeUndefined();

    // 2. Derived row carrying unhydrated inline CRITICAL (findings_from absent!) MUST stay open & unrecorded even if findings_file is cleared
    const p1UnhydratedInline = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
      status: 'issues_open', status_source: 'derived', findings_file: p1Judged,
      commit_full: 'a'.repeat(40), tree: '1'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:01:00Z' },
      findings: [{ fingerprint: 'auth.ts:42:security', severity: 'CRITICAL', status: 'open' }],
    };
    const inlineRes = summarizeReviewLoop([p1UnhydratedInline, p3Clean], SINCE, [p1Ledger, []], lp, [], {
      clearedFileIndices: new Set([0]), clearedFindingFiles: new Set([p1Real]), clearedPassNumbers: new Set([1]),
    });
    expect(inlineRes.open).toContain('auth.ts:42:security');
    expect(inlineRes.unrecorded).toBe(1);

    // 3. Cross-pass leak (red-team#3): p1 cleared, p2 uncleared logs p1/specialist-batched#1 undisposed -> stays unrecorded!
    const p2Unclean = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: false,
      status: 'issues_found', commit_full: 'b'.repeat(40), tree: '2'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:02:00Z' },
      findings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true }],
    };
    const crossPassRes = summarizeReviewLoop([p1HydratedDisp, p2Unclean, p3Clean], SINCE, [p1Ledger, []], lp, [], {
      clearedFileIndices: new Set([0]), clearedFindingFiles: new Set([p1Real]), clearedPassNumbers: new Set([1]),
    });
    expect(crossPassRes.unrecorded).toBe(1);

    // 4. dedupeVerifiedCleanPassRows preserves intervening non-review rows before collapsing (specialist-batched#4)
    const r2a = cleanReviewRow({
      pass: 2, timestamp: '2026-12-17T00:10:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ ledger_id: 'p1/sec#1', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    });
    const advBetween = {
      skill: 'adversarial-review', via: 'ship', commit_full: HEAD, timestamp: '2026-12-17T00:15:00Z',
      findings: [{ ledger_id: 'p1/sec#1', severity: 'CRITICAL', blocking: true, action: 'open' }],
    };
    const r2b = cleanReviewRow({
      pass: 2, timestamp: '2026-12-17T00:20:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:19:00Z', start_wtree: TREE, end_wtree: TREE },
      findings: [],
    });
    expect(dedupeVerifiedCleanPassRows([r2a, advBetween, r2b], { keyByChannel: true }).length).toBe(2);

    // 5. mergeConsistentVerifiedCleanGroup refuses collapsing hydrated derived row with findings:[] duplicate (red-team#4)
    const cleanFile = path.join(dir, 'p2-clean.jsonl');
    fs.writeFileSync(cleanFile, JSON.stringify({ id: 'note#1', severity: 'LOW', status: 'open', action: 'noted' }) + '\n');
    const cleanSha = crypto.createHash('sha256').update(fs.readFileSync(cleanFile)).digest('hex');
    const derivedClean = cleanReviewRow({
      pass: 2, status: 'issues_open', status_source: 'derived', findings_file: cleanFile, findings_from: cleanFile, findings_sha256: cleanSha,
      findings_total: 1, findings_open: 1, findings_resolved: 0, unresolved: 1, issues_found: 1, critical_gaps: 0,
      timestamp: '2026-12-17T00:10:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ id: 'note#1', severity: 'LOW', status: 'open', action: 'noted' }],
    });
    const emptyClaimed = cleanReviewRow({
      pass: 2, timestamp: '2026-12-17T00:11:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:10:30Z', start_wtree: TREE, end_wtree: TREE },
      findings: [],
    });
    expect(dedupeVerifiedCleanPassRows([derivedClean, emptyClaimed], { runDirReal: dir, keyByChannel: true }).length).toBe(2);

    // 6. Conflicting outside_voice on duplicate clean rows refuses to collapse; omitted outside_voice preserves non-empty value
    const ovAnthropic = cleanReviewRow({
      pass: 2, outside_voice: 'anthropic/claude-opus-5-5', timestamp: '2026-12-17T00:10:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00Z', start_wtree: TREE, end_wtree: TREE },
    });
    const ovOpenAi = cleanReviewRow({
      pass: 2, outside_voice: 'openai/gpt-5', timestamp: '2026-12-17T00:11:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:10:30Z', start_wtree: TREE, end_wtree: TREE },
    });
    const ovFalse = cleanReviewRow({
      pass: 2, outside_voice: false, timestamp: '2026-12-17T00:11:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:10:30Z', start_wtree: TREE, end_wtree: TREE },
    });
    const ovOmitted = cleanReviewRow({
      pass: 2, outside_voice: undefined, timestamp: '2026-12-17T00:11:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:10:30Z', start_wtree: TREE, end_wtree: TREE },
    });
    expect(dedupeVerifiedCleanPassRows([ovAnthropic, ovOpenAi], { keyByChannel: true }).length).toBe(2);
    expect(dedupeVerifiedCleanPassRows([ovAnthropic, ovFalse], { keyByChannel: true }).length).toBe(2);
    const collapsedOv = dedupeVerifiedCleanPassRows([ovAnthropic, ovOmitted], { keyByChannel: true });
    expect(collapsedOv.length).toBe(1);
    expect(collapsedOv[0]!.outside_voice).toBe('anthropic/claude-opus-5-5');
  });

  test('Pass 4 hardening: derived clean validation, findings:[] derived collapse, codex-review intervening sync, red-team#1 re-raise, inline+voices clear, and ?:: reopen guard', () => {
    const dir = mkTmp('exact-head-p4-');
    const emptyJudged = path.join(dir, 'p2-empty.jsonl');
    fs.writeFileSync(emptyJudged, '');
    const emptySha = crypto.createHash('sha256').update(fs.readFileSync(emptyJudged)).digest('hex');

    // 1. Derived clean row rejects status:'failed', critical:1, numeric findings, and tampered hydrated findings (adversarial-native#4)
    const baseDerived = cleanReviewRow({
      pass: 2, status: 'clean', status_source: 'derived', findings_file: emptyJudged, findings_sha256: emptySha,
      findings_total: 0, findings_open: 0, findings_resolved: 0, unresolved: 0, issues_found: 0, critical_gaps: 0,
    });
    expect(isVerifiedCleanPassRow(baseDerived, dir)).toBe(true);
    expect(isVerifiedCleanPassRow({ ...baseDerived, status: 'failed' }, dir)).toBe(false);
    expect(isVerifiedCleanPassRow({ ...baseDerived, critical: 1 }, dir)).toBe(false);
    expect(isVerifiedCleanPassRow({ ...baseDerived, findings: 3 }, dir)).toBe(false);
    expect(isVerifiedCleanPassRow({ ...baseDerived, findings_from: emptyJudged, findings: [{ severity: 'CRITICAL', status: 'open' }] }, dir)).toBe(false);

    // 2. Two verified-clean derived rows carrying findings:[] collapse cleanly (red-team#6)
    const d1 = { ...baseDerived, findings: [], timestamp: '2026-12-17T00:10:00Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00Z', start_wtree: TREE, end_wtree: TREE } };
    const d2 = { ...baseDerived, findings: [], timestamp: '2026-12-17T00:12:00Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:11:00Z', start_wtree: TREE, end_wtree: TREE } };
    expect(dedupeVerifiedCleanPassRows([d1, d2], { runDirReal: dir, keyByChannel: true }).length).toBe(1);

    // 3. Intervening codex-review row does not block collapsing duplicate clean review rows with inline notes (red-team#7 / adversarial-native#12)
    const note = { ledger_id: 'p1/sec#1', severity: 'LOW', blocking: false, action: 'noted' };
    const rA = cleanReviewRow({ pass: 2, findings: [note], timestamp: '2026-12-17T00:10:00Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00Z', start_wtree: TREE, end_wtree: TREE } });
    const codexMid = { skill: 'codex-review', via: 'ship', status: 'clean', commit_full: HEAD, timestamp: '2026-12-17T00:11:00Z' };
    const rB = cleanReviewRow({ pass: 2, findings: [note], timestamp: '2026-12-17T00:12:00Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:11:30Z', start_wtree: TREE, end_wtree: TREE } });
    expect(dedupeVerifiedCleanPassRows([rA, codexMid, rB], { keyByChannel: true }).length).toBe(1);

    // 4. Pass 1 derived blocker re-raised on uncleared Pass 2 ledger stays unrecorded (red-team#1)
    const p1Judged = path.join(dir, 'p1-judged.jsonl');
    fs.writeFileSync(p1Judged, JSON.stringify({ id: 'specialist-batched#1', severity: 'CRITICAL', status: 'open', path: 'src/a.ts', line: 1 }) + '\n');
    const p1Real = fs.realpathSync(p1Judged);
    const p1Row = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
      status: 'issues_open', status_source: 'derived', findings_file: p1Judged, findings_from: p1Judged,
      commit_full: 'a'.repeat(40), tree: '1'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:01:00Z', end_wtree: '2'.repeat(40) },
      findings: [{ id: 'specialist-batched#1', severity: 'CRITICAL', status: 'open', path: 'src/a.ts', line: 1 }],
    };
    const p2Row = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: false,
      status: 'issues_found', commit_full: 'b'.repeat(40), tree: '2'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:02:00Z', end_wtree: '2'.repeat(40) },
      findings: [],
    };
    const p3Clean = cleanReviewRow({ pass: 3, commit_full: 'c'.repeat(40), tree: '3'.repeat(40), wtree: '3'.repeat(40), review_binding: { state: 'verified', started_at: '2026-12-17T00:03:00Z', start_wtree: '3'.repeat(40), end_wtree: '3'.repeat(40) } });
    const reRaisedRes = summarizeReviewLoop(
      [p1Row, p2Row, p3Clean], SINCE,
      [[{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/a.ts:1' }], [{ id: 'specialist-batched#1', key: 'p2/specialist-batched#1', locus: 'src/a.ts:1' }], []],
      [
        { name: 'p1', started: Date.parse('2026-12-17T00:01:00Z'), fixCheck: false, ids: ['p1/specialist-batched#1'] },
        { name: 'p2', started: Date.parse('2026-12-17T00:02:00Z'), fixCheck: false, ids: ['p2/specialist-batched#1'] },
        { name: 'p3', started: Date.parse('2026-12-17T00:03:00Z'), fixCheck: false, ids: [] },
      ],
      [],
      { clearedFileIndices: new Set([0]), clearedFindingFiles: new Set([p1Real]), clearedPassNumbers: new Set([1]) },
    );
    expect(reRaisedRes.unrecorded).toBe(1);

    // 5. Inline Pass 1 + hydrated Step 11 adversarial-review row clears cleanly when Pass 1 is cleared (red-team#5)
    const p1Inline = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
      status: 'issues_found', commit_full: 'a'.repeat(40), tree: '1'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:01:00Z', end_wtree: '2'.repeat(40) },
      findings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true, path: 'src/a.ts', line: 1 }],
    };
    const p1VoicesHydrated = {
      skill: 'adversarial-review', via: 'ship', pass: 1, commit_full: 'a'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:01:30Z', end_wtree: '2'.repeat(40) },
      findings_from: 'the pass 1 review row',
      findings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true, path: 'src/a.ts', line: 1 }],
    };
    const voicesClearRes = summarizeReviewLoop(
      [p1Inline, p1VoicesHydrated, p3Clean], SINCE,
      [[{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/a.ts:1' }], []],
      [
        { name: 'p1', started: Date.parse('2026-12-17T00:01:00Z'), fixCheck: false, ids: ['p1/specialist-batched#1'] },
        { name: 'p3', started: Date.parse('2026-12-17T00:03:00Z'), fixCheck: false, ids: [] },
      ],
      [],
      { clearedFileIndices: new Set([0]), clearedPassNumbers: new Set([1]) },
    );
    expect(voicesClearRes.unrecorded).toBeUndefined();

    // 6. Unrelated pathless LOW finding never falsely reopens a fixed pathless finding under '?::' (outside-voice#3)
    const fixedPathless = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
      status: 'clean', commit_full: 'a'.repeat(40), tree: '1'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:01:00Z', end_wtree: '1'.repeat(40) },
      findings: [{ severity: 'HIGH', blocking: true, action: 'fixed' }],
    };
    const lowPathless = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: true,
      status: 'issues_open', status_source: 'derived', findings_file: emptyJudged, findings_from: emptyJudged,
      commit_full: 'b'.repeat(40), tree: '2'.repeat(40),
      review_binding: { state: 'verified', started_at: '2026-12-17T00:02:00Z', start_wtree: '2'.repeat(40), end_wtree: '2'.repeat(40) },
      findings: [{ id: 'm1', severity: 'LOW', status: 'open' }],
    };
    const pathlessRes = summarizeReviewLoop([fixedPathless, lowPathless], SINCE);
    expect(pathlessRes.fixed).toBe(1);
    expect(pathlessRes.unrecorded).toBeUndefined();
    expect(pathlessRes.open).toBeUndefined();
  });

  test('exactRowSignature, markdown gate regex, disposition-stripped derived rows, clean-group merge, and non-blocking note preservation', () => {
    const dir = mkTmp('exact-head-v2-');

    // 1. exactRowSignature keeps conflicting blocking_found, unrecorded, base, run, and headless timestamps distinct
    const baseClean = cleanReviewRow({ pass: 2 });
    expect(dedupeVerifiedCleanPassRows([{ ...baseClean, blocking_found: 2, unrecorded: 2 }, baseClean], { keyByChannel: true }).length).toBe(2);
    expect(dedupeVerifiedCleanPassRows([{ ...baseClean, base: 'release' }, { ...baseClean, base: 'main' }], { keyByChannel: true }).length).toBe(2);
    expect(dedupeVerifiedCleanPassRows([
      { ...baseClean, status: 'issues_found', converged: false, review_binding: undefined, timestamp: '2026-12-17T00:10:00Z' },
      { ...baseClean, status: 'issues_found', converged: false, review_binding: undefined, timestamp: '2026-12-17T00:11:00Z' },
    ], { keyByChannel: true }).length).toBe(2);

    // 2. Markdown-formatted and quoted gate/reopened markers in merged.jsonl fail closed; literal " | " inside clean JSON does not false-positive
    const mdGate = path.join(dir, 'md-gate.jsonl');
    fs.writeFileSync(mdGate, JSON.stringify({ id: 'adv#1', raw: '**1. CRITICAL** | - **Category:** gate-integrity | - **Gate:** RH-15' }) + '\n');
    expect(mergedFileHasReopenedOrGate(mdGate, undefined, dir)).toBe(true);
    const quotedGate = path.join(dir, 'quoted-gate.jsonl');
    fs.writeFileSync(quotedGate, JSON.stringify({ id: 'adv#2', raw: 'gate: "RH-15" | **Reopened:** yes' }) + '\n');
    expect(mergedFileHasReopenedOrGate(quotedGate, undefined, dir)).toBe(true);
    const cleanJsonPipe = path.join(dir, 'clean-pipe.jsonl');
    fs.writeFileSync(cleanJsonPipe, JSON.stringify({ id: 'spec#1', raw: JSON.stringify({ severity: 'LOW', summary: 'x | gate: RH-15 mentioned in prose' }) }) + '\n');
    expect(mergedFileHasReopenedOrGate(cleanJsonPipe, undefined, dir)).toBe(false);

    // 3. Derived zero-blocker row verifies after gstack-review-read strips f.disposition while rejecting tampered disposition
    const dispFile = path.join(dir, 'disp-clean.jsonl');
    const diskRow = { id: 'specialist-batched#1', severity: 'LOW', path: 'src/a.ts', line: 10, action: 'noted', disposition: 'open' };
    fs.writeFileSync(dispFile, JSON.stringify(diskRow) + '\n');
    const dispSha = crypto.createHash('sha256').update(fs.readFileSync(dispFile)).digest('hex');
    const strippedRow = {
      ...cleanReviewRow({ pass: 2, status: 'issues_open', status_source: 'derived', findings_file: dispFile, findings_from: dispFile, findings_sha256: dispSha }),
      findings_total: 1, findings_open: 1, findings_resolved: 0, unresolved: 1, issues_found: 1, critical_gaps: 0,
      findings: [{ id: 'specialist-batched#1', severity: 'LOW', path: 'src/a.ts', line: 10, action: 'noted' }],
    };
    expect(isVerifiedCleanPassRow(strippedRow, dir)).toBe(true);
    expect(isVerifiedCleanPassRow({ ...strippedRow, findings: [{ ...diskRow, disposition: 'reopened' }] }, dir)).toBe(false);

    // 4. Derived clean row with findings + claimed clean row with omitted findings preserves derived provenance; conflicting unhydrated derived vs claimed refuses collapse
    const claimedOmitted = cleanReviewRow({
      pass: 2, timestamp: '2026-12-17T00:15:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:14:00Z', start_wtree: TREE, end_wtree: TREE },
      findings: undefined,
    });
    const preserved = dedupeVerifiedCleanPassRows([strippedRow, claimedOmitted], { runDirReal: dir, keyByChannel: true });
    expect(preserved.length).toBe(1);
    expect(preserved[0]!.status_source).toBe('derived');
    expect(preserved[0]!.findings_file).toBe(dispFile);

    const defFile = path.join(dir, 'def-clean.jsonl');
    fs.writeFileSync(defFile, JSON.stringify({ ledger_id: 'p2/spec#1', severity: 'LOW', blocking: false, action: 'deferred' }) + '\n');
    const defSha = crypto.createHash('sha256').update(fs.readFileSync(defFile)).digest('hex');
    const unhydratedDerived = {
      ...cleanReviewRow({ pass: 2, status: 'clean', status_source: 'derived', findings_file: defFile, findings_sha256: defSha }),
      findings_total: 1, findings_open: 0, findings_resolved: 1, unresolved: 0, issues_found: 1, critical_gaps: 0,
      findings: undefined,
    };
    const conflictingClaimed = cleanReviewRow({
      pass: 2, timestamp: '2026-12-17T00:16:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:15:30Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ ledger_id: 'p2/spec#1', severity: 'LOW', blocking: false, action: 'noted' }],
    });
    expect(dedupeVerifiedCleanPassRows([unhydratedDerived, conflictingClaimed], { runDirReal: dir, keyByChannel: true }).length).toBe(2);

    // Intervening empty-findings Step 11 row still allows collapsing duplicate clean review rows with identical LOW notes
    const note = { ledger_id: 'p2/n1', fingerprint: 'src/a.ts:1:style', severity: 'LOW', blocking: false, action: 'noted' };
    const r2a = cleanReviewRow({ pass: 2, findings: [note], timestamp: '2026-12-17T00:10:00Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:09:00Z', start_wtree: TREE, end_wtree: TREE } });
    const v2Empty = { skill: 'adversarial-review', via: 'ship', pass: 2, status: 'clean', commit_full: HEAD, tree: TREE, timestamp: '2026-12-17T00:11:00Z', findings: [] };
    const r2b = cleanReviewRow({ pass: 2, findings: [note], timestamp: '2026-12-17T00:12:00Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:11:30Z', start_wtree: TREE, end_wtree: TREE } });
    expect(dedupeVerifiedCleanPassRows([r2a, v2Empty, r2b], { keyByChannel: true }).length).toBe(1);

    // 5. Below-floor noted finding re-seen as open never escalates to CRITICAL; Pass 2 pathless LOW note never blocks Pass 1 open CRITICAL clearing; derived VOICES_SKILLS clears
    const p1Note = cleanReviewRow({ pass: 1, findings: [{ fingerprint: 'src/x.ts:1:style', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] });
    const p2NoteOpen = cleanReviewRow({ pass: 2, timestamp: '2026-12-17T00:15:00Z', findings: [{ fingerprint: 'src/x.ts:1:style', severity: 'INFORMATIONAL', blocking: false, action: 'open' }] });
    const noteSum = summarizeReviewLoop([p1Note, p2NoteOpen], SINCE);
    expect(noteSum.blocking_found).toBe(0);
    expect(noteSum.noted).toBe(1);
    expect(noteSum.unrecorded).toBeUndefined();
    expect(noteSum.open).toBeUndefined();

    const p1CritFile = path.join(dir, 'p1-crit.jsonl');
    const p2LowFile = path.join(dir, 'p2-low.jsonl');
    const p1VoicesFile = path.join(dir, 'p1-voices.jsonl');
    fs.writeFileSync(p1CritFile, JSON.stringify({ id: 'spec#1', severity: 'CRITICAL', status: 'open' }) + '\n');
    fs.writeFileSync(p2LowFile, JSON.stringify({ id: 'spec#2', severity: 'LOW', status: 'open' }) + '\n');
    fs.writeFileSync(p1VoicesFile, JSON.stringify({ id: 'outside-voice#1', severity: 'CRITICAL', path: 'src/b.ts', line: 20, status: 'open' }) + '\n');
    const p1Der = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
      status: 'issues_open', status_source: 'derived', findings_file: p1CritFile, findings_from: p1CritFile,
      commit_full: 'a'.repeat(40), tree: '1'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:01:00Z', start_wtree: '1'.repeat(40), end_wtree: '2'.repeat(40) },
      findings: [{ id: 'spec#1', severity: 'CRITICAL', status: 'open' }],
    };
    const p1VoicesDer = {
      skill: 'adversarial-review', via: 'ship', status: 'issues_open', status_source: 'derived',
      findings_file: p1VoicesFile, findings_from: p1VoicesFile,
      commit_full: 'a'.repeat(40), tree: '1'.repeat(40), timestamp: '2026-12-17T00:01:30Z',
      findings: [{ id: 'outside-voice#1', severity: 'CRITICAL', path: 'src/b.ts', line: 20, status: 'open' }],
    };
    const p2DerClean = {
      ...cleanReviewRow({ pass: 2, status: 'issues_open', status_source: 'derived', findings_file: p2LowFile, findings_from: p2LowFile }),
      timestamp: '2026-12-17T00:02:00Z',
      findings: [{ id: 'spec#2', severity: 'LOW', status: 'open' }],
    };
    const splitVoiceSum = summarizeReviewLoop(
      [p1Der, p1VoicesDer, p2DerClean], SINCE,
      [[{ id: 'spec#1', key: 'p1/spec#1', locus: null }], [{ id: 'outside-voice#1', key: 'p1-voices/outside-voice#1', locus: 'src/b.ts:20' }], []],
      [
        { name: 'p1', started: Date.parse('2026-12-17T00:01:00Z'), fixCheck: false, ids: ['p1/spec#1'] },
        { name: 'p1-voices', started: Date.parse('2026-12-17T00:01:30Z'), fixCheck: false, ids: ['p1-voices/outside-voice#1'] },
        { name: 'p2', started: Date.parse('2026-12-17T00:02:00Z'), fixCheck: false, ids: [] },
      ],
      [],
      {
        clearedFileIndices: new Set([0, 1]),
        clearedFindingFiles: new Set([fs.realpathSync(p1CritFile), fs.realpathSync(p1VoicesFile)]),
        clearedPassNumbers: new Set([1]),
      },
    );
    expect(splitVoiceSum.unrecorded).toBeUndefined();
    expect(splitVoiceSum.open).toBeUndefined();
  });

  test('exact-head clearing handles Pass 2 recovery flows, light->standard red-team escalation, frozen outside defers, pathless blockers, intermediate siblings, duplicate ledgers, and whitespace fixes', () => {
    const runRoot = mkTmp('exact-head-v2-rec-');
    const work = path.join(runRoot, 'repo');
    fs.mkdirSync(work, { recursive: true });
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: work, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
      return (r.stdout ?? '').trim();
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test User');
    fs.mkdirSync(path.join(work, 'src'), { recursive: true });
    fs.mkdirSync(path.join(work, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(work, 'src', 'outside.ts'), 'export const out = 1;\n');
    fs.writeFileSync(path.join(work, 'docs', 'README.md'), '# doc\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    git('checkout', '-b', 'feat');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 2;\n');
    git('add', '.');
    git('commit', '-m', 'p1 change');
    const c1 = git('rev-parse', 'HEAD');
    const t1 = git('rev-parse', 'HEAD^{tree}');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 3;\n');
    git('add', '.');
    git('commit', '-m', 'p2 fix');
    const c2 = git('rev-parse', 'HEAD');
    const t2 = git('rev-parse', 'HEAD^{tree}');

    const writePass = (dirName: string, tree: string, readers: any[], events: any[], judgedRows: any[]) => {
      const dir = path.join(runRoot, dirName);
      fs.mkdirSync(dir, { recursive: true });
      const judged = path.join(dir, 'judged.jsonl');
      const merged = path.join(dir, 'merged.jsonl');
      const ledger = path.join(dir, 'review-ledger.jsonl');
      const judgedText = judgedRows.map(r => JSON.stringify(r)).join('\n') + (judgedRows.length ? '\n' : '');
      fs.writeFileSync(judged, judgedText);
      fs.writeFileSync(merged, '');
      const judgedSha = promptHash(judgedText);
      const fullEvents = [
        ...events,
        { event: 'judge', ok: true, judged, judged_sha256: judgedSha, merged, merged_ids: [] },
      ];
      fs.writeFileSync(ledger, fullEvents.map(e => JSON.stringify(e)).join('\n') + '\n');
      fs.writeFileSync(path.join(dir, 'pass-manifest.json'), JSON.stringify({
        version: 1, pass: dirName, base: 'main', diff_base: baseSha, out: dir, ledger, merged, next: 'full',
        readers,
      }));
      return { dir, ledger, judged };
    };
    const mkCleanOutput = (dir: string, name: string, tree: string, extraText = 'NO FINDINGS\nRecommendation: ship\n') => {
      const p = path.join(dir, `${name}.txt`);
      const text = `REVIEWED_TREE: ${tree} ${work}\nREVIEW_VERDICT: blocking=0\n\n${extraText}`;
      fs.writeFileSync(p, text);
      return { file: p, sha: promptHash(text) };
    };

    // 1. Pass 1 light (batched red-team) -> Pass 2 standard (dedicated red-team#2 fetch-quarantine rerun + cancelled/resumed specialist-batched + cyber_policy retried outside-voice)
    const p1Dir = path.join(runRoot, 'p1');
    fs.mkdirSync(p1Dir, { recursive: true });
    const p1OutSpec = mkCleanOutput(p1Dir, 'sb', t1);
    const p1OutOv = mkCleanOutput(p1Dir, 'ov', t1);
    const p1Prompt = path.join(p1Dir, 'sb.md');
    fs.writeFileSync(p1Prompt, 'brief1');
    const t1Full = `${t1} ${work}`;
    const t2Full = `${t2} ${work}`;
    const p1Sha = promptHash('brief1');
    const p1 = writePass('p1', t1, [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', checklists: ['security', 'testing', 'red-team'], state: 'collected', diff_base: baseSha },
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha },
    ], [
      { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', pass: 'p1', tree: t1Full, file: p1Prompt, sha256: p1Sha, diff_base: baseSha },
      { event: 'sent', reader: 'specialist-batched', pass: 'p1', sha256: p1Sha },
      { event: 'output', reader: 'specialist-batched', pass: 'p1', tree: t1Full, reported_tree: t1Full, tree_ok: true, file: p1OutSpec.file, sha256: p1OutSpec.sha, review: true, ids: [], merged: path.join(p1Dir, 'merged.jsonl') },
      { event: 'rendered', reader: 'outside-voice', role: 'outside-voice', pass: 'p1', tree: t1Full, file: p1Prompt, sha256: p1Sha, diff_base: baseSha },
      { event: 'sent', reader: 'outside-voice', pass: 'p1', sha256: p1Sha },
      { event: 'output', reader: 'outside-voice', pass: 'p1', tree: t1Full, reported_tree: t1Full, tree_ok: true, file: p1OutOv.file, sha256: p1OutOv.sha, review: true, ids: [], merged: path.join(p1Dir, 'merged.jsonl'), outside: { provider: 'anthropic', model: 'anthropic/claude-opus-5-5', family: 'anthropic', native_model: 'google/gemini-4-neon', native_family: 'google' } },
    ], []);

    const p2Dir = path.join(runRoot, 'p2');
    fs.mkdirSync(p2Dir, { recursive: true });
    const p2Pr = path.join(p2Dir, 'b.md');
    fs.writeFileSync(p2Pr, 'brief2');
    const p2Sha = promptHash('brief2');
    const p2OutSb = mkCleanOutput(p2Dir, 'sb', t2);
    const p2OutRt1 = mkCleanOutput(p2Dir, 'rt1', t2);
    const p2OutRt2 = mkCleanOutput(p2Dir, 'rt2', t2);
    const p2OutOvRef = path.join(p2Dir, 'ov-ref.txt');
    const refText = `REVIEWED_TREE: ${t2} ${work}\nI cannot assist with this due to cyber_policy restrictions.\n`;
    fs.writeFileSync(p2OutOvRef, refText);
    const refSha = promptHash(refText);
    const p2OutOv2 = mkCleanOutput(p2Dir, 'ov2', t2);
    const p2 = writePass('p2', t2, [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', checklists: ['security', 'testing'], state: 'collected', diff_base: baseSha },
      { reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'collected', diff_base: baseSha, quarantined: { file: p2OutRt1.file }, superseded_by: 'red-team#2' },
      { reader: 'red-team#2', role: 'red-team', stage: 'red-team', state: 'collected', attempt: 2, diff_base: baseSha },
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'failed', diff_base: baseSha, superseded_by: 'outside-voice/opus-read-only' },
      { reader: 'outside-voice/opus-read-only', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha },
    ], [
      // specialist-batched cancelled then resumed
      { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', pass: 'p2', tree: t2Full, file: p2Pr, sha256: p2Sha, diff_base: baseSha },
      { event: 'cancelled', reader: 'specialist-batched', pass: 'p2', rendered: p2Sha, reason: 'stage_resume' },
      { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', pass: 'p2', tree: t2Full, file: p2Pr, sha256: p2Sha, diff_base: baseSha },
      { event: 'sent', reader: 'specialist-batched', pass: 'p2', sha256: p2Sha },
      { event: 'output', reader: 'specialist-batched', pass: 'p2', tree: t2Full, reported_tree: t2Full, tree_ok: true, file: p2OutSb.file, sha256: p2OutSb.sha, review: true, ids: [], merged: path.join(p2Dir, 'merged.jsonl') },
      // red-team quarantined then rerun #2
      { event: 'rendered', reader: 'red-team', role: 'red-team', pass: 'p2', tree: t2Full, file: p2Pr, sha256: p2Sha, diff_base: baseSha },
      { event: 'sent', reader: 'red-team', pass: 'p2', sha256: p2Sha },
      { event: 'output', reader: 'red-team', pass: 'p2', tree: t2Full, reported_tree: t2Full, tree_ok: true, file: p2OutRt1.file, sha256: p2OutRt1.sha, review: true, ids: [], merged: path.join(p2Dir, 'merged.jsonl') },
      { event: 'quarantined', reader: 'red-team', pass: 'p2', ids: [] },
      { event: 'rendered', reader: 'red-team', role: 'red-team', pass: 'p2', tree: t2Full, file: p2Pr, sha256: p2Sha, diff_base: baseSha },
      { event: 'sent', reader: 'red-team', pass: 'p2', sha256: p2Sha },
      { event: 'output', reader: 'red-team', pass: 'p2', tree: t2Full, reported_tree: t2Full, tree_ok: true, file: p2OutRt2.file, sha256: p2OutRt2.sha, review: true, ids: [], merged: path.join(p2Dir, 'merged.jsonl') },
      // outside-voice cyber_policy refusal then retried as outside-voice/opus-read-only
      { event: 'rendered', reader: 'outside-voice', role: 'outside-voice', pass: 'p2', tree: t2Full, file: p2Pr, sha256: p2Sha, diff_base: baseSha },
      { event: 'sent', reader: 'outside-voice', pass: 'p2', sha256: p2Sha },
      { event: 'output', reader: 'outside-voice', pass: 'p2', tree: t2Full, reported_tree: t2Full, tree_ok: true, file: p2OutOvRef, sha256: refSha, review: false, ids: [], merged: path.join(p2Dir, 'merged.jsonl'), blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', refusal_reason: 'cyber_policy' },
      { event: 'rendered', reader: 'outside-voice/opus-read-only', role: 'outside-voice', retry_of: 'outside-voice', pass: 'p2', tree: t2Full, file: p2Pr, sha256: p2Sha, diff_base: baseSha },
      { event: 'sent', reader: 'outside-voice/opus-read-only', pass: 'p2', sha256: p2Sha },
      { event: 'output', reader: 'outside-voice/opus-read-only', pass: 'p2', tree: t2Full, reported_tree: t2Full, tree_ok: true, file: p2OutOv2.file, sha256: p2OutOv2.sha, review: true, ids: [], merged: path.join(p2Dir, 'merged.jsonl'), outside: { provider: 'anthropic', model: 'anthropic/claude-opus-5-5', family: 'anthropic', native_model: 'google/gemini-4-neon', native_family: 'google' } },
    ], []);

    const p1Row = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false, status: 'issues_found',
      commit_full: c1, tree: t1, wtree: t1, timestamp: '2026-12-17T00:01:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:01:00Z', start_wtree: t1, end_wtree: t1 },
      findings: [{ ledger_id: 'p1/specialist-batched#2', locus: 'outside', scope: 'defer', blocking: true, action: 'deferred', path: 'src/outside.ts', line: 1 }],
    };
    const p2Row = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true, status: 'clean',
      range_base: c1,
      commit_full: c2, tree: t2, wtree: t2, timestamp: '2026-12-17T00:02:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:02:00Z', start_wtree: t2, end_wtree: t2 },
      findings: [],
    };
    const stages = {
      review_complete: true, workdir_clean: true, tree: t2, incomplete: [], stale: [],
      bound: [
        { reader: 'specialist-batched', stage: 'specialists', role: 'specialist-batched', lane: 'functional', mandatory: true, status: 'bound', tree: t2 },
        { reader: 'red-team#2', stage: 'red-team', role: 'red-team', lane: 'security', mandatory: true, status: 'bound', tree: t2 },
        { reader: 'outside-voice/opus-read-only', stage: 'voices', role: 'outside-voice', lane: 'voices', mandatory: true, status: 'bound', tree: t2 },
      ],
    } as any;
    const ledgers = [
      [
        { id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/a.ts:1' },
        { id: 'specialist-batched#2', key: 'p1/specialist-batched#2', locus: 'src/outside.ts:1' },
      ],
      [
        { id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/a.ts:1' },
        { id: 'specialist-batched#2', key: 'p1/specialist-batched#2', locus: 'src/outside.ts:1' },
      ],
      [],
    ];
    const ledgerPasses = [
      { name: 'p1', started: 1000, fixCheck: false },
      { name: 'p1', started: 1000, fixCheck: false },
      { name: 'p2', started: 2000, fixCheck: false },
    ];
    // Recovery flows + light->standard red-team escalation + frozen deferred outside-diff blocker + duplicate canonical p1 ledger path all clear cleanly!
    const cleared = computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1.ledger, p1.ledger, p2.ledger], rows: [p1Row, p2Row], ledgers, ledgerPasses, runStages: stages,
    });
    expect([...cleared.clearedPassNumbers]).toEqual([1]);
    expect([...cleared.clearedFileIndices].sort()).toEqual([0, 1]);

    // Intermediate codex-review row with gate/reopened OR edge-case-audit with findings_unread OR string pass:"1" blocks clearing
    const midCodex = { skill: 'codex-review', via: 'ship', commit_full: 'd'.repeat(40), tree: 'e'.repeat(40), timestamp: '2026-12-17T00:01:30Z', findings: [{ severity: 'CRITICAL', gate: 'RH-15', reopened: true }] };
    expect(computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1.ledger, p2.ledger], rows: [p1Row, midCodex, p2Row], ledgers: [ledgers[0]!, []], ledgerPasses: [ledgerPasses[0]!, ledgerPasses[2]!], runStages: stages,
    }).clearedPassNumbers.size).toBe(0);
    const midUnread = { skill: 'edge-case-audit', via: 'ship', commit_full: 'd'.repeat(40), tree: 'e'.repeat(40), timestamp: '2026-12-17T00:01:30Z', findings_unread: 'unreadable' };
    expect(computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1.ledger, p2.ledger], rows: [p1Row, midUnread, p2Row], ledgers: [ledgers[0]!, []], ledgerPasses: [ledgerPasses[0]!, ledgerPasses[2]!], runStages: stages,
    }).clearedPassNumbers.size).toBe(0);
    const strPassSib = { skill: 'review-late-defer', via: 'ship', pass: '1', timestamp: '2026-12-17T00:01:20Z', findings: [{ severity: 'CRITICAL', gate_id: 'G-1' }] };
    expect(computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1.ledger, p2.ledger], rows: [p1Row, strPassSib, p2Row], ledgers: [ledgers[0]!, []], ledgerPasses: [ledgerPasses[0]!, ledgerPasses[2]!], runStages: stages,
    }).clearedPassNumbers.size).toBe(0);

    // Pathless blocker in priorRow.findings fails closed on a doc-only edit even if ledger only names docs/README.md
    fs.writeFileSync(path.join(work, 'docs', 'README.md'), '# updated doc\n');
    git('add', '.');
    git('commit', '-m', 'doc only');
    const cDoc = git('rev-parse', 'HEAD');
    const tDoc = git('rev-parse', 'HEAD^{tree}');
    expect(hasRealCodeChangeSincePriorPass({
      workdir: work, baseRef: 'main', priorCommit: c2, expectedHead: cDoc, expectedTree: tDoc,
      priorTrees: new Set([t2]),
      priorBlockers: [{ id: 'doc#1', locus: 'docs/README.md:1' }, { id: 'pathless#1', locus: null }],
      latestManifests: [],
    })).toBe(false);

    // Whitespace-only fix across a base merge passes via git patch-id --verbatim
    git('checkout', 'main');
    fs.writeFileSync(path.join(work, 'src', 'other.ts'), 'export const other = 1;\n');
    git('add', '.');
    git('commit', '-m', 'main advance');
    git('checkout', 'feat');
    git('merge', '--no-edit', 'main');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a =   3;\n');
    git('add', '.');
    git('commit', '-m', 'whitespace fix after merge');
    const cWs = git('rev-parse', 'HEAD');
    const tWs = git('rev-parse', 'HEAD^{tree}');
    expect(hasRealCodeChangeSincePriorPass({
      workdir: work, baseRef: 'main', priorCommit: cDoc, expectedHead: cWs, expectedTree: tWs,
      priorTrees: new Set([tDoc]),
      priorBlockers: [{ id: 'ws#1', locus: 'src/a.ts:1-2' }],
      latestManifests: [],
    })).toBe(true);

    // Pure base merge absorbing an identical stacked file from main must NOT count as a PR code change
    git('checkout', 'feat');
    fs.writeFileSync(path.join(work, 'src', 'stacked.ts'), 'export const stacked = 1;\n');
    git('add', '.');
    git('commit', '-m', 'add stacked file');
    const cStack = git('rev-parse', 'HEAD');
    const tStack = git('rev-parse', 'HEAD^{tree}');
    git('checkout', 'main');
    fs.writeFileSync(path.join(work, 'src', 'stacked.ts'), 'export const stacked = 1;\n');
    git('add', '.');
    git('commit', '-m', 'land stacked file on main');
    git('checkout', 'feat');
    git('merge', '--no-edit', 'main');
    const cAbsorb = git('rev-parse', 'HEAD');
    const tAbsorb = git('rev-parse', 'HEAD^{tree}');
    expect(hasRealCodeChangeSincePriorPass({
      workdir: work, baseRef: 'main', priorCommit: cStack, expectedHead: cAbsorb, expectedTree: tAbsorb,
      priorTrees: new Set([tStack]),
      priorBlockers: [{ id: 'pathless#1', locus: null }],
      latestManifests: [],
    })).toBe(false);
  });

  test('Pass 2 hardening: unhydrated derived teleportation, split-pass key qualification, pass-omitted voices attribution, uncleared paired ledger, undisposed reopen, and is_regression', () => {
    const dir = mkTmp('exact-head-v2-p2-');

    // 1. Unhydrated derived clean row with disk notes cannot teleport past an intervening adversarial-review CRITICAL
    const diskNoteFile = path.join(dir, 'p2-disk.jsonl');
    fs.writeFileSync(diskNoteFile, JSON.stringify({ fingerprint: 'src/a.ts:1:bug', severity: 'LOW', blocking: false, action: 'noted' }) + '\n');
    const diskNoteSha = crypto.createHash('sha256').update(fs.readFileSync(diskNoteFile)).digest('hex');
    const unhydClean = {
      ...cleanReviewRow({ pass: 2, status: 'clean', status_source: 'derived', findings_file: diskNoteFile, findings_sha256: diskNoteSha }),
      findings_total: 1, findings_open: 0, findings_resolved: 1, unresolved: 0, issues_found: 1, critical_gaps: 0, findings: undefined,
    };
    const advCrit = {
      skill: 'adversarial-review', via: 'ship', pass: 2, status: 'issues_open', commit_full: HEAD, tree: TREE,
      timestamp: '2026-12-17T00:11:00Z',
      findings: [{ fingerprint: 'src/a.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'open' }],
    };
    const laterClean = cleanReviewRow({
      pass: 2, timestamp: '2026-12-17T00:12:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:11:30Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ fingerprint: 'src/other.ts:2:style', severity: 'LOW', blocking: false, action: 'noted' }],
    });
    expect(collapseVerifiedCleanPassRowsInPlace([unhydClean, advCrit, laterClean], { runDirReal: dir, keyByChannel: true }).length).toBe(3);
    const teleSum = summarizeReviewLoop([unhydClean, advCrit, laterClean], SINCE, [], [], [], { runDirReal: dir });
    expect(teleSum.open).toContain('src/a.ts:1:bug');

    // 2. Pass-omitted adversarial-review on uncleared Pass 2 (c2/t2) never borrows clearance from Pass 1 (commit_full=c2, start_wtree=t1, end_wtree=t2)
    const p1Changed = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false, status: 'issues_found',
      commit_full: 'b'.repeat(40), tree: '2'.repeat(40),
      review_binding: { state: 'changed', started_at: '2026-12-17T00:01:00Z', start_wtree: '1'.repeat(40), end_wtree: '2'.repeat(40) },
      findings: [],
    };
    const p2Uncleared = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: false, status: 'issues_found',
      commit_full: 'b'.repeat(40), tree: '2'.repeat(40),
      review_binding: { state: 'verified', started_at: '2026-12-17T00:02:00Z', start_wtree: '2'.repeat(40), end_wtree: '2'.repeat(40) },
      findings: [],
    };
    const p2OmittedVoices = {
      skill: 'adversarial-review', via: 'ship', commit_full: 'b'.repeat(40), tree: '2'.repeat(40), timestamp: '2026-12-17T00:02:30Z',
      findings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', blocking: true }],
    };
    const omitSum = summarizeReviewLoop(
      [p1Changed, p2Uncleared, p2OmittedVoices], SINCE,
      [[{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/a.ts:1' }], []],
      [
        { name: 'p1', started: Date.parse('2026-12-17T00:01:00Z'), fixCheck: false, ids: ['p1/specialist-batched#1'] },
        { name: 'p2', started: Date.parse('2026-12-17T00:02:00Z'), fixCheck: false, ids: [] },
      ],
      [],
      { clearedFileIndices: new Set([0]), clearedPassNumbers: new Set([1]) },
    );
    expect(omitSum.unrecorded).toBe(1);

    // 3. Uncleared earlier paired ledger cannot be masked when a later cleared ledger pairs with the same seen entry
    const p1RowUnc = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false, status: 'issues_found',
      commit_full: 'a'.repeat(40), tree: '1'.repeat(40), timestamp: '2026-12-17T00:01:00Z', findings: [],
    };
    const p2RowClr = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: false, status: 'issues_found',
      commit_full: 'b'.repeat(40), tree: '2'.repeat(40), timestamp: '2026-12-17T00:02:00Z',
      findings: [{ path: 'src/a.ts', line: 10, category: 'sec', severity: 'CRITICAL', blocking: true }],
    };
    const dualPair = summarizeReviewLoop(
      [p1RowUnc, p2RowClr, cleanReviewRow({ pass: 3, timestamp: '2026-12-17T00:03:00Z' })], SINCE,
      [[{ id: 'spec#1', key: 'p1/spec#1', locus: 'src/a.ts:10' }], [{ id: 'spec#1', key: 'p2/spec#1', locus: 'src/a.ts:10' }], []],
      [
        { name: 'p1', started: Date.parse('2026-12-17T00:01:00Z'), fixCheck: false, ids: ['p1/spec#1'] },
        { name: 'p2', started: Date.parse('2026-12-17T00:02:00Z'), fixCheck: false, ids: ['p2/spec#1'] },
        { name: 'p3', started: Date.parse('2026-12-17T00:03:00Z'), fixCheck: false, ids: [] },
      ],
      [],
      { clearedFileIndices: new Set([1]), clearedPassNumbers: new Set([2]) },
    );
    expect(dualPair.unrecorded).toBe(1);

    // 4. Undisposed concrete CRITICAL re-occurrence (no action/status) reopens previously fixed finding; ?:: LOW note never clobbers prior action:'open'; is_regression counts as reopened
    const p1Fix = cleanReviewRow({ pass: 1, findings: [{ fingerprint: 'src/x.ts:5:sec', severity: 'CRITICAL', blocking: true, action: 'fixed' }] });
    const p2Re = { skill: 'edge-case-audit', via: 'ship', pass: 2, commit_full: HEAD, tree: TREE, timestamp: '2026-12-17T00:15:00Z', findings: [{ fingerprint: 'src/x.ts:5:sec', severity: 'CRITICAL' }] };
    const reSum = summarizeReviewLoop([p1Fix, p2Re], SINCE);
    expect(reSum.unrecorded).toBe(1);
    expect(reSum.open).toContain('src/x.ts:5:sec');
    expect(reSum.fixed).toBe(0);

    const openPathless = cleanReviewRow({ pass: 1, status: 'issues_open', converged: false, critical: 1, findings: [{ severity: 'CRITICAL', blocking: true, action: 'open' }] });
    const notePathless = cleanReviewRow({ pass: 2, timestamp: '2026-12-17T00:16:00Z', findings: [{ severity: 'LOW', blocking: false, action: 'noted' }] });
    expect(summarizeReviewLoop([openPathless, notePathless], SINCE).open?.length).toBe(1);
    expect(isOpenFindingEntry({ severity: 'LOW', is_regression: true }, false)).toBe(true);
  });

  if (process.platform !== 'win32') {
    test('isRealInside permits symlinked run root while rejecting symlinked intermediate directory or file below root', () => {
      const base = mkTmp('exact-head-sym-');
      const realRoot = path.join(base, 'real-run');
      const linkRoot = path.join(base, 'link-run');
      const p1Dir = path.join(realRoot, 'p1');
      const targetFile = path.join(p1Dir, 'judged.jsonl');
      fs.mkdirSync(p1Dir, { recursive: true });
      fs.writeFileSync(targetFile, '{}\n');
      fs.symlinkSync(realRoot, linkRoot);

      // Symlinked run root MUST succeed
      expect(isRealInside(path.join(linkRoot, 'p1', 'judged.jsonl'), linkRoot, true)).toBe(fs.realpathSync(targetFile));

      // Symlinked intermediate directory inside root (even pointing back inside root!) MUST fail closed
      const innerLinkDir = path.join(realRoot, 'p2');
      fs.symlinkSync(p1Dir, innerLinkDir);
      expect(isRealInside(path.join(innerLinkDir, 'judged.jsonl'), realRoot, true)).toBeNull();

      // Symlinked leaf file MUST fail closed
      const leafLink = path.join(p1Dir, 'alias.jsonl');
      fs.symlinkSync(targetFile, leafLink);
      expect(isRealInside(leafLink, realRoot, true)).toBeNull();
    });
  }

  test('pathless key isolation, unhydrated voices blockers, findingIdentityKeys locus/derived matching, strict integer pass, and prose regression regex', () => {
    const dir = mkTmp('exact-head-p3-unit-');

    // 1. Pathless non-blocking note never disposes unrecorded pathless CRITICAL or gate blockers
    const p1Crit = cleanReviewRow({ pass: 1, status: 'issues_open', converged: false, critical: 1, findings: [{ severity: 'CRITICAL', blocking: true }] });
    const p1Gate = cleanReviewRow({ pass: 1, status: 'issues_open', converged: false, critical: 1, findings: [{ severity: 'CRITICAL', gate: 'test-gate' }] });
    const p2Note = cleanReviewRow({ pass: 2, timestamp: '2026-12-17T00:12:00Z', findings: [{ severity: 'LOW', blocking: false, action: 'noted' }] });
    const critRes = summarizeReviewLoop([p1Crit, p2Note], SINCE);
    expect(critRes.blocking_found).toBe(1);
    expect(critRes.unrecorded).toBe(1);
    expect(critRes.noted).toBe(1);
    expect(critRes.fixed).toBe(0);
    const gateRes = summarizeReviewLoop([p1Gate, p2Note], SINCE);
    expect(gateRes.blocking_found).toBe(1);
    expect(gateRes.unrecorded).toBe(1);
    // Undisposed pathless CRITICAL after a fixed pathless CRITICAL resets disposed
    const p1FixedAnon = cleanReviewRow({ pass: 1, status: 'issues_found', converged: false, findings: [{ severity: 'CRITICAL', blocking: true, action: 'fixed' }] });
    const p2OpenAnon = cleanReviewRow({ pass: 2, status: 'issues_open', converged: false, critical: 1, timestamp: '2026-12-17T00:12:00Z', findings: [{ severity: 'CRITICAL', blocking: true }] });
    expect(summarizeReviewLoop([p1FixedAnon, p2OpenAnon], SINCE).unrecorded).toBe(1);

    // 2. Unhydrated inline pathless CRITICAL on matching adversarial-review row is not cleared by cleared hydrated Pass 1
    const p1Judged = path.join(dir, 'p1-judged.jsonl');
    fs.writeFileSync(p1Judged, JSON.stringify({ id: 'specialist-batched#1', severity: 'CRITICAL', status: 'open', reason: 'defect' }) + '\n');
    const p1Real = fs.realpathSync(p1Judged);
    const p1Hyd = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
      status: 'issues_open', status_source: 'derived', findings_file: p1Judged, findings_from: p1Judged,
      commit_full: HEAD, tree: TREE, wtree: TREE,
      review_binding: { state: 'verified', started_at: '2026-12-17T00:01:00Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ id: 'specialist-batched#1', severity: 'CRITICAL', status: 'open', reason: 'defect' }],
    };
    const p1AdvInline = {
      skill: 'adversarial-review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
      status: 'issues_open', commit_full: HEAD, tree: TREE, wtree: TREE,
      review_binding: { state: 'verified', started_at: '2026-12-17T00:01:30Z', start_wtree: TREE, end_wtree: TREE },
      findings: [{ severity: 'CRITICAL', blocking: true }],
    };
    const p2Clean = cleanReviewRow({ pass: 2, commit_full: 'c'.repeat(40), tree: '3'.repeat(40), wtree: '3'.repeat(40), review_binding: { state: 'verified', started_at: '2026-12-17T00:02:00Z', start_wtree: '3'.repeat(40), end_wtree: '3'.repeat(40) } });
    const unhydVoiceSum = summarizeReviewLoop([p1Hyd, p1AdvInline, p2Clean], SINCE, [], [], [], {
      clearedFileIndices: new Set([0]), clearedFindingFiles: new Set([p1Real]), clearedPassNumbers: new Set([1]),
    });
    expect(unhydVoiceSum.unrecorded).toBe(1);

    // 3. findingIdentityKeys catches conflicting ledger_id vs locus-only clean rows and matches derived judged.jsonl ids cleanly
    const cleanId = cleanReviewRow({ findings: [{ ledger_id: 'p2/spec#1', path: 'src/a.ts', line: 10, category: 'maintainability', severity: 'LOW', blocking: false, action: 'noted' }], timestamp: '2026-12-17T01:00:00Z' });
    const cleanLocConflict = cleanReviewRow({ findings: [{ path: 'src/a.ts', line: 10, category: 'maintainability', severity: 'LOW', blocking: false, action: 'deferred' }], timestamp: '2026-12-17T01:01:00Z' });
    expect(dedupeVerifiedCleanPassRows([cleanId, cleanLocConflict], { runDirReal: dir, keyByChannel: true }).length).toBe(2);
    expect(dedupeVerifiedCleanPassRows([cleanLocConflict, cleanId], { runDirReal: dir, keyByChannel: true }).length).toBe(2);

    const p2Dir = path.join(dir, 'p2');
    fs.mkdirSync(p2Dir, { recursive: true });
    const p2DerivedFile = path.join(p2Dir, 'judged.jsonl');
    fs.writeFileSync(p2DerivedFile, JSON.stringify({ id: 'spec#1', path: 'src/a.ts', line: 10, category: 'maintainability', severity: 'LOW', status: 'open', reason: 'minor' }) + '\n');
    const p2DerivedSha = crypto.createHash('sha256').update(fs.readFileSync(p2DerivedFile)).digest('hex');
    const cleanDerived = cleanReviewRow({
      status: 'issues_open', status_source: 'derived', findings_file: p2DerivedFile, findings_sha256: p2DerivedSha,
      findings_from: p2DerivedFile, findings_total: 1, findings_open: 1, findings_resolved: 0, issues_found: 1, unresolved: 1, critical_gaps: 0,
      findings: [{ id: 'spec#1', path: 'src/a.ts', line: 10, category: 'maintainability', severity: 'LOW', status: 'open', reason: 'minor' }],
      timestamp: '2026-12-17T01:00:00Z',
    });
    const collapsedDerived = dedupeVerifiedCleanPassRows([cleanDerived, cleanId], { runDirReal: dir, keyByChannel: true });
    expect(collapsedDerived.length).toBe(1);
    expect(collapsedDerived[0]!.findings.length).toBe(1);

    // 4. Numeric-string pass values are rejected by clean-row validation and dedupe
    const strPassRow = cleanReviewRow({ pass: '2' as any, timestamp: '2026-12-17T01:00:00Z' });
    const numPassRow = cleanReviewRow({ pass: 2, timestamp: '2026-12-17T01:01:00Z' });
    expect(isVerifiedCleanPassRow(strPassRow)).toBe(false);
    expect(collapseVerifiedCleanPassRowsInPlace([strPassRow, numPassRow], { keyByChannel: true }).length).toBe(2);

    // 5. mergedFileHasReopenedOrGate catches prose is_regression: true and status: regression
    const mProse1 = path.join(dir, 'merged-reg1.jsonl');
    fs.writeFileSync(mProse1, JSON.stringify({ id: 'r#1', raw: 'Finding summary (is_regression: true)' }) + '\n');
    expect(mergedFileHasReopenedOrGate(mProse1, new Set(), dir)).toBe(true);
    const mProse2 = path.join(dir, 'merged-reg2.jsonl');
    fs.writeFileSync(mProse2, JSON.stringify({ id: 'r#2', raw: 'Finding summary | status: regression' }) + '\n');
    expect(mergedFileHasReopenedOrGate(mProse2, new Set(), dir)).toBe(true);
  });

  test('fail-closed coverage gates: mixed specialist excludes, unmanifested prior readers, outside-voice model spoofing, dirty/intervening sibling rows, audit output, slash-id defers, and review-read falsy gate', () => {
    const baseDir = mkTmp('exact-head-p3-gates-');
    const work = path.join(baseDir, 'repo');
    const runRoot = path.join(baseDir, 'run');
    fs.mkdirSync(path.join(work, 'src'), { recursive: true });
    fs.mkdirSync(runRoot, { recursive: true });
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: work, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      return (r.stdout ?? '').trim();
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test User');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(work, 'src', 'outside.ts'), 'export const o = 1;\n');
    git('add', '.'); git('commit', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    git('checkout', '-b', 'feat');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 2;\n');
    git('add', '.'); git('commit', '-m', 'p1 change');
    const c1 = git('rev-parse', 'HEAD'), t1 = git('rev-parse', 'HEAD^{tree}');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 3;\n');
    git('add', '.'); git('commit', '-m', 'p2 fix');
    const c2 = git('rev-parse', 'HEAD'), t2 = git('rev-parse', 'HEAD^{tree}');
    const t1Full = `${t1} ${work}`, t2Full = `${t2} ${work}`;
    const shaOf = (s: string) => promptHash(s);

    const writeFixturePass = (
      dirName: string, treeFull: string, readers: any[], events: any[], judgedRows: any[],
    ) => {
      const dir = path.join(runRoot, dirName);
      fs.mkdirSync(dir, { recursive: true });
      const merged = path.join(dir, 'merged.jsonl');
      const judged = path.join(dir, 'judged.jsonl');
      const ledger = path.join(dir, 'review-ledger.jsonl');
      const manifest = path.join(dir, 'pass-manifest.json');
      const mergedIds = judgedRows.map(j => j.id);
      fs.writeFileSync(merged, mergedIds.map(id => JSON.stringify({ id, raw: `[CRITICAL] ${id}` })).join('\n') + (mergedIds.length ? '\n' : ''));
      const judgedText = judgedRows.map(j => JSON.stringify(j)).join('\n') + (judgedRows.length ? '\n' : '');
      fs.writeFileSync(judged, judgedText);
      const judgeEv = { event: 'judge', ok: true, judged, judged_sha256: shaOf(judgedText), merged, merged_ids: mergedIds, dropped: [], downgraded: [], unexplained: [], invalid: [], added: 0, promoted: 0, folded: 0, dismissed: 0 };
      fs.writeFileSync(ledger, [...events, judgeEv].map(e => JSON.stringify(e)).join('\n') + '\n');
      fs.writeFileSync(manifest, JSON.stringify({ version: 1, pass: dirName, base: 'main', diff_base: baseSha, next: 'full', out: dir, ledger, merged, review_exclude: { state: 'none' }, readers }, null, 2));
      return { dir, ledger, manifest, judged, merged };
    };
    const mkPromptOut = (dir: string, name: string, treeFull: string) => {
      fs.mkdirSync(dir, { recursive: true });
      const pf = path.join(dir, `${name}.prompt.md`);
      const of = path.join(dir, `${name}.out.txt`);
      const pt = `prompt ${name} ${treeFull}`;
      const ot = `REVIEWED_TREE: ${treeFull}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\nRecommendation: ship\n`;
      fs.writeFileSync(pf, pt); fs.writeFileSync(of, ot);
      return { pf, pSha: shaOf(pt), of, oSha: shaOf(ot) };
    };
    const mkEvents = (reader: string, role: string, pass: string, treeFull: string, dir: string, io: { pf: string; pSha: string; of: string; oSha: string }, extraRender?: any, extraOut?: any) => [
      { event: 'rendered', reader, role, pass, tree: treeFull, file: io.pf, sha256: io.pSha, diff_base: baseSha, ...(extraRender ?? {}) },
      { event: 'sent', reader, pass, sha256: io.pSha },
      { event: 'output', reader, pass, tree: treeFull, reported_tree: treeFull, tree_ok: true, file: io.of, sha256: io.oSha, review: true, ids: [], merged: path.join(dir, 'merged.jsonl'), ...(extraOut ?? {}) },
    ];
    const goodOutside = { provider: 'anthropic', model: 'anthropic/claude-opus-5-5', family: 'anthropic', native_model: 'google/gemini-4-neon', native_family: 'google' };
    const mkRow = (pass: number, commit: string, tree: string, clean: boolean, extra?: any) => ({
      skill: 'review', via: 'ship', pass, review_scope: 'all', completed: true, converged: clean, status: clean ? 'clean' : 'issues_found',
      commit_full: commit, tree, wtree: tree, timestamp: `2026-12-17T00:0${pass}:00Z`,
      review_binding: { state: 'verified', started_at: `2026-12-17T00:0${pass}:00Z`, start_wtree: tree, end_wtree: tree },
      findings: [], ...(extra ?? {}),
    });
    const mkStages = (readers: string[]) => ({
      review_complete: true, workdir_clean: true, tree: t2, incomplete: [], stale: [],
      bound: readers.map(r => ({ reader: r, stage: 'specialists', role: r, lane: 'functional', mandatory: true, status: 'bound', tree: t2 })),
    }) as any;
    const p1Blockers = [{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/a.ts:1' }];
    const basePasses = [{ name: 'p1', started: 1000, fixCheck: false }, { name: 'p2', started: 2000, fixCheck: false }];
    const runCase = (p1L: string, p2L: string, rows: any[], stages: any, blockers = p1Blockers) =>
      computeExactHeadClearedPasses({ workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot, files: [p1L, p2L], rows, ledgers: [blockers, []], ledgerPasses: basePasses, runStages: stages });

    // 1. Mixed specialist-batched + standalone specialist/security with narrower exclude refuses clearing
    const p1Dir = path.join(runRoot, 'p1'), p2Dir = path.join(runRoot, 'p2');
    const p1Sb = mkPromptOut(p1Dir, 'sb', t1Full), p2Sb = mkPromptOut(p2Dir, 'sb', t2Full), p2Sec = mkPromptOut(p2Dir, 'sec', t2Full);
    const p1Base = writeFixturePass('p1', t1Full,
      [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', checklists: ['security', 'testing'], diff_base: baseSha }],
      mkEvents('specialist-batched', 'specialist-batched', 'p1', t1Full, p1Dir, p1Sb), []);
    const p2NarrowSec = writeFixturePass('p2', t2Full, [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', checklists: ['testing'], diff_base: baseSha },
      { reader: 'specialist/security', role: 'specialist', name: 'security', stage: 'specialists', state: 'collected', exclude: "-- '.' ':(exclude)src/a.ts'", diff_base: baseSha },
    ], [
      ...mkEvents('specialist-batched', 'specialist-batched', 'p2', t2Full, p2Dir, p2Sb),
      ...mkEvents('specialist/security', 'specialist', 'p2', t2Full, p2Dir, p2Sec),
    ], []);
    expect([...runCase(p1Base.ledger, p2NarrowSec.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)], mkStages(['specialist-batched', 'specialist/security'])).clearedPassNumbers]).toEqual([]);

    // Positive control: full-profile split into specialist-batched(['testing']) + full-profile specialist/security (no exclude) clears; light-reliability specialist/security refuses
    const p2FullSplit = writeFixturePass('p2', t2Full, [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', checklists: ['testing'], diff_base: baseSha },
      { reader: 'specialist/security', role: 'specialist', name: 'security', stage: 'specialists', state: 'collected', diff_base: baseSha },
    ], [
      ...mkEvents('specialist-batched', 'specialist-batched', 'p2', t2Full, p2Dir, p2Sb),
      ...mkEvents('specialist/security', 'specialist', 'p2', t2Full, p2Dir, p2Sec),
    ], []);
    expect([...runCase(p1Base.ledger, p2FullSplit.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)], mkStages(['specialist-batched', 'specialist/security'])).clearedPassNumbers]).toEqual([1]);
    const p2LightSec = writeFixturePass('p2', t2Full, [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', checklists: ['testing'], diff_base: baseSha },
      { reader: 'specialist/security', role: 'specialist', name: 'security', stage: 'specialists', state: 'collected', brief_profile: 'light-reliability', diff_base: baseSha },
    ], [
      ...mkEvents('specialist-batched', 'specialist-batched', 'p2', t2Full, p2Dir, p2Sb),
      ...mkEvents('specialist/security', 'specialist', 'p2', t2Full, p2Dir, p2Sec, { brief_profile: 'light-reliability' }),
    ], []);
    expect([...runCase(p1Base.ledger, p2LightSec.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)], mkStages(['specialist-batched', 'specialist/security'])).clearedPassNumbers]).toEqual([]);

    // cross-cutting checklist in p1 specialist-batched clears when p2 runs standalone red-team
    const p1Cc = writeFixturePass('p1', t1Full,
      [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', checklists: ['cross-cutting'], diff_base: baseSha }],
      mkEvents('specialist-batched', 'specialist-batched', 'p1', t1Full, p1Dir, p1Sb), []);
    const p2Rt = mkPromptOut(p2Dir, 'rt', t2Full);
    const p2StandaloneRt = writeFixturePass('p2', t2Full,
      [{ reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'collected', diff_base: baseSha }],
      mkEvents('red-team', 'red-team', 'p2', t2Full, p2Dir, p2Rt), []);
    expect([...runCase(p1Cc.ledger, p2StandaloneRt.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)], mkStages(['red-team'])).clearedPassNumbers]).toEqual([1]);

    // 2. Unmanifested prior-pass non-audit ledger reader fails closed
    const p1Unman = writeFixturePass('p1', t1Full,
      [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', checklists: ['testing'], diff_base: baseSha }],
      [...mkEvents('specialist-batched', 'specialist-batched', 'p1', t1Full, p1Dir, p1Sb), ...mkEvents('specialist/security', 'specialist', 'p1', t1Full, p1Dir, p1Sb)], []);
    expect([...runCase(p1Unman.ledger, p2FullSplit.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)], mkStages(['specialist-batched', 'specialist/security'])).clearedPassNumbers]).toEqual([]);

    // 3. Outside-voice model-to-family spoofing and missing model fail closed via unprovenCoverage()
    const p1OvIo = mkPromptOut(p1Dir, 'ov', t1Full), p2OvIo = mkPromptOut(p2Dir, 'ov', t2Full);
    const p1Ov = writeFixturePass('p1', t1Full,
      [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha }],
      mkEvents('outside-voice', 'outside-voice', 'p1', t1Full, p1Dir, p1OvIo, undefined, { outside: goodOutside }), []);
    for (const badOutside of [
      { provider: 'anthropic', model: 'google/gemini-4-neon', family: 'claude', native_family: 'google' },
      { provider: 'anthropic', family: 'anthropic', native_family: 'google' },
      { provider: 'anthropic', model: 'anthropic/claude-opus-5-5', family: 'anthropic', native_model: 'anthropic/claude-opus-5-5', native_family: 'google' },
    ]) {
      const p2BadOv = writeFixturePass('p2', t2Full,
        [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha }],
        mkEvents('outside-voice', 'outside-voice', 'p2', t2Full, p2Dir, p2OvIo, undefined, { outside: badOutside }), []);
      expect([...runCase(p1Ov.ledger, p2BadOv.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)], mkStages(['outside-voice'])).clearedPassNumbers]).toEqual([]);
    }

    // 4. Open sibling row on dirty expectedTree AND intervening open sibling between duplicate clean Pass 2 rows fail closed
    const p2GoodOv = writeFixturePass('p2', t2Full,
      [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha }],
      mkEvents('outside-voice', 'outside-voice', 'p2', t2Full, p2Dir, p2OvIo, undefined, { outside: goodOutside }), []);
    const p1Changed = mkRow(1, c1, t1, false, { review_binding: { state: 'changed', started_at: '2026-12-17T00:01:00Z', start_wtree: t1, end_wtree: t2 } });
    const dirtyT2Adv = {
      skill: 'adversarial-review', via: 'ship', pass: 1, status: 'issues_found', critical: 1,
      commit_full: c1, tree: t1, wtree: t2, timestamp: '2026-12-17T00:01:30Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:01:30Z', start_wtree: t2, end_wtree: t2 },
      findings: [{ severity: 'CRITICAL', blocking: true, path: 'src/a.ts', line: 1 }],
    };
    const p2CleanEarly = mkRow(2, c2, t2, true, { timestamp: '2026-12-17T00:05:00Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:05:00Z', start_wtree: t2, end_wtree: t2 } });
    const p2CleanLate = mkRow(2, c2, t2, true, { timestamp: '2026-12-17T00:10:00Z', review_binding: { state: 'verified', started_at: '2026-12-17T00:10:00Z', start_wtree: t2, end_wtree: t2 } });
    expect([...runCase(p1Ov.ledger, p2GoodOv.ledger, [p1Changed, dirtyT2Adv, p2CleanEarly], mkStages(['outside-voice'])).clearedPassNumbers]).toEqual([]);
    // voicesRowMatchesParentReview must NOT attribute dirty T2 adversarial-review onto cleared changed Pass 1 via sameEnd
    expect(summarizeReviewLoop([p1Changed, dirtyT2Adv, p2CleanEarly], SINCE, [], [], [], { clearedPassNumbers: new Set([1]) }).unrecorded).toBe(1);
    // Open codex-review / review-fix-check at 00:06 between duplicate clean Pass 2 rows at 00:05 and 00:10 fails closed
    const midFixCheck = {
      skill: 'review-fix-check', via: 'ship', status: 'issues_found', critical: 1,
      commit_full: c1, tree: t1, timestamp: '2026-12-17T00:06:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:06:00Z', start_wtree: t1, end_wtree: t1 },
      findings: [{ severity: 'CRITICAL', blocking: true, path: 'src/a.ts', line: 1 }],
    };
    expect([...runCase(p1Ov.ledger, p2GoodOv.ledger, [mkRow(1, c1, t1, false), p2CleanEarly, midFixCheck, p2CleanLate], mkStages(['outside-voice'])).clearedPassNumbers]).toEqual([]);

    // 5. coversWholePrRow rejections (scoped, fix_base, non-ancestor range_base), targeted class downgrade, audit/* output/tree verification, and slash-id frozen defer
    expect([...runCase(p1Ov.ledger, p2GoodOv.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true, { scope: 'scoped' })], mkStages(['outside-voice'])).clearedPassNumbers]).toEqual([]);
    expect([...runCase(p1Ov.ledger, p2GoodOv.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true, { fix_base: c1 })], mkStages(['outside-voice'])).clearedPassNumbers]).toEqual([]);
    expect([...runCase(p1Ov.ledger, p2GoodOv.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true, { range_base: 'f'.repeat(40) })], mkStages(['outside-voice'])).clearedPassNumbers]).toEqual([]);

    // audit/docs collected without output OR with wrong REVIEWED_TREE fails closed; matching REVIEWED_TREE passes
    const auditOutBad = path.join(p2Dir, 'audit-docs-bad.txt');
    const auditOutGood = path.join(p2Dir, 'audit-docs-good.txt');
    fs.writeFileSync(auditOutBad, `REVIEWED_TREE: ${t1Full}\nOK\n`);
    fs.writeFileSync(auditOutGood, `REVIEWED_TREE: ${t2Full}\nOK\n`);
    const p1Audit = writeFixturePass('p1', t1Full, [
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha },
      { reader: 'audit/docs', role: 'audit', stage: 'audit', state: 'collected', prompt_file: 'audit.md', tree: t1Full },
    ], mkEvents('outside-voice', 'outside-voice', 'p1', t1Full, p1Dir, p1OvIo, undefined, { outside: goodOutside }), []);
    const p2AuditNoOut = writeFixturePass('p2', t2Full, [
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha },
      { reader: 'audit/docs', role: 'audit', stage: 'audit', state: 'collected', prompt_file: 'audit.md', tree: t2Full },
    ], mkEvents('outside-voice', 'outside-voice', 'p2', t2Full, p2Dir, p2OvIo, undefined, { outside: goodOutside }), []);
    expect([...runCase(p1Audit.ledger, p2AuditNoOut.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)], mkStages(['outside-voice'])).clearedPassNumbers]).toEqual([]);
    const p2AuditBadTree = writeFixturePass('p2', t2Full, [
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha },
      { reader: 'audit/docs', role: 'audit', stage: 'audit', state: 'collected', prompt_file: 'audit.md', tree: t2Full, output: auditOutBad },
    ], mkEvents('outside-voice', 'outside-voice', 'p2', t2Full, p2Dir, p2OvIo, undefined, { outside: goodOutside }), []);
    expect([...runCase(p1Audit.ledger, p2AuditBadTree.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)], mkStages(['outside-voice'])).clearedPassNumbers]).toEqual([]);
    const p2AuditGood = writeFixturePass('p2', t2Full, [
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha },
      { reader: 'audit/docs', role: 'audit', stage: 'audit', state: 'collected', prompt_file: 'audit.md', tree: t2Full, output: auditOutGood },
    ], mkEvents('outside-voice', 'outside-voice', 'p2', t2Full, p2Dir, p2OvIo, undefined, { outside: goodOutside }), []);
    expect([...runCase(p1Audit.ledger, p2AuditGood.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)], mkStages(['outside-voice'])).clearedPassNumbers]).toEqual([1]);

    // Targeted class downgrade (p1 had ['ci'], p2 dropped it) fails closed
    const p1Tgt = writeFixturePass('p1', t1Full,
      [{ reader: 'targeted', role: 'targeted', stage: 'specialists', state: 'collected', classes: ['ci'], diff_base: baseSha }],
      mkEvents('targeted', 'targeted', 'p1', t1Full, p1Dir, p1Sb, { classes: ['ci'] }), []);
    const p2TgtDrop = writeFixturePass('p2', t2Full,
      [{ reader: 'targeted', role: 'targeted', stage: 'specialists', state: 'collected', classes: [], diff_base: baseSha }],
      mkEvents('targeted', 'targeted', 'p2', t2Full, p2Dir, p2Sb, { classes: [] }), []);
    expect([...runCase(p1Tgt.ledger, p2TgtDrop.ledger, [mkRow(1, c1, t1, false), mkRow(2, c2, t2, true)], mkStages(['targeted'])).clearedPassNumbers]).toEqual([]);

    // Frozen outside-defer matching with bare reader id containing '/' (specialist/security#2) clears cleanly
    const p1Slash = writeFixturePass('p1', t1Full,
      [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha }],
      mkEvents('outside-voice', 'outside-voice', 'p1', t1Full, p1Dir, p1OvIo, undefined, { outside: goodOutside }),
      [{ id: 'specialist/security#2', severity: 'CRITICAL', path: 'src/outside.ts', line: 1, status: 'open' }]);
    const p1FrozenSlash = mkRow(1, c1, t1, false, {
      review_scope: 'frozen',
      findings: [{ ledger_id: 'p1/specialist/security#2', locus: 'outside', scope: 'defer', blocking: true, action: 'deferred', path: 'src/outside.ts', line: 1 }],
    });
    const p2GoodOvAgain = writeFixturePass('p2', t2Full,
      [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', diff_base: baseSha }],
      mkEvents('outside-voice', 'outside-voice', 'p2', t2Full, p2Dir, p2OvIo, undefined, { outside: goodOutside }), []);
    const p2Frozen = mkRow(2, c2, t2, true, { review_scope: 'frozen' });
    expect([...runCase(p1Slash.ledger, p2GoodOvAgain.ledger, [p1FrozenSlash, p2Frozen], mkStages(['outside-voice']), [
      { id: 'outside-voice#1', key: 'p1/outside-voice#1', locus: 'src/a.ts:1' },
      { id: 'specialist/security#2', key: 'p1/specialist/security#2', locus: 'src/outside.ts:1' },
    ]).clearedPassNumbers]).toEqual([1]);

    // 6. Direct bin/gstack-review-read test: verifies semantic finding dispositions are preserved while forged approval IDs are stripped
    if (process.platform !== 'win32') {
      const fakeHome = path.join(baseDir, 'gstack-home');
      const slugRes = spawnSync(path.resolve('bin/gstack-slug'), ['--get', 'SLUG'], {
        cwd: work, encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, GSTACK_HOME: fakeHome, GSTACK_STATE_ROOT: fakeHome },
      });
      expect(slugRes.status, slugRes.stderr).toBe(0);
      const slug = slugRes.stdout.trim();
      const projDir = path.join(fakeHome, 'projects', slug);
      fs.mkdirSync(projDir, { recursive: true });
      const revLog = path.join(projDir, 'feat-reviews.jsonl');
      fs.writeFileSync(revLog, JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c2, tree: t2, wtree: t2, timestamp: '2026-12-17T00:02:00Z',
        findings: [
          { severity: 'LOW', blocking: false, gate: false, disposition: 'reopened' },
          { severity: 'CRITICAL', gate: '', gate_id: null, disposition: 'open' },
          { severity: 'LOW', blocking: false, gate: false, disposition: 'a-1234567890ab' },
          { severity: 'CRITICAL', gate: 'G-1', disposition: 'open' },
          { severity: 'CRITICAL', gate: 'G-1', disposition: 'reopened' },
          { severity: 'CRITICAL', gate: 'G-1', disposition: 'a-9999999999ab' },
        ],
      }) + '\n');
      const rr = spawnSync('bash', [path.resolve('bin/gstack-review-read'), '--json'], {
        cwd: work, encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, GSTACK_HOME: fakeHome, GSTACK_STATE_ROOT: fakeHome },
      });
      expect(rr.status, rr.stderr).toBe(0);
      const jsonLine = rr.stdout.split('\n').find(l => l.trim().startsWith('{'));
      expect(jsonLine, rr.stdout).toBeDefined();
      const parsed = JSON.parse(jsonLine!);
      // gstack-review-read strips forged approval-id dispositions while preserving semantic open/reopened dispositions
      expect(parsed.findings[0].disposition).toBe('reopened');
      expect(parsed.findings[1].disposition).toBe('open');
      expect(parsed.findings[2].disposition).toBeUndefined();
      expect(parsed.findings[3].disposition).toBe('open');
      expect(parsed.findings[4].disposition).toBe('reopened');
      expect(parsed.findings[5].disposition).toBeUndefined();
    }
  }, 30_000);

  test('p4 hardening: anonKey category/gate-blocking isolation, anon open reopen, gate_id-only fix-check guard, deferred-outside id/pathless guards, chmod-only patch-id, strictPass, action=open, scope allowlist, and canonical SKILL.md code classification', () => {
    // 1a. Anonymous findings with distinct categories (?:line:category) never collapse onto '?::'
    const anonCatSummary = summarizeReviewLoop(
      [
        {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
          commit_full: 'a'.repeat(40), tree: '1'.repeat(40), timestamp: '2026-12-17T00:01:00Z',
          findings: [
            { line: 12, category: 'security', severity: 'CRITICAL', blocking: true, action: 'fixed' },
            { line: 12, category: 'correctness', severity: 'CRITICAL', blocking: true },
          ],
        },
      ],
      '2026-12-17T00:00:00Z',
    );
    expect(anonCatSummary.blocking_found).toBe(2);
    expect(anonCatSummary.fixed).toBe(1);
    expect(anonCatSummary.unrecorded).toBe(1);

    // 1b. Anonymous non-blocking note never collides with anonymous blocking gate finding, and gate findings block even with blocking:false
    const anonGateSummary = summarizeReviewLoop(
      [
        {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
          commit_full: 'a'.repeat(40), tree: '1'.repeat(40), timestamp: '2026-12-17T00:01:00Z',
          findings: [
            { severity: 'LOW', blocking: false, action: 'noted' },
            { severity: 'CRITICAL', blocking: true, gate: 'G-1' },
          ],
        },
      ],
      '2026-12-17T00:00:00Z',
    );
    expect(anonGateSummary.blocking_found).toBe(1);
    expect(anonGateSummary.noted).toBe(1);
    expect(anonGateSummary.unrecorded).toBe(1);
    const gateNonBlockingFloor = summarizeReviewLoop(
      [
        {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
          commit_full: 'a'.repeat(40), tree: '1'.repeat(40), timestamp: '2026-12-17T00:01:00Z',
          findings: [{ severity: 'LOW', blocking: false, gate: 'G-1', action: 'noted' }],
        },
      ],
      '2026-12-17T00:00:00Z',
    );
    expect(gateNonBlockingFloor.blocking_found).toBe(1);
    expect(gateNonBlockingFloor.open?.length).toBe(1);

    // 1c. Anonymous finding closed then explicitly re-logged with status:'open' reopens cleanly
    const anonReopenSummary = summarizeReviewLoop(
      [
        {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
          commit_full: 'a'.repeat(40), tree: '1'.repeat(40), timestamp: '2026-12-17T00:01:00Z',
          findings: [{ line: 20, category: 'auth', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
        },
        {
          skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: false,
          commit_full: 'b'.repeat(40), tree: '2'.repeat(40), timestamp: '2026-12-17T00:02:00Z',
          findings: [{ line: 20, category: 'auth', severity: 'CRITICAL', blocking: true, status: 'open' }],
        },
      ],
      '2026-12-17T00:00:00Z',
    );
    expect(anonReopenSummary.unrecorded).toBe(1);
    expect(anonReopenSummary.open?.length).toBe(1);

    // 2. gate_id-only finding (without gate field) is NOT auto-cleared by a later fix-check pass
    const gateIdFixCheck = summarizeReviewLoop(
      [
        {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
          commit_full: 'a'.repeat(40), tree: '1'.repeat(40), timestamp: '2026-12-17T00:01:00Z',
          findings: [{ ledger_id: 'p1/red-team#1', gate_id: 'G-9', severity: 'CRITICAL', blocking: true }],
        },
      ],
      '2026-12-17T00:00:00Z',
      [[{ id: 'red-team#1', key: 'p1/red-team#1', locus: 'app.ts:1' }]],
      [
        { name: 'p1', started: Date.parse('2026-12-17T00:01:00Z'), fixCheck: false, judged: true, ids: ['p1/red-team#1'] },
        { name: 'fix-check', started: Date.parse('2026-12-17T00:02:00Z'), fixCheck: true, judged: true, ids: [] },
      ],
    );
    expect(gateIdFixCheck.unrecorded).toBe(1);
    expect(gateIdFixCheck.fixed).toBe(0);

    // Setup git repo for exact-head clearing & net-PR patch-id checks (3, 4, 5a-5e)
    const baseDir = mkTmp('p4-hardening-');
    const work = path.join(baseDir, 'repo');
    fs.mkdirSync(work, { recursive: true });
    const git = (...a: string[]) => {
      const r = spawnSync('git', a, { cwd: work, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test User');
    fs.mkdirSync(path.join(work, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(work, 'app.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(work, 'other.ts'), 'export const o = 1;\n');
    fs.writeFileSync(path.join(work, 'SKILL.md'), '# Skill\noriginal\n');
    fs.writeFileSync(path.join(work, 'docs/guide.md'), '# Guide\noriginal\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const baseSha1 = git('rev-parse', 'HEAD');

    git('checkout', '-b', 'feat');
    fs.writeFileSync(path.join(work, 'app.ts'), 'export const x = 2;\n');
    fs.writeFileSync(path.join(work, 'docs/guide.md'), '# Guide\nv1\n');
    git('add', '.');
    git('commit', '-m', 'feat v1');
    const c1 = git('rev-parse', 'HEAD');
    const t1 = git('rev-parse', 'HEAD^{tree}');

    // 5a. Base moves + chmod-only change on app.ts across merge must NOT pass net-PR change check
    git('checkout', 'main');
    fs.writeFileSync(path.join(work, 'main-only.ts'), 'export const m = 1;\n');
    git('add', '.');
    git('commit', '-m', 'main advance');
    const baseSha2 = git('rev-parse', 'HEAD');
    git('checkout', 'feat');
    git('merge', '--no-edit', 'main');
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(work, 'app.ts'), 0o755);
      git('add', 'app.ts');
      git('commit', '-m', 'chmod only');
      const cChmod = git('rev-parse', 'HEAD');
      const tChmod = git('rev-parse', 'HEAD^{tree}');
      expect(hasRealCodeChangeSincePriorPass({
        workdir: work, baseRef: 'main', priorCommit: c1, expectedHead: cChmod, expectedTree: tChmod,
        priorTrees: new Set([t1]), priorBlockers: [{ id: 'red-team#1', key: 'p1/red-team#1', locus: 'app.ts:1' }],
        latestManifests: [],
      })).toBe(false);
    }

    // 5e. Canonical classifyPath treats SKILL.md as code (not docs), while docs/guide.md stays docs
    fs.writeFileSync(path.join(work, 'docs/guide.md'), '# Guide\nv2\n');
    git('add', 'docs/guide.md');
    git('commit', '-m', 'docs only edit');
    const cDocs = git('rev-parse', 'HEAD');
    const tDocs = git('rev-parse', 'HEAD^{tree}');
    // Pathless deferred-outside blocker MUST still require a real non-doc code change (3b)
    expect(hasRealCodeChangeSincePriorPass({
      workdir: work, baseRef: 'main', priorCommit: c1, expectedHead: cDocs, expectedTree: tDocs,
      priorTrees: new Set([t1]),
      priorBlockers: [{ id: 'outside#1', key: 'p1/outside#1', locus: null }],
      deferredOutsideIds: new Set(['p1/outside#1']),
      latestManifests: [],
    })).toBe(false);

    fs.writeFileSync(path.join(work, 'SKILL.md'), '# Skill\nupdated behavior\n');
    git('add', 'SKILL.md');
    git('commit', '-m', 'skill prompt fix');
    const cSkill = git('rev-parse', 'HEAD');
    const tSkill = git('rev-parse', 'HEAD^{tree}');
    expect(hasRealCodeChangeSincePriorPass({
      workdir: work, baseRef: 'main', priorCommit: c1, expectedHead: cSkill, expectedTree: tSkill,
      priorTrees: new Set([t1]),
      priorBlockers: [{ id: 'red-team#1', key: 'p1/red-team#1', locus: null }],
      latestManifests: [],
    })).toBe(true);

    // Helper for clean pass-2 setup on cDocs (with reviewedTree) or cSkill (HEAD)
    const mkRun = (name: string, opts: {
      priorRow: Record<string, any>;
      priorJudged: Array<Record<string, any>>;
      priorLedgers: Array<{ id: string; key?: string; locus: string | null }>;
      latestHead: string;
      latestTree: string;
      reviewedTree?: string;
      latestJudged?: Array<Record<string, any>>;
      latestRowPatch?: Record<string, any>;
      extraRows?: Array<Record<string, any>>;
    }) => {
      const runDir = path.join(baseDir, name);
      const mkPass = (passName: string, tree: string, diffBase: string, judgedRows: Array<Record<string, any>>, blkIds: string[]) => {
        const dir = path.join(runDir, passName);
        fs.mkdirSync(dir, { recursive: true });
        const brief = path.join(dir, 'rt.md');
        fs.writeFileSync(brief, `brief-${passName}`);
        const briefSha = promptHash(`brief-${passName}`);
        const out = path.join(dir, 'rt.txt');
        const outText = `REVIEWED_TREE: ${tree} ${work}\nREVIEW_VERDICT: blocking=${blkIds.length}\n\n${blkIds.length ? '[CRITICAL] issue\n' : 'NO FINDINGS\nRecommendation: ship\n'}`;
        fs.writeFileSync(out, outText);
        const outSha = promptHash(outText);
        const merged = path.join(dir, 'merged.jsonl');
        const mergedText = blkIds.map(id => JSON.stringify({ id, reader: 'red-team', label: 'CRITICAL', raw: '[CRITICAL] issue', output_sha256: outSha })).join('\n') + (blkIds.length ? '\n' : '');
        fs.writeFileSync(merged, mergedText);
        const judged = path.join(dir, 'judged.jsonl');
        const judgedText = judgedRows.map(x => JSON.stringify(x)).join('\n') + (judgedRows.length ? '\n' : '');
        fs.writeFileSync(judged, judgedText);
        const judgedSha = promptHash(judgedText);
        const ledger = path.join(dir, 'review-ledger.jsonl');
        const treeFull = `${tree} ${work}`;
        const events = [
          { event: 'rendered', reader: 'red-team', role: 'red-team', pass: passName, tree: treeFull, file: brief, sha256: briefSha, diff_base: diffBase },
          { event: 'sent', reader: 'red-team', pass: passName, sha256: briefSha },
          { event: 'output', reader: 'red-team', pass: passName, tree: treeFull, reported_tree: treeFull, tree_ok: true, file: out, sha256: outSha, review: true, ids: blkIds, merged },
          { event: 'judge', ok: true, judged, judged_sha256: judgedSha, merged, merged_ids: blkIds },
        ];
        fs.writeFileSync(ledger, events.map(e => JSON.stringify(e)).join('\n') + '\n');
        fs.writeFileSync(path.join(dir, 'pass-manifest.json'), JSON.stringify({
          version: 1, pass: passName, base: 'main', diff_base: diffBase, out: dir, ledger, merged, next: 'full',
          readers: [{ reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'collected', diff_base: diffBase }],
        }));
        return { ledger, judged, judgedSha: crypto.createHash('sha256').update(Buffer.from(judgedText, 'utf8')).digest('hex') };
      };
      const p1 = mkPass('p1', t1, baseSha1, opts.priorJudged, opts.priorLedgers.map(b => b.id));
      const p2 = mkPass('p2', opts.latestTree, baseSha2, opts.latestJudged ?? [], []);
      const p1Row = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false, status: 'issues_found',
        commit_full: c1, tree: t1, wtree: t1, timestamp: '2026-12-17T00:01:00Z',
        review_binding: { state: 'verified', started_at: '2026-12-17T00:01:00Z', start_wtree: t1, end_wtree: t1 },
        status_source: 'derived', findings_file: p1.judged, findings_from: p1.judged, findings_sha256: p1.judgedSha,
        ...opts.priorRow,
      };
      const p2Row = {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true, status: 'clean',
        commit_full: opts.latestHead, tree: opts.latestTree, wtree: opts.latestTree, timestamp: '2026-12-17T00:02:00Z',
        review_binding: { state: 'verified', started_at: '2026-12-17T00:02:00Z', start_wtree: opts.latestTree, end_wtree: opts.latestTree },
        status_source: 'derived', findings_file: p2.judged, findings_from: p2.judged, findings_sha256: p2.judgedSha, findings: [],
        ...(opts.latestRowPatch ?? {}),
      };
      const stages = {
        review_complete: true, workdir_clean: true, tree: opts.latestTree, incomplete: [], stale: [],
        bound: [{ reader: 'red-team', stage: 'red-team', role: 'red-team', lane: 'security', mandatory: true, status: 'bound', tree: opts.latestTree }],
      } as any;
      return computeExactHeadClearedPasses({
        workdir: work, head: cSkill, base: 'main', since: '2026-12-17T00:00:00Z', run: runDir,
        ...(opts.reviewedTree ? { reviewedTree: opts.reviewedTree } : {}),
        files: [p1.ledger, p2.ledger],
        rows: [p1Row, ...(opts.extraRows ?? []), p2Row],
        ledgers: [opts.priorLedgers, []],
        ledgerPasses: [
          { name: 'p1', started: Date.parse('2026-12-17T00:01:00Z'), fixCheck: false, judged: true, ids: opts.priorLedgers.map(b => b.key ?? b.id) },
          { name: 'p2', started: Date.parse('2026-12-17T00:02:00Z'), fixCheck: false, judged: true, ids: [] },
        ],
        runStages: stages,
      });
    };

    // 4. Docs-only hydrated derived priorRow (p1 blocker on docs/guide.md, raw judged.jsonl without file field) clears when docs/guide.md is edited (no phantom pathless blocker!)
    const docsHydratedRes = mkRun('run-docs-hydrated', {
      priorRow: {
        findings: [{ id: 'red-team#1', severity: 'CRITICAL', blocking: true, status: 'open' }],
      },
      priorJudged: [{ id: 'red-team#1', severity: 'CRITICAL', blocking: true, status: 'open' }],
      priorLedgers: [{ id: 'red-team#1', key: 'p1/red-team#1', locus: 'docs/guide.md:1' }],
      latestHead: cDocs,
      latestTree: tDocs,
      reviewedTree: tDocs,
    });
    expect([...docsHydratedRes.clearedPassNumbers]).toEqual([1]);
    expect(docsHydratedRes.clearedFileIndices.has(0)).toBe(true);

    // Passing control on cSkill so each negative control below proves a single isolated rejection
    const skillBaseRes = mkRun('run-skill-control', {
      priorRow: {},
      priorJudged: [{ id: 'red-team#1', severity: 'CRITICAL', blocking: true, file: 'SKILL.md' }],
      priorLedgers: [{ id: 'red-team#1', key: 'p1/red-team#1', locus: 'SKILL.md:1' }],
      latestHead: cSkill,
      latestTree: tSkill,
    });
    expect([...skillBaseRes.clearedPassNumbers]).toEqual([1]);

    // 3a. Deferred outside finding sharing bare f.id with a real in-diff blocker on another file does NOT suppress that blocker
    const sharedIdRes = mkRun('run-shared-id-defout', {
      priorRow: {
        findings: [
          { id: 'shared-1', ledger_id: 'p1/outside#1', severity: 'CRITICAL', blocking: false, action: 'deferred', locus: 'outside', scope: 'defer', file: 'other.ts' },
          { id: 'shared-1', ledger_id: 'p1/red-team#1', severity: 'CRITICAL', blocking: true, file: 'app.ts' },
        ],
      },
      priorJudged: [
        { id: 'outside#1', severity: 'CRITICAL', blocking: false, action: 'deferred', locus: 'outside', scope: 'defer', file: 'other.ts' },
        { id: 'red-team#1', severity: 'CRITICAL', blocking: true, file: 'app.ts' },
      ],
      priorLedgers: [{ id: 'red-team#1', key: 'p1/red-team#1', locus: 'app.ts:1' }],
      latestHead: cSkill,
      latestTree: tSkill,
    });
    expect(sharedIdRes.clearedPassNumbers.size).toBe(0);

    // 5b. Fractional pass number (pass: 1.5) in in-run review rows fails closed
    const fracPassRes = mkRun('run-frac-pass', {
      priorRow: {},
      priorJudged: [{ id: 'red-team#1', severity: 'CRITICAL', blocking: true, file: 'SKILL.md' }],
      priorLedgers: [{ id: 'red-team#1', key: 'p1/red-team#1', locus: 'SKILL.md:1' }],
      latestHead: cSkill,
      latestTree: tSkill,
      extraRows: [{ skill: 'review', via: 'ship', pass: 1.5, review_scope: 'frozen', completed: true, commit_full: c1, tree: t1, timestamp: '2026-12-17T00:01:30Z' }],
    });
    expect(fracPassRes.clearedPassNumbers.size).toBe(0);

    // 5c. Latest findings file with action: 'open' on a non-blocking row fails closed
    const actionOpenRes = mkRun('run-action-open', {
      priorRow: {},
      priorJudged: [{ id: 'red-team#1', severity: 'CRITICAL', blocking: true, file: 'SKILL.md' }],
      priorLedgers: [{ id: 'red-team#1', key: 'p1/red-team#1', locus: 'SKILL.md:1' }],
      latestHead: cSkill,
      latestTree: tSkill,
      latestJudged: [{ id: 'red-team#1', severity: 'LOW', blocking: false, action: 'open' }],
    });
    expect(actionOpenRes.clearedPassNumbers.size).toBe(0);

    // 5d. coversWholePrRow rejects unknown scope ('partial') and non-null non-string fix_base (123)
    const partialScopeRes = mkRun('run-partial-scope', {
      priorRow: {},
      priorJudged: [{ id: 'red-team#1', severity: 'CRITICAL', blocking: true, file: 'SKILL.md' }],
      priorLedgers: [{ id: 'red-team#1', key: 'p1/red-team#1', locus: 'SKILL.md:1' }],
      latestHead: cSkill,
      latestTree: tSkill,
      latestRowPatch: { scope: 'partial' },
    });
    expect(partialScopeRes.clearedPassNumbers.size).toBe(0);

    const nonStringFixBaseRes = mkRun('run-fix-base-num', {
      priorRow: {},
      priorJudged: [{ id: 'red-team#1', severity: 'CRITICAL', blocking: true, file: 'SKILL.md' }],
      priorLedgers: [{ id: 'red-team#1', key: 'p1/red-team#1', locus: 'SKILL.md:1' }],
      latestHead: cSkill,
      latestTree: tSkill,
      latestRowPatch: { fix_base: 123 },
    });
    expect(nonStringFixBaseRes.clearedPassNumbers.size).toBe(0);
  }, 30_000);

  test('p5 hardening: same-row anonymous disambiguation across shared category, pathless gates, hydrated rows, and FindingRow file+line without double-counting cloned rows', () => {
    const tmp = mkTmp('p5-anon-');
    const jf = path.join(tmp, 'judged.jsonl');
    fs.writeFileSync(jf, '');
    const t = '1'.repeat(40);
    const c = 'a'.repeat(40);

    // 1. Same-row shared non-empty category: open (and unrecorded) then fixed keeps open/unrecorded blocker
    const catSameRow = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c, tree: t, timestamp: '2026-12-17T00:01:00Z',
        findings: [
          { category: 'security', severity: 'CRITICAL', blocking: true, action: 'open' },
          { category: 'security', severity: 'CRITICAL', blocking: true },
          { category: 'security', severity: 'CRITICAL', blocking: true, action: 'fixed' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(catSameRow.blocking_found).toBe(3);
    expect(catSameRow.fixed).toBe(1);
    expect(catSameRow.unrecorded).toBe(1);
    expect(catSameRow.open?.length).toBe(1);

    // 2. Same-row pathless gate-integrity: open then fixed keeps open blocker
    const gateSameRow = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c, tree: t, timestamp: '2026-12-17T00:01:00Z',
        findings: [
          { category: 'gate-integrity', severity: 'CRITICAL', blocking: true, action: 'open' },
          { category: 'gate-integrity', severity: 'CRITICAL', blocking: true, action: 'fixed' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(gateSameRow.blocking_found).toBe(2);
    expect(gateSameRow.fixed).toBe(1);
    expect(gateSameRow.open?.length).toBe(1);

    // 3. Hydrated derived judged.jsonl pathless open then fixed keeps open blocker, AND cloned adversarial-review row does not double-count
    const hydSameRow = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c, tree: t, wtree: t, timestamp: '2026-12-17T00:01:00Z',
        status_source: 'derived', findings_file: jf, findings_from: jf,
        findings: [
          { severity: 'CRITICAL', blocking: true, action: 'open' },
          { severity: 'CRITICAL', blocking: true, action: 'fixed' },
        ],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c, tree: t, wtree: t, timestamp: '2026-12-17T00:01:05Z',
        findings_from: `the pass 1 review row (${jf})`,
        findings: [
          { severity: 'CRITICAL', blocking: true, action: 'open' },
          { severity: 'CRITICAL', blocking: true, action: 'fixed' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(hydSameRow.blocking_found).toBe(2);
    expect(hydSameRow.fixed).toBe(1);
    expect(hydSameRow.open?.length).toBe(1);

    // 4. Hydrated FindingRow using file + line (no path): distinct files on same line never collide
    const fileLineRow = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c, tree: t, wtree: t, timestamp: '2026-12-17T00:01:00Z',
        status_source: 'derived', findings_file: jf, findings_from: jf,
        findings: [
          { file: 'src/auth.ts', line: 42, severity: 'CRITICAL', blocking: true, disposition: 'open' },
          { file: 'src/billing.ts', line: 42, severity: 'CRITICAL', blocking: true, action: 'fixed' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(fileLineRow.blocking_found).toBe(2);
    expect(fileLineRow.fixed).toBe(1);
    expect(fileLineRow.unrecorded).toBe(1);

    // 5. Two pass-1 category:security open blockers followed by a single pass-2 fix leaves the second open
    const twoPassCat = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c, tree: t, timestamp: '2026-12-17T00:01:00Z',
        findings: [
          { category: 'security', severity: 'CRITICAL', blocking: true, action: 'open' },
          { category: 'security', severity: 'CRITICAL', blocking: true, action: 'open' },
        ],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: false,
        commit_full: 'b'.repeat(40), tree: '2'.repeat(40), timestamp: '2026-12-17T00:02:00Z',
        findings: [
          { category: 'security', severity: 'CRITICAL', blocking: true, action: 'fixed' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(twoPassCat.blocking_found).toBe(2);
    expect(twoPassCat.fixed).toBe(1);
    expect(twoPassCat.open?.length).toBe(1);
  });

  test('subtracted delta hardening: FindingRow file: reopen under byExact/byFix + open filenames, #occ preserved in summary.open, literal #N isolation, 3-bucket hydrated separation without 2x inflation, and edge-case-audit parity', () => {
    const tmp = mkTmp('delta-sub-');
    const p1Dir = path.join(tmp, 'p1'), p1VoicesDir = path.join(tmp, 'p1-voices'), p2Dir = path.join(tmp, 'p2');
    for (const d of [p1Dir, p1VoicesDir, p2Dir]) fs.mkdirSync(d, { recursive: true });
    const p1Judged = path.join(p1Dir, 'judged.jsonl'), p1VoicesJudged = path.join(p1VoicesDir, 'judged.jsonl'), p2Judged = path.join(p2Dir, 'judged.jsonl');
    for (const fp of [p1Judged, p1VoicesJudged, p2Judged]) fs.writeFileSync(fp, '');
    const runDirReal = fs.realpathSync(tmp);
    const c1 = 'a'.repeat(40), c2 = 'b'.repeat(40), c3 = 'c'.repeat(40);
    const t1 = '1'.repeat(40), t2 = '2'.repeat(40), t3 = '3'.repeat(40);

    // 1a (AN-DELTA-1 / RT-b7dcd50-1): file:-based FindingRow reopened in derived p2/judged.jsonl or inline refuses byExact AND byFix
    const fileReopenByExact = summarizeReviewLoop(
      [
        {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
          commit_full: c1, tree: t1, wtree: t1, timestamp: '2026-12-17T00:01:00Z',
          findings: [{ file: 'src/auth.ts', line: 42, category: 'security', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
        },
        {
          skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: false,
          commit_full: c2, tree: t2, wtree: t2, timestamp: '2026-12-17T00:02:00Z',
          status_source: 'derived', findings_file: p2Judged, findings_from: p2Judged,
          findings: [{ id: 'red-team#1', file: 'src/auth.ts', line: 42, category: 'security', severity: 'CRITICAL', blocking: true, status: 'unresolved' }],
        },
        {
          skill: 'review', via: 'ship', pass: 3, review_scope: 'all', completed: true, converged: true, status: 'clean',
          commit_full: c3, tree: t3, wtree: t3, timestamp: '2026-12-17T00:03:00Z', findings: [],
        },
      ],
      '2026-12-17T00:00:00Z',
      [[], [{ id: 'red-team#1', key: 'p2/red-team#1', locus: 'src/auth.ts:42' }], []],
      [
        { name: 'p1', started: 1000, fixCheck: false, judged: true, ids: [] },
        { name: 'p2', started: 2000, fixCheck: false, judged: true, ids: ['p2/red-team#1'] },
        { name: 'p3', started: 3000, fixCheck: false, judged: true, ids: [] },
      ],
      [],
      { clearedFileIndices: new Set([0, 1]), clearedFindingFiles: new Set([fs.realpathSync(p2Judged)]), clearedPassNumbers: new Set([1, 2]), runDirReal },
    );
    expect(fileReopenByExact.unrecorded).toBe(1);
    expect(fileReopenByExact.open).toEqual(['src/auth.ts:42:security']);

    const fileReopenByFix = summarizeReviewLoop(
      [
        {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
          commit_full: c1, tree: t1, timestamp: '2026-12-17T00:01:00Z',
          findings: [{ file: 'worker.ts', line: 1, severity: 'CRITICAL', blocking: true, action: 'fixed' }],
        },
        {
          skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: false,
          commit_full: c2, tree: t2, timestamp: '2026-12-17T00:02:00Z',
          findings: [{ file: 'worker.ts', line: 1, severity: 'CRITICAL', blocking: true }],
        },
      ],
      '2026-12-17T00:00:00Z',
      [[], [{ id: 'red-team#1', key: 'p2/red-team#1', locus: 'worker.ts:1' }], []],
      [
        { name: 'p1', started: 1000, fixCheck: false, judged: true, ids: [] },
        { name: 'p2', started: 2000, fixCheck: false, judged: true, ids: ['p2/red-team#1'] },
        { name: 'fix-check', started: 3000, fixCheck: true, judged: true, ids: [] },
      ],
    );
    expect(fileReopenByFix.unrecorded).toBe(1);
    expect(fileReopenByFix.open).toEqual(['worker.ts:1:']);

    // 1b (AN-DELTA-1): Distinct file: blockers emit full filenames in summary.open (never '?:42:logic')
    const crossFileOpen = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c1, tree: t1, timestamp: '2026-12-17T00:01:00Z',
        findings: [
          { file: 'src/auth.ts', line: 42, category: 'logic', severity: 'CRITICAL', blocking: true, action: 'open' },
          { file: 'src/billing.ts', line: 42, category: 'logic', severity: 'CRITICAL', blocking: true, action: 'open' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(crossFileOpen.open).toEqual(['src/auth.ts:42:logic', 'src/billing.ts:42:logic']);

    // 2 (AN-DELTA-2): Duplicate same-row anonymous blockers preserve '#2' in summary.open so one ruling never clears both
    const dupAnonOpen = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c1, tree: t1, timestamp: '2026-12-17T00:01:00Z',
        findings: [
          { category: 'logic', severity: 'CRITICAL', blocking: true, action: 'open' },
          { category: 'logic', severity: 'CRITICAL', blocking: true, action: 'open' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(dupAnonOpen.open).toEqual(['?::logic', '?::logic#2']);

    // 3 (AN-DELTA-3): Literal '#2' category never collides with generated '#2' suffix in either order
    const litFirst = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c1, tree: t1, timestamp: '2026-12-17T00:01:00Z',
        findings: [
          { category: 'bug#2', severity: 'CRITICAL', blocking: true, action: 'open' },
          { category: 'bug', severity: 'CRITICAL', blocking: true, action: 'fixed' },
          { category: 'bug', severity: 'CRITICAL', blocking: true, action: 'fixed' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(litFirst.blocking_found).toBe(3);
    expect(litFirst.fixed).toBe(2);
    expect(litFirst.open).toEqual(['?::bug#2']);

    const dupFirst = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c1, tree: t1, timestamp: '2026-12-17T00:01:00Z',
        findings: [
          { category: 'bug', severity: 'CRITICAL', blocking: true, action: 'fixed' },
          { category: 'bug', severity: 'CRITICAL', blocking: true, action: 'open' },
          { category: 'bug#2', severity: 'CRITICAL', blocking: true, action: 'fixed' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(dupFirst.blocking_found).toBe(3);
    expect(dupFirst.fixed).toBe(2);
    expect(dupFirst.open).toEqual(['?::bug#2']);

    // 4. 3-bucket hydrated separation: undisposed p1/judged.jsonl lines collapse to 1 placeholder (no 2x inflation), while mixed status:open / action:open / action:fixed / category:foo:disposed never collide
    const hydNoInflate = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c1, tree: t1, wtree: t1, timestamp: '2026-12-17T00:01:00Z',
        status_source: 'derived', findings_file: p1Judged, findings_from: p1Judged,
        findings: [
          { id: 'specialist-batched#1', severity: 'CRITICAL', status: 'open' },
          { id: 'specialist-batched#2', severity: 'CRITICAL', status: 'open' },
          { id: 'red-team#1', severity: 'CRITICAL', status: 'open' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(hydNoInflate.blocking_found).toBe(1);
    expect(hydNoInflate.unrecorded).toBe(1);

    const hydMixedBuckets = summarizeReviewLoop([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
        commit_full: c1, tree: t1, wtree: t1, timestamp: '2026-12-17T00:01:00Z',
        status_source: 'derived', findings_file: p1Judged, findings_from: p1Judged,
        findings: [
          { category: 'foo:disposed', severity: 'CRITICAL', status: 'open' },
          { category: 'foo', severity: 'CRITICAL', action: 'fixed' },
          { category: 'foo', severity: 'CRITICAL', action: 'open' },
          { category: 'foo', severity: 'CRITICAL', action: 'open' },
        ],
      },
    ], '2026-12-17T00:00:00Z');
    expect(hydMixedBuckets.blocking_found).toBe(4);
    expect(hydMixedBuckets.fixed).toBe(1);
    expect(hydMixedBuckets.unrecorded).toBe(1);
    expect(hydMixedBuckets.open?.length).toBe(2);

    // 5. edge-case-audit voice rows clear cleanly on exact-head derived pass (single canonical VOICES_SKILLS)
    const edgeCaseClear = summarizeReviewLoop(
      [
        {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'all', completed: true, converged: false,
          commit_full: c1, tree: t1, wtree: t1, timestamp: '2026-12-17T00:01:00Z', findings: [],
        },
        {
          skill: 'edge-case-audit', via: 'ship', commit_full: c1, tree: t1, wtree: t1, timestamp: '2026-12-17T00:01:10Z',
          status_source: 'derived', findings_file: p1VoicesJudged, findings_from: p1VoicesJudged,
          findings: [{ id: 'outside-voice#1', severity: 'CRITICAL', status: 'open' }],
        },
        {
          skill: 'review', via: 'ship', pass: 2, review_scope: 'all', completed: true, converged: true, status: 'clean',
          commit_full: c2, tree: t2, wtree: t2, timestamp: '2026-12-17T00:02:00Z', findings: [],
        },
      ],
      '2026-12-17T00:00:00Z',
      [[], [{ id: 'outside-voice#1', key: 'p1-voices/outside-voice#1', locus: 'worker.ts:1' }], []],
      [
        { name: 'p1', started: 1000, fixCheck: false, judged: true, ids: [] },
        { name: 'p1-voices', started: 1100, fixCheck: false, judged: true, ids: ['p1-voices/outside-voice#1'] },
        { name: 'p2', started: 2000, fixCheck: false, judged: true, ids: [] },
      ],
      [],
      { clearedFileIndices: new Set([0, 1]), clearedFindingFiles: new Set([fs.realpathSync(p1VoicesJudged)]), clearedPassNumbers: new Set([1]), runDirReal },
    );
    expect(edgeCaseClear.unrecorded).toBeUndefined();
    expect(edgeCaseClear.open).toBeUndefined();
  });

  test('edgeFiles fail closed on base absorption plus upstream edits while preserving legitimate PR reverts', () => {
    const repo = mkTmp('exact-head-edge-merge-');
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(['git', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
      expect(r.exitCode, new TextDecoder().decode(r.stderr)).toBe(0);
      return new TextDecoder().decode(r.stdout).trim();
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test User');
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const app = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'base');

    git('checkout', '-qb', 'feat');
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 50;\n');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const app = 2;\n');
    git('add', '.');
    git('commit', '-qm', 'pr change');
    const c1 = git('rev-parse', 'HEAD');
    const t1 = git('rev-parse', 'HEAD^{tree}');

    // 1. Negative control: main absorbs PR's worker.ts edit AND edits another line -> pure base merge must fail closed
    git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 100;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 50;\n');
    git('add', 'worker.ts');
    git('commit', '-qm', 'main absorbs e=50 and edits a=100');
    git('checkout', '-qb', 'feat-absorb', c1);
    git('merge', '--no-edit', '-q', 'main');
    const cAbsorb = git('rev-parse', 'HEAD');
    const tAbsorb = git('rev-parse', 'HEAD^{tree}');
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: 'main', priorCommit: c1, expectedHead: cAbsorb, expectedTree: tAbsorb,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#1', locus: 'worker.ts:5' }], latestManifests: [],
    })).toBe(false);
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: 'main', priorCommit: c1, expectedHead: cAbsorb, expectedTree: tAbsorb,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#2', locus: null }], latestManifests: [],
    })).toBe(false);

    // 2. Negative control: PR added added.ts, main also added added.ts with an upstream edit, PR merged taking main's blob
    git('checkout', '-qb', 'feat-add-base', c1);
    fs.writeFileSync(path.join(repo, 'added.ts'), 'export const x = 1;\nexport const y = 2;\n');
    git('add', 'added.ts');
    git('commit', '-qm', 'pr adds added.ts');
    const cAdd = git('rev-parse', 'HEAD');
    const tAdd = git('rev-parse', 'HEAD^{tree}');
    git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'added.ts'), 'export const x = 1;\nexport const y = 200;\n');
    git('add', 'added.ts');
    git('commit', '-qm', 'main adds added.ts with upstream edit');
    git('checkout', '-q', 'feat-add-base');
    const addMerge = Bun.spawnSync(['git', 'merge', '--no-edit', '-q', 'main'], { cwd: repo, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    if (addMerge.exitCode !== 0) {
      git('checkout', '--theirs', '--', 'added.ts');
      git('add', 'added.ts');
      git('commit', '--no-edit', '-q');
    }
    const cAddMerge = git('rev-parse', 'HEAD');
    const tAddMerge = git('rev-parse', 'HEAD^{tree}');
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: 'main', priorCommit: cAdd, expectedHead: cAddMerge, expectedTree: tAddMerge,
      priorTrees: new Set([tAdd]), priorBlockers: [{ id: 'p1/sec#3', locus: 'added.ts:1' }], latestManifests: [],
    })).toBe(false);

    // 3. Positive control: main edits line 1 WITHOUT absorbing e=50; PR legitimately reverts e=50 back to e=5 and merges main -> passes
    git('checkout', '-qb', 'main-revert-base', 'main~2');
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 100;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n');
    git('add', 'worker.ts');
    git('commit', '-qm', 'main edits a=100 only');
    const mainNoAbsorb = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'feat-legit-revert', c1);
    fs.writeFileSync(path.join(repo, 'worker.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n');
    git('add', 'worker.ts');
    git('commit', '-qm', 'revert buggy e=50');
    git('merge', '--no-edit', '-q', mainNoAbsorb);
    const cRevert = git('rev-parse', 'HEAD');
    const tRevert = git('rev-parse', 'HEAD^{tree}');
    expect(hasRealCodeChangeSincePriorPass({
      workdir: repo, baseRef: mainNoAbsorb, priorCommit: c1, expectedHead: cRevert, expectedTree: tRevert,
      priorTrees: new Set([t1]), priorBlockers: [{ id: 'p1/sec#1', locus: 'worker.ts:5' }], latestManifests: [],
    })).toBe(true);
  }, 30_000);

  test('hasZeroBlockersInFindingsFile, isOpenFindingEntry, and isVerifiedCleanPassRow reject severity_tier, FIXABLE, and security INVESTIGATE blockers', () => {
    const dir = mkTmp('clean-row-tier-');
    const mkRow = (f: string, s: string, st: 'clean' | 'issues_open', extra: Record<string, unknown> = {}) => ({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true,
      status: st, status_source: 'derived', findings_file: f, findings_sha256: s,
      commit_full: 'b'.repeat(40), tree: '2'.repeat(40), wtree: '2'.repeat(40),
      review_binding: { state: 'verified', start_wtree: '2'.repeat(40), end_wtree: '2'.repeat(40) }, ...extra,
    });
    const blockingRows: Array<[string, Record<string, unknown>]> = [
      ['severity_tier critical', { id: 's#1', severity: 'high', severity_tier: 'critical', action: 'noted' }],
      ['severity_tier critical with stated.blocks:no', { id: 's#1', severity: 'high', severity_tier: 'CRITICAL', stated: { blocks: 'no' }, action: 'noted' }],
      ['severity_tier critical deferred blocking:false', { id: 's#1', severity: 'high', severity_tier: 'CRITICAL', stated: { blocks: 'no' }, blocking: false, action: 'deferred' }],
      ['severity_tier bogus', { id: 's#1', severity: 'high', severity_tier: 'bogus', action: 'noted' }],
      ['security FIXABLE without blocking:false', { id: 's#1', category: 'security', severity: 'FIXABLE', action: 'noted' }],
      ['judged security FIXABLE', { id: 'specialist/security#1', severity: 'FIXABLE' }],
      ['advisory severity_tier CRITICAL noted without blocking:false', { id: 's#1', advisory: true, severity: 'INFORMATIONAL', severity_tier: 'CRITICAL', action: 'noted' }],
      ['advisory CRITICAL open', { id: 's#1', advisory: true, severity: 'CRITICAL', action: 'open' }],
      ['security INVESTIGATE', { id: 's#1', category: 'security', severity: 'INVESTIGATE', action: 'noted' }],
      ['prototype key constructor', { id: 's#1', category: 'security', severity: 'constructor', blocking: false, action: 'noted' }],
    ];
    for (const [label, rowObj] of blockingRows) {
      const fPath = path.join(dir, label.replace(/[^a-z0-9]+/gi, '_') + '.jsonl');
      const raw = JSON.stringify(rowObj) + '\n';
      fs.writeFileSync(fPath, raw);
      const sha = crypto.createHash('sha256').update(raw).digest('hex');
      expect(hasZeroBlockersInFindingsFile(fPath, sha, dir), label + ': hasZeroBlockers').toBe(false);
      expect(isOpenFindingEntry(rowObj, false), label + ': isOpenFindingEntry').toBe(true);
      expect(isVerifiedCleanPassRow(mkRow(fPath, sha, 'issues_open', { findings_open: 1, unresolved: 1, issues_found: 1, findings_total: 1 }), dir), label + ': isVerifiedCleanPassRow').toBe(false);
    }
    // Positive control: authorized non-blocking FIXABLE note (non-security, blocking:false) qualifies as zero-blocker and verified clean row
    const okPath = path.join(dir, 'ok_fixable.jsonl');
    const okRaw = JSON.stringify({ id: 's#1', severity: 'FIXABLE', blocking: false, action: 'noted' }) + '\n';
    fs.writeFileSync(okPath, okRaw);
    const okSha = crypto.createHash('sha256').update(okRaw).digest('hex');
    expect(hasZeroBlockersInFindingsFile(okPath, okSha, dir)).toBe(true);
    expect(isVerifiedCleanPassRow(mkRow(okPath, okSha, 'clean', { issues_found: 1, findings_total: 1, findings_open: 0, unresolved: 0, critical_gaps: 0, findings_resolved: 1 }), dir)).toBe(true);
  });

  test('exact-head clearing and clearByReview enforce unified blocker shapes and severity_tier:critical parity', () => {
    const work = mkTmp('exact-head-unified-');
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: work, encoding: 'utf8', timeout: 10_000 });
      if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
      return r.stdout.trim();
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.mkdirSync(path.join(work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(work, 'src', 'auth.ts'), 'export const auth = 1;\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    git('checkout', '-b', 'feat');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(work, 'src', 'in-diff.ts'), 'export const indiff = 1;\n');
    git('add', '.');
    git('commit', '-m', 'p1');
    const c1 = git('rev-parse', 'HEAD'), t1 = git('rev-parse', 'HEAD^{tree}');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 3;\n');
    git('add', '.');
    git('commit', '-m', 'p2');
    const c2 = git('rev-parse', 'HEAD'), t2 = git('rev-parse', 'HEAD^{tree}');
    const runRoot = path.join(work, '.run');
    const realWork = fs.realpathSync(work);
    const t1Full = t1 + ' ' + realWork, t2Full = t2 + ' ' + realWork;
    const mkPass = (name: string, treeFull: string, judged: Record<string, unknown>[], diffBase: string) => {
      const dir = path.join(runRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      const pr = path.join(dir, 'prompt.md'), out = path.join(dir, 'out.md');
      const merged = path.join(dir, 'merged.jsonl'), jFile = path.join(dir, 'judged.jsonl'), ledger = path.join(dir, 'review-ledger.jsonl');
      fs.writeFileSync(pr, 'brief');
      const outText = 'REVIEWED_TREE: ' + treeFull + '\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n';
      fs.writeFileSync(out, outText);
      fs.writeFileSync(merged, '');
      const jText = judged.map(x => JSON.stringify(x)).join('\n') + (judged.length ? '\n' : '');
      fs.writeFileSync(jFile, jText);
      const pSha = promptHash('brief'), oSha = promptHash(outText), jSha = promptHash(jText);
      const ev = [
        { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', pass: name, tree: treeFull, file: pr, sha256: pSha, diff_base: diffBase },
        { event: 'sent', reader: 'specialist-batched', pass: name, sha256: pSha },
        { event: 'output', reader: 'specialist-batched', pass: name, tree: treeFull, reported_tree: treeFull, tree_ok: true, file: out, sha256: oSha, review: true, ids: [], merged },
        { event: 'judge', ok: true, judged: jFile, judged_sha256: jSha, merged, merged_ids: [] },
      ];
      fs.writeFileSync(ledger, ev.map(x => JSON.stringify(x)).join('\n') + '\n');
      fs.writeFileSync(path.join(dir, 'pass-manifest.json'), JSON.stringify({
        version: 1, pass: name, base: 'main', diff_base: diffBase, out: dir, ledger, merged, next: 'full',
        readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', checklists: ['security', 'testing'], state: 'collected', diff_base: diffBase }],
      }));
      return { ledger };
    };
    const p1 = mkPass('p1', t1Full, [], baseSha);
    const p2 = mkPass('p2', t2Full, [], baseSha);
    const SINCE = '2026-12-17T00:00:00Z';
    const p1Base = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false, status: 'issues_found',
      commit_full: c1, tree: t1, wtree: t1, timestamp: '2026-12-17T00:01:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:01:00Z', start_wtree: t1, end_wtree: t1 },
    };
    const p2Row = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true, status: 'clean',
      range_base: c1, commit_full: c2, tree: t2, wtree: t2, timestamp: '2026-12-17T00:02:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:02:00Z', start_wtree: t2, end_wtree: t2 },
      findings: [],
    };
    const stages = {
      review_complete: true, workdir_clean: true, tree: t2, incomplete: [], stale: [],
      bound: [{ reader: 'specialist-batched', stage: 'specialists', role: 'specialist-batched', lane: 'functional', mandatory: true, status: 'bound', tree: t2 }],
    } as any;
    const lp = [{ name: 'p1', started: 1000, fixCheck: false }, { name: 'p2', started: 2000, fixCheck: false }];
    const p1LedA = [{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/a.ts:1' }];
    // Control: only src/a.ts blocker clears when src/a.ts changes
    expect([...computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1.ledger, p2.ledger], rows: [{ ...p1Base, findings: [] }, p2Row], ledgers: [p1LedA, []], ledgerPasses: lp, runStages: stages,
    }).clearedPassNumbers]).toEqual([1]);
    // All 6 unified blocker shapes on untouched src/auth.ts refuse clearing when only src/a.ts changed
    for (const [label, extraFinding] of [
      ['security INVESTIGATE', { ledger_id: 'p1/sec#1', category: 'security', severity: 'INVESTIGATE', action: 'open', path: 'src/auth.ts', line: 1 }],
      ['severity_tier critical', { ledger_id: 'p1/tier#1', severity: 'high', severity_tier: 'critical', action: 'open', path: 'src/auth.ts', line: 1 }],
      ['security FIXABLE', { ledger_id: 'p1/fix#1', category: 'security', severity: 'FIXABLE', action: 'open', path: 'src/auth.ts', line: 1 }],
      ['advisory severity_tier CRITICAL noted', { ledger_id: 'p1/adv#1', advisory: true, severity: 'INFORMATIONAL', severity_tier: 'CRITICAL', action: 'noted', path: 'src/auth.ts', line: 1 }],
      ['advisory CRITICAL open', { ledger_id: 'p1/adv#2', advisory: true, severity: 'CRITICAL', action: 'open', path: 'src/auth.ts', line: 1 }],
      ['catastrophic high', { ledger_id: 'p1/cat#1', catastrophic: true, severity: 'high', action: 'open', path: 'src/auth.ts', line: 1 }],
      ['malformed BLOCKER', { ledger_id: 'p1/mal#1', severity: 'BLOCKER', action: 'open', path: 'src/auth.ts', line: 1 }],
      ['unrated security', { ledger_id: 'p1/unr#1', category: 'security', action: 'open', path: 'src/auth.ts', line: 1 }],
    ] as const) {
      expect(computeExactHeadClearedPasses({
        workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
        files: [p1.ledger, p2.ledger], rows: [{ ...p1Base, findings: [extraFinding] }, p2Row], ledgers: [p1LedA, []], ledgerPasses: lp, runStages: stages,
      }).clearedPassNumbers.size, label).toBe(0);
    }
    // Spoofed security INVESTIGATE + blocking:false + action:noted must NOT drop an untouched ledger CRITICAL in collectDisposedIds
    const p1LedAuth = [{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/auth.ts:1' }];
    expect(computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1.ledger, p2.ledger],
      rows: [{ ...p1Base, findings: [{ ledger_id: 'p1/specialist-batched#1', category: 'security', severity: 'INVESTIGATE', blocking: false, action: 'noted', path: 'src/auth.ts', line: 1 }] }, p2Row],
      ledgers: [p1LedAuth, []], ledgerPasses: lp, runStages: stages,
    }).clearedPassNumbers.size, 'spoofed security INVESTIGATE noted').toBe(0);
    // Deferred-outside security ledger blocker must NEVER suppress a sibling open blocker on the same untouched file
    expect(computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1.ledger, p2.ledger],
      rows: [{
        ...p1Base,
        findings: [
          { ledger_id: 'p1/specialist-batched#1', category: 'security', severity: 'CRITICAL', action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/auth.ts', line: 1 },
          { ledger_id: 'p1/other#2', category: 'correctness', severity: 'CRITICAL', action: 'open', path: 'src/auth.ts', line: 20 },
        ],
      }, p2Row],
      ledgers: [p1LedAuth, []], ledgerPasses: lp, runStages: stages,
    }).clearedPassNumbers.size, 'deferred-outside security + sibling open blocker').toBe(0);
    // Unkeyed deferred-outside blocker on untouched src/auth.ts must NOT pollute deferredOutsideIds with bare fp or hide an unkeyed open sibling on src/auth.ts
    expect(computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1.ledger, p2.ledger],
      rows: [{
        ...p1Base,
        findings: [
          { category: 'correctness', severity: 'CRITICAL', action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/auth.ts', line: 1 },
          { category: 'correctness', severity: 'CRITICAL', action: 'open', path: 'src/auth.ts', line: 20 },
        ],
      }, p2Row],
      ledgers: [p1LedA, []], ledgerPasses: lp, runStages: stages,
    }).clearedPassNumbers.size, 'unkeyed deferred-outside + unkeyed open sibling on same file').toBe(0);
    // Cross-file duplicate_of targeting a deferred-outside blocker on src/a.ts must NOT hide an open blocker on untouched src/auth.ts
    // Cross-file duplicate_of targeting a deferred-outside blocker on outside-diff file must NOT hide an open blocker on untouched src/auth.ts
    const p1DupCross = mkPass('p1', t1Full, [
      { id: 's#1', severity: 'CRITICAL', path: 'src/outside.ts', line: 1 },
      { id: 's#2', severity: 'CRITICAL', duplicate_of: 's#1', path: 'src/auth.ts', line: 5 },
    ], baseSha);
    expect(computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1DupCross.ledger, p2.ledger],
      rows: [{ ...p1Base, findings: [{ ledger_id: 'p1/s#1', severity: 'CRITICAL', action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/outside.ts', line: 1 }] }, p2Row],
      ledgers: [[{ id: 's#1', key: 'p1/s#1', locus: 'src/outside.ts:1' }], []], ledgerPasses: lp, runStages: stages,
    }).clearedPassNumbers.size, 'cross-file duplicate_of onto deferred target').toBe(0);
    // Security reader id in judged.jsonl with INVESTIGATE severity rejects hasZeroBlockersInFindingsFile
    const secJudged = path.join(work, 'sec-investigate.jsonl');
    fs.writeFileSync(secJudged, JSON.stringify({ id: 'specialist/security#1', severity: 'INVESTIGATE' }) + '\n');
    expect(hasZeroBlockersInFindingsFile(secJudged, undefined, work)).toBe(false);
    // Colocated merged.jsonl metadata (one_way:true, reopened, blocking:true) hydrates canonical judged.jsonl and resists judged.jsonl overwrites
    const colDir = path.join(runRoot, 'fc-coloc');
    fs.mkdirSync(colDir, { recursive: true });
    const colMerged = path.join(colDir, 'merged.jsonl');
    const colJudged = path.join(colDir, 'judged.jsonl');
    fs.writeFileSync(colMerged, JSON.stringify({ id: 'fix-check#1', reader: 'fix-check', label: 'HIGH', raw: JSON.stringify({ severity: 'HIGH', one_way: true, path: 'src/auth.ts', line: 1 }) + ' | - detail', output_sha256: 'c1' }) + '\n');
    const colJRaw = JSON.stringify({ id: 'fix-check#1', severity: 'HIGH', one_way: false, action: 'noted', blocking: false }) + '\n';
    fs.writeFileSync(colJudged, colJRaw);
    const colJSha = crypto.createHash('sha256').update(colJRaw).digest('hex');
    expect(hasZeroBlockersInFindingsFile(colJudged, colJSha, runRoot), 'colocated merged one_way blocks judged overwrite').toBe(false);
    expect(isVerifiedCleanPassRow({
      ...p2Row, status_source: 'derived', findings_file: colJudged, findings_sha256: colJSha,
      issues_found: 1, findings_total: 1, findings_open: 0, unresolved: 0, critical_gaps: 0, findings_resolved: 1,
    }, runRoot), 'isVerifiedCleanPassRow rejects colocated merged one_way').toBe(false);
    // Dropped merged blocker, ledger_id-only row, custom basename beside merged.jsonl, and standalone badLabel all fail closed
    const dropDir = path.join(runRoot, 'fc-dropped');
    fs.mkdirSync(dropDir, { recursive: true });
    fs.writeFileSync(path.join(dropDir, 'merged.jsonl'), JSON.stringify({ id: 'specialist-batched#1', reader: 'specialist-batched', label: 'CRITICAL', raw: JSON.stringify({ category: 'security', one_way: true, severity: 'CRITICAL', path: 'src/auth.ts', line: 1 }), output_sha256: 'd1' }) + '\n');
    const emptyJ = path.join(dropDir, 'judged.jsonl');
    fs.writeFileSync(emptyJ, '');
    expect(hasZeroBlockersInFindingsFile(emptyJ, undefined, runRoot), 'empty judged beside merged blocker fails closed').toBe(false);
    const customF = path.join(dropDir, 'findings.jsonl');
    fs.writeFileSync(customF, JSON.stringify({ ledger_id: 'p2/specialist-batched#1', severity: 'CRITICAL', blocking: false, action: 'noted' }) + '\n');
    expect(hasZeroBlockersInFindingsFile(customF, undefined, runRoot), 'custom basename + ledger_id-only row hydrates merged one_way').toBe(false);
    const badLblDir = path.join(runRoot, 'fc-badlbl');
    fs.mkdirSync(badLblDir, { recursive: true });
    fs.writeFileSync(path.join(badLblDir, 'merged.jsonl'), JSON.stringify({ id: 's#1', reader: 'specialist-batched', label: 'SEV0', raw: '{}', output_sha256: 'b1' }) + '\n');
    const badLblJ = path.join(badLblDir, 'judged.jsonl');
    fs.writeFileSync(badLblJ, JSON.stringify({ id: 's#1', severity: 'LOW', blocking: false, action: 'noted' }) + '\n');
    expect(hasZeroBlockersInFindingsFile(badLblJ, undefined, runRoot), 'standalone merged badLabel fails closed').toBe(false);
    // Zero-active-id output with empty or missing merged path does NOT false-fail clean passes
    const zeroDir = path.join(runRoot, 'fc-zero-id');
    fs.mkdirSync(zeroDir, { recursive: true });
    const zeroJ = path.join(zeroDir, 'judged.jsonl');
    fs.writeFileSync(zeroJ, '');
    fs.writeFileSync(path.join(zeroDir, 'review-ledger.jsonl'), JSON.stringify({ event: 'output', reader: 'outside-voice', ids: [], merged: '' }) + '\n' + JSON.stringify({ event: 'output', reader: 'specialist-batched', ids: [], merged: path.join(zeroDir, 'missing-merged.jsonl') }) + '\n');
    expect(hasZeroBlockersInFindingsFile(zeroJ, undefined, runRoot), 'zero-id empty/missing merged passes clean').toBe(true);
    expect(isOpenFindingEntry({ category: 'gate-integrity', severity: 'CRITICAL', blocking: true, action: 'fixed' }, false), 'category-only gate-integrity closes on inline fixed').toBe(false);
    const p1BlkTrue = mkPass('p1', t1Full, [{ id: 'specialist-batched#1', severity: 'HIGH', blocking: true, path: 'src/auth.ts', line: 1 }], baseSha);
    expect(computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1BlkTrue.ledger, p2.ledger],
      rows: [{ ...p1Base, findings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'HIGH', blocking: false, action: 'noted', path: 'src/auth.ts', line: 1 }] }, p2Row],
      ledgers: [[{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/auth.ts:1' }], []],
      ledgerPasses: lp, runStages: stages,
    }).clearedPassNumbers.size, 'blocking:true cannot be stripped by priorRow noted').toBe(0);
    // Untrusted priorRow.findings noted+blocking:false must NOT strip SHA-256-verified protected/malformed judged.jsonl blockers
    for (const [label, judgedRow] of [
      ['judged security CRITICAL', { id: 'specialist-batched#1', category: 'security', severity: 'CRITICAL', path: 'src/auth.ts', line: 1 }],
      ['judged one_way HIGH', { id: 'specialist-batched#1', severity: 'HIGH', one_way: true, path: 'src/auth.ts', line: 1 }],
      ['judged security-id INVESTIGATE', { id: 'specialist/security#1', severity: 'INVESTIGATE', path: 'src/auth.ts', line: 1 }],
      ['judged security FIXABLE', { id: 'specialist/security#1', severity: 'FIXABLE', path: 'src/auth.ts', line: 1 }],
      ['judged missing severity', { id: 'specialist-batched#1', path: 'src/auth.ts', line: 1 }],
    ] as const) {
      const p1Prot = mkPass('p1', t1Full, [judgedRow], baseSha);
      const qid = `p1/${judgedRow.id}`;
      expect(computeExactHeadClearedPasses({
        workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
        files: [p1Prot.ledger, p2.ledger],
        rows: [{ ...p1Base, findings: [{ ledger_id: qid, severity: 'INFORMATIONAL', blocking: false, action: 'noted', path: 'src/auth.ts', line: 1 }] }, p2Row],
        ledgers: [[{ id: String(judgedRow.id), key: qid, locus: 'src/auth.ts:1' }], []],
        ledgerPasses: lp, runStages: stages,
      }).clearedPassNumbers.size, `untrusted noted strip: ${label}`).toBe(0);
    }
    // Frozen deferred-outside on an IN-DIFF file (src/in-diff.ts, touched in p1 and untouched in p2) must still verify !priorPr.has(fp) in git
    for (const [label, row] of [
      ['in-diff deferred-outside severity_tier:critical', { ledger_id: 'p1/tier-out#1', severity: 'high', severity_tier: 'critical', action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/in-diff.ts', line: 1 }],
      ['in-diff deferred-outside one_way:true', { ledger_id: 'p1/ow-out#1', severity: 'high', one_way: true, action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/in-diff.ts', line: 1 }],
      ['in-diff deferred-outside security INVESTIGATE', { ledger_id: 'p1/specialist/security#1', severity: 'INVESTIGATE', action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/in-diff.ts', line: 1 }],
    ] as const) {
      const p1Empty = mkPass('p1', t1Full, [], baseSha);
      expect(computeExactHeadClearedPasses({
        workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
        files: [p1Empty.ledger, p2.ledger],
        rows: [{ ...p1Base, findings: [row] }, p2Row],
        ledgers: [p1LedA, []], ledgerPasses: lp, runStages: stages,
      }).clearedPassNumbers.size, label).toBe(0);
    }
    // Positive control: genuinely outside-diff file (other-outside.ts, absent from priorPr) still clears cleanly
    const p1OutOk = mkPass('p1', t1Full, [], baseSha);
    expect([...computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1OutOk.ledger, p2.ledger],
      rows: [{ ...p1Base, findings: [{ ledger_id: 'p1/tier-out#1', severity: 'high', severity_tier: 'critical', action: 'deferred', locus: 'outside', scope: 'defer', path: 'other-outside.ts', line: 1 }] }, p2Row],
      ledgers: [p1LedA, []], ledgerPasses: lp, runStages: stages,
    }).clearedPassNumbers]).toEqual([1]);
    // duplicate_of folding a unified blocker into a HIGH target in priorJudged fails closed even when base ledgers omitted it
    const p1Dup = mkPass('p1', t1Full, [
      { id: 'specialist/security#1', severity: 'INVESTIGATE', duplicate_of: 'lead#1', path: 'src/auth.ts', line: 1 },
      { id: 'lead#1', severity: 'HIGH', path: 'src/a.ts', line: 1 },
    ], baseSha);
    expect(computeExactHeadClearedPasses({
      workdir: work, head: c2, base: 'main', since: SINCE, run: runRoot,
      files: [p1Dup.ledger, p2.ledger],
      rows: [{ ...p1Base, findings: [] }, p2Row],
      ledgers: [p1LedA, []], ledgerPasses: lp, runStages: stages,
    }).clearedPassNumbers.size, 'judged duplicate_of security INVESTIGATE into HIGH').toBe(0);
    // clearByReview accepts sibling fixed severity_tier:critical rows with critical:1 (review-trailer-clearing parity)
    const tierClear = clearByReview(work, {
      head: c2, baseRef: 'main',
      open: [{ id: 'p1/specialist-batched#1', fingerprint: 'src/a.ts:1:tier-bug' }],
      rows: [
        { ...p1Base, issues_found: 1, critical: 1, findings: [{ ledger_id: 'p1/specialist-batched#1', fingerprint: 'src/a.ts:1:tier-bug', severity: 'high', severity_tier: 'critical', action: 'open' }] },
        { ...p2Row, range_base: null, issues_found: 0, critical: 0, findings: [] },
        { skill: 'adversarial-review', via: 'ship', commit_full: c2, tree: t2, wtree: t2, timestamp: '2026-12-17T00:02:10Z', status: 'clean', issues_found: 1, critical: 1, findings: [{ ledger_id: 'p2/adv#1', fingerprint: 'src/a.ts:2:tier-fixed', severity: 'high', severity_tier: 'critical', action: 'fixed' }] },
      ],
    });
    expect(tierClear).toHaveLength(1);
  }, 15_000);
});