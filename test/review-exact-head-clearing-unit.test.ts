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
  isVerifiedCleanPassRow,
  mergedFileHasReopenedOrGate,
} from '../lib/review-clean-row-dedupe';
import { resolveEffectiveRunDir } from '../lib/review-exact-head-clearing';
import { summarizeReviewLoop, type LedgerPass } from '../lib/review-scope';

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

  test('open CRITICAL findings with category:gate, gate-integrity, prereg-with-results, or gate_id stay in summary.open while real string f.gate routes to enforcedGate', () => {
    expect(isEnforcedGateFinding({ category: 'gate' })).toBe(false);
    expect(isEnforcedGateFinding({ category: 'gate-integrity' })).toBe(false);
    expect(isEnforcedGateFinding({ category: 'prereg-with-results' })).toBe(false);
    expect(isEnforcedGateFinding({ gate_id: 'G-1' })).toBe(false);
    expect(isEnforcedGateFinding({ gate: true })).toBe(false);
    expect(isEnforcedGateFinding({ gate: 'prereg-with-results' })).toBe(true);

    const summary = summarizeReviewLoop([
      cleanReviewRow({
        pass: 1,
        status: 'issues_open',
        converged: false,
        critical: 4,
        findings: [
          { fingerprint: 'a.ts:1:gate', severity: 'CRITICAL', blocking: true, action: 'open', category: 'gate' },
          { fingerprint: 'b.ts:2:gate-integrity', severity: 'CRITICAL', blocking: true, action: 'open', category: 'gate-integrity' },
          { fingerprint: 'c.ts:3:prereg', severity: 'CRITICAL', blocking: true, action: 'open', category: 'prereg-with-results' },
          { fingerprint: 'd.ts:4:gateid', severity: 'CRITICAL', blocking: true, action: 'open', gate_id: 'G-1' },
          { fingerprint: 'e.ts:5:enforced', severity: 'CRITICAL', blocking: true, action: 'open', gate: 'prereg-with-results' },
        ],
      }),
    ], SINCE);
    // All 4 non-string-gate open blockers MUST stay in summary.open; only string f.gate routes to gate-disposition enforcement.
    expect(summary.open?.length).toBe(4);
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
    expect(s1.unrecorded).toBe(1);
    expect(s1.open?.length).toBe(1);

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
});
