/**
 * Regression and negative-control tests for standalone Classification header
 * lines (e.g. `**Classification:** FIXABLE`, bold/colon variants) preceding
 * `Severity: Medium/Low, Blocks: no` bodies in `gstack-review-dispatch collect`.
 *
 * Ensures standalone classification headers stay attached to their finding body
 * rather than splitting into detached `label: "CRITICAL", stated: null` rows
 * that falsely trigger `unrecorded=N` blockers in `gstack-review-scope summary`,
 * while preserving fail-closed handling for genuine blockers, unattributed
 * findings, and multi-finding boundaries.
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
  test('standalone **Classification:** FIXABLE above Severity: Medium/Low, Blocks: no stays attached across bold/colon and body variants', () => {
    const cases: Array<[string, string, 'Medium' | 'Low']> = [
      ['unbulleted bold fields + plain Severity/Blocks', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Trailing whitespace causes avoidable cache misses.',
        '**Fix:** Trim the key before hashing.',
        'Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

      ['unbulleted bold fields + bold Severity/Blocks on one line', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Trailing whitespace causes avoidable cache misses.',
        '**Severity:** Medium, **Blocks:** no',
      ].join('\n'), 'Medium'],

      ['colon outside bold (**Classification**: FIXABLE)', [
        '### 1. Missing trim on cache key',
        '**Classification**: FIXABLE',
        '**Location**: `src/query.ts:42`',
        '**Problem**: Trailing whitespace causes avoidable cache misses.',
        '**Severity**: Low',
        '**Blocks**: no',
      ].join('\n'), 'Low'],

      ['whole-line bold (**Classification: FIXABLE**)', [
        '**Classification: FIXABLE**',
        '**Location: src/query.ts:42**',
        '**Problem: Trailing whitespace causes avoidable cache misses.**',
        '**Severity: Low, Blocks: no**',
      ].join('\n'), 'Low'],

      ['plain Classification: FIXABLE with unbulleted fields', [
        'Classification: FIXABLE',
        'Location: src/query.ts:42',
        'Problem: Trailing whitespace causes avoidable cache misses.',
        'Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

      ['backticked and bolded value variants', [
        '**Classification:** `FIXABLE`',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Trailing whitespace causes avoidable cache misses.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['italic *Classification:* FIXABLE with parenthetical note', [
        '*Classification:* FIXABLE (non-blocking)',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Trailing whitespace causes avoidable cache misses.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['Category and Disposition header synonyms', [
        '**Disposition:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Minor diagnostic omission.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['standalone header + blank line + prose body + Severity/Blocks line', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        '',
        'In `src/query.ts:42`, trailing whitespace causes avoidable cache misses.',
        'Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

      ['standalone header + inline Severity/Blocks at end of prose body', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        'In `src/query.ts:42`, trailing whitespace causes avoidable cache misses. Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

      ['standalone header + blank line + inline Severity/Blocks prose body', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        '',
        'In `src/query.ts:42`, trailing whitespace causes avoidable cache misses. Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['standalone header + multi-line prose paragraph + inline Severity/Blocks', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        'In `src/query.ts:42`, the lookup helper hashes raw query strings.',
        'Callers with padded keys hit the fallback path. Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

      ['standalone header + bulleted body fields', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        '- **Location:** `src/query.ts:42`',
        '- **Problem:** Trailing whitespace causes avoidable cache misses.',
        '- Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

      ['standalone header + inline Severity/Blocks on Fix field', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Fix:** Trim the key before hashing. Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['standalone header + reversed Blocks: no, Severity: Medium', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Minor cache miss.',
        'Blocks: no, Severity: Medium',
      ].join('\n'), 'Medium'],

      ['standalone header + pipe-separated bold Severity | Blocks', [
        '**Classification:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Minor cache miss.',
        '**Severity:** Low | **Blocks:** no',
      ].join('\n'), 'Low'],

      ['standalone header + severity word inside Impact field', [
        '### 1. Redundant lookup',
        '**Classification:** FIXABLE',
        '**Location:** `src/cache.ts:88`',
        '**Impact:** Medium overhead under synthetic load only.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['standalone header + blank lines between fields of one finding', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        '',
        '**Location:** `src/query.ts:42`',
        '',
        '**Problem:** Trailing whitespace causes avoidable cache misses.',
        '',
        'Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

      ['numbered heading containing severity word + standalone Classification header', [
        '### 1. High-frequency cache miss',
        '**Classification:** FIXABLE',
        '**Location:** `src/cache.ts:88`',
        '**Problem:** Cache is queried twice on idle ticks.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['unbulleted Location before Classification', [
        '### 1. Missing trim on cache key',
        '**Location:** `src/query.ts:42`',
        '**Classification:** FIXABLE',
        '**Problem:** Trailing whitespace causes avoidable cache misses.',
        'Severity: Low, Blocks: no',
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

  test('end-to-end 4-reader pass with standalone Classification FIXABLE headers produces clean verify, 0 ledgerBlockers, and unrecorded=0 in review-scope summary', () => {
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
        '### 2. Redundant diagnostic allocation',
        '**Classification:** FIXABLE',
        'In `src/log.ts:19`, a scratch array is allocated before checking log level. Severity: Low, Blocks: no',
        '',
        '### 3. Unused helper export',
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

  test('legacy self-healing reconciles pre-fix detached **Classification:** FIXABLE rows and fails closed on tampering', () => {
    const { dir, ledger, merged } = mkPassDir('p1');
    renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
    const raw = wrapNativeReply([
      '### 1. Missing trim on cache key',
      '**Classification:** FIXABLE',
      '**Location:** `src/query.ts:42`',
      '**Fix:** Trim input before hashing.',
      'Severity: Medium, Blocks: no',
    ].join('\n'));
    const outFile = path.join(dir, 'out/nat.txt');
    fs.writeFileSync(outFile, raw);
    const sha = promptHash(raw);
    const legacyRows: MergedLine[] = [
      { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
      { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Medium', stated: { severity: 'Medium', blocks: 'no' }, raw: '**Fix:** Trim input before hashing. | Severity: Medium, Blocks: no', output_sha256: sha },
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

    // Tampering with the saved legacy row must fail closed
    legacyRows[0]!.raw = '**Classification:** FIXABLE (edited)';
    fs.writeFileSync(merged, legacyRows.map(r => JSON.stringify(r) + '\n').join(''));
    expect(verify(ledger).clean).toBe(false);
    expect(ledgerBlockers(ledger)).toHaveLength(1);
  });

  test('negative control 1: real standalone CRITICAL, Blocks: yes, security, and catastrophic findings still block as CRITICAL', () => {
    const blockingCases: Array<[string, string, string | null]> = [
      ['Classification FIXABLE + Critical + Blocks: yes (unbulleted)', [
        '### 1. Auth signature bypass',
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Empty authorization header bypasses signature verification.',
        '**Fix:** Reject empty headers with 401.',
        'Severity: Critical, Blocks: yes',
      ].join('\n'), 'src/auth.ts:74'],

      ['Classification FIXABLE + inline Critical + Blocks: yes', [
        '**Classification:** FIXABLE',
        'In `src/db.ts:88`, raw string interpolation permits SQL injection. Severity: Critical, Blocks: yes',
      ].join('\n'), 'src/db.ts:88'],

      ['Classification FIXABLE + Medium + Blocks: yes', [
        '**Classification:** FIXABLE',
        '**Location:** `src/store.ts:55`',
        '**Problem:** Unchecked overwrite truncates persisted ledger on crash.',
        'Severity: Medium, Blocks: yes',
      ].join('\n'), 'src/store.ts:55'],

      ['Classification FIXABLE + Low + Blocks: yes', [
        '**Classification:** FIXABLE',
        '**Location:** `src/store.ts:55`',
        '**Problem:** Silent truncation on zero-byte write.',
        'Severity: Low, Blocks: yes',
      ].join('\n'), 'src/store.ts:55'],

      ['Classification FIXABLE + reversed Blocks: yes, Severity: Low', [
        '**Classification:** FIXABLE',
        '**Location:** `src/store.ts:55`',
        '**Problem:** Silent truncation on zero-byte write.',
        'Blocks: yes, Severity: Low',
      ].join('\n'), 'src/store.ts:55'],

      ['Classification FIXABLE + Severity: High with no Blocks field', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Missing token expiry check.',
        'Severity: High',
      ].join('\n'), 'src/auth.ts:74'],

      ['Classification FIXABLE + Severity: Medium with no Blocks field', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Missing token expiry check.',
        'Severity: Medium',
      ].join('\n'), 'src/auth.ts:74'],

      ['Classification FIXABLE + Severity: Low with no Blocks field', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Missing token expiry check.',
        'Severity: Low',
      ].join('\n'), 'src/auth.ts:74'],

      ['standalone CRITICAL lead line', [
        'CRITICAL: Data loss when flushing empty batch in `src/store.ts:55`.',
      ].join('\n'), 'src/store.ts:55'],

      ['Classification CRITICAL header with Critical/Blocks: yes body', [
        '**Classification:** CRITICAL',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Privilege escalation via forged role header.',
        'Severity: Critical, Blocks: yes',
      ].join('\n'), 'src/auth.ts:74'],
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

    // A CRITICAL classification header must never be lowered or unblocked by a trailing Severity: Low, Blocks: no
    {
      const { dir, ledger, merged } = mkPassDir('p1');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const contradictory = wrapNativeReply([
        '**Classification:** CRITICAL',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Privilege escalation via forged role header.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'REVIEW_VERDICT: blocking=0');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, contradictory);
      const c = collect(ledger, 'adversarial-native', contradictory, merged, outFile);
      expect(c.lines[0]?.label).toBe('CRITICAL');
      expect(statesNoBlocks(c.lines[0]!.raw)).toBe(false);
      expect(ledgerBlockers(ledger)).toEqual([{ id: 'adversarial-native#1', locus: 'src/auth.ts:74' }]);
    }
  });

  test('negative control 2: malformed or unattributed findings without a declared Severity/Blocks body fail closed and are never dropped', () => {
    const unattributedCases: Array<[string, string, number, Array<string | null>]> = [
      ['bare standalone **Classification:** FIXABLE with no body', [
        '### 1. Incomplete finding',
        '**Classification:** FIXABLE',
      ].join('\n'), 1, [null]],

      ['Classification FIXABLE + Location + Problem with NO Severity or Blocks', [
        '### 1. Unchecked write failure',
        '**Classification:** FIXABLE',
        '**Location:** `src/store.ts:55`',
        '**Problem:** Write errors are silently ignored.',
      ].join('\n'), 1, ['src/store.ts:55']],

      ['bare **Classification:** FIXABLE followed by blank line and Ruled out heading', [
        '**Classification:** FIXABLE',
        '',
        '**Ruled out:**',
        '- checked retry bounds',
      ].join('\n'), 1, [null]],

      ['bare **Classification:** FIXABLE followed by heading and unrelated Low finding', [
        '### 1. Incomplete finding',
        '**Classification:** FIXABLE',
        '',
        '### 2. Minor log nit',
        'In `src/log.ts:19`, warning omits phase. Severity: Low, Blocks: no',
      ].join('\n'), 1, [null]],

      ['bare **Classification:** FIXABLE followed by standalone CRITICAL lead', [
        '**Classification:** FIXABLE',
        '',
        'CRITICAL: Auth bypass in `src/auth.ts:74`.',
      ].join('\n'), 2, [null, 'src/auth.ts:74']],

      ['prose defect on Classification header line never absorbs a separate Low paragraph', [
        '**Classification:** FIXABLE — unauthenticated users bypass admin auth',
        'In `src/log.ts:19`, missing trace id. Severity: Low, Blocks: no',
      ].join('\n'), 1, [null]],
    ];

    for (const [name, body, wantBlockingCount, wantLoci] of unattributedCases) {
      const { dir, ledger, merged } = mkPassDir('p1');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const reply = wrapNativeReply(body, 'REVIEW_VERDICT: blocking=0');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, reply);
      const c = collect(ledger, 'adversarial-native', reply, merged, outFile);
      const blockers = ledgerBlockers(ledger);
      expect([name, blockers.length, blockers.map(b => b.locus)]).toEqual([name, wantBlockingCount, wantLoci]);
      expect([name, c.verdict?.agrees]).toEqual([name, false]);
    }

    // FIXABLE + Blocks: no with NO Severity field still collects at label CRITICAL
    const noSev = [
      '**Classification:** FIXABLE',
      '**Location:** `src/store.ts:55`',
      'Blocks: no',
    ].join('\n');
    expect(parseFindings('adversarial-native', noSev, true).map(f => f.label)).toEqual(['CRITICAL']);
  });

  test('negative control 3: multi-finding mixed outputs preserve exact counts and never merge unrelated findings', () => {
    // 3a. Mixed 4-finding output with ### N. headings
    const mixedWithHeadings = wrapNativeReply([
      '### 1. Auth bypass on empty token',
      '**Classification:** FIXABLE',
      '**Location:** `src/auth.ts:74`',
      '**Problem:** Empty token skips signature check.',
      'Severity: Critical, Blocks: yes',
      '',
      '### 2. Cache key lacks trim',
      '**Classification:** FIXABLE',
      '**Location:** `src/cache.ts:42`',
      '**Problem:** Trailing spaces cause cache misses.',
      'Severity: Medium, Blocks: no',
      '',
      '### 3. Unbounded retry deletes pending job',
      '**Classification:** FIXABLE',
      'In `src/queue.ts:91`, a timeout deletes the job row before confirmation. Severity: High, Blocks: yes',
      '',
      '### 4. Redundant log copy',
      '**Classification:** FIXABLE',
      'In `src/log.ts:19`, debug string is built unconditionally. Severity: Low, Blocks: no',
    ].join('\n'), 'REVIEW_VERDICT: blocking=2 at=src/auth.ts:74,src/queue.ts:91');

    {
      const { dir, ledger, merged } = mkPassDir('p1');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, mixedWithHeadings);
      const c = collect(ledger, 'adversarial-native', mixedWithHeadings, merged, outFile);
      expect(c.lines.map(l => [l.label, l.stated])).toEqual([
        ['CRITICAL', { severity: 'Critical', blocks: 'yes' }],
        ['Medium', { severity: 'Medium', blocks: 'no' }],
        ['CRITICAL', { severity: 'High', blocks: 'yes' }],
        ['Low', { severity: 'Low', blocks: 'no' }],
      ]);
      expect(c.verdict).toEqual({ state: 'valid', parsed: 2, declared: 2, agrees: true });
      expect(ledgerBlockers(ledger)).toEqual([
        { id: 'adversarial-native#1', locus: 'src/auth.ts:74' },
        { id: 'adversarial-native#3', locus: 'src/queue.ts:91' },
      ]);
    }

    // 3b. Back-to-back mixed findings WITHOUT headings and WITHOUT blank lines
    const backToBack = [
      '**Classification:** FIXABLE',
      '**Location:** `src/auth.ts:74`',
      '**Problem:** Empty token skips signature check.',
      'Severity: Critical, Blocks: yes',
      '**Classification:** FIXABLE',
      '**Location:** `src/cache.ts:42`',
      '**Problem:** Trailing spaces cause cache misses.',
      'Severity: Medium, Blocks: no',
      '**Classification:** FIXABLE',
      'In `src/log.ts:19`, debug string is built unconditionally. Severity: Low, Blocks: no',
    ].join('\n');
    const backToBackParsed = parseFindings('adversarial-native', backToBack, true);
    expect(backToBackParsed.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Medium', true],
      ['Low', true],
    ]);

    // 3c. Unclosed Finding 1 (no Severity/Blocks) MUST NEVER absorb Finding 2's Severity: Low, Blocks: no
    const unclosedBoundaryCases: Array<[string, string]> = [
      ['separated by ### heading', [
        '### 1. Auth bypass',
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Empty token skips signature check.',
        '',
        '### 2. Minor log nit',
        '**Classification:** FIXABLE',
        '**Location:** `src/log.ts:19`',
        '**Problem:** Omits request id.',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['separated by repeated **Classification:** header with no blank line', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Empty token skips signature check.',
        '**Classification:** FIXABLE',
        '**Location:** `src/log.ts:19`',
        '**Problem:** Omits request id.',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['separated by repeated **Location:** key with no blank line', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Empty token skips signature check.',
        '**Location:** `src/log.ts:19`',
        '**Problem:** Omits request id.',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['separated by blank line + new located **Location:** after Problem locus', [
        '**Classification:** FIXABLE',
        '**Problem:** Empty token skips signature check in `src/auth.ts:74`.',
        '',
        '**Location:** `src/log.ts:19`',
        '**Fix:** Add request id.',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['separated by blank line + prose paragraph', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Empty token skips signature check.',
        '',
        'In `src/log.ts:19`, warning omits request id.',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['separated by unrecognized bold topic header with locus', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Logging:** Missing trace id in `src/log.ts:19`.',
        'Severity: Low, Blocks: no',
      ].join('\n')],

      ['Location before Classification + blank line + separate prose finding', [
        '**Location:** `src/auth.ts:74`',
        '**Classification:** FIXABLE',
        '',
        'In `src/log.ts:19`, warning omits request id.',
        'Severity: Low, Blocks: no',
      ].join('\n')],
    ];

    for (const [name, body] of unclosedBoundaryCases) {
      const found = parseFindings('adversarial-native', body, true);
      expect([name, found.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([
        name,
        [['CRITICAL', false], ['Low', true]],
      ]);
      const { dir, ledger, merged } = mkPassDir('p1');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, 'adversarial-native', body, merged, outFile);
      expect([name, ledgerBlockers(ledger).length]).toEqual([name, 1]);
    }
  });

  test('regression: later Blocks line with inline Severity never overwrites an earlier Severity floor', () => {
    for (const reader of ['codex', 'adversarial-native']) {
      for (const tail of ['Blocks: no, Severity: Low', 'Blocks: maybe, Severity: Low']) {
        const body = [
          'Classification: INVESTIGATE',
          'Severity: Critical',
          tail,
        ].join('\n');
        const found = parseFindings(reader, body, true);
        expect([reader, tail, found.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([
          reader,
          tail,
          [['Critical', false], ['Low', tail.includes('Blocks: no')]],
        ]);
        const { dir, ledger, merged } = mkPassDir('p1');
        const outFile = path.join(dir, 'out/r.txt');
        fs.writeFileSync(outFile, body);
        collect(ledger, reader, body, merged, outFile);
        expect([reader, tail, ledgerBlockers(ledger).length]).toEqual([reader, tail, 1]);
      }
    }
  });

  test('regression: existing bullet-grouped ledgers stay verified across expanded prose grouping without waiving real blockers', () => {
    // 1. Saved bullet-grouped row without an intervening unbulleted explanation line
    {
      const { dir, ledger, merged } = mkPassDir('p1');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = wrapNativeReply([
        '### 1. Redundant lookup',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/cache.ts:42`',
        'Additional explanation.',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n'));
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const baseGroupedRows: MergedLine[] = [
        {
          id: 'adversarial-native#1',
          reader: 'adversarial-native',
          label: 'Low',
          stated: { severity: 'Low', blocks: 'no' },
          raw: '- **Classification:** FIXABLE | - **Location:** `src/cache.ts:42` | - Severity: Low | - Blocks: no',
          output_sha256: sha,
        },
      ];
      fs.writeFileSync(merged, baseGroupedRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: baseGroupedRows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);

      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger)).toEqual([]);

      // Tampering with the saved row must still fail closed
      baseGroupedRows[0]!.raw = '- **Classification:** FIXABLE | - Severity: Low | - Blocks: no';
      fs.writeFileSync(merged, baseGroupedRows.map(r => JSON.stringify(r) + '\n').join(''));
      expect(verify(ledger).clean).toBe(false);
    }

    // 2. Mixed bullet-grouped + split standalone finding saved under the bullet-only parser
    {
      const { dir, ledger, merged } = mkPassDir('p2');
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
      const baseGroupedRows: MergedLine[] = [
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
      fs.writeFileSync(merged, baseGroupedRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: baseGroupedRows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);

      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger)).toEqual([]);
    }

    // 3. Genuine blocker saved under the bullet-only parser stays blocking after upgrade
    {
      const { dir, ledger, merged } = mkPassDir('p3');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = [
        `REVIEWED_TREE: ${TREE_A}`,
        'REVIEW_VERDICT: blocking=1 at=src/auth.ts:74',
        '',
        '### 1. Missing signature check',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/auth.ts:74`',
        'Additional explanation.',
        '- Severity: Critical',
        '- Blocks: yes',
      ].join('\n');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const baseGroupedRows: MergedLine[] = [
        {
          id: 'adversarial-native#1',
          reader: 'adversarial-native',
          label: 'CRITICAL',
          stated: { severity: 'Critical', blocks: 'yes' },
          raw: '- **Classification:** FIXABLE | - **Location:** `src/auth.ts:74` | - Severity: Critical | - Blocks: yes',
          output_sha256: sha,
        },
      ];
      fs.writeFileSync(merged, baseGroupedRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: baseGroupedRows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);

      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger)).toHaveLength(1);
    }
  });

  test('regression: heading+Classification boundaries, non-bold repeated keys, closing headings, extensionless bin/ loci, and pushed META floors', () => {
    // 1. Severity-word numbered heading + Classification must split a later post-blank Classification and attach located prose
    expect(parseFindings('adversarial-native', [
      '### 1. High-impact auth bypass',
      '**Classification:** FIXABLE',
      '**Location:** `src/a.ts:1`',
      '',
      '**Classification:** FIXABLE',
      '**Location:** `src/b.ts:2`',
      'Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);

    expect(parseFindings('adversarial-native', [
      '### 1. High-frequency cache miss',
      '**Classification:** FIXABLE',
      'In `src/c.ts:8`, cache key misses on trailing space. Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['Low', true],
    ]);

    // 2. Non-bold repeated Location keys and adjacent located prose without blank lines must split
    for (const sep of ['Location: `src/b.ts:2`', '*Location:* `src/b.ts:2`', '__Location:__ `src/b.ts:2`', 'In `src/b.ts:2`, nit.']) {
      const found = parseFindings('adversarial-native', [
        '**Classification:** FIXABLE',
        '**Location:** `src/a.ts:1`',
        sep,
        'Severity: Low, Blocks: no',
      ].join('\n'), true);
      expect([sep, found.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([
        sep,
        [['CRITICAL', false], ['Low', true]],
      ]);
    }

    // 3. Post-blank bold closing headings (Summary/Notes/Verification/Recommendation) must not absorb into an unclosed blocker
    for (const tail of [
      '**Summary:**\nNit. Severity: Low, Blocks: no',
      '**Notes:**\nSeverity: Low, Blocks: no',
      '**Verification:**\nTests pass. Severity: Low, Blocks: no',
      '**Recommendation:** Ship. Severity: Low, Blocks: no',
    ]) {
      const found = parseFindings('adversarial-native', [
        '**Classification:** FIXABLE',
        '**Location:** `src/a.ts:1`',
        '',
        tail,
      ].join('\n'), true);
      expect([tail, found[0]?.label, statesNoBlocks(found[0]?.raw ?? '')]).toEqual([tail, 'CRITICAL', false]);
    }

    // 4. Extensionless bin/ paths split across blank lines via PATH_LOCUS
    expect(parseFindings('adversarial-native', [
      '**Classification:** FIXABLE',
      '**Problem:** Bug in `bin/gstack-a:1`.',
      '',
      '**Location:** `bin/gstack-b:2`',
      'Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);

    // 5. Pushed Blocks+Severity row keeps its severity floor against trailing Severity, and Blocks: yes rejects inline Blocks: no
    expect(parseFindings('codex', [
      '1. Bug `src/a.ts:1`',
      'Blocks: maybe, Severity: Critical',
      'Severity: Low',
    ].join('\n'), true).map(f => f.label)).toEqual(['Critical', 'Low']);

    expect(parseFindings('codex', [
      'Classification: INVESTIGATE',
      'Blocks: yes',
      'Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);
  });

  test('regression: heading anchoring, located heading split, bulleted detail boundaries, post-blank heading Classification, bin/ prose, and legacy Blocks+Severity replay', () => {
    // 1. Numbered heading + Classification stays anchored against REVIEW_VERDICT blocking=0 and preserves HIGH heading floor
    const rAnchored = parseReply('adversarial-native', [
      'REVIEW_VERDICT: blocking=0',
      '',
      '### 1. Missing auth check (FIXABLE)',
      '**Classification:** FIXABLE',
      '**Location:** `src/auth.ts:42`',
      '**Problem:** Token is never verified.',
    ].join('\n'), true, true);
    expect(rAnchored.findings).toHaveLength(1);
    expect(rAnchored.findings[0]!.label).toBe('CRITICAL');
    expect(rAnchored.findings[0]!.summary).toBeUndefined();

    expect(parseFindings('codex', [
      '### 1. Cache key collision (HIGH)',
      'Classification: INVESTIGATE',
      'Nit here. Severity: Low',
    ].join('\n'), true).map(f => f.label)).toEqual(['HIGH']);

    // 2. Located numbered heading + bare Classification does not swallow post-blank finding or closing Summary
    for (const tail of [
      'In `src/other.ts:20`, minor formatting nit. Severity: Low, Blocks: no',
      '**Location:** `src/other.ts:20`\nSeverity: Low, Blocks: no',
      '**Summary:** Minor observations.\nSeverity: Low, Blocks: no',
    ]) {
      expect([tail, parseFindings('adversarial-native', [
        '### 1. Auth bypass in `src/auth.ts:10` (FIXABLE)',
        '**Classification:** FIXABLE',
        '',
        tail,
      ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([
        tail,
        [['CRITICAL', false], ['Low', true]],
      ]);
    }

    // 3. Bulleted closing, repeated-key, and bin/ path lines split cleanly on standalone Classification findings
    for (const tail of [
      '- **Summary:** Minor observations.',
      '- **Problem:** Separate minor nit.',
      '- **Location:** `bin/gstack-b:2`',
    ]) {
      expect([tail, parseFindings('adversarial-native', [
        '**Classification:** FIXABLE',
        '**Location:** `bin/gstack-a:1`',
        '**Problem:** Auth bypass.',
        '',
        tail,
        'Severity: Low, Blocks: no',
      ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([
        tail,
        [['CRITICAL', false], ['Low', true]],
      ]);
    }

    // 4. Numbered heading with blank line before Classification (or without Classification) splits a later post-blank Classification finding
    for (const firstBody of [
      ['', '**Classification:** FIXABLE', '**Location:** `src/a.ts:1`', '**Problem:** Token check skipped.'],
      ['**Location:** `src/a.ts:1`', '**Problem:** Token check skipped.'],
    ]) {
      expect(parseFindings('adversarial-native', [
        '### 1. Auth bypass (FIXABLE)',
        ...firstBody,
        '',
        '**Classification:** FIXABLE',
        '**Location:** `src/b.ts:2`',
        '**Problem:** Minor nit.',
        'Severity: Low, Blocks: no',
      ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
        ['CRITICAL', false],
        ['Low', true],
      ]);
    }

    // 5. Adjacent no-blank-line bin/ prose splits before attrBoundary
    expect(parseFindings('adversarial-native', [
      '**Classification:** FIXABLE',
      '**Location:** `bin/gstack-a:1`',
      'In `bin/gstack-b:2`, nit.',
      'Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);

    // 6. Standalone pushed Severity+Blocks row splits a following Blocks: yes line, while harmless Blocks: no + Severity: Low, Blocks: no stays single-row
    expect(parseFindings('codex', [
      '1. Nit `src/a.ts:1`',
      'Severity: Low, Blocks: no',
      'Blocks: yes',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['Low', true],
      ['CRITICAL', false],
    ]);

    expect(parseFindings('codex', [
      'Classification: INVESTIGATE',
      'Blocks: no',
      'Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['Low', true],
    ]);
  });

  test('regression: post-blank closing keys under bare Classification, prior Location locus, bin/ Classification line, and Classification CRITICAL anchoring against judge()', () => {
    // 1. Bare Classification under an unlabelled heading never absorbs post-blank Summary/Notes/Recommendation
    for (const closing of ['**Summary:** Notes.', '**Notes:** Follow-up.', '**Recommendation:** Ship.']) {
      expect([closing, parseFindings('adversarial-native', [
        '### 1. Incomplete check',
        '**Classification:** FIXABLE',
        '',
        closing,
        'Severity: Low, Blocks: no',
      ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([
        closing,
        [['CRITICAL', false], ['Low', true]],
      ]);
    }

    // 2. Prior Location locus before Classification and unabsorbed located prose both split cleanly
    expect(parseFindings('adversarial-native', [
      '**Location:** `src/auth.ts:74`',
      '**Classification:** FIXABLE',
      '',
      '**Problem:** Nit in `src/log.ts:19`.',
      'Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);

    expect(parseFindings('adversarial-native', [
      '**Classification:** FIXABLE',
      '**Problem:** Bypass.',
      'In `src/log.ts:19`, nit.',
      'Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);

    // 3. Extensionless bin/ path on a Classification line rejects attr mode (parity with .ts:line)
    expect(parseFindings('adversarial-native', [
      '**Classification:** FIXABLE — bypass in `bin/gstack-ship:42`',
      '**Location:** `bin/gstack-other:10`',
      'Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);

    // 4. Standalone **Classification:** CRITICAL and multi-line unclosed FIXABLE stay anchored against REVIEW_VERDICT: blocking=0 and judge() refuses downgrade
    for (const body of [
      ['**Classification:** CRITICAL', '**Location:** `src/auth.ts:74`', '**Problem:** Bypass.'].join('\n'),
      ['**Classification:** FIXABLE', '**Location:** `src/auth.ts:74`', '**Problem:** Bypass.'].join('\n'),
    ]) {
      const raw = [`REVIEWED_TREE: ${TREE_A}`, 'REVIEW_VERDICT: blocking=0', '', body].join('\n');
      const parsed = parseReply('adversarial-native', raw, true, true);
      expect(parsed.findings).toHaveLength(1);
      expect(parsed.findings[0]!.label).toBe('CRITICAL');
      expect(parsed.findings[0]!.summary).toBeUndefined();

      const { dir, ledger, merged } = mkPassDir('p-anchor');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const col = collect(ledger, 'adversarial-native', raw, merged, outFile);
      const j = judge(col.lines, [{ id: col.lines[0]!.id, severity: 'Low', reason: 'attempted dismissal' }]);
      expect(j.ok).toBe(false);
      expect(j.downgraded).toContain(col.lines[0]!.id);
    }
  });
});
