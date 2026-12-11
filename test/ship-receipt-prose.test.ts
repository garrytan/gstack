/**
 * Free contracts of the receipt-versus-prose number check (lib/ship-receipt-prose.ts,
 * gstack-ship-receipt read --check-prose): claims in the three spellings are
 * read against review_loop, gate and ci integers, the receipt block itself is
 * never a claim, a disagreement is RECEIPT_PROSE_MISMATCH (exit 1), and prose
 * without counters passes.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkReceiptProse, proseLine, receiptCounters } from '../lib/ship-receipt-prose';
import { renderReceiptBlock } from '../lib/ship-receipt';
import { EXIT } from '../lib/headless-artifacts';
import { renderRecord, type ApprovalRow, type StoreLocation } from '../lib/approval-record';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin/gstack-ship-receipt');
const receipt = {
  schema_version: 1 as const, pr: 7, head: 'a'.repeat(40), base: 'main', version: '1.2.3.0',
  review_loop: { passes: 2, blocking_found: 2, deferred: 1, noted: 0, fixed: 1, scope: 'frozen' },
  gate: { status: 'green', passed: 41, failed: 0, run: '123' }, ci: { status: 'success' },
};

describe('checkReceiptProse', () => {
  test('counters are the integer leaves under review_loop, gate and ci; identifiers are never counters', () => {
    expect([...receiptCounters(receipt).keys()]).toEqual(['review_loop.passes', 'review_loop.blocking_found', 'review_loop.deferred',
      'review_loop.noted', 'review_loop.fixed', 'gate.passed', 'gate.failed']);
  });

  test('the three spellings are claims, the receipt block is not, and a disagreement names field and both values', () => {
    const body = 'Review: 2 passes, 1 deferred finding, blocking found: 2. Gate: passed=41, 0 failed.\n\n' + renderReceiptBlock({ ...receipt, review_loop: { ...receipt.review_loop, passes: 9 } });
    const ok = checkReceiptProse(receipt, body);
    expect(ok).toEqual({ checked: 5, mismatches: [] });
    expect(proseLine(ok)).toBe('PROSE: 5 receipt counter claims in the body, all match');
    const bad = checkReceiptProse(receipt, 'The loop took 3 passes; deferred=2; 41 passed.');
    expect(bad.mismatches).toEqual([{ field: 'review_loop.passes', prose: 3, receipt: 2 }, { field: 'review_loop.deferred', prose: 2, receipt: 1 }]);
    expect(proseLine(bad)).toBe('PROSE: mismatch review_loop.passes body=3 receipt=2; review_loop.deferred body=2 receipt=1');
    expect(proseLine(checkReceiptProse(receipt, 'PR #7 adds the docs.'))).toBe('PROSE: no receipt counter claims in the body');
  });

  test('a leaf key shared by several counters matches any of them, and a hyphenated word is not a claim', () => {
    // /ship writes the gate per lane ({"<lane>":{pass,fail,skip}}), so `pass` names every lane and `passed` names gate and ci alike.
    const lanes = { ...receipt, gate: { unit: { pass: 41, fail: 0, skip: 2 }, e2e: { pass: 7, fail: 0, skip: 0 } }, ci: { status: 'success', passed: 31, failed: 0 } };
    expect(checkReceiptProse(lanes, 'unit: pass=41, e2e pass: 7; CI passed: 31.')).toEqual({ checked: 3, mismatches: [] });
    expect(checkReceiptProse(lanes, '3 pass-through tests and the fail-fast path; blocking-found: 2.')).toEqual({ checked: 1, mismatches: [] });
    const bad = checkReceiptProse(lanes, 'pass: 40');
    expect(bad.mismatches).toEqual([{ field: 'gate.unit.pass', prose: 40, receipt: 41 }]);
    expect(checkReceiptProse(receipt, 'Gate passed: 41. CI passed=41.').mismatches).toEqual([]);
  });

  // #3513: the canonical REVIEW_LOOP line /ship and `gstack-ship-queue ready` print. Before the fix the `<n> <name>` branch
  // started on passes' value and read `2 blocking_found` as a blocking_found claim of 2 (PROSE: mismatch ... body=2 receipt=1).
  test('a key=value pair\'s value is that key\'s claim alone: the REVIEW_LOOP line parses as five claims that all match', () => {
    const loop = { ...receipt, review_loop: { passes: 2, blocking_found: 1, deferred: 0, noted: 4, fixed: 8, scope: 'frozen' } };
    const line = 'REVIEW_LOOP: passes=2 blocking_found=1 deferred=0 noted=4 fixed=8 scope=frozen';
    const ok = checkReceiptProse(loop, line);
    expect(ok).toEqual({ checked: 5, mismatches: [] });
    expect(proseLine(ok)).toBe('PROSE: 5 receipt counter claims in the body, all match');
    const one = { ...receipt, review_loop: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen' } };
    expect(checkReceiptProse(one, 'REVIEW_LOOP: passes=1 blocking_found=0 deferred=0 noted=0 fixed=0 scope=frozen')).toEqual({ checked: 5, mismatches: [] });
    // A real disagreement on the same line is still caught, and named for the key that carries it.
    expect(checkReceiptProse(loop, 'REVIEW_LOOP: passes=2 blocking_found=3 deferred=0 noted=4 fixed=8 scope=frozen').mismatches)
      .toEqual([{ field: 'review_loop.blocking_found', prose: 3, receipt: 1 }]);
    // Prose claims in the number-then-name spelling keep working when they do not follow a pair.
    expect(checkReceiptProse(loop, 'The loop ran 2 passes and found 1 blocking_found item.')).toEqual({ checked: 2, mismatches: [] });
    // The `key: value` spelling with whitespace is the same pair (pre-landing review, pass 1): the value never starts the
    // next key's claim, while a non-counter word before the number (`Review: 2 passes`) leaves the claim as it was.
    expect(checkReceiptProse(loop, 'REVIEW_LOOP: passes: 2 blocking_found: 1 deferred: 0 noted: 4 fixed: 8')).toEqual({ checked: 5, mismatches: [] });
    expect(checkReceiptProse(loop, 'Gate passed: 41 failed: 0')).toEqual({ checked: 2, mismatches: [] });
    expect(checkReceiptProse(loop, 'Review: 2 passes; passes = 2 fixed = 8.')).toEqual({ checked: 3, mismatches: [] });
  });
});

// GST-412: the `## Approvals` block gstack-approvals renders quotes the owner's words, which can hold
// numbers (`one Step 11 pass` read as a gate `pass` claim of 11). Only that rendered block is skipped.
describe('the opening above the first fold is not prose', () => {
  // Value: protects=a result the PR is about, quoted in its plain opening (58 fixed with gstack), is not read as review_loop.fixed;
  //   fails_when=check-prose reports RECEIPT_PROSE_MISMATCH review_loop.fixed body=58 on a correct receipt (GSTA-687, #4598);
  //   seam=checkReceiptProse; no_claim=numbers inside a fold, which stay claims
  test('numbers above the first fold are skipped; claims inside the folds and in a body with no fold are still checked', () => {
    const opening = 'gstack shows no gain in bug fixes: 58 fixed with gstack, 61 of 99 without.\nWhy: the old page claimed a gain.\n\n';
    const folded = opening + '<details><summary>Pre-Landing Review</summary>\n\nReview: 2 passes, 1 fixed.\n</details>\n';
    expect(checkReceiptProse(receipt, folded)).toEqual({ checked: 2, mismatches: [] });
    expect(checkReceiptProse(receipt, opening + '<details><summary>Notes</summary>\n\n58 fixed with gstack.\n</details>\n').mismatches).toEqual([{ field: 'review_loop.fixed', prose: 58, receipt: 1 }]);
    expect(checkReceiptProse(receipt, opening).mismatches).toEqual([{ field: 'review_loop.fixed', prose: 58, receipt: 1 }]);
    expect(checkReceiptProse(receipt, '```\n<details>\n```\n' + opening + '<details><summary>x</summary>\n</details>\n').mismatches).toEqual([{ field: 'review_loop.fixed', prose: 58, receipt: 1 }]);
  });

  // Value: protects=a section kept open above the first fold (unfolded_headings, docs/writing-prs.md#sections-kept-open) is prose, not
  //   opening; fails_when=a short kept report quotes a review count the receipt contradicts and the check reads none; why_new=GST-4201 review
  test('a ## section above the first fold is checked, not skipped as opening', () => {
    const body = 'One line about the change.\n\n## Wall of shame review report\n\nReview: 3 passes.\n\n<details><summary>Tests</summary>\n\n- one\n</details>\n';
    expect(checkReceiptProse(receipt, body).mismatches).toEqual([{ field: 'review_loop.passes', prose: 3, receipt: 2 }]);
  });

  // Value: protects=a ## line inside an HTML comment (a PR template's hint) is not where the opening ends; fails_when=the check reads a
  //   commented heading as the first section and the plain opening's own number as a receipt counter; why_new=read-only final review
  //   of GST-4201 (second-model #3)
  test('a kept section longer than three lines below a plain opening leaves the opening skipped', () => {
    const body = 'gstack shows 58 fixed with gstack.\n\n## Wall of shame review report\n\nReviewed commit: abc\n\n| Lens | Verdict |\n|---|---|\n| Security | pass |\n| Tests | pass |\n\n<details><summary>Notes</summary>\n\nReview: 2 passes, 1 fixed.\n</details>\n';
    expect(checkReceiptProse(receipt, body)).toEqual({ checked: 2, mismatches: [] });
    expect(checkReceiptProse(receipt, body.replace(/\n/g, '\r\n'))).toEqual({ checked: 2, mismatches: [] });
  });

  test('a heading inside an HTML comment does not end the opening', () => {
    const body = '<!--\n## Template hint\n-->\ngstack shows 58 fixed with gstack.\n\n<details><summary>Notes</summary>\n\nReview: 2 passes, 1 fixed.\n</details>\n';
    expect(checkReceiptProse(receipt, body)).toEqual({ checked: 2, mismatches: [] });
  });

  // Value: protects=only an opening R76 allows (3 lines, 600 characters) is skipped; fails_when=a body that leaves its review section
  //   unfolded above a late fold hides every receipt counter claim from the check; why_new=ship-4672 p1/specialist-batched#1; seam=checkReceiptProse
  test('an opening longer than R76 allows is still checked', () => {
    const long = 'What changed.\n\n## Pre-Landing Review\nReview: 2 passes, 9 fixed.\nmore\n<details><summary>Agent notes</summary>\n</details>\n';
    expect(checkReceiptProse(receipt, long).mismatches).toEqual([{ field: 'review_loop.fixed', prose: 9, receipt: 1 }]);
    expect(checkReceiptProse(receipt, 'x'.repeat(601) + '\n9 fixed.\n<details><summary>n</summary>\n</details>\n').mismatches).toEqual([{ field: 'review_loop.fixed', prose: 9, receipt: 1 }]);
  });

  // Value: protects=the opening is measured as the PR body shape check measures it (comments and the Agent notes marker do not count);
  //   fails_when=a 3-line opening followed by the marker or a comment line is checked whole and its subject number refuses the receipt;
  //   why_new=ship-4672 p2/red-team#1; seam=checkReceiptProse; no_claim=bodies the shape check refuses
  test('a 3-line opening followed by the Agent notes marker or a comment is still skipped', () => {
    const opening = 'gstack shows no gain: 58 fixed with gstack.\nWhy: the old page claimed a gain.\nNothing to do.\n';
    const notes = '<details><summary>Agent notes</summary>\n\nReview: 2 passes, 1 fixed.\n</details>\n';
    expect(checkReceiptProse(receipt, opening + '<!-- gstack:agent-notes -->\n' + notes).mismatches).toEqual([]);
    expect(checkReceiptProse(receipt, opening + '<!-- a note -->\n' + notes).mismatches).toEqual([]);
  });

  // Value: protects=a code block in the opening counts at its full length, as the shape check counts it; fails_when=an opening over R76 because of
  //   a fence collapses to one line and hides its counter claims; why_new=ship-4672 p2/outside-voice#2; seam=checkReceiptProse
  test('an opening over R76 because of a code block is still checked', () => {
    const body = 'What changed.\n```\na\nb\nc\n```\n9 fixed.\n<details><summary>n</summary>\n</details>\n';
    expect(checkReceiptProse(receipt, body).mismatches).toEqual([{ field: 'review_loop.fixed', prose: 9, receipt: 1 }]);
  });
});

describe('the rendered Approvals block is not prose', () => {
  const lanes = { ...receipt, gate: { unit: { pass: 1181, fail: 0, skip: 3 } } };
  const row = (words: string): ApprovalRow => ({
    schema_version: 1, id: 'a1', date: '2026-10-30', ask: 'Ship it after the gate', words, by: 'garry', scope: 'PR B',
    pending: 'none', outcome: 'approved', source: 'thread', branch: 'b', recorded_at: '2026-10-30T00:00:00Z',
  } as ApprovalRow);
  const loc = { file: '/nonexistent', branch: 'gsta195-evidence-prose', slug: 's', ephemeral: false } as StoreLocation;
  const block = renderRecord({ rows: [row('do it, one Step 11 pass is enough')], state: 'present', restored: false }, loc);

  test('a number inside the rendered table is not a claim; the same sentence outside the block still is', () => {
    expect(block).toContain('one Step 11 pass');
    const body = 'Unit lane: 1181 pass.\n\n' + block + '\n' + renderReceiptBlock(lanes);
    expect(checkReceiptProse(lanes, body)).toEqual({ checked: 1, mismatches: [] });
    const outside = checkReceiptProse(lanes, 'Garry said one Step 11 pass is enough.\n\n' + block);
    expect(outside.mismatches).toEqual([{ field: 'gate.unit.pass', prose: 11, receipt: 1181 }]);
  });

  test('text after the footer is checked, a fenced "## Approvals" example hides nothing, and CRLF bodies work', () => {
    const after = checkReceiptProse(lanes, block + '\nFollow-up: one Step 11 pass again.\n');
    expect(after.mismatches).toEqual([{ field: 'gate.unit.pass', prose: 11, receipt: 1181 }]);
    const fenced = '```md\n## Approvals\n\n| Date | Asked |\n```\n\nThe lane ran 11 pass.\n';
    expect(checkReceiptProse(lanes, fenced).mismatches).toEqual([{ field: 'gate.unit.pass', prose: 11, receipt: 1181 }]);
    const fencedThenTable = '````md\n## Approvals\n```\nstill fenced\n```\n````\n\n7 pass\n\n' + block;
    expect(checkReceiptProse(lanes, fencedThenTable).mismatches).toEqual([{ field: 'gate.unit.pass', prose: 7, receipt: 1181 }]);
    const crlf = ('Unit lane: 1181 pass.\n\n' + block).replace(/\n/g, '\r\n');
    expect(checkReceiptProse(lanes, crlf)).toEqual({ checked: 1, mismatches: [] });
    expect(checkReceiptProse(lanes, crlf + 'Then 11 pass.\r\n').mismatches).toEqual([{ field: 'gate.unit.pass', prose: 11, receipt: 1181 }]);
  });

  test('the skipped block still separates the text around it, and a row the renderer would not write keeps the block in the check', () => {
    expect(checkReceiptProse(receipt, 'Shipped in step 3\n\n' + block + '\nDeferred items are listed below.\n')).toEqual({ checked: 0, mismatches: [] });
    const forged = block.replace(/(\|---\|[^\n]*\n)/, '$1| passes=9 deferred: 7 |\n');
    expect(checkReceiptProse(receipt, forged).mismatches).toEqual([{ field: 'review_loop.passes', prose: 9, receipt: 2 }, { field: 'review_loop.deferred', prose: 7, receipt: 1 }]);
  });

  test('a heading that is not followed by the rendered table and footer is ordinary prose', () => {
    const handWritten = '## Approvals\n\n- Garry: one Step 11 pass is enough\n';
    expect(checkReceiptProse(lanes, handWritten).mismatches).toEqual([{ field: 'gate.unit.pass', prose: 11, receipt: 1181 }]);
    const noFooter = block.replace(/Source: gstack-approvals record.*\n/, '');
    expect(checkReceiptProse(lanes, noFooter).mismatches).toEqual([{ field: 'gate.unit.pass', prose: 11, receipt: 1181 }]);
  });
});

describe('the Documentation exception line (GST-983)', () => {
  const excepted = {
    ...receipt,
    gate: { status: 'green', run: '983', unit: { pass: 1181, skip: 70 } },
    docs: { status: 'blocked', scope: 'docs/', exception: { accepted_by: 'Garry', date: '2026-11-02', via: 'GSTA-36', reason: 'sections 1 and 2 skip the audit' } },
  };
  const line = 'Documentation exception: accepted by Garry 2026-11-02 via GSTA-36: sections 1 and 2 skip the audit';

  // Value: protects=a body that carries the docs exception line write requires can also pass --check-prose; fails_when=the
  //   owner's reason is read as counter claims ("2 skip" against 70); seam=lib/ship-receipt-prose.ts checkReceiptProse
  test('the exact line the receipt\'s docs exception requires is not prose; the rest of the body still is', () => {
    expect(checkReceiptProse(excepted, `## Documentation\n\n${line}\n\nGate: 70 skip.\n`)).toEqual({ checked: 1, mismatches: [] });
    expect(checkReceiptProse(excepted, `  ${line}\r\nGate: 69 skip.`).mismatches).toEqual([{ field: 'gate.unit.skip', prose: 69, receipt: 70 }]);
  });

  test('the same words anywhere else, a line for a different exception, or a receipt with no exception stay prose', () => {
    const twoSkip = [{ field: 'gate.unit.skip', prose: 2, receipt: 70 }];
    expect(checkReceiptProse(excepted, `Note: ${line}`).mismatches).toEqual(twoSkip);
    expect(checkReceiptProse(excepted, line.replace('GSTA-36', 'GSTA-37')).mismatches).toEqual(twoSkip);
    expect(checkReceiptProse({ ...excepted, docs: { status: 'current', scope: 'docs/' } }, line).mismatches).toEqual(twoSkip);
  });
});

describe('code fences are not prose (GST-984, gstack-evals #142)', () => {
  const lanes = { ...receipt, gate: { status: 'green', run: '142', passed: 1181, failed: 0, unit: { pass: 1181, fail: 0 } } };
  const evidence = '```text\n-  // one none trial per band task (the first 35 fail) and one told trial per pilot task.\nr3-drop, r3, r3-sol: 113 passed, 0 failed with the real list\nunit: 113 pass, 0 fail\n```\n';

  // Value: protects=pasted test output and quoted code in a fence never count as this PR's counters; fails_when=the
  //   fenced "113 passed" or "35 fail" is read against the receipt; seam=lib/ship-receipt-prose.ts checkReceiptProse
  test('numbers inside a closed fence are skipped; counts outside it are still checked', () => {
    expect(checkReceiptProse(lanes, `Gate: 1181 passed.\n\n${evidence}\nUnit: 1181 pass.\n`)).toEqual({ checked: 2, mismatches: [] });
    expect(checkReceiptProse(lanes, `${evidence}\nUnit: 113 pass.\n`).mismatches).toEqual([{ field: 'gate.unit.pass', prose: 113, receipt: 1181 }]);
    expect(checkReceiptProse(lanes, evidence.replace(/```/g, '~~~~').replace(/~~~~\n$/, '~~~~~\n'))).toEqual({ checked: 0, mismatches: [] });


  });

  test('a fence closes only on its own run, an unclosed fence stays prose, and the fence still separates the text around it', () => {
    const short = '````\n113 pass\n```\nstill fenced 113 pass\n````\n';
    expect(checkReceiptProse(lanes, short)).toEqual({ checked: 0, mismatches: [] });
    expect(checkReceiptProse(lanes, 'Intro\n```text\n113 pass\n').mismatches).toEqual([{ field: 'gate.unit.pass', prose: 113, receipt: 1181 }]);
    expect(checkReceiptProse(lanes, 'Shipped 3\n```\nx\n```\npass rates are below.\n')).toEqual({ checked: 0, mismatches: [] });
  });

  // Value: protects=a line that only looks like a fence opener, or a shorter fence inside an unclosed one, cannot hide a
  //   claim GitHub shows as prose; fails_when=either shape skips the "113 pass" after it; seam=lib/ship-receipt-prose.ts checkReceiptProse
  test('inline triple backticks open no fence, and nothing after an unclosed fence is skipped', () => {
    const wrong = [{ field: 'gate.unit.pass', prose: 113, receipt: 1181 }];
    expect(checkReceiptProse(lanes, '```npm test``` ran.\nUnit: 113 pass.\n\n```text\nlog\n```\n').mismatches).toEqual(wrong);
    expect(checkReceiptProse(lanes, '````\n```\nUnit: 113 pass.\n```\n').mismatches).toEqual(wrong);
  });
});

describe('Markdown table cells starting with FAIL: are not receipt counters', () => {
  const lanes = { ...receipt, gate: { status: 'green', passed: 41, failed: 0, unit: { pass: 41, fail: 0, skip: 0 } } };

  test('fail-first table cells starting with uppercase FAIL: produce zero false positives while sibling cells and real mismatches stay caught', () => {
    const table = [
      '| Case | Before fix | After fix |',
      '| --- | --- | --- |',
      '| retry backoff | FAIL: 3 attempts exhausted | PASS |',
      '| auth token | FAIL: 401 Unauthorized | PASS |',
      '| sync assertions | FAIL: 2 failed assertions | PASS |',
      '| bold status | **FAIL: 500 Internal Server Error** | PASS |',
      '| code status | `FAIL: 1` | PASS |',
    ].join('\n') + '\n';
    expect(checkReceiptProse(lanes, table)).toEqual({ checked: 0, mismatches: [] });

    // Unframed GFM table also ignores uppercase FAIL: cells
    const unframed = 'Case | Before | After\n--- | --- | ---\nretry | FAIL: 3 retries | PASS\n';
    expect(checkReceiptProse(lanes, unframed)).toEqual({ checked: 0, mismatches: [] });

    // A real counter mismatch in a sibling cell on the same row is still caught
    const siblingMismatch = '| Case | Before | Review |\n| --- | --- | --- |\n| retry | FAIL: 3 attempts | passes=9 |\n';
    expect(checkReceiptProse(lanes, siblingMismatch).mismatches).toEqual([{ field: 'review_loop.passes', prose: 9, receipt: 2 }]);

    // Lowercase fail:, fail=, FAIL=, and prose FAIL: outside a table are still checked as counter claims
    expect(checkReceiptProse(lanes, '| Lane | Result |\n| --- | --- |\n| unit | fail: 2 |\n').mismatches).toEqual([{ field: 'gate.unit.fail', prose: 2, receipt: 0 }]);
    expect(checkReceiptProse(lanes, '| Lane | Result |\n| --- | --- |\n| unit | fail=2 |\n').mismatches).toEqual([{ field: 'gate.unit.fail', prose: 2, receipt: 0 }]);
    expect(checkReceiptProse(lanes, '| Lane | Result |\n| --- | --- |\n| unit | FAIL=2 |\n').mismatches).toEqual([{ field: 'gate.unit.fail', prose: 2, receipt: 0 }]);
    expect(checkReceiptProse(lanes, 'Gate FAIL: 2\n').mismatches).toEqual([{ field: 'gate.unit.fail', prose: 2, receipt: 0 }]);
    // Other receipt counters inside the same FAIL: cell still get checked
    const sameCellCounters = checkReceiptProse(
      lanes,
      '| Case | Result |\n| --- | --- |\n| c1 | FAIL: timeout; passes=9 |\n| c2 | FAIL: 0, pass: 12 |\n',
    );
    expect(sameCellCounters.mismatches.map(m => m.field)).toEqual(['review_loop.passes', 'gate.unit.pass']);

    // Lone carriage returns in body never crash checkReceiptProse
    const loneCr = checkReceiptProse(lanes, 'progress 1\rprogress 2\n| Case | Result |\n| --- | --- |\n| c1 | FAIL: 1 error |\n');
    expect(loneCr.mismatches).toEqual([]);

    // Standalone pipe-framed prose with no GFM table separator row stays checked as a counter claim
    expect(checkReceiptProse(lanes, '| Unit summary | FAIL: 4 |\n').mismatches).toEqual([{ field: 'gate.unit.fail', prose: 4, receipt: 0 }]);

    // Single-column GFM tables (framed, aligned, leading-pipe, trailing-pipe) ignore uppercase FAIL: status labels
    const singleCol = [
      '| Before |',
      '| --- |',
      '| FAIL: 401 Unauthorized |',
      '| FAIL: 2 failed assertions |',
    ].join('\n') + '\n';
    expect(checkReceiptProse(lanes, singleCol)).toEqual({ checked: 0, mismatches: [] });
    expect(checkReceiptProse(lanes, '| Status |\n| :--- |\n| FAIL: 3 retries |\n')).toEqual({ checked: 0, mismatches: [] });
    expect(checkReceiptProse(lanes, '| Status\n| ---\n| FAIL: 3 retries\n')).toEqual({ checked: 0, mismatches: [] });
    expect(checkReceiptProse(lanes, 'Status |\n--- |\nFAIL: 3 retries |\n')).toEqual({ checked: 0, mismatches: [] });

    // Unframed 1-column GFM body rows (valid per marked) are also recognized, and blank line ends the table
    expect(checkReceiptProse(lanes, '| Status |\n| --- |\nFAIL: 401 Unauthorized\n')).toEqual({ checked: 0, mismatches: [] });
    expect(checkReceiptProse(lanes, 'Status\n| --- |\nFAIL: 401 Unauthorized\n\nGate FAIL: 2\n').mismatches).toEqual([{ field: 'gate.unit.fail', prose: 2, receipt: 0 }]);

    // Standalone | --- | without a matching header or mismatched header column count stays prose (caught)
    expect(checkReceiptProse(lanes, '| --- |\n| Unit summary | FAIL: 4 |\n').mismatches).toEqual([{ field: 'gate.unit.fail', prose: 4, receipt: 0 }]);
    expect(checkReceiptProse(lanes, '| A | B |\n| --- |\n| Unit summary | FAIL: 4 |\n').mismatches).toEqual([{ field: 'gate.unit.fail', prose: 4, receipt: 0 }]);

    // Real counter mismatches inside single-column tables and after bare horizontal rules stay caught
    expect(checkReceiptProse(lanes, '| Status |\n| --- |\n| FAIL: timeout; passes=9 |\n').mismatches).toEqual([{ field: 'review_loop.passes', prose: 9, receipt: 2 }]);
    expect(checkReceiptProse(lanes, '| Status |\n| --- |\nFAIL: timeout; passes=9\n').mismatches).toEqual([{ field: 'review_loop.passes', prose: 9, receipt: 2 }]);
    expect(checkReceiptProse(lanes, '| Status |\n| --- |\n| fail: 2 |\n').mismatches).toEqual([{ field: 'gate.unit.fail', prose: 2, receipt: 0 }]);
    expect(checkReceiptProse(lanes, '---\n| Unit summary | FAIL: 4 |\n').mismatches).toEqual([{ field: 'gate.unit.fail', prose: 4, receipt: 0 }]);
  });
});

describe('gstack-ship-receipt read --check-prose', () => {
  const run = (body: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-prose-'));
    const file = path.join(dir, 'body.md');
    fs.writeFileSync(file, body);
    const r = spawnSync(BIN, ['read', '--body', file, '--check-prose', '--json'], { encoding: 'utf8', timeout: 60_000 });
    fs.rmSync(dir, { recursive: true, force: true });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };

  test('a matching body exits 0 with the PROSE line and the receipt; a mismatch is RECEIPT_PROSE_MISMATCH exit 1', () => {
    const good = run('Two passes: passes=2, deferred: 1.\n\n' + renderReceiptBlock(receipt));
    expect(good.status).toBe(EXIT.ok);
    expect(good.err).toContain('PROSE: 2 receipt counter claims in the body, all match');
    expect(JSON.parse(good.out).prose).toEqual({ checked: 2, mismatches: [] });
    const bad = run('Three passes: passes=3.\n\n' + renderReceiptBlock(receipt));
    expect(bad.status).toBe(EXIT.fail);
    expect(bad.err).toContain('PROSE: mismatch review_loop.passes body=3 receipt=2');
    expect(bad.err).toMatch(/review_loop\.passes body=3 receipt=2.*\(RECEIPT_PROSE_MISMATCH; .*troubleshooting\.md#receipt-prose-mismatch\)/);
    expect(JSON.parse(bad.out).prose.mismatches).toHaveLength(1);
  });
});
