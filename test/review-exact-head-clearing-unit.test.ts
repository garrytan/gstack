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
  isPathExcludedByManifest,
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

  test('isPathExcludedByManifest matches glob pathspecs and fetch_policy.forbid_paths while honoring keep, mergedFileHasReopenedOrGate inspects raw JSON, and resolveEffectiveRunDir rejects disjoint dirs', () => {
    const manifest = {
      fetch_policy: { forbid_paths: ['private/**'] },
      review_exclude: {
        state: 'active',
        applied: [':(exclude,top,glob)results/**', 'data/*.json'],
        keep: [':(top,literal)results/kept.ts'],
      },
    };
    expect(isPathExcludedByManifest('results/out.json', manifest)).toBe(true);
    expect(isPathExcludedByManifest('data/sample.json', manifest)).toBe(true);
    expect(isPathExcludedByManifest('private/secret.ts', manifest)).toBe(true);
    expect(isPathExcludedByManifest('results/kept.ts', manifest)).toBe(false);
    expect(isPathExcludedByManifest('lib/worker.ts', manifest)).toBe(false);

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

  test('hasRealCodeChangeSincePriorPass blocks base-merge plus revert-bounce or mode-only chmod while accepting real post-merge fix', () => {
    const c1 = '1'.repeat(40), m1 = '2'.repeat(40), c2 = '3'.repeat(40), c3 = '4'.repeat(40);
    const t1 = 'a'.repeat(40), tm = 'b'.repeat(40), t2 = 'c'.repeat(40), t3 = 'd'.repeat(40);
    const blob0 = '0'.repeat(40), blob1 = '1'.repeat(40), blob2 = '2'.repeat(40);
    const priorRow = { commit_full: c1, review_binding: { start_wtree: t1 } };

    // Merge M1 changes other.ts blob0->blob1; C2 changes blob1->blob2; C3 reverts blob2->blob1 (zero net non-merge change!)
    const bounceHistory = {
      ancestors: new Set([c1, m1, c2, c3]),
      mergeBaseTree: '9'.repeat(40),
      commitsOldestFirst: [
        { sha: c1, tree: t1, isMerge: false, changes: [{ file: 'worker.ts', oldBlob: blob0, newBlob: blob1 }] },
        { sha: m1, tree: tm, isMerge: true, changes: [{ file: 'other.ts', oldBlob: blob0, newBlob: blob1 }] },
        { sha: c2, tree: t2, isMerge: false, changes: [{ file: 'other.ts', oldBlob: blob1, newBlob: blob2 }] },
        { sha: c3, tree: t3, isMerge: false, changes: [{ file: 'other.ts', oldBlob: blob2, newBlob: blob1 }] },
      ],
    };
    expect(hasRealCodeChangeSincePriorPass(bounceHistory, t3, priorRow, new Set([t1]), [], undefined)).toBe(false);

    // Mode-only chmod after merge (oldBlob === newBlob) also returns false
    const chmodHistory = {
      ancestors: new Set([c1, m1, c2]),
      mergeBaseTree: '9'.repeat(40),
      commitsOldestFirst: [
        { sha: c1, tree: t1, isMerge: false, changes: [{ file: 'worker.ts', oldBlob: blob0, newBlob: blob1 }] },
        { sha: m1, tree: tm, isMerge: true, changes: [{ file: 'other.ts', oldBlob: blob0, newBlob: blob1 }] },
        { sha: c2, tree: t2, isMerge: false, changes: [{ file: 'other.ts', oldBlob: blob1, newBlob: blob1 }] },
      ],
    };
    expect(hasRealCodeChangeSincePriorPass(chmodHistory, t2, priorRow, new Set([t1]), [], undefined)).toBe(false);

    // Real non-merge fix after merge returns true
    const realFixHistory = {
      ancestors: new Set([c1, m1, c2]),
      mergeBaseTree: '9'.repeat(40),
      commitsOldestFirst: [
        { sha: c1, tree: t1, isMerge: false, changes: [{ file: 'worker.ts', oldBlob: blob0, newBlob: blob1 }] },
        { sha: m1, tree: tm, isMerge: true, changes: [{ file: 'other.ts', oldBlob: blob0, newBlob: blob1 }] },
        { sha: c2, tree: t2, isMerge: false, changes: [{ file: 'worker.ts', oldBlob: blob1, newBlob: blob2 }] },
      ],
    };
    expect(hasRealCodeChangeSincePriorPass(realFixHistory, t2, priorRow, new Set([t1]), [], undefined)).toBe(true);
  });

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

    // With clearedFindingFiles holding p1Real, unrecorded drops to 0 and open stays absent
    const withClear = summarizeReviewLoop([p1Row, p3Clean], SINCE, [p1Ledger, p3Ledger], ledgerPasses, [], {
      clearedFileIndices: new Set([0]),
      clearedFindingFiles: new Set([p1Real]),
    });
    expect(withClear.unrecorded).toBeUndefined();
    expect(withClear.open).toBeUndefined();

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
