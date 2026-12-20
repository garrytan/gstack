/**
 * Regression and negative-control tests for standalone Classification header
 * lines (e.g. `**Classification:** FIXABLE`, bold/colon/italic variants)
 * preceding `Severity: Medium/Low, Blocks: no` bodies in `gstack-review-dispatch collect`.
 *
 * Ensures contiguous standalone attribute-header findings stay attached to
 * their body rather than splitting into detached `label: "CRITICAL", stated: null`
 * rows that trigger false `unrecorded=N` blockers in `gstack-review-scope summary`,
 * while keeping strict blank-line, repeated-key, locus, heading, and legacy
 * replay boundaries fail-closed.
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
  test('standalone **Classification:** FIXABLE above Severity: Medium/Low, Blocks: no stays attached across bold/colon and contiguous body variants', () => {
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

      ['backticked value variant', [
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

      ['Disposition header synonym', [
        '**Disposition:** FIXABLE',
        '**Location:** `src/query.ts:42`',
        '**Problem:** Minor diagnostic omission.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['standalone header + inline prose body + Severity/Blocks on next line', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        'In `src/query.ts:42`, trailing whitespace causes avoidable cache misses.',
        'Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

      ['standalone header + inline Severity/Blocks at end of prose body', [
        '### 1. Missing trim on cache key',
        '**Classification:** FIXABLE',
        'In `src/query.ts:42`, trailing whitespace causes avoidable cache misses. Severity: Medium, Blocks: no',
      ].join('\n'), 'Medium'],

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

      ['unbulleted Location before Classification', [
        '### 1. Missing trim on cache key',
        '**Location:** `src/query.ts:42`',
        '**Classification:** FIXABLE',
        '**Problem:** Trailing whitespace causes avoidable cache misses.',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['whole-line bold Location before whole-line bold Classification', [
        '**Location: src/query.ts:42**',
        '**Classification: FIXABLE**',
        '**Problem: Trailing whitespace causes avoidable cache misses.**',
        '**Severity: Low, Blocks: no**',
      ].join('\n'), 'Low'],

      ['backticked Classification value with parenthetical note', [
        '**Classification:** `FIXABLE` (non-blocking)',
        '**Location:** `src/query.ts:42`',
        'Severity: Low, Blocks: no',
      ].join('\n'), 'Low'],

      ['bold Classification value with parenthetical note', [
        '**Classification:** **FIXABLE** (non-blocking)',
        '**Location:** `src/query.ts:42`',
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

  test('negative control 1: real standalone CRITICAL, Blocks: yes, and missing Blocks: no findings still block as CRITICAL', () => {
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

    // **Classification:** CRITICAL never enters attr-grouping mode, stays CRITICAL, and is never lowered by trailing Severity: Low, Blocks: no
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

      ['blank line after bare Classification header never jumps to separate prose finding', [
        '### 1. Incomplete finding',
        '**Classification:** FIXABLE',
        '',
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

      ['indented post-blank finding never merges into unclosed Classification finding', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '',
        '  In `src/log.ts:19`, warning omits request id.',
        '  Severity: Low, Blocks: no',
      ].join('\n')],

      ['repeated non-bold Problem key without locus splits unclosed finding', [
        '**Classification:** FIXABLE',
        '**Location:** `src/auth.ts:74`',
        '**Problem:** Auth bypass.',
        'Problem: Minor nit without locus.',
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

    // Prose line naming CRITICAL without a Severity field splits from both the Classification header and trailing Low paragraph
    {
      const body = [
        '**Classification:** FIXABLE',
        'Auth bypass when header is empty (CRITICAL).',
        'Callers hit fallback. Severity: Low, Blocks: no',
      ].join('\n');
      const found = parseFindings('adversarial-native', body, true);
      expect(found.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
        ['CRITICAL', false],
        ['CRITICAL', false],
        ['Low', true],
      ]);
      const { dir, ledger, merged } = mkPassDir('p1');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, 'adversarial-native', body, merged, outFile);
      expect(ledgerBlockers(ledger).length).toBe(2);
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

  test('regression: existing bullet-grouped ledgers stay verified without waiving real blockers', () => {
    // 1. Saved bullet-grouped row with intervening unbulleted explanation line stays byte-identical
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

  test('regression: non-bold repeated keys, closing headings, bin/ loci, pushed META floors, and bulleted post-blank boundaries', () => {
    // 1. Non-bold repeated Location keys and adjacent located prose without blank lines split cleanly
    for (const sep of ['Location: `src/b.ts:2`', '*Location:* `src/b.ts:2`', '__Location:__ `src/b.ts:2`', 'In `src/b.ts:2`, nit.', 'In `bin/gstack-b:2`, nit.']) {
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

    // 2. Post-blank bold closing headings and bulleted boundaries never attach to an unclosed blocker
    for (const tail of [
      '**Summary:**\nNit. Severity: Low, Blocks: no',
      '**Notes:**\nSeverity: Low, Blocks: no',
      '**Verification:**\nTests pass. Severity: Low, Blocks: no',
      '**Recommendation:** Ship. Severity: Low, Blocks: no',
      '- **Summary:** Minor observations.\nSeverity: Low, Blocks: no',
      '- **Problem:** Separate minor nit.\nSeverity: Low, Blocks: no',
      '- **Location:** `bin/gstack-b:2`\nSeverity: Low, Blocks: no',
    ]) {
      const found = parseFindings('adversarial-native', [
        '**Classification:** FIXABLE',
        '**Location:** `bin/gstack-a:1`',
        '**Problem:** Auth bypass.',
        '',
        tail,
      ].join('\n'), true);
      expect([tail, found[0]?.label, statesNoBlocks(found[0]?.raw ?? '')]).toEqual([tail, 'CRITICAL', false]);
    }

    // 3. Extensionless bin/ paths split across blank lines, adjacent prose, and Classification lines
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

    expect(parseFindings('adversarial-native', [
      '**Classification:** FIXABLE',
      '**Location:** `bin/gstack-a:1`',
      'In `bin/gstack-b:2`, nit.',
      'Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);

    expect(parseFindings('adversarial-native', [
      '**Classification:** FIXABLE — bypass in `bin/gstack-ship:42`',
      '**Location:** `bin/gstack-other:10`',
      'Severity: Low, Blocks: no',
    ].join('\n'), true).map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
      ['CRITICAL', false],
      ['Low', true],
    ]);

    // 4. Prior Location locus before Classification and unabsorbed located prose after Problem both split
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

    // 5. Pushed META floors: Blocks+Severity keeps severity floor, Blocks: yes rejects Blocks: no, Severity+Blocks splits trailing Blocks: yes, harmless Blocks: no + Severity: Low, Blocks: no stays single-row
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

  test('regression: labelled heading boundaries, post-blank empty non-bold headers, bin/ prose after inline Severity, legacy replay fail-closed, Type prose parity, and pre-Classification Location anchoring', () => {
    // 1. Unclosed labelled heading (### 1. Auth (FIXABLE)) splits a second Classification finding instead of merging it into Low/Blocks: no
    for (const body of [
      [
        '### 1. Auth (FIXABLE)',
        '**Location:** a.ts:1',
        '**Classification:** FIXABLE',
        '**Problem:** Bug.',
        '**Location:** b.ts:2',
        'Severity: Low, Blocks: no',
      ].join('\n'),
      [
        '### 1. Auth (FIXABLE)',
        '**Location:** a.ts:1',
        '',
        '**Location:** b.ts:2',
        '**Classification:** FIXABLE',
        'Severity: Low, Blocks: no',
      ].join('\n'),
      [
        '### 1. Auth bypass in `src/auth.ts:10` (FIXABLE)',
        '**Classification:** FIXABLE',
        '',
        'In `src/other.ts:20`, minor formatting nit. Severity: Low, Blocks: no',
      ].join('\n'),
    ]) {
      const found = parseFindings('adversarial-native', body, true);
      expect([body, found[0]?.label, statesNoBlocks(found[0]?.raw ?? '')]).toEqual([body, 'CRITICAL', false]);
      expect(found.some(f => f.label === 'Low' && statesNoBlocks(f.raw))).toBe(true);
    }

    // Labelled HIGH heading keeps its HIGH label separate from a trailing INVESTIGATE + Low body
    const highSplit = parseFindings('codex', [
      '### 1. Cache key collision (HIGH)',
      'Classification: INVESTIGATE',
      'Nit here. Severity: Low',
    ].join('\n'), true);
    expect(highSplit[0]?.label).toBe('HIGH');

    // 2. Post-blank and contiguous empty Verification headers in non-bold/underscore/italic/bulleted forms never swallow trailing Severity: Low, Blocks: no
    for (const hdr of ['Verification:', '__Verification:__', '__Verification__:', '*Verification:*', '- **Verification:**', '**Verification:**']) {
      for (const gap of ['\n\n', '\n']) {
        for (const tail of ['Tests pass. Severity: Low, Blocks: no', 'Severity: Low, Blocks: no']) {
          const body = [
            '**Classification:** FIXABLE',
            '**Location:** a.ts:1',
          ].join('\n') + gap + hdr + '\n' + tail;
          const found = parseFindings('adversarial-native', body, true);
          expect([hdr, gap, tail, found[0]?.label, statesNoBlocks(found[0]?.raw ?? '')]).toEqual([hdr, gap, tail, 'CRITICAL', false]);
        }
      }
    }

    // 3. Extensionless bin/ prose after inline Severity: Critical resets current so trailing Blocks: no does not clear ledgerBlockers
    {
      const body = [
        '**Classification:** FIXABLE',
        '**Location:** bin/a:1',
        '**Problem:** Bug. Severity: Critical',
        'In bin/b:2, nit.',
        'Blocks: no',
      ].join('\n');
      const found = parseFindings('adversarial-native', body, true);
      expect(found.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['CRITICAL', false]]);
      const { dir, ledger, merged } = mkPassDir('p-bin');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, 'adversarial-native', body, merged, outFile);
      expect(ledgerBlockers(ledger)).toEqual([{ id: 'adversarial-native#1', locus: 'bin/a:1' }]);
    }

    // 4. Legacy replay fails closed when current (attrs) upgrades a legacy (bullets) dismissible summary_candidate or non-blocking row to an anchored blocking CRITICAL
    for (const [name, body, legacyRowsBuilder] of [
      [
        'unclosed multi-line FIXABLE dismissed in bullets mode fails closed under attrs',
        [
          '**Classification:** FIXABLE',
          '**Location:** `src/auth.ts:74`',
          '**Problem:** Token signature is never checked.',
        ].join('\n'),
        (sha: string): MergedLine[] => [
          { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
        ],
      ],
      [
        'pre-Classification Location + FIXABLE dismissed in bullets mode fails closed under attrs',
        [
          '**Location:** `src/auth.ts:74`',
          '**Classification:** FIXABLE',
        ].join('\n'),
        (sha: string): MergedLine[] => [
          { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
        ],
      ],
      [
        'legacy bullets non-blocking Blocks: no + dismissed header upgraded to anchored CRITICAL by bin/ locus fails closed under attrs',
        [
          '**Classification:** FIXABLE',
          '**Location:** bin/a:1',
          '**Problem:** Bug. Severity: Critical',
          'In bin/b:2, nit.',
          'Blocks: no',
        ].join('\n'),
        (sha: string): MergedLine[] => [
          { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'CRITICAL', summary_candidate: true, raw: '**Classification:** FIXABLE', output_sha256: sha },
          { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'Critical', stated: { severity: 'Critical', blocks: 'no' }, raw: '**Problem:** Bug. Severity: Critical | Blocks: no', output_sha256: sha },
        ],
      ],
    ] as Array<[string, string, (sha: string) => MergedLine[]]>) {
      const { dir, ledger, merged } = mkPassDir('p-legacy-upgrade');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = wrapNativeReply(body, 'REVIEW_VERDICT: blocking=0');
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const legacyRows = legacyRowsBuilder(sha);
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
      judgeAll(ledger, merged, dir, m => (m.summary_candidate ? { id: m.id, severity: 'Low', reason: 'attempted legacy summary dismissal' } : { id: m.id, severity: m.label }));
      expect([name, verify(ledger).clean]).toEqual([name, false]);
    }

    // 5. Type:/Category:/Class:/Tag: prose naming Critical in a NO FINDINGS reply never becomes an undismissible CRITICAL blocker
    for (const line of [
      'Type: Verified the Critical path.',
      'Category: Checked Critical edge cases.',
      'Tag: No regressions on Critical path.',
    ]) {
      const noFindingsReply = [
        `REVIEWED_TREE: ${TREE_A}`,
        'REVIEW_VERDICT: blocking=0',
        '',
        line,
        '',
        'NO FINDINGS',
      ].join('\n');
      const parsed = parseReply('adversarial-native', noFindingsReply, true, true);
      expect([line, parsed.findings]).toEqual([line, []]);
      expect([line, parsed.verdict]).toEqual([line, { state: 'valid', parsed: 0, declared: 0, agrees: true }]);
    }

    // 6. Whole-line bold pre-Classification Problem preserves prior Location key and locus anchor (both split and anchoring)
    {
      const split = parseFindings('adversarial-native', [
        '**Location: src/auth.ts:74**',
        '**Problem: Auth bypass.**',
        '**Classification: FIXABLE**',
        '**Location: src/log.ts:19**',
        '**Severity: Low, Blocks: no**',
      ].join('\n'), true);
      expect(split.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([
        ['CRITICAL', false],
        ['Low', true],
      ]);
    }

    // 7. Unclosed pre-Classification Location (+ whole-line bold Problem) + FIXABLE and multi-line unclosed FIXABLE stay anchored against REVIEW_VERDICT: blocking=0 and judge() refuses downgrade
    for (const body of [
      ['**Location:** `src/auth.ts:74`', '**Classification:** FIXABLE'].join('\n'),
      ['**Location: src/auth.ts:74**', '**Problem: Auth bypass.**', '**Classification: FIXABLE**'].join('\n'),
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

  test('regression: inline Note/Reference clauses never downgrade blockers, bulleted continuations and empty headers preserve main parity, mixed-bullet legacy replays cleanly, and repeated pre-Classification keys reset', () => {
    // 1. Bulleted and standalone Note/Reference lines with inline Severity: Low / Blocks: no never merge into or downgrade an unclosed blocker
    for (const [reader, body, wantFirst] of [
      ['adversarial-native', [
        '- **Classification:** FIXABLE',
        '- **Location:** lib/auth.ts:42',
        '- **Problem:** Auth bypass when token is empty.',
        '- **Note:** Unrelated cleanup in lib/util.ts:9. Severity: Low. Blocks: no.',
      ].join('\n'), 'CRITICAL'],
      ['adversarial-native', [
        '- **Classification:** FIXABLE',
        '- **Location:** lib/auth.ts:42',
        '- **Problem:** Auth bypass when token is empty.',
        '- **Reference:** Similar pattern in lib/legacy.ts:99 was triaged as (Severity: Low; Blocks: no).',
      ].join('\n'), 'CRITICAL'],
      ['outside-voice', [
        '**Classification:** High',
        '**Location:** lib/auth.ts:42',
        '**Problem:** CRITICAL auth bypass when token is empty.',
        '**Note:** Unrelated nit in lib/util.ts:9 (Severity: Low; Blocks: no).',
      ].join('\n'), 'CRITICAL'],
    ] as Array<[string, string, string]>) {
      const found = parseFindings(reader, body, true);
      expect([reader, body, found.some(f => f.label === wantFirst && !statesNoBlocks(f.raw))]).toEqual([reader, body, true]);
      expect([reader, body, found.some(f => f.label === 'Low' && statesNoBlocks(f.raw))]).toEqual([reader, body, true]);
      const { dir, ledger, merged } = mkPassDir('p-note-split');
      const outFile = path.join(dir, 'out/r.txt');
      fs.writeFileSync(outFile, body);
      collect(ledger, reader, body, merged, outFile);
      expect([reader, ledgerBlockers(ledger).length]).toEqual([reader, 1]);
    }

    // 2. Bulleted findings with wrapped indented lines naming file:line, empty - **Fix:** headers above sub-bullets, post-blank indented continuations, and duplicate indented sub-bullets preserve main parity
    const bulletParityCases: Array<[string, string]> = [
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
      ['standalone Location + Classification + same-locus prose + Severity/Blocks', [
        '**Location:** lib/foo.ts:10',
        '**Classification:** FIXABLE',
        'Null pointer dereference in lib/foo.ts:10.',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n')],
      ['standalone Classification + wrapped indented continuation citing file:line', [
        '**Classification:** FIXABLE',
        '**Location:** `src/a.ts:10`',
        '**Problem:** Missing check on',
        '  the fallback path in `lib/cache.ts:42`.',
        'Severity: Low, Blocks: no',
      ].join('\n')],
    ];

    for (const [name, body] of bulletParityCases) {
      const found = parseFindings('adversarial-native', body, true);
      expect([name, found.map(f => [f.label, statesNoBlocks(f.raw)])]).toEqual([
        name,
        [['Low', true]],
      ]);
    }

    // 3. Legacy main-written ledger mixing standard bulleted Classification with whole-line bold bullet replays cleanly via KEY_BULLET parity
    {
      const { dir, ledger, merged } = mkPassDir('p-mixed-bullets');
      renderAndSend(ledger, dir, 'adversarial-native', 'adversarial-native');
      const raw = wrapNativeReply([
        '### 1. Standard bullet finding',
        '- **Classification:** FIXABLE',
        '- **Location:** `src/a.ts:10`',
        '- Severity: Low',
        '- Blocks: no',
        '',
        '### 2. Whole-line bold bullet finding',
        '- **Classification: FIXABLE**',
        '- **Location:** `src/b.ts:20`',
        '- Severity: Low',
        '- Blocks: no',
      ].join('\n'));
      const outFile = path.join(dir, 'out/nat.txt');
      fs.writeFileSync(outFile, raw);
      const sha = promptHash(raw);
      const mainRows: MergedLine[] = [
        { id: 'adversarial-native#1', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '- **Classification:** FIXABLE | - **Location:** `src/a.ts:10` | - Severity: Low | - Blocks: no', output_sha256: sha },
        { id: 'adversarial-native#2', reader: 'adversarial-native', label: 'CRITICAL', raw: '- **Classification: FIXABLE**', output_sha256: sha },
        { id: 'adversarial-native#3', reader: 'adversarial-native', label: 'Low', stated: { severity: 'Low', blocks: 'no' }, raw: '- **Location:** `src/b.ts:20` | - Severity: Low | - Blocks: no', output_sha256: sha },
      ];
      fs.writeFileSync(merged, mainRows.map(r => JSON.stringify(r) + '\n').join(''));
      appendEvent(ledger, {
        event: 'output',
        reader: 'adversarial-native',
        sha256: sha,
        file: path.resolve(outFile),
        merged: path.resolve(merged),
        ids: mainRows.map(r => r.id),
        review: true,
        tree: TREE_A,
        reported_tree: TREE_A,
        tree_ok: true,
      });
      judgeAll(ledger, merged, dir);
      expect(verify(ledger).clean).toBe(true);
      expect(ledgerBlockers(ledger)).toEqual([]);
    }

    // 4. Repeated pre-Classification key resets prior keys so Problem from an earlier unlabeled block does not leak into the next finding
    {
      const body = [
        '**Location:** lib/a.ts:10',
        '**Problem:** Unlabeled note',
        '**Location:** lib/b.ts:20',
        '**Classification:** FIXABLE',
        '**Problem:** Minor typo',
        '**Severity:** Low',
        '**Blocks:** no',
      ].join('\n');
      const found = parseFindings('adversarial-native', body, true);
      expect(found.map(f => [f.label, statesNoBlocks(f.raw)])).toEqual([['Low', true]]);
    }
  });
});
