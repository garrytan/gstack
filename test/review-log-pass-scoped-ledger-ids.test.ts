/**
 * End-to-end tests for pass-scoped ledger_id validation in gstack-review-log,
 * legacy multi-pass bare-ID handling in gstack-review-scope summary, and
 * agreement between gstack-review-read (ruledOn) and gstack-ship-receipt write
 * (unruledOpenBlockers) on Pass 3's true fingerprint.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { collect, readJsonl, recordJudgment, type JudgedLine, type MergedLine } from '../lib/review-ledger';
import { promptHash } from '../lib/review-brief-check';
import { extractReceipt } from '../lib/ship-receipt';
import { seedRecordedReview } from './helpers/recorded-review-fixture';
import { RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';
import { answeredByReviewer, confirmed, readerAnswerRow } from './helpers/reviewer-answer';

setDefaultTimeout(120_000);
const BIN = path.dirname(RELEASE);
const fxs: ShipFx[] = [];
afterEach(() => { while (fxs.length) fxs.pop()!.cleanup(); });

const OWNER_REF = 'APPROVAL-1:2026-12-01T10:00:00Z';
const UNDOABLE = ['--can-be-undone', '--read-in-full'];

function writeLedgerPass(dir: string, readers: Array<[string, string]>, tree?: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const ledger = path.join(dir, 'review-ledger.jsonl');
  const mergedFile = path.join(dir, 'merged.jsonl');
  fs.writeFileSync(mergedFile, '');
  for (const [reader, output] of readers) {
    if (!tree) { expect(collect(ledger, reader, output, mergedFile).review).toBe(true); continue; }
    const [brief, reply] = [path.join(dir, `${reader}.prompt.md`), path.join(dir, `${reader}.out`)];
    fs.writeFileSync(brief, 'Review the diff.\n');
    const text = `REVIEWED_TREE: ${tree}\n\n${output}\n`;
    fs.writeFileSync(reply, text);
    const [sha256, at] = [promptHash('Review the diff.\n'), new Date().toISOString()];
    for (const e of [{ event: 'rendered', role: reader, name: null, file: brief, bytes: 17, pass: path.basename(dir), stage: 'specialists', tree, verdict: 1 }, { event: 'sent', rendered: sha256, match: true }]) {
      fs.appendFileSync(ledger, JSON.stringify({ ...e, reader, sha256, at }) + '\n');
    }
    expect(collect(ledger, reader, text, mergedFile, reply, undefined, { expected: tree, reported: tree, ok: true, moved: false }).review).toBe(true);
  }
  const merged = readJsonl<MergedLine>(mergedFile);
  const judged: JudgedLine[] = merged.map(m => ({ id: m.id, severity: m.label }));
  const judgedFile = path.join(dir, 'judged.jsonl');
  fs.writeFileSync(judgedFile, judged.map(j => JSON.stringify(j) + '\n').join(''));
  expect(recordJudgment(ledger, merged, judged, judgedFile, mergedFile).ok).toBe(true);
  return ledger;
}

function makeEnvRun(f: ShipFx) {
  return (bin: string, args: string[]) => f.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
}

function readReviewRows(run: ReturnType<typeof makeEnvRun>): Record<string, any>[] {
  const out = run('gstack-review-read', []).stdout;
  return out.split('\n---CONFIG---')[0]!.split('\n').flatMap(l => {
    try { const v = JSON.parse(l); return v && typeof v === 'object' ? [v] : []; } catch { return []; }
  });
}

function logFileOf(f: ShipFx, run: ReturnType<typeof makeEnvRun>): string {
  const slug = run('gstack-slug', ['--get', 'REPO_SLUG']).stdout.trim();
  const branch = run('gstack-slug', ['--get', 'BRANCH']).stdout.trim();
  const dir = path.join(f.state, 'projects', slug);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${branch}-reviews.jsonl`);
}

function startFilesOf(f: ShipFx, run: ReturnType<typeof makeEnvRun>): string[] {
  const slug = run('gstack-slug', ['--get', 'REPO_SLUG']).stdout.trim();
  const dir = path.join(f.state, 'projects', slug, '.review-starts');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

function padLines(n: number, label: string): string {
  return Array.from({ length: n }, (_, i) => `export const ${label}_${i + 1} = ${i + 1};`).join('\n') + '\n';
}

/** A review row at `head` that answers earlier findings by id, as docs/review-policy.md#what-closes-a-finding asks. */
const answerRow = (head: string, tree: string, timestamp: string, ids: string[]) => JSON.stringify({
  skill: 'adversarial-review', via: 'ship', timestamp, commit: head.slice(0, 7), commit_full: head, tree, wtree: tree,
  completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, source: 'claude', phase: 'adversarial',
  review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree, started_at: timestamp },
  findings: ids.map(fingerprint => ({
    fingerprint, severity: 'CRITICAL', blocking: true, action: 'fixed', status: 'verified_closed', untestable: 'a canned answer has no test to run',
    evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: fingerprint, verification_receipt: 'adversarial-native: read the fixed line' },
  })),
}) + '\n';

describe('pass-scoped ledger_id CLI enforcement and end-to-end receipt agreement', () => {
  test('gstack-review-log rejects bare ledger_id, writes nothing, preserves start token, and accepts pass-qualified retry', () => {
    const f = shipFixture({ 'src/b.ts': padLines(25, 'base') }, { 'src/b.ts': padLines(25, 'feat') });
    fxs.push(f);
    const run = makeEnvRun(f);

    const start = run('gstack-review-log', ['--start', 'review']);
    expect(start.status, start.stderr).toBe(0);
    const token = start.stdout.trim();

    const barePayload = JSON.stringify({
      skill: 'review',
      timestamp: new Date().toISOString(),
      via: 'ship',
      pass: 3,
      review_scope: 'frozen',
      completed: true,
      converged: false,
      status: 'issues_found',
      issues_found: 1,
      critical: 1,
      informational: 0,
      findings: [{
        fingerprint: 'src/b.ts:20:skipped-transition',
        severity: 'CRITICAL',
        blocking: true,
        action: 'open',
        raised_by: 'specialist',
        ledger_id: 'specialist-batched#1',
      }],
    });
    const rejected = run('gstack-review-log', [barePayload, '--finish', token]);
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('p3/specialist-batched#1');
    expect(readReviewRows(run)).toEqual([]);
    expect(startFilesOf(f, run)).toEqual([`${token}.json`]);

    // Retrying with the pass-qualified id succeeds and consumes the preserved token.
    const qualifiedPayload = barePayload.replace('"specialist-batched#1"', '"p3/specialist-batched#1"');
    const accepted = run('gstack-review-log', [qualifiedPayload, '--finish', token]);
    expect(accepted.status, accepted.stderr).toBe(0);
    const rows = readReviewRows(run);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.review_binding.state).toBe('incomplete');
    expect(rows[0]!.findings[0]!.ledger_id).toBe('p3/specialist-batched#1');
    expect(startFilesOf(f, run)).toEqual([]);
  });

  test('clean pass-prefixed multi-pass log: gstack-review-read and gstack-ship-receipt write agree on Pass 3 fingerprint with unbound=0', () => {
    const f = shipFixture(
      { 'src/a.ts': padLines(15, 'a0'), 'src/b.ts': padLines(25, 'b0') },
      { 'src/a.ts': padLines(15, 'a1'), 'src/b.ts': padLines(25, 'b1') },
    );
    fxs.push(f);
    const run = makeEnvRun(f);
    const since = new Date(Date.now() - 5_000).toISOString();
    const runDir = path.join(f.root, 'ship-run');
    const readTree = () => `${f.git('rev-parse', 'HEAD^{tree}').stdout.trim()} ${fs.realpathSync(f.work)}`;

    // Pass 1: finds and fixes src/a.ts:10
    const s1 = run('gstack-review-log', ['--start', 'review']).stdout.trim();
    writeLedgerPass(path.join(runDir, 'p1'), [
      ['specialist-batched', '[CRITICAL] src/a.ts:10 missing interaction state guard'],
    ], readTree());
    f.write({ 'src/a.ts': padLines(15, 'a2') });
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix pass 1 finding', '--trailer', 'Review-Finding: p1/specialist-batched#1 reader=specialist');
    expect(run('gstack-review-log', [JSON.stringify({
      skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen',
      completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0,
      findings: [{ fingerprint: 'src/a.ts:10:interaction-states', severity: 'CRITICAL', blocking: true, action: 'auto-fixed', raised_by: 'specialist', ledger_id: 'p1/specialist-batched#1' }],
    }), '--finish', s1]).status).toBe(0);

    // Pass 2: clean
    const s2 = run('gstack-review-log', ['--start', 'review']).stdout.trim();
    writeLedgerPass(path.join(runDir, 'p2'), [['specialist-batched', 'NO FINDINGS']], readTree());
    expect(run('gstack-review-log', [JSON.stringify({
      skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 2, review_scope: 'frozen',
      completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [answeredByReviewer(f, { fingerprint: 'src/a.ts:10:interaction-states', severity: 'CRITICAL', blocking: true })],
    }), '--finish', s2]).status).toBe(0);

    // Pass 3: leaves src/b.ts:20 open
    const s3 = run('gstack-review-log', ['--start', 'review']).stdout.trim();
    writeLedgerPass(path.join(runDir, 'p3'), [
      ['specialist-batched', '[CRITICAL] src/b.ts:20 skipped state transition'],
    ], readTree());
    expect(run('gstack-review-log', [JSON.stringify({
      skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 3, review_scope: 'frozen',
      completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
      findings: [{ fingerprint: 'src/b.ts:20:skipped-transition', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'specialist', ledger_id: 'p3/specialist-batched#1' }],
    }), '--finish', s3]).status).toBe(0);

    const head = f.git('rev-parse', 'HEAD').stdout.trim();
    const loopFile = path.join(f.root, 'loop.json');
    const sum = run('gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.stderr).toBe(EXIT.ok);
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop).toMatchObject({ passes: 3, blocking_found: 2, fixed: 1, open: [{ id: 'p3/specialist-batched#1', fingerprint: 'src/b.ts:20:skipped-transition' }] });
    expect(loop.unbound).toBeUndefined();
    expect(loop.unrecorded).toBeUndefined();

    const body = path.join(f.root, 'body.md');
    fs.writeFileSync(body, 'Fixes a state transition.\n');
    const refused = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    expect(refused.stderr).toContain('p3/specialist-batched#1');

    // Owner rules Pass 3's true fingerprint: BOTH gstack-review-read and gstack-ship-receipt write agree.
    const ruled = run('gstack-approvals', ['rule', '--finding', 'src/b.ts:20:skipped-transition', '--head', head, '--reason', 'disclosed note', '--words', 'accept as note', '--by', 'owner', '--owner-ref', OWNER_REF]);
    expect(ruled.status, ruled.stderr).toBe(0);

    const pass3Row = readReviewRows(run).at(-1)!;
    expect(pass3Row.review_freshness.status).toBe('CURRENT');

    const rulingsOut = run('gstack-approvals', ['rulings']).stdout.trim();
    fs.writeFileSync(body, `Fixes a state transition.\n\n${rulingsOut}\n`);
    seedRecordedReview({ work: f.work, env: { GSTACK_STATE_ROOT: f.state }, root: f.root, run: runDir, pass: 3, voices: true, at: since, row: null, outsideVoice: true });
    const written = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(written.status, written.stderr).toBe(EXIT.ok);
    expect(extractReceipt(fs.readFileSync(body, 'utf8')).receipt?.review_loop).toMatchObject({ passes: 3, blocking_found: 2, fixed: 1 });
  });

  test('unambiguous legacy bare-ID multi-pass log binds cleanly and agrees between gstack-review-read and gstack-ship-receipt write', () => {
    const f = shipFixture(
      { 'src/a.ts': padLines(15, 'a0'), 'src/b.ts': padLines(25, 'b0') },
      { 'src/a.ts': padLines(15, 'a1'), 'src/b.ts': padLines(25, 'b1') },
    );
    fxs.push(f);
    const run = makeEnvRun(f);
    const since = new Date(Date.now() - 5_000).toISOString();
    const runDir = path.join(f.root, 'legacy-run');

    writeLedgerPass(path.join(runDir, 'p1'), [
      ['specialist-batched', '[CRITICAL] src/a.ts:10 missing interaction state guard'],
    ]);
    const commit1 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree1 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    f.write({ 'src/a.ts': padLines(15, 'a2') });
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix pass 1 issue');
    const commit2 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree2 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    writeLedgerPass(path.join(runDir, 'p2'), [['specialist-batched', 'NO FINDINGS']]);
    writeLedgerPass(path.join(runDir, 'p3'), [
      ['specialist-batched', '[CRITICAL] src/b.ts:20 skipped state transition'],
    ]);

    // Write a legacy reviews.jsonl directly with bare ledger_ids across passes 1 and 3.
    const t0 = Date.parse(since);
    const ts = (sec: number) => new Date(t0 + sec * 1000).toISOString();
    const legacyRows = [
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(1),
        commit: commit1.slice(0, 7), commit_full: commit1, tree: tree1, wtree: tree1,
        completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        review_binding: { state: 'changed', start_wtree: tree1, end_wtree: tree2, started_at: ts(1) },
        findings: [{ fingerprint: 'src/a.ts:10:interaction-states', severity: 'CRITICAL', blocking: true, action: 'auto-fixed', raised_by: 'specialist', ledger_id: 'specialist-batched#1' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: ts(2),
        commit: commit2.slice(0, 7), commit_full: commit2, tree: tree2, wtree: tree2,
        completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        review_binding: { state: 'verified', start_wtree: tree2, end_wtree: tree2, started_at: ts(2) },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 3, review_scope: 'frozen', timestamp: ts(3),
        commit: commit2.slice(0, 7), commit_full: commit2, tree: tree2,
        completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
        review_binding: { state: 'incomplete', start_wtree: tree2, end_wtree: tree2, started_at: ts(3) },
        findings: [{ fingerprint: 'src/b.ts:20:skipped-transition', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'specialist', ledger_id: 'specialist-batched#1' }],
      },
    ];
    fs.writeFileSync(logFileOf(f, run), legacyRows.map(r => JSON.stringify(r) + '\n').join(''));

    const loopFile = path.join(f.root, 'legacy-loop.json');
    const sum = run('gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.stderr).toBe(EXIT.ok);
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop).toMatchObject({
      passes: 3,
      blocking_found: 2,
      fixed: 1,
      open: [{ id: 'p3/specialist-batched#1', fingerprint: 'src/b.ts:20:skipped-transition' }],
    });
    expect(loop.unbound).toBeUndefined();
    expect(loop.unrecorded).toBeUndefined();

    // Ruling Pass 1's stale fingerprint or the bare id does NOT close Pass 3.
    const body = path.join(f.root, 'body.md');
    expect(run('gstack-approvals', ['rule', '--finding', 'src/a.ts:10:interaction-states', '--head', commit2, '--reason', 'wrong finding', '--words', 'note', '--by', 'owner', '--owner-ref', OWNER_REF]).status).toBe(0);
    expect(run('gstack-approvals', ['rule', '--finding', 'specialist-batched#1', '--head', commit2, '--reason', 'bare id', '--words', 'note', '--by', 'owner', '--owner-ref', OWNER_REF]).status).toBe(0);
    fs.writeFileSync(body, `Fixes a state transition.\n\n${run('gstack-approvals', ['rulings']).stdout.trim()}\n`);
    const stillRefused = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(stillRefused.status, stillRefused.stderr).toBe(EXIT.refused);
    expect(stillRefused.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    expect(stillRefused.stderr).toContain('p3/specialist-batched#1');
    expect(readReviewRows(run).at(-1)!.review_freshness.status).toBe('UNVERIFIED');

    // Ruling Pass 3's true fingerprint clears BOTH gstack-review-read and gstack-ship-receipt write.
    expect(run('gstack-approvals', ['rule', '--finding', 'src/b.ts:20:skipped-transition', '--head', commit2, '--reason', 'accepted note', '--words', 'note', '--by', 'owner', '--owner-ref', OWNER_REF]).status).toBe(0);
    expect(readReviewRows(run).at(-1)!.review_freshness.status).toBe('CURRENT');
    const rulingsOut = run('gstack-approvals', ['rulings']).stdout.trim();
    fs.writeFileSync(body, `Fixes a state transition.\n\n${rulingsOut}\n`);
    const written = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(written.status, written.stderr).toBe(EXIT.ok);
  });

  test('ambiguous legacy bare-ID log fails closed and never falsely returns REVIEW_CLEAR', () => {
    const f = shipFixture(
      { 'src/a.ts': padLines(15, 'a0'), 'src/b.ts': padLines(25, 'b0') },
      { 'src/a.ts': padLines(15, 'a1'), 'src/b.ts': padLines(25, 'b1') },
    );
    fxs.push(f);
    const run = makeEnvRun(f);
    const since = new Date(Date.now() - 5_000).toISOString();
    const runDir = path.join(f.root, 'ambiguous-run');

    writeLedgerPass(path.join(runDir, 'p1'), [['outside-voice', 'src/a.ts:10 missing check. Severity: Critical. Blocks: yes']]);
    const commit1 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree1 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    // Fix src/a.ts:10 ONLY (leaving src/b.ts:20 untouched!) and commit.
    f.write({ 'src/a.ts': padLines(15, 'a2') });
    f.git('add', '-A');
    f.git('commit', '-qm', 'touch only src/a.ts');
    const commit2 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree2 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    writeLedgerPass(path.join(runDir, 'p2'), [['outside-voice', 'src/b.ts:20 skipped transition. Severity: Critical. Blocks: yes']]);

    const t0 = Date.parse(since);
    const ts = (sec: number) => new Date(t0 + sec * 1000).toISOString();
    // Row 2 is an adversarial-review row WITHOUT pass (ambiguous bare outside-voice#1), followed by a clean review row on commit2.
    const legacyRows = [
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(1),
        commit: commit1.slice(0, 7), commit_full: commit1, tree: tree1, wtree: tree1,
        completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        review_binding: { state: 'changed', start_wtree: tree1, end_wtree: tree2, started_at: ts(1) },
        findings: [{ fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', blocking: true, action: 'fixed', raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }],
      },
      {
        skill: 'adversarial-review', via: 'ship', timestamp: ts(2),
        commit: commit1.slice(0, 7), commit_full: commit1, tree: tree1,
        completed: true, converged: false, status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational',
        review_binding: { state: 'incomplete', start_wtree: tree1, end_wtree: tree1, started_at: ts(2) },
        findings: [{ fingerprint: 'src/b.ts:20:outside-voice', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }],
      },
      readerAnswerRow({ commit: commit2, tree: tree2, timestamp: ts(3) }, ['src/a.ts:10:outside-voice']),
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: ts(3),
        commit: commit2.slice(0, 7), commit_full: commit2, tree: tree2, wtree: tree2,
        completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        review_binding: { state: 'verified', start_wtree: tree2, end_wtree: tree2, started_at: ts(3) },
        findings: [confirmed({ fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', blocking: true })],
      },
    ];
    fs.writeFileSync(logFileOf(f, run), legacyRows.map(r => JSON.stringify(r) + '\n').join(''));

    const loopFile = path.join(f.root, 'ambiguous-loop.json');
    const sum = run('gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.stderr).toBe(EXIT.refused);
    expect(sum.stderr).toContain('REVIEW_UNRECORDED_BLOCKERS');
    expect(sum.stderr).toContain('REVIEW_SCOPE_UNBOUND:');
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop.open).toEqual(['src/b.ts:20:outside-voice']);
    expect(loop.unrecorded).toBe(1);
    expect(loop.unbound?.length).toBeGreaterThanOrEqual(1);

    // Must refuse with RECEIPT_BLOCKER_OPEN naming src/b.ts:20:outside-voice, NEVER falsely REVIEW_CLEAR via src/a.ts's fix.
    const body = path.join(f.root, 'body.md');
    fs.writeFileSync(body, 'Fixes a state transition.\n');
    const refused = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    expect(refused.stderr).toContain('src/b.ts:20:outside-voice');
    expect(refused.stderr).not.toContain('REVIEW_CLEAR:');
  });

  test('an unclassified open legacy voice row whose bare id names a ledger blocker refuses the receipt', () => {
    const f = shipFixture(
      { 'src/a.ts': padLines(15, 'a0'), 'src/b.ts': padLines(25, 'b0') },
      { 'src/a.ts': padLines(15, 'a1'), 'src/b.ts': padLines(25, 'b1') },
    );
    fxs.push(f);
    const run = makeEnvRun(f);
    const since = new Date(Date.now() - 5_000).toISOString();
    const runDir = path.join(f.root, 'unclassified-run');

    writeLedgerPass(path.join(runDir, 'p1'), [['outside-voice', 'src/b.ts:20 skipped transition. Severity: Critical. Blocks: yes']]);
    const commit1 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree1 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    const t0 = Date.parse(since);
    const ts = (sec: number) => new Date(t0 + sec * 1000).toISOString();
    // The voice row has no pass, no blocking flag and a severity below CRITICAL: nothing but its bare id ties it to the ledger blocker.
    const legacyRows = [
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(1),
        commit: commit1.slice(0, 7), commit_full: commit1, tree: tree1, wtree: tree1,
        completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        review_binding: { state: 'verified', start_wtree: tree1, end_wtree: tree1, started_at: ts(1) },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', timestamp: ts(2),
        commit: commit1.slice(0, 7), commit_full: commit1, tree: tree1,
        completed: true, converged: false, status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational',
        review_binding: { state: 'incomplete', start_wtree: tree1, end_wtree: tree1, started_at: ts(2) },
        findings: [{ fingerprint: 'src/b.ts:20:outside-voice', severity: 'High', action: 'open', raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }],
      },
    ];
    fs.writeFileSync(logFileOf(f, run), legacyRows.map(r => JSON.stringify(r) + '\n').join(''));

    const loopFile = path.join(f.root, 'unclassified-loop.json');
    const sum = run('gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.stderr).toBe(EXIT.refused);
    expect(sum.stderr).toContain('REVIEW_UNRECORDED_BLOCKERS');
    expect(sum.stderr).toContain('REVIEW_SCOPE_UNBOUND:');
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop.open).toEqual(['src/b.ts:20:outside-voice']);
    expect(loop.unrecorded).toBe(1);

    const body = path.join(f.root, 'body.md');
    fs.writeFileSync(body, 'Fixes a state transition.\n');
    const refused = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    expect(refused.stderr).toContain('src/b.ts:20:outside-voice');
  });

  test('shifted-line ruling matches a legacy bare-ID Pass 3 open blocker after edits above its line', () => {
    const f = shipFixture(
      { 'src/a.ts': padLines(15, 'a0'), 'src/b.ts': padLines(25, 'b0') },
      { 'src/a.ts': padLines(15, 'a1'), 'src/b.ts': padLines(25, 'b1') },
    );
    fxs.push(f);
    const run = makeEnvRun(f);
    const since = new Date(Date.now() - 5_000).toISOString();
    const runDir = path.join(f.root, 'shifted-run');

    writeLedgerPass(path.join(runDir, 'p1'), [['specialist-batched', '[CRITICAL] src/a.ts:10 first pass issue']]);
    const commit1 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree1 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    // Rule src/b.ts:20:skipped-transition at commit1, then insert 3 lines at the top of src/b.ts (shifting line 20 -> 23).
    expect(run('gstack-approvals', ['rule', '--finding', 'src/b.ts:20:skipped-transition', '--head', commit1, '--reason', 'accepted design tradeoff', ...UNDOABLE, '--words', 'note', '--by', 'owner', '--owner-ref', OWNER_REF]).status).toBe(0);
    f.write({ 'src/b.ts': ['// shifted 1', '// shifted 2', '// shifted 3', ...padLines(25, 'b1').split('\n')].join('\n') });
    f.git('add', '-A');
    f.git('commit', '-qm', 'insert header lines above ruled line');
    const commit2 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree2 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    writeLedgerPass(path.join(runDir, 'p2'), [['specialist-batched', '[CRITICAL] src/b.ts:23 skipped state transition']]);

    const t0 = Date.parse(since);
    const ts = (sec: number) => new Date(t0 + sec * 1000).toISOString();
    const legacyRows = [
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(1),
        commit: commit1.slice(0, 7), commit_full: commit1, tree: tree1, wtree: tree1,
        completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        review_binding: { state: 'changed', start_wtree: tree1, end_wtree: tree2, started_at: ts(1) },
        findings: [{ fingerprint: 'src/a.ts:10:first-issue', severity: 'CRITICAL', blocking: true, action: 'auto-fixed', raised_by: 'specialist', ledger_id: 'specialist-batched#1' }],
      },
      readerAnswerRow({ commit: commit2, tree: tree2, timestamp: ts(2) }, ['src/a.ts:10:first-issue']),
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: ts(2),
        commit: commit2.slice(0, 7), commit_full: commit2, tree: tree2,
        completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
        review_binding: { state: 'incomplete', start_wtree: tree2, end_wtree: tree2, started_at: ts(2) },
        findings: [confirmed({ fingerprint: 'src/a.ts:10:first-issue', severity: 'CRITICAL', blocking: true }), { fingerprint: 'src/b.ts:23:skipped-transition', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'specialist', ledger_id: 'specialist-batched#1' }],
      },
    ];
    fs.writeFileSync(logFileOf(f, run), legacyRows.map(r => JSON.stringify(r) + '\n').join(''));

    const loopFile = path.join(f.root, 'shifted-loop.json');
    const sum = run('gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.stderr).toBe(EXIT.ok);
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop.open).toEqual([{ id: 'p2/specialist-batched#1', fingerprint: 'src/b.ts:23:skipped-transition' }]);

    const body = path.join(f.root, 'body.md');
    fs.writeFileSync(body, `Inserts header lines.\n\n${run('gstack-approvals', ['rulings']).stdout.trim()}\n`);
    const written = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(written.status, written.stderr).toBe(EXIT.ok);
    expect(written.stderr).toContain('RULED_SHIFT: p2/specialist-batched#1 is src/b.ts:20:skipped-transition');
  });

  test('shifted-line ruling matches legacy bare-ID blockers in p1-voices and numeric-string passes', () => {
    const f = shipFixture(
      { 'src/a.ts': padLines(25, 'a0'), 'src/b.ts': padLines(25, 'b0') },
      { 'src/a.ts': padLines(25, 'a1'), 'src/b.ts': padLines(25, 'b1') },
    );
    fxs.push(f);
    const run = makeEnvRun(f);
    const since = new Date(Date.now() - 5_000).toISOString();
    const runDir = path.join(f.root, 'shifted-voices-run');

    const commit1 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree1 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    expect(run('gstack-approvals', ['rule', '--finding', 'src/a.ts:20:outside-voice', '--head', commit1, '--reason', 'accepted voice tradeoff', ...UNDOABLE, '--words', 'note', '--by', 'owner', '--owner-ref', OWNER_REF]).status).toBe(0);
    expect(run('gstack-approvals', ['rule', '--finding', 'src/b.ts:20:skipped-transition', '--head', commit1, '--reason', 'accepted string-pass tradeoff', ...UNDOABLE, '--words', 'note', '--by', 'owner', '--owner-ref', OWNER_REF]).status).toBe(0);

    // Shift both files down by 2 lines at commit2.
    f.write({
      'src/a.ts': ['// s1', '// s2', ...padLines(25, 'a1').split('\n')].join('\n'),
      'src/b.ts': ['// s1', '// s2', ...padLines(25, 'b1').split('\n')].join('\n'),
    });
    f.git('add', '-A');
    f.git('commit', '-qm', 'shift lines above ruled findings');
    const commit2 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree2 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    writeLedgerPass(path.join(runDir, 'p1-voices'), [['outside-voice', 'src/a.ts:22 voice note. Severity: Critical. Blocks: yes']]);
    writeLedgerPass(path.join(runDir, 'p2'), [['specialist-batched', '[CRITICAL] src/b.ts:22 skipped state transition']]);

    const t0 = Date.parse(since);
    const ts = (sec: number) => new Date(t0 + sec * 1000).toISOString();
    const legacyRows = [
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(1),
        commit: commit1.slice(0, 7), commit_full: commit1, tree: tree1, wtree: tree1,
        completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        review_binding: { state: 'verified', start_wtree: tree1, end_wtree: tree1, started_at: ts(1) },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 1, timestamp: ts(2),
        commit: commit2.slice(0, 7), commit_full: commit2, tree: tree2,
        completed: true, converged: false, status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational',
        review_binding: { state: 'incomplete', start_wtree: tree2, end_wtree: tree2, started_at: ts(2) },
        findings: [{ fingerprint: 'src/a.ts:22:outside-voice', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }],
      },
      {
        skill: 'review', via: 'ship', pass: '2', review_scope: 'frozen', timestamp: ts(3),
        commit: commit2.slice(0, 7), commit_full: commit2, tree: tree2,
        completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
        review_binding: { state: 'incomplete', start_wtree: tree2, end_wtree: tree2, started_at: ts(3) },
        findings: [{ fingerprint: 'src/b.ts:22:skipped-transition', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'specialist', ledger_id: 'specialist-batched#1' }],
      },
    ];
    fs.writeFileSync(logFileOf(f, run), legacyRows.map(r => JSON.stringify(r) + '\n').join(''));

    const loopFile = path.join(f.root, 'shifted-voices-loop.json');
    const sum = run('gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.stderr).toBe(EXIT.refused);
    expect(sum.stderr).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop.unbound).toBeUndefined();
    expect(loop.open).toEqual([
      { id: 'p1-voices/outside-voice#1', fingerprint: 'src/a.ts:22:outside-voice' },
      { id: 'p2/specialist-batched#1', fingerprint: 'src/b.ts:22:skipped-transition' },
    ]);

    const body = path.join(f.root, 'body.md');
    fs.writeFileSync(body, `Shifts lines above ruled findings.\n\n${run('gstack-approvals', ['rulings']).stdout.trim()}\n`);
    const refused = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.stderr).toContain('RULED_SHIFT: p2/specialist-batched#1 is src/b.ts:20:skipped-transition');
    const logged = fs.readFileSync(logFileOf(f, run), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    fs.writeFileSync(logFileOf(f, run), logged.map(r => JSON.stringify({ ...r, pass: Number(r.pass) }) + '\n').join(''));
    expect(run('gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile]).status).toBe(EXIT.ok);
    const written = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(written.status, written.stderr).toBe(EXIT.ok);
    expect(written.stderr).toContain('RULED_SHIFT: p1-voices/outside-voice#1 is src/a.ts:20:outside-voice');
    expect(written.stderr).toContain('RULED_SHIFT: p2/specialist-batched#1 is src/b.ts:20:skipped-transition');
  });

  test('legacy bare-ID open blocker still clears via clearByReview and clearByTrailer after verified repair', () => {
    const f = shipFixture(
      { 'src/a.ts': padLines(15, 'a0'), 'src/b.ts': padLines(15, 'b0') },
      { 'src/a.ts': padLines(15, 'a1'), 'src/b.ts': padLines(15, 'b1') },
    );
    fxs.push(f);
    const run = makeEnvRun(f);
    const since = new Date(Date.now() - 5_000).toISOString();
    const runDir = path.join(f.root, 'legacy-repair-run');

    writeLedgerPass(path.join(runDir, 'p1'), [
      ['outside-voice', 'src/a.ts:10 missing check. Severity: Critical. Blocks: yes'],
      ['specialist-batched', '[CRITICAL] src/b.ts:10 missing guard'],
    ]);
    const commit1 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree1 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    // Fix src/a.ts:10 without a trailer (clearByReview path) and fix src/b.ts:10 with a fingerprint trailer (clearByTrailer path).
    const linesA = padLines(15, 'a1').split('\n');
    linesA[9] = 'export const fixedLine10 = true;';
    f.write({ 'src/a.ts': linesA.join('\n') + '\n', 'src/b.ts': padLines(15, 'b2') });
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix legacy blockers\n\nReview-Finding: src/b.ts:10:missing-guard reader=specialist');
    const commit2 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree2 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    writeLedgerPass(path.join(runDir, 'p2'), [['specialist-batched', 'NO FINDINGS']]);

    const t0 = Date.parse(since);
    const ts = (sec: number) => new Date(t0 + sec * 1000).toISOString();
    const legacyRows = [
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(1),
        commit: commit1.slice(0, 7), commit_full: commit1, tree: tree1, wtree: tree1,
        completed: true, converged: false, status: 'issues_found', issues_found: 2, critical: 2, informational: 0,
        review_binding: { state: 'verified', start_wtree: tree1, end_wtree: tree1, started_at: ts(1) },
        findings: [
          { fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice', ledger_id: 'outside-voice#1' },
          { fingerprint: 'src/b.ts:10:missing-guard', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'specialist', ledger_id: 'specialist-batched#1' },
        ],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', range_base: null, timestamp: ts(2),
        commit: commit2.slice(0, 7), commit_full: commit2, tree: tree2, wtree: tree2,
        completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        review_binding: { state: 'verified', start_wtree: tree2, end_wtree: tree2, started_at: ts(2) },
        findings: [],
      },
    ];
    fs.writeFileSync(logFileOf(f, run), legacyRows.map(r => JSON.stringify(r) + '\n').join(''));

    const loopFile = path.join(f.root, 'legacy-repair-loop.json');
    const sum = run('gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.stderr).toBe(EXIT.ok);
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop.unbound).toBeUndefined();
    expect(loop.open).toEqual([
      { id: 'p1/outside-voice#1', fingerprint: 'src/a.ts:10:outside-voice' },
      { id: 'p1/specialist-batched#1', fingerprint: 'src/b.ts:10:missing-guard' },
    ]);

    fs.appendFileSync(logFileOf(f, run), answerRow(commit2, tree2, ts(3), ['src/a.ts:10:outside-voice', 'src/b.ts:10:missing-guard']));
    const body = path.join(f.root, 'body.md');
    fs.writeFileSync(body, 'Fixes legacy blockers.\n');
    const written = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(written.status, written.stderr).toBe(EXIT.ok);
    expect(written.stderr).toContain('REVIEW_CLEAR: p1/outside-voice#1');
    expect(written.stderr).toContain('TRAILER_CLEAR: p1/specialist-batched#1');
  });

  test('legacy bare review-fix-check blocker in a pN ledger directory still clears via shiftedRulings and clearByReview', () => {
    const f = shipFixture(
      { 'src/a.ts': padLines(25, 'a0') },
      { 'src/a.ts': padLines(25, 'a1') },
    );
    fxs.push(f);
    const run = makeEnvRun(f);
    const since = new Date(Date.now() - 5_000).toISOString();
    const runDir = path.join(f.root, 'fix-check-pn-run');

    const commit1 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree1 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    // Rule src/a.ts:20:fix-check at commit1, then shift lines above it by +2 at commit2.
    expect(run('gstack-approvals', ['rule', '--finding', 'src/a.ts:20:fix-check', '--head', commit1, '--reason', 'accepted fix-check note', ...UNDOABLE, '--words', 'note', '--by', 'owner', '--owner-ref', OWNER_REF]).status).toBe(0);
    f.write({ 'src/a.ts': ['// hdr1', '// hdr2', ...padLines(25, 'a1').split('\n')].join('\n') });
    f.git('add', '-A');
    f.git('commit', '-qm', 'shift header lines');
    const commit2 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree2 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    writeLedgerPass(path.join(runDir, 'p1'), [['specialist-batched', 'NO FINDINGS']]);
    // Fix-check ledger stored inside a p4/ directory (a supported layout).
    writeLedgerPass(path.join(runDir, 'p4'), [['fix-check', '[CRITICAL] src/a.ts:22 fix-check residual']]);

    const t0 = Date.parse(since);
    const ts = (sec: number) => new Date(t0 + sec * 1000).toISOString();
    const legacyRows = [
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(1),
        commit: commit1.slice(0, 7), commit_full: commit1, tree: tree1, wtree: tree1,
        completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        review_binding: { state: 'verified', start_wtree: tree1, end_wtree: tree1, started_at: ts(1) },
        findings: [],
      },
      {
        skill: 'review-fix-check', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: ts(2),
        commit: commit2.slice(0, 7), commit_full: commit2, tree: tree2, wtree: tree2,
        completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
        review_binding: { state: 'verified', start_wtree: tree2, end_wtree: tree2, started_at: ts(2) },
        findings: [{ fingerprint: 'src/a.ts:22:fix-check', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'fix-check', ledger_id: 'fix-check#1' }],
      },
    ];
    fs.writeFileSync(logFileOf(f, run), legacyRows.map(r => JSON.stringify(r) + '\n').join(''));

    const loopFile = path.join(f.root, 'fix-check-pn-loop.json');
    const sum = run('gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.stderr).toBe(EXIT.ok);
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop.unbound).toBeUndefined();
    expect(loop.open).toEqual([{ id: 'p4/fix-check#1', fingerprint: 'src/a.ts:22:fix-check' }]);

    const body = path.join(f.root, 'body.md');
    fs.writeFileSync(body, `Fixes residual.\n\n${run('gstack-approvals', ['rulings']).stdout.trim()}\n`);
    const written = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(written.status, written.stderr).toBe(EXIT.ok);
    expect(written.stderr).toContain('RULED_SHIFT: p4/fix-check#1 is src/a.ts:20:fix-check');
  });

  test('unambiguous legacy bare Review-Finding trailer clears normalized pN/<bare> blocker under a repeat-range clean review, while ambiguous or post-PR rows stay closed', () => {
    const f = shipFixture(
      { 'src/a.ts': padLines(20, 'a0') },
      { 'src/a.ts': padLines(20, 'a1') },
    );
    fxs.push(f);
    const run = makeEnvRun(f);
    const since = new Date(Date.now() - 5_000).toISOString();
    const runDir = path.join(f.root, 'legacy-bare-trailer');

    const commit1 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree1 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    writeLedgerPass(path.join(runDir, 'p1'), [['outside-voice', '[CRITICAL] src/a.ts:10 legacy bare finding']]);

    f.write({ 'src/a.ts': padLines(20, 'a2') });
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix legacy bare finding', '--trailer', 'Review-Finding: outside-voice#1 reader=outside-voice');
    const commit2 = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree2 = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    writeLedgerPass(path.join(runDir, 'p2'), [['specialist-batched', 'NO FINDINGS']]);

    const t0 = Date.parse(since);
    const ts = (sec: number) => new Date(t0 + sec * 1000).toISOString();
    const logPath = logFileOf(f, run);
    const baseRows = [
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(1),
        commit: commit1.slice(0, 7), commit_full: commit1, tree: tree1, wtree: tree1,
        completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
        review_binding: { state: 'verified', start_wtree: tree1, end_wtree: tree1, started_at: ts(1) },
        findings: [{ fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', range_base: commit1, timestamp: ts(2),
        commit: commit2.slice(0, 7), commit_full: commit2, tree: tree2, wtree: tree2,
        completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        review_binding: { state: 'verified', start_wtree: tree2, end_wtree: tree2, started_at: ts(2) },
        findings: [],
      },
    ];
    fs.writeFileSync(logPath, baseRows.map(r => JSON.stringify(r) + '\n').join(''));

    const loopFile = path.join(f.root, 'bare-trailer-loop.json');
    const sum = run('gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.stderr).toBe(EXIT.ok);
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop.open).toEqual([{ id: 'p1/outside-voice#1', fingerprint: 'src/a.ts:10:outside-voice' }]);
    expect(loop.fixed).toBe(1);

    fs.appendFileSync(logPath, answerRow(commit2, tree2, ts(3), ['src/a.ts:10:outside-voice']));
    const body = path.join(f.root, 'body.md');
    fs.writeFileSync(body, 'Fixes legacy bare trailer blocker.\n');
    const written = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r1', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(written.status, written.stderr).toBe(EXIT.ok);
    expect(written.stderr).toContain('TRAILER_CLEAR: p1/outside-voice#1');

    // Control 1: if another pass also used outside-voice#1 in the review log, a bare trailer is ambiguous and must refuse.
    const ambiguousRows = [
      { ...baseRows[0]!, findings: [{ fingerprint: 'src/other.ts:3:outside-voice', severity: 'CRITICAL', blocking: true, action: 'fixed', raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }] },
      { ...baseRows[0]!, pass: 2, timestamp: ts(1.5), review_binding: { state: 'verified', start_wtree: tree1, end_wtree: tree1, started_at: ts(1.5) } },
      { ...baseRows[1]!, pass: 3, timestamp: ts(3) },
    ];
    fs.writeFileSync(logPath, ambiguousRows.map(r => JSON.stringify(r) + '\n').join(''));
    fs.writeFileSync(loopFile, JSON.stringify({ passes: 3, blocking_found: 2, deferred: 0, fixed: 1, scope: 'frozen', open: [{ id: 'p2/outside-voice#1', fingerprint: 'src/a.ts:10:outside-voice' }] }));
    fs.writeFileSync(body, 'Ambiguous bare trailer.\n');
    const ambig = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r2', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(ambig.status).toBe(EXIT.refused);
    expect(ambig.stderr).toContain('RECEIPT_BLOCKER_OPEN');

    // Control 2: a pass-qualified raising row does not accept a bare trailer alias.
    const qualifiedRows = [
      { ...baseRows[0]!, findings: [{ fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice', ledger_id: 'p1/outside-voice#1' }] },
      baseRows[1]!,
    ];
    fs.writeFileSync(logPath, qualifiedRows.map(r => JSON.stringify(r) + '\n').join(''));
    fs.writeFileSync(loopFile, JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, fixed: 0, scope: 'frozen', open: [{ id: 'p1/outside-voice#1', fingerprint: 'src/a.ts:10:outside-voice' }] }));
    fs.writeFileSync(body, 'Qualified row with bare trailer.\n');
    const qual = run('gstack-ship-receipt', ['write', '--pr', '12', '--run', 'r3', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(qual.status).toBe(EXIT.refused);
    expect(qual.stderr).toContain('RECEIPT_BLOCKER_OPEN');
  });
});
