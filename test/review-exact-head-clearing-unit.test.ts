import { afterEach, describe, expect, test } from 'bun:test';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  collapseVerifiedCleanPassRowsInPlace,
  dedupeVerifiedCleanPassRows,
  isGateFinding,
  isRealInside,
  isVerifiedCleanPassRow,
} from '../lib/review-clean-row-dedupe';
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
