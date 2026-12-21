/**
 * Regression and negative-control tests for standalone unbulleted Classification
 * header lines (e.g. `**Classification:** FIXABLE`) followed by contiguous
 * canonical attribute lines (`Location`/`File`, `Description`/`Problem`,
 * `Impact`, `Evidence`, `Fix`/`Recommendation`, `Severity`, `Blocks`)
 * in `gstack-review-dispatch collect`.
 *
 * Ensures standalone Classification headers stay attached to their contiguous
 * canonical finding body rather than splitting into detached phantom CRITICAL
 * rows, while keeping bulleted parsing byte-for-byte identical to main,
 * enforcing linear-time O(N) parsing, and failing closed on every boundary
 * and legacy replay invariant.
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
        if (n === 100) expect(ms).toBeLessThan(10);
        else expect(ms).toBeLessThan(50);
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
