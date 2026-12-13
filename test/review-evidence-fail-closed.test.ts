/**
 * Fail-closed review-evidence enforcement across gstack-ship-receipt, gstack-review-scope,
 * and lib/review-evidence, plus clean clearing of trailer-fixed findings from summary.open.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { reviewFreshness } from '../lib/review-evidence';
import { collect, readJsonl, recordJudgment, type MergedLine } from '../lib/review-ledger';
import {
  extractReceipt,
  renderReceiptBlock,
  REVIEW_LOOP_REQUIRED_VERSION,
  validateReceipt,
} from '../lib/ship-receipt';
import { bindShippedReceipt } from '../lib/ship-receipt-depth';
import { cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

setDefaultTimeout(120_000);
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

function makeBranch(files: Record<string, string>, baseFiles?: Record<string, string>): FixtureRepo {
  const repo = makeFixtureRepo({ prefix: 'review-evidence-fc-', ...(baseFiles ? { baseFiles } : {}) });
  repos.push(repo);
  commit(repo, files);
  return repo;
}

function logDirFor(repo: FixtureRepo): string {
  const slug = runBin(repo, 'gstack-slug', ['--get', 'SLUG']).out.trim();
  const dir = path.join(repo.home, 'projects', slug);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeLedger(dir: string, entries: Array<[string, string]>): void {
  fs.mkdirSync(dir, { recursive: true });
  const ledger = path.join(dir, 'review-ledger.jsonl');
  const mergedFile = path.join(dir, 'merged.jsonl');
  fs.writeFileSync(mergedFile, '');
  for (const [reader, text] of entries) expect(collect(ledger, reader, text, mergedFile).review).toBe(true);
  const merged = readJsonl<MergedLine>(mergedFile);
  const judgedFile = path.join(dir, 'judged.jsonl');
  fs.writeFileSync(judgedFile, merged.map(m => JSON.stringify({ id: m.id, severity: m.label }) + '\n').join(''));
  expect(recordJudgment(ledger, merged, merged.map(m => ({ id: m.id, severity: m.label })), judgedFile, mergedFile).ok).toBe(true);
}

const targetedAt = (head: string) => JSON.stringify({
  classes: ['money', 'gate', 'auth', 'secret'], rules: 'r', brief_sha: 'a'.repeat(64),
  status: 'done', findings: 0, raised_by: 'targeted', head,
});

describe('Fix 1: required full/panel/gate receipts fail closed on missing or invalid review_loop', () => {
  test('write refuses omitted --review-loop on gate and full/code receipts; read/verify/queue reject post-cutoff receipts missing review_loop while preserving pre-cutoff receipts', () => {
    const repo = makeBranch({ 'lib/auth.js': 'export function verifyToken(t) { return Boolean(t); }\n' });
    const head = repo.git('rev-parse', 'HEAD');
    const body = path.join(repo.root, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nAuth guard.\n');

    const refused = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '10', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--review-targeted', targetedAt(head), '--body', body,
    ]);
    expect(refused.status).toBe(EXIT.fail);
    expect(refused.err).toContain('missing review_loop');
    expect(refused.err).toContain('(RECEIPT_INVALID)');

    const baseSha = repo.git('rev-parse', 'origin/main');
    const baseReceipt = {
      schema_version: 1 as const, pr: 10, head, version: '1.0.0', base: 'main',
      session_kind: 'unattended',
      review_depth: {
        depth: 'full' as const, mode: 'panel' as const, class: 'gate' as const,
        rules: 'r', reasons: ['auth'], risk: ['auth'], runtime_lines: 1, base: baseSha, registry: baseSha,
        gate_scan: { tagged: 0, head },
      },
      review_targeted: {
        classes: ['auth'], rules: 'r', brief_sha: 'a'.repeat(64), product_patch_id: 'b'.repeat(40),
        status: 'done' as const, findings: 0, raised_by: 'targeted',
      },
    };

    // Post-cutoff receipt missing review_loop fails read, verify, and queue binding.
    const postBody = path.join(repo.root, 'post.md');
    fs.writeFileSync(postBody, renderReceiptBlock({ ...baseReceipt, gstack_version: REVIEW_LOOP_REQUIRED_VERSION }));
    expect(runBin(repo, 'gstack-ship-receipt', ['read', '--body', postBody]).status).toBe(EXIT.fail);
    expect(runBin(repo, 'gstack-ship-receipt', ['verify', '--body', postBody]).status).toBe(EXIT.fail);
    const boundPost = bindShippedReceipt(repo.work, 'origin/main', fs.readFileSync(postBody, 'utf8'), '10', [head]);
    expect(boundPost.ok).toBe(false);

    // Pre-cutoff receipts (1.110.3.0, 1.111.0.0, absent gstack_version) remain accepted cleanly.
    for (const ver of ['1.110.3.0', '1.111.0.0', undefined]) {
      const legacyBody = path.join(repo.root, `legacy-${ver ?? 'absent'}.md`);
      const rec = ver ? { ...baseReceipt, gstack_version: ver } : baseReceipt;
      fs.writeFileSync(legacyBody, renderReceiptBlock(rec));
      expect(runBin(repo, 'gstack-ship-receipt', ['read', '--body', legacyBody]).status).toBe(EXIT.ok);
      expect(runBin(repo, 'gstack-ship-receipt', ['verify', '--body', legacyBody]).status).toBe(EXIT.ok);
      const bound = bindShippedReceipt(repo.work, 'origin/main', fs.readFileSync(legacyBody, 'utf8'), '10', [head]);
      expect(bound.ok, bound.ok ? '' : bound.message).toBe(true);
    }
  });

  test('write refuses unrecorded > 0, unbound > 0, and passes: 0; light, docs-only, lean, and carried receipts remain allowed without review_loop', () => {
    const codeRepo = makeBranch({ 'lib/auth.js': 'export function check(x) { return Boolean(x); }\n' });
    const codeHead = codeRepo.git('rev-parse', 'HEAD');
    for (const badLoop of [
      '{"passes":0,"blocking_found":0,"deferred":0}',
      '{"passes":1,"blocking_found":1,"deferred":0,"unrecorded":1}',
      '{"passes":1,"blocking_found":0,"deferred":0,"unbound":["missing pass"]}',
    ]) {
      const w = runBin(codeRepo, 'gstack-ship-receipt', [
        'write', '--pr', '11', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
        '--review-targeted', targetedAt(codeHead), '--review-loop', badLoop, '--json',
      ]);
      expect(w.status, badLoop).toBe(EXIT.fail);
      expect(w.err).toContain('(RECEIPT_INVALID)');
    }

    // Light code diff (<= 50 lines, no risk tokens), docs-only diff, and lean mode still write without --review-loop.
    const lightRepo = makeBranch({ 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' });
    const lightBody = path.join(lightRepo.root, 'light.md');
    expect(runBin(lightRepo, 'gstack-ship-receipt', ['write', '--pr', '20', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--body', lightBody]).status).toBe(EXIT.ok);
    commit(lightRepo, { 'test/extra.test.ts': 'export const ok = true;\n' });
    const carried = runBin(lightRepo, 'gstack-ship-receipt', ['carry', '--body', lightBody, '--base', 'main']);
    expect(carried.status, carried.err).toBe(EXIT.ok);
    expect(bindShippedReceipt(lightRepo.work, 'origin/main', fs.readFileSync(lightBody, 'utf8'), '20', [lightRepo.git('rev-parse', 'HEAD')]).ok).toBe(true);

    const docsRepo = makeBranch({ 'docs/guide.md': '# Guide\n\nPlain prose.\n' });
    expect(runBin(docsRepo, 'gstack-ship-receipt', ['write', '--pr', '21', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--json']).status).toBe(EXIT.ok);

    const leanRepo = makeBranch({ 'lib/auth.js': 'export function ok(t) { return Boolean(t); }\n' }, { '.gstack/ship-policy.json': JSON.stringify({ review: { panel: 'off' }, min_gstack_version: '1.94.30.0' }) + '\n' });
    expect(runBin(leanRepo, 'gstack-ship-receipt', ['write', '--pr', '22', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--review-targeted', targetedAt(leanRepo.git('rev-parse', 'HEAD')), '--json']).status).toBe(EXIT.ok);

    // Direct schema helper check: target-repo receipt.version never suppresses post-cutoff enforcement.
    const errors = validateReceipt({
      schema_version: 1, head: 'a'.repeat(40), base: 'main', version: '0.10.394',
      gstack_version: REVIEW_LOOP_REQUIRED_VERSION,
      review_depth: { depth: 'full', mode: 'panel', class: 'code', rules: 'r', reasons: ['code'], runtime_lines: 10, base: 'a'.repeat(40), registry: 'a'.repeat(40), gate_scan: { tagged: 0, head: 'a'.repeat(40) } },
    });
    expect(errors.some(e => e.path === 'ship-receipt.review_loop')).toBe(true);
  });
});

describe('Fix 2 & Fix 3: summary fails closed on unrecorded/unbound/missing/claimed-clean conflicts and clears trailer-fixed findings after Pass 2', () => {
  test('summary refuses unrecorded, unbound, REVIEW_ROWS_MISSING, and claimed-clean conflicts (and writes no --out); reviewFreshness flags claimed-clean ledger conflicts', () => {
    const repo = makeBranch({ 'lib/auth.js': 'export function guard(v) { return v; }\n' });
    const head = repo.git('rev-parse', 'HEAD');
    const tree = repo.git('rev-parse', 'HEAD^{tree}');
    const logFile = path.join(logDirFor(repo), `${repo.git('rev-parse', '--abbrev-ref', 'HEAD')}-reviews.jsonl`);
    const since = new Date(Date.now() - 60_000).toISOString();
    const ts = (s: number) => new Date(Date.parse(since) + s * 1000).toISOString();
    const cleanClaimed = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(5),
      commit: head.slice(0, 7), commit_full: head, tree, wtree: tree,
      completed: true, converged: true, status: 'clean', status_source: 'claimed',
      issues_found: 0, critical: 0, informational: 0, findings: [],
      review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree, started_at: ts(5) },
    };

    // Claimed clean row contradicting unlogged ledger blocker, even with a fix trailer.
    const runConflict = path.join(repo.root, 'run-conflict');
    writeLedger(path.join(runConflict, 'p1'), [['red-team', '[CRITICAL] lib/auth.js:1 missing null check']]);
    commit(repo, { 'lib/auth.js': 'export function guard(v) { return v ?? null; }\n' });
    repo.git('commit', '--amend', '-q', '-m', 'fix\n\nReview-Finding: p1/red-team#1 reader=red-team');
    fs.writeFileSync(logFile, JSON.stringify(cleanClaimed) + '\n');
    const outFile = path.join(repo.root, 'loop-conflict.json');
    const conflict = runBin(repo, 'gstack-review-scope', ['summary', '--since', since, '--run', runConflict, '--out', outFile, '--json']);
    expect(conflict.status).toBe(EXIT.refused);
    expect(conflict.err).toContain('claimed clean row (status_source=claimed) conflicts with unlogged ledger blocker(s)');
    expect(conflict.err).toContain('(REVIEW_SCOPE_LEDGER;');
    expect(fs.existsSync(outFile)).toBe(false);

    // reviewFreshness also returns UNVERIFIED when a claimed clean row omits mandatory ledger blockers or reports unresolved > 0.
    expect(reviewFreshness(cleanClaimed, tree, new Set(), new Set(), undefined, undefined, { ledgerBlockers: ['p1/red-team#1'] })?.status).toBe('UNVERIFIED');
    expect(reviewFreshness({ ...cleanClaimed, unresolved: 1 }, tree)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness(cleanClaimed, tree, new Set(), new Set(), undefined, undefined, { ledgerBlockers: [] })?.status).toBe('CURRENT');

    // Missing review-fix-check row fails closed.
    const runMissing = path.join(repo.root, 'run-missing');
    writeLedger(path.join(runMissing, 'p1'), [['red-team', 'NO FINDINGS']]);
    writeLedger(path.join(runMissing, 'fc'), [['fix-check', 'NO FINDINGS']]);
    const missOut = path.join(repo.root, 'loop-missing.json');
    const miss = runBin(repo, 'gstack-review-scope', ['summary', '--since', since, '--run', runMissing, '--out', missOut, '--json']);
    expect(miss.status).toBe(EXIT.refused);
    expect(miss.err).toContain('REVIEW_ROWS_MISSING:');
    expect(miss.err).toContain('(REVIEW_SCOPE_LEDGER;');
    expect(fs.existsSync(missOut)).toBe(false);
  });

  test('trailer-fixed blocker clears summary.open after a clean Pass 2 and still verifies ancestry on write', () => {
    const repo = makeBranch({ 'lib/auth.js': 'export function guard(v) { return v; }\n' });
    const head1 = repo.git('rev-parse', 'HEAD');
    const tree1 = repo.git('rev-parse', 'HEAD^{tree}');
    const logFile = path.join(logDirFor(repo), `${repo.git('rev-parse', '--abbrev-ref', 'HEAD')}-reviews.jsonl`);
    const since = new Date(Date.now() - 60_000).toISOString();
    const ts = (s: number) => new Date(Date.parse(since) + s * 1000).toISOString();
    const runDir = path.join(repo.root, 'run-clear');
    writeLedger(path.join(runDir, 'p1'), [['outside-voice', '[CRITICAL] lib/auth.js:1 missing null guard']]);
    const p1Rows = [
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(5),
        commit: head1.slice(0, 7), commit_full: head1, tree: tree1, wtree: tree1,
        completed: true, converged: true, status: 'clean', status_source: 'claimed',
        issues_found: 0, critical: 0, informational: 0, findings: [],
        review_binding: { state: 'verified', start_wtree: tree1, end_wtree: tree1, started_at: ts(5) },
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ts(10),
        commit: head1.slice(0, 7), commit_full: head1, tree: tree1,
        completed: true, converged: false, status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational',
        review_binding: { state: 'verified', start_wtree: tree1, end_wtree: tree1, started_at: ts(10) },
        findings: [{ fingerprint: 'lib/auth.js:1:outside-voice', severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice', ledger_id: 'p1/outside-voice#1' }],
      },
    ];
    commit(repo, { 'lib/auth.js': 'export function guard(v) { return v ?? null; }\n' });
    repo.git('commit', '--amend', '-q', '-m', 'fix null guard\n\nReview-Finding: p1/outside-voice#1 reader=outside-voice');
    const head2 = repo.git('rev-parse', 'HEAD');
    const tree2 = repo.git('rev-parse', 'HEAD^{tree}');

    // Before Pass 2: stays open even with trailer.
    fs.writeFileSync(logFile, p1Rows.map(r => JSON.stringify(r) + '\n').join(''));
    const beforePass2 = JSON.parse(runBin(repo, 'gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--json']).out);
    expect(beforePass2.open).toEqual([{ id: 'p1/outside-voice#1', fingerprint: 'lib/auth.js:1:outside-voice' }]);

    // After Pass 2 clean: cleared from summary.open into trailer_fixed, and write verifies + binds cleanly.
    writeLedger(path.join(runDir, 'p2'), [['specialist-batched', 'NO FINDINGS']]);
    const p2Row = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', range_base: null, timestamp: ts(20),
      commit: head2.slice(0, 7), commit_full: head2, tree: tree2, wtree: tree2,
      completed: true, converged: true, status: 'clean', status_source: 'claimed',
      issues_found: 0, critical: 0, informational: 0, findings: [],
      review_binding: { state: 'verified', start_wtree: tree2, end_wtree: tree2, started_at: ts(20) },
    };
    fs.writeFileSync(logFile, [...p1Rows, p2Row].map(r => JSON.stringify(r) + '\n').join(''));
    const loopFile = path.join(repo.root, 'loop-pass2.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopFile, '--json']);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop.open).toBeUndefined();
    expect(loop.fixed).toBe(1);
    expect(loop.trailer_fixed).toEqual([{ id: 'p1/outside-voice#1', fingerprint: 'lib/auth.js:1:outside-voice' }]);

    const body = path.join(repo.root, 'body-ok.md');
    fs.writeFileSync(body, '## Summary\n\nFixed auth guard.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '14', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--review-loop', '@' + loopFile, '--review-targeted', targetedAt(head2), '--body', body,
    ]);
    expect(w.status, w.err).toBe(EXIT.ok);
    expect(w.err).toContain('TRAILER_CLEAR: p1/outside-voice#1');
    expect(extractReceipt(fs.readFileSync(body, 'utf8')).receipt?.cleared_by_trailer).toHaveLength(1);
  });
});
