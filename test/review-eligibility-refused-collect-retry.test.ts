import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateReviewRun } from '../lib/review-eligibility';
import { appendEvent, collect } from '../lib/review-ledger';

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
      { event: 'rendered', reader: 'outside-voice', tree: fullT5 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      ...makeCleanP5Events(),
    ]);

    expect(evaluateReviewRun(makeInput([p5], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });
  });

  test('supports carried tree replacement when a final-pass refused collect attempt is replaced by a clean carried-tree output for the same reader', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-retry-pos3-'));
    tempDirs.push(runDir);
    const fullT4 = `${T4} ${ROOT}`;
    const p5 = writeLedger(runDir, 'p5', [
      { event: 'rendered', reader: 'outside-voice', tree: fullT4 },
      { event: 'output', reader: 'outside-voice', ids: [], review: false, tree: fullT4, reported_tree: 'none', tree_ok: false },
      ...makeCleanP5Events(T4),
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

    // Same-slice outside-voice retry passes; mismatched slice fails closed
    const voicesSameSlice = writeLedger(path.join(runDir, 'c'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice#1/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice#1/2', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'rendered', reader: 'outside-voice/opus-read-only#1/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice/opus-read-only#1/2', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([voicesSameSlice], [makeRow(5, H5, T5)]))).toEqual({ mode: 'strict' });

    const voicesBadSlice = writeLedger(path.join(runDir, 'd'), 'p5-voices', [
      { event: 'rendered', reader: 'outside-voice#1/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice#1/2', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'rendered', reader: 'outside-voice#2/2', tree: fullT5 },
      { event: 'output', reader: 'outside-voice#2/2', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([voicesBadSlice], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // Cyclic retry_of graph terminates cleanly and still fails closed
    const p5Cycle = writeLedger(path.join(runDir, 'e'), 'p5', [
      { event: 'rendered', reader: 'specialist/a', retry_of: 'specialist/b', tree: fullT5 },
      { event: 'rendered', reader: 'specialist/b', retry_of: 'specialist/a', tree: fullT5 },
      { event: 'output', reader: 'specialist/target', ids: [], review: false, tree: fullT5, reported_tree: 'none', tree_ok: false },
      { event: 'output', reader: 'specialist/a', ids: [], review: true, tree: fullT5, reported_tree: fullT5, tree_ok: true },
    ]);
    expect(evaluateReviewRun(makeInput([p5Cycle], [makeRow(5, H5, T5)]))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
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
});
