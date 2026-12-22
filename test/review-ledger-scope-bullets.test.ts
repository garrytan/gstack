/**
 * The collector read a reader's own scope list or passed-checks bullets as findings (GST-3201). On #4518 (p1, native adversarial
 * reader) "- a HIGH finding still refused;" in its list of what the tests cover collected as HIGH, and on #4519 (round 2, Red Team)
 * "- `missing_verdict` can't occur alongside P0 or P1 findings." in its list of checks that held collected as P0. Both replies
 * declared REVIEW_VERDICT: blocking=0, and both forced an owner ruling, since a list item was never a summary candidate the lead could
 * lower. Such a bullet now keeps its label and becomes one. Excerpts of the captured outputs below, as returned.
 *
 * Also covers standalone unbulleted Classification header block grouping (isolated pre-pass in `attrs` mode)
 * with full regression, boundary, legacy-replay, and combinatorial no-loss coverage.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promptHash } from '../lib/review-brief';
import {
  appendEvent,
  collect,
  judge,
  ledgerBlockers,
  parseFindings,
  parseReply,
  readJsonl,
  recordJudgment,
  recordSent,
  stated,
  statesNoBlocks,
  verify,
  type JudgedLine,
  type MergedLine,
} from '../lib/review-ledger';
import { ledgerPass, reviewLoopLine, summarizeReviewLoop } from '../lib/review-scope';

const CAPTURED_4518_P1_ADVERSARIAL = [
  'REVIEWED_TREE: 5733be6b184a1f8387580c089b4c0413beeb304b /workspace/gstack',
  'REVIEW_VERDICT: blocking=0',
  '',
  "I found no blocking findings. The weakest point is that the hand-off replaces the whole body from a fresh read, so it is only as safe as the agent's habit of publishing each file before the next gstack step.",
  '',
  '**Scope.** I read the full non-fixture diff from f13dbb0d to HEAD (6 commits, GST-3183): `bin/gstack-post`, `bin/gstack-ship-receipt`, `lib/host-publish.ts`, `lib/gstack-post.ts`, `lib/greptile-early.ts`, `scripts/lib/windows-curation.ts`, the ship section prose and templates, `docs/troubleshooting.md` and the changelog fragment. I reviewed the fixtures and tests in summary mode only (diff stat and test names, no payload bytes): `test/capy-host-publish.test.ts` (+320, new), `test/greptile-early.test.ts` (+11), and a size-ledger JSON. They cover:',
  '- that no gh write happens under `GSTACK_CAPY=1` for stub, stop, claim, carry and every gstack-post op;',
  '- a negative control without Capy;',
  '- two-repo, fork (`gh repo set-default` or `GH_REPO`) and GitHub Enterprise destinations;',
  "- refusal when the repository can't be resolved;",
  '- a HIGH finding still refused;',
  '- a detached HEAD on pr-create;',
  "- a hand-off that can't be written;",
  '- greptile-early exiting 3 on a hand-off.',
  '',
  '**Findings**',
  '',
  "2. **claim's re-read check is now always true on Capy, so two runs can claim one grant** (`bin/gstack-ship-receipt:1152-1153`). INVESTIGATE. Under host publishing, `again` is built locally from `read.body` plus this run's own marker. That makes the `first?.run !== run` re-read check a tautology. Two runs racing on one grant both print `GRANT_CLAIMED` and both dispatch a granted round; only a later `history` call catches it. This is documented, but it weakens a merge-check guard. A fix needs a design call, for example a second `claim --verify` step after publishing. Severity: Low. Blocks: no.",
  '',
  'Recommendation: Ship as-is because the strongest finding, the stale whole-body hand-off at `bin/gstack-ship-receipt:1069` overwriting an unpublished run entry, only happens when the agent skips the documented publish-before-next-step order, and no test or production path fails when that order is followed.',
].join('\n');

const CAPTURED_4519_R2_RED_TEAM = [
  'REVIEWED_TREE: 42315eacf53a28493d84f02f9c3701e295a04733 /workspace/gstack',
  'REVIEW_VERDICT: blocking=0',
  '',
  'I found 2 informational findings and nothing that blocks the merge. I read the non-fixture source diff in full. I reviewed the three changed test files in summary mode only, by their stats and test titles, so that part of the coverage is reduced. They add 118 lines covering: the final-failure-decides ordering, 402 in a request id or a duration versus 402 as a status, Claude Code error subtypes and its budget stop, reviewer-file versus closing-message selection (GST-3188), and refusing a prompt that is also an output file.',
  '',
  'The integration paths I checked hold up:',
  "- Claude Code's budget stop reaches `execution()` as `ERROR: <CLAUDE_CODE_BUDGET_STOP …>`, the last stderr line, so `codexErrorLines` picks it up. It gets matched before `QUOTA_FAILURE`.",
  "- The phase names and hex sha in `autoplan-prompts` `RESULT_FORMAT` match the runner's receipt regex. `parseReceipt` doesn't lowercase the expected phase, but the phases are already lowercase.",
  "- `missing_verdict` can't occur alongside P0 or P1 findings.",
  '',
  JSON.stringify({ severity: 'INFORMATIONAL', confidence: 5, path: 'lib/outside-review-result.ts', line: 73, category: 'red-team', summary: "The tighter BUDGET_FAILURE regex no longer recognizes some real 402 spellings that the old one caught, such as 'Request failed with status code (402)' and 'got 402 from proxy' (both checked at runtime: false). Those now fall through to execution_failed. The gate still fails closed, but the user gets generic advice instead of the budget_exhausted fix.", fix: "Allow '(' in the separator class, e.g. [\\s:=\"'(]{0,4}, or accept that these spellings are rare.", fingerprint: 'lib/outside-review-result.ts:73:red-team', specialist: 'red-team' }),
].join('\n');

const rows = (reader: string, out: string) => parseReply(reader, out, true, true).findings.map(f => [f.label, f.raw.slice(0, 40), !!f.summary]);
const reply = (verdict: string, line: string) => ['REVIEWED_TREE: 42315eacf53a28493d84f02f9c3701e295a04733 /workspace/gstack', verdict, '', line].join('\n');
const ZERO = 'REVIEW_VERDICT: blocking=0';
/** The merged lines collect writes for a reply, then lead judgment lowering every line to INFORMATIONAL with a reason. */
const lowered = (reader: string, out: string) => {
  const merged: MergedLine[] = parseReply(reader, out, true, true).findings.map((f, i) => ({ id: `${reader}#${i + 1}`, reader, label: f.label, raw: f.raw, output_sha256: 'x', ...(f.summary ? { summary_candidate: true as const } : {}) }));
  return judge(merged, merged.map(m => ({ id: m.id, severity: 'INFORMATIONAL', reason: 'the reader lists what passed; it reports no defect' })));
};

describe('a reader\'s scope and passed-checks bullets under a blocking=0 verdict', () => {
  // Value: protects=a bullet that names severities only as a kind of finding, in a reply declaring blocking=0, is a summary candidate
  //   the lead may lower with a reason, and still blocks until then; fails_when=#4518's or #4519's bullet cannot be lowered without an
  //   owner ruling again, or a bullet asserting a blocker ("Two P0 findings remain") loses its label; why_new=both forced owner
  //   rulings (GST-3201); seam=parseReply with the verdict ask and judge, as collect and the lead use them; no_claim=/ship's Step 11 prose
  test('#4518: the scope-list bullet keeps HIGH as a summary candidate; the real finding keeps Severity: Low', () => {
    expect(rows('adversarial-native', CAPTURED_4518_P1_ADVERSARIAL)).toEqual([
      ['HIGH', '- a HIGH finding still refused;', true],
      ['Low', "2. **claim's re-read check is now always", false],
    ]);
  });

  test('#4519: the passed-check bullet keeps P0 as a summary candidate, so the lead can lower it with a reason', () => {
    const r = parseReply('red-team', CAPTURED_4519_R2_RED_TEAM, true, true);
    expect(r.findings.map(f => [f.label, !!f.summary])).toEqual([['P0', true], ['INFORMATIONAL', false]]);
    expect(r.verdict).toEqual({ state: 'valid', parsed: 1, declared: 0, agrees: false });
    expect(lowered('red-team', CAPTURED_4519_R2_RED_TEAM)).toMatchObject({ ok: true, dismissed: ['red-team#1'], downgraded: [] });
    expect(lowered('adversarial-native', CAPTURED_4518_P1_ADVERSARIAL)).toMatchObject({ dismissed: ['adversarial-native#1'] });
  });

  test('negative controls: a bullet asserting a blocker keeps its label and blocks until judged; other shapes collect as before', () => {
    for (const line of ['- Two P0 findings remain unfixed.', '- The P0 finding is that the gate drops rows.']) {
      expect(rows('red-team', reply(ZERO, line))).toEqual([['P0', line.slice(0, 40), true]]);
      expect(parseReply('red-team', reply(ZERO, line), true, true).verdict).toMatchObject({ parsed: 1, agrees: false });
    }
    expect(rows('red-team', reply('REVIEW_VERDICT: blocking=1', "- `missing_verdict` can't occur alongside P0 or P1 findings."))[0]).toEqual(['P0', "- `missing_verdict` can't occur alongsid", false]);
    expect(parseReply('red-team', "- `missing_verdict` can't occur alongside P0 or P1 findings.", true, false).findings.map(f => [f.label, !!f.summary])).toEqual([['P0', false]]);
    expect(rows('adversarial-native', CAPTURED_4518_P1_ADVERSARIAL.replace('- a HIGH finding still refused;', '- a HIGH finding still refused at lib/host-publish.ts:40;'))[0]![2]).toBe(false);
    expect(rows('red-team', reply(ZERO, '- P0: the gate drops a HIGH finding.'))[0]).toEqual(['P0', '- P0: the gate drops a HIGH finding.', false]);
    expect(rows('red-team', reply(ZERO, '- a HIGH finding: the cache key drops the tree.'))[0]![2]).toBe(false);
    expect(rows('red-team', reply(ZERO, '- a HIGH finding still refused. Severity: High'))[0]![2]).toBe(false);
    expect(rows('adversarial-native', reply(ZERO, '- a HIGH finding is dropped, FIXABLE.'))[0]).toEqual(['CRITICAL', '- a HIGH finding is dropped, FIXABLE.', false]);
    expect(rows('red-team', reply(ZERO, '- the HIGH path crashes when the ledger is empty.'))[0]![2]).toBe(false);
    expect(lowered('red-team', reply(ZERO, '- P0: the gate drops a HIGH finding.'))).toMatchObject({ ok: false, downgraded: ['red-team#1'] });
  });
});

/**
 * #4553 (GSTA-666, 2026-11-20): the native reader's Scope bullets named findings the run already had by their status, "the 7 noted
 * CRITICAL duplicates" and "a deferred CRITICAL", and #4519's Red Team bullet named severities as a list with no "findings" after it.
 * Each collected as a blocker the lead could not lower, so two owner rulings cleared them. The captured output stayed on that run's
 * machine; this reply rebuilds its shape from the run's decision trail (rows 22-23) and the lane's report.
 */
const REBUILT_4553_P1_ADVERSARIAL = [
  'REVIEWED_TREE: f680df6d0000000000000000000000000000beef /workspace/gstack',
  'REVIEW_VERDICT: blocking=0',
  '',
  'I found no blocking findings.',
  '',
  '**Scope.** I read the full diff of gstack-review-read and its tests. The tests cover:',
  '- 22 rulings leave the 7 noted CRITICAL duplicates named;',
  '- a row listing fewer findings than it claims;',
  '- ruling every finding makes all three rows CURRENT;',
  '- a deferred CRITICAL and a gate finding.',
  '',
  'Recommendation: Ship as-is.',
].join('\n');

describe('a scope bullet naming a finding by its status or a list of severities (#4553, #4519)', () => {
  // Value: protects=a bullet that names findings by a status they already have (noted, deferred) or names severities as a list, in a
  //   reply declaring blocking=0, is a summary candidate the lead may lower with a reason; fails_when=#4553's Scope bullets or the
  //   bare "P0 or P1" passed check need an owner ruling again, or a bullet stating a blocker loses its label; why_new=GSTA-666 needed two
  //   Captain rulings for them; seam=parseReply with the verdict ask and judge, as collect and the lead use them; no_claim=-
  test('#4553: the noted and deferred CRITICAL bullets keep CRITICAL as summary candidates the lead can lower', () => {
    expect(rows('adversarial-native', REBUILT_4553_P1_ADVERSARIAL)).toEqual([
      ['CRITICAL', '- 22 rulings leave the 7 noted CRITICAL ', true],
      ['CRITICAL', '- a deferred CRITICAL and a gate finding', true],
    ]);
    expect(lowered('adversarial-native', REBUILT_4553_P1_ADVERSARIAL)).toMatchObject({ ok: true, dismissed: ['adversarial-native#1', 'adversarial-native#2'], downgraded: [] });
  });

  test('#4519: a passed check naming "P0 or P1" with no noun after it is a summary candidate too', () => {
    const line = '- `missing_verdict` cannot occur alongside P0 or P1';
    expect(rows('red-team', reply(ZERO, line))).toEqual([['P0', line.slice(0, 40), true]]);
    expect(lowered('red-team', reply(ZERO, line))).toMatchObject({ ok: true, dismissed: ['red-team#1'] });
  });

  test('negative controls: a status or list that leads a claim, a located line and a reply with no blocking=0 still block', () => {
    expect(rows('red-team', reply(ZERO, '- a deferred CRITICAL: the gate drops rows.'))[0]![2]).toBe(false);
    expect(rows('red-team', reply(ZERO, '- a deferred CRITICAL in lib/gate.ts:12 drops rows.'))[0]![2]).toBe(false);
    expect(rows('red-team', reply(ZERO, '- the CRITICAL path drops rows.'))[0]![2]).toBe(false);
    expect(rows('red-team', reply('REVIEW_VERDICT: blocking=1', '- a deferred CRITICAL and a gate finding.'))[0]).toEqual(['CRITICAL', '- a deferred CRITICAL and a gate finding', false]);
    expect(parseReply('red-team', '- `missing_verdict` cannot occur alongside P0 or P1', true, false).findings.map(f => [f.label, !!f.summary])).toEqual([['P0', false]]);
    expect(lowered('red-team', reply(ZERO, '- a deferred CRITICAL: the gate drops rows.'))).toMatchObject({ ok: false, downgraded: ['red-team#1'] });
  });
});

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const TREE_DIR = (() => {
  const dir = path.resolve(os.tmpdir(), 'gstack-sample-repo');
  try { return fs.realpathSync(dir); } catch { return dir; }
})();
const TREE_A = `${'a'.repeat(40)} ${TREE_DIR}`;
const SINCE = '2026-12-20T00:00:00Z';

function mkPassDir(name = 'p1'): { dir: string; ledger: string; merged: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-class-hdr-'));
  tmps.push(root);
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'briefs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  return {
    dir,
    ledger: path.join(dir, 'review-ledger.jsonl'),
    merged: path.join(dir, 'merged.jsonl'),
  };
}

function renderAndSend(
  ledger: string,
  dir: string,
  reader: string,
  role: string,
  tree = TREE_A,
): void {
  const safe = reader.replace(/[^A-Za-z0-9_-]/g, '_');
  const briefFile = path.join(dir, 'briefs', `${safe}.md`);
  const body = `Brief for ${reader} on ${tree}\n`;
  fs.writeFileSync(briefFile, body);
  const sha = promptHash(body);
  appendEvent(ledger, {
    event: 'rendered',
    reader,
    role,
    name: reader.includes('/') ? reader.split('/')[1]! : null,
    file: briefFile,
    sha256: sha,
    bytes: Buffer.byteLength(body),
    pass: 'p1',
    stage: role === 'adversarial-native' || role === 'outside-voice' ? 'voices' : 'specialists',
    workdir: '/workspace/sample-repo',
    tree,
    verdict: 1,
  });
  expect(recordSent(ledger, reader, body).ok).toBe(true);
}

function judgeAll(
  ledger: string,
  merged: string,
  dir: string,
  override?: (m: MergedLine) => JudgedLine,
): void {
  const lines = fs.existsSync(merged) ? readJsonl<MergedLine>(merged) : [];
  const judgedFile = path.join(dir, 'judged.jsonl');
  const judged: JudgedLine[] = lines.map(m => (override ? override(m) : { id: m.id, severity: m.label }));
  fs.writeFileSync(judgedFile, judged.map(j => JSON.stringify(j) + '\n').join(''));
  expect(recordJudgment(ledger, lines, judged, judgedFile, merged).ok).toBe(true);
}

function wrapNativeReply(body: string, verdict = 'REVIEW_VERDICT: blocking=0'): string {
  return [
    `REVIEWED_TREE: ${TREE_A}`,
    verdict,
    '',
    'Fixtures were reviewed in summary mode only.',
    '',
    body,
    '',
    'Recommendation: Ship as-is because no finding reaches the blocking floor.',
    '',
  ].join('\n');
}

describe('standalone Classification header parsing in review-dispatch collect', () => {
  test('standalone **Classification:** FIXABLE stays attached to contiguous canonical unbulleted attributes', () => {
    const cases: Array<[string, string, 'Medium' | 'Low']> = [
      ['unbulleted bold fields + plain Severity/Blocks', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Trailing whitespace causes avoidable cache misses.',
        '**Impact:** Extra cache misses on padded inputs.',
        '**Evidence:** Observed in diff.',
        '**Fix:** Trim the key before hashing.',
        'Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

      ['canonical synonym keys (File, Description, Recommendation)', [
        '**Classification:** FIXABLE',
        '**File:** `src/query.ts:42`',
        '**Description:** Trailing whitespace causes avoidable cache misses.',
        '**Recommendation:** Trim the key before hashing.',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n'), 'Low'],

      ['colon outside bold (**Classification**: FIXABLE)', [
        '### 1. Missing trim on cache key',
        '**Classification**: FIXABLE',
        '**Location**: `src/query.ts:42`',
        '**Problem**: Trailing whitespace causes avoidable cache misses.',
        '**Severity**: Low',
        '**Blocks**: no',
      ].join('\n'), 'Low'],

      ['plain unbulleted Classification: FIXABLE with plain canonical attributes', [
        'Classification: FIXABLE',
        'Location: src/query.ts:42',
        'Problem: Trailing whitespace causes avoidable cache misses.',
        'Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

      ['backticked and bold values with parenthetical notes', [
        '**Classification:** `FIXABLE` (non-blocking)',
        '**Location:** `src/query.ts:42`',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['bold value with parenthetical note', [
        '**Classification:** **FIXABLE** (non-blocking)',
        '**Location:** `src/query.ts:42`',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['Category and Class header keys', [
        '**Category:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Minor diagnostic omission.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['reversed Blocks: no above Severity: Medium', [
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Minor cache miss.',
        'Blocks: no',
        'Severity: Medium',
      ].join('\n'), 'Medium'],

      ['pipe-separated bold Severity | Blocks', [
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Minor cache miss.',
        '**Severity:** Low | **Blocks:** no',
      ].join('\n'), 'Low'],

      ['severity word inside Impact field', [
        '**Classification:** FIXABLE',
        '**Location:** `src/cache.ts:88`',
        '**Impact:** Medium overhead under synthetic load only.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['unbulleted Location immediately before Classification', [
        '**Location:** `src/query.ts:42`',
        '**Classification:** FIXABLE',
        '**Problem:** Trailing whitespace causes avoidable cache misses.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['same path-locus repeated across Location and Problem', [
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Missing trim at `src/query.ts:42`.',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n'), 'Low'],
    ];

    for (const [name, body, wantSeverity] of cases) {
      const reply = wrapNativeReply(body);
      for (const raises of [true, false]) {
        const parsed = parseReply('adversarial-native', reply, raises, true);
        expect([name, raises, parsed.findings.map(f => [f.label, stated(f.raw) ?? null])]).toEqual([
          name,
          raises,
          [[wantSeverity, { severity: wantSeverity, blocks: 'no' }]],
        ]);
        expect([name, raises, statesNoBlocks(parsed.findings[0]!.raw)]).toEqual([name, raises, true]);
        expect([name, raises, parsed.verdict]).toEqual([
          name,
          raises,
          { state: 'valid', parsed: 0, declared: 0, agrees: true },
        ]);
      }
    }
  });

  test('end-to-end 4-reader pass produces clean verify, 0 ledgerBlockers, and unrecorded=0 in review-scope summary', () => {
    const { dir, ledger, merged } = mkPassDir('p1');
    const readers: Array<[string, string, string]> = [
      ['specialist/testing', 'specialist', `REVIEWED_TREE: ${TREE_A}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n`],
      ['specialist/correctness', 'specialist', `REVIEWED_TREE: ${TREE_A}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n`],
      ['red-team', 'red-team', `REVIEWED_TREE: ${TREE_A}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n`],
      ['adversarial-native', 'adversarial-native', wrapNativeReply([
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Trailing whitespace causes avoidable cache misses.',
        '**Fix:** Call `.trim()` before hashing.',
        'Severity: Medium, Blocks: no',
        '',
        '### 2. Unused helper export',
        '**Classification**: FIXABLE',
        '**Location**: `src/util.ts:11`',
        '**Problem**: Helper is only imported within the same module.',
        '**Severity**: Low, **Blocks**: no',
      ].join('\n'))],
    ];

    for (const [reader, role, text] of readers) {
      renderAndSend(ledger, dir, reader, role);
      const safe = reader.replace(/[^A-Za-z0-9_-]/g, '_');
      const outFile = path.join(dir, 'out', `${safe}.txt`);
      fs.writeFileSync(outFile, text);
      const res = collect(ledger, reader, text, merged, outFile);
      expect(res.review).toBe(true);
      expect(res.verdict).toEqual({ state: 'valid', parsed: 0, declared: 0, agrees: true });
      if (reader === 'adversarial-native') {
        expect(res.lines.map(l => [l.label, l.stated])).toEqual([
          ['Medium', { severity: 'Medium', blocks: 'no' }],
          ['Low', { severity: 'Low', blocks: 'no' }],
        ]);
      }
    }

    judgeAll(ledger, merged, dir);
    const v = verify(ledger);
    expect(v.clean).toBe(true);
    expect(v.briefs).toBe(4);
    expect(v.voided).toBe(0);
    expect(v.verdicts).toEqual({ asked: 4, agree: 4 });

    const blockers = ledgerBlockers(ledger);
    expect(blockers).toEqual([]);

    const rows = [{
      skill: 'review',
      via: 'ship',
      timestamp: '2026-12-20T00:05:00Z',
      status: 'clean',
      review_scope: 'frozen',
      pass: 1,
      findings: [],
    }];
    const sum = summarizeReviewLoop(rows, SINCE, [blockers], [ledgerPass(ledger)]);
    expect(sum.unrecorded).toBeUndefined();
    expect(sum.blocking_found).toBe(0);
    expect(reviewLoopLine(sum)).not.toContain('unrecorded=');
  });

  test('linear-time O(N) parsing prevents ReDoS on repeated asterisks (n=100 and n=10000)', () => {
    // Warm up JIT once before timing
    parseReply('adversarial-native', '**Evidence:** *** x\nNO FINDINGS', true, false);
    for (const n of [100, 10000]) {
      for (const prefix of ['**Evidence:** ', '**Classification:** ']) {
        const reply = `${prefix}${'*'.repeat(n)} (redacted)\nNO FINDINGS`;
        const t0 = performance.now();
        parseReply('adversarial-native', reply, true, false);
        const ms = performance.now() - t0;
        // gstack-timing-ok: linear-time ReDoS regression guard with wide CI jitter margin
        if (n === 100) expect(ms).toBeLessThan(100);
        // gstack-timing-ok: linear-time ReDoS regression guard with wide CI jitter margin
        else expect(ms).toBeLessThan(500);
      }
    }
  });

  test('bullets mode stays byte-for-byte identical to main on qualifiers, continuations, empty headers, and inline Blocks prose', () => {
    const bulletParityCases: Array<[string, string]> = [
      ['bulleted Classification with em-dash qualifier', [
        '- **Classification:** FIXABLE — missing null check on empty input',
        '- **Location:** lib/foo.ts:10',
        '- **Severity:** Low',
        '- **Blocks:** no',
      ].join('\n')],
      ['bulleted Classification with slash syntax', [
        '- **Classification:** FIXABLE / Low',
        '- **Location:** lib/foo.ts:10',
        '- **Severity:** Low',
        '- **Blocks:** no',
      ].join('\n')],
      ['bulleted Classification with long parenthetical (>40 chars)', [
        '- **Classification:** FIXABLE (trivial one-line guard with zero runtime impact)',
        '- **Location:** lib/foo.ts:10',
        '- **Severity:** Low',
        '- **Blocks:** no',
      ].join('\n')],
      ['wrapped 2-space indented continuation naming file:line', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/a.ts:10`',
        '- **Problem:** Missing check on',
        '  the fallback path in `lib/cache.ts:42`.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
      ['empty bulleted - **Fix:** header above indented sub-bullets', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/a.ts:10`',
        '- **Fix:**',
        '  - Trim the key before hashing.',
        '  - Add a unit test.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
      ['indented continuation paragraph after blank line', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/a.ts:10`',
        '- **Problem:** Avoidable cache miss.',
        '',
        '  Additional indented context mentioning `lib/cache.ts:42`.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
      ['duplicate indented sub-bullet keys', [
        '- **Classification:** FIXABLE',
        '- **Location:** `src/a.ts:10`',
        '- **Fix:**',
        '  - Note: trim key',
        '  - Note: normalize case',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n')],
    ];

    for (const [name, body] of bulletParityCases) {
      const reply = wrapNativeReply(body);
      const parsed = parseReply('adversarial-native', reply, true, true);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([
        name,
        [['Low', true]],
      ]);
      expect([name, parsed.verdict]).toEqual([
        name,
        { state: 'valid', parsed: 0, declared: 0, agrees: true },
      ]);
    }

    // Bulleted - **Problem:** quoting Blocks: no followed by Severity: High / Blocks: yes stays 1 blocking CRITICAL (main parity)
    const quotedBlocks = [
      '- **Classification:** FIXABLE',
      '- **Location:** lib/review-ledger.ts:445',
      '- **Problem:** Parser skips `Blocks: no` inside prose.',
      '- **Fix:** Reject inline blocks.',
      '- Severity: High',
      '- Blocks: yes',
    ].join('\n');
    const parsedQuoted = parseFindings('adversarial-native', quotedBlocks, true);
    expect(parsedQuoted).toHaveLength(1);
    expect(parsedQuoted[0]!.label).toBe('CRITICAL');
    expect(statesNoBlocks(parsedQuoted[0]!.raw)).toBe(false);
  });

  test('negative control 1: real blocking findings, CRITICAL headers, and unclosed standalone findings always stay blocking CRITICAL', () => {
    const blockingCases: Array<[string, string, string | null]> = [
      ['Classification FIXABLE + Severity: Critical + Blocks: yes', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Token verification accepts empty signatures.',
        'Severity: Critical, Blocks: yes',
      ].join('\n'), 'src/auth.ts:74'],

      ['Classification FIXABLE + Severity: High + Blocks: yes', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Missing role check.',
        'Severity: High, Blocks: yes',
      ].join('\n'), 'src/auth.ts:74'],

      ['Classification FIXABLE + Severity: High with no Blocks field', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Missing token expiry check.',
        'Severity: High',
      ].join('\n'), 'src/auth.ts:74'],

      ['Classification FIXABLE + Severity: Low with no Blocks field', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Missing token expiry check.',
        'Severity: Low',
      ].join('\n'), 'src/auth.ts:74'],

      ['bare standalone **Classification:** FIXABLE with no body', [
        '### 1. Incomplete finding',
        '**Classification:** FIXABLE',
      ].join('\n'), null],

      ['unclosed multi-line standalone FIXABLE with Location + Problem and no Severity/Blocks', [
        '**Classification:** FIXABLE',
        '**Location:** `src/store.ts:55`',
        '**Problem:** Write errors are silently ignored.',
      ].join('\n'), 'src/store.ts:55'],
    ];

    for (const [name, body, wantLocus] of blockingCases) {
      const { dir, ledger, merged } = mkPassDir('p1');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const reply = wrapNativeReply(body, wantLocus ? `REVIEW_VERDICT: blocking=1 at=${wantLocus}` : 'REVIEW_VERDICT: blocking=1');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, reply);
      const c = collect(ledger, 'adversarial-native', reply, merged, outFile);
      expect([name, c.lines.length, c.lines[0]?.label]).toEqual([name, 1, 'CRITICAL']);
      expect([name, statesNoBlocks(c.lines[0]!.raw)]).toEqual([name, false]);
      expect([name, ledgerBlockers(ledger)]).toEqual([name, [{ id: 'adversarial-native#1', locus: wantLocus }]]);
      expect(judge(c.lines, [{ id: 'adversarial-native#1', severity: 'Low', reason: 'cannot waive blocker' }])).toMatchObject({
        ok: false,
        downgraded: ['adversarial-native#1'],
      });
    }

    // **Classification:** CRITICAL never enters standalone grouping and cannot be lowered by trailing Low / Blocks: no
    for (const [name, tail, wantBlockers] of [
      ['CRITICAL with Critical/Blocks: yes body', 'Severity: Critical, Blocks: yes', 2],
      ['CRITICAL with contradictory Low/Blocks: no body', 'Severity: Low, Blocks: no', 1],
    ] as Array<[string, string, number]>) {
      const { dir, ledger, merged } = mkPassDir('p1');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const body = [
        '**Classification:** CRITICAL',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Privilege escalation via forged role header.',
        tail,
      ].join('\n');
      const reply = wrapNativeReply(body, 'REVIEW_VERDICT: blocking=0');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, reply);
      const c = collect(ledger, 'adversarial-native', reply, merged, outFile);
      expect([name, c.lines[0]?.label, statesNoBlocks(c.lines[0]!.raw)]).toEqual([name, 'CRITICAL', false]);
      expect([name, ledgerBlockers(ledger).length]).toEqual([name, wantBlockers]);
    }

    // Unclosed standalone multi-line or pre-Classification-Location findings still collect as blocking CRITICAL against blocking=0
    // (verdict disagrees and ledgerBlockers blocks unless lead judgment explicitly dismisses with a reason, matching main's unfielded rule)
    for (const body of [
      ['**Location:** `src/auth.ts:74`', '**Classification:** FIXABLE'].join('\n'),
      ['**Classification:** FIXABLE', '**Location:** `src/auth.ts:74`', '**Problem:** Bypass.'].join('\n'),
    ]) {
      const { dir, ledger, merged } = mkPassDir('p-unclosed');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = [`REVIEWED_TREE: ${TREE_A}`, 'REVIEW_VERDICT: blocking=0', '', body].join('\n');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const c = collect(ledger, 'adversarial-native', raw, merged, outFile);
      expect(c.lines).toHaveLength(1);
      expect(c.lines[0]!.label).toBe('CRITICAL');
      expect(c.verdict).toEqual({ state: 'valid', parsed: 1, declared: 0, agrees: false });
      expect(ledgerBlockers(ledger)).toHaveLength(1);
    }

    // Standalone **Location:** + **Classification:** FIXABLE after a prior bulleted finding (with or without blank line) keeps its locus and rejects a distinct-locus Fix line
    for (const sep of ['\n', '\n\n']) {
      const splitDistinctLocus = [
        '- CRITICAL: token check skipped in lib/a.ts:3' + sep + '**Location:** lib/b.ts:4',
        '**Classification:** FIXABLE',
        'Fix: see lib/c.ts:9',
        'Severity: Low, Blocks: no',
      ].join('\n');
      const splitParsed = parseFindings('adversarial-native', splitDistinctLocus, true);
      expect(splitParsed[1]!.label).toBe('CRITICAL');
      expect(statesNoBlocks(splitParsed[1]!.raw)).toBe(false);
    }
  });

  test('negative control 2: never merges across blank lines, headings, bullets, repeated/synonym keys, second path-locus, non-canonical keys, or inline Blocks: no', () => {
    const boundaryCases: Array<[string, string]> = [
      ['blank line + new Location', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Empty token skips signature check.',
        '',
        '**Location:** `src/log.ts:19`',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['### heading boundary', [
        '### 1. Auth bypass',
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Empty token skips signature check.',
        '',
        '### 2. Minor log nit',
        '**Classification:** FIXABLE',
        '**Location:** `src/log.ts:19`',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['whole-line bold heading (**Finding: ...**)', [
        '**Classification:** FIXABLE',
        '**Location:** auth.ts:99',
        '**Problem:** Missing auth check in auth.ts:99',
        '**Finding: Minor nit in readme.md:1**',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],

      ['bulleted finding after standalone header (- **Bug:** CRITICAL ...)', [
        '**Classification:** FIXABLE',
        '**Location:** auth.ts:99',
        '**Problem:** Missing auth check in auth.ts:99',
        '- **Bug:** CRITICAL SQL injection in db.ts:99',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],

      ['bulleted Reference mentioning (Blocks: no) never downgrades standalone CRITICAL', [
        '**Classification:** FIXABLE',
        '**Location:** auth.ts:10',
        '**Problem:** CRITICAL auth bypass in auth.ts:10',
        '- **Reference:** See #123 (Blocks: no)',
        'Severity: High',
      ].join('\n')],

      ['unkeyed bullet mentioning Blocks: no never downgrades standalone CRITICAL', [
        '**Classification:** FIXABLE',
        '**Location:** auth.ts:10',
        '**Problem:** CRITICAL auth bypass in auth.ts:10',
        '- Previously marked Blocks: no',
        'Severity: High',
      ].join('\n')],

      ['inline (Blocks: no) inside **Problem:** rejected from standalone attachment', [
        '**Classification:** FIXABLE',
        '**Location:** auth.ts:10',
        '**Problem:** CRITICAL auth bypass (previously Blocks: no)',
        'Severity: High',
      ].join('\n')],

      ['inline Severity: Low / Blocks: no inside **Fix:** rejected', [
        '**Classification:** FIXABLE',
        '**Location:** auth.ts:10',
        '**Problem:** CRITICAL auth bypass',
        '**Fix:** Guard null. Severity: Low. Blocks: no',
      ].join('\n')],

      ['synonym bucket repeat (**Location:** -> **File:**)', [
        '**Classification:** FIXABLE',
        '**Location:** auth.ts:99',
        '**Problem:** Missing auth check in auth.ts:99',
        '**File:** docs.md:1',
        '**Description:** Minor nit',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],

      ['synonym bucket repeat (**Problem:** -> **Description:**)', [
        '**Classification:** FIXABLE',
        '**Location:** auth.ts:99',
        '**Problem:** Missing auth check.',
        '**Description:** Minor nit.',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['second path-locus in **Evidence:** (src/a.ts:1 -> src/b.ts:2)', [
        '**Classification:** FIXABLE',
        '**Location:** `src/a.ts:1`',
        '**Evidence:** Minor nit in `src/b.ts:2`.',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['second extensionless bin/ path-locus (bin/a:1 -> bin/b:2)', [
        '**Classification:** FIXABLE',
        '**Location:** `bin/a:1`',
        '**Evidence:** Minor nit in `bin/b:2`.',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['non-canonical **Note:** / **Issue:** / plain Note: closes standalone finding', [
        'Classification: FIXABLE',
        'Location: auth.ts:10',
        'Note: Minor nit in readme.md:1',
        'Severity: Low',
        'Blocks: no',
      ].join('\n')],

      ['repeated **Classification:** header without blank line', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Empty token skips signature check.',
        '**Classification:** FIXABLE',
        '**Location:** `src/log.ts:19`',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['prose defect on Classification header line never absorbs trailing Low body', [
        '**Classification:** FIXABLE — unauthenticated users bypass admin auth',
        '**Location:** `src/log.ts:19`',
        'Severity: Low, Blocks: no',
      ].join('\n')],
    ];

    for (const [name, body] of boundaryCases) {
      const found = parseFindings('adversarial-native', body, true);
      expect([name, found[0]?.label, statesNoBlocks(found[0]?.raw ?? '')]).toEqual([
        name,
        'CRITICAL',
        false,
      ]);
      const { dir, ledger, merged } = mkPassDir('p-bound');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, 'adversarial-native', body, merged, outFile);
      expect([name, ledgerBlockers(ledger).length >= 1]).toEqual([name, true]);
    }

    // JSON finding between pre-Classification Location and next Classification resets prevStandalone
    const afterJson = [
      '**Location:** lib/a.ts:10',
      '{"severity":"LOW","path":"lib/a.ts","line":10,"summary":"json nit"}',
      '**Classification:** FIXABLE',
      '**Location:** lib/b.ts:20',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');
    const parsedAfterJson = parseFindings('adversarial-native', afterJson, true);
    expect(parsedAfterJson.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['LOW', false],
      ['Low', true],
    ]);

    // Type/Category prose mentioning Critical in a NO FINDINGS reply stays clean
    for (const line of ['Category: Checked Critical edge cases.', 'Class: Verified the Critical path.']) {
      const reply = [`REVIEWED_TREE: ${TREE_A}`, 'REVIEW_VERDICT: blocking=0', '', line, '', 'NO FINDINGS'].join('\n');
      const parsed = parseReply('adversarial-native', reply, true, true);
      expect([line, parsed.findings]).toEqual([line, []]);
    }
  });

  test('legacy replay self-heals pre-fix detached standalone headers and fails closed on tampering or blocker upgrades', () => {
    // 1. Pre-fix main (bullets-mode) ledger with split standalone **Classification:** FIXABLE self-heals cleanly
    {
      const { dir, ledger, merged } = mkPassDir('p1');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = wrapNativeReply([
        '### 1. Redundant lookup',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/cache.ts:42`',
        '- Severity: Low',
        '- Blocks: no',
        '',
        '### 2. Missing trim on key',
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:18`',
        '**Fix:** Trim key.',
        'Severity: Medium, Blocks: no',
      ].join('\n'));
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const legacyRows: MergedLine[] = [
        {
          id: 'adversarial-native#1',
          reader: 'adversarial-native',
          label: 'Low',
          stated: { severity: 'Low', blocks: 'no' },
          raw: '- **Classification:** FIXABLE | - **Location:** `src/cache.ts:42` | - Severity: Low | - Blocks: no',
          output_sha256: sha,
        },
        {
          id: 'adversarial-native#2',
          reader: 'adversarial-native',
          label: 'CRITICAL',
          summary_candidate: true,
          raw: '**Classification:** FIXABLE',
          output_sha256: sha,
        },
        {
          id: 'adversarial-native#3',
          reader: 'adversarial-native',
          label: 'Medium',
          stated: { severity: 'Medium', blocks: 'no' },
          raw: '**Fix:** Trim key. | Severity: Medium, Blocks: no',
          output_sha256: sha,
        },
      ];
      fs.writeFileSync(merged, legacyRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: legacyRows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      // Dismiss split summary_candidate header as lead judgment did on main
      judgeAll(ledger, merged, dir, m => (m.summary_candidate
        ? { id: m.id, severity: 'Low', reason: 'split standalone header' }
        : { id: m.id, severity: m.label }));

      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger)).toEqual([]);

      // Tampering with merged.jsonl fails closed
      legacyRows[2]!.label = 'Low';
      fs.writeFileSync(merged, legacyRows.map(r => JSON.stringify(r) + '\n').join(''));
      expect(verify(ledger).clean).toBe(false);
    }

    // 2. Plain-attribute standalone finding on main (where main omitted intermediate Location/Problem lines) replays cleanly
    {
      const { dir, ledger, merged } = mkPassDir('p-plain-subseq');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = wrapNativeReply([
        'Classification: FIXABLE',
        'Location: src/query.ts:42',
        'Problem: Trailing whitespace.',
        'Severity: Low',
        'Blocks: no',
      ].join('\n'));
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const legacyRows: MergedLine[] = [
        {
          id: 'adversarial-native#1',
          reader: 'adversarial-native',
          label: 'Low',
          stated: { severity: 'Low', blocks: 'no' },
          raw: 'Classification: FIXABLE | Severity: Low | Blocks: no',
          output_sha256: sha,
        },
      ];
      fs.writeFileSync(merged, legacyRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: legacyRows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);

      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger)).toEqual([]);
    }

    // 3. Fail-closed: legacy ghosted header explicitly confirmed or left CRITICAL by judge never disappears from ledgerBlockers
    for (const [name, judgeRow] of [
      ['judge confirms CRITICAL with reason', { id: 'adversarial-native#1', severity: 'CRITICAL', reason: 'Judge confirms this is a real blocker at src/query.ts:18.' }],
      ['judge leaves summary_candidate CRITICAL without dismissing', { id: 'adversarial-native#1', severity: 'CRITICAL' }],
    ] as Array<[string, JudgedLine]>) {
      const { dir, ledger, merged } = mkPassDir('p-judge-crit');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = wrapNativeReply([
        '**Classification:** FIXABLE',
        '**Fix:** Trim key.',
        'Severity: Medium',
        'Blocks: no',
      ].join('\n'));
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const legacyRows: MergedLine[] = [
        {
          id: 'adversarial-native#1',
          reader: 'adversarial-native',
          label: 'CRITICAL',
          summary_candidate: true,
          raw: '**Classification:** FIXABLE',
          output_sha256: sha,
        },
        {
          id: 'adversarial-native#2',
          reader: 'adversarial-native',
          label: 'Medium',
          stated: { severity: 'Medium', blocks: 'no' },
          raw: '**Fix:** Trim key. | Severity: Medium | Blocks: no',
          output_sha256: sha,
        },
      ];
      fs.writeFileSync(merged, legacyRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: legacyRows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir, m => (m.id === 'adversarial-native#1' ? judgeRow : { id: m.id, severity: m.label }));
      expect([name, verify(ledger).clean]).toEqual([name, true]);
      expect([name, ledgerBlockers(ledger).map(b => b.id)]).toEqual([name, ['adversarial-native#1']]);
    }

    // 4. Genuine blocker saved under bullet-only parser stays blocking
    {
      const { dir, ledger, merged } = mkPassDir('p-blocker');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = [
        `REVIEWED_TREE: ${TREE_A}`,
        'REVIEW_VERDICT: blocking=1 at=src/auth.ts:74',
        '',
        '### 1. Missing signature check',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/auth.ts:74`',
        '- Severity: Critical',
        '- Blocks: yes',
      ].join('\n');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows: MergedLine[] = [
        {
          id: 'adversarial-native#1',
          reader: 'adversarial-native',
          label: 'CRITICAL',
          stated: { severity: 'Critical', blocks: 'yes' },
          raw: '- **Classification:** FIXABLE | - **Location:** `src/auth.ts:74` | - Severity: Critical | - Blocks: yes',
          output_sha256: sha,
        },
      ];
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: rows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);

      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger)).toHaveLength(1);
    }

    // 5. Pre-PR canonical blocking standalone-attribute ledgers (where legacy head dropped Location -> lineLocus null) verify clean and keep blocking
    for (const [name, body, verdictLine, legacyRowsOf] of [
      [
        'FIXABLE + Location + Description + Severity Critical + Blocks yes',
        ['**Classification:** FIXABLE', '**Location:** lib/auth.ts:42', '**Description:** Auth bypass.', 'Severity: Critical', 'Blocks: yes'].join('\n'),
        'REVIEW_VERDICT: blocking=1 at=lib/auth.ts:42',
        (sha: string): MergedLine[] => [
          { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
          { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'CRITICAL', stated: { severity: 'Critical', blocks: 'yes' }, raw: '**Description:** Auth bypass. | Severity: Critical | Blocks: yes', output_sha256: sha },
        ],
      ],
      [
        'INVESTIGATE + Location + Description + Severity Critical + Blocks yes',
        ['**Classification:** INVESTIGATE', '**Location:** lib/auth.ts:42', '**Description:** Auth bypass.', 'Severity: Critical', 'Blocks: yes'].join('\n'),
        'REVIEW_VERDICT: blocking=1 at=lib/auth.ts:42',
        (sha: string): MergedLine[] => [
          { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'INVESTIGATE', raw: '**Classification:** INVESTIGATE', output_sha256: sha },
          { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'CRITICAL', stated: { severity: 'Critical', blocks: 'yes' }, raw: '**Description:** Auth bypass. | Severity: Critical | Blocks: yes', output_sha256: sha },
        ],
      ],
    ] as Array<[string, string, string, (sha: string) => MergedLine[]]>) {
      const { dir, ledger, merged } = mkPassDir('p-legacy-block');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = wrapNativeReply(body, verdictLine);
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows = legacyRowsOf(sha);
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: rows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir, m => (m.summary_candidate ? { id: m.id, severity: 'Low', reason: 'split header' } : { id: m.id, severity: m.label }));
      expect([name, verify(ledger).clean]).toEqual([name, true]);
      expect([name, ledgerBlockers(ledger).length >= 1]).toEqual([name, true]);
    }

    // 6. Fail-closed: folding a genuine CRITICAL blocker via duplicate_of onto a ghosted legacy split row preserves the blocker in both judged.jsonl orderings
    for (const [name, dupFirst] of [['target-first judged.jsonl', false], ['dup-first judged.jsonl', true]] as Array<[string, boolean]>) {
      const { dir, ledger, merged } = mkPassDir('p-dup-ghost');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      renderAndSend(ledger, dir, 'specialist/security', 'specialist');
      const natRaw = wrapNativeReply([
        '- **Classification:** FIXABLE',
        '- **Fix:** Trim key.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n'));
      const secRaw = [
        `REVIEWED_TREE: ${TREE_A}`,
        'REVIEW_VERDICT: blocking=1 at=a.ts:10',
        '',
        '{"severity":"CRITICAL","path":"a.ts","line":10,"category":"security","summary":"SQL injection"}',
      ].join('\n');
      const natOut = path.join(dir, 'out/nat.txt');
      const secOut = path.join(dir, 'out/sec.txt');
      fs.writeFileSync(natOut, natRaw);
      fs.writeFileSync(secOut, secRaw);
      const natSha = promptHash(natRaw);
      const secSha = promptHash(secRaw);
      const rows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', raw: '- **Classification:** FIXABLE', output_sha256: natSha },
        { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '- **Fix:** Trim key. | - Severity: Low | - Blocks: no', output_sha256: natSha },
        { id: 'specialist/security#1', reader: 'specialist/security', label: 'CRITICAL', raw: '{"severity":"CRITICAL","path":"a.ts","line":10,"category":"security","summary":"SQL injection"}', output_sha256: secSha },
      ];
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, { event: 'output', reader: 'adversarial-native', sha256: natSha, file: path.resolve(natOut), merged: path.resolve(merged), ids: ['adversarial-native#1', 'adversarial-native#2'], review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
      appendEvent(ledger, { event: 'output', reader: 'specialist/security', sha256: secSha, file: path.resolve(secOut), merged: path.resolve(merged), ids: ['specialist/security#1'], review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
      const judgedFile = path.join(dir, 'judged.jsonl');
      const jRows: JudgedLine[] = dupFirst
        ? [
          { id: 'specialist/security#1', severity: 'CRITICAL', duplicate_of: 'adversarial-native#1' },
          { id: 'adversarial-native#1', severity: 'CRITICAL' },
          { id: 'adversarial-native#2', severity: 'Low' },
        ]
        : [
          { id: 'adversarial-native#1', severity: 'CRITICAL' },
          { id: 'adversarial-native#2', severity: 'Low' },
          { id: 'specialist/security#1', severity: 'CRITICAL', duplicate_of: 'adversarial-native#1' },
        ];
      fs.writeFileSync(judgedFile, jRows.map(r => JSON.stringify(r) + '\n').join(''));
      expect([name, recordJudgment(ledger, rows, jRows, judgedFile, merged).ok]).toEqual([name, true]);
      expect([name, verify(ledger).clean]).toEqual([name, true]);
      expect([name, ledgerBlockers(ledger)]).toEqual([name, [{ id: 'adversarial-native#1', locus: 'a.ts:10' }]]);
    }
  });

  test('preserves main parity on prose/detail continuations, markdown links, partial anchoring, label headings, post-field adjacency, and null-proto bucket', () => {
    // 1. Plain prose, - detail bullets, and unbolded non-bucket keys under Classification: FIXABLE stay 1 Low row and verify pre-PR ledgers clean
    for (const [name, body, legacyRaw] of [
      [
        'plain prose sentence',
        ['**Classification:** FIXABLE', 'Missing null guard.', 'Severity: Low', 'Blocks: no'].join('\n'),
        '**Classification:** FIXABLE | Severity: Low | Blocks: no',
      ],
      [
        'unlabelled - detail bullet',
        ['**Classification:** FIXABLE', '- Missing null guard.', 'Severity: Low', 'Blocks: no'].join('\n'),
        '**Classification:** FIXABLE | - Missing null guard. | Severity: Low | Blocks: no',
      ],
      [
        'unbolded non-bucket key',
        ['Classification: FIXABLE', 'Root cause: stale cache', 'Severity: Low', 'Blocks: no'].join('\n'),
        'Classification: FIXABLE | Severity: Low | Blocks: no',
      ],
    ] as Array<[string, string, string]>) {
      const raw = wrapNativeReply(body);
      const parsed = parseReply('adversarial-native', raw, true, true);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [['Low', true]]]);
      expect([name, parsed.verdict]).toEqual([name, { state: 'valid', parsed: 0, declared: 0, agrees: true }]);

      const { dir, ledger, merged } = mkPassDir('p-main-parity');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: legacyRaw, output_sha256: sha },
      ];
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: rows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);
      expect([name, verify(ledger).clean]).toEqual([name, true]);
      expect([name, ledgerBlockers(ledger)]).toEqual([name, []]);
    }

    // 2. Single Markdown file link, wrapped continuation prose, and empty Location: group cleanly without false split
    for (const [name, body] of [
      [
        'single Markdown file link [file:line](dir/file:line)',
        ['**Classification:** FIXABLE', '**Location:** [review-ledger.ts:488](lib/review-ledger.ts:488)', '**Description:** Minor wording.', 'Severity: Low', 'Blocks: no'].join('\n'),
      ],
      [
        'wrapped continuation line after Description',
        ['**Classification:** FIXABLE', '**Location:** lib/foo.ts:10', '**Description:** Missing guard on', 'the fallback path.', 'Severity: Low', 'Blocks: no'].join('\n'),
      ],
      [
        'empty unbolded Location: header',
        ['**Classification:** FIXABLE', 'Location:', 'Severity: Low', 'Blocks: no'].join('\n'),
      ],
    ] as Array<[string, string]>) {
      const parsed = parseReply('adversarial-native', wrapNativeReply(body), true, true);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [['Low', true]]]);
      expect([name, parsed.verdict]).toEqual([name, { state: 'valid', parsed: 0, declared: 0, agrees: true }]);
    }

    // Mismatched two-file Markdown link [src/a.ts:10](src/b.ts:20) still splits fail-closed
    const badMdLink = wrapNativeReply([
      '**Classification:** FIXABLE',
      '**Location:** [src/a.ts:10](src/b.ts:20)',
      'Severity: Low',
      'Blocks: no',
    ].join('\n'));
    expect(parseReply('adversarial-native', badMdLink, true, true).findings[0]!.label).toBe('CRITICAL');

    // 3. Partial standalone split (second path in Evidence or bold non-bucket key) stays dismissible summary: true under blocking=0 and verifies pre-PR dismissed ledgers clean
    for (const [name, body, legacyRow2] of [
      [
        'second path in Evidence',
        ['**Classification:** FIXABLE', '**Location:** lib/review-ledger.ts:488', '**Evidence:** Compare with bin/gstack-review-dispatch:1243', 'Severity: Low', 'Blocks: no'].join('\n'),
        '**Evidence:** Compare with bin/gstack-review-dispatch:1243 | Severity: Low | Blocks: no',
      ],
      [
        'bold non-bucket Root cause key',
        ['**Classification:** FIXABLE', '**Location:** lib/review-ledger.ts:488', '**Root cause:** Duplicated guard', 'Severity: Low', 'Blocks: no'].join('\n'),
        '**Root cause:** Duplicated guard | Severity: Low | Blocks: no',
      ],
    ] as Array<[string, string, string]>) {
      const raw = wrapNativeReply(body);
      const parsed = parseReply('adversarial-native', raw, true, true);
      expect([name, parsed.findings[0]!.label, parsed.findings[0]!.summary]).toEqual([name, 'CRITICAL', true]);

      const { dir, ledger, merged } = mkPassDir('p-dismissed');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
        { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: legacyRow2, output_sha256: sha },
      ];
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: rows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir, m => (m.summary_candidate ? { id: m.id, severity: 'Low', reason: 'split header' } : { id: m.id, severity: m.label }));
      expect([name, verify(ledger).clean]).toEqual([name, true]);
      expect([name, ledgerBlockers(ledger)]).toEqual([name, []]);
    }

    // 4. Standalone findings under LABEL_HEADING (## Low) group cleanly (both bold and unbolded, including Location-first)
    for (const [name, body] of [
      ['unbolded under ## Low', ['## Low', '', 'Classification: FIXABLE', 'Location: src/a.ts:10', 'Description: Minor typo', 'Severity: Low', 'Blocks: no'].join('\n')],
      ['Location-first bold under ## Low', ['## Low', '', '**Location:** lib/foo.ts:10', '**Classification:** FIXABLE', '**Description:** Minor nit', 'Severity: Low', 'Blocks: no'].join('\n')],
    ] as Array<[string, string]>) {
      const parsed = parseReply('adversarial-native', wrapNativeReply(body), true, true);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [['Low', true]]]);
      expect([name, parsed.verdict]).toEqual([name, { state: 'valid', parsed: 0, declared: 0, agrees: true }]);
    }

    // 5. Post-field trailing standalone attribute on Finding 1 does not poison Finding 2's standaloneLocus
    const adjacentTrailing = wrapNativeReply([
      '**Classification:** FIXABLE',
      '**Location:** a.ts:10',
      'Severity: Low',
      'Blocks: no',
      '**Fix:** Add a guard at a.ts:10',
      '**Classification:** FIXABLE',
      '**Location:** b.ts:20',
      'Severity: Low',
      'Blocks: no',
    ].join('\n'));
    const adjParsed = parseReply('adversarial-native', adjacentTrailing, true, true);
    expect(adjParsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['Low', true], ['Low', true]]);
    expect(adjParsed.verdict).toEqual({ state: 'valid', parsed: 0, declared: 0, agrees: true });

    // 5b. Blank line after a fielded finding starts a fresh pre-Classification standalone context so a following Low finding never swallows an unblocked CRITICAL blocker
    const afterFieldedBlank = [
      '1. Typo in README.md:1',
      'Severity: Low',
      '',
      '**Location:** b.ts:20',
      '**Description:** Missing auth check in admin handler',
      '**Classification:** FIXABLE',
      '**Location:** c.ts:30',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');
    const blankParsed = parseReply('adversarial-native', afterFieldedBlank, true, false);
    expect(blankParsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['Low', false],
      ['CRITICAL', false],
      ['Low', true],
    ]);

    // 6. Constructor: line does not attach as a prototype-inherited bucket
    const ctorReply = wrapNativeReply([
      '**Classification:** FIXABLE',
      '**Location:** lib/a.ts:10',
      '**Constructor:** CRITICAL bypass in lib/a.ts:10',
      'Severity: Low',
      'Blocks: no',
    ].join('\n'));
    const ctorParsed = parseReply('adversarial-native', ctorReply, true, true);
    expect(ctorParsed.findings[0]!.label).toBe('CRITICAL');
    expect(statesNoBlocks(ctorParsed.findings[0]!.raw)).toBe(false);
  });

  test('structural ownership, Markdown-link locus, detail parity, fold invariants, and combinatorial no-loss matrix', () => {
    // 1. Contiguous fielded finding + Location-first Classification blocker + Low finding never drops the blocker
    const contiguousLocFirst = [
      '**Classification:** FIXABLE',
      '**Location:** src/a.ts:10',
      '**Description:** First minor note',
      '**Severity:** Low',
      '**Blocks:** no',
      '**Location:** src/b.ts:20',
      '**Classification:** FIXABLE',
      '**Description:** Auth bypass with no Severity or Blocks',
      '**Location:** src/c.ts:30',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');
    const contigParsed = parseReply('adversarial-native', contiguousLocFirst, true, false);
    expect(contigParsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['Low', true],
      ['CRITICAL', false],
      ['Low', true],
    ]);

    // Legacy pre-grouping ledger for the same contiguous layout preserves the blocker (never clean=true with 0 blockers)
    {
      const { dir, ledger, merged } = mkPassDir('p-contig-legacy');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = [`REVIEWED_TREE: ${TREE_A}`, contiguousLocFirst].join('\n') + '\n';
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', raw: '**Classification:** FIXABLE', output_sha256: sha },
        { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '**Description:** First minor note | **Severity:** Low | **Blocks:** no', output_sha256: sha },
        { id: 'adversarial-native#3', reader: 'adversarial-native', label: 'CRITICAL', raw: '**Classification:** FIXABLE', output_sha256: sha },
        { id: 'adversarial-native#4', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '**Location:** src/c.ts:30 | **Severity:** Low | **Blocks:** no', output_sha256: sha },
      ];
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: rows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);
      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger).map(b => b.id)).toEqual(['adversarial-native#3']);
    }

    // 2. Markdown-link locus normalization holds consistently across lineLocus(), verdict at=, ledgerBlockers(), and legacy verify()
    {
      const mdBody = [
        '**Classification:** FIXABLE',
        '**Location:** [auth.ts:42](src/auth.ts:42)',
        '**Description:** Missing token check in src/auth.ts:42',
        '**Severity:** High',
        '**Blocks:** yes',
      ].join('\n');
      const rawNew = [`REVIEWED_TREE: ${TREE_A}`, 'REVIEW_VERDICT: blocking=1 at=src/auth.ts:42', '', mdBody].join('\n') + '\n';
      const parsedNew = parseReply('adversarial-native', rawNew, true, true);
      expect(parsedNew.findings).toHaveLength(1);
      expect(parsedNew.verdict).toEqual({ state: 'valid', parsed: 1, declared: 1, agrees: true });

      const { dir, ledger, merged } = mkPassDir('p-mdlink-new');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, rawNew);
      collect(ledger, 'adversarial-native', rawNew, merged, outFile);
      expect(ledgerBlockers(ledger)).toEqual([{ id: 'adversarial-native#1', locus: 'src/auth.ts:42' }]);

      // Legacy pre-grouping ledger with the same blocking Markdown-link finding verifies clean
      const leg = mkPassDir('p-mdlink-leg');
      renderAndSend(leg.ledger, leg.dir, 'adversarial-native', 'adversarial-native');
      const rawLeg = [`REVIEWED_TREE: ${TREE_A}`, mdBody].join('\n') + '\n';
      const legOut = path.join(leg.dir, 'out/nat.txt');
      fs.writeFileSync(legOut, rawLeg);
      const legSha = promptHash(rawLeg);
      const legRows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', raw: '**Classification:** FIXABLE', output_sha256: legSha },
        { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'CRITICAL', stated: { severity: 'High', blocks: 'yes' }, raw: '**Description:** Missing token check in src/auth.ts:42 | **Severity:** High | **Blocks:** yes', output_sha256: legSha },
      ];
      fs.writeFileSync(leg.merged, legRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(leg.ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: legSha,
        file: path.resolve(legOut),
        merged: path.resolve(leg.merged),
        ids: legRows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(leg.ledger, leg.merged, leg.dir);
      expect(verify(leg.ledger).clean).toBe(true);
      expect(ledgerBlockers(leg.ledger).map(b => b.locus)).toContain('src/auth.ts:42');
    }

    // 3. Pre-Classification attributes without post-header standalone attachment preserve detail-bullet parity and legacy verify()
    for (const [name, preLine] of [
      ['locus-free pre-Classification Description', '**Description:** Minor style issue'],
      ['locus-bearing pre-Classification Location', '**Location:** src/auth.ts:10'],
    ] as Array<[string, string]>) {
      const body = [
        preLine,
        '**Classification:** FIXABLE',
        '- Applies to the helper only',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n');
      const parsed = parseReply('adversarial-native', body, true, false);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [['Low', true]]]);

      const { dir, ledger, merged } = mkPassDir('p-detail-parity');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = [`REVIEWED_TREE: ${TREE_A}`, body].join('\n') + '\n';
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows: MergedLine[] = [
        {
          id: 'adversarial-native#1',
          reader: 'adversarial-native',
          label: 'Low',
          stated: { severity: 'Low', blocks: 'no' },
          raw: '**Classification:** FIXABLE | - Applies to the helper only | **Severity:** Low | **Blocks:** no',
          output_sha256: sha,
        },
      ];
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: rows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);
      expect([name, verify(ledger).clean]).toEqual([name, true]);
      expect([name, ledgerBlockers(ledger)]).toEqual([name, []]);
    }

    // 4. ledgerBlockers() duplicate_of folding preserves real loci and never lets statedLowering drop a folded CRITICAL in either row ordering
    for (const order of ['dup-first', 'target-first'] as const) {
      // 4a. Pathless blocking finding folded into lead-added blocker keeps lead#1's reason locus
      const p1 = mkPassDir(`p-fold-lead-${order}`);
      renderAndSend(p1.ledger, p1.dir, 'red-team', 'red-team');
      const raw1 = `REVIEWED_TREE: ${TREE_A}\nCRITICAL: Auth bypass without file path\n`;
      const out1 = path.join(p1.dir, 'out/rt.txt');
      fs.writeFileSync(out1, raw1);
      const c1 = collect(p1.ledger, 'red-team', raw1, p1.merged, out1);
      const jDup: JudgedLine = { id: 'red-team#1', severity: 'CRITICAL', duplicate_of: 'lead#1', reason: 'Same issue' };
      const jLead: JudgedLine = { id: 'lead#1', severity: 'CRITICAL', reason: 'Auth bypass at src/auth.ts:42' };
      const judged1 = order === 'dup-first' ? [jDup, jLead] : [jLead, jDup];
      const jf1 = path.join(p1.dir, 'judged.jsonl');
      fs.writeFileSync(jf1, judged1.map(j => JSON.stringify(j) + '\n').join(''));
      expect(recordJudgment(p1.ledger, c1.lines, judged1, jf1, p1.merged).ok).toBe(true);
      expect([order, ledgerBlockers(p1.ledger)]).toEqual([order, [{ id: 'lead#1', locus: 'src/auth.ts:42' }]]);

      // 4b. Active CRITICAL folded into a ghosted Low (Blocks: no) split header stays blocking even when target appears later with a reason
      const p2 = mkPassDir(`p-fold-ghost-${order}`);
      renderAndSend(p2.ledger, p2.dir, 'adversarial-native', 'adversarial-native');
      const raw2 = [
        `REVIEWED_TREE: ${TREE_A}`,
        '**Classification:** FIXABLE',
        '**Location:** src/minor.ts:5',
        '**Severity:** Low',
        '**Blocks:** no',
        '',
        'CRITICAL: Real auth bypass in src/auth.ts:88',
      ].join('\n') + '\n';
      const out2 = path.join(p2.dir, 'out/nat.txt');
      fs.writeFileSync(out2, raw2);
      const sha2 = promptHash(raw2);
      const legRows2: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', raw: '**Classification:** FIXABLE', output_sha256: sha2 },
        { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '**Severity:** Low | **Blocks:** no', output_sha256: sha2 },
        { id: 'adversarial-native#3', reader: 'adversarial-native', label: 'CRITICAL', raw: 'CRITICAL: Real auth bypass in src/auth.ts:88', output_sha256: sha2 },
      ];
      fs.writeFileSync(p2.merged, legRows2.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(p2.ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha2,
        file: path.resolve(out2),
        merged: path.resolve(p2.merged),
        ids: legRows2.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      const jGhost: JudgedLine = { id: 'adversarial-native#1', severity: 'Low', reason: 'split header' };
      const jLow: JudgedLine = { id: 'adversarial-native#2', severity: 'Low', reason: 'minor' };
      const jCritFold: JudgedLine = { id: 'adversarial-native#3', severity: 'CRITICAL', duplicate_of: 'adversarial-native#1', reason: 'folded' };
      const judged2 = order === 'dup-first' ? [jCritFold, jGhost, jLow] : [jGhost, jLow, jCritFold];
      const jf2 = path.join(p2.dir, 'judged.jsonl');
      fs.writeFileSync(jf2, judged2.map(j => JSON.stringify(j) + '\n').join(''));
      // Directly verify ledgerBlockers with valid judge event even when judge lowers target with a reason
      appendEvent(p2.ledger, {
        event: 'judge',
        ok: true,
        judged: path.resolve(jf2),
        judged_sha256: promptHash(fs.readFileSync(jf2, 'utf8')),
        merged: path.resolve(p2.merged),
        merged_ids: legRows2.map(r => r.id),
      });
      expect([order, ledgerBlockers(p2.ledger).map(b => b.id)]).toEqual([order, ['adversarial-native#1']]);
    }

    // 5. Combinatorial no-loss matrix over {contiguous vs blank-line} x {F1 shape with/without locus} x {F2 pre-Classification lead}
    const f1Variants: Array<[string, string[]]> = [
      ['standalone-with-locus', ['**Classification:** FIXABLE', '**Location:** src/a.ts:10', '**Description:** First note', 'Severity: Low', 'Blocks: no']],
      ['standalone-no-locus', ['**Classification:** FIXABLE', '**Description:** First note', 'Severity: Low', 'Blocks: no']],
      ['numbered-with-locus', ['1. Minor typo in src/a.ts:10', 'Severity: Low']],
      ['numbered-no-locus', ['1. Minor style typo', 'Severity: Low']],
    ];
    const f2BlockerLeads: Array<[string, string[]]> = [
      ['bold-Location', ['**Location:** src/b.ts:20', '**Classification:** FIXABLE', '**Description:** Real blocker']],
      ['unbolded-bin-Location', ['Location: bin/gstack-tool:20', 'Classification: FIXABLE', 'Description: Real blocker']],
      ['Description-with-locus', ['**Description:** Real blocker in src/b.ts:20', '**Classification:** FIXABLE']],
      ['trailing-Fix-then-Location', ['**Fix:** Guard src/a.ts:10', '**Location:** src/b.ts:20', '**Classification:** FIXABLE', '**Description:** Real blocker']],
    ];
    const f3Low = ['**Location:** src/c.ts:30', '**Severity:** Low', '**Blocks:** no'];

    for (const sep of ['\n', '\n\n'] as const) {
      for (const [f1Name, f1Lines] of f1Variants) {
        for (const [f2Name, f2Lines] of f2BlockerLeads) {
          const text = f1Lines.join('\n') + sep + f2Lines.join('\n') + '\n' + f3Low.join('\n');
          const parsed = parseReply('adversarial-native', text, true, false);
          const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
          expect([sep === '\n' ? 'contiguous' : 'blank', f1Name, f2Name, blockers.length]).toEqual([
            sep === '\n' ? 'contiguous' : 'blank',
            f1Name,
            f2Name,
            1,
          ]);
        }

        // Trailing post-field Fix (+ Evidence) at F1's locus never poisons a following valid Classification-first Low finding
        const trailingText = [
          ...f1Lines,
          '**Fix:** Guard src/a.ts:10',
          '**Evidence:** Confirmed at src/a.ts:10',
        ].join('\n') + sep + [
          '**Classification:** FIXABLE',
          '**Location:** src/b.ts:20',
          '**Description:** Second minor note',
          'Severity: Low',
          'Blocks: no',
        ].join('\n');
        const trailingParsed = parseReply('adversarial-native', trailingText, true, false);
        const trailingBlockers = trailingParsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
        expect([sep === '\n' ? 'contiguous' : 'blank', f1Name, 'trailing-clean', trailingBlockers.length]).toEqual([
          sep === '\n' ? 'contiguous' : 'blank',
          f1Name,
          'trailing-clean',
          0,
        ]);
      }
    }
  });

  test('strict allowlist contiguity, absolute/URI Markdown-link loci, and mid-field parity', () => {
    // 1. Intervening non-attribute lines after standaloneAttached=true always close the open FIXABLE finding
    const fence = '```';
    const interveningLines: Array<[string, string[]]> = [
      ['horizontal rule ---', ['---', 'The comment mentions an old flag.']],
      ['horizontal rule ***', ['***', 'The comment mentions an old flag.']],
      ['blockquote >', ['> Quoted context from another file']],
      ['fenced code backticks', [fence + 'ts', 'const x = 1;', fence]],
      ['fenced code tildes', ['~~~', 'const x = 1;', '~~~']],
      ['indented line', ['  indented note from another block']],
      ['unbolded Note: key', ['Note: unrelated observation']],
      ['unbolded Scope: key', ['Scope: test harness only']],
      ['empty Note: key', ['Note:']],
      ['markdown table row', ['| col1 | col2 |']],
      ['markdown heading #', ['# Follow-up']],
      ['unbolded prose with path:line', ['lib/other.ts:20 typo.']],
      ['capitalized sentence after period', ['The comment mentions an old flag.']],
    ];
    for (const [name, mid] of interveningLines) {
      for (const [headerName, headerLines] of [
        ['Location + Description.', ['**Classification:** FIXABLE', '**Location:** lib/auth.ts:10', '**Description:** Missing auth check.']],
        ['Description without locus', ['**Classification:** FIXABLE', '**Description:** Missing auth check.']],
        ['Description without period', ['**Classification:** FIXABLE', '**Description:** Missing auth check']],
        ['Location only', ['**Classification:** FIXABLE', '**Location:** lib/auth.ts:10']],
      ] as Array<[string, string[]]>) {
        const text = [...headerLines, ...mid, '**Severity:** Low', '**Blocks:** no'].join('\n');
        const parsed = parseReply('adversarial-native', text, true, false);
        const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
        expect([name, headerName, blockers.length]).toEqual([name, headerName, 1]);
      }
    }

    // Genuine lowercase or inline-code wrapped prose continuation after Description without period still groups cleanly
    for (const [name, wrapLine] of [
      ['lowercase wrap', 'the fallback path.'],
      ['inline code wrap', '`authToken` is empty.'],
    ] as Array<[string, string]>) {
      const wrapped = wrapNativeReply([
        '**Classification:** FIXABLE',
        '**Location:** lib/foo.ts:10',
        '**Description:** Missing guard when',
        wrapLine,
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n'));
      const parsed = parseReply('adversarial-native', wrapped, true, true);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [['Low', true]]]);
      expect([name, parsed.verdict]).toEqual([name, { state: 'valid', parsed: 0, declared: 0, agrees: true }]);
    }

    // 2. Markdown links: repo-relative normalizes to target; absolute, URI, and parent targets preserve repo-relative label
    const linkForms: Array<[string, string, string]> = [
      ['repo-relative', '[auth.ts:10](lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['dot-relative', '[auth.ts:10](./lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['absolute checkout', '[lib/auth.ts:10](/workspace/gstack/lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['file URI', '[lib/auth.ts:10](file:///workspace/gstack/lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['https with :line', '[lib/auth.ts:10](https://github.com/o/r/blob/abc/lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['https with #L', '[lib/auth.ts:10](https://github.com/o/r/blob/abc/lib/auth.ts#L10)', 'lib/auth.ts:10'],
      ['parent-relative', '[lib/auth.ts:10](../other/lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['mid-path parent', '[lib/auth.ts:10](foo/../lib/auth.ts:10)', 'lib/auth.ts:10'],
    ];
    for (const [name, link, wantLocus] of linkForms) {
      const reply = [
        `REVIEWED_TREE: ${TREE_A}`,
        'REVIEW_VERDICT: blocking=2 at=lib/auth.ts:10,lib/other.ts:20',
        '',
        `- CRITICAL ${link}: auth bypass`,
      ].join('\n') + '\n';
      const parsed = parseReply('adversarial-native', reply, true, true);
      expect([name, parsed.findings.length, parsed.findings[1]?.synthetic, parsed.findings[1]?.raw.startsWith('lib/other.ts:20:')]).toEqual([
        name,
        2,
        true,
        true,
      ]);

      const { dir, ledger, merged } = mkPassDir('p-link-verdict');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, reply);
      collect(ledger, 'adversarial-native', reply, merged, outFile);
      expect([name, ledgerBlockers(ledger).map(b => b.locus)]).toEqual([name, [wantLocus, 'lib/other.ts:20']]);

      const standaloneLink = wrapNativeReply([
        '**Classification:** FIXABLE',
        `**Location:** ${link}`,
        `**Evidence:** ${wantLocus} skips token verification`,
        'Severity: Low',
        'Blocks: no',
      ].join('\n'));
      const stParsed = parseReply('adversarial-native', standaloneLink, true, true);
      expect([name, stParsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [['Low', true]]]);
      expect([name, stParsed.verdict]).toEqual([name, { state: 'valid', parsed: 0, declared: 0, agrees: true }]);
    }

    // Legacy pre-grouping ledger with absolute link + REVIEW_VERDICT blocking=2 verifies clean
    {
      const { dir, ledger, merged } = mkPassDir('p-abslink-legacy');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = [
        `REVIEWED_TREE: ${TREE_A}`,
        'REVIEW_VERDICT: blocking=2 at=lib/auth.ts:10,lib/other.ts:20',
        '',
        '- CRITICAL [lib/auth.ts:10](/workspace/gstack/lib/auth.ts:10): auth bypass',
      ].join('\n') + '\n';
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', raw: '- CRITICAL [lib/auth.ts:10](/workspace/gstack/lib/auth.ts:10): auth bypass', output_sha256: sha },
        { id: 'adversarial-native#v1', reader: 'adversarial-native', label: 'CRITICAL', raw: 'lib/other.ts:20: REVIEW_VERDICT declared blocking=2, but collect parsed 1 blocking finding in this reply; this declared blocker names this location', output_sha256: sha },
      ];
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: rows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
        verdict: { state: 'valid', parsed: 1, declared: 2, agrees: false },
      });
      judgeAll(ledger, merged, dir);
      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger).map(b => b.locus)).toEqual(['lib/auth.ts:10', 'lib/other.ts:20']);
    }

    // Legacy pre-upgrade ledger with repo-relative basename link [auth.ts:42](src/auth.ts:42) + REVIEW_VERDICT blocking=2 verifies clean and catches tampering
    {
      const { dir, ledger, merged } = mkPassDir('p-rellink-synth-legacy');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = [
        `REVIEWED_TREE: ${TREE_A}`,
        'REVIEW_VERDICT: blocking=2 at=src/auth.ts:42,src/other.ts:20',
        '',
        '- CRITICAL [auth.ts:42](src/auth.ts:42): auth bypass',
      ].join('\n') + '\n';
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const rows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', raw: '- CRITICAL [auth.ts:42](src/auth.ts:42): auth bypass', output_sha256: sha },
        { id: 'adversarial-native#v1', reader: 'adversarial-native', label: 'CRITICAL', raw: 'src/auth.ts:42: REVIEW_VERDICT declared blocking=2, but collect parsed 1 blocking finding in this reply; this declared blocker names this location', output_sha256: sha },
      ];
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: rows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
        verdict: { state: 'valid', parsed: 1, declared: 2, agrees: false },
      });
      judgeAll(ledger, merged, dir);
      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger)).toHaveLength(2);

      // Tampering with the synthetic row locus still fails closed
      rows[1]!.raw = rows[1]!.raw.replace('src/auth.ts:42', 'src/forged.ts:99');
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      expect(verify(ledger).clean).toBe(false);
    }

    // 3. Non-standalone findings keep main parity when a locus-free Fix:/Description: sits between Severity: and Blocks:
    for (const [name, body, wantLabel, wantNoBlocks, wantLocus] of [
      [
        'numbered FIXABLE with Fix between Severity and Blocks: no',
        ['1. FIXABLE: stale cache key (lib/search.ts:10).', 'Severity: Low', 'Fix: trim input', 'Blocks: no'].join('\n'),
        'Low',
        true,
        null,
      ],
      [
        'bulleted High with Description between Severity and Blocks: yes',
        ['- High: missing check (lib/auth.ts:10).', 'Severity: High', 'Description: allows bypass', 'Blocks: yes'].join('\n'),
        'CRITICAL',
        false,
        'lib/auth.ts:10',
      ],
    ] as Array<[string, string, string, boolean, string | null]>) {
      const parsed = parseReply('adversarial-native', body, true, false);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [[wantLabel, wantNoBlocks]]]);

      const { dir, ledger, merged } = mkPassDir('p-midfield-leg');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = [`REVIEWED_TREE: ${TREE_A}`, body].join('\n') + '\n';
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const legRaw = parsed.findings[0]!.raw;
      const rows: MergedLine[] = [
        {
          id: 'adversarial-native#1',
          reader: 'adversarial-native',
          label: wantLabel,
          stated: stated(legRaw),
          raw: legRaw,
          output_sha256: sha,
        },
      ];
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: rows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);
      expect([name, verify(ledger).clean]).toEqual([name, true]);
      expect([name, ledgerBlockers(ledger).map(b => b.locus)]).toEqual([name, wantLocus ? [wantLocus] : []]);
    }
  });
});

describe('isolated block-level pre-pass invariants: unbounded starts, pre-Classification wraps, raw preservation, and combinatorial no-loss matrix', () => {
  test('unattached standalone header never stays armed across intervening non-attribute lines before a later bold finding', () => {
    const fence = '```';
    const intervening: Array<[string, string[]]> = [
      ['detail bullet', ['- detail']],
      ['prose naming another locus', ['Observed in lib/a.ts:10 during trace.']],
      ['horizontal rule ---', ['---']],
      ['horizontal rule ***', ['***']],
      ['blockquote', ['> Quoted note']],
      ['fenced code backticks', [fence + 'ts', 'const x = 1;', fence]],
      ['fenced code tildes', ['~~~', 'const x = 1;', '~~~']],
      ['indented line', ['  indented detail line']],
      ['unbolded Note:', ['Note: unrelated context']],
      ['unbolded Scope:', ['Scope: tests only']],
      ['markdown table row', ['| col1 | col2 |']],
      ['markdown heading', ['# Follow-up']],
      ['capitalized sentence', ['This explains the prior note.']],
    ];

    for (const [name, mid] of intervening) {
      const body = [
        '**Classification:** FIXABLE',
        ...mid,
        '**Location:** lib/b.ts:20',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n');
      const parsed = parseReply('adversarial-native', body, true, false);
      const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
      expect([name, blockers.length]).toEqual([name, 1]);

      // Legacy pre-grouping ledger preserves the CRITICAL blocker and never reports 0 blockers
      const { dir, ledger, merged } = mkPassDir('p-unattached-intervene');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = [`REVIEWED_TREE: ${TREE_A}`, body].join('\n') + '\n';
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const collected = parseReply('adversarial-native', raw, true, false).findings;
      const rows: MergedLine[] = collected.map((f, idx) => ({
        id: `adversarial-native#${idx + 1}`,
        reader: 'adversarial-native',
        label: f.label,
        ...(stated(f.raw) ? { stated: stated(f.raw) } : {}),
        raw: f.raw,
        output_sha256: sha,
      }));
      fs.writeFileSync(merged, rows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: rows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);
      expect([name, verify(ledger).clean]).toEqual([name, true]);
      expect([name, ledgerBlockers(ledger).length >= 1]).toEqual([name, true]);
    }
  });

  test('pre-Classification wrapped prose and non-canonical attributes never leak into a trailing Low/Blocks:no finding', () => {
    // 1. Wrapped pre-Classification Description + distinct-locus Low/Blocks:no preserves CRITICAL (both bold and unbolded trailing Location)
    for (const [name, tail] of [
      ['bold trailing Location', ['**Location:** lib/b.ts:20', '**Severity:** Low', '**Blocks:** no']],
      ['unbolded trailing Location', ['Location: lib/b.ts:20', 'Severity: Low', 'Blocks: no']],
    ] as Array<[string, string[]]>) {
      const body = [
        '**Location:** lib/a.ts:10',
        '**Description:** Missing check when',
        'the fallback runs.',
        '**Classification:** FIXABLE',
        ...tail,
      ].join('\n');
      const parsed = parseReply('adversarial-native', body, true, false);
      const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
      expect([name, blockers.length]).toEqual([name, 1]);
      expect([name, blockers[0]!.raw]).toEqual([
        name,
        '**Location:** lib/a.ts:10 | **Description:** Missing check when | the fallback runs. | **Classification:** FIXABLE',
      ]);
    }

    // 2. Non-canonical attribute (bold or unbolded) between pre-Classification Location and Classification fails closed as CRITICAL
    for (const [name, nonCanon] of [
      ['bold **Root cause:**', '**Root cause:** Stale cache entry'],
      ['unbolded Root cause:', 'Root cause: Stale cache entry'],
      ['bold **Note:**', '**Note:** Observed on cold start'],
      ['unbolded Scope:', 'Scope: cache helper only'],
    ] as Array<[string, string]>) {
      const body = [
        '**Location:** lib/a.ts:10',
        nonCanon,
        '**Classification:** FIXABLE',
        '**Location:** lib/b.ts:20',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n');
      const parsed = parseReply('adversarial-native', body, true, false);
      const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
      expect([name, blockers.length]).toEqual([name, 1]);
    }

    // 3. Valid pre-Classification wrapped Description followed by matching Fix + Severity: Low + Blocks: no groups cleanly and preserves wrapped text in .raw
    const validPreWrap = wrapNativeReply([
      '**Location:** lib/a.ts:10',
      '**Description:** Missing check when',
      'the fallback runs.',
      '**Classification:** FIXABLE',
      '**Fix:** Guard the fallback path.',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n'));
    const validParsed = parseReply('adversarial-native', validPreWrap, true, true);
    expect(validParsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['Low', true]]);
    expect(validParsed.findings[0]!.raw).toContain('the fallback runs.');
    expect(validParsed.verdict).toEqual({ state: 'valid', parsed: 0, declared: 0, agrees: true });
  });

  test('wrapped continuation prose is preserved verbatim in .raw and verifies legacy pre-grouping ledgers clean', () => {
    const cases: Array<[string, string, (sha: string) => MergedLine[], string]> = [
      [
        'post-Classification wrapped Description',
        [
          '**Classification:** FIXABLE',
          '**Location:** lib/foo.ts:10',
          '**Description:** Missing guard when',
          'the fallback path.',
          '**Severity:** Low',
          '**Blocks:** no',
        ].join('\n'),
        (sha: string) => [
          { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
          { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: 'the fallback path. | **Severity:** Low | **Blocks:** no', output_sha256: sha },
        ],
        'the fallback path.',
      ],
      [
        'post-Classification inline-code wrapped Description',
        [
          '**Classification:** FIXABLE',
          '**Location:** lib/foo.ts:10',
          '**Description:** Missing guard when',
          '`authToken` is empty.',
          '**Severity:** Low',
          '**Blocks:** no',
        ].join('\n'),
        (sha: string) => [
          { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
          { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '`authToken` is empty. | **Severity:** Low | **Blocks:** no', output_sha256: sha },
        ],
        '`authToken` is empty.',
      ],
      [
        'pre-Classification wrapped Description',
        [
          '**Location:** lib/foo.ts:10',
          '**Description:** Missing guard when',
          'the fallback runs.',
          '**Classification:** FIXABLE',
          '**Fix:** Guard the fallback path.',
          '**Severity:** Low',
          '**Blocks:** no',
        ].join('\n'),
        (sha: string) => [
          { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
          { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '**Fix:** Guard the fallback path. | **Severity:** Low | **Blocks:** no', output_sha256: sha },
        ],
        'the fallback runs.',
      ],
    ];

    for (const [name, body, makeLegacyRows, wantSnippet] of cases) {
      const raw = wrapNativeReply(body);
      const parsed = parseReply('adversarial-native', raw, true, true);
      expect([name, parsed.findings.length, parsed.findings[0]!.label, statesNoBlocks(parsed.findings[0]!.raw)]).toEqual([
        name,
        1,
        'Low',
        true,
      ]);
      expect([name, parsed.findings[0]!.raw.includes(wantSnippet)]).toEqual([name, true]);

      const { dir, ledger, merged } = mkPassDir('p-wrap-legacy');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const legacyRows = makeLegacyRows(sha);
      fs.writeFileSync(merged, legacyRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: legacyRows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir, m => (m.summary_candidate
        ? { id: m.id, severity: 'Low', reason: 'split standalone header' }
        : { id: m.id, severity: m.label }));
      expect([name, verify(ledger).clean]).toEqual([name, true]);
      expect([name, ledgerBlockers(ledger)]).toEqual([name, []]);
    }
  });

  test('unbounded start counterexample (Location + - detail + Classification + trailing Low/Blocks:no) always preserves CRITICAL blocker', () => {
    const exactCounterexample = [
      '**Location:** lib/a.ts:10',
      '- detail',
      '**Classification:** FIXABLE',
      '**Location:** lib/b.ts:20',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');

    const parsed = parseReply('adversarial-native', exactCounterexample, true, false);
    expect(parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);

    const { dir, ledger, merged } = mkPassDir('p-unbounded-exact');
    renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
    const raw = [`REVIEWED_TREE: ${TREE_A}`, exactCounterexample].join('\n') + '\n';
    const outFile = path.join(dir, 'out/nat.txt');
    fs.writeFileSync(outFile, raw);
    const c = collect(ledger, 'adversarial-native', raw, merged, outFile);
    expect(c.lines.map(l => l.label)).toEqual(['CRITICAL', 'Low']);
    expect(ledgerBlockers(ledger)).toEqual([{ id: 'adversarial-native#1', locus: null }]);

    // Unbolded Location after pre-Classification Location + Classification + - detail also preserves CRITICAL
    const unboldedAfterDetail = [
      '**Location:** lib/a.ts:10',
      '**Classification:** FIXABLE',
      '- detail',
      'Location: lib/b.ts:20',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');
    const unboldedParsed = parseReply('adversarial-native', unboldedAfterDetail, true, false);
    expect(unboldedParsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw))).toHaveLength(1);

    // Pre-Classification labelled CRITICAL attribute before Classification: NIT never downgrades to Low
    const preCritNit = [
      '**Description:** CRITICAL auth bypass in src/a.ts:10',
      '**Classification:** NIT',
      '**Location:** src/a.ts:10',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');
    const preCritParsed = parseReply('adversarial-native', preCritNit, true, false);
    expect(preCritParsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw))).toHaveLength(1);

    // Unbolded Recommendation: line is treated as a clean-marker boundary and never folds a finding into a discarded Recommendation prefix
    const unboldedRec = [
      'Recommendation: Ship as-is.',
      'Classification: FIXABLE',
      'Location: src/a.ts:10',
      'Severity: Low, Blocks: no',
    ].join('\n');
    const recParsed = parseReply('adversarial-native', unboldedRec, true, false);
    expect(recParsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['Low', true]]);
  });

  test('folded FIXABLE blocks without :line locus never downgrade to rank-0 FIXABLE via quietSummary on new runs or legacy replay', () => {
    const body = [
      '**Classification:** FIXABLE',
      '**Location:** lib/session.ts',
      '**Description:** Missing lock means nothing blocks concurrent writes to the session store.',
    ].join('\n');
    const quietProseBlocker = wrapNativeReply(body, 'REVIEW_VERDICT: blocking=1');

    for (const fixableRaises of [true, false]) {
      const parsed = parseReply('adversarial-native', quietProseBlocker, fixableRaises, false);
      expect(parsed.findings).toHaveLength(1);
      expect(parsed.findings[0]!.label).toBe('CRITICAL');
      expect(statesNoBlocks(parsed.findings[0]!.raw)).toBe(false);
    }

    const { dir, ledger, merged } = mkPassDir('p1-quiet');
    renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
    const outFile = path.join(dir, 'out', 'adversarial-native.txt');
    fs.writeFileSync(outFile, quietProseBlocker);
    const collected = collect(ledger, 'adversarial-native', quietProseBlocker, merged, outFile);
    expect(collected.review).toBe(true);
    expect(collected.lines).toHaveLength(1);
    expect(collected.lines[0]!.label).toBe('CRITICAL');
    judgeAll(ledger, merged, dir);
    expect(verify(ledger).clean).toBe(true);
    expect(ledgerBlockers(ledger).map(b => b.id)).toEqual(['adversarial-native#1']);

    // Legacy ledger replay (recorded before attrs grouping) must preserve CRITICAL blocker and stay clean
    const legacy = mkPassDir('p1-quiet-legacy');
    renderAndSend(legacy.ledger, legacy.dir, 'adversarial-native', 'adversarial-native');
    const legacyOut = path.join(legacy.dir, 'out', 'adversarial-native.txt');
    fs.writeFileSync(legacyOut, quietProseBlocker);
    const outSha = promptHash(quietProseBlocker);
    const legacyRow: MergedLine = {
      id: 'adversarial-native#1',
      reader: 'adversarial-native',
      label: 'CRITICAL',
      raw: '**Classification:** FIXABLE',
      output_sha256: outSha,
    };
    fs.writeFileSync(legacy.merged, JSON.stringify(legacyRow) + '\n');
    appendEvent(legacy.ledger, {
      event: 'output',
      reader: 'adversarial-native',
      sha256: outSha,
      file: path.resolve(legacyOut),
      merged: path.resolve(legacy.merged),
      ids: [legacyRow.id],
      review: true,
      tree: TREE_A,
      reported_tree: TREE_A,
      tree_ok: true,
      verdict: { state: 'valid', parsed: 1, declared: 1, agrees: true },
    });
    judgeAll(legacy.ledger, legacy.merged, legacy.dir);
    expect(verify(legacy.ledger).clean).toBe(true);
    expect(ledgerBlockers(legacy.ledger).map(b => b.id)).toEqual(['adversarial-native#1']);

    // Explicit Severity: Low + Blocks: no on the same prose still collects cleanly as Low
    const explicitLow = [body, '**Severity:** Low', '**Blocks:** no'].join('\n');
    const lowParsed = parseReply('adversarial-native', explicitLow, true, false);
    expect(lowParsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['Low', true]]);

    // Standalone un-folded verdict prose still matches quietSummary
    const summaryLine = 'There are three low-severity findings, all FIXABLE, and none blocks.';
    const summaryParsed = parseReply('adversarial-native', summaryLine, true, false);
    expect(summaryParsed.findings.map(f => f.label)).toEqual(['FIXABLE']);
  });

  test('defers folding on bulleted/indented META, open numbered headings, unbolded list continuations, and labelled Blocks lines for parity and legacy verify', () => {
    const singleLowCases: Array<[string, string, string]> = [
      [
        'bulleted META after pre-class attr + Classification',
        ['**Location:** src/a.ts:10', '**Classification:** FIXABLE', '- **Severity:** Low', '- **Blocks:** no'].join('\n'),
        '**Classification:** FIXABLE | - **Severity:** Low | - **Blocks:** no',
      ],
      [
        'indented META after pre-class attr + Classification',
        ['**Location:** src/a.ts:10', '**Classification:** FIXABLE', '  **Severity:** Low', '  **Blocks:** no'].join('\n'),
        '**Classification:** FIXABLE | **Severity:** Low | **Blocks:** no',
      ],
      [
        'detail bullet + bulleted META after pre-class attr + Classification',
        ['**Location:** src/a.ts:10', '**Classification:** FIXABLE', '- minor formatting detail', '- **Severity:** Low', '- **Blocks:** no'].join('\n'),
        '**Classification:** FIXABLE | - minor formatting detail | - **Severity:** Low | - **Blocks:** no',
      ],
      [
        'indented continuation + indented META after pre-class attr + Classification',
        ['**Location:** src/a.ts:10', '**Classification:** FIXABLE', '  minor formatting detail', '  **Severity:** Low', '  **Blocks:** no'].join('\n'),
        '**Classification:** FIXABLE | **Severity:** Low | **Blocks:** no',
      ],
      [
        'labelled numbered heading followed by Location + Category: note + Severity + Blocks',
        ['### Finding 1 (FIXABLE): Minor note', '**Location:** src/a.ts:10', '**Category:** note', '**Severity:** Low', '**Blocks:** no'].join('\n'),
        '### Finding 1 (FIXABLE): Minor note | **Location:** src/a.ts:10 | **Category:** note | **Severity:** Low | **Blocks:** no',
      ],
      [
        'unfielded lead-labelled list item followed by unbolded Location + Classification: NOTE + Severity + Blocks',
        ['1. **FIXABLE**: Minor note', 'Location: src/a.ts:10', 'Classification: NOTE', 'Severity: Low', 'Blocks: no'].join('\n'),
        '1. **FIXABLE**: Minor note | Severity: Low | Blocks: no',
      ],
    ];

    for (const [name, body, legacyRaw] of singleLowCases) {
      const parsed = parseReply('adversarial-native', body, true, false);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [['Low', true]]]);

      // Legacy ledger replay verifies cleanly with 1 row (no 2/1 merged_count_differs mismatch)
      const pass = mkPassDir('p1-defer-legacy');
      renderAndSend(pass.ledger, pass.dir, 'adversarial-native', 'adversarial-native');
      const fullReply = wrapNativeReply(body, 'REVIEW_VERDICT: blocking=0');
      const outputFile = path.join(pass.dir, 'out', 'adversarial-native.txt');
      fs.writeFileSync(outputFile, fullReply);
      const outSha = promptHash(fullReply);
      const row: MergedLine = {
        id: 'adversarial-native#1',
        reader: 'adversarial-native',
        label: 'Low',
        stated: stated(legacyRaw),
        raw: legacyRaw,
        output_sha256: outSha,
      };
      fs.writeFileSync(pass.merged, JSON.stringify(row) + '\n');
      appendEvent(pass.ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: outSha,
        file: path.resolve(outputFile),
        merged: path.resolve(pass.merged),
        ids: [row.id],
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
        verdict: { state: 'valid', parsed: 0, declared: 0, agrees: true },
      });
      judgeAll(pass.ledger, pass.merged, pass.dir);
      expect([name, verify(pass.ledger).clean]).toEqual([name, true]);
    }

    // Labelled Blocks: line carrying explicit P0/CRITICAL severity must never be shadowed by Severity: Low
    const labelledBlocksWithLoc = [
      '**Classification:** INVESTIGATE',
      '**Location:** src/a.ts:10',
      '**Severity:** Low',
      '**Blocks:** conditional (P0 in prod)',
    ].join('\n');
    const parsedWithLoc = parseReply('adversarial-native', labelledBlocksWithLoc, true, false);
    expect(parsedWithLoc.findings.some(f => f.label === 'P0' && !statesNoBlocks(f.raw))).toBe(true);

    const labelledBlocksNoLoc = [
      '**Classification:** INVESTIGATE',
      '**Severity:** Low',
      '**Blocks:** conditional (P0 in prod)',
    ].join('\n');
    const parsedNoLoc = parseReply('adversarial-native', labelledBlocksNoLoc, true, false);
    expect(parsedNoLoc.findings.map(f => f.label)).toEqual(['P0']);

    // Bold standalone finding immediately after an unfielded numbered list item still groups cleanly as a separate finding
    const boldAfterList = [
      '1. **CRITICAL** src/a.ts:10 — First blocker',
      '**Classification:** FIXABLE',
      '**Location:** src/b.ts:20',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');
    const boldAfterListParsed = parseReply('adversarial-native', boldAfterList, true, false);
    expect(boldAfterListParsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['CRITICAL', false], ['Low', true]]);
  });

  test('preserves blank-line open heading/ALPH-93 ownership, unbolded META deferral, run-on prev protection, raw-identical ghost guard, CommonMark fences, and link boundary spacing', () => {
    const singleLowReplayCases: Array<[string, string, string]> = [
      [
        'blank line after hash numbered heading',
        ['### 1. FIXABLE: Missing validation', '', 'Classification: FIXABLE', 'Location: src/auth.ts:42', 'Severity: Low', 'Blocks: no'].join('\n'),
        '### 1. FIXABLE: Missing validation | Classification: FIXABLE | Location: src/auth.ts:42 | Severity: Low | Blocks: no',
      ],
      [
        'blank line after bold numbered heading',
        ['**1. FIXABLE: Missing validation**', '', '**Classification:** FIXABLE', '**Location:** src/auth.ts:42', '**Severity:** Low', '**Blocks:** no'].join('\n'),
        '**1. FIXABLE: Missing validation** | **Classification:** FIXABLE | **Location:** src/auth.ts:42 | **Severity:** Low | **Blocks:** no',
      ],
      [
        'blank line after Finding N heading',
        ['**Finding 1 (FIXABLE): Missing validation**', '', 'Classification: FIXABLE', 'Severity: Low', 'Blocks: no'].join('\n'),
        '**Finding 1 (FIXABLE): Missing validation** | Classification: FIXABLE | Severity: Low | Blocks: no',
      ],
      [
        'blank line after ALPH-93 nested item',
        ['1. **FIXABLE.** Missing validation', '  - nested detail', '', 'Classification: FIXABLE', 'Severity: Low', 'Blocks: no'].join('\n'),
        '1. **FIXABLE.** Missing validation | Classification: FIXABLE | Severity: Low | Blocks: no',
      ],
      [
        'unbolded Location followed by bulleted META',
        ['Classification: FIXABLE', 'Location: src/auth.ts:42', '- Severity: Low', '- Blocks: no'].join('\n'),
        'Classification: FIXABLE | - Severity: Low | - Blocks: no',
      ],
      [
        'unbolded Location followed by indented META',
        ['Classification: FIXABLE', 'Location: src/auth.ts:42', '  Severity: Low', '  Blocks: no'].join('\n'),
        'Classification: FIXABLE | Severity: Low | Blocks: no',
      ],
      [
        'unbolded Location followed by Root cause and META',
        ['Classification: FIXABLE', 'Location: src/auth.ts:42', 'Root cause: stale cache', 'Severity: Low', 'Blocks: no'].join('\n'),
        'Classification: FIXABLE | Severity: Low | Blocks: no',
      ],
      [
        'unbolded partial inMeta followed by bulleted Blocks: no',
        ['Classification: FIXABLE', 'Location: src/auth.ts:42', 'Severity: Low', '- Blocks: no'].join('\n'),
        'Classification: FIXABLE | Severity: Low | - Blocks: no',
      ],
      [
        'unbolded partial inMeta followed by Note and Blocks: no',
        ['Classification: FIXABLE', 'Severity: Low', 'Note: minor', 'Blocks: no'].join('\n'),
        'Classification: FIXABLE | Severity: Low | Blocks: no',
      ],
    ];

    for (const [name, body, legacyRaw] of singleLowReplayCases) {
      const parsed = parseReply('adversarial-native', body, true, false);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [['Low', true]]]);
      const pass = mkPassDir('p2-parity-legacy');
      renderAndSend(pass.ledger, pass.dir, 'adversarial-native', 'adversarial-native');
      const fullReply = wrapNativeReply(body, 'REVIEW_VERDICT: blocking=0');
      const outputFile = path.join(pass.dir, 'out', 'adversarial-native.txt');
      fs.writeFileSync(outputFile, fullReply);
      const outSha = promptHash(fullReply);
      const row: MergedLine = {
        id: 'adversarial-native#1',
        reader: 'adversarial-native',
        label: 'Low',
        stated: stated(legacyRaw),
        raw: legacyRaw,
        output_sha256: outSha,
      };
      fs.writeFileSync(pass.merged, JSON.stringify(row) + '\n');
      appendEvent(pass.ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: outSha,
        file: path.resolve(outputFile),
        merged: path.resolve(pass.merged),
        ids: [row.id],
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
        verdict: { state: 'valid', parsed: 0, declared: 0, agrees: true },
      });
      judgeAll(pass.ledger, pass.merged, pass.dir);
      expect([name, verify(pass.ledger).clean]).toEqual([name, true]);
    }

    // Run-on folded block preserves prev for GST-435 exception/run-on protection on the next line
    const runOnDenial = [
      '**Classification:** NIT',
      '**Location:** a.ts:1',
      '**Description:** nothing blocks, other than',
      'No CRITICAL issues found.',
    ].join('\n');
    expect(parseReply('red-team', runOnDenial, true, false).findings.map(f => f.label)).toEqual(['CRITICAL']);

    const runOnAdmin = [
      '**Classification:** NIT',
      '**Location:** a.ts:1',
      '**Description:** nothing blocks, other than',
      'No CRITICAL issues found. The admin route skips its auth check.',
    ].join('\n');
    expect(parseReply('red-team', runOnAdmin, true, false).findings.map(f => f.label)).toEqual(['CRITICAL']);

    // Blocks: yes (CRITICAL impact) stays folded into 1 CRITICAL finding with locus intact
    const blocksYesCrit = [
      '**Classification:** FIXABLE',
      '**Location:** src/auth.ts:42',
      '**Blocks:** yes (CRITICAL impact)',
    ].join('\n');
    const yesCritParsed = parseReply('adversarial-native', blocksYesCrit, true, false);
    expect(yesCritParsed.findings).toHaveLength(1);
    expect(yesCritParsed.findings[0]!.label).toBe('CRITICAL');
    expect(yesCritParsed.findings[0]!.raw).toContain('src/auth.ts:42');

    // Fielded lead list item blocks unbolded Location: pre-attr from splitting the next standalone block
    const fieldedLead = [
      '- **FIXABLE:** Auth missing (Severity: Low)',
      'Location: src/auth.ts:42',
      'Classification: FIXABLE',
      'Location: src/other.ts:99',
      'Severity: Low',
      'Blocks: no',
    ].join('\n');
    expect(parseReply('adversarial-native', fieldedLead, true, false).findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);

    // CommonMark §4.5: inline triple-backtick code span at column 0 does not open a code fence
    const inlineTripleBacktick = [
      '```foo``` inline code span',
      '',
      '**Classification:** FIXABLE',
      '**Location:** src/a.ts:10',
      '**Severity:** Low',
      '**Blocks:** no',
      '```',
      'const x = 1;',
      '```',
    ].join('\n');
    expect(parseReply('adversarial-native', inlineTripleBacktick, true, false).findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['Low', true]]);

    // linePathLoci link normalization preserves word boundaries when Markdown links abut [\w.-]
    const fusedMdLink = [
      '**Classification:** FIXABLE',
      '**Location:** foo-[a.ts:10](src/a.ts:10)',
      '**Evidence:** Checked src/a.ts:10',
      '**Severity:** Low',
      '**Blocks:** no',
    ].join('\n');
    expect(parseReply('adversarial-native', fusedMdLink, true, false).findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['Low', true]]);

    // Unlabelled Classification: NIT followed by bare Blocks: no then Severity: CRITICAL keeps blocking CRITICAL
    const nitBlocksNoThenCrit = [
      '**Classification:** NIT',
      '**Blocks:** no',
      'Severity: CRITICAL',
    ].join('\n');
    const nitCritParsed = parseReply('adversarial-native', nitBlocksNoThenCrit, false, false);
    expect(nitCritParsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['CRITICAL', false]]);
  });

  test('combined Blocks+Severity closes both meta slots, raw-identical lowercase critical/p0 replay fails closed, SUGGESTION blocks preserve Location/labels, and openHeading/openItem keep parity across bullets and non-lead items', () => {
    // 1. Combined Blocks: no; Severity: Low closes both slots so a following Severity: CRITICAL stays blocking
    const combinedThenCrit = [
      'REVIEW_VERDICT: blocking=0',
      '**Classification:** FIXABLE',
      '**Location:** src/auth.ts:42',
      '**Blocks:** no; **Severity:** Low',
      '**Severity:** CRITICAL',
    ].join('\n');
    const combinedRes = parseReply('adversarial-native', combinedThenCrit, true, true);
    expect(combinedRes.verdict?.parsed).toBe(1);
    expect(combinedRes.verdict?.agrees).toBe(false);

    // 2. Legacy replay fails closed on raw-identical lowercase critical/p0 blocker downgrades
    for (const [label, bodyLine] of [
      ['critical', '| Severity: critical | Severity Low |'],
      ['p0', 'Severity: p0 | **Severity** Low'],
    ] as Array<[string, string]>) {
      const pass = mkPassDir('p3-lower-crit');
      renderAndSend(pass.ledger, pass.dir, 'outside-voice', 'outside-voice');
      const fullReply = wrapNativeReply(bodyLine, 'REVIEW_VERDICT: blocking=1');
      const outFile = path.join(pass.dir, 'out', 'outside-voice.txt');
      fs.writeFileSync(outFile, fullReply);
      const sha = promptHash(fullReply);
      const row: MergedLine = {
        id: 'outside-voice#1',
        reader: 'outside-voice',
        label,
        stated: stated(bodyLine),
        raw: bodyLine,
        output_sha256: sha,
      };
      fs.writeFileSync(pass.merged, JSON.stringify(row) + '\n');
      appendEvent(pass.ledger, {
        event: 'output',
        reader: 'outside-voice',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(pass.merged),
        ids: [row.id],
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
        verdict: { state: 'valid', parsed: 1, declared: 1, agrees: true },
      });
      judgeAll(pass.ledger, pass.merged, pass.dir);
      expect([label, verify(pass.ledger).clean]).toEqual([label, false]);
      expect([label, ledgerBlockers(pass.ledger).map(b => b.id)]).toEqual([label, ['outside-voice#1']]);
    }

    // 3. Bold SUGGESTION block with Blocks: no before Severity keeps Location, and labelled Description absorbs Blocks: no
    const boldSuggestion = [
      '**Classification:** SUGGESTION',
      '**Location:** src/auth.ts:42',
      '**Blocks:** no',
      '**Severity:** Low',
    ].join('\n');
    const sugParsed = parseReply('adversarial-native', boldSuggestion, true, false);
    expect(sugParsed.findings).toHaveLength(1);
    expect(sugParsed.findings[0]!.label).toBe('Low');
    expect(sugParsed.findings[0]!.raw).toContain('src/auth.ts:42');

    const sugCritDesc = [
      'REVIEW_VERDICT: blocking=0',
      '**Classification:** SUGGESTION',
      '**Location:** src/auth.ts:42',
      '**Description:** CRITICAL auth bypass',
      '**Blocks:** no',
    ].join('\n');
    const sugCritRes = parseReply('outside-voice', sugCritDesc, true, true);
    expect(sugCritRes.verdict?.parsed).toBe(0);
    expect(sugCritRes.verdict?.agrees).toBe(true);

    // 4. ALPH-93 non-lead numbered items and items after intro paragraphs preserve blank-line ownership
    for (const [name, body] of [
      [
        'non-lead FIXABLE numbered item after intro paragraph',
        ['Intro paragraph.', '1. Missing validation (FIXABLE)', '  - nested detail', '', 'Classification: FIXABLE', 'Severity: Low', 'Blocks: no'].join('\n'),
      ],
      [
        'lead FIXABLE numbered item directly after intro paragraph',
        ['Intro paragraph.', '1. **FIXABLE.** Missing validation', '  - nested detail', '', 'Classification: FIXABLE', 'Severity: Low', 'Blocks: no'].join('\n'),
      ],
    ] as Array<[string, string]>) {
      const parsed = parseReply('adversarial-native', body, true, false);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [['Low', true]]]);
    }

    // 5. openHeading stays open across unlabelled bullets and bold-only subheadings before a blank line
    for (const [name, mid] of [
      ['dash detail bullet', '- detail bullet'],
      ['numbered sub-step', '1. step one'],
      ['bold-only subheading', '**Impact:**'],
    ] as Array<[string, string]>) {
      const body = [
        '### 1. Missing check (FIXABLE)',
        mid,
        '',
        'Classification: FIXABLE',
        'Location: src/auth.ts:42',
        'Severity: Low',
        'Blocks: no',
      ].join('\n');
      const parsed = parseReply('adversarial-native', body, true, false);
      expect([name, parsed.findings.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([name, [['Low', true]]]);
    }
  });

  test('combinatorial no-loss fuzzer (448+ cases) across pre-header boundaries, intervening lines, and wrapped prose never drops a CRITICAL blocker', () => {
    const fence = '```';
    const prefixVariants: Array<[string, string[]]> = [
      ['none', []],
      ['pre-Location-a', ['**Location:** lib/a.ts:10']],
      ['pre-File-a', ['**File:** lib/a.ts:10']],
      ['pre-Location-and-Desc', ['**Location:** lib/a.ts:10', '**Description:** Missing auth check.']],
    ];
    const boundaryVariants: Array<[string, string[]]> = [
      ['dash-detail', ['- detail']],
      ['star-detail', ['* detail']],
      ['numbered-detail', ['1. detail item']],
      ['hr-dash', ['---']],
      ['hr-star', ['***']],
      ['blockquote', ['> quoted context']],
      ['code-fence-bt', [fence + 'ts', 'const k = 1;', fence]],
      ['code-fence-tilde', ['~~~', 'const k = 1;', '~~~']],
      ['indented', ['  indented continuation']],
      ['plain-Note', ['Note: unrelated remark']],
      ['plain-Scope', ['Scope: test fixture only']],
      ['bold-Root-cause', ['**Root cause:** Stale entry']],
      ['table-row', ['| a | b |']],
      ['plain-locus-prose', ['lib/a.ts:10 skips guard.']],
    ];
    const headerVariants: Array<[string, string[]]> = [
      ['header-only', ['**Classification:** FIXABLE']],
      ['header-with-loc', ['**Classification:** FIXABLE', '**Location:** lib/a.ts:10']],
      ['header-with-desc', ['**Classification:** FIXABLE', '**Description:** Auth check skipped.']],
      ['header-with-loc-desc', ['**Classification:** FIXABLE', '**Location:** lib/a.ts:10', '**Description:** Auth check skipped']],
    ];
    const trailingLowVariants: Array<[string, string[]]> = [
      ['bold-loc-low', ['**Location:** lib/b.ts:20', '**Severity:** Low', '**Blocks:** no']],
      ['bold-low-only', ['**Severity:** Low', '**Blocks:** no']],
    ];

    let totalCases = 0;
    for (const [pName, pre] of prefixVariants) {
      for (const [bName, boundary] of boundaryVariants) {
        // Family 1: prefix -> boundary -> Classification -> bold Location b.ts:20 -> Low/Blocks:no (4 x 14 = 56 cases)
        {
          totalCases++;
          const body = [...pre, ...boundary, '**Classification:** FIXABLE', '**Location:** lib/b.ts:20', '**Severity:** Low', '**Blocks:** no'].join('\n');
          const parsed = parseReply('adversarial-native', body, true, false);
          const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
          expect([pName, bName, 'unbounded-start', blockers.length]).toEqual([pName, bName, 'unbounded-start', 1]);
        }

        // Family 2: Classification (+ optional attrs) -> boundary -> trailing Low (14 x 4 x 2 = 112 cases, when pre is empty)
        if (pre.length === 0) {
          for (const [hName, hdr] of headerVariants) {
            for (const [tName, tail] of trailingLowVariants) {
              // Skip the intentional origin/main parity case: bare Classification + - detail + Severity: Low (no Location in between)
              if (hName === 'header-only' && tName === 'bold-low-only'
                && (bName === 'dash-detail' || bName === 'star-detail' || bName === 'plain-Note' || bName === 'plain-Scope'
                  || bName === 'hr-dash' || bName === 'hr-star' || bName === 'blockquote'
                  || bName === 'code-fence-bt' || bName === 'code-fence-tilde' || bName === 'indented'
                  || bName === 'table-row' || bName === 'plain-locus-prose' || bName === 'numbered-detail')) {
                continue;
              }
              totalCases++;
              const body = [...hdr, ...boundary, ...tail].join('\n');
              const parsed = parseReply('adversarial-native', body, true, false);
              const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
              expect([hName, bName, tName, blockers.length]).toEqual([hName, bName, tName, 1]);
            }
          }
        }
      }
    }

    // Family 3: Contiguous/blank x 4 F1 x 4 F2 x 2 wrap states x 2 bold/unbolded F3 (2 x 4 x 4 x 2 x 2 = 128 cases)
    const f1Shapes: Array<[string, string[]]> = [
      ['standalone-loc', ['**Classification:** FIXABLE', '**Location:** src/a.ts:10', '**Description:** First note', 'Severity: Low', 'Blocks: no']],
      ['standalone-noloc', ['**Classification:** FIXABLE', '**Description:** First note', 'Severity: Low', 'Blocks: no']],
      ['numbered-loc', ['1. Minor typo in src/a.ts:10', 'Severity: Low']],
      ['numbered-noloc', ['1. Minor style typo', 'Severity: Low']],
    ];
    const f2Shapes: Array<[string, string[], string[]]> = [
      ['loc-class-desc', ['**Location:** src/b.ts:20', '**Classification:** FIXABLE', '**Description:** Blocker when'], ['the check skips.']],
      ['desc-wrap-class', ['**Location:** src/b.ts:20', '**Description:** Blocker when'], ['the check skips.', '**Classification:** FIXABLE']],
      ['class-loc-desc', ['**Classification:** FIXABLE', '**Location:** src/b.ts:20', '**Description:** Blocker when'], ['the check skips.']],
      ['bin-loc-class', ['Location: bin/tool:20', 'Classification: FIXABLE', 'Description: Blocker when'], ['the check skips.']],
    ];
    const f3Shapes: Array<[string, string[]]> = [
      ['bold-f3', ['**Location:** src/c.ts:30', '**Severity:** Low', '**Blocks:** no']],
      ['plain-f3', ['Location: src/c.ts:30', 'Severity: Low', 'Blocks: no']],
    ];
    for (const sep of ['\n', '\n\n'] as const) {
      for (const [f1Name, f1] of f1Shapes) {
        for (const [f2Name, f2Head, f2Wrap] of f2Shapes) {
          for (const useWrap of [false, true]) {
            const f2 = useWrap ? [...f2Head, ...f2Wrap] : (f2Name === 'desc-wrap-class' ? [...f2Head, '**Classification:** FIXABLE'] : f2Head);
            for (const [f3Name, f3] of f3Shapes) {
              totalCases++;
              const text = f1.join('\n') + sep + f2.join('\n') + '\n' + f3.join('\n');
              const parsed = parseReply('adversarial-native', text, true, false);
              const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
              expect([sep === '\n' ? 'contig' : 'blank', f1Name, f2Name, useWrap, f3Name, blockers.length]).toEqual([
                sep === '\n' ? 'contig' : 'blank',
                f1Name,
                f2Name,
                useWrap,
                f3Name,
                1,
              ]);
            }
          }
        }
      }
    }

    // Family 4: Non-repo Markdown link targets x repo-relative targets across all 4 canonical locus positions (8 x 4 = 32 cases)
    const linkPairs: Array<[string, string, string]> = [
      ['repo-rel', '[auth.ts:10](lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['dot-rel', '[auth.ts:10](./lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['abs', '[lib/auth.ts:10](/workspace/gstack/lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['file-uri', '[lib/auth.ts:10](file:///workspace/gstack/lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['https-colon', '[lib/auth.ts:10](https://github.com/o/r/blob/abc/lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['https-hashL', '[lib/auth.ts:10](https://github.com/o/r/blob/abc/lib/auth.ts#L10)', 'lib/auth.ts:10'],
      ['parent-rel', '[lib/auth.ts:10](../other/lib/auth.ts:10)', 'lib/auth.ts:10'],
      ['mid-parent', '[lib/auth.ts:10](foo/../lib/auth.ts:10)', 'lib/auth.ts:10'],
    ];
    for (const [lName, link, want] of linkPairs) {
      for (const mode of ['same-loc-clean', 'distinct-loc-blocks', 'pre-loc-clean', 'pre-loc-distinct-blocks'] as const) {
        totalCases++;
        const body = mode === 'same-loc-clean'
          ? ['**Classification:** FIXABLE', `**Location:** ${link}`, `**Evidence:** Checked ${want}`, '**Severity:** Low', '**Blocks:** no'].join('\n')
          : mode === 'distinct-loc-blocks'
            ? ['**Classification:** FIXABLE', `**Location:** ${link}`, '**Evidence:** Also lib/other.ts:20', '**Severity:** Low', '**Blocks:** no'].join('\n')
            : mode === 'pre-loc-clean'
              ? [`**Location:** ${link}`, '**Classification:** FIXABLE', `**Evidence:** Checked ${want}`, '**Severity:** Low', '**Blocks:** no'].join('\n')
              : [`**Location:** ${link}`, '**Classification:** FIXABLE', '**Location:** lib/other.ts:20', '**Severity:** Low', '**Blocks:** no'].join('\n');
        const parsed = parseReply('adversarial-native', body, true, false);
        const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
        const wantBlockers = mode.endsWith('-blocks') ? 1 : 0;
        expect([lName, mode, blockers.length]).toEqual([lName, mode, wantBlockers]);
      }
    }

    // Family 5: Duplicate-key rejection matrix (6 bucket pairs x 2 styles x 2 orders x 2 raises = 48 cases)
    const dupPairs: Array<[string, string, string]> = [
      ['loc-loc', '**Location:** lib/a.ts:10', '**Location:** lib/a.ts:10'],
      ['loc-file', '**Location:** lib/a.ts:10', '**File:** lib/a.ts:10'],
      ['desc-prob', '**Description:** Issue one.', '**Problem:** Issue two.'],
      ['fix-rec', '**Fix:** Patch one.', '**Recommendation:** Patch two.'],
      ['impact-impact', '**Impact:** High latency.', '**Impact:** Low impact.'],
      ['evidence-evidence', '**Evidence:** Trace A.', '**Evidence:** Trace B.'],
      ['plain-loc-loc', 'Location: lib/a.ts:10', 'Location: lib/a.ts:10'],
      ['plain-loc-file', 'Location: lib/a.ts:10', 'File: lib/a.ts:10'],
      ['plain-desc-prob', 'Description: Issue one.', 'Problem: Issue two.'],
      ['plain-impact-impact', 'Impact: High latency.', 'Impact: Low impact.'],
      ['plain-evidence-evidence', 'Evidence: Trace A.', 'Evidence: Trace B.'],
      ['plain-fix-fix', 'Fix: Patch one.', 'Fix: Patch two.'],
    ];
    for (const [dName, firstAttr, secondAttr] of dupPairs) {
      for (const order of ['both-after', 'split-across-class'] as const) {
        for (const raises of [true, false]) {
          totalCases++;
          const body = order === 'both-after'
            ? ['**Classification:** FIXABLE', firstAttr, secondAttr, '**Severity:** Low', '**Blocks:** no'].join('\n')
            : [firstAttr, '**Classification:** FIXABLE', secondAttr, '**Severity:** Low', '**Blocks:** no'].join('\n');
          const parsed = parseReply('adversarial-native', body, raises, false);
          const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
          expect([dName, order, raises, blockers.length >= 1]).toEqual([dName, order, raises, true]);
        }
      }
    }

    // Family 6: Wrapped-prose prefix rejection matrix (16 disallowed prefixes x 2 positions x 2 raises = 64 cases)
    const badWraps: Array<[string, string]> = [
      ['capitalized', 'The next finding starts here.'],
      ['indented-lower', '  indented lowercase continuation.'],
      ['colon-kv', 'note: lowercase key with colon'],
      ['colon-locus', 'continues at lib/b.ts:20'],
      ['colon-url', 'see https://example.com/a'],
      ['label-CRITICAL', 'triggers CRITICAL bypass'],
      ['label-High', 'triggers High risk'],
      ['label-FIXABLE', 'also marked FIXABLE'],
      ['meta-sev-lower', 'severity low'],
      ['meta-blocks-lower', 'blocks no'],
      ['meta-blocks-yes', 'blocks yes'],
      ['bullet-lower', '- lowercase bullet'],
      ['quote-lower', '> lowercase quote'],
      ['table-lower', '| lowercase | cell |'],
      ['fence-triple', fence + 'lowercase'],
      ['tilde-triple', '~~~lowercase'],
    ];
    for (const [wName, badLine] of badWraps) {
      for (const pos of ['pre-class', 'post-class'] as const) {
        for (const raises of [true, false]) {
          totalCases++;
          const body = pos === 'post-class'
            ? ['**Classification:** FIXABLE', '**Location:** lib/a.ts:10', '**Description:** Missing guard when', badLine, '**Severity:** Low', '**Blocks:** no'].join('\n')
            : ['**Location:** lib/a.ts:10', '**Description:** Missing guard when', badLine, '**Classification:** FIXABLE', '**Location:** lib/b.ts:20', '**Severity:** Low', '**Blocks:** no'].join('\n');
          const parsed = parseReply('adversarial-native', body, raises, false);
          const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
          expect([wName, pos, raises, blockers.length >= 1]).toEqual([wName, pos, raises, true]);
        }
      }
    }

    // Family 7: Multi-locus rejection matrix (2 distinct loci on one line x 4 fields x 2 positions x 2 raises = 32 cases)
    const multiLoci: Array<[string, string]> = [
      ['plain-two', 'src/a.ts:10 and src/b.ts:20'],
      ['md-mismatch', '[src/a.ts:10](src/b.ts:20)'],
      ['bin-two', 'bin/a:1 and bin/b:2'],
      ['md-plus-plain', '[a.ts:10](src/a.ts:10) vs src/b.ts:20'],
    ];
    for (const [mName, expr] of multiLoci) {
      for (const key of ['**Location:**', '**Description:**', '**Evidence:**', '**Fix:**']) {
        for (const pos of ['pre-class', 'post-class'] as const) {
          for (const raises of [true, false]) {
            totalCases++;
            const body = pos === 'post-class'
              ? ['**Classification:** FIXABLE', `${key} ${expr}`, '**Severity:** Low', '**Blocks:** no'].join('\n')
              : [`${key} ${expr}`, '**Classification:** FIXABLE', '**Location:** lib/c.ts:30', '**Severity:** Low', '**Blocks:** no'].join('\n');
            const parsed = parseReply('adversarial-native', body, raises, false);
            const blockers = parsed.findings.filter(f => f.label === 'CRITICAL' && !statesNoBlocks(f.raw));
            expect([mName, key, pos, raises, blockers.length >= 1]).toEqual([mName, key, pos, raises, true]);
          }
        }
      }
    }

    expect(totalCases).toBeGreaterThanOrEqual(448);
  });

  test('judge rejects protected/blocking duplicate_of folding onto non-blocking targets and ledgerBlockers preserves folded forcedBlockers in both row orderings', () => {
    // 1. judge() rejects folding a security CRITICAL or one_way HIGH onto a non-blocking target, and rejects downgrading a protected finding to non-blocking
    const secMerged: MergedLine[] = [
      { id: 'specialist/security#1', reader: 'specialist/security', label: 'CRITICAL', raw: '{"category":"security","severity":"CRITICAL","path":"src/auth.ts","line":10}', output_sha256: 's1' },
    ];
    const badFold = judge(secMerged, [
      { id: 'specialist/security#1', severity: 'CRITICAL', duplicate_of: 'lead#1' },
      { id: 'lead#1', severity: 'CRITICAL', reason: 'downgraded note', blocking: false, action: 'noted' } as unknown as JudgedLine,
    ]);
    expect(badFold.ok).toBe(false);
    expect(badFold.downgraded).toContain('specialist/security#1');

    const badSelfNote = judge([
      { id: 'specialist-batched#1', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"category":"security","severity":"CRITICAL"}', output_sha256: 's2' },
    ], [
      { id: 'specialist-batched#1', severity: 'CRITICAL', blocking: false, action: 'noted' } as unknown as JudgedLine,
    ]);
    expect(badSelfNote.ok).toBe(false);
    expect(badSelfNote.downgraded).toContain('specialist-batched#1');

    // Positive controls: honest CRITICAL->CRITICAL fold and reasoned INVESTIGATE->INFORMATIONAL rating pass
    const honestFold = judge(secMerged, [
      { id: 'specialist/security#1', severity: 'CRITICAL', duplicate_of: 'lead#1' },
      { id: 'lead#1', severity: 'CRITICAL', reason: 'consolidated auth blocker' },
    ]);
    expect(honestFold.ok).toBe(true);
    expect(honestFold.folded).toEqual(['specialist/security#1']);

    const ratedInvestigate = judge([
      { id: 'specialist/security#1', reader: 'specialist/security', label: 'INVESTIGATE', raw: '[INVESTIGATE] check token', output_sha256: 's3' },
    ], [
      { id: 'specialist/security#1', severity: 'INFORMATIONAL', reason: 'verified constant-time check' },
    ]);
    expect(ratedInvestigate.ok).toBe(true);
    expect(ratedInvestigate.promoted).toEqual(['specialist/security#1']);

    // 2. ledgerBlockers() snapshots forcedBlockers before folding so a CRITICAL security Blocks:no or one_way HIGH fold preserves the blocker in either order
    for (const order of ['dup-first', 'target-first'] as const) {
      const p = mkPassDir(`forced-fold-${order}`);
      const outPath = path.join(p.dir, 'sec.out');
      const outText = `REVIEWED_TREE: ${TREE_A}\n[CRITICAL] src/auth.ts:10 auth bypass. Blocks: no\n`;
      fs.writeFileSync(outPath, outText);
      const outSha = promptHash(outText);
      const mRows: MergedLine[] = [
        { id: 'specialist/security#1', reader: 'specialist/security', label: 'CRITICAL', stated: { severity: 'CRITICAL', blocks: 'no' }, raw: '[CRITICAL] src/auth.ts:10 auth bypass. Blocks: no', output_sha256: outSha },
        { id: 'specialist-batched#2', reader: 'specialist-batched', label: 'HIGH', raw: '{"one_way":true,"severity":"HIGH","path":"src/db.ts","line":20}', output_sha256: outSha },
      ];
      fs.writeFileSync(p.merged, mRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(p.ledger, {
        event: 'output', reader: 'specialist/security', sha256: outSha, file: path.resolve(outPath),
        merged: path.resolve(p.merged), ids: mRows.map(r => r.id), review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true,
      });
      const jDupSec: JudgedLine = { id: 'specialist/security#1', severity: 'CRITICAL', duplicate_of: 'lead#1', reason: 'merged' };
      const jTarget: JudgedLine = { id: 'lead#1', severity: 'CRITICAL', reason: 'src/auth.ts:10 consolidated' };
      const jOneWay: JudgedLine = { id: 'specialist-batched#2', severity: 'HIGH' };
      const judged = order === 'dup-first' ? [jDupSec, jTarget, jOneWay] : [jTarget, jOneWay, jDupSec];
      const jf = path.join(p.dir, 'judged.jsonl');
      fs.writeFileSync(jf, judged.map(j => JSON.stringify(j) + '\n').join(''));
      appendEvent(p.ledger, {
        event: 'judge', ok: true, judged: path.resolve(jf), judged_sha256: promptHash(fs.readFileSync(jf, 'utf8')),
        merged: path.resolve(p.merged), merged_ids: mRows.map(r => r.id),
      });
      const ids = ledgerBlockers(p.ledger).map(b => b.id).sort();
      expect([order, ids]).toEqual([order, ['lead#1', 'specialist-batched#2']]);
    }

    // 3. Unchanged {id, severity} judged rows pass judge() for below-CRITICAL protected/blocking/severity_tier rows while staying in ledgerBlockers();
    //    targeted INFORMATIONAL category:gate passes cleanly; folding security/gate onto logic/non-gate CRITICAL or explicit demotion is rejected
    const mixedMerged: MergedLine[] = [
      { id: 's#1', reader: 'specialist-batched', label: 'HIGH', raw: '{"one_way":true,"severity":"HIGH","path":"a.ts","line":1}', output_sha256: 'x' },
      { id: 's#2', reader: 'specialist-batched', label: 'HIGH', raw: '{"blocking":true,"severity":"HIGH","path":"b.ts","line":2}', output_sha256: 'x' },
      { id: 's#3', reader: 'specialist-batched', label: 'HIGH', raw: '{"severity":"HIGH","severity_tier":"CRITICAL","category":"logic","path":"c.ts","line":3}', output_sha256: 'x' },
      { id: 's#4', reader: 'specialist-batched', label: 'HIGH', raw: '{"severity":"HIGH","severity_tier":"BOGUS","category":"logic","path":"d.ts","line":4}', output_sha256: 'x' },
      { id: 'targeted#1', reader: 'targeted', label: 'INFORMATIONAL', raw: '{"severity":"INFORMATIONAL","category":"gate","specialist":"targeted","path":"e.ts","line":5}', output_sha256: 'x' },
    ];
    const unchangedJudged: JudgedLine[] = [
      { id: 's#1', severity: 'HIGH' }, { id: 's#2', severity: 'HIGH' }, { id: 's#3', severity: 'HIGH' },
      { id: 's#4', severity: 'HIGH' }, { id: 'targeted#1', severity: 'INFORMATIONAL' },
    ];
    expect(judge(mixedMerged, unchangedJudged).ok).toBe(true);
    const pMix = mkPassDir('unchanged-protected-and-tier');
    const mixOut = path.join(pMix.dir, 'mix.out');
    fs.writeFileSync(mixOut, 'REVIEWED_TREE: ' + TREE_A + '\nNO FINDINGS\n');
    const mixSha = promptHash(fs.readFileSync(mixOut, 'utf8'));
    const mixRows = mixedMerged.map(r => ({ ...r, output_sha256: mixSha }));
    fs.writeFileSync(pMix.merged, mixRows.map(r => JSON.stringify(r) + '\n').join(''));
    appendEvent(pMix.ledger, { event: 'output', reader: 'specialist-batched', sha256: mixSha, file: path.resolve(mixOut), merged: path.resolve(pMix.merged), ids: mixRows.map(r => r.id), review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
    const mixJf = path.join(pMix.dir, 'judged.jsonl');
    fs.writeFileSync(mixJf, unchangedJudged.map(j => JSON.stringify(j) + '\n').join(''));
    expect(recordJudgment(pMix.ledger, mixRows, unchangedJudged, mixJf, pMix.merged).ok).toBe(true);
    expect(ledgerBlockers(pMix.ledger).map(b => b.id).sort()).toEqual(['s#1', 's#2', 's#3', 's#4']);

    expect(judge([
      { id: 'sb#1', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"severity":"CRITICAL","category":"security","path":"src/auth.ts","line":10}', output_sha256: 's' },
      { id: 'sb#2', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"severity":"CRITICAL","category":"logic","path":"src/ui.ts","line":20}', output_sha256: 's' },
    ], [
      { id: 'sb#1', severity: 'CRITICAL', duplicate_of: 'sb#2' },
      { id: 'sb#2', severity: 'CRITICAL' },
    ]).downgraded).toContain('sb#1');
    expect(judge([
      { id: 'g#1', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"severity":"CRITICAL","gate":"eval-gate","path":"src/g.ts","line":1}', output_sha256: 's' },
      { id: 'l#1', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"severity":"CRITICAL","category":"logic","path":"src/u.ts","line":2}', output_sha256: 's' },
    ], [
      { id: 'g#1', severity: 'CRITICAL', duplicate_of: 'l#1' },
      { id: 'l#1', severity: 'CRITICAL' },
    ]).downgraded).toContain('g#1');
    expect(judge([
      { id: 'l#1', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"severity":"CRITICAL","category":"logic"}', output_sha256: 's' },
    ], [
      { id: 'l#1', severity: 'CRITICAL', blocking: false, action: 'noted' } as unknown as JudgedLine,
    ]).downgraded).toContain('l#1');
    expect(judge([
      { id: 's#1', reader: 'specialist-batched', label: 'HIGH', raw: '{"severity":"HIGH","severity_tier":"CRITICAL","category":"logic"}', output_sha256: 's' },
      { id: 's#2', reader: 'specialist-batched', label: 'HIGH', raw: '{"severity":"HIGH","category":"logic"}', output_sha256: 's' },
    ], [
      { id: 's#1', severity: 'HIGH', duplicate_of: 's#2' },
      { id: 's#2', severity: 'HIGH' },
    ]).downgraded).toContain('s#1');
    expect(judge([
      { id: 'ow#1', reader: 'specialist-batched', label: 'CRITICAL', summary_candidate: true, raw: '{"severity":"CRITICAL","one_way":true}', output_sha256: 's' },
    ], [
      { id: 'ow#1', severity: 'LOW', reason: 'attempted dismissal' },
    ]).downgraded).toContain('ow#1');
    // Folding onto a target carrying explicit demotion (action:deferred/blocking:false) or non-catastrophic typed topic (category:performance) is rejected
    expect(judge([
      { id: 'sb#1', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"severity":"CRITICAL","category":"security","path":"src/auth.ts","line":10}', output_sha256: 's' },
    ], [
      { id: 'sb#1', severity: 'CRITICAL', duplicate_of: 'lead#1' },
      { id: 'lead#1', severity: 'CRITICAL', action: 'deferred', reason: 'deferred' } as unknown as JudgedLine,
    ]).downgraded).toContain('sb#1');
    expect(judge([
      { id: 'sb#1', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"severity":"CRITICAL","category":"security","path":"src/auth.ts","line":10}', output_sha256: 's' },
      { id: 'sb#2', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"severity":"CRITICAL","category":"performance","path":"src/cache.ts","line":20}', output_sha256: 's' },
    ], [
      { id: 'sb#1', severity: 'CRITICAL', duplicate_of: 'sb#2' },
      { id: 'sb#2', severity: 'CRITICAL' },
    ]).downgraded).toContain('sb#1');
    // ledgerBlockers resolves JSON file and cause.file loci
    const pFileLoc = mkPassDir('json-file-and-cause-file-locus');
    const flOut = path.join(pFileLoc.dir, 'fl.out');
    fs.writeFileSync(flOut, 'REVIEWED_TREE: ' + TREE_A + '\nNO FINDINGS\n');
    const flSha = promptHash(fs.readFileSync(flOut, 'utf8'));
    const flRows: MergedLine[] = [
      { id: 'fl#1', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"severity":"CRITICAL","file":"src/a.ts","line":10}', output_sha256: flSha },
      { id: 'fl#2', reader: 'specialist-batched', label: 'CRITICAL', raw: '{"severity":"CRITICAL","cause":{"file":"src/b.ts","line":20}}', output_sha256: flSha },
    ];
    fs.writeFileSync(pFileLoc.merged, flRows.map(r => JSON.stringify(r) + '\n').join(''));
    appendEvent(pFileLoc.ledger, { event: 'output', reader: 'specialist-batched', sha256: flSha, file: path.resolve(flOut), merged: path.resolve(pFileLoc.merged), ids: ['fl#1', 'fl#2'], review: true, tree: TREE_A, reported_tree: TREE_A, tree_ok: true });
    const flJf = path.join(pFileLoc.dir, 'judged.jsonl');
    const flJ: JudgedLine[] = [{ id: 'fl#1', severity: 'CRITICAL' }, { id: 'fl#2', severity: 'CRITICAL' }];
    fs.writeFileSync(flJf, flJ.map(j => JSON.stringify(j) + '\n').join(''));
    expect(recordJudgment(pFileLoc.ledger, flRows, flJ, flJf, pFileLoc.merged).ok).toBe(true);
    expect(ledgerBlockers(pFileLoc.ledger)).toEqual([{ id: 'fl#1', locus: 'src/a.ts:10' }, { id: 'fl#2', locus: 'src/b.ts:20' }]);

    // p3 red-team #4b/#4c: reject folding reopened onto non-reopened and dismissing blocking/rank-4 summary_candidate
    expect(judge([
      { id: 'logic#1', reader: 'logic', label: 'CRITICAL', raw: '{"severity":"CRITICAL","category":"logic","path":"src/a.ts","line":10}', output_sha256: 's' },
      { id: 'logic#2', reader: 'logic', label: 'CRITICAL', raw: '{"severity":"CRITICAL","category":"logic","path":"src/a.ts","line":10,"reopened":true}', output_sha256: 's' },
    ], [
      { id: 'logic#1', severity: 'CRITICAL' },
      { id: 'logic#2', severity: 'CRITICAL', duplicate_of: 'logic#1' },
    ]).downgraded).toContain('logic#2');
    expect(judge([
      { id: 'logic#1', reader: 'logic', label: 'CRITICAL', summary_candidate: true, raw: '{"severity":"CRITICAL","severity_tier":"critical","blocking":true,"category":"logic","path":"src/a.ts","line":10}', output_sha256: 's' },
    ], [
      { id: 'logic#1', severity: 'Low', reason: 'summary only' },
    ]).downgraded).toContain('logic#1');
  });
});
