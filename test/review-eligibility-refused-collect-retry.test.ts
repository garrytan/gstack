import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateReviewRun } from '../lib/review-eligibility';
import { appendEvent, collect, verify, verifyLedgerOutputs } from '../lib/review-ledger';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('evaluateReviewRun refused review:false collect retry handling', () => {
  const ROOT = '/tmp/review-eligibility-retry-repo';
  const T2 = '2bbfdd660b852bbfdd660b852bbfdd660b852bbf';
  const T4 = '4ca9110022ee4ca9110022ee4ca9110022ee4ca9';
  const T5 = '1dfaee513ccd1dfaee513ccd1dfaee513ccd1dfa';
  const H2 = '2222222222222222222222222222222222222222';
  const H5 = '5555555555555555555555555555555555555555';

  const makeRow = (pass: number, head: string, tree: string, overrides: Record<string, unknown> = {}) => ({
    skill: 'review',
    via: 'ship',
    pass,
    status: 'clean',
    issues_found: 0,
    critical: 0,
    completed: true,
    converged: pass === 5,
    commit_full: head,
    tree,
    wtree: tree,
    review_scope: 'frozen',
    timestamp: `2026-12-17T00:0${pass}:00Z`,
    review_binding: { state: 'verified', started_at: `2026-12-17T00:0${pass}:00Z`, start_wtree: tree, end_wtree: tree },
    findings: [],
    ...overrides,
  });

  const writeLedger = (runDir: string, dirName: string, events: Record<string, unknown>[]) => {
    const dir = path.join(runDir, dirName);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'review-ledger.jsonl');
    fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    return file;
  };

  const makeCleanP5Events = (tree = T5) => {
    const full = `${tree} ${ROOT}`;
    return ['specialist:batched', 'red-team', 'adversarial-native', 'outside-voice'].flatMap(reader => [
      { event: 'rendered', reader, tree: full },
      { event: 'output', reader, ids: [], review: true, tree: full, reported_tree: full, tree_ok: true },
    ]);
  };

  const makeInput = (
    files: string[],
    rows = [makeRow(2, H2, T2), makeRow(5, H5, T5)],
    extra: Partial<Parameters<typeof evaluateReviewRun>[0]> = {},
  ): Parameters<typeof evaluateReviewRun>[0] => ({
    summary: {
      passes: rows.length,
      blocking_found: 0,
      deferred: 0,
      noted: 0,
      fixed: 0,
      scope: 'frozen' as const,
      review_complete: true,
      review_tree: `${T5} ${ROOT}`,
    },
    rows,
    files,
    since: '2026-12-17T00:00:00Z',
    base: 'main',
    unlogged: [],
    blockers: 0,
    allowLegacy: false,
    ...extra,
  });

  test('ignores superseded prior-pass refused review:false collect attempts when final pass is clean', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-pos1-'));
    tempDirs.push(runDir);
    const fullT2 = `${T2} ${ROOT}`;
    const p2 = writeLedger(runDir, 'p2', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT2 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT2, reported_tree: 'none', tree_ok: false },
    ]);
    const p5 = writeLedger(runDir, 'p5', makeCleanP5Events());

    const res = evaluateReviewRun(makeInput([p2, p5]));
    expect(res).toEqual({ mode: 'strict' });
  });

  test('ignores final-pass refused review:false collect attempt when superseded by a later accepted clean output for the same reader', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-pos2-'));
    tempDirs.push(runDir);
    const fullT5 = `${T5} ${ROOT}`;
    const p5 = writeLedger(runDir, 'p5', [
      ...makeCleanP5Events().filter(e => e.reader !== 'outside-voice'),
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);

    expect(evaluateReviewRun(makeInput([p5], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });
  });

  test('supports carried tree replacement when a final-pass refused collect attempt is replaced by a clean carried-tree output for the same reader', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-pos3-'));
    tempDirs.push(runDir);
    const fullT4 = `${T4} ${ROOT}`;
    const p5 = writeLedger(runDir, 'p5', [
      ...makeCleanP5Events(T4).filter(e => e.reader !== 'outside-voice'),
      { event: 'rendered', reader: 'outside-voice', tree: fullT4 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT4, reported_tree: 'none', tree_ok: false },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT4, reported_tree: fullT4, tree_ok: true },
    ]);

    expect(evaluateReviewRun(makeInput([p5], [makeRow(5, H5, T5)], { carriedFromTree: T4 }))).toEqual({ mode: 'strict' });
  });

  test('fails closed on accepted (review !== false) output mismatches or tree_ok === false', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-neg1-'));
    tempDirs.push(runDir);
    const fullT5 = `${T5} ${ROOT}`;

    const p5WrongReported = writeLedger(path.join(runDir, 'a'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: 'none', tree_ok: false },
    ]);
    expect(evaluateReviewRun(makeInput([p5WrongReported], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p5TreeOkFalse = writeLedger(path.join(runDir, 'b'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: false },
    ]);
    expect(evaluateReviewRun(makeInput([p5TreeOkFalse], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p5LegacyOmittedReview = writeLedger(path.join(runDir, 'c'), 'p5', [
      { event: 'rendered', reader: 'specialist:batched', tree: fullT5 },
      { event: 'output', reader: 'specialist:batched', tree: fullT5, reported_tree: `${T2} ${ROOT}`, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p5LegacyOmittedReview], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p2AcceptedBad = writeLedger(path.join(runDir, 'd'), 'p2', [
      { event: 'rendered', reader: 'outside-voice', tree: `${T2} ${ROOT}` },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: `${T2} ${ROOT}`, reported_tree: `${T2} ${ROOT}`, tree_ok: false },
    ]);
    const p5Clean = writeLedger(path.join(runDir, 'd'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([p2AcceptedBad, p5Clean]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
  });

  test('fails closed on unreplaced final-pass refused review:false output, including wrong-reader or earlier-only substitution', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-neg2-'));
    tempDirs.push(runDir);
    const fullT5 = `${T5} ${ROOT}`;

    const p5Unreplaced = writeLedger(path.join(runDir, 'a'), 'p5', [
      { event: 'rendered', reader: 'specialist:batched', tree: fullT5 },
      { event: 'output', reader: 'specialist:batched', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
    ]);
    expect(evaluateReviewRun(makeInput([p5Unreplaced], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p5DifferentReader = writeLedger(path.join(runDir, 'b'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'rendered', reader: 'red-team', tree: fullT5 },
      { event: 'output', reader: 'red-team', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p5DifferentReader], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p5CleanThenRefused = writeLedger(path.join(runDir, 'c'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
    ]);
    expect(evaluateReviewRun(makeInput([p5CleanThenRefused], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p5EmptyReader = writeLedger(path.join(runDir, 'd'), 'p5', [
      { event: 'rendered', reader: '', tree: fullT5 },
      { event: 'output', reader: '', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'output', reader: '', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p5EmptyReader], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p5IncompleteRefusal = writeLedger(path.join(runDir, 'e'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p5IncompleteRefusal], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    for (const [label, badLater] of [
      ['unavailable', { unavailable: 'timeout' }],
      ['incomplete_input', { incomplete_input: 'missing diff' }],
      ['returned_refusal', { blocked_kind: 'returned_refusal' }],
    ] as const) {
      const p5BadLater = writeLedger(path.join(runDir, `f-${label}`), 'p5', [
        { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
        { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
        { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true, ...badLater },
      ]);
      expect(evaluateReviewRun(makeInput([p5BadLater], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }
  });

  test('fails closed on tampered review:false carrying non-empty, non-array, or omitted ids', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-neg3-'));
    tempDirs.push(runDir);
    const fullT2 = `${T2} ${ROOT}`;
    const fullT5 = `${T5} ${ROOT}`;

    const p2Tampered = writeLedger(path.join(runDir, 'a'), 'p2', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT2 },
      { event: 'output', reader: 'outside-voice', ids: ['outside-voice#1'], review: false, tree: fullT2, reported_tree: 'none', tree_ok: false },
    ]);
    const p5Clean = writeLedger(path.join(runDir, 'a'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([p2Tampered, p5Clean]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p5TamperedReplaced = writeLedger(path.join(runDir, 'b'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: ['outside-voice#1'], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      ...makeCleanP5Events(),
    ]);
    expect(evaluateReviewRun(makeInput([p5TamperedReplaced], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p2NonArrayIds = writeLedger(path.join(runDir, 'c'), 'p2', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT2 },
      { event: 'output', reader: 'outside-voice', ids: 'outside-voice#1', review: false, tree: fullT2, reported_tree: 'none', tree_ok: false },
    ]);
    const p5CleanC = writeLedger(path.join(runDir, 'c'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([p2NonArrayIds, p5CleanC]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p2OmittedIds = writeLedger(path.join(runDir, 'd'), 'p2', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT2 },
      { event: 'output', reader: 'outside-voice', review: false, tree: fullT2, reported_tree: 'none', tree_ok: false },
    ]);
    const p5CleanD = writeLedger(path.join(runDir, 'd'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([p2OmittedIds, p5CleanD]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
  });

  test('accepts final-pass cross-reader retry_of chains and real collect() pN-voices shapes while failing closed on mismatched slices and cycles', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-cross-'));
    tempDirs.push(runDir);
    const fullT5 = `${T5} ${ROOT}`;

    // Real collect() --unavailable (omitted tree) in p5-voices superseded by retry_of outside-voice/opus-read-only
    const voicesDirA = path.join(runDir, 'a', 'p5-voices');
    fs.mkdirSync(voicesDirA, { recursive: true });
    const ledgerA = path.join(voicesDirA, 'review-ledger.jsonl');
    const mergedA = path.join(voicesDirA, 'merged.jsonl');
    appendEvent(ledgerA, { event: 'rendered', reader: 'outside-voice', tree: fullT5 });
    collect(ledgerA, 'outside-voice', 'host unavailable', mergedA, undefined, 'cyber_policy_refused');
    appendEvent(ledgerA, { event: 'rendered', reader: 'outside-voice/opus-read-only', retry_of: 'outside-voice', tree: fullT5 });
    collect(
      ledgerA,
      'outside-voice/opus-read-only',
      `REVIEWED_TREE: ${fullT5}\nRecommendation: Ship as-is because no defects remain.\nVERDICT: CLEAN\n`,
      mergedA,
      undefined,
      undefined,
      { expected: fullT5, reported: fullT5, ok: true, moved: false },
    );
    const p5A = writeLedger(path.join(runDir, 'a'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([p5A, ledgerA], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    // 2-hop retry_of chain where initial returned_refusal carried a valid REVIEWED_TREE
    const voicesB = writeLedger(path.join(runDir, 'b'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'outside-voice/opus-read-only', retry_of: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice/opus-read-only', ids: [], review: false, unavailable: 'cyber_policy_refused' },
      { event: 'rendered', reader: 'outside-voice/gemini-4-carbon', retry_of: 'outside-voice/opus-read-only', tree: fullT5 },
      { event: 'output', reader: 'outside-voice/gemini-4-carbon', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    const p5B = writeLedger(path.join(runDir, 'b'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([p5B, voicesB], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    // Same-slice outside-voice retry passes on returned_refusal/unavailable; mismatched slice fails closed
    const voicesSameSlice = writeLedger(path.join(runDir, 'c'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice#1/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice#1/2', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'outside-voice/opus-read-only#1/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice/opus-read-only#1/2', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([voicesSameSlice], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    const voicesBadSlice = writeLedger(path.join(runDir, 'd'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice#1/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice#1/2', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'outside-voice#2/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice#2/2', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([voicesBadSlice], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // Cyclic retry_of graph after target render executes chainsEpisodeTo, terminates cleanly, and fails closed
    const p5Cycle = writeLedger(path.join(runDir, 'e'), 'p5', [
      { event: 'rendered', reader: 'specialist/target', tree: fullT5 },
      { event: 'output', reader: 'specialist/target', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'specialist/a', retry_of: 'specialist/b', tree: fullT5 },
      { event: 'rendered', reader: 'specialist/b', retry_of: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/b', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p5Cycle], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
  });

  test('fails closed on present foreign e.tree in refused review:false output while allowing omitted tree on unavailable prior-pass attempts', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-foreign-'));
    tempDirs.push(runDir);
    const fullT2 = `${T2} ${ROOT}`;
    const fullT5 = `${T5} ${ROOT}`;
    const fullForeign = `${'9'.repeat(40)} ${ROOT}`;

    // Present foreign e.tree in superseded prior pass p2 fails closed
    const p2Foreign = writeLedger(path.join(runDir, 'a'), 'p2', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT2 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullForeign, reported_tree: 'none', tree_ok: false },
    ]);
    const p5A = writeLedger(path.join(runDir, 'a'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([p2Foreign, p5A]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // Present foreign e.tree in final pass p5 fails closed even when followed by a clean output for the same reader
    const p5Foreign = writeLedger(path.join(runDir, 'b'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullForeign, reported_tree: 'none', tree_ok: false },
      ...makeCleanP5Events(),
    ]);
    expect(evaluateReviewRun(makeInput([p5Foreign], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // Omitted tree (--unavailable) in superseded prior pass p2 passes
    const p2Unavailable = writeLedger(path.join(runDir, 'c'), 'p2', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT2 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, unavailable: 'timeout' },
    ]);
    const p5C = writeLedger(path.join(runDir, 'c'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([p2Unavailable, p5C]))).toEqual({ mode: 'strict' });
  });

  test('fails closed on malformed non-review outputs with matching trees and malformed omitted-tree records', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-malformed-'));
    tempDirs.push(runDir);
    const fullT2 = `${T2} ${ROOT}`;
    const fullT5 = `${T5} ${ROOT}`;

    // 1. Matching-tree malformed outputs falling through refused-retry branch must fail closed with REVIEW_STAGES_INCOMPLETE
    for (const [label, badEvent] of [
      ['review-false-non-empty-ids', { event: 'output', reader: 'outside-voice', ids: ['outside-voice#1'], review: false, tree: fullT5, reported_tree: fullT5, tree_ok: true }],
      ['review-false-missing-ids', { event: 'output', reader: 'outside-voice', review: false, tree: fullT5, reported_tree: fullT5, tree_ok: true }],
      ['non-array-ids', { event: 'output', reader: 'outside-voice', ids: 'outside-voice#1', review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true }],
      ['unavailable-with-review-true', { event: 'output', reader: 'outside-voice', ids: [], review: true, unavailable: 'timeout', tree: fullT5, reported_tree: fullT5, tree_ok: true }],
      ['incomplete-input-with-review-true', { event: 'output', reader: 'outside-voice', ids: [], review: true, incomplete_input: 'missing diff', tree: fullT5, reported_tree: fullT5, tree_ok: true }],
      ['returned-refusal-with-review-true', { event: 'output', reader: 'outside-voice', ids: [], review: true, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true }],
    ] as const) {
      const p5 = writeLedger(path.join(runDir, `fallthrough-${label}`), 'p5', [
        { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
        badEvent,
      ]);
      expect(evaluateReviewRun(makeInput([p5], [makeRow(5, H5, T5)])), label).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    }

    // 2. Malformed omitted-tree review:false records fail closed even on superseded prior pass p2
    for (const [label, badP2] of [
      ['no-unavailable-or-refusal', { event: 'output', reader: 'outside-voice', ids: [], review: false }],
      ['empty-unavailable', { event: 'output', reader: 'outside-voice', ids: [], review: false, unavailable: '   ' }],
      ['omitted-tree-with-reported-tree', { event: 'output', reader: 'outside-voice', ids: [], review: false, unavailable: 'timeout', reported_tree: fullT5 }],
      ['omitted-tree-with-tree-ok-false', { event: 'output', reader: 'outside-voice', ids: [], review: false, unavailable: 'timeout', tree_ok: false }],
      ['empty-reader-on-p2', { event: 'output', reader: '', ids: [], review: false, unavailable: 'timeout' }],
    ] as const) {
      const p2 = writeLedger(path.join(runDir, `omitted-${label}`), 'p2', [
        { event: 'rendered', reader: 'outside-voice', tree: fullT2 },
        badP2,
      ]);
      const p5 = writeLedger(path.join(runDir, `omitted-${label}`), 'p5', makeCleanP5Events());
      expect(evaluateReviewRun(makeInput([p2, p5])), label).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }

    // 3. Prior-pass ledger with only tree-less refused output still validates rowTree
    const p2OnlyOmitted = writeLedger(path.join(runDir, 'bad-row-tree'), 'p2', [
      { event: 'output', reader: 'outside-voice', ids: [], review: false, unavailable: 'timeout' },
    ]);
    const p5BadRow = writeLedger(path.join(runDir, 'bad-row-tree'), 'p5', makeCleanP5Events());
    const badP2Row = makeRow(2, H2, T2, { review_binding: { state: 'verified', started_at: '2026-12-17T00:02:00Z', start_wtree: 'not-a-sha', end_wtree: T2 } });
    expect(evaluateReviewRun(makeInput([p2OnlyOmitted, p5BadRow], [badP2Row, makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 4. Unreplaced final-pass real collect() --unavailable output refuses as REVIEW_STAGES_INCOMPLETE (not tree mismatch)
    const unrepDir = path.join(runDir, 'unreplaced-unavail', 'p5-voices');
    fs.mkdirSync(unrepDir, { recursive: true });
    const unrepLedger = path.join(unrepDir, 'review-ledger.jsonl');
    const unrepMerged = path.join(unrepDir, 'merged.jsonl');
    appendEvent(unrepLedger, { event: 'rendered', reader: 'outside-voice', tree: fullT5 });
    collect(unrepLedger, 'outside-voice', 'host unavailable', unrepMerged, undefined, 'cyber_policy_refused');
    const p5Unrep = writeLedger(path.join(runDir, 'unreplaced-unavail'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([p5Unrep, unrepLedger], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
  });

  test('enforces episode-ordered retry_of, rejects quarantined or pre-rendered replacements, and supports reused retry reader keys', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-episodes-'));
    tempDirs.push(runDir);
    const fullT5 = `${T5} ${ROOT}`;

    // 1. Independent non-outside-voice multi-hop retry_of chain on returned_refusal passes; omitting retry_of fails closed
    const multiHop = writeLedger(path.join(runDir, 'multihop-ok'), 'p5', [
      { event: 'rendered', reader: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'specialist/b', retry_of: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/b', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'specialist/c', retry_of: 'specialist/b', tree: fullT5 },
      { event: 'output', reader: 'specialist/c', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([multiHop], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    const multiHopNoChain = writeLedger(path.join(runDir, 'multihop-nochain'), 'p5', [
      { event: 'rendered', reader: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'specialist/c', tree: fullT5 },
      { event: 'output', reader: 'specialist/c', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([multiHopNoChain], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 2. Later uncollected retry_of render cannot retroactively credit an earlier unrelated output
    const retro = writeLedger(path.join(runDir, 'retro'), 'p5', [
      { event: 'rendered', reader: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'specialist/b', tree: fullT5 },
      { event: 'output', reader: 'specialist/b', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'specialist/b', retry_of: 'specialist/a', tree: fullT5 },
    ]);
    expect(evaluateReviewRun(makeInput([retro], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 3. Reusing a retry reader key across two targets in separate episodes preserves both mappings
    const reusedKey = writeLedger(path.join(runDir, 'reused-key'), 'p5', [
      { event: 'rendered', reader: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'specialist/retry', retry_of: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/retry', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'specialist/x', tree: fullT5 },
      { event: 'output', reader: 'specialist/x', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'specialist/retry', retry_of: 'specialist/x', tree: fullT5 },
      { event: 'output', reader: 'specialist/retry', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([reusedKey], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    // 4. Output inside a quarantined episode cannot supersede an earlier refused output (cross-reader and same-reader)
    const quarantined = writeLedger(path.join(runDir, 'quarantined'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'outside-voice/opus-read-only', retry_of: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice/opus-read-only', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'quarantined', reader: 'outside-voice/opus-read-only', ids: [] },
    ]);
    expect(evaluateReviewRun(makeInput([quarantined], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    const sameReaderQuarantined = writeLedger(path.join(runDir, 'same-quarantined'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
    ]);
    expect(evaluateReviewRun(makeInput([sameReaderQuarantined], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const unrenderedSameReader = writeLedger(path.join(runDir, 'unrendered-same'), 'p5', [
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([unrenderedSameReader], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const unrenderedCrossReader = writeLedger(path.join(runDir, 'unrendered-cross'), 'p5', [
      { event: 'output', reader: 'outside-voice', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'outside-voice/opus-read-only', retry_of: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice/opus-read-only', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([unrenderedCrossReader], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 5. Cross-reader outside-voice rendered BEFORE the refused episode cannot supersede it
    const preRendered = writeLedger(path.join(runDir, 'pre-rendered'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice/opus-read-only', tree: fullT5 },
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'output', reader: 'outside-voice/opus-read-only', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([preRendered], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 6. Non-boolean review and tree_ok values on replacement or standalone outputs are rejected
    for (const [label, badReview] of [['null', null], ['zero', 0], ['string', 'false']] as const) {
      const repBad = writeLedger(path.join(runDir, `rep-rev-${label}`), 'p5', [
        { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
        { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
        { event: 'output', reader: 'outside-voice', ids: [], review: badReview, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      ]);
      expect(evaluateReviewRun(makeInput([repBad], [makeRow(5, H5, T5)])), `rep-${label}`).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

      const standaloneBad = writeLedger(path.join(runDir, `standalone-rev-${label}`), 'p5', [
        { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
        { event: 'output', reader: 'outside-voice', ids: [], review: badReview, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      ]);
      expect(evaluateReviewRun(makeInput([standaloneBad], [makeRow(5, H5, T5)])), `standalone-${label}`).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    }
    for (const [label, badTreeOk] of [['null', null], ['string', 'false']] as const) {
      const standaloneTree = writeLedger(path.join(runDir, `standalone-tok-${label}`), 'p5', [
        { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
        { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: badTreeOk },
      ]);
      expect(evaluateReviewRun(makeInput([standaloneTree], [makeRow(5, H5, T5)])), `tok-${label}`).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }
  });

  test('aligns same-episode sent, cross-episode quarantine, cross-reader refusal kind, omitted-tree rules, and cross-pass coverage with verify()', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-verify-align-'));
    tempDirs.push(runDir);
    const fullT2 = `${T2} ${ROOT}`;
    const fullT5 = `${T5} ${ROOT}`;
    const SHA_A = 'a'.repeat(64);
    const SHA_BAD = 'b'.repeat(64);

    // 1. Same-episode replacement with sent events requires an intervening verbatim sent
    const noSecondSent = writeLedger(path.join(runDir, 'no-second-sent'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_A, tree: fullT5 },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_A },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([noSecondSent], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const wrongSecondSent = writeLedger(path.join(runDir, 'wrong-second-sent'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_A, tree: fullT5 },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_A },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_BAD },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([wrongSecondSent], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const withVerbatimResend = writeLedger(path.join(runDir, 'verbatim-resend'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_A, tree: fullT5 },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_A },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_A },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([withVerbatimResend], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    // 2. Same-reader cross-episode replacement requires prior episode quarantine
    const unquarantinedRerender = writeLedger(path.join(runDir, 'unquarantined-rerender'), 'p5', [
      { event: 'rendered', reader: 'specialist-batched', tree: fullT5 },
      { event: 'output', reader: 'specialist-batched', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'rendered', reader: 'specialist-batched', tree: fullT5 },
      { event: 'output', reader: 'specialist-batched', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([unquarantinedRerender], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const quarantinedRerender = writeLedger(path.join(runDir, 'quarantined-rerender'), 'p5', [
      { event: 'rendered', reader: 'specialist-batched', tree: fullT5 },
      { event: 'output', reader: 'specialist-batched', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'quarantined', reader: 'specialist-batched', ids: [] },
      { event: 'rendered', reader: 'specialist-batched', tree: fullT5 },
      { event: 'output', reader: 'specialist-batched', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([quarantinedRerender], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    // 3. Cross-reader retry_of cannot waive plain wrong_tree or incomplete_input
    const crossWrongTree = writeLedger(path.join(runDir, 'cross-wrong-tree'), 'p5', [
      { event: 'rendered', reader: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'rendered', reader: 'specialist/b', retry_of: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/b', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([crossWrongTree], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const crossIncomplete = writeLedger(path.join(runDir, 'cross-incomplete'), 'p5', [
      { event: 'rendered', reader: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, incomplete_input: 'missing diff', tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'specialist/b', retry_of: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/b', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([crossIncomplete], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 4. Omitted-tree returned_refusal (replaced/unreplaced/prior-pass) and non-outside-voice unavailable rejection
    const omittedRefusalReplaced = writeLedger(path.join(runDir, 'omitted-refusal-ok'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, blocked_kind: 'returned_refusal' },
      { event: 'rendered', reader: 'outside-voice/opus-read-only', retry_of: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice/opus-read-only', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([omittedRefusalReplaced], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    const omittedRefusalUnrep = writeLedger(path.join(runDir, 'omitted-refusal-unrep'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, blocked_kind: 'returned_refusal' },
    ]);
    expect(evaluateReviewRun(makeInput([omittedRefusalUnrep], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    const nonOvUnavailable = writeLedger(path.join(runDir, 'non-ov-unavail'), 'p2', [
      { event: 'rendered', reader: 'red-team', tree: fullT2 },
      { event: 'output', reader: 'red-team', ids: [], review: false, unavailable: 'timeout' },
    ]);
    const p5RedTeam = writeLedger(path.join(runDir, 'non-ov-unavail'), 'p5', [
      { event: 'rendered', reader: 'red-team', tree: fullT5 },
      { event: 'output', reader: 'red-team', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([nonOvUnavailable, p5RedTeam]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 5. Prior-pass unreplaced refusal is waived ONLY when covered in a later pass (not when later pass skips that reader)
    const p2VoicesUnrepWrongTree = writeLedger(path.join(runDir, 'prior-skipped-wt'), 'p2-voices', [
      { event: 'rendered', reader: 'adversarial-native', tree: fullT2 },
      { event: 'output', reader: 'adversarial-native', ids: [], review: false, tree: fullT2, reported_tree: 'none', tree_ok: false },
    ]);
    const p5NoAdversarial = writeLedger(path.join(runDir, 'prior-skipped-wt'), 'p5', makeCleanP5Events().filter(e => e.reader !== 'adversarial-native'));
    expect(evaluateReviewRun(makeInput([p2VoicesUnrepWrongTree, p5NoAdversarial]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const p2VoicesUnrepRefusal = writeLedger(path.join(runDir, 'prior-skipped-ref'), 'p2-voices', [
      { event: 'rendered', reader: 'adversarial-native', tree: fullT2 },
      { event: 'output', reader: 'adversarial-native', ids: [], review: false, blocked_kind: 'returned_refusal' },
    ]);
    const p5NoAdversarial2 = writeLedger(path.join(runDir, 'prior-skipped-ref'), 'p5', makeCleanP5Events().filter(e => e.reader !== 'adversarial-native'));
    expect(evaluateReviewRun(makeInput([p2VoicesUnrepRefusal, p5NoAdversarial2]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    const p2VoicesCoveredLater = writeLedger(path.join(runDir, 'prior-covered'), 'p2-voices', [
      { event: 'rendered', reader: 'adversarial-native', tree: fullT2 },
      { event: 'output', reader: 'adversarial-native', ids: [], review: false, blocked_kind: 'returned_refusal' },
    ]);
    const p5WithAdversarial = writeLedger(path.join(runDir, 'prior-covered'), 'p5-voices', [
      { event: 'rendered', reader: 'adversarial-native', tree: fullT5 },
      { event: 'output', reader: 'adversarial-native', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p2VoicesCoveredLater, p5WithAdversarial]))).toEqual({ mode: 'strict' });

    const p2UnrenderedRefused = writeLedger(path.join(runDir, 'prior-unrendered'), 'p2-voices', [
      { event: 'output', reader: 'outside-voice', ids: [], review: false, blocked_kind: 'returned_refusal' },
    ]);
    const p5OvClean = writeLedger(path.join(runDir, 'prior-unrendered'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([p2UnrenderedRefused, p5OvClean]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
  });

  test('handles stage-resumed unavailable, unsent rendered sha256, cross-pass slice changes, conflicting refusal metadata, quarantined->refusal->retry chains, and cancelled/blocked episodes', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-verify-sot-'));
    tempDirs.push(runDir);
    const fullT2 = `${T2} ${ROOT}`;
    const fullT5 = `${T5} ${ROOT}`;
    const SHA_1 = '1'.repeat(64);
    const SHA_2 = '2'.repeat(64);
    const SHA_3 = '3'.repeat(64);

    // 1. Same-reader stage-resumed outside-voice after --unavailable passes
    const stageResumed = writeLedger(path.join(runDir, 'stage-resumed'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_1, tree: fullT5 },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_1 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, unavailable: 'timeout' },
      { event: 'stage-resumed', pass: 'p5', reader: 'outside-voice', stage: 'voices', tree: fullT5, attempt: 1 },
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_2, tree: fullT5 },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_2 },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([stageResumed], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    // 2. Unsent episodes whose rendered brief carries sha256 fail closed (retry, quarantined rerun, prior-pass)
    const unsentRetry = writeLedger(path.join(runDir, 'unsent-retry'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_1, tree: fullT5 },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_1 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, blocked_kind: 'returned_refusal' },
      { event: 'rendered', reader: 'outside-voice/opus-read-only', sha256: SHA_2, retry_of: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice/opus-read-only', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([unsentRetry], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    const unsentQuarantinedRerun = writeLedger(path.join(runDir, 'unsent-quarantine'), 'p5', [
      { event: 'rendered', reader: 'specialist-batched', sha256: SHA_1, tree: fullT5 },
      { event: 'sent', reader: 'specialist-batched', sha256: SHA_1 },
      { event: 'output', reader: 'specialist-batched', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'quarantined', reader: 'specialist-batched', ids: [] },
      { event: 'rendered', reader: 'specialist-batched', sha256: SHA_2, tree: fullT5 },
      { event: 'output', reader: 'specialist-batched', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([unsentQuarantinedRerun], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const unsentPriorPass = writeLedger(path.join(runDir, 'unsent-prior'), 'p2', [
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_1, tree: fullT2 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, unavailable: 'timeout' },
    ]);
    const p5UnsentPrior = writeLedger(path.join(runDir, 'unsent-prior'), 'p5', makeCleanP5Events());
    expect(evaluateReviewRun(makeInput([unsentPriorPass, p5UnsentPrior]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 3. Cross-pass sliced <-> unsliced coverage: sliced->unsliced passes, unsliced->complete slices passes, partial slice fails closed
    const p2Sliced = writeLedger(path.join(runDir, 'slice-to-unslice'), 'p2-voices', [
      { event: 'rendered', reader: 'outside-voice#1/2', tree: fullT2 },
      { event: 'output', reader: 'outside-voice#1/2', ids: [], review: false, unavailable: 'timeout' },
    ]);
    const p5Unsliced = writeLedger(path.join(runDir, 'slice-to-unslice'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p2Sliced, p5Unsliced]))).toEqual({ mode: 'strict' });

    const p2Unsliced = writeLedger(path.join(runDir, 'unslice-to-complete'), 'p2-voices', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT2 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, unavailable: 'timeout' },
    ]);
    const p5CompleteSlices = writeLedger(path.join(runDir, 'unslice-to-complete'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice#1/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice#1/2', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'rendered', reader: 'outside-voice/opus-read-only#2/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice/opus-read-only#2/2', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p2Unsliced, p5CompleteSlices]))).toEqual({ mode: 'strict' });

    const p2UnslicedPartial = writeLedger(path.join(runDir, 'unslice-to-partial'), 'p2-voices', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT2 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, unavailable: 'timeout' },
    ]);
    const p5PartialSlices = writeLedger(path.join(runDir, 'unslice-to-partial'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice#1/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice#1/2', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p2UnslicedPartial, p5PartialSlices]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 4. Conflicting metadata on returned_refusal (incomplete_input, unavailable, or tree_ok:false with matching reported_tree) fails closed
    for (const [label, badEv, expected] of [
      ['with-incomplete-input', { event: 'output', reader: 'specialist/a', ids: [], review: false, blocked_kind: 'returned_refusal', incomplete_input: 'missing diff', tree: fullT5, reported_tree: fullT5, tree_ok: true }, 'REVIEW_STAGES_INCOMPLETE'],
      ['with-non-ov-unavailable', { event: 'output', reader: 'specialist/a', ids: [], review: false, blocked_kind: 'returned_refusal', unavailable: 'timeout', tree: fullT5, reported_tree: fullT5, tree_ok: true }, 'REVIEW_STAGES_INCOMPLETE'],
      ['with-tree-ok-false-matching', { event: 'output', reader: 'specialist/a', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: false }, 'REVIEW_TREE_MISMATCH'],
    ] as const) {
      const l = writeLedger(path.join(runDir, `conflict-${label}`), 'p5', [
        { event: 'rendered', reader: 'specialist/a', tree: fullT5 },
        badEv,
        { event: 'rendered', reader: 'specialist/b', retry_of: 'specialist/a', tree: fullT5 },
        { event: 'output', reader: 'specialist/b', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      ]);
      expect(evaluateReviewRun(makeInput([l], [makeRow(5, H5, T5)])), label).toEqual({ refusal: expected });
    }

    // 5. Quarantined wrong_tree ep1 -> rerun ep2 returned_refusal -> cross-reader retry_of ep3 clean passes; non-refusal ep2 fails closed
    const qRefusalRetry = writeLedger(path.join(runDir, 'q-refusal-retry'), 'p5', [
      { event: 'rendered', reader: 'specialist/a', sha256: SHA_1, tree: fullT5 },
      { event: 'sent', reader: 'specialist/a', sha256: SHA_1 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'quarantined', reader: 'specialist/a', ids: [] },
      { event: 'rendered', reader: 'specialist/a', sha256: SHA_2, tree: fullT5 },
      { event: 'sent', reader: 'specialist/a', sha256: SHA_2 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, blocked_kind: 'returned_refusal' },
      { event: 'rendered', reader: 'specialist/b', sha256: SHA_3, retry_of: 'specialist/a', tree: fullT5 },
      { event: 'sent', reader: 'specialist/b', sha256: SHA_3 },
      { event: 'output', reader: 'specialist/b', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([qRefusalRetry], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    const qWrongTreeRetry = writeLedger(path.join(runDir, 'q-wt-retry'), 'p5', [
      { event: 'rendered', reader: 'specialist/a', sha256: SHA_1, tree: fullT5 },
      { event: 'sent', reader: 'specialist/a', sha256: SHA_1 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'quarantined', reader: 'specialist/a', ids: [] },
      { event: 'rendered', reader: 'specialist/a', sha256: SHA_2, tree: fullT5 },
      { event: 'sent', reader: 'specialist/a', sha256: SHA_2 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'rendered', reader: 'specialist/b', sha256: SHA_3, retry_of: 'specialist/a', tree: fullT5 },
      { event: 'sent', reader: 'specialist/b', sha256: SHA_3 },
      { event: 'output', reader: 'specialist/b', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([qWrongTreeRetry], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 6. Outputs after cancelled or pre_dispatch_incompatible blocked fail closed
    const afterCancelled = writeLedger(path.join(runDir, 'after-cancelled'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_1, tree: fullT5 },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_1 },
      { event: 'cancelled', reader: 'outside-voice', rendered: SHA_1, reason: 'aborted' },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([afterCancelled], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    const afterBlocked = writeLedger(path.join(runDir, 'after-blocked'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_1, tree: fullT5 },
      { event: 'blocked', reader: 'outside-voice', kind: 'pre_dispatch_incompatible', brief_sha: SHA_1, reason: 'incompatible' },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_1 },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([afterBlocked], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
  });

  test('verifyLedgerOutputs and verify regressions: carry render/output tree checks, corrupted refusal metadata, cross-pass retry_of, trailing sends, and malformed renders', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-p1-fixes-'));
    tempDirs.push(runDir);
    const fullT2 = `${T2} ${ROOT}`;
    const fullT4 = `${T4} ${ROOT}`;
    const fullT5 = `${T5} ${ROOT}`;
    const SHA_1 = 'a'.repeat(64);
    const SHA_2 = 'b'.repeat(64);
    const SHA_BAD = 'c'.repeat(64);

    // 1. Direct verifyLedgerOutputs rejects non-SHA tree and render/output tree mismatch under carry
    const nonShaRes = verifyLedgerOutputs([
      { event: 'rendered', reader: 'specialist-batched', tree: 'not-a-sha /repo' },
      { event: 'output', reader: 'specialist-batched', ids: [], review: true, tree: 'not-a-sha /repo', reported_tree: 'not-a-sha /repo', tree_ok: true },
    ]);
    expect(nonShaRes[0]?.disposition).toBe('mismatch');

    const carryRefusedMismatch = writeLedger(path.join(runDir, 'carry-ref-mismatch'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT4, reported_tree: 'none', tree_ok: false },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([carryRefusedMismatch], [makeRow(5, H5, T5)], { carriedFromTree: T4 }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const carryCleanMismatch = writeLedger(path.join(runDir, 'carry-clean-mismatch'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT4, reported_tree: fullT4, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([carryCleanMismatch], [makeRow(5, H5, T5)], { carriedFromTree: T4 }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 2. Corrupted review:false metadata WITH tree set fails closed both on p2 and in same-episode replacement
    for (const [label, badEv, expected] of [
      ['non-ov-unavail-with-tree', { event: 'output', reader: 'red-team', ids: [], review: false, unavailable: 'timeout', tree: fullT5, reported_tree: fullT5, tree_ok: true }, 'REVIEW_STAGES_INCOMPLETE'],
      ['whitespace-unavail-with-tree', { event: 'output', reader: 'outside-voice', ids: [], review: false, unavailable: '   ', tree: fullT5, reported_tree: fullT5, tree_ok: true }, 'REVIEW_STAGES_INCOMPLETE'],
      ['refusal-plus-incomplete-with-tree', { event: 'output', reader: 'outside-voice', ids: [], review: false, blocked_kind: 'returned_refusal', incomplete_input: 'missing', tree: fullT5, reported_tree: fullT5, tree_ok: true }, 'REVIEW_STAGES_INCOMPLETE'],
      ['refusal-plus-tree-ok-false-matching', { event: 'output', reader: 'outside-voice', ids: [], review: false, blocked_kind: 'returned_refusal', tree: fullT5, reported_tree: fullT5, tree_ok: false }, 'REVIEW_TREE_MISMATCH'],
      ['non-boolean-tree-ok-refused', { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: null }, 'REVIEW_TREE_MISMATCH'],
    ] as const) {
      const sameEp = writeLedger(path.join(runDir, `corrupt-same-${label}`), 'p5', [
        { event: 'rendered', reader: badEv.reader, tree: fullT5 },
        badEv,
        { event: 'output', reader: badEv.reader, ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      ]);
      expect(evaluateReviewRun(makeInput([sameEp], [makeRow(5, H5, T5)])), `same-${label}`).toEqual({ refusal: expected });

      const p2BadEv = { ...badEv, tree: fullT2, reported_tree: badEv.reported_tree === fullT5 ? fullT2 : badEv.reported_tree };
      const p2Corrupt = writeLedger(path.join(runDir, `corrupt-p2-${label}`), 'p2', [
        { event: 'rendered', reader: badEv.reader, tree: fullT2 },
        p2BadEv,
      ]);
      const p5Clean = writeLedger(path.join(runDir, `corrupt-p2-${label}`), 'p5', [
        { event: 'rendered', reader: badEv.reader, tree: fullT5 },
        { event: 'output', reader: badEv.reader, ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      ]);
      expect(evaluateReviewRun(makeInput([p2Corrupt, p5Clean])), `p2-${label}`).toEqual({ refusal: expected });
    }

    // 3. Prior-pass non-outside-voice refusal covered by later-pass retry_of passes
    const p2Spec = writeLedger(path.join(runDir, 'cross-pass-retry-of'), 'p2', [
      { event: 'rendered', reader: 'specialist/a', tree: fullT2 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, blocked_kind: 'returned_refusal' },
    ]);
    const p5SpecRetried = writeLedger(path.join(runDir, 'cross-pass-retry-of'), 'p5', [
      { event: 'rendered', reader: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/a', ids: [], review: false, blocked_kind: 'returned_refusal' },
      { event: 'rendered', reader: 'specialist/b', retry_of: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/b', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p2Spec, p5SpecRetried]))).toEqual({ mode: 'strict' });

    // 4. Trailing uncollected resend and trailing mismatched sent invalidate clean episodes in both evaluateReviewRun and verify()
    const trailingResend = writeLedger(path.join(runDir, 'trailing-resend'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_1, tree: fullT5 },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_1 },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_1 },
    ]);
    expect(evaluateReviewRun(makeInput([trailingResend], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    const trailingMismatch = writeLedger(path.join(runDir, 'trailing-mismatch'), 'p5', [
      { event: 'rendered', reader: 'outside-voice', sha256: SHA_1, tree: fullT5 },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_1 },
      { event: 'output', reader: 'outside-voice', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
      { event: 'sent', reader: 'outside-voice', sha256: SHA_BAD },
    ]);
    expect(evaluateReviewRun(makeInput([trailingMismatch], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // verify() retains active blocked record when retry episode has trailing uncollected resend
    const vDir = path.join(runDir, 'verify-trailing');
    fs.mkdirSync(vDir, { recursive: true });
    const vLedger = path.join(vDir, 'review-ledger.jsonl');
    const vMerged = path.join(vDir, 'merged.jsonl');
    const refusalText = 'I cannot assist with this request due to cyber_policy restrictions.';
    const cleanText = `REVIEWED_TREE: ${fullT5}\nNO FINDINGS\n`;
    const refusalFile = path.join(vDir, 'refusal.txt');
    const cleanFile = path.join(vDir, 'clean.txt');
    fs.writeFileSync(refusalFile, refusalText);
    fs.writeFileSync(cleanFile, cleanText);
    fs.writeFileSync(vMerged, '');
    appendEvent(vLedger, { event: 'rendered', reader: 'outside-voice', sha256: SHA_1, tree: fullT5 });
    appendEvent(vLedger, { event: 'sent', reader: 'outside-voice', sha256: SHA_1 });
    collect(vLedger, 'outside-voice', refusalText, vMerged, refusalFile);
    appendEvent(vLedger, { event: 'rendered', reader: 'outside-voice/opus-read-only', retry_of: 'outside-voice', sha256: SHA_2, tree: fullT5 });
    appendEvent(vLedger, { event: 'sent', reader: 'outside-voice/opus-read-only', sha256: SHA_2 });
    collect(vLedger, 'outside-voice/opus-read-only', cleanText, vMerged, cleanFile, undefined, { ok: true, expected: fullT5, reported: fullT5, moved: false });
    appendEvent(vLedger, { event: 'sent', reader: 'outside-voice/opus-read-only', sha256: SHA_2 });
    const vRes = verify(vLedger);
    expect(vRes.clean).toBe(false);
    expect(vRes.blocked.length).toBe(1);

    // 5. verify() fails closed on malformed empty-reader rendered event
    const emptyDir = path.join(runDir, 'verify-empty-render');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyLedger = path.join(emptyDir, 'review-ledger.jsonl');
    const emptyMerged = path.join(emptyDir, 'merged.jsonl');
    const emptyOut = path.join(emptyDir, 'clean.txt');
    fs.writeFileSync(emptyOut, cleanText);
    fs.writeFileSync(emptyMerged, '');
    appendEvent(emptyLedger, { event: 'rendered', reader: 'red-team', sha256: SHA_1, tree: fullT5 });
    appendEvent(emptyLedger, { event: 'sent', reader: 'red-team', sha256: SHA_1 });
    collect(emptyLedger, 'red-team', cleanText, emptyMerged, emptyOut, undefined, { ok: true, expected: fullT5, reported: fullT5, moved: false });
    appendEvent(emptyLedger, { event: 'rendered', reader: '', sha256: SHA_1, tree: fullT5 });
    const emptyVerify = verify(emptyLedger);
    expect(emptyVerify.clean).toBe(false);
    expect(emptyVerify.rows.some(r => r.kind === 'BRIEF' && r.reader === '' && r.status === 'NOT_SENT')).toBe(true);
  });
});
