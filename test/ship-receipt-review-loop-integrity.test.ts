/**
 * Prospective ship-receipt review-loop integrity contracts:
 * - Omitted --review-loop (and 0-pass loops) refused on required write, verify, carry, and ship-queue.
 * - Valid exemptions (platform, base_red, conditional train slots, pre-fix legacy reads) stay accepted.
 * - Unattended light/code/panel hand-composed inline --review-loop after stale/scoped reviews and an
 *   unreviewed product commit (no run_manifest) refused by write, verify, and ship-queue ready.
 * - unrecorded > 0 (raw ledger blockers + claimed clean row) marked UNVERIFIED and refused by write.
 * - REVIEW_ROWS_MISSING (unlogged P1 ledger with raw blockers + P2 row) not silently voided and refused.
 * - DIFF_BASE vs promised next=full, judge_merged_not_collected, duplicate fresh --start dispatch
 *   inflation, and --no-ledger bypass on unattended panel runs refused.
 * - read --check-prose catches prose review-loop counter claims when review_loop is absent.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT, type ShipReceipt } from '../lib/headless-artifacts';
import { summarizeReviewLoop, ledgerPass } from '../lib/review-scope';
import { ledgerBlockers } from '../lib/review-ledger';
import { promptHash } from '../lib/review-brief';
import { checkReceiptProse, proseLine } from '../lib/ship-receipt-prose';
import { bindShippedReceipt, receiptReviewAtHead } from '../lib/ship-receipt-depth';
import { REVIEW_POLICY_KEY_VERSION } from '../lib/ship-policy';
import { carryReceipt, extractReceipt, orderReceipt, placeReceipt, renderReceiptBlock } from '../lib/ship-receipt';
import { reviewFreshness } from '../lib/review-evidence';
import { claimedCleanConflicts, inspectLedgerIntegrity, ledgerRawBlockerCountByPass } from '../lib/review-scope-integrity';
import { hasCoveringWholePrPass } from '../lib/review-row-coverage';
import { REVIEW_LOOP_ENFORCE_VERSION, findCurrentFullReviewRow, isLegacyReceipt, readLiveReviewRows, requiresReviewLoop, reviewLoopProblems } from '../lib/ship-receipt-loop';
import { spawnSync } from '../lib/spawn-sync';
import { bindTrainReceipt } from '../crew/lib/ship-queue-train-gate';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { writeVerifiedPassLedger } from './helpers/review-loop-fixture';
import { ghQueueShim } from './helpers/ship-queue-fixture';

setDefaultTimeout(60_000);
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const SINCE = '2026-12-01T00:00:00Z';
const at = (min: number) => new Date(Date.parse(SINCE) + min * 60_000).toISOString();

function depthObj(head: string, base: string, extra: Partial<NonNullable<ShipReceipt['review_depth']>> = {}): NonNullable<ShipReceipt['review_depth']> {
  return {
    depth: 'light',
    class: 'code',
    mode: 'panel',
    runtime_lines: 25,
    risk: [],
    reasons: [],
    rules: 'r1',
    base,
    registry: null,
    gate_scan: { tagged: 0, head },
    ...extra,
  };
}

function writeLedger(
  dir: string,
  passName: string,
  events: Array<Record<string, unknown>>,
): string {
  const passDir = path.join(dir, passName);
  fs.mkdirSync(passDir, { recursive: true });
  const file = path.join(passDir, 'review-ledger.jsonl');
  fs.writeFileSync(file, events.map(e => JSON.stringify(e) + '\n').join(''));
  return file;
}

function writeCleanPassLedger(dir: string, passName: string, min: number, extra: Array<Record<string, unknown>> = [], tree?: string): string {
  return writeVerifiedPassLedger(dir, passName, [{ reader: 'specialist-batched', at: at(min) }], { extraEvents: extra, tree }).ledger;
}

function makeCodeBranch(
  prefix: string,
  files: Record<string, string>,
  opts: { policy?: Record<string, unknown> } = {},
): FixtureRepo {
  const repo = makeFixtureRepo({ prefix, ...(opts.policy ? { policy: opts.policy } : {}) });
  repos.push(repo);
  repo.git('checkout', '-qb', 'feat');
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(repo.work, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  repo.git('add', '-A');
  repo.git('commit', '-qm', 'feat: add feature change');
  return repo;
}

function logVerifiedReview(
  repo: FixtureRepo,
  payload: Record<string, unknown>,
  findingsFile?: string,
): void {
  const start = runBin(repo, 'gstack-review-log', ['--start', 'review']);
  expect(start.status, start.err).toBe(EXIT.ok);
  const token = start.out.trim().split('\n')[0]!;
  const args = [
    JSON.stringify({
      skill: 'review',
      timestamp: at(10),
      status: 'clean',
      issues_found: 0,
      critical: 0,
      informational: 0,
      quality_score: 9.5,
      specialists: { testing: { dispatched: true, findings: 0, critical: 0, informational: 0 } },
      findings: [],
      commit: repo.git('rev-parse', '--short', 'HEAD'),
      via: 'ship',
      completed: true,
      converged: true,
      cycles: 0,
      pass: 1,
      review_scope: 'frozen',
      range_base: null,
      ...payload,
    }),
    '--finish',
    token,
    ...(findingsFile ? ['--findings', findingsFile] : []),
  ];
  const fin = runBin(repo, 'gstack-review-log', args);
  expect(fin.status, fin.err).toBe(EXIT.ok);
}

describe('1. omitted --review-loop refused across write, verify, carry, and ship-queue', () => {
  test('unattended full/gate/panel diff refuses write when --review-loop is omitted and writes nothing', () => {
    const repo = makeCodeBranch('rl-omit-gate-', {
      'bin/guard-tool': '#!/usr/bin/env bash\necho ok\n',
    });
    const body = path.join(repo.root, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nAdds guard tool.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '10', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended', '--body', body,
    ]);
    expect(w.status).toBe(EXIT.refused);
    expect(w.err).toContain('RECEIPT_REVIEW_LOOP_MISSING');
    expect(fs.readFileSync(body, 'utf8')).toBe('## Summary\n\nAdds guard tool.\n');
  });

  test('crafted live receipt lacking review_loop is refused by verify, carry, and bindShippedReceipt', () => {
    const repo = makeCodeBranch('rl-omit-queue-', {
      'src/calc.ts': Array.from({ length: 25 }, (_, i) => `export const n${i} = ${i};`).join('\n') + '\n',
    });
    const head = repo.git('rev-parse', 'HEAD');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');
    const forged: Partial<ShipReceipt> = {
      schema_version: 1,
      pr: 11,
      head,
      version: '1.2.4.0',
      base: 'main',
      session_kind: 'unattended',
      head_tree: headTree,
      gstack_version: REVIEW_LOOP_ENFORCE_VERSION,
      review_depth: depthObj(head, repo.git('rev-parse', 'origin/main')),
    };
    const body = placeReceipt('## Summary\n\nChange.\n', orderReceipt(forged));
    const bodyFile = path.join(repo.root, 'forged.md');
    fs.writeFileSync(bodyFile, body);

    const v = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', bodyFile, '--json']);
    expect(v.status).toBe(EXIT.fail);

    const bound = bindShippedReceipt(repo.work, 'origin/main', body, '11', [head]);
    expect(bound.ok).toBe(false);
    if (!bound.ok) expect(bound.code).toBe('RECEIPT_REVIEW_LOOP_MISSING');

    fs.mkdirSync(path.join(repo.work, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo.work, 'test/calc.test.ts'), 'export const t = 1;\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'test: add test');
    const carried = runBin(repo, 'gstack-ship-receipt', ['carry', '--body', bodyFile, '--base', 'main']);
    expect(carried.status).toBe(EXIT.refused);
    expect(carried.err).toContain('RECEIPT_REVIEW_LOOP_MISSING');
  });

  test('interactive light/code/panel fresh write also refuses omitted --review-loop', () => {
    const repo = makeCodeBranch('rl-omit-interactive-', {
      'src/helper.ts': 'export const add = (a: number, b: number) => a + b;\n',
    });
    const body = path.join(repo.root, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nAdds helper.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '16', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'interactive', '--body', body,
    ]);
    expect(w.status).toBe(EXIT.refused);
    expect(w.err).toContain('RECEIPT_REVIEW_LOOP_MISSING');
  });
});

describe('2. valid exemptions and true historical reads remain accepted', () => {
  test('base_red pause writes cleanly and rides conditional train slots', () => {
    const repo = makeCodeBranch('rl-base-red-', {
      'src/app.ts': 'export const ok = true;\n',
    });
    const head = repo.git('rev-parse', 'HEAD');
    const pauseFile = path.join(repo.root, 'pause.json');
    fs.writeFileSync(pauseFile, JSON.stringify({
      schema_version: 1,
      kind: 'base-red-pause',
      branch: 'feat',
      head,
      base: 'main',
      base_sha: repo.git('rev-parse', 'origin/main'),
      lane: 'unit',
      cases: [{ id: 'case-1', file: 'test/other.test.ts', signature: 'expected 1 got 2' }],
      created_at: '2026-12-01T00:00:00Z',
      expires_at: '2026-12-31T00:00:00Z',
    }));
    const bodyFile = path.join(repo.root, 'body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nPaused on red base.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '12', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended', '--base-red', pauseFile, '--body', bodyFile,
    ]);
    expect(w.status, w.err).toBe(EXIT.ok);
    const body = fs.readFileSync(bodyFile, 'utf8');
    const normal = bindShippedReceipt(repo.work, 'origin/main', body, '12', [head]);
    expect(normal.ok).toBe(false);
    if (!normal.ok) expect(normal.code).toBe('QUEUE_RECEIPT_CONDITIONAL');
    const trainCond = bindTrainReceipt(repo.work, 'origin/main', body, '12', [head], true);
    expect(trainCond.ok, trainCond.ok ? '' : trainCond.message).toBe(true);
  });

  test('platform-review exemption writes cleanly without --review-loop and passes verify', () => {
    const repo = makeFixtureRepo({
      prefix: 'rl-platform-',
      policy: {
        ...BASE_POLICY,
        min_gstack_version: REVIEW_POLICY_KEY_VERSION,
        review: { platform: 'on' },
      },
    });
    repos.push(repo);
    repo.git('checkout', '-qb', 'docs-platform');
    fs.writeFileSync(path.join(repo.work, 'README.md'), '# Updated docs\n');
    repo.git('add', 'README.md');
    repo.git('commit', '-qm', 'docs: update readme');
    const head = repo.git('rev-parse', 'HEAD');
    const body = path.join(repo.root, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nDocs update.\n');
    const fakeBin = path.join(repo.root, 'fake-gh-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, 'gh'),
      `#!/bin/sh\ncase "$1" in\n  pr) echo '{"number":15,"body":""}' ;;\n  repo) echo 'PRIVATE' ;;\n  api) echo '[[{"id":99,"user":{"login":"capy-ai[bot]"},"commit_id":"${head}","state":"COMMENTED"}]]' ;;\nesac\n`,
      { mode: 0o755 },
    );
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '15', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended', '--platform-review', '99', '--body', body,
    ], { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` });
    expect(w.status, w.err).toBe(EXIT.ok);
    const parsed = extractReceipt(fs.readFileSync(body, 'utf8')).receipt!;
    expect(parsed.review_depth?.depth).toBe('platform');
    expect(parsed.review_loop).toBeUndefined();
    const v = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', body, '--base', 'main']);
    expect(v.status, v.err).toBe(EXIT.ok);
  });

  test('pre-fix historical receipts stay readable and accepted on verify and bindShippedReceipt', () => {
    const repo = makeCodeBranch('rl-legacy-', {
      'src/legacy.ts': 'export const x = 1;\n',
    });
    const head = repo.git('rev-parse', 'HEAD');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');
    const baseSha = repo.git('rev-parse', 'origin/main');
    const legacyPreDepth = placeReceipt('## Summary\n', orderReceipt({ schema_version: 1, pr: 13, head, base: 'main' }));
    expect(bindShippedReceipt(repo.work, 'origin/main', legacyPreDepth, '13', [head]).ok).toBe(true);

    const preFixVersion = placeReceipt('## Summary\n', orderReceipt({
      schema_version: 1,
      pr: 14,
      head,
      base: 'main',
      session_kind: 'unattended',
      head_tree: headTree,
      gstack_version: '1.110.2.0',
      review_depth: depthObj(head, baseSha, { runtime_lines: 1 }),
    }));
    const preFixFile = path.join(repo.root, 'prefix.md');
    fs.writeFileSync(preFixFile, preFixVersion);
    const v = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', preFixFile, '--json']);
    expect(v.status, v.err).toBe(EXIT.ok);
    expect(JSON.parse(v.out)).toMatchObject({ ok: true, legacy: true });
    expect(bindShippedReceipt(repo.work, 'origin/main', preFixVersion, '14', [head]).ok).toBe(true);

    const histBody = path.join(repo.root, 'hist.md');
    fs.writeFileSync(histBody, placeReceipt('## Summary\n', orderReceipt({
      schema_version: 1, pr: 15, head, base: 'main', session_kind: 'interactive', head_tree: headTree, gstack_version: REVIEW_LOOP_ENFORCE_VERSION,
      review_depth: depthObj(head, baseSha, { runtime_lines: 1 }),
    })));
    expect(runBin(repo, 'gstack-ship-receipt', ['read', '--body', histBody]).status).toBe(EXIT.ok);
  });
});

describe('3. unattended light/code/panel hand-composed inline --review-loop after stale+scoped+unreviewed commit', () => {
  test('write, verify, and ship-queue ready refuse hand-composed inline review-loop with no CURRENT review at HEAD and no run_manifest', () => {
    const repo = makeCodeBranch('rl-inline-stale-', {
      'src/engine.ts': Array.from({ length: 40 }, (_, i) => `export function f${i}() { return ${i}; }`).join('\n') + '\n',
    });
    logVerifiedReview(repo, { pass: 1, status: 'clean', issues_found: 0, critical: 0 });
    const commitA = repo.git('rev-parse', 'HEAD');

    fs.appendFileSync(path.join(repo.work, 'src/engine.ts'), 'export const fixB = 1;\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'fix: partial fix B');
    logVerifiedReview(repo, { pass: 2, scope: 'scoped', range_base: commitA, status: 'clean', issues_found: 0, critical: 0 });

    fs.appendFileSync(path.join(repo.work, 'src/engine.ts'), 'export const unreviewedC = 2;\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'fix: unreviewed product commit C');
    const head = repo.git('rev-parse', 'HEAD');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');

    const bodyFile = path.join(repo.root, 'body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nFeature work.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '207', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended',
      '--review-loop', '{"passes":2,"blocking_found":4,"deferred":0,"fixed":4,"scope":"full"}',
      '--body', bodyFile,
    ]);
    expect(w.status).toBe(EXIT.refused);
    expect(w.err).toMatch(/RECEIPT_REVIEW_LOOP_(INCOMPLETE|MISSING)/);

    const forgedBody = placeReceipt('## Summary\n\nFeature work.\n', orderReceipt({
      schema_version: 1,
      pr: 207,
      head,
      version: '1.2.4.0',
      base: 'main',
      session_kind: 'unattended',
      head_tree: headTree,
      gstack_version: REVIEW_LOOP_ENFORCE_VERSION,
      review_depth: depthObj(head, repo.git('rev-parse', 'origin/main'), { runtime_lines: 42 }),
      review_loop: { passes: 2, blocking_found: 4, deferred: 0, fixed: 4, scope: 'full' },
    }));
    const forgedFile = path.join(repo.root, 'forged-207.md');
    fs.writeFileSync(forgedFile, forgedBody);

    const v = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', forgedFile, '--json']);
    expect(v.status).toBe(EXIT.fail);
    expect(v.out).not.toContain('MANIFEST_VERIFY: legacy');

    const bound = bindShippedReceipt(repo.work, 'origin/main', forgedBody, '207', [head]);
    expect(bound.ok).toBe(false);

    repo.git('push', '-q', 'origin', 'HEAD:refs/pull/207/head');
    const excludeFile = path.join(repo.work, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    fs.appendFileSync(excludeFile, '\n/.gstack/tmp/\n');
    const pregateDir = path.join(repo.work, '.gstack', 'tmp');
    fs.mkdirSync(pregateDir, { recursive: true });
    fs.writeFileSync(path.join(pregateDir, 'pregate.json'), JSON.stringify({
      schema_version: 1,
      tree: headTree,
      head,
      base: 'main',
      verdict: 'pass',
      checks: ['regen', 'secrets', 'strays', 'literals', 'policy-floor', 'timing', 'diff-guard', 'guards', 'lanes'].map(id => ({ id, status: 'pass', ms: 1 })),
    }));
    const shim = ghQueueShim(repo, {
      prs: {
        '207': {
          number: 207,
          headRefOid: head,
          baseRefName: 'main',
          state: 'OPEN',
          isDraft: false,
          mergeStateStatus: 'CLEAN',
          body: forgedBody,
        },
      },
      checks: { [head]: { check_runs: [{ name: 'tests', status: 'completed', conclusion: 'success' }] } },
      list: [],
    });
    const ready = runBin(repo, 'gstack-ship-queue', ['ready', '--pr', '207'], shim);
    expect(ready.status).toBe(EXIT.refused);
    expect(ready.err + ready.out).toMatch(/RECEIPT_REVIEW_LOOP_(INCOMPLETE|MISSING)/);

    // Positive control: after a real CURRENT full review at HEAD with a dispatch ledger, write + verify + ready succeed
    const runDir = path.join(repo.root, 'run-c');
    writeCleanPassLedger(runDir, 'p3', 25);
    logVerifiedReview(repo, { pass: 3, range_base: null, status: 'clean', issues_found: 0, critical: 0 });
    const loopFile = path.join(repo.root, 'loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const wOk = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '207', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(wOk.status, wOk.err).toBe(EXIT.ok);
    const vOk = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', bodyFile]);
    expect(vOk.status, vOk.err).toBe(EXIT.ok);
    expect(vOk.out).toContain('MANIFEST_VERIFY: ok');
    const goodBody = fs.readFileSync(bodyFile, 'utf8');
    expect(bindShippedReceipt(repo.work, 'origin/main', goodBody, '207', [head]).ok).toBe(true);
  });
});

describe('4. unrecorded > 0 (raw ledger blockers + claimed clean row) refused', () => {
  test('claimed clean row contradicting raw ledger blockers is marked UNVERIFIED and refused by write', () => {
    const repo = makeCodeBranch('rl-claimed-clean-', {
      'src/service.ts': 'export function run(x: number) { return x + 1; }\n',
    });
    const runDir = path.join(repo.root, 'run-claimed');
    fs.mkdirSync(path.join(runDir, 'p1'), { recursive: true });
    const merged = path.join(runDir, 'p1', 'merged.jsonl');
    fs.writeFileSync(merged, [
      JSON.stringify({ id: 'specialist-batched#1', reader: 'specialist-batched', label: 'CRITICAL', raw: '[CRITICAL] src/service.ts:1 nil deref' }),
      JSON.stringify({ id: 'red-team#1', reader: 'red-team', label: 'CRITICAL', raw: '[CRITICAL] src/service.ts:1 race' }),
    ].join('\n') + '\n');
    writeLedger(runDir, 'p1', [
      { event: 'output', at: at(5), reader: 'specialist-batched', ids: ['specialist-batched#1'], review: true, merged },
      { event: 'output', at: at(6), reader: 'red-team', ids: ['red-team#1'], review: true, merged },
    ]);

    logVerifiedReview(repo, { pass: 1, status: 'clean', issues_found: 0, critical: 0, findings: [] });

    const readWithRun = runBin(repo, 'gstack-review-read', ['--run', runDir]);
    expect(readWithRun.status, readWithRun.err).toBe(EXIT.ok);
    const firstRow = JSON.parse(readWithRun.out.split('---CONFIG---')[0]!.trim().split('\n')[0]!);
    expect(firstRow.status_source).toBe('claimed');
    expect(firstRow.review_freshness?.status).toBe('UNVERIFIED');

    const f = reviewFreshness(firstRow, firstRow.wtree, new Set(), new Set(), undefined, undefined, () => 2);
    expect(f?.status).toBe('UNVERIFIED');

    const loopFile = path.join(repo.root, 'loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const summary = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(summary.unrecorded).toBe(2);

    const bodyFile = path.join(repo.root, 'body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nClaimed clean.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '20', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(w.status).toBe(EXIT.refused);
    expect(w.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });
});

describe('5. REVIEW_ROWS_MISSING (unlogged P1 ledger with raw blockers + P2 row) not silently voided and refused', () => {
  test('unjudged P1 ledger with raw blockers is NOT voided when P2 exists, and write refuses', () => {
    const repo = makeCodeBranch('rl-missing-row-', {
      'src/worker.ts': 'export const run = () => 42;\n',
    });
    const runDir = path.join(repo.root, 'run-missing');
    fs.mkdirSync(path.join(runDir, 'p1'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'p1', 'merged.jsonl'), [
      JSON.stringify({ id: 'red-team#1', reader: 'red-team', label: 'CRITICAL', raw: '[CRITICAL] src/worker.ts:1 leak' }),
      JSON.stringify({ id: 'red-team#2', reader: 'red-team', label: 'CRITICAL', raw: '[CRITICAL] src/worker.ts:1 crash' }),
    ].join('\n') + '\n');
    const l1 = writeLedger(runDir, 'p1', [
      { event: 'output', at: at(2), reader: 'red-team', ids: ['red-team#1', 'red-team#2'], review: true, merged: path.join(runDir, 'p1', 'merged.jsonl') },
    ]);
    const l2 = writeCleanPassLedger(runDir, 'p2', 12);

    logVerifiedReview(repo, { pass: 2, status: 'clean', issues_found: 0, critical: 0, findings: [] });

    const p1Pass = ledgerPass(l1, id => `p1/${id}`);
    const p2Pass = ledgerPass(l2, id => `p2/${id}`);
    const b1 = ledgerBlockers(l1).map(b => ({ ...b, key: `p1/${b.id}` }));
    const b2 = ledgerBlockers(l2).map(b => ({ ...b, key: `p2/${b.id}` }));
    expect(b1.length).toBe(2);
    const unit = summarizeReviewLoop(
      [{ skill: 'review', via: 'ship', timestamp: at(14), pass: 2, review_scope: 'frozen', findings: [] }],
      SINCE,
      [b1, b2],
      [p1Pass, p2Pass],
    );
    expect(unit.voided).toBeUndefined();
    expect(unit.blocking_found).toBe(2);
    expect(unit.unrecorded).toBe(2);

    const loopFile = path.join(repo.root, 'loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    expect(sum.err).toContain('REVIEW_ROWS_MISSING:');
    const summary = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(summary.missing_rows).toContain('p1');
    expect(summary.unrecorded).toBe(2);

    const bodyFile = path.join(repo.root, 'body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nMissed P1.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '21', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(w.status).toBe(EXIT.refused);
    expect(w.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });
});

describe('6. DIFF_BASE vs promised full, judge_merged_not_collected, fresh --start inflation, and --no-ledger refusal', () => {
  test('duplicate incomplete/uncaptured/verified rows for the same pass do not inflate dispatches', () => {
    const baseRow = {
      skill: 'review',
      via: 'ship',
      review_scope: 'frozen',
      commit_full: 'a'.repeat(40),
      specialists: {
        testing: { dispatched: true, findings: 0, critical: 0, informational: 0 },
        'red-team': { dispatched: true, findings: 0, critical: 0, informational: 0 },
      },
      findings: [],
    };
    const rows = [
      { ...baseRow, pass: 1, timestamp: at(1), review_binding: { state: 'verified', started_at: at(1) }, completed: true, converged: true },
      { ...baseRow, pass: 2, timestamp: at(5), review_binding: { state: 'incomplete', started_at: at(5) }, completed: false, converged: false },
      { ...baseRow, pass: 2, timestamp: at(7), review_binding: { state: 'uncaptured', started_at: at(7) }, completed: true, converged: true },
      { ...baseRow, pass: 2, timestamp: at(9), review_binding: { state: 'verified', started_at: at(9) }, completed: true, converged: true },
    ];
    const s = summarizeReviewLoop(rows, SINCE);
    expect(s.dispatches).toEqual({ specialist: 2, 'red-team': 2 });
  });

  test('--no-ledger on unattended panel write is refused', () => {
    const repo = makeCodeBranch('rl-no-ledger-', {
      'src/panel.ts': 'export const ok = 1;\n',
    });
    logVerifiedReview(repo, { pass: 1, status: 'clean', issues_found: 0, critical: 0 });
    const loopFile = path.join(repo.root, 'loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--no-ledger', '--out', loopFile]);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const bodyFile = path.join(repo.root, 'body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nNo ledger.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '22', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(w.status).toBe(EXIT.refused);
    expect(w.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });

  test('narrowed P2 DIFF_BASE without verified P1 whole-PR review is refused by write', () => {
    const repo = makeCodeBranch('rl-diff-base-', {
      'src/router.ts': 'export const route = (x: string) => x;\n',
    });
    const commit1 = repo.git('rev-parse', 'HEAD');
    fs.appendFileSync(path.join(repo.work, 'src/router.ts'), 'export const extra = 2;\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'fix: second commit');
    const mergeBase = repo.git('merge-base', 'origin/main', 'HEAD');

    const runDir = path.join(repo.root, 'run-db');
    writeCleanPassLedger(runDir, 'p2', 10, [
      { event: 'rendered', at: at(9), reader: 'specialist-batched', role: 'specialist-batched', diff_base: commit1, merge_base: mergeBase, pass_next: 'full' },
    ]);
    logVerifiedReview(repo, { pass: 2, range_base: null, status: 'clean', issues_found: 0, critical: 0 });

    const loopFile = path.join(repo.root, 'loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const bodyFile = path.join(repo.root, 'body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nNarrowed diff base.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '23', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(w.status).toBe(EXIT.refused);
    expect(w.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });

  test('judge_merged_not_collected in dispatch ledger is surfaced and refused by write', () => {
    const repo = makeCodeBranch('rl-dirty-judge-', {
      'src/store.ts': 'export const v = 1;\n',
    });
    const runDir = path.join(repo.root, 'run-dirty');
    const p1 = path.join(runDir, 'p1');
    fs.mkdirSync(p1, { recursive: true });
    const mergedA = path.join(p1, 'merged-a.jsonl');
    const mergedB = path.join(p1, 'merged-b.jsonl');
    const judged = path.join(p1, 'judged.jsonl');
    fs.writeFileSync(mergedA, JSON.stringify({ id: 'red-team#1', reader: 'red-team', label: 'INFORMATIONAL', raw: '[INFORMATIONAL] src/store.ts:1 note' }) + '\n');
    fs.writeFileSync(mergedB, '');
    fs.writeFileSync(judged, '');
    writeLedger(runDir, 'p1', [
      { event: 'output', at: at(5), reader: 'red-team', ids: ['red-team#1'], review: true, merged: mergedA },
      { event: 'judge', at: at(6), ok: true, merged: mergedB, judged, judged_sha256: promptHash(''), merged_ids: ['red-team#1'], dropped: [], downgraded: [], added: 0, promoted: 0, folded: 0 },
    ]);
    logVerifiedReview(repo, { pass: 1, status: 'clean', issues_found: 0, critical: 0 });
    const loopFile = path.join(repo.root, 'loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const summary = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(summary.ledger_verify_dirty?.length).toBeGreaterThan(0);

    const bodyFile = path.join(repo.root, 'body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nDirty judge.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '24', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(w.status).toBe(EXIT.refused);
    expect(w.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });
});

describe('6b. Pass 1 ignores narrowed --diff-base while valid Pass 2 range-base next=full stays intact', () => {
  test('Pass 1 manifest forces merge-base even when narrowed --diff-base is passed; valid Pass 2 range-base after verified Pass 1 writes cleanly', () => {
    const repo = makeCodeBranch('rl-pass1-base-', {
      'src/a.ts': 'export const a = 1;\n',
    });
    const mergeBase = repo.git('merge-base', 'origin/main', 'HEAD');
    const p1Head = repo.git('rev-parse', 'HEAD');
    logVerifiedReview(repo, { pass: 1, status: 'clean', issues_found: 0, critical: 0 });
    fs.writeFileSync(path.join(repo.work, 'src/a.ts'), 'export const a = 2;\n');
    repo.git('add', 'src/a.ts');
    repo.git('commit', '-qm', 'fix: pass 2 tweak');
    const runDir = path.join(repo.root, 'run-p2-valid');
    const p1 = writeCleanPassLedger(runDir, 'p1', 2);
    // Valid Pass 2 ledger rendered with range_base=p1Head (NOT mergeBase) after verified Pass 1 whole-PR review
    const p2Dir = path.join(runDir, 'p2');
    fs.mkdirSync(p2Dir, { recursive: true });
    const p2Out = path.join(p2Dir, 'specialist-batched.out.txt');
    const p2Merged = path.join(p2Dir, 'merged.jsonl');
    const p2Judged = path.join(p2Dir, 'judged.jsonl');
    const renderedTree = repo.git('rev-parse', 'HEAD^{tree}') + ' ' + repo.work;
    const reply = `REVIEWED_TREE: ${renderedTree}\nNO FINDINGS\n`;
    fs.writeFileSync(p2Out, reply);
    fs.writeFileSync(p2Merged, '');
    fs.writeFileSync(p2Judged, '');
    const p2Brief = path.join(p2Dir, 'specialist-batched.md');
    fs.writeFileSync(p2Brief, '# brief\n');
    const p2Sha = promptHash('# brief\n');
    writeLedger(runDir, 'p2', [
      { event: 'rendered', at: at(10), reader: 'specialist-batched', role: 'specialist-batched', tree: renderedTree, file: p2Brief, sha256: p2Sha, diff_base: p1Head, merge_base: mergeBase, pass_next: 'full', read_only: false },
      { event: 'sent', at: at(11), reader: 'specialist-batched', sha256: p2Sha },
      { event: 'output', at: at(12), reader: 'specialist-batched', file: p2Out, sha256: promptHash(reply), ids: [], review: true, merged: p2Merged },
      { event: 'judge', at: at(13), ok: true, merged: p2Merged, judged: p2Judged, judged_sha256: promptHash(''), merged_ids: [], dropped: [], downgraded: [], added: 0, promoted: 0, folded: 0 },
    ]);
    expect(fs.existsSync(p1)).toBe(true);
    logVerifiedReview(repo, { pass: 2, range_base: p1Head, status: 'clean', issues_found: 0, critical: 0 });

    const loopFile = path.join(repo.root, 'loop-p2.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const loop = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loop.diff_base_mismatch).toBeUndefined();
    const bodyFile = path.join(repo.root, 'body-p2.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nValid Pass 2 range-base.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '25', '--base', 'main', '--version', '1.2.4.0',
      '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(w.status, w.err).toBe(EXIT.ok);
  });
});

describe('7. read --check-prose catches prose review-loop counter claims when review_loop is absent', () => {
  test('prose citing passes / blocking_found / deferred fails RECEIPT_PROSE_MISMATCH when review_loop is omitted', () => {
    const noLoop: Record<string, unknown> = {
      schema_version: 1,
      pr: 30,
      head: 'a'.repeat(40),
      base: 'main',
      version: '1.2.4.0',
      gate: { status: 'green', passed: 10, failed: 0 },
    };
    const body = '## Pre-Landing Review\n\nReview: 2 passes, 0 blocking_found, 0 deferred.\n\n' + renderReceiptBlock(noLoop as unknown as ShipReceipt);
    const check = checkReceiptProse(noLoop, body);
    expect(check.mismatches).toEqual([
      { field: 'review_loop.passes', prose: 2, receipt: 'absent' },
      { field: 'review_loop.blocking_found', prose: 0, receipt: 'absent' },
      { field: 'review_loop.deferred', prose: 0, receipt: 'absent' },
    ]);
    expect(proseLine(check)).toContain('review_loop.passes body=2 receipt=absent');

    const plain = '## Summary\n\nAdds documentation.\n\n' + renderReceiptBlock(noLoop as unknown as ShipReceipt);
    expect(checkReceiptProse(noLoop, plain)).toEqual({ checked: 0, mismatches: [] });

    const repo = makeCodeBranch('rl-prose-', { 'README.md': 'hi\n' });
    const bodyFile = path.join(repo.root, 'prose.md');
    fs.writeFileSync(bodyFile, body);
    const r = runBin(repo, 'gstack-ship-receipt', ['read', '--body', bodyFile, '--check-prose']);
    expect(r.status).toBe(EXIT.fail);
    expect(r.err).toContain('RECEIPT_PROSE_MISMATCH');
    expect(r.err).toContain('receipt=absent');
  });
});

describe('8. Pass 1 review regressions: version floor, detached HEAD + tag collision, base-merged reviewed_tree, legacy JSON', () => {
  test('pre-fix receipt strictly below REVIEW_LOOP_ENFORCE_VERSION without reviewed_tree or run_manifest stays legacy across verify and bindShippedReceipt', () => {
    const repo = makeCodeBranch('rl-base-ver-', { 'src/app.ts': 'export const n = 1;\n' });
    const head = repo.git('rev-parse', 'HEAD');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');
    const baseVersion = '1.111.0.0';
    const preFixReceipt = orderReceipt({
      schema_version: 1,
      pr: 41,
      head,
      base: 'main',
      session_kind: 'interactive',
      head_tree: headTree,
      gstack_version: baseVersion,
      review_depth: {
        depth: 'standard',
        class: 'code',
        mode: 'panel',
        runtime_lines: 40,
        risk: [],
        rules: 'r',
        reasons: ['runtime=40'],
        base: repo.git('rev-parse', 'origin/main'),
        registry: repo.git('rev-parse', 'origin/main'),
        gate_scan: { tagged: 0, head },
      },
      review_loop: { passes: 2, blocking_found: 1, deferred: 0, noted: 0, fixed: 1, scope: 'frozen' },
    });
    expect(reviewLoopProblems(preFixReceipt).ok).toBe(true);
    const body = placeReceipt('## Summary\n', preFixReceipt);
    const bodyFile = path.join(repo.root, 'pre-fix-110-3.md');
    fs.writeFileSync(bodyFile, body);
    const v = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', bodyFile, '--json']);
    expect(v.status, v.err).toBe(EXIT.ok);
    expect(JSON.parse(v.out)).toMatchObject({ ok: true, legacy: true });
    expect(bindShippedReceipt(repo.work, 'origin/main', body, '41', [head]).ok).toBe(true);
  });

  test('readLiveReviewRows matches bin/gstack-slug on branch/tag collision, detached HEAD, and reftable repos', () => {
    const repo = makeCodeBranch('rl-detached-', { 'src/detached.ts': 'export const ok = true;\n' });
    const head = repo.git('rev-parse', 'HEAD');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');
    const slug = runBin(repo, 'gstack-slug', ['--get', 'REPO_SLUG']).out.trim();
    const logDir = path.join(repo.env.GSTACK_STATE_ROOT!, 'projects', slug);
    fs.mkdirSync(logDir, { recursive: true });
    const makeRow = (h = head, t = headTree) => ({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: SINCE,
      commit: h.slice(0, 7), commit_full: h, tree: t, wtree: t,
      completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
      review_binding: { state: 'verified', start_wtree: t, end_wtree: t, started_at: SINCE },
      findings: [],
    });

    // Branch + tag collision: bin/gstack-slug maps ambiguous 'feat' to 'heads-feat' via rev-parse --abbrev-ref.
    repo.git('tag', 'feat');
    const slugBranch = runBin(repo, 'gstack-slug', ['--get', 'BRANCH']).out.trim();
    expect(slugBranch).toBe('heads-feat');
    fs.writeFileSync(path.join(logDir, `${slugBranch}-reviews.jsonl`), JSON.stringify(makeRow()) + '\n');
    const saved = { sr: process.env.GSTACK_STATE_ROOT, gh: process.env.GSTACK_HOME, hm: process.env.HOME };
    process.env.GSTACK_STATE_ROOT = repo.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_HOME = repo.env.GSTACK_HOME ?? repo.env.GSTACK_STATE_ROOT;
    if (repo.env.HOME) process.env.HOME = repo.env.HOME;
    try {
      expect(readLiveReviewRows(repo.work, 'main', headTree)?.length).toBe(1);
      // Detached HEAD: bin/gstack-slug maps branch to 'HEAD' -> reads HEAD-reviews.jsonl.
      repo.git('checkout', '-q', '--detach', head);
      fs.writeFileSync(path.join(logDir, 'HEAD-reviews.jsonl'), JSON.stringify(makeRow()) + '\n');
      expect(readLiveReviewRows(repo.work, 'main', headTree)?.length).toBe(1);

      // Reftable repo (.git/HEAD holds 'ref: refs/heads/.invalid'): falls back to git rev-parse --abbrev-ref HEAD.
      const rtDir = path.join(repo.root, 'reftable-repo');
      fs.mkdirSync(rtDir, { recursive: true });
      const rtInit = spawnSync('git', ['init', '--ref-format=reftable', '-b', 'feat'], { cwd: rtDir, encoding: 'utf8', timeout: 15_000 });
      if (rtInit.status === 0) {
        spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: rtDir, timeout: 15_000 });
        spawnSync('git', ['config', 'user.name', 'Test'], { cwd: rtDir, timeout: 15_000 });
        fs.writeFileSync(path.join(rtDir, 'a.ts'), 'export const a = 1;\n');
        spawnSync('git', ['add', 'a.ts'], { cwd: rtDir, timeout: 15_000 });
        spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: rtDir, timeout: 15_000 });
        const rtHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: rtDir, encoding: 'utf8', timeout: 15_000 }).stdout.trim();
        const rtTree = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: rtDir, encoding: 'utf8', timeout: 15_000 }).stdout.trim();
        expect(fs.readFileSync(path.join(rtDir, '.git', 'HEAD'), 'utf8').trim()).toBe('ref: refs/heads/.invalid');
        const slugBin = path.resolve(import.meta.dir, '..', 'bin', 'gstack-slug');
        const rtSlug = spawnSync('bash', [slugBin, '--get', 'REPO_SLUG'], { cwd: rtDir, env: repo.env, encoding: 'utf8', timeout: 15_000 }).stdout.trim();
        const rtBranch = spawnSync('bash', [slugBin, '--get', 'BRANCH'], { cwd: rtDir, env: repo.env, encoding: 'utf8', timeout: 15_000 }).stdout.trim();
        expect(rtBranch).toBe('feat');
        const rtLogDir = path.join(repo.env.GSTACK_STATE_ROOT!, 'projects', rtSlug);
        fs.mkdirSync(rtLogDir, { recursive: true });
        fs.writeFileSync(path.join(rtLogDir, 'feat-reviews.jsonl'), JSON.stringify(makeRow(rtHead, rtTree)) + '\n');
        expect(readLiveReviewRows(rtDir, 'main', rtTree)?.length).toBe(1);
      }
    } finally {
      if (saved.sr === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.sr;
      if (saved.gh === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.gh;
      if (saved.hm === undefined) delete process.env.HOME; else process.env.HOME = saved.hm;
    }

    // Fresh write on branch with a colliding tag name succeeds with heads-feat-reviews.jsonl.
    repo.git('checkout', '-q', 'feat');
    const runDir = path.join(repo.root, 'det-run');
    writeCleanPassLedger(runDir, 'p1', 1);
    const loopFile = path.join(repo.root, 'det-loop.json');
    fs.writeFileSync(loopFile, JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', ledgers_read: 1, reviewed_tree: headTree }));
    const body = path.join(repo.root, 'det-body.md');
    fs.writeFileSync(body, '## Summary\n');
    const w = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '42', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(w.status, w.err).toBe(EXIT.ok);
  });

  test('write normalizes pre-merge reviewed_tree to HEAD tree after clean base-only merge, and manifest-less verify failure keeps legacy:true', () => {
    const repo = makeCodeBranch('rl-merge-norm-', { 'src/feature.ts': 'export const f = 1;\n' });
    const reviewedHead = repo.git('rev-parse', 'HEAD');
    const reviewedTree = repo.git('rev-parse', 'HEAD^{tree}');
    const slug = runBin(repo, 'gstack-slug', ['--get', 'REPO_SLUG']).out.trim();
    const logDir = path.join(repo.env.GSTACK_STATE_ROOT!, 'projects', slug);
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'feat-reviews.jsonl'), JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: SINCE,
      commit: reviewedHead.slice(0, 7), commit_full: reviewedHead, tree: reviewedTree, wtree: reviewedTree,
      completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
      review_binding: { state: 'verified', start_wtree: reviewedTree, end_wtree: reviewedTree, started_at: SINCE },
      findings: [],
    }) + '\n');

    // Advance main on an unrelated file and clean-merge into feat.
    repo.git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo.work, 'unrelated.txt'), 'main moved\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'unrelated main move');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feat');
    repo.git('merge', '-q', '--no-edit', 'origin/main');
    const mergedHead = repo.git('rev-parse', 'HEAD');
    const mergedTree = repo.git('rev-parse', 'HEAD^{tree}');
    expect(mergedTree).not.toBe(reviewedTree);

    // Pass summary holding the pre-merge reviewed_tree; write must normalize to mergedTree so verify accepts it.
    const loopFile = path.join(repo.root, 'merge-loop.json');
    fs.writeFileSync(loopFile, JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', ledgers_read: 1, reviewed_tree: reviewedTree }));
    const body = path.join(repo.root, 'merge-body.md');
    fs.writeFileSync(body, '## Summary\n');
    const w = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '43', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(w.status, w.err).toBe(EXIT.ok);
    const written = extractReceipt(fs.readFileSync(body, 'utf8')).receipt!;
    expect(written.review_loop?.reviewed_tree).toBe(mergedTree);
    const v = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', body, '--json']);
    expect(v.status, v.err).toBe(EXIT.ok);
    expect(bindShippedReceipt(repo.work, 'origin/main', fs.readFileSync(body, 'utf8'), '43', [mergedHead]).ok).toBe(true);

    // Manifest-less post-fix receipt failing verify keeps legacy: true in JSON output.
    const noManifestBody = placeReceipt('## Summary\n', orderReceipt({
      schema_version: 1, pr: 44, head: mergedHead, base: 'main', session_kind: 'unattended',
      head_tree: mergedTree, gstack_version: REVIEW_LOOP_ENFORCE_VERSION,
      review_depth: written.review_depth,
      review_loop: written.review_loop,
    }));
    const nmFile = path.join(repo.root, 'no-manifest.md');
    fs.writeFileSync(nmFile, noManifestBody);
    const vFail = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', nmFile, '--json']);
    expect(vFail.status).toBe(EXIT.fail);
    expect(JSON.parse(vFail.out)).toMatchObject({ ok: false, found: true, legacy: true });
  });
});

describe('Review snapshot transitions', () => {
  function receipt(repo: FixtureRepo, run: string, since = SINCE) {
    const loop = path.join(repo.root, 'snapshot-loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', since, '--run', run, '--out', loop, '--json']);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const body = path.join(repo.root, 'snapshot-body.md');
    fs.writeFileSync(body, 'Review snapshot.\n');
    const write = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '77', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loop, '--body', body]);
    return { ...write, loop: JSON.parse(sum.out), receipt: extractReceipt(fs.readFileSync(body, 'utf8')).receipt };
  }

  for (const [file, edit, accepted] of [
    ['src/tiny.ts', 'export const tiny = 2;\n', false],
    ['test/tiny.test.ts', 'export const extra = true;\n', true],
    ['README.md', 'Benchmark runs 60% faster.\n', false],
  ] as const) test(`fix committed during review: ${file}`, () => {
    const repo = makeCodeBranch('snapshot-fix-', {
      'src/tiny.ts': 'export const tiny = 1;\n', 'test/tiny.test.ts': 'export const extra = false;\n',
      'README.md': 'Benchmark runs 30% faster.\n',
    });
    const run = path.join(repo.root, 'snapshot-run');
    const token = runBin(repo, 'gstack-review-log', ['--start', 'review']);
    expect(token.status, token.err).toBe(EXIT.ok);
    writeCleanPassLedger(run, 'p1', 1);
    fs.writeFileSync(path.join(repo.work, file), edit);
    repo.git('add', file);
    repo.git('commit', '-qm', 'Apply informational fix');
    const logged = runBin(repo, 'gstack-review-log', [JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, timestamp: at(2), completed: true, converged: false,
      status: 'issues_found', critical: 0, informational: 1, issues_found: 1,
      findings: [{ fingerprint: `${file}:1:style`, severity: 'INFORMATIONAL', blocking: false, action: 'fixed', locus: 'diff' }],
    }), '--finish', token.out.trim()]);
    expect(logged.status, logged.err).toBe(EXIT.ok);
    const result = receipt(repo, run);
    expect(result.status, result.err).toBe(accepted ? EXIT.ok : EXIT.refused);
    if (accepted) expect(result.receipt?.review_loop?.reviewed_tree).toBe(repo.git('rev-parse', 'HEAD^{tree}'));
    else expect(result.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });

  test('a reviewed working tree binds its identical commit and later version bump only', () => {
    const repo = makeCodeBranch('snapshot-dirty-', { 'src/app.ts': 'export const value = 1;\n' });
    const run = path.join(repo.root, 'snapshot-run');
    fs.writeFileSync(path.join(repo.work, 'src/app.ts'), 'export const value = 2;\n');
    repo.git('add', 'src/app.ts');
    const reviewed = repo.git('write-tree');
    writeCleanPassLedger(run, 'p1', 1, [], reviewed);
    logVerifiedReview(repo, { pass: 1 });
    repo.git('commit', '-qm', 'Commit exactly the reviewed content');
    const committed = receipt(repo, run);
    expect(committed.status, committed.err).toBe(EXIT.ok);
    expect(committed.loop.reviewed_tree).toBe(reviewed);
    fs.writeFileSync(path.join(repo.work, 'VERSION'), '1.0.1.0\n');
    repo.git('add', 'VERSION');
    repo.git('commit', '-qm', 'Update release version');
    const stamp = receipt(repo, run);
    expect(stamp.status, stamp.err).toBe(EXIT.ok);
    fs.writeFileSync(path.join(repo.work, 'src/app.ts'), 'export const value = 3;\n');
    repo.git('commit', '-qam', 'Unreviewed change');
    expect(receipt(repo, run).status).toBe(EXIT.refused);
  });

  test('same pass number requires a ledger from this invocation on the reviewed tree', () => {
    const repo = makeCodeBranch('snapshot-ledger-', { 'src/app.ts': 'export const value = 1;\n' });
    const run = path.join(repo.root, 'snapshot-run');
    logVerifiedReview(repo, { pass: 1 });
    for (const [minute, rev] of [[1, 'HEAD'], [3, 'HEAD^']] as const) {
      writeCleanPassLedger(run, 'p1', minute, [], repo.git('rev-parse', rev + '^{tree}'));
      const result = receipt(repo, run, at(2));
      expect(result.loop.ledger_verify_dirty).toHaveLength(1);
      expect(result.loop.reviewed_tree).toBeUndefined();
      expect(result.status).toBe(EXIT.refused);
    }
    writeCleanPassLedger(run, 'p1', 3);
    const current = receipt(repo, run, at(2));
    expect(current.status, current.err).toBe(EXIT.ok);
  });
});

describe('9. Post-review commits, fix-first Pass 1, empty ledgers, numeric docs, voided passes, merge-base, and tightening', () => {
  test('post-review release/changelog and plain-docs commit passes after clean review, while mixed product or test edits refuse', () => {
    const repo = makeCodeBranch('rl-post-rel-', { 'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\n' });
    logVerifiedReview(repo, { pass: 1 });
    const runDir = path.join(repo.root, 'post-rel-run');
    writeCleanPassLedger(runDir, 'p1', 1);

    // Valid post-review release stamp + CHANGELOG + plain README update (Steps 12-15).
    fs.writeFileSync(path.join(repo.work, 'VERSION'), '1.0.1\n');
    fs.writeFileSync(path.join(repo.work, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.1\n- Add calc helper\n\n## 1.0.0\n- Initial\n');
    fs.writeFileSync(path.join(repo.work, 'README.md'), '# Repo\n\nUpdated usage instructions.\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'release: bump version and update README');
    const releaseHead = repo.git('rev-parse', 'HEAD');
    const releaseTree = repo.git('rev-parse', 'HEAD^{tree}');

    const loopFile = path.join(repo.root, 'post-rel-loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile, '--json']);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    expect(JSON.parse(sum.out).reviewed_tree).toBe(releaseTree);

    const body = path.join(repo.root, 'post-rel-body.md');
    fs.writeFileSync(body, '## Summary\n');
    const wOk = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '51', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(wOk.status, wOk.err).toBe(EXIT.ok);
    const written = extractReceipt(fs.readFileSync(body, 'utf8')).receipt!;
    expect(written.review_loop?.reviewed_tree).toBe(releaseTree);
    expect(runBin(repo, 'gstack-ship-receipt', ['verify', '--body', body, '--json']).status).toBe(EXIT.ok);
    expect(bindShippedReceipt(repo.work, 'origin/main', fs.readFileSync(body, 'utf8'), '51', [releaseHead]).ok).toBe(true);

    // Negative control 1: unreviewed product code edit mixed into post-review commit refuses.
    fs.writeFileSync(path.join(repo.work, 'src/calc.ts'), 'export const add = (a: number, b: number) => a + b + 1;\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'sneak product edit');
    const wProd = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '51', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(wProd.status).toBe(EXIT.refused);
    expect(wProd.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');

    // Negative control 2: unaudited numeric-claim doc edit after review refuses (reset product edit first).
    repo.git('reset', '--hard', releaseHead);
    fs.writeFileSync(path.join(repo.work, 'README.md'), '# Repo\n\nBenchmark runs 45% faster than before.\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'docs: add unaudited benchmark claim');
    const wClaim = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '51', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(wClaim.status).toBe(EXIT.refused);
    expect(wClaim.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });

  test('fix-first Pass 1 (review_binding.state=changed) covers Pass 2 range_base when start_wtree matches pre-fix tree, and refuses mismatched start_wtree', () => {
    const repo = makeCodeBranch('rl-fix-first-', { 'src/app.ts': 'export const v = 1;\n' });
    const mb = repo.git('merge-base', 'origin/main', 'HEAD');
    const commitA = repo.git('rev-parse', 'HEAD');
    const treeA = repo.git('rev-parse', 'HEAD^{tree}');

    // Start Pass 1 on commit A, apply fix & commit B BEFORE finishing Pass 1 -> binding.state === 'changed', start_wtree === treeA.
    const startP1 = runBin(repo, 'gstack-review-log', ['--start', 'review']);
    expect(startP1.status, startP1.err).toBe(EXIT.ok);
    const tokenP1 = startP1.out.trim().split('\n')[0]!;

    fs.writeFileSync(path.join(repo.work, 'src/app.ts'), 'export const v = 2;\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'fix: resolve pass 1 finding');
    const commitB = repo.git('rev-parse', 'HEAD');
    const treeB = repo.git('rev-parse', 'HEAD^{tree}');

    const finP1 = runBin(repo, 'gstack-review-log', [
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, timestamp: at(10), status: 'issues_found',
        issues_found: 1, critical: 1, informational: 0, completed: true, converged: false,
        commit: commitB.slice(0, 7), review_scope: 'frozen',
        findings: [{ fingerprint: 'src/app.ts:1:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'red-team', ledger_id: 'p1/red-team#1' }],
      }),
      '--finish', tokenP1,
    ]);
    expect(finP1.status, finP1.err).toBe(EXIT.ok);

    // Log verified Pass 2 on commit B with range_base = commitA.
    logVerifiedReview(repo, { pass: 2, range_base: commitA });

    const runDir = path.join(repo.root, 'fix-first-run');
    writeVerifiedPassLedger(runDir, 'p1', [{ reader: 'red-team', at: at(1), output: '[CRITICAL] src/app.ts:1 bad value\n' }]);

    const p2Dir = path.join(runDir, 'p2');
    fs.mkdirSync(p2Dir, { recursive: true });
    const p2Brief = path.join(p2Dir, 'brief-specialist.md');
    const p2Out = path.join(p2Dir, 'out-specialist.md');
    const p2Merged = path.join(p2Dir, 'merged.jsonl');
    const p2Judged = path.join(p2Dir, 'judged.jsonl');
    fs.writeFileSync(p2Brief, 'review brief');
    const expectedTree = `${treeB} ${fs.realpathSync(repo.work)}`;
    const p2OutText = `REVIEWED_TREE: ${expectedTree}\nREVIEW_VERDICT: blocking=0\nNO FINDINGS\n`;
    fs.writeFileSync(p2Out, p2OutText);
    fs.writeFileSync(p2Merged, '');
    fs.writeFileSync(p2Judged, '');
    const bSha = promptHash('review brief');
    const oSha = promptHash(p2OutText);
    writeLedger(runDir, 'p2', [
      { event: 'rendered', at: at(11), reader: 'specialist/batched', role: 'specialist', name: 'batched', file: p2Brief, sha256: bSha, bytes: 12, workdir: repo.work, tree: expectedTree, verdict: 1, diff_base: commitA, merge_base: mb },
      { event: 'sent', at: at(12), reader: 'specialist/batched', sha256: bSha, rendered: bSha, match: true },
      { event: 'output', at: at(13), reader: 'specialist/batched', file: p2Out, sha256: oSha, ids: [], review: true, merged: p2Merged, tree: expectedTree, tree_ok: true },
      { event: 'judge', at: at(14), ok: true, merged: p2Merged, judged: p2Judged, judged_sha256: promptHash(''), merged_ids: [], dropped: [], downgraded: [], added: 0, promoted: 0, folded: 0 },
    ]);

    const loopFile = path.join(repo.root, 'ff-loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile, '--json']);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const parsed = JSON.parse(sum.out);
    expect(parsed.diff_base_mismatch).toBeUndefined();
    expect(parsed.reviewed_tree).toBe(treeB);

    const body = path.join(repo.root, 'ff-body.md');
    fs.writeFileSync(body, '## Summary\n');
    const w = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '52', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(w.status, w.err).toBe(EXIT.ok);

    // Negative control: changed Pass 1 whose start_wtree does NOT match commitA^{tree} must NOT cover range_base=commitA.
    const fakeRows = [
      {
        skill: 'review', via: 'ship', pass: 1, completed: true, converged: false, commit_full: commitB,
        review_binding: { state: 'changed', start_wtree: '9'.repeat(40), end_wtree: treeB },
      },
      {
        skill: 'review', via: 'ship', pass: 2, completed: true, converged: true, commit_full: commitB, tree: treeB, range_base: commitA,
        review_binding: { state: 'verified', start_wtree: treeB, end_wtree: treeB },
        review_freshness: { status: 'CURRENT', reason: 'clean' },
      },
    ];
    const miss = findCurrentFullReviewRow(fakeRows, mb, (a, b) => a === b || (a === commitA && b === commitB), {
      headCommit: commitB, headTree: treeB, treeOf: c => (c === commitA ? treeA : c === commitB ? treeB : null),
    });
    expect(miss.row).toBeNull();
  });

  test('empty or program-only review-ledger.jsonl is marked dirty, does not count toward ledgers_read, and refuses write', () => {
    const repo = makeCodeBranch('rl-empty-ledger-', { 'src/empty.ts': 'export const e = 1;\n' });
    logVerifiedReview(repo, { pass: 1 });

    const emptyCases: Array<[string, Array<Record<string, unknown>>]> = [
      ['empty', []],
      ['program-only', [{ event: 'program', at: at(1), kind: 'pass' }]],
    ];
    for (const [label, events] of emptyCases) {
      const runDir = path.join(repo.root, `run-${label}`);
      writeLedger(runDir, 'p1', events);
      const loopFile = path.join(repo.root, `loop-${label}.json`);
      const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile, '--json']);
      expect(sum.status, sum.err).toBe(EXIT.ok);
      const parsed = JSON.parse(sum.out);
      expect(parsed.ledgers_read).toBeUndefined();
      expect(parsed.ledger_verify_dirty?.length ?? 0).toBeGreaterThan(0);

      const body = path.join(repo.root, `body-${label}.md`);
      fs.writeFileSync(body, '## Summary\n');
      const w = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '53', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
      expect(w.status).toBe(EXIT.refused);
      expect(w.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
    }
  });

  test('light docs publishing numeric claims are not exempt from review_loop, while plain docs stay exempt', () => {
    const repo = makeCodeBranch('rl-num-docs-', { 'README.md': '# Guide\n\nBenchmark runs 30% faster than before.\n' });
    const head = repo.git('rev-parse', 'HEAD');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');
    const body = path.join(repo.root, 'num-docs-body.md');
    fs.writeFileSync(body, '## Summary\n');

    const wRefuse = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '54', '--base', 'main', '--session-kind', 'unattended', '--body', body]);
    expect(wRefuse.status).toBe(EXIT.refused);
    expect(wRefuse.err).toContain('RECEIPT_REVIEW_LOOP_MISSING');

    // Crafted receipt omitting review_loop is also rejected by verify and bindShippedReceipt.
    const crafted = orderReceipt({
      schema_version: 1, pr: 54, head, base: 'main', session_kind: 'unattended', head_tree: headTree,
      gstack_version: REVIEW_LOOP_ENFORCE_VERSION,
      review_depth: depthObj(head, repo.git('rev-parse', 'origin/main'), { depth: 'light', class: 'docs', runtime_lines: 0, risk: [], publishes_numbers: true }),
    });
    const craftedBody = placeReceipt('## Summary\n', crafted);
    const craftedFile = path.join(repo.root, 'num-docs-crafted.md');
    fs.writeFileSync(craftedFile, craftedBody);
    expect(runBin(repo, 'gstack-ship-receipt', ['verify', '--body', craftedFile]).status).toBe(EXIT.fail);
    expect(bindShippedReceipt(repo.work, 'origin/main', craftedBody, '54', [head]).ok).toBe(false);

    // Positive control: plain docs without numeric claims remain exempt.
    const plainRepo = makeCodeBranch('rl-plain-docs-', { 'README.md': '# Guide\n\nClear installation steps.\n' });
    const plainBody = path.join(plainRepo.root, 'plain-docs-body.md');
    fs.writeFileSync(plainBody, '## Summary\n');
    const wPlain = runBin(plainRepo, 'gstack-ship-receipt', ['write', '--pr', '55', '--base', 'main', '--session-kind', 'unattended', '--body', plainBody]);
    expect(wPlain.status, wPlain.err).toBe(EXIT.ok);
  });

  test('voided informational-only Pass 1 is excluded from missing_rows and ledger_verify_dirty in CLI summary', () => {
    const repo = makeCodeBranch('rl-void-cli-', { 'src/void.ts': 'export const ok = 1;\n' });
    logVerifiedReview(repo, { pass: 2 });

    const runDir = path.join(repo.root, 'void-run');
    const p1Dir = path.join(runDir, 'p1');
    fs.mkdirSync(p1Dir, { recursive: true });
    const p1Merged = path.join(p1Dir, 'merged.jsonl');
    fs.writeFileSync(p1Merged, JSON.stringify({ id: 'red-team#1', reader: 'red-team', label: 'INFORMATIONAL', raw: 'src/void.ts:1 nit', output_sha256: 'b'.repeat(64) }) + '\n');
    // Unjudged p1 with 0 raw CRITICAL blockers (only informational) + clean judged logged p2.
    writeLedger(runDir, 'p1', [
      { event: 'output', at: at(1), reader: 'red-team', ids: ['red-team#1'], review: true, merged: p1Merged, sha256: 'b'.repeat(64) },
    ]);
    writeCleanPassLedger(runDir, 'p2', 5);

    const loopFile = path.join(repo.root, 'void-loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile, '--json']);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const parsed = JSON.parse(sum.out);
    expect(parsed.voided?.length).toBe(1);
    expect(parsed.missing_rows).toBeUndefined();
    expect(parsed.ledger_verify_dirty).toBeUndefined();

    const body = path.join(repo.root, 'void-body.md');
    fs.writeFileSync(body, '## Summary\n');
    const w = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '56', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(w.status, w.err).toBe(EXIT.ok);
  });

  test('write computes true merge-base when origin/main advances past the branch fork point', () => {
    const repo = makeCodeBranch('rl-mb-advance-', { 'src/mb.ts': 'export const m = 1;\n' });
    const forkMb = repo.git('merge-base', 'origin/main', 'HEAD');
    logVerifiedReview(repo, { pass: 1, range_base: forkMb });

    // Advance origin/main without merging it into feat so origin/main tip != merge-base(origin/main, HEAD).
    repo.git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo.work, 'upstream-only.txt'), 'moved main\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'upstream move');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feat');
    expect(repo.git('rev-parse', 'origin/main')).not.toBe(forkMb);

    const runDir = path.join(repo.root, 'mb-run');
    writeCleanPassLedger(runDir, 'p1', 1);
    const loopFile = path.join(repo.root, 'mb-loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile, '--json']);
    expect(sum.status, sum.err).toBe(EXIT.ok);

    const body = path.join(repo.root, 'mb-body.md');
    fs.writeFileSync(body, '## Summary\n');
    const w = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '57', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(w.status, w.err).toBe(EXIT.ok);
  });

  test('isLegacyReceipt requires both review_depth and gstack_version absent, and tightening checks block bypasses', () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const shaX = 'c'.repeat(40);
    const treeA = '1'.repeat(40);
    const treeB = '2'.repeat(40);

    // Fix #8: deleting gstack_version on a receipt carrying review_depth does NOT make it legacy.
    expect(isLegacyReceipt({ review_depth: depthObj(shaA, shaB) })).toBe(false);
    expect(reviewLoopProblems({ schema_version: 1, head: shaA, head_tree: treeA, review_depth: depthObj(shaA, shaB) }).ok).toBe(false);
    expect(isLegacyReceipt({ schema_version: 1, head: shaA, head_tree: treeA })).toBe(true);

    // Fix #9a: rowCoversHeadViaClearedRulings rejects unruled non-CRITICAL blocking finding, gate finding, and empty incomplete rows.
    const cleared = new Set(['src/a.ts:1:correctness']);
    const withExtraBlocker = {
      skill: 'review', via: 'ship', pass: 1, completed: true, converged: false, commit_full: shaA, tree: treeA,
      issues_found: 2, critical: 1,
      review_binding: { state: 'incomplete', start_wtree: treeA, end_wtree: treeA },
      review_freshness: { status: 'UNVERIFIED', reason: 'open' },
      findings: [
        { fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', blocking: true, action: 'open' },
        { fingerprint: 'src/b.ts:2:security', severity: 'HIGH', blocking: true, action: 'open' },
      ],
    };
    expect(findCurrentFullReviewRow([withExtraBlocker], null, () => true, { headCommit: shaA, headTree: treeA, clearedFingerprints: cleared }).row).toBeNull();
    const withGateFinding = {
      ...withExtraBlocker, issues_found: 1,
      findings: [{ fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', blocking: true, action: 'open', gate: true, gate_id: 'g1' }],
    };
    expect(findCurrentFullReviewRow([withGateFinding], null, () => true, { headCommit: shaA, headTree: treeA, clearedFingerprints: cleared }).row).toBeNull();
    const emptyIncomplete = { ...withExtraBlocker, issues_found: 0, critical: 0, findings: [] };
    expect(findCurrentFullReviewRow([emptyIncomplete], null, () => true, { headCommit: shaA, headTree: treeA, clearedFingerprints: cleared }).row).toBeNull();
    const fullyCleared = {
      ...withExtraBlocker, issues_found: 1,
      findings: [{ fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', blocking: true, action: 'open' }],
    };
    expect(findCurrentFullReviewRow([fullyCleared], null, () => true, { headCommit: shaA, headTree: treeA, clearedFingerprints: cleared }).row).toBe(fullyCleared);

    // Fix #9b: review-fix-check fallback requires ancestor whole-PR row and covered fix_base.
    const unrelatedWhole = {
      skill: 'review', via: 'ship', pass: 1, completed: true, converged: true, commit_full: shaX, tree: treeA,
      review_binding: { state: 'verified', start_wtree: treeA, end_wtree: treeA },
      review_freshness: { status: 'STALE', reason: 'stale' },
    };
    const fixCheck = {
      skill: 'review-fix-check', via: 'ship', completed: true, converged: true, commit_full: shaB, tree: treeB, fix_base: shaA,
      review_binding: { state: 'verified', start_wtree: treeB, end_wtree: treeB },
      review_freshness: { status: 'CURRENT', reason: 'clean' },
    };
    const isAnc = (a: string, b: string) => a === b || (a === shaA && b === shaB);
    expect(findCurrentFullReviewRow([unrelatedWhole, fixCheck], null, isAnc, { headCommit: shaB, headTree: treeB }).row).toBeNull();
    const ancestorWhole = { ...unrelatedWhole, commit_full: shaA };
    expect(findCurrentFullReviewRow([ancestorWhole, fixCheck], null, isAnc, { headCommit: shaB, headTree: treeB }).row).toBe(fixCheck);

    // Fix #9c: ledgerRawBlockerCountByPass and inspectLedgerIntegrity fail closed on corrupt ledger files.
    const repo = makeCodeBranch('rl-corrupt-', { 'src/c.ts': 'export const c = 1;\n' });
    logVerifiedReview(repo, { pass: 1 });
    const badDir = path.join(repo.root, 'corrupt-run', 'p1');
    fs.mkdirSync(badDir, { recursive: true });
    const badLedger = path.join(badDir, 'review-ledger.jsonl');
    fs.writeFileSync(badLedger, '{not-valid-json\n');
    const rawRes = ledgerRawBlockerCountByPass([badLedger]);
    expect(rawRes.dirty.has('p1')).toBe(true);
    const integ = inspectLedgerIntegrity([badLedger], [], null, () => true);
    expect(integ.ledger_verify_dirty.length).toBeGreaterThan(0);
    const rr = runBin(repo, 'gstack-review-read', ['--run', path.join(repo.root, 'corrupt-run')]);
    expect(rr.status, rr.err).toBe(EXIT.ok);
    const rowJson = JSON.parse(rr.out.split('---CONFIG---')[0]!.trim().split('\n').at(-1)!);
    expect(rowJson.review_freshness?.status).toBe('UNVERIFIED');

    // Fix #9d: carryReceipt retains review_loop.reviewed_tree even after >20 carries.
    let carriedRec: ShipReceipt = orderReceipt({
      schema_version: 1, pr: 58, head: shaA, base: 'main', session_kind: 'unattended',
      head_tree: treeA, gstack_version: REVIEW_LOOP_ENFORCE_VERSION,
      review_depth: depthObj(shaA, shaB),
      review_loop: { passes: 1, blocking_found: 0, deferred: 0, ledgers_read: 1, reviewed_tree: treeA },
      run_manifest: { head: shaA, manifest_sha: '0'.repeat(64) },
    });
    for (let i = 1; i <= 25; i++) {
      const nextHead = i.toString(16).padStart(40, '0');
      const nextTree = (i + 100).toString(16).padStart(40, '0');
      carriedRec = carryReceipt(carriedRec, nextHead, {
        from: shaA, reason: 'base merge', product_patch_id: 'none', changed_paths: [], merge_commits: 1, range_diff: 'empty', covers: [], reruns: [],
      }, { tree: nextTree, productPatchId: 'none' });
    }
    expect(carriedRec.carry?.trees?.length).toBeLessThanOrEqual(20);
    expect(carriedRec.carry?.trees).toContain(treeA);
    expect(reviewLoopProblems(carriedRec).ok).toBe(true);
  });
});

describe('10. Multi-ledger flags, light zero-runtime done, dirty tree, voice stage, 3-pass chain, context-reviewed, excluded numbers, and exempt reads', () => {
  test('gstack-review-read splits repeated --ledger flags on real newlines', () => {
    const repo = makeCodeBranch('rl-multi-ledger-', { 'src/m.ts': 'export const m = 1;\n' });
    logVerifiedReview(repo, { pass: 1 });
    logVerifiedReview(repo, { pass: 2, range_base: null });

    const runDir = path.join(repo.root, 'multi-run');
    const l1 = writeCleanPassLedger(runDir, 'p1', 1);
    const l2Clean = writeCleanPassLedger(runDir, 'p2', 3);
    const cleanRead = runBin(repo, 'gstack-review-read', ['--ledger', l1, '--ledger', l2Clean]);
    expect(cleanRead.status, cleanRead.err).toBe(EXIT.ok);
    const cleanRows = cleanRead.out.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
    expect(cleanRows.at(-1).review_freshness?.status).toBe('CURRENT');

    const blockerRunDir = path.join(repo.root, 'multi-run-dirty');
    const lb1 = writeCleanPassLedger(blockerRunDir, 'p1', 1);
    const p2Dir = path.join(blockerRunDir, 'p2');
    fs.mkdirSync(p2Dir, { recursive: true });
    const merged2 = path.join(p2Dir, 'merged.jsonl');
    const judged2 = path.join(p2Dir, 'judged.jsonl');
    const blockerLine = JSON.stringify({ id: 'F-1', severity: 'CRITICAL', blocking: true, file: 'src/m.ts', line: 1, category: 'correctness', summary: 'broken invariant' }) + '\n';
    fs.writeFileSync(merged2, blockerLine);
    fs.writeFileSync(judged2, blockerLine);
    const lb2 = writeLedger(blockerRunDir, 'p2', [
      { event: 'output', at: at(3), reader: 'specialist-batched', ids: ['F-1'], review: true, merged: merged2 },
      { event: 'judge', at: at(4), ok: true, merged: merged2, judged: judged2, judged_sha256: promptHash(blockerLine), merged_ids: ['F-1'], dropped: [], downgraded: [], added: 0, promoted: 0, folded: 0 },
    ]);
    const dirtyRead = runBin(repo, 'gstack-review-read', ['--ledger', lb1, '--ledger', lb2]);
    expect(dirtyRead.status, dirtyRead.err).toBe(EXIT.ok);
    const dirtyRows = dirtyRead.out.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
    expect(dirtyRows.at(-1).review_freshness?.status).toBe('UNVERIFIED');
  });

  test('light-depth below-floor 0-runtime fix commit passes write, while code edit, blocking fix, or standard depth refuse', () => {
    // Positive: light depth, Pass 1 fixed only below-floor informational item, followed by test-only commit.
    const repo = makeCodeBranch('rl-light-done-', {
      'src/tiny.ts': 'export const tiny = (x: number) => x + 1;\n',
      'test/tiny.test.ts': 'export const ok = true;\n',
    });
    const runDir = path.join(repo.root, 'light-run');
    writeCleanPassLedger(runDir, 'p1', 1);
    logVerifiedReview(repo, {
      pass: 1,
      status: 'issues_found',
      converged: false,
      issues_found: 1,
      critical: 0,
      informational: 1,
      findings: [{ fingerprint: 'test/tiny.test.ts:1:style', severity: 'INFORMATIONAL', blocking: false, action: 'fixed', locus: 'diff' }],
    });
    fs.writeFileSync(path.join(repo.work, 'test/tiny.test.ts'), 'export const ok = true;\nexport const extra = 1;\n');
    repo.git('add', 'test/tiny.test.ts');
    repo.git('commit', '-qm', 'test: tighten assertion');

    const loopFile = path.join(repo.root, 'light-loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile, '--json']);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const body = path.join(repo.root, 'light-body.md');
    fs.writeFileSync(body, '## Summary\n');
    const okWrite = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '61', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(okWrite.status, okWrite.err).toBe(EXIT.ok);
    const parsed = extractReceipt(fs.readFileSync(body, 'utf8'));
    expect(parsed.receipt?.review_loop?.reviewed_tree).toBe(repo.git('rev-parse', 'HEAD^{tree}'));

    // Negative A: runtime code edit after light Pass 1 refuses.
    fs.writeFileSync(path.join(repo.work, 'src/tiny.ts'), 'export const tiny = (x: number) => x + 2;\n');
    repo.git('add', 'src/tiny.ts');
    repo.git('commit', '-qm', 'fix: unreviewed runtime change');
    const badCodeWrite = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '61', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopFile, '--body', body]);
    expect(badCodeWrite.status).toBe(EXIT.refused);
    expect(badCodeWrite.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');

    // Negative B: Pass 1 fixed a blocking finding -> test-only commit still refuses without Pass 2.
    const repoBlock = makeCodeBranch('rl-light-blocking-', {
      'src/tiny.ts': 'export const tiny = 1;\n',
      'test/tiny.test.ts': 'export const ok = true;\n',
    });
    const runBlock = path.join(repoBlock.root, 'block-run');
    writeCleanPassLedger(runBlock, 'p1', 1);
    logVerifiedReview(repoBlock, {
      pass: 1,
      status: 'issues_found',
      converged: false,
      issues_found: 1,
      critical: 0,
      findings: [{ fingerprint: 'src/tiny.ts:1:correctness', severity: 'HIGH', blocking: true, action: 'fixed', locus: 'diff' }],
    });
    fs.writeFileSync(path.join(repoBlock.work, 'test/tiny.test.ts'), 'export const ok = 2;\n');
    repoBlock.git('add', 'test/tiny.test.ts');
    repoBlock.git('commit', '-qm', 'test: follow-up');
    const loopBlock = path.join(repoBlock.root, 'block-loop.json');
    expect(runBin(repoBlock, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runBlock, '--out', loopBlock]).status).toBe(EXIT.ok);
    const bodyBlock = path.join(repoBlock.root, 'block-body.md');
    fs.writeFileSync(bodyBlock, '## Summary\n');
    const badBlockWrite = runBin(repoBlock, 'gstack-ship-receipt', ['write', '--pr', '62', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopBlock, '--body', bodyBlock]);
    expect(badBlockWrite.status).toBe(EXIT.refused);

    // Negative C: full-depth (gate class) PR refuses test-only fix after below-floor Pass 1.
    const repoStd = makeCodeBranch('rl-full-not-light-', {
      'bin/gstack-gate': '#!/usr/bin/env bash\necho gate\n',
      'test/big.test.ts': 'export const ok = true;\n',
    });
    const runStd = path.join(repoStd.root, 'std-run');
    writeCleanPassLedger(runStd, 'p1', 1);
    logVerifiedReview(repoStd, {
      pass: 1,
      status: 'issues_found',
      converged: false,
      issues_found: 1,
      critical: 0,
      informational: 1,
      findings: [{ fingerprint: 'test/big.test.ts:1:style', severity: 'INFORMATIONAL', blocking: false, action: 'fixed', locus: 'diff' }],
    });
    fs.writeFileSync(path.join(repoStd.work, 'test/big.test.ts'), 'export const ok = false;\n');
    repoStd.git('add', 'test/big.test.ts');
    repoStd.git('commit', '-qm', 'test: follow-up on standard PR');
    const loopStd = path.join(repoStd.root, 'std-loop.json');
    expect(runBin(repoStd, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runStd, '--out', loopStd]).status).toBe(EXIT.ok);
    const bodyStd = path.join(repoStd.root, 'std-body.md');
    fs.writeFileSync(bodyStd, '## Summary\n');
    const badStdWrite = runBin(repoStd, 'gstack-ship-receipt', ['write', '--pr', '63', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopStd, '--body', bodyStd]);
    expect(badStdWrite.status).toBe(EXIT.refused);
  });

  test('dirty working-tree review cannot certify committed HEAD tree, while clean committed review stays valid with untracked files', () => {
    const repo = makeCodeBranch('rl-dirty-tree-', { 'src/app.ts': 'export const v = 1;\n' });
    const runDir = path.join(repo.root, 'dirty-run');
    writeCleanPassLedger(runDir, 'p1', 1);

    // Dirty working tree edited WITHOUT committing, then reviewed while dirty.
    fs.writeFileSync(path.join(repo.work, 'src/app.ts'), 'export const v = 2; // uncommitted fix\n');
    logVerifiedReview(repo, { pass: 1 });
    const loopDirty = path.join(repo.root, 'dirty-loop.json');
    const sumDirty = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopDirty, '--json']);
    expect(sumDirty.status, sumDirty.err).toBe(EXIT.ok);
    expect(JSON.parse(sumDirty.out).reviewed_tree).toBeUndefined();

    const bodyDirty = path.join(repo.root, 'dirty-body.md');
    fs.writeFileSync(bodyDirty, '## Summary\n');
    const wDirty = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '64', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopDirty, '--body', bodyDirty]);
    expect(wDirty.status).toBe(EXIT.refused);
    expect(wDirty.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');

    // Now commit cleanly, review cleanly, drop an untracked scratch file, and verify write succeeds on committed HEAD.
    repo.git('add', 'src/app.ts');
    repo.git('commit', '-qm', 'fix: commit change');
    const runClean = path.join(repo.root, 'clean-run');
    writeCleanPassLedger(runClean, 'p1', 5);
    logVerifiedReview(repo, { pass: 1, timestamp: at(15) });
    fs.writeFileSync(path.join(repo.work, 'scratch-notes.tmp'), 'untracked note\n');
    const loopClean = path.join(repo.root, 'clean-loop.json');
    expect(runBin(repo, 'gstack-review-scope', ['summary', '--since', at(4), '--run', runClean, '--out', loopClean]).status).toBe(EXIT.ok);
    const wClean = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '64', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loopClean, '--body', bodyDirty]);
    expect(wClean.status, wClean.err).toBe(EXIT.ok);
  });

  test('Step 11 adversarial-native/targeted voice blockers avoid false conflict when recorded and still flag when omitted', () => {
    const repo = makeCodeBranch('rl-voice-stage-', { 'src/v.ts': 'export const v = 1;\n' });
    const runDir = path.join(repo.root, 'voice-run');
    const p1Dir = path.join(runDir, 'p1');
    fs.mkdirSync(p1Dir, { recursive: true });
    const merged = path.join(p1Dir, 'merged.jsonl');
    const judged = path.join(p1Dir, 'judged.jsonl');
    const voiceBlocker = JSON.stringify({ id: 'adversarial-native-1', reader: 'adversarial-native', severity: 'CRITICAL', blocking: true, file: 'src/v.ts', line: 1, category: 'correctness', summary: 'edge case', raw: 'Blocks: yes\nSeverity: CRITICAL\n' }) + '\n';
    fs.writeFileSync(merged, voiceBlocker);
    fs.writeFileSync(judged, voiceBlocker);
    const ledger = writeLedger(runDir, 'p1', [
      { event: 'output', at: at(1), reader: 'specialist-batched', ids: [], review: true, merged },
      { event: 'output', at: at(2), reader: 'adversarial-native', ids: ['adversarial-native-1'], review: true, merged },
      { event: 'judge', at: at(3), ok: true, merged, judged, judged_sha256: promptHash(voiceBlocker), merged_ids: ['adversarial-native-1'], dropped: [], downgraded: [], added: 0, promoted: 0, folded: 0 },
    ]);

    const keyOf = (id: string) => `p1/${id}`;
    const ledgers = [ledgerBlockers(ledger).map(b => ({ ...b, key: keyOf(b.id) }))];
    const lPasses = [ledgerPass(ledger, keyOf)];
    const cleanStep9 = { skill: 'review', via: 'ship', pass: 1, status: 'clean', status_source: 'claimed', issues_found: 0, critical: 0, completed: true, converged: true };
    // Negative: NO adversarial-review row -> MUST flag claimed_clean_conflict.
    expect(claimedCleanConflicts([cleanStep9], ledgers, lPasses, [cleanStep9]).length).toBeGreaterThan(0);

    // Positive: adversarial-review row records the voice finding -> ZERO claimed_clean_conflict.
    const voiceRow = {
      skill: 'adversarial-review', via: 'ship', pass: 1, status: 'issues_found', issues_found: 1, critical: 1,
      findings: [{ ledger_id: 'p1/adversarial-native-1', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    };
    expect(claimedCleanConflicts([cleanStep9], ledgers, lPasses, [cleanStep9, voiceRow])).toEqual([]);
  });

  test('3-pass chained range_base review is accepted when anchored to whole-PR Pass 1 and refused without anchor', () => {
    const mb = '0'.repeat(40);
    const c1 = '1'.repeat(40);
    const c2 = '2'.repeat(40);
    const c3 = '3'.repeat(40);
    const t1 = 'a'.repeat(40);
    const t2 = 'b'.repeat(40);
    const t3 = 'c'.repeat(40);
    const order = [mb, c1, c2, c3];
    const isAnc = (a: string, b: string) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      return ia >= 0 && ib >= 0 && ia <= ib;
    };
    const p1 = { skill: 'review', via: 'ship', pass: 1, completed: true, converged: false, commit_full: c1, tree: t1, range_base: mb, review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1 }, review_freshness: { status: 'STALE', reason: 'stale' } };
    const p2 = { skill: 'review', via: 'ship', pass: 2, completed: true, converged: false, commit_full: c2, tree: t2, range_base: c1, review_binding: { state: 'verified', start_wtree: t2, end_wtree: t2 }, review_freshness: { status: 'STALE', reason: 'stale' } };
    const p3 = { skill: 'review', via: 'ship', pass: 3, completed: true, converged: true, commit_full: c3, tree: t3, range_base: c2, review_binding: { state: 'verified', start_wtree: t3, end_wtree: t3 }, review_freshness: { status: 'CURRENT', reason: 'clean' } };

    expect(hasCoveringWholePrPass([p1, p2, p3], c2, mb, isAnc)).toBe(true);
    expect(findCurrentFullReviewRow([p1, p2, p3], mb, isAnc, { headCommit: c3, headTree: t3 }).row).toBe(p3);
    // Negative: unanchored P2 + P3 without P1 whole-PR pass MUST refuse.
    expect(hasCoveringWholePrPass([p2, p3], c2, mb, isAnc)).toBe(false);
    expect(findCurrentFullReviewRow([p2, p3], mb, isAnc, { headCommit: c3, headTree: t3 }).row).toBeNull();
  });

  test('--context-reviewed carries spliced base-merge hunks and never bypasses unreviewed direct edits', () => {
    const repo = makeFixtureRepo({ prefix: 'rl-ctx-reviewed-' });
    repos.push(repo);
    const sharedAbs = path.join(repo.work, 'src/shared.ts');
    fs.mkdirSync(path.dirname(sharedAbs), { recursive: true });
    fs.writeFileSync(sharedAbs, 'export const top = 0;\nexport const mid1 = 1;\nexport const mid2 = 2;\nexport const mid3 = 3;\nexport const bot = 4;\n');
    repo.git('add', 'src/shared.ts');
    repo.git('commit', '-qm', 'seed shared.ts');
    repo.git('push', '-q', 'origin', 'main');

    repo.git('checkout', '-qb', 'feat');
    fs.writeFileSync(sharedAbs, 'export const top = 0;\nexport const mid1 = 1;\nexport const mid2 = 2;\nexport const mid3 = 3;\nexport const bot = 40;\n');
    repo.git('add', 'src/shared.ts');
    repo.git('commit', '-qm', 'feat: update bot');
    const runDir = path.join(repo.root, 'ctx-run');
    writeCleanPassLedger(runDir, 'p1', 1);
    logVerifiedReview(repo, { pass: 1 });

    // Base branch edits a non-overlapping line in the same file -> merge into feat splices hunks.
    repo.git('checkout', '-q', 'main');
    fs.writeFileSync(sharedAbs, 'export const top = 99;\nexport const mid1 = 1;\nexport const mid2 = 2;\nexport const mid3 = 3;\nexport const bot = 4;\n');
    repo.git('add', 'src/shared.ts');
    repo.git('commit', '-qm', 'main: update top');
    repo.git('push', '-q', 'origin', 'main');

    repo.git('checkout', '-q', 'feat');
    repo.git('merge', '--no-edit', '-q', 'origin/main');

    const headTree = repo.git('rev-parse', 'HEAD^{tree}');
    const scopedFile = path.join(repo.root, 'context-reviewed.json');
    fs.writeFileSync(scopedFile, JSON.stringify({ tree: headTree, paths: ['src/shared.ts'], verdict: 'clean', reviewer: 'opus-5-5' }));
    const loopFile = path.join(repo.root, 'ctx-loop.json');
    expect(runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile]).status).toBe(EXIT.ok);
    const body = path.join(repo.root, 'ctx-body.md');
    fs.writeFileSync(body, '## Summary\n');

    // Positive: valid --context-reviewed allows spliced base-merge file.
    const okWrite = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '65', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + loopFile, '--context-reviewed', scopedFile, '--body', body,
    ]);
    expect(okWrite.status, okWrite.err).toBe(EXIT.ok);

    // Negative: WITHOUT a base merge, --context-reviewed must NOT allow an unreviewed product edit.
    const repoDirect = makeCodeBranch('rl-ctx-direct-', { 'src/direct.ts': 'export const d = 1;\n' });
    const runDirect = path.join(repoDirect.root, 'direct-run');
    writeCleanPassLedger(runDirect, 'p1', 1);
    logVerifiedReview(repoDirect, { pass: 1 });
    fs.writeFileSync(path.join(repoDirect.work, 'src/direct.ts'), 'export const d = 2;\n');
    repoDirect.git('add', 'src/direct.ts');
    repoDirect.git('commit', '-qm', 'feat: unreviewed direct edit');
    const directTree = repoDirect.git('rev-parse', 'HEAD^{tree}');
    const directScoped = path.join(repoDirect.root, 'direct-scoped.json');
    fs.writeFileSync(directScoped, JSON.stringify({ tree: directTree, paths: ['src/direct.ts'], verdict: 'clean', reviewer: 'opus-5-5' }));
    const directLoop = path.join(repoDirect.root, 'direct-loop.json');
    expect(runBin(repoDirect, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDirect, '--out', directLoop]).status).toBe(EXIT.ok);
    const directBody = path.join(repoDirect.root, 'direct-body.md');
    fs.writeFileSync(directBody, '## Summary\n');
    const badDirect = runBin(repoDirect, 'gstack-ship-receipt', [
      'write', '--pr', '66', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + directLoop, '--context-reviewed', directScoped, '--body', directBody,
    ]);
    expect(badDirect.status).toBe(EXIT.refused);
  });

  test('publishes_numbers requires review_loop in inline mode, excluded paths do not trigger publishes_numbers, and exempt read-side receipts stay accepted', () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const treeA = '1'.repeat(40);
    const treeB = '2'.repeat(40);

    // Fix #7b: lean light/docs receipt with publishes_numbers: true STILL requires review_loop.
    expect(requiresReviewLoop({
      schema_version: 1, head: shaA, head_tree: treeA, gstack_version: REVIEW_LOOP_ENFORCE_VERSION,
      review_depth: depthObj(shaA, shaB, { depth: 'light', class: 'docs', mode: 'lean', runtime_lines: 0, publishes_numbers: true }),
    }, undefined, { freshWrite: true })).toBe(true);
    expect(requiresReviewLoop({
      schema_version: 1, head: shaA, head_tree: treeA, gstack_version: REVIEW_LOOP_ENFORCE_VERSION,
      review_depth: depthObj(shaA, shaB, { depth: 'light', class: 'docs', mode: 'lean', runtime_lines: 0 }),
    }, undefined, { freshWrite: true })).toBe(false);

    // Fix #7a: numeric prose inside an excluded review_exclude_paths file does NOT set publishes_numbers.
    const repoExcl = makeCodeBranch('rl-excl-num-', {
      'generated/report.txt': 'Benchmark pass rate improved to 98.4% (n = 500) at p < 0.01.\n',
      'docs/plain.md': 'Plain documentation note without metrics.\n',
    }, {
      policy: {
        ...BASE_POLICY,
        min_gstack_version: REVIEW_POLICY_KEY_VERSION,
        review_exclude_paths: ['generated/report.txt'],
      },
    });
    const prevEnv = {
      GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT,
      GSTACK_HOME: process.env.GSTACK_HOME,
      GSTACK_STATE_DIR: process.env.GSTACK_STATE_DIR,
    };
    process.env.GSTACK_STATE_ROOT = repoExcl.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_HOME = repoExcl.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_DIR = repoExcl.env.GSTACK_STATE_ROOT;
    let revExcl: ReturnType<typeof receiptReviewAtHead>;
    try {
      revExcl = receiptReviewAtHead(repoExcl.work, 'main', path.resolve('bin'), repoExcl.git('rev-parse', 'HEAD'));
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(revExcl.exclude.state).toBe('active');
    if (revExcl.exclude.state === 'active') expect(revExcl.exclude.excluded.has('generated/report.txt')).toBe(true);
    expect(revExcl.depth.publishes_numbers).toBeUndefined();

    // Fix #8: legacy, base_red, conditional, and platform read-side receipts are exempt even with prior reviewed_tree or counters.
    const staleLoop = { passes: 1, blocking_found: 0, deferred: 0, unrecorded: 1, reviewed_tree: treeB };
    const legacy: Partial<ShipReceipt> = { schema_version: 1, head: shaA, head_tree: treeA, gstack_version: '1.109.0.0', review_depth: depthObj(shaA, shaB), review_loop: staleLoop };
    expect(reviewLoopProblems(legacy).ok).toBe(true);
    const baseRed = { schema_version: 1 as const, head: shaA, head_tree: treeA, gstack_version: REVIEW_LOOP_ENFORCE_VERSION, base_red: { run_id: 1 }, review_depth: depthObj(shaA, shaB), review_loop: staleLoop };
    expect(reviewLoopProblems(baseRed as any).ok).toBe(true);
    const conditional: Partial<ShipReceipt> = { schema_version: 1, head: shaA, head_tree: treeA, gstack_version: REVIEW_LOOP_ENFORCE_VERSION, review_depth: depthObj(shaA, shaB), review_loop: staleLoop };
    expect(reviewLoopProblems(conditional, { conditional: true }).ok).toBe(true);
    const platform: Partial<ShipReceipt> = {
      schema_version: 1, head: shaA, head_tree: treeA, gstack_version: REVIEW_LOOP_ENFORCE_VERSION,
      review_depth: depthObj(shaA, shaB, { depth: 'platform', mode: 'platform', platform_review: { id: 'pr-1' } as any }),
      review_loop: staleLoop,
    };
    expect(reviewLoopProblems(platform).ok).toBe(true);
    // Negative: non-exempt live receipt with dirty counter or mismatched reviewed_tree STILL fails.
    expect(reviewLoopProblems(conditional).ok).toBe(false);

    // Bonus cleanup: covering Pass 2 review row with missing p2 ledger under --run flags ledger_verify_dirty.
    const repoNoP2 = makeCodeBranch('rl-missing-p2-', { 'src/x.ts': 'export const x = 1;\n' });
    const runOnlyP1 = path.join(repoNoP2.root, 'only-p1');
    writeCleanPassLedger(runOnlyP1, 'p1', 1);
    logVerifiedReview(repoNoP2, { pass: 1 });
    logVerifiedReview(repoNoP2, { pass: 2, range_base: null, timestamp: at(12) });
    const sumNoP2 = runBin(repoNoP2, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runOnlyP1, '--json']);
    expect(sumNoP2.status, sumNoP2.err).toBe(EXIT.ok);
    const noP2Json = JSON.parse(sumNoP2.out);
    expect(noP2Json.ledger_verify_dirty?.some((s: string) => s.includes('pass p2'))).toBe(true);
  });
});

describe('11. Outside-voice regressions: npm lockfile bumps, post-rebound carry mode, fix-first dispatches, and CLI voice attribution', () => {
  test('post-review npm version bump (package.json, package-lock.json, npm-shrinkwrap.json) passes write on panel and light paths, while lockfile/manifest dependency edits refuse', () => {
    const pkgBefore = JSON.stringify({ name: 'demo', version: '1.0.0', dependencies: { lodash: '4.17.21' } }, null, 2) + '\n';
    const lockBefore = JSON.stringify({
      name: 'demo',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: { '': { name: 'demo', version: '1.0.0', dependencies: { lodash: '4.17.21' } }, 'node_modules/lodash': { version: '4.17.21' } },
    }, null, 2) + '\n';
    const repo = makeFixtureRepo({ prefix: 'rl-npm-bump-' });
    repos.push(repo);
    fs.writeFileSync(path.join(repo.work, 'VERSION'), '1.0.0.0\n');
    fs.writeFileSync(path.join(repo.work, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0] - 2026-01-01\n- Initial\n');
    fs.writeFileSync(path.join(repo.work, 'package.json'), pkgBefore);
    fs.writeFileSync(path.join(repo.work, 'package-lock.json'), lockBefore);
    fs.writeFileSync(path.join(repo.work, 'npm-shrinkwrap.json'), lockBefore);
    repo.git('add', 'VERSION', 'CHANGELOG.md', 'package.json', 'package-lock.json', 'npm-shrinkwrap.json');
    repo.git('commit', '-q', '-m', 'seed npm manifests');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat-npm-bump');
    fs.mkdirSync(path.join(repo.work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo.work, 'src/core.ts'), 'export const value = 1;\n');
    repo.git('add', 'src/core.ts');
    repo.git('commit', '-q', '-m', 'add core feature');

    const runDir = path.join(repo.root, 'run-npm');
    writeCleanPassLedger(runDir, 'p1', 1);
    logVerifiedReview(repo, { pass: 1 });
    const loopFile = path.join(repo.root, 'loop-npm.json');
    expect(runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile]).status).toBe(EXIT.ok);

    // Run real gstack-version-bump (Step 12) to bump VERSION, package.json, package-lock.json, and npm-shrinkwrap.json.
    const bump = runBin(repo, 'gstack-version-bump', ['write', '--version', '1.0.1.0', '--changelog', 'Add core feature']);
    expect(bump.status, bump.out + bump.err).toBe(EXIT.ok);
    repo.git('add', 'VERSION', 'CHANGELOG.md', 'package.json', 'package-lock.json', 'npm-shrinkwrap.json');
    repo.git('commit', '-q', '-m', 'chore: release 1.0.1');

    const bodyFile = path.join(repo.root, 'body-npm.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nClean npm bump.\n');
    const ok = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '71', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(ok.status, ok.err).toBe(EXIT.ok);

    // Negative control: dependency edit inside package-lock.json after review MUST refuse.
    const tamperedLock = JSON.parse(fs.readFileSync(path.join(repo.work, 'package-lock.json'), 'utf8'));
    tamperedLock.packages['node_modules/lodash'].version = '4.17.22';
    fs.writeFileSync(path.join(repo.work, 'package-lock.json'), JSON.stringify(tamperedLock, null, 2) + '\n');
    repo.git('add', 'package-lock.json');
    repo.git('commit', '-q', '-m', 'sneaky dependency bump in lockfile');
    const badLock = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '71', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(badLock.status).toBe(EXIT.refused);
    expect(badLock.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');

    // Light-depth test-only fix + version-only manifest/lockfile bump passes, while package.json dependency edit refuses.
    const lightRepo = makeFixtureRepo({ prefix: 'rl-light-npm-' });
    repos.push(lightRepo);
    fs.writeFileSync(path.join(lightRepo.work, 'VERSION'), '1.0.0.0\n');
    fs.writeFileSync(path.join(lightRepo.work, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0] - 2026-01-01\n- Initial\n');
    fs.writeFileSync(path.join(lightRepo.work, 'package.json'), pkgBefore);
    fs.writeFileSync(path.join(lightRepo.work, 'package-lock.json'), lockBefore);
    lightRepo.git('add', 'VERSION', 'CHANGELOG.md', 'package.json', 'package-lock.json');
    lightRepo.git('commit', '-q', '-m', 'seed light npm manifests');
    lightRepo.git('push', '-q', 'origin', 'main');
    lightRepo.git('checkout', '-q', '-b', 'feat-light-npm');
    fs.mkdirSync(path.join(lightRepo.work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(lightRepo.work, 'src/tiny.ts'), 'export const t = 1;\n');
    lightRepo.git('add', 'src/tiny.ts');
    lightRepo.git('commit', '-q', '-m', 'tiny light change');
    const lightRun = path.join(lightRepo.root, 'run-light-npm');
    writeCleanPassLedger(lightRun, 'p1', 1);
    logVerifiedReview(lightRepo, {
      pass: 1,
      status: 'clean',
      findings: [{ fingerprint: 'test/tiny.test.ts:1:testing', severity: 'INFORMATIONAL', action: 'fixed', blocking: false }],
    });
    fs.mkdirSync(path.join(lightRepo.work, 'test'), { recursive: true });
    fs.writeFileSync(path.join(lightRepo.work, 'test/tiny.test.ts'), 'export const checked = true;\n');
    const lightBump = runBin(lightRepo, 'gstack-version-bump', ['write', '--version', '1.0.1.0', '--changelog', 'Tiny fix']);
    expect(lightBump.status, lightBump.out + lightBump.err).toBe(EXIT.ok);
    lightRepo.git('add', 'test/tiny.test.ts', 'VERSION', 'CHANGELOG.md', 'package.json', 'package-lock.json');
    lightRepo.git('commit', '-q', '-m', 'test fix and version bump');
    const lightLoop = path.join(lightRepo.root, 'loop-light-npm.json');
    expect(runBin(lightRepo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', lightRun, '--out', lightLoop]).status).toBe(EXIT.ok);
    const lightBody = path.join(lightRepo.root, 'body-light-npm.md');
    fs.writeFileSync(lightBody, '## Summary\n\nLight bump.\n');
    const lightOk = runBin(lightRepo, 'gstack-ship-receipt', [
      'write', '--pr', '72', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + lightLoop, '--body', lightBody,
    ]);
    expect(lightOk.status, lightOk.err).toBe(EXIT.ok);

    // Negative control on light path: adding a dependency to package.json MUST refuse.
    const badPkg = JSON.parse(fs.readFileSync(path.join(lightRepo.work, 'package.json'), 'utf8'));
    badPkg.dependencies.evil = '1.0.0';
    fs.writeFileSync(path.join(lightRepo.work, 'package.json'), JSON.stringify(badPkg, null, 2) + '\n');
    lightRepo.git('add', 'package.json');
    lightRepo.git('commit', '-q', '-m', 'unreviewed dep change');
    const lightBad = runBin(lightRepo, 'gstack-ship-receipt', [
      'write', '--pr', '72', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + lightLoop, '--body', lightBody,
    ]);
    expect(lightBad.status).toBe(EXIT.refused);
    expect(lightBad.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });

  test('carry validates reviewLoopProblems on the final carried receipt after review_depth.mode upgrades lean -> panel', () => {
    const repo = makeFixtureRepo({
      policy: {
        ...BASE_POLICY,
        min_gstack_version: REVIEW_POLICY_KEY_VERSION,
        review: { panel: 'off' },
      },
    });
    repos.push(repo);
    repo.git('checkout', '-q', '-b', 'feat-carry-mode');
    fs.mkdirSync(path.join(repo.work, 'src'), { recursive: true });
    // >30 runtime lines so review depth is standard (both before and after policy flip).
    fs.writeFileSync(path.join(repo.work, 'src/mod.ts'), Array.from({ length: 45 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n');
    repo.git('add', 'src/mod.ts');
    repo.git('commit', '-q', '-m', 'add standard-depth module');

    const head1 = repo.git('rev-parse', 'HEAD');
    const tree1 = repo.git('rev-parse', 'HEAD^{tree}');
    const baseSha1 = repo.git('rev-parse', 'origin/main');
    const leanReceipt = orderReceipt({
      schema_version: 1,
      pr: 73,
      head: head1,
      base: 'main',
      session_kind: 'unattended',
      head_tree: tree1,
      gstack_version: REVIEW_LOOP_ENFORCE_VERSION,
      review_depth: depthObj(head1, baseSha1, { depth: 'standard', class: 'code', mode: 'lean', runtime_lines: 45 }),
      review_loop: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', ledgers_read: 1, rounds: 1, reviewed_tree: tree1 },
    });
    const bodyFile = path.join(repo.root, 'body-carry-mode.md');
    fs.writeFileSync(bodyFile, placeReceipt('## Summary\n\nLean standard review.\n', leanReceipt));
    // Verify the initial lean receipt is valid on its own.
    expect(reviewLoopProblems(leanReceipt).ok).toBe(true);

    // Base switches review.panel: off -> all at the same standard depth, then branch merges main cleanly.
    repo.git('checkout', '-q', 'main');
    fs.writeFileSync(
      path.join(repo.work, '.gstack', 'ship-policy.json'),
      JSON.stringify({ ...BASE_POLICY, min_gstack_version: REVIEW_POLICY_KEY_VERSION, review: { panel: 'all' } }, null, 2) + '\n',
    );
    repo.git('add', '.gstack/ship-policy.json');
    repo.git('commit', '-q', '-m', 'enable panel review on main');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feat-carry-mode');
    repo.git('merge', '-q', '--no-edit', 'origin/main');

    const dry = runBin(repo, 'gstack-ship-receipt', [
      'carry', '--base', 'main', '--body', bodyFile, '--dry-run',
    ]);
    expect(dry.status, dry.out + dry.err).toBe(EXIT.refused);
    expect(dry.err).toContain('RECEIPT_CARRY_REFUSED');
    expect(dry.err).toContain('RECEIPT_REVIEW_LOOP_MISSING');
  });

  test('countDedupedDispatches retains completed fix-first changed Pass 1 dispatches and tokens without inflating duplicates', () => {
    const p1Row = {
      skill: 'review',
      via: 'ship',
      pass: 1,
      timestamp: at(1),
      review_scope: 'frozen',
      commit_full: 'a'.repeat(40),
      completed: true,
      converged: false,
      review_binding: { state: 'changed', started_at: at(1) },
      dispatches: [{ role: 'specialist-batched', prompt_bytes: 4000, diff_bytes: 8000 }],
      findings: [{ fingerprint: 'src/a.ts:1:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    };
    const p2Row = {
      skill: 'review',
      via: 'ship',
      pass: 2,
      timestamp: at(5),
      review_scope: 'frozen',
      commit_full: 'b'.repeat(40),
      completed: true,
      converged: true,
      review_binding: { state: 'verified', started_at: at(5) },
      dispatches: [{ role: 'specialist-batched', prompt_bytes: 4000, diff_bytes: 2000 }],
      findings: [],
    };
    const s = summarizeReviewLoop([p1Row, p2Row], SINCE);
    expect(s.dispatches).toEqual({ 'specialist-batched': 2 });
    expect(s.est_input_tokens).toBe(4500);

    // Duplicate incomplete changed or duplicate changed+verified on the same pass must NOT inflate.
    const dupIncompleteChanged = { ...p1Row, pass: 2, completed: false, timestamp: at(4) };
    const dupVerifiedP1 = { ...p1Row, timestamp: at(2), review_binding: { state: 'verified', started_at: at(2) } };
    const sNoInflate = summarizeReviewLoop([p1Row, dupVerifiedP1, dupIncompleteChanged, p2Row], SINCE);
    expect(sNoInflate.dispatches).toEqual({ 'specialist-batched': 2 });
  });

  test('gstack-review-read --run shares Step 11 voice attribution filter so recorded voice blockers do not falsely mark Step 9 UNVERIFIED while unrecorded ones still do', () => {
    const repo = makeCodeBranch('rl-cli-voice-', { 'src/voice.ts': 'export const ok = true;\n' });
    const runDir = path.join(repo.root, 'run-cli-voice');
    fs.mkdirSync(path.join(runDir, 'p1'), { recursive: true });
    const merged = path.join(runDir, 'p1', 'merged.jsonl');
    fs.writeFileSync(
      merged,
      JSON.stringify({ id: 'outside-voice#1', reader: 'outside-voice', label: 'CRITICAL', raw: '[CRITICAL] src/voice.ts:1 voice finding' }) + '\n',
    );
    writeLedger(runDir, 'p1', [
      { event: 'output', at: at(2), reader: 'specialist-batched', ids: [], review: true, merged },
      { event: 'output', at: at(3), reader: 'outside-voice', ids: ['outside-voice#1'], review: true, merged },
    ]);
    logVerifiedReview(repo, { pass: 1, status: 'clean', issues_found: 0, critical: 0, findings: [] });

    // Without an adversarial-review row recording the voice blocker, Step 9 row is UNVERIFIED.
    const unrecorded = runBin(repo, 'gstack-review-read', ['--run', runDir]);
    expect(unrecorded.status, unrecorded.err).toBe(EXIT.ok);
    const rowBefore = JSON.parse(unrecorded.out.split('---CONFIG---')[0]!.trim().split('\n')[0]!);
    expect(rowBefore.review_freshness?.status).toBe('UNVERIFIED');

    // Once the separate adversarial-review row records p1/outside-voice#1, Step 9 row stays CURRENT.
    const advStart = runBin(repo, 'gstack-review-log', ['--start', 'adversarial-review']);
    expect(advStart.status, advStart.err).toBe(EXIT.ok);
    const advToken = advStart.out.trim().split('\n')[0]!;
    const advFin = runBin(repo, 'gstack-review-log', [
      JSON.stringify({
        skill: 'adversarial-review',
        via: 'ship',
        pass: 1,
        timestamp: at(12),
        status: 'issues_found',
        issues_found: 1,
        critical: 1,
        informational: 0,
        commit: repo.git('rev-parse', '--short', 'HEAD'),
        completed: true,
        converged: false,
        findings: [{ fingerprint: 'src/voice.ts:1:voice', severity: 'CRITICAL', action: 'deferred', blocking: true, ledger_id: 'p1/outside-voice#1', raised_by: 'outside-voice' }],
      }),
      '--finish',
      advToken,
    ]);
    expect(advFin.status, advFin.err).toBe(EXIT.ok);
    const recorded = runBin(repo, 'gstack-review-read', ['--run', runDir]);
    expect(recorded.status, recorded.err).toBe(EXIT.ok);
    const rowAfter = JSON.parse(recorded.out.split('---CONFIG---')[0]!.trim().split('\n')[0]!);
    expect(rowAfter.review_freshness?.status).toBe('CURRENT');
  });
});

describe('12. Step 14.5 audit-only docs sweep, per-voice attribution, gate-dispositioned STALE rows, run-scoped coverage, bare-output refusal, and full /gstack-ship lifecycle', () => {
  test('Step 14.5 --audit-only docs directory with sweep-only ledger passes summary/write without inflating ledgers_read, while audit FETCH VIOLATION and empty p1 still fail closed', () => {
    const repo = makeCodeBranch('rl-audit-docs-', { 'src/feature.ts': 'export const ok = true;\n' });
    const runDir = path.join(repo.root, 'run-docs-audit');
    writeCleanPassLedger(runDir, 'p1', 1);
    logVerifiedReview(repo, { pass: 1 });

    // Create a genuine Step 14.5 --audit-only pass under <run>/docs and run start/end fetch sweeps.
    const docsPrompt = path.join(repo.root, 'docs-audit-prompt.md');
    fs.writeFileSync(docsPrompt, 'Read-only docs audit prompt.\n');
    const extrasFile = path.join(repo.root, 'docs-extras.json');
    fs.writeFileSync(extrasFile, JSON.stringify([{ name: 'docs-audit', prompt_file: docsPrompt, first: true }]));
    const docsDir = path.join(runDir, 'docs');
    const passRes = runBin(repo, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', docsDir, '--pass', 'docs', '--audit-only', '--extras', extrasFile,
    ]);
    expect(passRes.status, passRes.out + passRes.err).toBe(EXIT.ok);
    const swStart = runBin(repo, 'gstack-review-dispatch', ['sweep', '--manifest', path.join(docsDir, 'pass-manifest.json'), '--stage', 'first', '--phase', 'start']);
    expect(swStart.status, swStart.out + swStart.err).toBe(EXIT.ok);
    const swEnd = runBin(repo, 'gstack-review-dispatch', ['sweep', '--manifest', path.join(docsDir, 'pass-manifest.json'), '--stage', 'first', '--phase', 'end']);
    expect(swEnd.status, swEnd.out + swEnd.err).toBe(EXIT.ok);
    expect(fs.existsSync(path.join(docsDir, 'review-ledger.jsonl'))).toBe(true);

    const loopFile = path.join(repo.root, 'loop-docs.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile, '--json']);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const parsed = JSON.parse(sum.out);
    expect(parsed.ledgers_read).toBe(1);
    expect(parsed.ledger_verify_dirty).toBeUndefined();
    expect(parsed.missing_rows).toBeUndefined();

    const bodyFile = path.join(repo.root, 'body-docs.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nStep 14.5 audit-only docs pass.\n');
    const w = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '81', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(w.status, w.err).toBe(EXIT.ok);

    // Negative control: FETCH VIOLATION inside an audit-only <run>/docs ledger MUST still fail closed.
    fs.appendFileSync(path.join(docsDir, 'review-ledger.jsonl'), JSON.stringify({
      event: 'fetch-sweep', pass: 'docs', stage: 'first', attempt: 1, verdict: 'violation', found: [{ kind: 'repo', path: '/tmp/fetched' }], readers: ['audit/docs-audit'],
    }) + '\n');
    const dirtySum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile, '--json']);
    expect(dirtySum.status, dirtySum.err).toBe(EXIT.ok);
    const dirtyParsed = JSON.parse(dirtySum.out);
    expect(dirtyParsed.ledger_verify_dirty?.some((d: string) => d.includes('FETCH VIOLATION'))).toBe(true);
    const wDirty = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '81', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(wDirty.status).toBe(EXIT.refused);
    expect(wDirty.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });

  test('claimedCleanConflicts attributes Step 11 voice blockers per voice source so clean adversarial-native + recording outside-voice pass while contradicting own-source or unrecorded voices fail', () => {
    const repo = makeCodeBranch('rl-voice-attr-', { 'src/v.ts': 'export const ok = true;\n' });
    const runDir = path.join(repo.root, 'run-voice-attr');
    const p1 = writeVerifiedPassLedger(runDir, 'p1', [
      { reader: 'specialist-batched', at: at(1) },
      { reader: 'adversarial-native', at: at(2), output: 'Recommendation: Ship as-is\n' },
      {
        reader: 'outside-voice',
        at: at(3),
        output: '1. `src/v.ts:1` real defect. Severity: High. Blocks: yes\nRecommendation: Hold\n',
        outside: { provider: 'host-subagent', model: 'openai/gpt-6.3-astra', family: 'openai', native_model: 'google/gemini-4-neon', native_family: 'google' },
      },
    ]);
    const keyOf = (id: string) => `p1/${id}`;
    const ledgers = [ledgerBlockers(p1.ledger).map(b => ({ ...b, key: keyOf(b.id) }))];
    const lPasses = [ledgerPass(p1.ledger, keyOf)];
    expect(ledgers[0]!.length).toBe(1);

    const step9Clean = { skill: 'review', via: 'ship', pass: 1, status: 'clean', status_source: 'claimed', issues_found: 0, critical: 0, completed: true, converged: true, findings: [] };
    const nativeClean = { skill: 'adversarial-review', via: 'ship', pass: 1, source: 'adversarial-native', status: 'clean', status_source: 'claimed', issues_found: 0, critical: 0, completed: true, converged: true, findings: [] };
    const outsideRecorded = {
      skill: 'adversarial-review', via: 'ship', pass: 1, source: 'outside-voice', status: 'issues_open', issues_found: 1, critical: 1, completed: true, converged: false,
      findings: [{ ledger_id: 'p1/outside-voice#1', fingerprint: 'src/v.ts:1:gate', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice' }],
    };

    // Positive: clean adversarial-native + recording outside-voice -> ZERO conflicts.
    expect(claimedCleanConflicts([step9Clean], ledgers, lPasses, [step9Clean, nativeClean, outsideRecorded])).toEqual([]);

    // Negative 1: clean outside-voice claiming 0 issues while outside-voice ledger has blocker -> MUST conflict.
    const outsideClean = { skill: 'adversarial-review', via: 'ship', pass: 1, source: 'outside-voice', status: 'clean', status_source: 'claimed', issues_found: 0, critical: 0, completed: true, converged: true, findings: [] };
    expect(claimedCleanConflicts([step9Clean], ledgers, lPasses, [step9Clean, outsideClean]).length).toBeGreaterThan(0);

    // Negative 2: unattributed clean adversarial-review row when no row recorded the voice blocker -> MUST conflict.
    const unattrClean = { skill: 'adversarial-review', via: 'ship', pass: 1, status: 'clean', status_source: 'claimed', issues_found: 0, critical: 0, completed: true, converged: true, findings: [] };
    expect(claimedCleanConflicts([step9Clean], ledgers, lPasses, [step9Clean, unattrClean]).length).toBeGreaterThan(0);
  });

  test('converged gate review cleared by approved owner gate disposition passes after post-review version bump, while undispositioned critical finding refuses', () => {
    const repo = makeCodeBranch('rl-gate-disp-', { 'src/gate.ts': 'export const g = 1;\n' });
    const head1 = repo.git('rev-parse', 'HEAD');
    const fp = 'src/gate.ts:1:gate-check';
    const gateId = 'G1';

    // Log a completed, converged:true review row with 1 open gate finding.
    const findingsFile = path.join(repo.root, 'gate-findings.jsonl');
    fs.writeFileSync(findingsFile, JSON.stringify({
      fingerprint: fp, path: 'src/gate.ts', line: 1, severity: 'CRITICAL', category: 'gate',
      summary: 'gate threshold choice', action: 'open', blocking: true, gate: 'design-gate', gate_id: gateId,
    }) + '\n');
    logVerifiedReview(repo, {
      pass: 1, status: 'issues_open', issues_found: 1, critical: 1, converged: true, completed: true,
    }, findingsFile);

    // Record an approved owner gate disposition on head1.
    const disp = runBin(repo, 'gstack-approvals', [
      'gate', '--branch', 'feat', '--head', head1,
      '--finding', fp, '--gate-id', gateId,
      '--by', 'owner', '--reason', 'accepted design tradeoff', '--words', 'approved for release',
    ]);
    expect(disp.status, disp.out + disp.err).toBe(EXIT.ok);
    const dispLines = runBin(repo, 'gstack-approvals', ['dispositions', '--branch', 'feat']);
    expect(dispLines.status, dispLines.err).toBe(EXIT.ok);

    // Commit a release-metadata-only VERSION bump so the review row turns STALE at HEAD.
    fs.writeFileSync(path.join(repo.work, 'VERSION'), '1.0.1.0\n');
    repo.git('add', 'VERSION');
    repo.git('commit', '-qm', 'chore: release 1.0.1.0');

    const runDir = path.join(repo.root, 'run-disp');
    writeCleanPassLedger(runDir, 'p1', 1, [], repo.git('rev-parse', head1 + '^{tree}'));
    const loopFile = path.join(repo.root, 'loop-disp.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile]);
    expect(sum.status, sum.err).toBe(EXIT.ok);

    const bodyFile = path.join(repo.root, 'body-disp.md');
    fs.writeFileSync(bodyFile, `## Summary\n\nDispositioned gate review + release bump.\n\n${dispLines.out.trim()}\n`);
    const ok = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '82', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(ok.status, ok.err).toBe(EXIT.ok);

    // Negative control: converged:true review with an UNDISPOSITIONED critical finding + release bump MUST refuse.
    const badRepo = makeCodeBranch('rl-gate-undisp-', { 'src/gate2.ts': 'export const g = 2;\n' });
    const badFindings = path.join(badRepo.root, 'undisp-findings.jsonl');
    fs.writeFileSync(badFindings, JSON.stringify({
      fingerprint: 'src/gate2.ts:1:gate-check', path: 'src/gate2.ts', line: 1, severity: 'CRITICAL', category: 'gate',
      summary: 'unapproved gate finding', action: 'open', blocking: true, gate: 'design-gate', gate_id: 'G2',
    }) + '\n');
    logVerifiedReview(badRepo, {
      pass: 1, status: 'issues_open', issues_found: 1, critical: 1, converged: true, completed: true,
    }, badFindings);
    fs.writeFileSync(path.join(badRepo.work, 'VERSION'), '1.0.1.0\n');
    badRepo.git('add', 'VERSION');
    badRepo.git('commit', '-qm', 'chore: release 1.0.1.0');
    const badRun = path.join(badRepo.root, 'run-undisp');
    writeCleanPassLedger(badRun, 'p1', 1);
    const badLoop = path.join(badRepo.root, 'loop-undisp.json');
    expect(runBin(badRepo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', badRun, '--out', badLoop]).status).toBe(EXIT.ok);
    const badBody = path.join(badRepo.root, 'body-undisp.md');
    fs.writeFileSync(badBody, '## Summary\n\nUndispositioned.\n');
    const refused = runBin(badRepo, 'gstack-ship-receipt', [
      'write', '--pr', '83', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + badLoop, '--body', badBody,
    ]);
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });

  test('failed current run (completed:false) cannot inherit an older invocation CURRENT row on the same tree, and bare output-only ledgers fail closed', () => {
    const repo = makeCodeBranch('rl-run-scope-', { 'src/app.ts': 'export const v = 1;\n' });
    const head = repo.git('rev-parse', 'HEAD');
    const tree = repo.git('rev-parse', 'HEAD^{tree}');

    // Run 1 at t=1 passed clean on tree T.
    const slug = runBin(repo, 'gstack-slug', ['--get', 'SLUG']).out.trim();
    const logDir = path.join(repo.home, 'projects', slug);
    fs.mkdirSync(logDir, { recursive: true });
    const run1Row = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: at(1),
      commit: head.slice(0, 7), commit_full: head, tree, wtree: tree,
      completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0,
      review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree, started_at: at(1) },
      findings: [],
    };
    // Run 2 at t=20 failed with completed:false on the exact same tree T.
    const run2Failed = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: at(20),
      commit: head.slice(0, 7), commit_full: head, tree, wtree: tree,
      completed: false, converged: false, status: 'issues_open', issues_found: 0, critical: 0, informational: 0,
      review_binding: { state: 'incomplete', start_wtree: tree, end_wtree: tree, started_at: at(20) },
      findings: [],
    };
    fs.writeFileSync(path.join(logDir, 'feat-reviews.jsonl'), JSON.stringify(run1Row) + '\n' + JSON.stringify(run2Failed) + '\n');

    const run2Dir = path.join(repo.root, 'run2');
    writeCleanPassLedger(run2Dir, 'p1', 21);
    const loop2 = path.join(repo.root, 'loop2.json');
    const sum2 = runBin(repo, 'gstack-review-scope', ['summary', '--since', at(15), '--run', run2Dir, '--out', loop2, '--json']);
    expect(sum2.status, sum2.err).toBe(EXIT.ok);
    const parsed2 = JSON.parse(sum2.out);
    // Run 2's summary must NOT inherit Run 1's reviewed_tree.
    expect(parsed2.reviewed_tree).toBeUndefined();

    const body2 = path.join(repo.root, 'body2.md');
    fs.writeFileSync(body2, '## Summary\n\nFailed current run.\n');
    const w2 = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '84', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + loop2, '--body', body2,
    ]);
    expect(w2.status).toBe(EXIT.refused);
    expect(w2.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');

    // Even if someone strips `since` from review-loop.json, write MUST still refuse because newest row on HEAD is completed:false.
    const stripped = JSON.parse(fs.readFileSync(loop2, 'utf8'));
    delete stripped.since;
    stripped.reviewed_tree = tree;
    fs.writeFileSync(loop2, JSON.stringify(stripped) + '\n');
    const w2Stripped = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '84', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + loop2, '--body', body2,
    ]);
    expect(w2Stripped.status).toBe(EXIT.refused);
    expect(w2Stripped.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');

    // Tightening #5: hand-written bare output-only ledger (zero rendered briefs) MUST be marked ledger_verify_dirty and refuse write.
    const bareRepo = makeCodeBranch('rl-bare-out-', { 'src/b.ts': 'export const b = 1;\n' });
    logVerifiedReview(bareRepo, { pass: 1 });
    const bareRun = path.join(bareRepo.root, 'run-bare');
    fs.mkdirSync(path.join(bareRun, 'p1'), { recursive: true });
    const bareMerged = path.join(bareRun, 'p1', 'merged.jsonl');
    fs.writeFileSync(bareMerged, '');
    writeLedger(bareRun, 'p1', [
      { event: 'output', at: at(2), reader: 'specialist-batched', ids: [], review: true, merged: bareMerged },
    ]);
    const bareLoop = path.join(bareRepo.root, 'loop-bare.json');
    const bareSum = runBin(bareRepo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', bareRun, '--out', bareLoop, '--json']);
    expect(bareSum.status, bareSum.err).toBe(EXIT.ok);
    const bareParsed = JSON.parse(bareSum.out);
    expect(bareParsed.ledger_verify_dirty?.length).toBeGreaterThan(0);
    const bareBody = path.join(bareRepo.root, 'body-bare.md');
    fs.writeFileSync(bareBody, '## Summary\n\nBare output-only ledger.\n');
    const bareWrite = runBin(bareRepo, 'gstack-ship-receipt', [
      'write', '--pr', '85', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + bareLoop, '--body', bareBody,
    ]);
    expect(bareWrite.status).toBe(EXIT.refused);
    expect(bareWrite.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');

    // Tightening #6: exempt interactive lean light diff refuses mismatched reviewed_tree at write time.
    const exemptRepo = makeFixtureRepo({
      prefix: 'rl-exempt-tree-',
      policy: { ...BASE_POLICY, min_gstack_version: REVIEW_POLICY_KEY_VERSION, review: { panel: 'off' } },
    });
    repos.push(exemptRepo);
    exemptRepo.git('checkout', '-qb', 'feat-exempt');
    fs.mkdirSync(path.join(exemptRepo.work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(exemptRepo.work, 'src/tiny.ts'), 'export const t = 1;\n');
    exemptRepo.git('add', 'src/tiny.ts');
    exemptRepo.git('commit', '-qm', 'tiny change');
    const staleLoop = path.join(exemptRepo.root, 'stale-exempt.json');
    fs.writeFileSync(staleLoop, JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', reviewed_tree: 'f'.repeat(40) }) + '\n');
    const exemptBody = path.join(exemptRepo.root, 'body-exempt.md');
    fs.writeFileSync(exemptBody, '## Summary\n\nStale reviewed_tree on exempt diff.\n');
    const exemptBad = runBin(exemptRepo, 'gstack-ship-receipt', [
      'write', '--pr', '86', '--base', 'main', '--session-kind', 'interactive',
      '--review-loop', '@' + staleLoop, '--body', exemptBody,
    ]);
    expect(exemptBad.status).toBe(EXIT.refused);
    expect(exemptBad.err).toContain('RECEIPT_REVIEW_LOOP_INCOMPLETE');
  });

  test('end-to-end /gstack-ship lifecycle: Pass 1 (clean native + blocking outside-voice) -> fix commit -> Pass 2 clean -> Step 14.5 --audit-only docs sweep -> Step 12 npm lockfile bump -> Step 19 write + verify', () => {
    const pkgBefore = JSON.stringify({ name: 'lifecycle-demo', version: '1.0.0', dependencies: { lodash: '^4.17.21' } }, null, 2) + '\n';
    const lockBefore = JSON.stringify({
      name: 'lifecycle-demo',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: { '': { name: 'lifecycle-demo', version: '1.0.0' }, 'node_modules/lodash': { version: '4.17.21' } },
    }, null, 2) + '\n';

    const repo = makeFixtureRepo({ prefix: 'rl-e2e-ship-' });
    repos.push(repo);
    fs.writeFileSync(path.join(repo.work, 'VERSION'), '1.0.0.0\n');
    fs.writeFileSync(path.join(repo.work, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0] - 2026-01-01\n- Initial\n');
    fs.writeFileSync(path.join(repo.work, 'package.json'), pkgBefore);
    fs.writeFileSync(path.join(repo.work, 'package-lock.json'), lockBefore);
    repo.git('add', 'VERSION', 'CHANGELOG.md', 'package.json', 'package-lock.json');
    repo.git('commit', '-qm', 'seed release manifests');
    repo.git('push', '-q', 'origin', 'main');

    repo.git('checkout', '-qb', 'feat-e2e-ship');
    fs.mkdirSync(path.join(repo.work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo.work, 'src/service.ts'), 'export function run(x: number) { return x + 1; }\n');
    repo.git('add', 'src/service.ts');
    repo.git('commit', '-qm', 'feat: add service');
    const pass1Commit = repo.git('rev-parse', 'HEAD');

    const runDir = path.join(repo.root, 'ship-run');

    // Step 9 + Step 11 Pass 1: clean specialist-batched, clean adversarial-native, blocking outside-voice.
    writeVerifiedPassLedger(runDir, 'p1', [
      { reader: 'specialist-batched', at: at(1) },
      { reader: 'adversarial-native', at: at(2), output: 'Recommendation: Ship as-is\n' },
      {
        reader: 'outside-voice',
        at: at(3),
        output: '1. `src/service.ts:1` missing NaN guard. Severity: High. Blocks: yes\nRecommendation: Hold\n',
        outside: { provider: 'host-subagent', model: 'openai/gpt-6.3-astra', family: 'openai', native_model: 'google/gemini-4-neon', native_family: 'google' },
      },
    ]);
    logVerifiedReview(repo, { pass: 1, timestamp: at(4), status: 'clean', issues_found: 0, critical: 0, findings: [] });

    // Log Step 11 clean adversarial-native row and blocking outside-voice row via real gstack-review-log.
    const advStart = runBin(repo, 'gstack-review-log', ['--start', 'adversarial-review']);
    expect(advStart.status, advStart.err).toBe(EXIT.ok);
    const advFin = runBin(repo, 'gstack-review-log', [
      JSON.stringify({
        skill: 'adversarial-review', via: 'ship', pass: 1, source: 'adversarial-native', timestamp: at(5),
        status: 'clean', issues_found: 0, critical: 0, informational: 0,
        commit: repo.git('rev-parse', '--short', 'HEAD'), completed: true, converged: true, findings: [],
      }),
      '--finish', advStart.out.trim().split('\n')[0]!,
    ]);
    expect(advFin.status, advFin.err).toBe(EXIT.ok);

    const ovStart = runBin(repo, 'gstack-review-log', ['--start', 'adversarial-review']);
    expect(ovStart.status, ovStart.err).toBe(EXIT.ok);
    const ovFindingsFile = path.join(repo.root, 'ov-p1-findings.jsonl');
    fs.writeFileSync(ovFindingsFile, JSON.stringify({
      fingerprint: 'src/service.ts:1:outside-voice', path: 'src/service.ts', line: 1,
      severity: 'CRITICAL', category: 'correctness', summary: 'missing NaN guard',
      action: 'open', blocking: true, ledger_id: 'p1/outside-voice#1', raised_by: 'outside-voice',
    }) + '\n');
    const ovFin = runBin(repo, 'gstack-review-log', [
      JSON.stringify({
        skill: 'adversarial-review', via: 'ship', pass: 1, source: 'outside-voice', timestamp: at(6),
        status: 'issues_open', issues_found: 1, critical: 1, informational: 0,
        commit: repo.git('rev-parse', '--short', 'HEAD'), completed: true, converged: false,
      }),
      '--finish', ovStart.out.trim().split('\n')[0]!, '--findings', ovFindingsFile,
    ]);
    expect(ovFin.status, ovFin.err).toBe(EXIT.ok);

    // Fix commit for p1/outside-voice#1 with Review-Finding trailer.
    fs.writeFileSync(path.join(repo.work, 'src/service.ts'), 'export function run(x: number) { if (!Number.isFinite(x)) throw new Error("bad"); return x + 1; }\n');
    repo.git('add', 'src/service.ts');
    repo.git('commit', '-qm', 'fix: guard non-finite input', '--trailer', 'Review-Finding: p1/outside-voice#1 reader=outside-voice');

    // Step 9 Pass 2: clean review covering the fix.
    writeVerifiedPassLedger(runDir, 'p2', [
      { reader: 'specialist-batched', at: at(10) },
      { reader: 'red-team', at: at(11) },
    ]);
    logVerifiedReview(repo, { pass: 2, timestamp: at(12), range_base: pass1Commit, status: 'clean', issues_found: 0, critical: 0, findings: [] });

    // Step 14.5: real --audit-only docs pass under <run>/docs with start/end fetch sweeps.
    const docsPrompt = path.join(repo.root, 'e2e-docs-prompt.md');
    fs.writeFileSync(docsPrompt, 'Read-only docs audit.\n');
    const extrasFile = path.join(repo.root, 'e2e-docs-extras.json');
    fs.writeFileSync(extrasFile, JSON.stringify([{ name: 'docs-audit', prompt_file: docsPrompt, first: true }]));
    const docsDir = path.join(runDir, 'docs');
    expect(runBin(repo, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', docsDir, '--pass', 'docs', '--audit-only', '--extras', extrasFile]).status).toBe(EXIT.ok);
    expect(runBin(repo, 'gstack-review-dispatch', ['sweep', '--manifest', path.join(docsDir, 'pass-manifest.json'), '--stage', 'first', '--phase', 'start']).status).toBe(EXIT.ok);
    expect(runBin(repo, 'gstack-review-dispatch', ['sweep', '--manifest', path.join(docsDir, 'pass-manifest.json'), '--stage', 'first', '--phase', 'end']).status).toBe(EXIT.ok);

    // Step 12: real gstack-version-bump updating VERSION, CHANGELOG.md, package.json, package-lock.json.
    const bump = runBin(repo, 'gstack-version-bump', ['write', '--version', '1.0.1.0', '--changelog', 'Add finite input guard']);
    expect(bump.status, bump.out + bump.err).toBe(EXIT.ok);
    repo.git('add', 'VERSION', 'CHANGELOG.md', 'package.json', 'package-lock.json');
    repo.git('commit', '-qm', 'chore: release 1.0.1.0');

    // Step 19: summary -> write -> verify.
    const loopFile = path.join(repo.root, 'e2e-loop.json');
    const sum = runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--run', runDir, '--out', loopFile, '--json']);
    expect(sum.status, sum.err).toBe(EXIT.ok);
    const loop = JSON.parse(sum.out);
    expect(loop.passes).toBe(2);
    expect(loop.ledgers_read).toBe(2);
    expect(loop.claimed_clean_conflict).toBeUndefined();
    expect(loop.ledger_verify_dirty).toBeUndefined();
    expect(loop.missing_rows).toBeUndefined();

    const bodyFile = path.join(repo.root, 'e2e-body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nFull lifecycle ship test.\n');
    const writeRes = runBin(repo, 'gstack-ship-receipt', [
      'write', '--pr', '99', '--base', 'main', '--session-kind', 'unattended',
      '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(writeRes.status, writeRes.err).toBe(EXIT.ok);

    const verifyRes = runBin(repo, 'gstack-ship-receipt', ['verify', '--body', bodyFile]);
    expect(verifyRes.status, verifyRes.err).toBe(EXIT.ok);
  });
});

