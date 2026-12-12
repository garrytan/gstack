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
import { bindShippedReceipt } from '../lib/ship-receipt-depth';
import { REVIEW_POLICY_KEY_VERSION } from '../lib/ship-policy';
import { carryReceipt, extractReceipt, orderReceipt, placeReceipt, renderReceiptBlock } from '../lib/ship-receipt';
import { reviewFreshness } from '../lib/review-evidence';
import { inspectLedgerIntegrity, ledgerRawBlockerCountByPass } from '../lib/review-scope-integrity';
import { REVIEW_LOOP_ENFORCE_VERSION, findCurrentFullReviewRow, isLegacyReceipt, readLiveReviewRows, reviewLoopProblems } from '../lib/ship-receipt-loop';
import { spawnSync } from '../lib/spawn-sync';
import { bindTrainReceipt } from '../crew/lib/ship-queue-train-gate';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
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

function writeCleanPassLedger(dir: string, passName: string, min: number, extra: Array<Record<string, unknown>> = []): string {
  const passDir = path.join(dir, passName);
  fs.mkdirSync(passDir, { recursive: true });
  const judged = path.join(passDir, 'judged.jsonl');
  const merged = path.join(passDir, 'merged.jsonl');
  fs.writeFileSync(judged, '');
  fs.writeFileSync(merged, '');
  return writeLedger(dir, passName, [
    ...extra,
    { event: 'output', at: at(min), reader: 'specialist-batched', ids: [], review: true, merged },
    { event: 'judge', at: at(min + 1), ok: true, merged, judged, judged_sha256: promptHash(''), merged_ids: [], dropped: [], downgraded: [], added: 0, promoted: 0, folded: 0 },
  ]);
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
    fs.writeFileSync(p2Out, 'NO FINDINGS\n');
    fs.writeFileSync(p2Merged, '');
    fs.writeFileSync(p2Judged, '');
    const p2Brief = path.join(p2Dir, 'specialist-batched.md');
    fs.writeFileSync(p2Brief, '# brief\n');
    const p2Sha = promptHash('# brief\n');
    writeLedger(runDir, 'p2', [
      { event: 'rendered', at: at(10), reader: 'specialist-batched', role: 'specialist-batched', file: p2Brief, sha256: p2Sha, diff_base: p1Head, merge_base: mergeBase, pass_next: 'full', read_only: false },
      { event: 'sent', at: at(11), reader: 'specialist-batched', sha256: p2Sha },
      { event: 'output', at: at(12), reader: 'specialist-batched', file: p2Out, sha256: promptHash('NO FINDINGS\n'), ids: [], review: true, merged: p2Merged },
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
  test('pre-fix receipt at current base VERSION (1.110.3.0) without reviewed_tree or run_manifest stays legacy across verify and bindShippedReceipt', () => {
    const repo = makeCodeBranch('rl-base-ver-', { 'src/app.ts': 'export const n = 1;\n' });
    const head = repo.git('rev-parse', 'HEAD');
    const headTree = repo.git('rev-parse', 'HEAD^{tree}');
    const baseVersion = fs.readFileSync(path.resolve(import.meta.dir, '..', 'VERSION'), 'utf8').trim();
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
    const p1Dir = path.join(runDir, 'p1');
    fs.mkdirSync(p1Dir, { recursive: true });
    const p1Merged = path.join(p1Dir, 'merged.jsonl');
    const p1Judged = path.join(p1Dir, 'judged.jsonl');
    fs.writeFileSync(p1Merged, JSON.stringify({ id: 'red-team#1', reader: 'red-team', label: 'CRITICAL', raw: 'src/app.ts:1 bad value', output_sha256: 'a'.repeat(64) }) + '\n');
    fs.writeFileSync(p1Judged, JSON.stringify({ id: 'red-team#1', severity: 'CRITICAL' }) + '\n');
    writeLedger(runDir, 'p1', [
      { event: 'output', at: at(1), reader: 'red-team', ids: ['red-team#1'], review: true, merged: p1Merged, sha256: 'a'.repeat(64) },
      { event: 'judge', at: at(2), ok: true, merged: p1Merged, judged: p1Judged, judged_sha256: promptHash(fs.readFileSync(p1Judged, 'utf8')), merged_ids: ['red-team#1'], dropped: [], downgraded: [], added: 0, promoted: 0, folded: 0 },
    ]);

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
