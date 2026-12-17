/**
 * Regression tests for Classification attribute lines in lib/review-ledger.ts:
 *   - "**Classification:** FIXABLE" (plain, bulleted, reordered, or blank-line separated)
 *     binds to its owning finding without splitting off as a standalone CRITICAL row or
 *     promoting Medium/Low findings (1 <= rank <= 2) to phantom CRITICAL.
 *   - Real CRITICAL findings, Blocks: yes, unrated Classification: FIXABLE, lead FIXABLE:,
 *     High findings without Blocks: no, table rows, JSON rows, and separate findings all
 *     remain fail-closed.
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
  statesNoBlocks,
  verify,
  type JudgedLine,
  type MergedLine,
} from '../lib/review-ledger';

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const SAMPLE_WORKDIR = (() => {
  const p = path.resolve('/workspace/sample-repo');
  try { return fs.realpathSync(p); } catch { return p; }
})();
const TREE = `${'a'.repeat(40)} ${SAMPLE_WORKDIR}`;

function mkRunDir(): { dir: string; ledger: string; merged: string; outFile: string; briefFile: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-class-attr-'));
  tmps.push(dir);
  return {
    dir,
    ledger: path.join(dir, 'review-ledger.jsonl'),
    merged: path.join(dir, 'merged.jsonl'),
    outFile: path.join(dir, 'adversarial-native.txt'),
    briefFile: path.join(dir, 'brief.md'),
  };
}

function collectAndVerify(reader: string, output: string, raises = true) {
  const { dir, ledger, merged, outFile, briefFile } = mkRunDir();
  const brief = `Review brief for ${reader} on ${TREE}\n`;
  fs.writeFileSync(briefFile, brief);
  appendEvent(ledger, {
    event: 'rendered',
    reader,
    role: reader.split(/[/#]/)[0],
    file: briefFile,
    sha256: promptHash(brief),
    bytes: Buffer.byteLength(brief),
    pass: 'p1',
    stage: 'voices',
    workdir: SAMPLE_WORKDIR,
    tree: TREE,
    verdict: 1,
  });
  expect(recordSent(ledger, reader, brief).ok).toBe(true);
  fs.writeFileSync(outFile, output);
  const collected = collect(ledger, reader, output, merged, outFile, undefined, undefined, raises);
  const lines = fs.existsSync(merged) ? readJsonl<MergedLine>(merged) : [];
  const judgedFile = path.join(dir, 'judged.jsonl');
  const judged: JudgedLine[] = lines.map(m => ({ id: m.id, severity: m.label }));
  fs.writeFileSync(judgedFile, judged.map(j => JSON.stringify(j) + '\n').join(''));
  expect(recordJudgment(ledger, lines, judged, judgedFile, merged).ok).toBe(true);
  return {
    collected,
    lines,
    blockers: ledgerBlockers(ledger),
    verified: verify(ledger),
  };
}

/**
 * Historical parser failure fixture 1: native adversarial review listing Medium and Low
 * findings with non-bulleted "**Classification:** FIXABLE" lines after Location/Problem
 * attributes and blank lines. Previously, each "**Classification:** FIXABLE" line split
 * off into a standalone phantom CRITICAL blocker or promoted Medium/Low to CRITICAL.
 */
const HISTORICAL_NON_BULLET_MED_LOW_REPLY = [
  `REVIEWED_TREE: ${TREE}`,
  'REVIEW_VERDICT: blocking=0',
  '',
  '### 1. [Medium] Retry jitter can clamp to zero on clock skew',
  '',
  '**Location:** `src/net/retry.ts:48`',
  '**Problem:** Backoff jitter subtracts elapsed monotonic delta without guarding against zero.',
  '**Impact:** Causes an immediate retry once per skew event; retry budget still bounds attempts.',
  '**Fix:** Clamp computed delay with `Math.max(minDelayMs, delay)`.',
  '**Classification:** FIXABLE',
  '',
  '### 2. Redundant header normalization in response logger',
  '',
  '**Severity:** Low',
  '**Location:** `src/http/logger.ts:112`',
  '**Problem:** Header keys are lowercased twice before formatting the debug line.',
  '**Classification:** FIXABLE',
  '',
  '### 3. Empty-batch diagnostic omits worker id',
  '',
  '**Classification:** FIXABLE',
  '',
  '**Location:** `src/jobs/worker.ts:73`',
  '',
  '**Problem:** Warning message leaves out `workerId` when the batch array is empty.',
  '',
  '**Severity:** Low',
  '',
  'Recommendation: Ship as-is because none of the three findings reaches the blocking floor.',
].join('\n');

/**
 * Historical parser failure fixture 2: mixed severity review with one real CRITICAL
 * blocker alongside Medium and Low notes that carry bulleted and reordered
 * "**Classification:** FIXABLE" attributes (without repeating Blocks: no).
 */
const HISTORICAL_MIXED_BLOCKER_AND_NOTES_REPLY = [
  `REVIEWED_TREE: ${TREE}`,
  'REVIEW_VERDICT: blocking=1 at=src/auth/session.ts:64',
  '',
  '### 1. Session refresh skips signature check when cookie suffix is empty',
  '- **Location:** `src/auth/session.ts:64`',
  '- **Problem:** Split on "." in `src/auth/session.ts:64` accepts an empty trailing segment and bypasses HMAC verification.',
  '- **Severity:** Critical',
  '- **Classification:** FIXABLE',
  '',
  '### 2. Stale metric label on timeout retry',
  '- **Classification:** FIXABLE',
  '- **Location:** `src/metrics/counters.ts:29`',
  '- **Problem:** Timeout retries increment the generic error counter instead of timeout_retry.',
  '- **Severity:** Medium',
  '',
  '### 3. Verbose debug line logs normalized options object',
  '- **Location:** `src/cli/options.ts:15`',
  '- **Severity:** Low',
  '- **Classification:** FIXABLE',
  '',
  'Recommendation: Fix src/auth/session.ts:64 before merging; findings 2 and 3 are non-blocking.',
].join('\n');

describe('CLASSIFICATION_ATTR binding and Medium/Low non-inflation', () => {
  test('historical non-bullet Medium/Low fixture collects 3 non-blocking findings with 0 phantom CRITICALs and verdict agreement', () => {
    for (const raises of [true, false]) {
      const parsed = parseReply('adversarial-native', HISTORICAL_NON_BULLET_MED_LOW_REPLY, raises, true);
      expect(parsed.findings.map(f => f.label)).toEqual(['Medium', 'Low', 'Low']);
      expect(parsed.verdict).toEqual({ state: 'valid', parsed: 0, declared: 0, agrees: true });
      expect(parsed.findings.every(f => f.raw.includes('**Classification:** FIXABLE'))).toBe(true);
    }

    const res = collectAndVerify('adversarial-native', HISTORICAL_NON_BULLET_MED_LOW_REPLY, true);
    expect(res.lines.map(l => l.label)).toEqual(['Medium', 'Low', 'Low']);
    expect(res.blockers).toEqual([]);
    expect(res.verified.clean).toBe(true);
  });

  test('historical mixed fixture keeps the real CRITICAL blocker while keeping Medium/Low Classification: FIXABLE rows non-blocking', () => {
    for (const raises of [true, false]) {
      const parsed = parseReply('adversarial-native', HISTORICAL_MIXED_BLOCKER_AND_NOTES_REPLY, raises, true);
      expect(parsed.findings.map(f => f.label.toUpperCase())).toEqual(['CRITICAL', 'MEDIUM', 'LOW']);
      expect(parsed.findings.slice(1).map(f => f.label)).toEqual(['Medium', 'Low']);
      expect(parsed.verdict).toEqual({ state: 'valid', parsed: 1, declared: 1, agrees: true });
    }

    const res = collectAndVerify('adversarial-native', HISTORICAL_MIXED_BLOCKER_AND_NOTES_REPLY, true);
    expect(res.lines.map(l => l.label)).toEqual(['Critical', 'Medium', 'Low']);
    expect(res.blockers).toEqual([{ id: 'adversarial-native#1', locus: 'src/auth/session.ts:64' }]);
    expect(res.verified.clean).toBe(true);
  });

  test.each([
    ['numbered heading Medium + trailing Classification: FIXABLE', [
      '### 1. Boundary clamp (Medium)',
      '**Location:** `src/sim/step.ts:42`',
      '**Classification:** FIXABLE',
    ], 'Medium'],
    ['bold lead Low + blank line + Classification: FIXABLE', [
      '1. **Low** — `src/sim/step.ts:42`: Redundant clamp check.',
      '',
      '**Classification:** FIXABLE',
    ], 'Low'],
    ['bulleted Classification: FIXABLE before Severity: Medium (no Blocks)', [
      '### 1. Redundant lookup',
      '- **Classification:** FIXABLE',
      '- **Location:** `src/cache.ts:12`',
      '- **Problem:** Looks up key twice on empty batch.',
      '- **Severity:** Medium',
    ], 'Medium'],
    ['bulleted Severity: Low before Classification: FIXABLE', [
      '### 1. Redundant lookup',
      '- **Severity:** Low',
      '- **Location:** `src/cache.ts:12`',
      '- **Problem:** Looks up key twice on empty batch.',
      '- **Classification:** FIXABLE',
    ], 'Low'],
    ['reordered Classification: FIXABLE between Location and Severity with blank lines', [
      '### 1. Redundant lookup',
      '',
      '**Location:** `src/cache.ts:12`',
      '',
      '**Classification:** FIXABLE',
      '',
      '**Severity:** Medium',
    ], 'Medium'],
    ['Severity: Medium + blank line + Location + blank line + Classification: FIXABLE', [
      '### 1. Redundant lookup',
      '',
      '**Severity:** Medium',
      '',
      '**Location:** `src/cache.ts:12`',
      '',
      '**Classification:** FIXABLE',
    ], 'Medium'],
    ['unnumbered bold heading Medium + Location + Classification: FIXABLE', [
      '**Redundant lookup in `src/cache.ts:12` — Medium**',
      '',
      '**Location:** `src/cache.ts:12`',
      '**Classification:** FIXABLE',
    ], 'Medium'],
    ['backticked FIXABLE and Category/Class/Disposition aliases', [
      '### 1. Minor warning',
      '- **Location:** `src/log.ts:8`',
      '- **Severity:** Low',
      '- **Disposition:** `FIXABLE`',
    ], 'Low'],
    ['Classification: INVESTIGATE binds without splitting into a second row', [
      '### 1. [Medium] Unclear timeout constant',
      '**Location:** `src/net.ts:21`',
      '**Classification:** INVESTIGATE',
    ], 'Medium'],
    ['colon outside bold (**Classification**: FIXABLE) with trailing period', [
      '### 1. [Low] Redundant copy',
      '**Classification**: FIXABLE.',
    ], 'Low'],
    ['Severity: High + Classification: FIXABLE + Blocks: no stays High in either order (Classification first)', [
      '- **Classification:** FIXABLE',
      '- **Location:** `src/parse.ts:19`',
      '- **Severity:** High',
      '- **Blocks:** no',
    ], 'High'],
    ['Severity: High + Classification: FIXABLE + Blocks: no stays High in either order (Severity first)', [
      '- **Severity:** High',
      '- **Location:** `src/parse.ts:19`',
      '- **Classification:** FIXABLE',
      '- **Blocks:** no',
    ], 'High'],
  ])('positive case: %s', (_name, lines, expected) => {
    const body = (lines as string[]).join('\n');
    for (const raises of [true, false]) {
      const found = parseFindings('adversarial-native', body, raises);
      expect(found.map(f => f.label)).toEqual([expected]);
    }
  });

  test('non-native readers bind Classification: FIXABLE / INVESTIGATE without splitting a second row', () => {
    const body = [
      '### 1. Minor copy drift',
      '- **Location:** `src/ui.ts:14`',
      '- **Severity:** Low',
      '- **Classification:** FIXABLE',
      '',
      '### 2. Retry policy question',
      '- **Location:** `src/net.ts:44`',
      '- **Severity:** Medium',
      '- **Classification:** INVESTIGATE',
    ].join('\n');
    for (const reader of ['outside-voice', 'red-team', 'specialist/testing']) {
      expect(parseFindings(reader, body, true).map(f => f.label)).toEqual(['Low', 'Medium']);
    }
  });
});

describe('fail-closed negative controls for CLASSIFICATION_ATTR', () => {
  test.each([
    ['real CRITICAL heading + Classification: FIXABLE', [
      '### 1. CRITICAL: skips auth check in src/auth.ts:10',
      '**Classification:** FIXABLE',
    ]],
    ['Severity: Critical + Classification: FIXABLE (Severity first)', [
      '### 1. Skips auth check',
      '**Location:** `src/auth.ts:10`',
      '**Severity:** Critical',
      '**Classification:** FIXABLE',
    ]],
    ['Classification: FIXABLE + Severity: Critical (Classification first)', [
      '### 1. Skips auth check',
      '**Classification:** FIXABLE',
      '**Location:** `src/auth.ts:10`',
      '**Severity:** Critical',
    ]],
    ['Medium + Blocks: yes + Classification: FIXABLE', [
      '### 1. Cache poisoning in src/cache.ts:10',
      '**Severity:** Medium',
      '**Blocks:** yes',
      '**Classification:** FIXABLE',
    ]],
    ['Classification: FIXABLE + Severity: Low + Blocks: yes', [
      '### 1. Cache poisoning in src/cache.ts:10',
      '**Classification:** FIXABLE',
      '**Severity:** Low',
      '**Blocks:** yes',
    ]],
    ['Classification: FIXABLE + Blocks: yes + Severity: Low', [
      '### 1. Cache poisoning in src/cache.ts:10',
      '**Classification:** FIXABLE',
      '**Blocks:** yes',
      '**Severity:** Low',
    ]],
    ['unrated standalone Classification: FIXABLE', [
      '### 1. Missing lock around balance write in src/pay.ts:88',
      '**Classification:** FIXABLE',
    ]],
    ['unrated bulleted Classification: FIXABLE with Location only', [
      '- **Classification:** FIXABLE',
      '- **Location:** `src/pay.ts:88`',
      '- **Problem:** Missing lock around balance write.',
    ]],
    ['lead FIXABLE: + Severity: Low without Blocks: no', [
      'FIXABLE: race condition in src/queue.ts:31',
      'Severity: Low',
    ]],
    ['heading with inline (FIXABLE) + Classification: FIXABLE + Severity: Medium without Blocks: no', [
      '### 1. Queue race in src/queue.ts:31 (FIXABLE)',
      '**Classification:** FIXABLE',
      '**Severity:** Medium',
    ]],
    ['High heading + Classification: FIXABLE without Blocks: no', [
      '### 1. [High] Unchecked null pointer in src/parse.ts:19',
      '**Classification:** FIXABLE',
    ]],
    ['Severity: High + Classification: FIXABLE without Blocks: no (Severity first)', [
      '### 1. Unchecked null pointer',
      '- **Severity:** High',
      '- **Location:** `src/parse.ts:19`',
      '- **Classification:** FIXABLE',
    ]],
    ['Classification: FIXABLE + Severity: High without Blocks: no (Classification first)', [
      '### 1. Unchecked null pointer',
      '- **Classification:** FIXABLE',
      '- **Location:** `src/parse.ts:19`',
      '- **Severity:** High',
    ]],
    ['Low heading + Classification: FIXABLE upgraded by Severity: High without Blocks: no', [
      '### 1. [Low] Unchecked null pointer in src/parse.ts:19',
      '**Classification:** FIXABLE',
      '**Severity:** High',
    ]],
    ['Classification line with extra CRITICAL prose does not match CLASSIFICATION_ATTR', [
      '### 1. [Low] Minor note',
      '**Classification:** FIXABLE — CRITICAL auth bypass in src/auth.ts:10',
    ]],
  ])('stays blocking CRITICAL on both classes: %s', (_name, lines) => {
    const body = (lines as string[]).join('\n');
    for (const raises of [true, false]) {
      const found = parseFindings('adversarial-native', body, raises);
      const blocking = found.filter(f => (f.label.toUpperCase() === 'CRITICAL' || f.label.toUpperCase() === 'P0') && !statesNoBlocks(f.raw));
      expect(blocking.length).toBeGreaterThanOrEqual(1);
    }
    const res = collectAndVerify('adversarial-native', `REVIEWED_TREE: ${TREE}\nREVIEW_VERDICT: blocking=1\n\n${body}\n`, true);
    expect(res.blockers.length).toBeGreaterThanOrEqual(1);
    expect(judge(res.lines, res.lines.map(l => ({ id: l.id, severity: 'Low', reason: 'attempting downgrade' }))).ok).toBe(false);
  });

  test('separate findings never merge across headings, prose paragraphs, or repeated Location attributes', () => {
    const cases: Array<[string, string, string[]]> = [
      ['Low finding followed by blank line + plain prose + unrated Classification: FIXABLE', [
        '1. **Low** — `src/log.ts:5`: Minor formatting note.',
        '',
        'The auth middleware skips signature verification on fallback routes.',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Low', 'CRITICAL']],
      ['Medium finding followed by numbered finding + unrated Classification: FIXABLE', [
        '1. **Medium** — `src/log.ts:5`: Minor formatting note.',
        '',
        '2. Auth middleware skips signature check in `src/auth.ts:40`.',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Medium', 'CRITICAL']],
      ['two non-bulleted findings separated by repeated Location attribute (first unrated, second Low)', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:10`',
        '**Problem:** Skips token verification.',
        '**Location:** `src/log.ts:20`',
        '**Classification:** FIXABLE',
        '**Problem:** Omits phase tag.',
        '**Severity:** Low',
      ].join('\n'), ['CRITICAL', 'Low']],
      ['table row followed by Classification: FIXABLE never binds into table row', [
        '| Medium | minor warning in src/log.ts:5 |',
        '**Classification:** FIXABLE',
      ].join('\n'), ['Medium', 'CRITICAL']],
      ['JSON finding followed by Classification: FIXABLE never corrupts JSON raw line', [
        '{"severity":"INFORMATIONAL","path":"src/log.ts","line":5,"summary":"minor warning"}',
        '**Classification:** FIXABLE',
      ].join('\n'), ['INFORMATIONAL', 'CRITICAL']],
    ];

    for (const [name, body, expected] of cases) {
      const found = parseFindings('adversarial-native', body, true);
      expect([name, found.map(f => f.label)]).toEqual([name, expected]);
      if (body.startsWith('{')) {
        expect(() => JSON.parse(found[0]!.raw)).not.toThrow();
      }
    }
  });
});
