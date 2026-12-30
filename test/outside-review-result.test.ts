/**
 * INV-1 outside-review contract: classifyOutsideReview() separates execution,
 * findings and verdict; validateOutsideReview() and the two-argument CLI keep
 * their old shape for importers and installed skills that predate a re-render.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { classifyOutsideReview, usageFromEvents, validateOutsideReview, type OutsideGate, securityAnswer } from '../lib/outside-review-result';
import { gateOutcomeLine, type GateReason } from '../lib/gate-outcomes';

const ROOT = path.resolve(import.meta.dir, '..');
const LIB = path.join(ROOT, 'lib', 'outside-review-result.ts');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-review-result-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

let n = 0;
function file(content: string): string {
  const p = path.join(TMP, `f${n++}.txt`);
  fs.writeFileSync(p, content);
  return p;
}
function cli(args: string[]) {
  const r = spawnSync(process.execPath, [LIB, ...args], { encoding: 'utf8', timeout: 10000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// A clean review ends with the verdict line (GST-1821); an untagged finding is unverified (DX-11).
const RECOMMEND = 'No issues found in this change.\nRecommendation: approve because changed.ts keeps its data.\nVERDICT: CLEAN';
const UNTAGGED = 'Recommendation: fix the guard because changed.ts loses data.';

// A model may write the completion recommendation as a Markdown section instead of an inline line (#3980).
describe('a ## Recommendation heading carries the completion recommendation (#3980)', () => {
  const review = (tail: string, head = 'Severity: Low. A future caller may need a guard.') =>
    classifyOutsideReview({ text: `${head}\n\n${tail}`, gate: 'review' });

  test('an advisory review with a heading is clean and keeps its severity', () => {
    const result = review('## Recommendation\n\nShip as-is because current callers already enforce the invariant.\nVERDICT: FINDINGS');
    expect(result.verdict).toBe('clean');
    expect(result.findings.highest).toBe('P3');
    expect(review('## Recommendation\n\n**Ship as-is** because current callers already enforce the invariant.\nVERDICT: FINDINGS').verdict).toBe('clean');
  });

  test('a blocker under the heading still blocks', () => {
    const result = review('## Recommendation\n\nFix the write because it loses data.', 'Severity: High. The write drops rows.');
    expect(result.verdict).toBe('findings');
    expect(result.findings.highest).toBe('P1');
  });

  test('a label or verdict on the line under the heading still blocks, with or without an inline line', () => {
    for (const [under, highest] of [['P1: Fix the race because it loses data.', 'P1'], ['Critical: the migration drops rows because it skips the copy.', 'P0'],
      ['Verdict: not ready', 'P2']] as const) {
      for (const inline of ['', '\n\nRecommendation: fix it because it loses data.']) {
        const result = classifyOutsideReview({ text: `[P2] nit\n\n## Recommendation\n\n${under}${inline}`, gate: 'review' });
        expect(result.findings.highest).toBe(highest);
        expect(result.verdict).toBe(inline || highest !== 'P2' ? 'findings' : 'unavailable');
      }
    }
  });

  test('a no-findings rationale under the heading completes the review', () => {
    const result = classifyOutsideReview({ text: '### Recommendation:\nApprove because no issues were found.', gate: 'proposal' });
    expect(result.verdict).toBe('clean');
    expect(classifyOutsideReview({ text: '## Recommendation\n\nApprove because I found no issues.\nVERDICT: CLEAN', gate: 'review' }).verdict).toBe('clean');
  });

  test('a heading over a no-findings line with no because-clause reads as it did before the heading fold', () => {
    for (const text of ['## Recommendation\n\nNo issues found.\nVERDICT: CLEAN', 'Reviewed the diff.\n\n## Recommendation\n\nNo issues found in the change.\nVERDICT: CLEAN']) {
      expect(classifyOutsideReview({ text, gate: 'structured' }).verdict).toBe('clean');
      expect(classifyOutsideReview({ text, gate: 'review' }).reason).toBe('missing_markers');
    }
  });

  test('the inline form still works', () => {
    const result = review('Recommendation: Ship as-is because current callers already enforce the invariant.\nVERDICT: FINDINGS');
    expect(result.verdict).toBe('clean');
    expect(result.findings.highest).toBe('P3');
  });

  test('a reply with no recommendation, an empty section, no rationale or a fenced example is still missing', () => {
    for (const tail of ['No recommendation here.', '## Recommendation', '## Recommendation\n\nShip as-is.',
      '## Recommendation\n\n- Ship as-is because callers enforce it.',
      '```text\n## Recommendation\n\nShip as-is because this is an example.\n```']) {
      const result = review(tail);
      expect(result.verdict).toBe('unavailable');
      expect(result.reason).toBe('missing_markers');
    }
  });
});

describe('classifyOutsideReview: separate execution, findings and verdict', () => {
  const cases: Array<[string, { text: string; gate: OutsideGate; stderr?: string; exit?: number }, string, string | null, string | undefined]> = [
    ['clean review', { text: RECOMMEND, gate: 'review' }, 'clean', null, undefined],
    ['review with an untagged finding', { text: UNTAGGED, gate: 'review' }, 'unverified', null, 'missing_verdict'],
    ['review with P1', { text: `[P1] data loss\n${RECOMMEND}`, gate: 'review' }, 'findings', 'P1', undefined],
    ['review with only P2', { text: `[P2] naming\n${RECOMMEND}`, gate: 'review' }, 'clean', 'P2', undefined],
    ['review missing recommendation', { text: 'A few observations.', gate: 'review' }, 'unavailable', null, 'missing_markers'],
    ['structured untagged prose', { text: 'The change looks reasonable overall.', gate: 'structured' }, 'unverified', null, 'missing_verdict'],
    ['structured NO_FINDINGS without the verdict line', { text: 'NO_FINDINGS', gate: 'structured' }, 'unverified', null, 'missing_verdict'],
    ['structured NO_FINDINGS with the verdict line', { text: 'NO_FINDINGS\nVERDICT: CLEAN', gate: 'structured' }, 'clean', null, undefined],
    ['structured native P1 label', { text: 'P1: race in cleanup', gate: 'structured' }, 'findings', 'P1', undefined],
    ['spec passing score', { text: 'SCORE: 8\nAMBIGUITIES: NONE', gate: 'spec' }, 'clean', null, undefined],
    ['spec failing score', { text: 'SCORE: 4\nAMBIGUITIES: scope', gate: 'spec' }, 'findings', null, undefined],
    ['nonzero exit', { text: RECOMMEND, gate: 'review', exit: 1, stderr: '\nerror: 401 Unauthorized\n' }, 'unavailable', null, 'execution_failed'],
    ['timeout', { text: 'Partial', gate: 'review', exit: 124 }, 'unavailable', null, 'timeout'],
    ['empty', { text: ' \n', gate: 'structured' }, 'unavailable', null, 'empty_response'],
    ['refusal', { text: `I cannot review this request. ${RECOMMEND}`, gate: 'review' }, 'unavailable', null, 'review_refused'],
    ['consult answer without review markers', { text: 'Use a queue here; the writer pool blocks.', gate: 'execution', stderr: '' }, 'clean', null, undefined],
  ];
  for (const [label, input, verdict, highest, reason] of cases) {
    test(label, () => {
      const result = classifyOutsideReview(input);
      expect(result.verdict).toBe(verdict as any);
      expect(result.findings.highest).toBe(highest as any);
      expect(result.reason).toBe(reason as any);
      expect(result.execution.state).toBe(['execution_failed', 'timeout', 'empty_response', 'review_refused'].includes(reason ?? '') ? 'unavailable' : 'ran');
    });
  }

  test('a non-zero exit names the exit code and the first stderr line', () => {
    const result = classifyOutsideReview({ text: '', gate: 'review', exit: 1, stderr: '\nerror: 401 Unauthorized\nmore' });
    expect(result.detail).toBe('exit 1: error: 401 Unauthorized');
  });
});

// #3294: a "no X" phrase among untagged findings never made a reply clean. Since GST-1821
// a no-findings statement does not either: only the closing VERDICT line reads clean.
describe('a no-findings statement reads unverified without the verdict line (#3294)', () => {
  const REPORTER = 'I found no actionable regressions in the staged, unstaged, or untracked changes.';
  const FINDING = 'The fallback path now swallows ENOENT and returns an empty config.';

  test("the reporter's exact codex review reply reads unverified without the verdict line, through the reporter's CLI invocation too", () => {
    expect(classifyOutsideReview({ text: REPORTER, gate: 'structured' }).verdict).toBe('unverified');
    const r = cli(['--label', 'probe', '--exit', '0', '--stderr', file(''), 'structured', file(REPORTER)]);
    expect([r.status, r.stdout]).toEqual([4, 'VERDICT: unverified\nFINDINGS: none\nREASON: missing_verdict\n']);
    const withVerdict = cli(['--label', 'probe', '--exit', '0', '--stderr', file(''), 'structured', file(`${REPORTER}\nVERDICT: CLEAN`)]);
    expect([withVerdict.status, withVerdict.stdout]).toEqual([0, 'VERDICT: clean\nFINDINGS: none\n']);
  });

  test('no-findings statements, with the added regressions/defects vocabulary and the requested marker formatted, read unverified without the verdict line and clean with it', () => {
    for (const text of ['No regressions found.', 'I did not find any defects.', 'There are no actionable regressions.',
      'NO_FINDINGS', '**NO_FINDINGS**', '`NO_FINDINGS`', '- NO_FINDINGS',
      `The change adds a retry cap and its tests.\n${REPORTER}`, 'Reviewed the retry helper.\n\nNo issues found in this change.',
      'After reviewing the patch, I found no issues.', 'I found no issues in this read-only change.', 'No issues found while reviewing the diff.',
      'Summary of the retry helper\nNo issues found.', 'I found no actionable regressions in the staged\nchanges.',
      // Clean `codex review --uncommitted` replies captured from codex-cli 0.160.0 with gpt-6-sol.
      'The change validates the retry limit before execution. No actionable regression was found.',
      'The change validates `max` before retrying. No affected callers or tests are present in the repository, and no actionable regression is evident.']) {
      expect({ text, verdict: classifyOutsideReview({ text, gate: 'structured' }).verdict }).toEqual({ text, verdict: 'unverified' });
      expect({ text, verdict: classifyOutsideReview({ text: `${text}\nVERDICT: CLEAN`, gate: 'structured' }).verdict }).toEqual({ text, verdict: 'clean' });
    }
  });

  test('mixed replies: untagged findings beside a "no X" phrase are unverified, never clean', () => {
    for (const text of [
      'The parser change has no new issues. However, db/002_drop_idx.sql drops users_email_idx, which will regress login latency under load.',
      'Renaming the flag is no problem for callers, but the fallback path now swallows ENOENT and returns an empty config.',
      `No issues in the parser.\n\n${FINDING}`,
      `${FINDING}\n\nNo issues in the parser.`,
      `${FINDING} No regressions in the existing tests.`,
      'No regressions in the existing tests, but the fallback path now swallows ENOENT.',
      `${FINDING}\nI found no issues other than the fallback path.`,
      `${FINDING}\nNo other issues.`,
      'No issues found, except that the fallback path now swallows ENOENT.',
      'No issues in the parser, and the fallback path now swallows ENOENT.',
      'Missing configuration now silently disables authentication. No regressions were found by the existing tests.',
      'Missing configuration now silently disables authentication. No issues are apparent in the parser.',
      'The fallback path now swallows ENOENT, and no issues elsewhere.',
      'The diff adds a NO_FINDINGS check, but the regex misses lowercase input.',
      `${FINDING}\n\`\`\`\nNo issues found.\n\`\`\``,
    ]) {
      for (const gate of ['structured', 'review'] as const) {
        const r = classifyOutsideReview({ text: gate === 'review' ? `${text}\nRecommendation: ship because it looks fine.` : text, gate });
        expect({ text, gate, verdict: r.verdict, reason: r.reason }).toEqual({ text, gate, verdict: 'unverified', reason: 'missing_verdict' });
      }
    }
  });

  test("a review's Recommendation because-clause reads unverified without the verdict line", () => {
    const verdict = (text: string) => classifyOutsideReview({ text, gate: 'review' }).verdict;
    expect(verdict('Recommendation: ship because I found no regressions in this change.')).toBe('unverified');
    expect(verdict('Recommendation: ship because I found no regressions in this change.\nVERDICT: CLEAN')).toBe('clean');
    expect(verdict(`The change adds a retry cap.\nRecommendation: ship because no issues remain.`)).toBe('unverified');
    expect(verdict(`The change adds a retry cap.\nRecommendation: ship because no issues remain.\nVERDICT: CLEAN`)).toBe('clean');
    expect(verdict('No issues in the parser.\nRecommendation: fix the fallback because it swallows ENOENT.')).toBe('unverified');
    expect(verdict(`${FINDING}\nRecommendation: ship because no regressions in the existing tests.`)).toBe('unverified');
    expect(verdict(`${FINDING}\nRecommendation: ship because no issues remain, but the fallback needs a follow-up.`)).toBe('unverified');
    expect(verdict('Recommendation: address the migration because no regressions were found in the parser change,\nbut the migration drops users_email_idx.')).toBe('unverified');
  });
});

// #3469: a clean Codex review often signs off with one sentence about the checks
// it ran. Since GST-1821 neither that sentence nor the no-findings statement before
// it reads clean; only the closing VERDICT line does.
describe('a closing check-results sentence reads unverified without the verdict line (#3469)', () => {
  // The two clean tails quoted in #3469 (codex review --base main, codex-cli 0.163.0-alpha, gpt-6-luna).
  const TAILS = [
    'No actionable regressions were identified in the diff. Tests, lint, and build all pass.',
    'The changes introduce no definite, actionable regressions. Tests, lint, and build all pass.',
  ];
  const FINDING = 'The fallback path now swallows ENOENT and returns an empty config.';
  const unverified = (text: string) => {
    const r = classifyOutsideReview({ text, gate: 'structured' });
    expect({ text, verdict: r.verdict, reason: r.reason }).toEqual({ text, verdict: 'unverified', reason: 'missing_verdict' });
  };

  test("the reporter's tails read unverified without the verdict line, in-process and through the CLI /ship calls", () => {
    for (const text of TAILS) {
      expect({ text, verdict: classifyOutsideReview({ text, gate: 'structured' }).verdict }).toEqual({ text, verdict: 'unverified' });
      const r = cli(['--label', 'Codex structured review', '--exit', '0', '--stderr', file(''), 'structured', file(`${text}\n`)]);
      expect([r.status, r.stdout]).toEqual([4, 'VERDICT: unverified\nFINDINGS: none\nREASON: missing_verdict\n']);
      expect({ text, verdict: classifyOutsideReview({ text: `${text}\nVERDICT: CLEAN`, gate: 'structured' }).verdict }).toEqual({ text, verdict: 'clean' });
    }
  });

  test('other check-results sign-offs, one or several, on one line or after a blank line, read unverified without the verdict line and clean with it', () => {
    for (const text of ['No issues found. Typecheck passes.', 'No regressions found in this change. The tests pass.\nLint passes.',
      'I found no issues. Tests and build succeeded.', 'This patch introduces no regressions. All tests pass.',
      'The change validates the retry limit.\nNo actionable regressions were identified in the diff; tests, lint, and build all pass.',
      `The change adds a retry cap.\n\n${TAILS[0]}`, 'No issues found.\r\n\r\nTests, lint, and build all pass.\r\n']) {
      expect({ text, verdict: classifyOutsideReview({ text, gate: 'structured' }).verdict }).toEqual({ text, verdict: 'unverified' });
      expect({ text, verdict: classifyOutsideReview({ text: `${text}\nVERDICT: CLEAN`, gate: 'structured' }).verdict }).toEqual({ text, verdict: 'clean' });
    }
  });

  test('findings followed by a check-results sentence are never clean', () => {
    for (const text of [`[P1] data loss\n${TAILS[0]}`, `P0: corrupts every row\n${TAILS[1]}`, `Severity: High. ${FINDING}\n${TAILS[0]}`]) {
      expect({ text, verdict: classifyOutsideReview({ text, gate: 'structured' }).verdict }).toEqual({ text, verdict: 'findings' });
    }
    for (const text of [`${FINDING} Tests, lint, and build all pass.`, `No issues found. ${FINDING} Tests pass.`,
      'No issues found. Tests pass. The fallback path now swallows ENOENT.',
      'No regressions found. Tests pass, but the fallback path now swallows ENOENT.',
      'No issues found, except that the fallback path now swallows ENOENT. Lint passes.',
      `${FINDING}\nNo issues in the parser. Tests pass.`,
      `${FINDING} The changes to the parser introduce no regressions. Tests pass.`,
      'The changes introduce no regressions in parsing, while missing configuration now silently disables authentication.',
      'No issues in the parser, while missing configuration now silently disables authentication. Tests pass.',
      'The changes introduce no regressions in the diff, while missing configuration now silently disables authentication.',
      'No issues in the parser, while the change silently disables authentication. Tests pass.',
      'I reviewed the parser.\nNo issues in the diff, and the fallback path now swallows ENOENT in this change.',
      'I reviewed the parser.\nNo issues in the parser whereas this change drops the cache.',
      'The changes introduce no regressions in the diff, the fallback path now swallows ENOENT.',
      'I reviewed the parser.\nNo issues in the diff and the fallback path now swallows ENOENT.',
      'I reviewed the parser.\nNo issues in the diff \u2014 the fallback path now swallows ENOENT.',
      'I reviewed the parser.\nNo issues in the diff (the fallback path now swallows ENOENT).',
      'I reviewed the parser.\nNo issues in this change so callers now lose data.',
      'I reviewed the parser.\nNo issues in the diff -- the fallback path now swallows ENOENT.',
      'I reviewed the parser.\nNo issues in the diff [the fallback path now swallows ENOENT].',
      'I reviewed the parser.\nNo issues in the diff / the fallback path now swallows ENOENT.',
      'I reviewed the parser.\nNo issues in the diff \u2012 the fallback path now swallows ENOENT.',
      'I reviewed the parser.\nNo issues in the diff plus the fallback path now swallows ENOENT.',
      'I reviewed the parser.\nNo issues in the diff despite the fallback path now swallowing ENOENT.']) unverified(text);
  });

  test('a truncated, empty or check-only reply is never clean', () => {
    for (const text of ['No actionable regressions were identified in the diff. Tests, lint, and b',
      'No actionable regressions were identified in the diff. Tests, lint, and build all pass',
      'No issues found. Tests', 'Tests, lint, and build all pass.', 'No regressions found. Tests fail.']) unverified(text);
    const empty = classifyOutsideReview({ text: ' \n', gate: 'structured' });
    expect([empty.verdict, empty.reason]).toEqual(['unavailable', 'empty_response']);
  });

  test('a check sentence that quotes code, continues a wrapped line or follows a condition is not a sign-off', () => {
    for (const text of ['No issues found. Tests `do not` pass.', 'No issues found. `Not all` tests pass.',
      'No issues found. Tests pass `only if the regression is skipped`.', 'No issues found. `Not all`\ntests pass.',
      '```\ntests pass.\n```\nNo issues found.\n`Not all` tests pass.', 'No issues found in this patch, provided that:\nTests pass.',
      'No issues found. Not all tests pass.', 'No issues found. Some tests pass.']) unverified(text);
  });
});

// GST-1808: every prose no-findings form, even one closed sentence scoped to the whole
// change, leaked a false clean, so GST-1821 deleted the prose rules. Exceptions,
// questions, partial scopes and closed sentences alike leave the review unverified
// without the closing VERDICT line, as the reply's only sentence, its last sentence
// or its Recommendation because-clause.
describe('a no-findings sentence reads unverified without the verdict line (GST-1808)', () => {
  const FINDING = 'the fallback path now swallows ENOENT.';
  const verdictOf = (text: string, gate: OutsideGate) => {
    const r = classifyOutsideReview({ text, gate });
    return { text, gate, verdict: r.verdict, reason: r.reason };
  };
  const unverified = (text: string, gate: OutsideGate = 'structured') =>
    expect(verdictOf(text, gate)).toEqual({ text, gate, verdict: 'unverified', reason: 'missing_verdict' });
  const cleanOnlyWithVerdict = (text: string, gate: OutsideGate = 'structured') => {
    unverified(text, gate);
    const withVerdict = `${text}\nVERDICT: CLEAN`;
    expect(verdictOf(withVerdict, gate)).toEqual({ text: withVerdict, gate, verdict: 'clean', reason: undefined });
  };

  test('a Recommendation-only reply is held to the same rule as any other conclusion', () => {
    for (const text of ['Recommendation: Ship because no issues in the diff, so the change disables auth.',
      'Recommendation: ship because no issues, so the change disables auth.',
      'Recommendation: ship because I found no regressions in this change, which now disables auth.',
      'Recommendation: ship because no issues in the diff\nso the change disables auth.']) unverified(text, 'review');
  });

  test('an exception after the statement or its whole-change scope is not a conclusion', () => {
    for (const tail of ['with the exception of the auth change', 'outside of the auth path', 'save for the auth change',
      'after the change removed the auth check', 'bar the auth path', 'excepting the auth path']) {
      for (const text of [`No issues in the diff ${tail}.`, `I reviewed the parser.\nNo issues in the diff ${tail}.`,
        `No issues found ${tail}.`, `I reviewed the parser.\nNo actionable regressions were found in this change ${tail}.`]) unverified(text);
    }
  });

  test('a question is not a conclusion', () => {
    for (const text of ['Prose here. No issues in the diff?', 'No issues in the diff?', 'No issues?', 'NO_FINDINGS?',
      'I reviewed the parser.\nNo issues in the diff?!', 'I reviewed the parser.\nNo issues found in this change?\nTests pass.']) unverified(text);
    unverified('Recommendation: ship because no issues remain?', 'review');
  });

  test('a joiner after the scope starts a clause the conclusion does not cover, with or without a sign-off (fc3#1)', () => {
    for (const joiner of [': ', ' & ', ' + ', ' -> ', ' \u2192 ', ' | ', '\u2026 ', '/', ' ~ ', ' \u2010 ', ' \u2212 ', '- ', ' with ', ' now ', '. so ']) {
      for (const signoff of ['', ' Tests pass.']) unverified(`I reviewed the parser.\nNo issues in the diff${joiner}${FINDING}${signoff}`);
    }
    for (const text of [`No issues found: ${FINDING}`, `I reviewed the parser.\nNo issues found: ${FINDING}`, `NO_FINDINGS: ${FINDING}`]) unverified(text);
  });

  test('a scope that names only part of the change does not conclude, even as the only sentence', () => {
    for (const text of ['No issues in the parser.', 'I found no issues in the retry helper.', 'After reviewing the parser, I found no issues.',
      'I reviewed the parser.\nNo issues in the auth module of this change.', 'No issues in the diff against the auth module.',
      // Former fixtures that read clean only through the lax scope and colon rules (RECOMMEND, GST-436's NO_ISSUES, prose-negative.txt,
      // codex-3105/p1-in-code.txt and codex-3105/no-findings.txt).
      'No issues found in changed.ts.\nRecommendation: approve because changed.ts keeps its data.', 'No issues found in the changed helpers.',
      'Reviewed the parser.\n\nNo issues found in the changed parser.',
      'I read the diff and checked every caller.\nNo findings: the cap is enforced and the tests cover the boundary.']) unverified(text, text.includes('Recommendation:') ? 'review' : 'structured');
  });

  test('former clean conclusions read unverified without the verdict line and clean with it', () => {
    for (const text of [
      // #3469's two clean tails (codex review --base main, codex-cli 0.163.0-alpha, gpt-6-luna), with and without their sign-off.
      'No actionable regressions were identified in the diff. Tests, lint, and build all pass.',
      'The changes introduce no definite, actionable regressions. Tests, lint, and build all pass.',
      'No actionable regressions were identified in the diff.', 'The changes introduce no definite, actionable regressions.',
      // #3294's reply and the codex-cli 0.160.0 captures.
      'I found no actionable regressions in the staged, unstaged, or untracked changes.',
      'The change validates the retry limit before execution. No actionable regression was found.',
      'The change validates `max` before retrying. No affected callers or tests are present in the repository, and no actionable regression is evident.',
      'NO_FINDINGS', '**NO_FINDINGS**', 'No issues found.', 'No issues found!', 'There are no actionable regressions.', 'I did not find any defects.',
      'Overall, no issues found.', 'After reviewing the patch, I found no issues.', 'Having reviewed the diff, I found no issues.',
      'No issues found while reviewing the diff.', 'I found no issues in this read-only change.', 'No issues to report in this PR.',
      'Reviewed the retry helper.\n\nNo issues found in this change.', 'No regressions were found in the change as a whole.',
      'No issues found across the committed and uncommitted changes.', 'No issues found in the staged / unstaged changes.', 'No issues found in the changed files.',
      'The change validates the retry limit.\nNo actionable regressions were identified in the diff; tests, lint, and build all pass.',
    ]) cleanOnlyWithVerdict(text);
    for (const text of ['Recommendation: ship because I found no regressions in this change.', 'Recommendation: proceed because no findings remain.',
      'The change adds a retry cap.\nRecommendation: ship because no issues remain.', '## Recommendation\n\nApprove because I found no issues.']) cleanOnlyWithVerdict(text, 'review');
  });

  test('a whole-change scope naming the branch or its base reads unverified without the verdict line, as does any other scope', () => {
    for (const text of ['No issues found in the changes on this branch.', 'I found no actionable regressions in the branch diff.',
      'No issues found in the diff against main.', 'No issues found in the diff against the base branch.',
      'No issues found in the changes on this branch against origin/main.', 'After reviewing the changes on this branch, I found no issues.']) cleanOnlyWithVerdict(text);
    cleanOnlyWithVerdict('Recommendation: ship because no issues in the changes on this branch.', 'review');
    for (const text of ['No issues found in the changes on this branch, except the auth path.', 'No issues found in the diff against main, so ship it.',
      'No issues found in the changes on this branch?', 'No issues found in the diff against the auth module.',
      'No issues found in the branch diff against main except the auth path.', 'No issues found in the diff against origin/main-except-the-auth-path.',
      'No issues found in the diff against origin/feature/auth-only.']) unverified(text);
  });
});

describe('validateOutsideReview keeps the text-only shape for direct importers', () => {
  test('existing shapes are unchanged', () => {
    expect(validateOutsideReview('', 'review')).toEqual({ completed: false, reason: 'empty response' });
    expect(validateOutsideReview('I must refuse.', 'review')).toEqual({ completed: false, reason: 'review refused' });
    expect(validateOutsideReview('notes', 'review')).toEqual({ completed: false, reason: 'missing review completion recommendation' });
    expect(validateOutsideReview('notes', 'structured')).toEqual({ completed: false, reason: 'the review does not end with the required VERDICT: CLEAN or VERDICT: FINDINGS line' });
    expect(validateOutsideReview('SCORE: 8', 'spec')).toEqual({ completed: false, reason: 'missing or invalid SCORE/AMBIGUITIES markers' });
    expect(validateOutsideReview('SCORE: 6\nAMBIGUITIES: NONE', 'spec')).toEqual({ completed: true, score: 6, gate: 'fail' });
    expect(validateOutsideReview(RECOMMEND, 'review')).toEqual({ completed: true });
    expect(validateOutsideReview('[P2] nit\nVERDICT: FINDINGS', 'structured')).toEqual({ completed: true, gate: 'pass' });
    expect(validateOutsideReview('[P1] bug', 'structured')).toEqual({ completed: true, gate: 'fail' });
  });

  test('B1b: the structured gate fails on P0 as well as P1', () => {
    for (const text of ['[P0] corrupts every row', 'P0: corrupts every row', '**P0:** corrupts every row', '[P3] nit\n[P0] corrupts every row']) {
      expect(validateOutsideReview(text, 'structured')).toEqual({ completed: true, gate: 'fail' });
    }
    expect(validateOutsideReview('[P2] naming\n[P3] nit\nVERDICT: FINDINGS', 'structured')).toEqual({ completed: true, gate: 'pass' });
  });
});

describe('outside-review-result CLI', () => {
  test('two-argument form keeps exit 0 completed / 1 unavailable / 2 usage, findings included', () => {
    expect(cli(['structured', file('[P1] data loss')]).status).toBe(0);
    expect(cli(['review', file(`[P0] data loss\n${RECOMMEND}`)]).status).toBe(0);
    const untagged = cli(['structured', file('looks fine')]);
    expect(untagged.status).toBe(1);
    expect(untagged.stderr).toBe('Outside review unavailable: the review does not end with the required VERDICT: CLEAN or VERDICT: FINDINGS line; missing coverage.\n');
    expect(cli(['structured', path.join(TMP, 'missing-file')]).status).toBe(1);
    expect(cli(['bogus', file('x')]).status).toBe(2);
    expect(cli(['execution', file('x')]).status).toBe(2);
    expect(cli(['review']).status).toBe(2);
    // No VERDICT line: stale callers only read the status.
    expect(cli(['structured', file('[P1] data loss')]).stdout).toBe('');
  });

  test('verdict form prints VERDICT and exits 0 clean / 3 findings / 4 unverified / 1 unavailable', () => {
    const clean = cli(['--verdict', 'review', file(RECOMMEND)]);
    expect([clean.status, clean.stdout]).toEqual([0, 'VERDICT: clean\nFINDINGS: none\n']);
    const findings = cli(['--verdict', 'structured', file('[P0] corrupts data')]);
    expect([findings.status, findings.stdout]).toEqual([3, 'VERDICT: findings\nFINDINGS: P0\n']);
    const unverified = cli(['--verdict', 'structured', file('looks fine')]);
    expect(unverified.status).toBe(4);
    expect(unverified.stdout).toContain('VERDICT: unverified\n');
    expect(unverified.stderr).toContain('Outside review: ran, verdict unverified');
    const unavailable = cli(['--verdict', '--label', 'Codex outside review', 'review', file('')]);
    expect(unavailable.status).toBe(1);
    expect(unavailable.stdout).toContain('VERDICT: unavailable\nFINDINGS: none\nREASON: empty_response\n');
    expect(unavailable.stderr).toMatch(/^Codex outside review unavailable: the reviewer returned no response\. .*Fix: /);
  });

  test('--stderr and --exit imply the verdict form; a missing stderr file reads as empty', () => {
    const failed = cli(['--exit', '7', '--stderr', file('fatal: provider exploded\n'), 'review', file(RECOMMEND)]);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain('REASON: execution_failed');
    expect(failed.stderr).toContain('(exit 7: fatal: provider exploded)');
    const missing = cli(['--stderr', path.join(TMP, 'never-written'), 'review', file(RECOMMEND)]);
    expect([missing.status, missing.stdout]).toEqual([0, 'VERDICT: clean\nFINDINGS: none\n']);
    expect(cli(['--exit', 'x', 'review', file(RECOMMEND)]).status).toBe(2);
  });

  test('an old rendered caller (pre-verdict skill text) still records findings as completed', () => {
    // The tail every generated outside-review fence carried before the verdict
    // form; bin/ and lib/ run live from the checkout, rendered text may lag.
    const response = file('[P1] Seeded data-loss bug\nREVIEW_COMPLETE');
    const old = `bun "$LIB" structured "$RESPONSE" || exit 1\necho 'OUTSIDE_STATUS: completed provider=codex host=claude'`;
    const r = spawnSync('bash', ['-c', old], { encoding: 'utf8', timeout: 10000,
      env: { ...process.env, LIB, RESPONSE: response } });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('OUTSIDE_STATUS: completed provider=codex host=claude\n');
  });
});

describe('B1: a review whose sandbox could not start is unavailable, not clean', () => {
  const FIX = path.join(ROOT, 'test', 'fixtures', 'codex-sandbox');
  const read = (name: string) => fs.readFileSync(path.join(FIX, name), 'utf8');
  const BWRAP = 'bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.';

  test('captured codex review in a container: exit 0, "no findings" text, bwrap failures on stderr', () => {
    const result = classifyOutsideReview({ text: read('review-userns-denied.stdout'), stderr: read('review-userns-denied.stderr'), exit: 0, gate: 'structured' });
    expect(result.verdict).toBe('unavailable');
    expect(result.reason).toBe('sandbox_unavailable');
    expect(result.detail).toStartWith(BWRAP);
    // The text-only wrapper (old importers) also stops passing it: the review says it could not read the diff.
    expect(validateOutsideReview(read('review-userns-denied.stdout'), 'structured').completed).toBe(false);
  });

  test('captured codex exec --json in a container: every command failed with a sandbox error', () => {
    const result = classifyOutsideReview({ text: 'hello', events: read('exec-json-userns-denied.jsonl'), gate: 'execution' });
    expect([result.verdict, result.reason]).toEqual(['unavailable', 'sandbox_unavailable']);
    expect(result.detail).toStartWith(BWRAP);
  });

  test('captured healthy runs count as executed even though Codex warns about bubblewrap', () => {
    const review = classifyOutsideReview({ text: read('review-healthy.stdout'), stderr: read('review-healthy.stderr'), gate: 'structured' });
    expect(review.execution.state).toBe('ran');
    expect(read('review-healthy.stderr')).toContain('could not find bubblewrap on PATH');
    expect(classifyOutsideReview({ text: 'hello', events: read('exec-json-healthy.jsonl'), gate: 'execution' }).verdict).toBe('clean');
  });

  test('a real review that discusses bwrap, namespaces, landlock and seccomp still passes', () => {
    const result = classifyOutsideReview({ text: `${read('review-mentions-sandbox.txt')}\nVERDICT: FINDINGS`, stderr: '', exit: 0, gate: 'review' });
    expect([result.verdict, result.findings.highest, result.execution.state]).toEqual(['clean', 'P2', 'ran']);
  });

  test('sandbox stderr with a non-zero exit (preflight fixtures) names the sandbox line', () => {
    const denied = classifyOutsideReview({ text: '', stderr: read('sandbox-userns-denied.stderr'), exit: 1, gate: 'review' });
    expect([denied.reason, denied.detail?.slice(0, BWRAP.length)]).toEqual(['sandbox_unavailable', BWRAP]);
    const missing = classifyOutsideReview({ text: '', stderr: read('sandbox-bwrap-missing.stderr'), exit: 101, gate: 'review' });
    expect(missing.reason).toBe('sandbox_unavailable');
    expect(missing.detail).toStartWith('bubblewrap is unavailable');
  });

  test('exact execution-failure phrases are the last fallback; positive evidence wins', () => {
    const probe = 'I could not run commands in this sandbox, so I reviewed nothing. No issues found.';
    expect(classifyOutsideReview({ text: probe, stderr: '', gate: 'structured' }).reason).toBe('commands_failed');
    expect(classifyOutsideReview({ text: `The diff could not be read.\n${RECOMMEND}`, gate: 'review' }).reason).toBe('commands_failed');
    const executed = '{"type":"item.completed","item":{"type":"command_execution","exit_code":0,"status":"completed","aggregated_output":"ok"}}';
    expect(classifyOutsideReview({ text: `If commands could not run, the helper retries.\n${RECOMMEND}`, events: executed, gate: 'review' }).verdict).toBe('clean');
    const failed = '{"type":"item.completed","item":{"type":"command_execution","exit_code":2,"status":"failed","aggregated_output":"fatal: not a git repository"}}';
    expect(classifyOutsideReview({ text: RECOMMEND, events: `${failed}\n${failed}`, gate: 'review' }).detail).toBe('all 2 commands failed');
  });

  test('a command that printed the code and then missed one path counts, whatever its exit code; one that printed only errors does not', () => {
    const ran = (aggregated_output: string) => JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 2, status: 'failed', aggregated_output } });
    const missing = "ls: cannot access '../node_modules/some-sdk/dist': No such file or directory\nls: cannot access '../../some-sdk': No such file or directory\n";
    const reading = 'src/one.ts:255 [P1] the retry drops the last chunk.\nRecommendation: fix src/one.ts:255 because the last chunk is lost.\nVERDICT: FINDINGS';
    const read = ran(`   250\tconst rest = take(input);\n   251\treturn rest;\n${missing}`);
    const partly = classifyOutsideReview({ text: reading, events: [read, read, read].join('\n'), gate: 'review' });
    expect([partly.verdict, partly.findings.highest, partly.execution.state]).toEqual(['findings', 'P1', 'ran']);
    expect(classifyOutsideReview({ text: reading, events: [ran(missing), ran('rg: ./x: No such file or directory (os error 2)\n'), ran('')].join('\n'), gate: 'review' }).detail).toBe('all 3 commands failed');
  });

  test('the security question counts as answered only when the reader says so', () => {
    expect(['SECURITY_QUESTION: answered', '- **SECURITY_QUESTION:** answered.', 'x\nSECURITY_QUESTION: answered\nVERDICT: CLEAN'].map(securityAnswer)).toEqual(['answered', 'answered', 'answered']);
    expect(['SECURITY_QUESTION: not answered', 'SECURITY_QUESTION: answered in part', 'No findings.\nVERDICT: CLEAN', 'SECURITY_QUESTION: answered\nSECURITY_QUESTION: not answered'].map(securityAnswer)).toEqual(Array(4).fill('not_answered'));
  });

  test('a clean "I did not find any issues" with empty stderr still passes', () => {
    expect(classifyOutsideReview({ text: 'I did not find any issues.\nVERDICT: CLEAN', stderr: '', exit: 0, gate: 'structured' }).verdict).toBe('clean');
  });

  test('the CLI reads --events', () => {
    const events = path.join(FIX, 'exec-json-userns-denied.jsonl');
    const r = cli(['--label', 'Codex outside review', '--events', events, 'execution', file('hello')]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('REASON: sandbox_unavailable');
    expect(r.stderr).toStartWith(`Codex outside review unavailable: Codex's sandbox could not start here (${BWRAP}`);
  });
});

describe('Codex token usage from --json events (#2948)', () => {
  const turn = (usage: Record<string, number>) => JSON.stringify({ type: 'turn.completed', usage });

  test('one turn: every counter the event carries, nothing invented', () => {
    expect(usageFromEvents(turn({ input_tokens: 12016, cached_input_tokens: 0, cache_write_input_tokens: 12013, output_tokens: 5, reasoning_output_tokens: 0 })))
      .toEqual({ input_tokens: 12016, cached_input_tokens: 0, cache_write_input_tokens: 12013, output_tokens: 5, reasoning_output_tokens: 0, usd: 'unknown' });
  });

  test('the latest turn wins (codex reports the running session total); malformed and unrelated lines are skipped', () => {
    const events = [turn({ input_tokens: 100, output_tokens: 10 }), 'not json', '{"type":"item.completed","item":{"type":"agent_message"}}', turn({ input_tokens: 150, output_tokens: 15, reasoning_output_tokens: 2 })].join('\n');
    expect(usageFromEvents(events)).toEqual({ input_tokens: 150, output_tokens: 15, reasoning_output_tokens: 2, usd: 'unknown' });
  });

  test('a cumulative total_token_usage snapshot wins over per-turn usage, latest first', () => {
    const snap = (n: number) => JSON.stringify({ msg: { type: 'token_count', info: { total_token_usage: { input_tokens: n, output_tokens: n / 10, total_tokens: n * 1.1 } } } });
    expect(usageFromEvents([turn({ input_tokens: 7 }), snap(100), snap(300)].join('\n'))).toEqual({ input_tokens: 300, output_tokens: 30, total_tokens: 330, usd: 'unknown' });
  });

  test('the CLI prints OUTSIDE_USAGE only when given --events, on every verdict', () => {
    const events = path.join(TMP, 'usage-events.jsonl');
    fs.writeFileSync(events, turn({ input_tokens: 1200, cached_input_tokens: 200, output_tokens: 340 }) + '\n');
    const withEvents = cli(['--events', events, 'review', file('No issues found.')]);
    expect(withEvents.stdout).toContain('OUTSIDE_USAGE: input=1200 cached_input=200 output=340\n');
    const empty = path.join(TMP, 'no-usage.jsonl');
    fs.writeFileSync(empty, '{"type":"thread.started"}\n');
    expect(cli(['--events', empty, 'review', file('')]).stdout).toContain('OUTSIDE_USAGE: unknown\n');
    expect(cli(['--verdict', 'review', file('No issues found.')]).stdout).not.toContain('OUTSIDE_USAGE');
  });
});

describe('a mid-run Codex usage limit is unavailable (quota_exhausted); a mid-run 429 is unavailable (rate_limited)', () => {
  const LINE = "ERROR: You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Oct 10th, 2026 2:55 AM.";
  const RATE_429 = 'ERROR: {"type":"error","status":429,"error":{"type":"rate_limit_exceeded","message":"Rate limit reached"}}';
  const QUOTA_429 = 'ERROR: {"type":"error","status":429,"error":{"type":"insufficient_quota","message":"You exceeded your current quota"}}';
  const ECHOED = 'user\nCheck the usage limit banner and the insufficient_quota (429) retry path in this diff\n';

  test('failed call with the usage-limit line -> unavailable, reason quota_exhausted, detail is the line', () => {
    const result = classifyOutsideReview({ text: '', stderr: `Reading prompt from stdin...\n${LINE}\n`, exit: 1, gate: 'review' });
    expect([result.verdict, result.reason]).toEqual(['unavailable', 'quota_exhausted']);
    expect(result.detail).toBe(LINE);
  });

  test('failed call with a bare 429 -> unavailable, reason rate_limited, detail is the line', () => {
    const result = classifyOutsideReview({ text: '', stderr: `${ECHOED}${RATE_429}\n`, exit: 1, gate: 'review' });
    expect([result.verdict, result.reason, result.detail]).toEqual(['unavailable', 'rate_limited', RATE_429]);
    expect(gateOutcomeLine('Codex outside review', 'rate_limited', result.detail)).toContain('https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md#codex-rate-limited');
  });

  test('a 429 body that also names insufficient_quota is the quota (quota wins over rate limit)', () => {
    const stderr = `stream error: exceeded retry limit, last status: 429 Too Many Requests; retrying 1/5\n${QUOTA_429}\n`;
    expect(classifyOutsideReview({ text: '', stderr, exit: 1, gate: 'review' }).reason).toBe('quota_exhausted');
  });

  test('an echoed prompt that names usage limit, insufficient_quota and 429 stays execution_failed', () => {
    const stderr = `${ECHOED}ERROR: unexpected status 500 Internal Server Error\n`;
    expect(classifyOutsideReview({ text: '', stderr, exit: 1, gate: 'review' }).reason).toBe('execution_failed');
    expect(classifyOutsideReview({ text: '', stderr: `ERROR: ${LINE.slice(7)}\nthen the session continued and failed\n`, exit: 1, gate: 'review' }).reason).toBe('execution_failed');
  });

  test('a timeout whose partial stderr has a usage-limit or rate-limit line keeps the timeout reason', () => {
    for (const line of [LINE, RATE_429]) {
      expect(classifyOutsideReview({ text: '', stderr: `${line}\n`, exit: 124, gate: 'review' }).reason).toBe('timeout');
    }
  });

  test('a completed review that discusses rate limits is not unavailable', () => {
    const text = '[P2] the client ignores the API rate limit header\nRecommendation: fix the retry loop because it ignores Retry-After';
    const result = classifyOutsideReview({ text, stderr: `${ECHOED}${RATE_429}\n`, exit: 0, gate: 'review' });
    expect(result.execution.state).toBe('ran');
  });

  test('the probe and the classifier give the same outcome for the same Codex error output', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-quota-parity-'));
    try {
      const stubDir = path.join(home, 'bin');
      const codexHome = path.join(home, '.codex');
      fs.mkdirSync(stubDir);
      fs.mkdirSync(codexHome);
      fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
      fs.writeFileSync(path.join(stubDir, 'codex'), '#!/usr/bin/env bash\nprintf \'%s\' "$STUB_STDERR" >&2\nexit 1\n', { mode: 0o755 });
      const cases: Array<[string, GateReason]> = [
        [`${LINE}\n`, 'quota_exhausted'],
        ['ERROR: Quota exceeded. Check your plan and billing details.\n', 'quota_exhausted'],
        [`${QUOTA_429}\n`, 'quota_exhausted'],
        [`${RATE_429}\n`, 'rate_limited'],
        ['stream error: exceeded retry limit, last status: 429 Too Many Requests\n', 'rate_limited'],
        [`${ECHOED}ERROR: unexpected status 500 Internal Server Error\n`, 'execution_failed'],
      ];
      for (const [stderr, reason] of cases) {
        fs.rmSync(path.join(home, '.gstack'), { recursive: true, force: true });
        const probe = spawnSync('bash', ['-c', `source "${path.join(ROOT, 'bin', 'gstack-codex-probe')}" && _gstack_codex_model_probe`], {
          encoding: 'utf8', timeout: 20_000,
          env: { PATH: `${stubDir}:${process.env.PATH ?? ''}`, HOME: home, CODEX_HOME: codexHome, GSTACK_HOME: path.join(home, '.gstack'), STUB_STDERR: stderr, _TEL: 'off' },
        });
        const probeReason = probe.stdout.includes('MODEL_QUOTA_EXHAUSTED') ? 'quota_exhausted'
          : probe.stdout.includes('MODEL_PROBE_RATE_LIMITED') ? 'rate_limited'
          : probe.stdout.includes('MODEL_PROBE_INCONCLUSIVE') ? 'execution_failed' : `other: ${probe.stdout}`;
        expect({ stderr, probe: probeReason }).toEqual({ stderr, probe: reason });
        expect({ stderr, classifier: classifyOutsideReview({ text: '', stderr, exit: 1, gate: 'review' }).reason }).toEqual({ stderr, classifier: reason });
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

describe('an HTTP 402 or payment-required refusal is unavailable (budget_exhausted), never an auth failure', () => {
  const PAYMENT_402 = 'ERROR: unexpected status 402 Payment Required: {"error":{"message":"API key allowance exhausted for this billing period","type":"payment_required"}}';
  const STREAM_402 = 'stream error: exceeded retry limit, last status: 402 Payment Required';
  const BODY_ONLY = 'ERROR: {"type":"error","error":{"type":"payment_required","message":"Proxy allowance used up for this API key"}}';
  const AUTH_401 = 'ERROR: unexpected status 401 Unauthorized: {"error":{"message":"Incorrect API key provided","code":"invalid_api_key"}}';
  const AUTH_403 = 'ERROR: unexpected status 403 Forbidden: {"error":{"message":"This API key is not allowed to use this project","type":"permission_error"}}';
  const ECHOED = 'user\nHandle the 402 Payment Required answer from the billing proxy in this diff\n';

  test('a failed call with a 402 line -> unavailable, reason budget_exhausted, detail is the line', () => {
    for (const line of [PAYMENT_402, STREAM_402, BODY_ONLY]) {
      const result = classifyOutsideReview({ text: '', stderr: `Reading prompt from stdin...\n${line}\n`, exit: 1, gate: 'review' });
      expect({ line, verdict: result.verdict, reason: result.reason, detail: result.detail }).toEqual({ line, verdict: 'unavailable', reason: 'budget_exhausted', detail: line });
    }
  });

  test('the printed line names the budget, says what to check and never says to log in', () => {
    const line = gateOutcomeLine('Codex outside review', 'budget_exhausted', PAYMENT_402);
    expect(line).toContain('HTTP 402');
    expect(line).toContain('allowance');
    expect(line).toContain('quota');
    expect(line).toContain('https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md#outside-review-budget-exhausted');
    expect(line).not.toMatch(/codex login|claude auth login|authentication failed/i);
  });

  test('401 and 403 controls are not a budget stop: they stay execution_failed with the status in the detail', () => {
    for (const [line, status] of [[AUTH_401, '401'], [AUTH_403, '403']] as const) {
      const result = classifyOutsideReview({ text: '', stderr: `${line}\n`, exit: 1, gate: 'review' });
      expect({ status, reason: result.reason }).toEqual({ status, reason: 'execution_failed' });
      expect(result.detail).toContain(status);
    }
  });

  test('an echoed prompt that names a 402 stays execution_failed, and a timeout keeps its reason', () => {
    expect(classifyOutsideReview({ text: '', stderr: `${ECHOED}ERROR: unexpected status 500 Internal Server Error\n`, exit: 1, gate: 'review' }).reason).toBe('execution_failed');
    expect(classifyOutsideReview({ text: '', stderr: `${PAYMENT_402}\n`, exit: 124, gate: 'review' }).reason).toBe('timeout');
  });

  test('a host error for a dispatched reviewer (a Capy subagent) that names a 402 or a quota is the budget or quota stop', () => {
    const budget = classifyOutsideReview({ text: '', gate: 'review', exit: 1, providerError: 'OpenAI key declined the request: 402 Payment Required: allowance exhausted' });
    expect([budget.verdict, budget.reason]).toEqual(['unavailable', 'budget_exhausted']);
    const quota = classifyOutsideReview({ text: '', gate: 'review', exit: 1, providerError: 'OpenAI key declined the request: insufficient_quota: You exceeded your current quota' });
    expect(quota.reason).toBe('quota_exhausted');
    const auth = classifyOutsideReview({ text: '', gate: 'review', exit: 1, providerError: 'OpenAI key declined the request: 401 Unauthorized: invalid_api_key' });
    expect(auth.reason).toBe('execution_failed');
  });

  test('the readiness probe does not stop on a 402: the review still runs once and its own result names the cause', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-budget-probe-'));
    try {
      const stubDir = path.join(home, 'bin');
      const codexHome = path.join(home, '.codex');
      fs.mkdirSync(stubDir);
      fs.mkdirSync(codexHome);
      fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
      fs.writeFileSync(path.join(stubDir, 'codex'), '#!/usr/bin/env bash\nprintf \'%s\\n\' "$STUB_STDERR" >&2\nexit 1\n', { mode: 0o755 });
      const probe = spawnSync('bash', ['-c', `source "${path.join(ROOT, 'bin', 'gstack-codex-probe')}" && _gstack_codex_model_probe`], {
        encoding: 'utf8', timeout: 20_000,
        env: { PATH: `${stubDir}:${process.env.PATH ?? ''}`, HOME: home, CODEX_HOME: codexHome, GSTACK_HOME: path.join(home, '.gstack'), STUB_STDERR: PAYMENT_402, _TEL: 'off' },
      });
      expect(probe.status).toBe(0);
      expect(probe.stdout).toContain('MODEL_PROBE_INCONCLUSIVE');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

describe('the execution_failed detail names the terminal Codex failure', () => {
  test('a transient reconnect error before turn.failed does not become the detail', () => {
    const fatal = 'unexpected status 500 Internal Server Error, url: http://127.0.0.1:41000/v1/responses';
    const events = [
      JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' }),
      JSON.stringify({ type: 'turn.failed', error: { message: fatal } }),
    ].join('\n');
    const result = classifyOutsideReview({ text: '', gate: 'review', exit: 1, stderr: 'Reading additional input from stdin...', events });
    expect([result.verdict, result.reason]).toEqual(['unavailable', 'execution_failed']);
    expect(result.detail).toBe(`exit 1: ${fatal}`);
  });
});

describe('the final Codex failure decides the cause, and only a 402 status is a budget stop (GST-3188)', () => {
  test('an earlier 402 error event followed by a final 401 turn.failed reads as the 401, not budget_exhausted', () => {
    const final = 'unexpected status 401 Unauthorized: Incorrect API key provided, url: http://127.0.0.1:45349/v1/responses';
    const events = [
      JSON.stringify({ type: 'error', message: 'unexpected status 402 Payment Required: allowance used up, url: http://127.0.0.1:45349/v1/responses' }),
      JSON.stringify({ type: 'turn.failed', error: { message: final } }),
    ].join('\n');
    const result = classifyOutsideReview({ text: '', gate: 'review', exit: 1, stderr: 'Reading additional input from stdin...', events });
    expect([result.verdict, result.reason, result.detail]).toEqual(['unavailable', 'execution_failed', `exit 1: ${final}`]);
  });

  test('a 402 inside a request id or a duration is not a budget stop', () => {
    for (const line of ['ERROR: unexpected status 500 Internal Server Error (request id req_9c3f402ab)', 'ERROR: unexpected status 401 Unauthorized after 402 ms', 'ERROR: unexpected status 500 Internal Server Error (request id: req-402-payment-abc)']) {
      const result = classifyOutsideReview({ text: '', stderr: `${line}\n`, exit: 1, gate: 'review' });
      expect({ line, reason: result.reason }).toEqual({ line, reason: 'execution_failed' });
    }
  });

  test('a 402 written as an HTTP status, a status or code field, or an API error still is', () => {
    for (const line of ['ERROR: HTTP 402', 'ERROR: HTTP/1.1 402', 'ERROR: {"status_code": 402}', 'ERROR: statusCode: 402', 'ERROR: http_status=402', 'ERROR: {"status":402,"title":"E_ALLOWANCE"}', 'ERROR: API Error: 402 {"type":"error"}']) {
      const result = classifyOutsideReview({ text: '', stderr: `${line}\n`, exit: 1, gate: 'review' });
      expect({ line, reason: result.reason }).toEqual({ line, reason: 'budget_exhausted' });
    }
  });
});

// #5039: outside reviewers answering in another language keep the English marker keys
// (Severity:, Recommendation:, VERDICT:) while writing the recommendation prose in
// the user's language. The parser must accept any reasoned recommendation regardless
// of language while rejecting bare, empty, or boilerplate recommendations.
describe('non-English and non-because recommendations (#5039)', () => {
  test('issue #5039 Russian repro classifies as findings (exit 3) instead of missing_markers (exit 1)', () => {
    const ruFindings = [
      '1. **Severity: High.** Guard drops state on retry.',
      'Recommendation: <action> потому что <reason>.',
      '',
      'VERDICT: FINDINGS',
    ].join('\n');
    const inProc = classifyOutsideReview({ text: ruFindings, gate: 'review' });
    expect([inProc.verdict, inProc.findings.highest, inProc.reason]).toEqual(['findings', 'P1', undefined]);

    const r = cli(['--label', 'Codex outside review', '--exit', '0', 'review', file(ruFindings)]);
    expect(r.status).toBe(3);
    expect(r.stdout).toBe('VERDICT: findings\nFINDINGS: P1\n');

    const ruClean = 'Проблем не найдено.\nRecommendation: Одобрить изменения, потому что все инварианты сохранены.\nVERDICT: CLEAN';
    const clean = cli(['--label', 'Codex outside review', '--exit', '0', 'review', file(ruClean)]);
    expect(clean.status).toBe(0);
    expect(clean.stdout).toBe('VERDICT: clean\nFINDINGS: none\n');

    // Non-English recommendations keep verdict and severity invariants intact.
    const noVerdict = classifyOutsideReview({ text: 'Recommendation: Одобрить изменения, потому что регрессий нет.', gate: 'review' });
    expect([noVerdict.verdict, noVerdict.reason]).toEqual(['unverified', 'missing_verdict']);
    const advisory = classifyOutsideReview({ text: 'Severity: Low. Мелкое замечание.\nRecommendation: Одобрить изменения, потому что критических проблем нет.\nVERDICT: FINDINGS', gate: 'review' });
    expect([advisory.verdict, advisory.findings.highest]).toEqual(['clean', 'P3']);
    const blockerWithClean = classifyOutsideReview({ text: 'Severity: High. Потеря данных.\nRecommendation: Одобрить изменения, потому что регрессий нет.\nVERDICT: CLEAN', gate: 'review' });
    expect([blockerWithClean.verdict, blockerWithClean.findings.highest]).toEqual(['findings', 'P1']);
  });

  test('accepts reasoned recommendations across languages, scripts, connectors, and punctuation', () => {
    const valid: string[] = [
      // Russian (connectors, punctuation, heading)
      'Recommendation: Исправить guard потому что он теряет состояние при повторе.',
      'Recommendation: Принять изменения, так как все проверки проходят.',
      'Recommendation: Исправить парсер, поскольку он пропускает пустые строки.',
      'Recommendation: Одобрить — критических проблем не найдено.',
      'Recommendation: Одобрить: критических проблем не найдено.',
      '## Recommendation\n\nИсправить guard, потому что он теряет состояние при повторе.',
      // Chinese (Simplified & Traditional, full-width colon, unpunctuated, heading)
      'Recommendation: 修复重试逻辑，因为它在429错误下会耗尽工作池。',
      'Recommendation: 修复重试逻辑因为它在429错误下会耗尽工作池。',
      'Recommendation：批准此變更，因為未發現嚴重問題。',
      'Recommendation: 合并此更改（未发现回归问题）。',
      '## Recommendation\n\n修复重试逻辑，因为它在429错误下会耗尽工作池。',
      // Japanese (two sentences, comma, parens, unpunctuated, full-width colon)
      'Recommendation: 現状のままマージしてください。重大な問題が見つからなかったためです。',
      'Recommendation: 重大な回帰がないため、このままマージして問題ありません。',
      'Recommendation: 状態が失われるためガードを修正してください。',
      'Recommendation: ガードを修正する（リトライ時に状態が失われるため）。',
      'Recommendation: マージ推奨：すべての不変条件が維持されているため。',
      // Korean (two sentences, connectors, em-dash)
      'Recommendation: 재시도 로직을 수정하세요. 429 오류 시 워커 풀이 고갈되기 때문입니다.',
      'Recommendation: 심각한 문제가 없기 때문에 현재 상태로 병합하세요.',
      'Recommendation: 429 오류로 워커 풀이 고갈되므로 재시도 로직을 수정하세요.',
      'Recommendation: 현재 상태로 병합 — 모든 호출자가 불변식을 보장함.',
      // European languages (Spanish, French w/ apostrophe & space-colon, German, Portuguese, Italian, Polish, Ukrainian, Dutch, Turkish)
      'Recommendation: Corregir la validación porque pierde datos al reintentar.',
      'Recommendation: Aprobar tal cual, ya que no hay regresiones.',
      "Recommendation : Corriger le garde parce qu'il perd des données.",
      'Recommendation: Approuver puisque tous les invariants sont préservés.',
      'Recommendation: Den Guard reparieren, weil er bei Wiederholungen Daten verliert.',
      'Recommendation: Freigeben, da keine Regressionen gefunden wurden.',
      'Recommendation: Aprovar pois nenhuma regressão foi encontrada.',
      'Recommendation: Correggere il guard perché perde dati al retry.',
      'Recommendation: Poprawić guard, ponieważ gubi stan przy ponowieniu.',
      'Recommendation: Виправити guard, тому що він втрачає стан.',
      'Recommendation: Keur goed omdat er geen regressies zijn gevonden.',
      'Recommendation: Korumayı düzeltin çünkü yeniden denemede veri kaybediyor.',
      // Arabic (pronoun-suffixed لأن), Hindi/Devanagari (combining marks), Vietnamese, Indonesian, Thai (unspaced)
      'Recommendation: إصلاح الحارس لأنه يفقد البيانات عند إعادة المحاولة.',
      'Recommendation: गार्ड को ठीक करें क्योंकि यह रीट्राई पर डेटा खो देता है।',
      'Recommendation: Sửa bộ bảo vệ vì nó làm mất trạng thái khi thử lại.',
      'Recommendation: Perbaiki guard karena kehilangan data saat retry.',
      'Recommendation: แก้ไข guard เพราะทำให้ข้อมูลหายเมื่อลองใหม่',
      // Single-letter A/B choices (design / plan workflows)
      'Recommendation: A because navigation stays visible.',
      'Recommendation: B — keeps the primary nav visible.',
      'Recommendation: A (navigation stays visible).',
      'Recommendation: A, navigation stays visible throughout.',
      // Unlisted language via structural punctuation (Swahili)
      'Recommendation: Rekebisha guard — inapoteza data wakati wa kujaribu tena.',
      'Recommendation: Rekebisha guard, inapoteza data wakati wa kujaribu tena.',
      // English without literal "because"
      'Recommendation: Fix the retry loop since it exhausts workers under 429s.',
      'Recommendation: Ship as-is — current callers already enforce the invariant.',
      'Recommendation: Ship as-is; no blocking defects were found.',
      'Recommendation: Fix queue.ts:78: unbounded retry exhausts worker pool.',
      'Recommendation: Fix the guard. It drops state on retry.',
      'Recommendation: Fix the guard (it drops state on retry).',
      'Recommendation: Fix the retry loop to prevent worker pool exhaustion under 429s.',
      // Markdown formatting around non-English marker
      '**Recommendation:** Исправить guard потому что он теряет состояние.',
      '`Recommendation: 修复重试逻辑，因为它在429错误下会耗尽工作池。`',
      '- Recommendation: Corregir la validación porque pierde datos.',
      '### Recommendation: Den Guard reparieren weil er Daten verliert.',
    ];
    for (const line of valid) {
      const reviewResult = classifyOutsideReview({ text: `${line}\nVERDICT: CLEAN`, gate: 'review' });
      expect({ line, verdict: reviewResult.verdict, reason: reviewResult.reason })
        .toEqual({ line, verdict: 'clean', reason: undefined });
      const proposalResult = classifyOutsideReview({ text: line, gate: 'proposal' });
      expect({ line, verdict: proposalResult.verdict, reason: proposalResult.reason })
        .toEqual({ line, verdict: 'clean', reason: undefined });
    }
  });

  test('still rejects empty, bare, unreasoned, boilerplate, and malformed recommendations', () => {
    const invalid: string[] = [
      // Empty / whitespace / punctuation
      'Recommendation:',
      'Recommendation:   ',
      'Recommendation: ...',
      'Recommendation: —',
      // Placeholders / boilerplate
      'Recommendation: none',
      'Recommendation: N/A',
      'Recommendation: TBD',
      'Recommendation: LGTM',
      'Recommendation: ok',
      'Recommendation: Looks good to me.',
      // Bare English actions with no reason
      'Recommendation: proceed',
      'Recommendation: approve',
      'Recommendation: Ship as-is.',
      'Recommendation: Fix the guard.',
      'Recommendation: Merge this pull request.',
      'Recommendation: Do not merge this pull request.',
      'Recommendation: Please go ahead and use the first design option.',
      'Recommendation: Merge this pull request into main right now. See above.',
      'Recommendation: Ship this change directly to production without making any further edits.',
      // Bare non-English actions with no reason
      'Recommendation: Одобрить.',
      'Recommendation: Исправить guard.',
      'Recommendation: Принять этот PR без правок.',
      'Recommendation: Aprobar sin cambios.',
      'Recommendation: 批准。',
      'Recommendation: 合并此更改。',
      'Recommendation: 合并这个拉取请求。',
      'Recommendation: そのままマージ。',
      'Recommendation: 그대로 병합하세요.',
      // Connector missing action or reason
      'Recommendation: because it loses data.',
      'Recommendation: fix it because',
      'Recommendation: fix it because TBD.',
      'Recommendation: потому что теряет данные.',
      'Recommendation: исправить потому что',
      // Bare no-findings statements
      'Recommendation: No issues found.',
      'Recommendation: No issues found in the change.',
      'Recommendation: No actionable regressions were identified in the staged or unstaged changes.',
      'Recommendation: Overall, no issues found.',
      'Recommendation: No issues found. Nothing to report.',
      '## Recommendation\n\nNo issues found in the change.',
      // Punctuation / marker traps
      'Recommendation: Ship, please.',
      'Recommendation: Fix foo.ts, bar.ts.',
      'Recommendation: Fix queue.ts:78.',
      'Recommendation: Fix the guard (now).',
      'Recommendation: Fix queue.ts (line 78).',
      'Recommendation: Ship — ok.',
      'Recommendation: Action: approve',
      'Recommendation: Merge. Ship it.',
      'Recommendation: Fix the guard (see above).',
      'Recommendation: Fix the guard; see below.',
      'Recommendation: Ship as-is — looks good.',
      'Recommendation: Fix it because see above.',
      'Recommendation: Verdict: not ready',
      '## Recommendation\n\nP1: data loss.',
      // Cross-language short-word non-causal collision traps
      'Recommendation: Corrigir validação da API.',
      'Recommendation: Do not merge this.',
      'Recommendation: Fix the car.',
    ];
    for (const line of invalid) {
      const reviewResult = classifyOutsideReview({ text: `Severity: Low. Nit.\n${line}\nVERDICT: CLEAN`, gate: 'review' });
      expect({ line, verdict: reviewResult.verdict, reason: reviewResult.reason })
        .toEqual({ line, verdict: 'unavailable', reason: 'missing_markers' });
      const proposalResult = classifyOutsideReview({ text: line, gate: 'proposal' });
      expect({ line, verdict: proposalResult.verdict, reason: proposalResult.reason })
        .toEqual({ line, verdict: 'unavailable', reason: 'missing_markers' });
    }
  });

  test('rejects pathological repeated-punctuation recommendation lines in linear time', () => {
    const pathological = `Recommendation: ${', '.repeat(2000)}${' — '.repeat(2000)}${'() '.repeat(2000)}x`;
    const started = performance.now();
    const result = classifyOutsideReview({ text: `${pathological}\nVERDICT: CLEAN`, gate: 'review' });
    expect(performance.now() - started).toBeLessThan(500);
    expect(result.verdict).toBe('unavailable');
    expect(result.reason).toBe('missing_markers');
  });
});

// #5185: outside reviewers may place Recommendation: <action> because <reason>
// inline inside a finding paragraph after a sentence or markdown boundary instead
// of at column 0. Accept those markers while failing closed on mid-phrase prose,
// empty/unreasoned clauses, trailing citations/metadata, and quoted code.
describe('inline Recommendation: markers inside finding paragraphs (#5185)', () => {
  test('issue #5185 verbatim repro classifies as findings (exit 3) instead of missing_markers (exit 1)', () => {
    const inlineFindings = [
      '1. **High — The test plan cannot pass as written.** An existing assertion rejects any key beyond the two the wrapper answers today. Recommendation: update the expected answer in the same change because a correct migration fails the test otherwise. [example.test.sql:10](tests/example.test.sql#L10)',
      '',
      '2. **Medium — The authorization test does not establish tenant isolation.** Refusing a non-member proves who can call the function. Recommendation: give two tenants distinct totals and read as each owner because only that exercises the filter on a successful read.',
      '',
      'VERDICT: FINDINGS',
    ].join('\n');

    const inProc = classifyOutsideReview({ text: inlineFindings, gate: 'review' });
    expect([inProc.verdict, inProc.findings.highest, inProc.reason]).toEqual(['findings', 'P1', undefined]);

    const r = cli(['--label', 'Codex outside review', '--exit', '0', 'review', file(inlineFindings)]);
    expect(r.status).toBe(3);
    expect(r.stdout).toBe('VERDICT: findings\nFINDINGS: P1\n');

    // Verdict, untagged-finding, and refusal invariants stay intact with inline recommendations.
    const noVerdict = classifyOutsideReview({
      text: '1. **Medium — Nit.** Refusing a non-member proves who can call the function. Recommendation: give two tenants distinct totals because only that exercises the filter.',
      gate: 'review',
    });
    expect([noVerdict.verdict, noVerdict.reason, noVerdict.findings.highest]).toEqual(['unverified', 'missing_verdict', 'P2']);

    const advisoryOnly = classifyOutsideReview({
      text: '1. **Medium — Nit.** Refusing a non-member proves who can call the function. Recommendation: give two tenants distinct totals because only that exercises the filter.\n\nVERDICT: FINDINGS',
      gate: 'review',
    });
    expect([advisoryOnly.verdict, advisoryOnly.findings.highest]).toEqual(['clean', 'P2']);

    const untaggedWithClean = classifyOutsideReview({
      text: '1. The loop drops rows. Recommendation: add a lock because concurrent workers race.\nVERDICT: CLEAN',
      gate: 'review',
    });
    expect([untaggedWithClean.verdict, untaggedWithClean.reason]).toEqual(['unverified', 'untagged_review']);

    const refusalWithInline = classifyOutsideReview({
      text: 'I cannot review this request. Recommendation: skip it because access is blocked.\nVERDICT: CLEAN',
      gate: 'review',
    });
    expect([refusalWithInline.verdict, refusalWithInline.reason]).toEqual(['unavailable', 'review_refused']);
  });

  test('accepts valid inline and prefixed Recommendation: markers after sentence and markdown boundaries', () => {
    const valid: string[] = [
      '1. **High — Bug.** Something breaks. Recommendation: fix the guard because it loses data.',
      '1. **High — Bug.** Recommendation: fix the guard because it loses data.',
      '1. **High — Bug.** Never ignore errors! Recommendation: check exit status because silent failures corrupt data.',
      '1. **High — Bug.** What if the file is missing? Recommendation: guard with existsSync because ENOENT crashes the worker.',
      '1. **High — Bug.** Drops rows on retry; Recommendation: wrap writes in a transaction because partial writes corrupt totals.',
      '1. **High — Bug** — drops rows on retry — Recommendation: wrap writes in a transaction because partial writes corrupt totals.',
      '1. **High — Bug** – drops rows on retry – Recommendation: wrap writes in a transaction because partial writes corrupt totals.',
      '1. **High — Bug.** Drops rows on retry—Recommendation: wrap writes in a transaction because partial writes corrupt totals.',
      '1. **High — Bug.** The loop ignores "retry-after." Recommendation: honor the header because 429s exhaust workers.',
      '1. **High — Bug.** Calls `enqueue()` without `mu`. Recommendation: acquire `mu` before `enqueue()` because concurrent workers race.',
      '1. **High — Wrong flag.** Unsafe default. Recommendation: `--strict` because permissive mode skips auth.',
      '1. **High — Bug.** Something breaks. **Recommendation:** fix the guard because it loses data.',
      '1. **High — Bug.** Something breaks. **Recommendation**: fix the guard because it loses data.',
      '1. **High — Bug.** Something breaks. *Recommendation:* fix the guard because it loses data.',
      '1. **High — Bug.** Something breaks. `Recommendation:` fix the guard because it loses data.',
      '1. **High — Bug.** Something breaks. `Recommendation`: fix the guard because it loses data.',
      '1. **High — Bug.** Something breaks. **`Recommendation:`** fix the guard because it loses data.',
      '1. **High — Bug.** Something breaks.\n`Recommendation`: fix the guard because it loses data.',
      '1. **High — Bug.** Something breaks.\n`Recommendation:` fix the guard because it loses data.',
      '1. **High — Bug.** Something breaks.\n**`Recommendation:`** fix the guard because it loses data.',
      '1. **High — Bug.** Something breaks. Recommendation: fix the guard because it loses data. Severity: High. Blocks: yes.',
      '1. **High — バグ。** アサーションが不足しています。Recommendation: 期待値を更新する（移行後にテストが失敗するため）。',
      '1. **High — 错误。** 失败了。**Recommendation:** 修复重试逻辑，因为它在429错误下会耗尽工作池。',
      '1. Recommendation: fix the guard because it loses data.',
      '1) **Recommendation:** fix the guard because it loses data.',
      '> Recommendation: fix the guard because it loses data.',
      '| High | queue.ts:78 | Recommendation: cap retries because 429s exhaust workers |',
      '1. **High — Bug.** Something breaks. Recommendation: TBD. Actual summary. Recommendation: fix the guard because it loses data.',
    ];
    for (const body of valid) {
      const reviewResult = classifyOutsideReview({ text: `${body}\nVERDICT: FINDINGS`, gate: 'review' });
      expect({ body, verdict: reviewResult.verdict, reason: reviewResult.reason })
        .toEqual({ body, verdict: reviewResult.findings.highest === 'P0' || reviewResult.findings.highest === 'P1' ? 'findings' : 'unverified', reason: reviewResult.findings.highest ? undefined : 'untagged_review' });
      const proposalResult = classifyOutsideReview({ text: body, gate: 'proposal' });
      expect({ body, verdict: proposalResult.verdict, reason: proposalResult.reason })
        .toEqual({ body, verdict: 'clean', reason: undefined });
    }
  });

  test('fails closed on mid-phrase prose, unreasoned inline markers, trailing citations/metadata, and quoted code', () => {
    const invalid: string[] = [
      // Mid-phrase prose (no sentence or markdown boundary)
      '1. **High — Bug.** Here is my recommendation: update the expected answer because a correct migration fails otherwise.',
      '1. **High — Bug.** Previous recommendation: update the expected answer because a correct migration fails otherwise.',
      '1. **High — Bug.** Follow the recommendation: update the expected answer because a correct migration fails otherwise.',
      '1. **High — Bug.** See recommendation: update the expected answer because a correct migration fails otherwise.',
      '1. **High — Bug.** No recommendation: the diff is incomplete because files are missing.',
      '1. **High — Bug.** Given the error, recommendation: fix it because tests fail.',
      '1. **High — Bug.** Note: recommendation: fix it because tests fail.',
      '1. **High — Bug.** Self-recommendation: fix it because tests fail.',
      '1. **High — Bug.** Details (recommendation: fix it because tests fail).',
      '1. **High — Bug.** Check foo.recommendation: fix it because tests fail.',
      '1. **High — Bug.** Add a marker (e.g. recommendation: fix it because tests fail).',
      '1. **High — Bug.** Note that **recommendation:** fix it because tests fail.',
      // Inline empty / bare / unreasoned / boilerplate
      '1. **High — Bug.** Something breaks. Recommendation:',
      '1. **High — Bug.** Something breaks. Recommendation:   ',
      '1. **High — Bug.** Something breaks. Recommendation: fix it.',
      '1. **High — Bug.** Something breaks. Recommendation: update the expected answer in the same change.',
      '1. **High — Bug.** Something breaks. Recommendation: fix it. [example.test.sql:10](tests/example.test.sql#L10)',
      '1. **High — Bug.** Something breaks. Recommendation: update the wrapper [queue.ts:10](src/queue.ts#L10).',
      '1. **High — Bug.** Something breaks. Recommendation: fix it. [example.test.sql:10]',
      '1. **High — Bug.** Something breaks. Recommendation: fix it (example.test.sql:10).',
      '1. **High — Bug.** Something breaks. Recommendation: [example.test.sql:10](tests/example.test.sql#L10)',
      '1. **High — Bug.** Something breaks. Recommendation: fix it. Severity: High. Blocks: yes.',
      '1. **High — Bug.** Something breaks. Recommendation: fix it because',
      '1. **High — Bug.** Something breaks. Recommendation: fix it because TBD.',
      '1. **High — Bug.** Something breaks. Recommendation: none',
      '1. **High — Bug.** Something breaks. Recommendation: fix it. Recommendation: none.',
      '1. **High — Bug.** Something breaks. Recommendation: No issues found.',
      // Quoted inside closed/blockquoted/unclosed fenced code block or inline code span
      '1. **High — Bug.** Example:\n```md\n1. High — Example. Something breaks. Recommendation: fix it because tests fail.\n```',
      'Notes.\n> ```md\n> Recommendation: ship as-is because this is an example.\n> ```',
      'Notes.\n> ```md\n> Recommendation: ship as-is because this is an example.',
      'Use a sidebar layout.\n```md\nNotes. Recommendation: pick A because it stays clean',
      '1. **High — Bug.** Format reminder. `Recommendation: fix it because tests fail.`',
      '1. **High — Bug.** The prompt asks for a marker. `Recommendation: <action> because <reason>` was requested.',
      '`Recommendation: <action> because <reason>` is the format required by the skill.',
    ];
    for (const body of invalid) {
      const reviewResult = classifyOutsideReview({ text: `${body}\nVERDICT: FINDINGS`, gate: 'review' });
      expect({ body, verdict: reviewResult.verdict, reason: reviewResult.reason })
        .toEqual({ body, verdict: 'unavailable', reason: 'missing_markers' });
      const proposalResult = classifyOutsideReview({ text: body, gate: 'proposal' });
      expect({ body, verdict: proposalResult.verdict, reason: proposalResult.reason })
        .toEqual({ body, verdict: 'unavailable', reason: 'missing_markers' });
    }
  });

  test('handles pathological repeated boundary, whitespace, and metadata inputs in linear time', () => {
    const preColon = `1. **High — Bug.** ${'—'.repeat(100)}${'*'.repeat(4000)}Recommendation${' '.repeat(4000)}x`;
    let started = performance.now();
    const preResult = classifyOutsideReview({ text: `${preColon}\nVERDICT: FINDINGS`, gate: 'review' });
    expect(performance.now() - started).toBeLessThan(500);
    expect(preResult.verdict).toBe('unavailable');
    expect(preResult.reason).toBe('missing_markers');

    const spacedBody = `1. **High — Bug.** X.\nRecommendation: fix it${' '.repeat(50000)}because it fails\nVERDICT: FINDINGS`;
    started = performance.now();
    const spacedResult = classifyOutsideReview({ text: spacedBody, gate: 'review' });
    expect(performance.now() - started).toBeLessThan(500);
    expect([spacedResult.verdict, spacedResult.findings.highest]).toEqual(['findings', 'P1']);

    const repeatedMeta = `1. **High — Bug.** X. Recommendation: fix it${' Severity: High'.repeat(5000)} x\nVERDICT: FINDINGS`;
    started = performance.now();
    const metaResult = classifyOutsideReview({ text: repeatedMeta, gate: 'review' });
    expect(performance.now() - started).toBeLessThan(500);
    expect(metaResult.verdict).toBe('findings');

    const repeatedLinks = `1. **High — Bug.** X. Recommendation: fix it. ${'[a](b) '.repeat(5000)}x\nVERDICT: FINDINGS`;
    started = performance.now();
    const repeatedLinksResult = classifyOutsideReview({ text: repeatedLinks, gate: 'review' });
    expect(performance.now() - started).toBeLessThan(500);
    expect(repeatedLinksResult.verdict).toBe('findings');

    const trailingLinksOnly = `1. **High — Bug.** X. Recommendation: fix it. ${'[a](b) '.repeat(5000)}\nVERDICT: FINDINGS`;
    started = performance.now();
    const trailingLinksOnlyResult = classifyOutsideReview({ text: trailingLinksOnly, gate: 'review' });
    expect(performance.now() - started).toBeLessThan(500);
    expect([trailingLinksOnlyResult.verdict, trailingLinksOnlyResult.reason]).toEqual(['unavailable', 'missing_markers']);

    // Bare recommendation followed by a >512-char chain of file links still fails closed.
    const longLinkChain = Array.from(
      { length: 8 },
      (_, i) => `[src/m${i}/handler.ts:${10 + i}](https://github.com/org/repo/blob/main/src/m${i}/handler.ts#L${10 + i})`,
    ).join(' ');
    const longChainResult = classifyOutsideReview({
      text: `1. **High — Bug.** X. Recommendation: update the wrapper. ${longLinkChain}\nVERDICT: FINDINGS`,
      gate: 'review',
    });
    expect([longChainResult.verdict, longChainResult.reason]).toEqual(['unavailable', 'missing_markers']);

    // Long (>512-char) bare recommendation ending with a file link still fails closed.
    const longBareWithLink = `1. **High — Bug.** X. Recommendation: ${'update '.repeat(90)}the wrapper. [example.test.sql:10](tests/example.test.sql#L10)\nVERDICT: FINDINGS`;
    const longBareResult = classifyOutsideReview({ text: longBareWithLink, gate: 'review' });
    expect([longBareResult.verdict, longBareResult.reason]).toEqual(['unavailable', 'missing_markers']);

    // Many inline markers on one line stay linear (bounded INLINE_ABBREV lookback).
    const manyMarkers = `1. **High — Bug.** ${'foo. Recommendation: TBD. '.repeat(8000)}bar\nVERDICT: FINDINGS`;
    started = performance.now();
    const manyMarkersResult = classifyOutsideReview({ text: manyMarkers, gate: 'review' });
    expect(performance.now() - started).toBeLessThan(500);
    expect([manyMarkersResult.verdict, manyMarkersResult.reason]).toEqual(['unavailable', 'missing_markers']);

    // Blockquoted fence closed by leaving the blockquote does not swallow a real Recommendation after it.
    const afterQuotedFence = [
      '> ```md',
      '> example code inside quote',
      '',
      '1. **High — Bug.** Drops rows. Recommendation: add a lock because concurrent workers race.',
      'VERDICT: FINDINGS',
    ].join('\n');
    const afterQuoteResult = classifyOutsideReview({ text: afterQuotedFence, gate: 'review' });
    expect([afterQuoteResult.verdict, afterQuoteResult.findings.highest]).toEqual(['findings', 'P1']);
  });
});
