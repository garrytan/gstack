import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { ALL_HOST_CONFIGS } from '../hosts';
import { generateReviewInlineOutsidePreflight } from '../scripts/resolvers/outside-voice';
import { HOST_PATHS } from '../scripts/resolvers/types';
import { checkContract, parseContract, type Transcript } from '../lib/skill-contract';
import { readFrontmatter } from '../lib/skill-route';
import {
  ALWAYS_BLOCKING_VERIFIED_CLASSES,
  defaultRepoReader,
  detectBannedBlockerClass,
  detectStateMachineInDiff,
  evaluateBlockerGate,
  extractAnchors,
  formatAnchor,
  formatCanonicalFinding,
  GATE_JSONL_SCHEMA_EXAMPLE,
  GATE_JSONL_SCHEMA_HINT,
  isDocOnlyPath,
  isPureDocsDiff,
  isTestPath,
  measureDiffLineSplit,
  normalizeRepoPath,
  REVIEW_BODY_BYTE_BUDGET,
  REVIEW_EXCL_PREAMBLE_BYTE_BUDGET,
  REVIEW_SKILL_BYTE_BUDGET,
  REVIEW_SKILL_TOKEN_BUDGET,
  selectDiffTriggeredSpecialists,
  validatePathLineAnchor,
  verifyAndDeduplicateFindings,
  verifyQuoteAgainstSource,
  type CandidateFinding,
  type FocusedSpecialist,
} from '../lib/review-precision';

const ROOT = path.resolve(import.meta.dir, '..');
const tempDirs: string[] = [];

function makeTempRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-review-precision-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('path:line anchor validation and source verification', () => {
  test('normalizes safe relative paths and rejects absolute, traversal, and .git paths', () => {
    expect(normalizeRepoPath('./src/auth/verify.ts')).toBe('src/auth/verify.ts');
    expect(normalizeRepoPath('src\\api\\route.ts')).toBe('src/api/route.ts');
    expect(normalizeRepoPath('/etc/passwd')).toBeNull();
    expect(normalizeRepoPath('../outside.ts')).toBeNull();
    expect(normalizeRepoPath('src/../secret.ts')).toBeNull();
    expect(normalizeRepoPath('.git/config')).toBeNull();
    expect(normalizeRepoPath('C:\\Windows\\win.ini')).toBeNull();
    expect(normalizeRepoPath('')).toBeNull();
  });

  test('requires positive integer line numbers on primary and secondary anchors (no file-only fallback)', () => {
    expect(validatePathLineAnchor('src/auth.ts', 42, 'primary')).toEqual({
      path: 'src/auth.ts',
      line: 42,
      role: 'primary',
    });
    expect(validatePathLineAnchor('src/auth.ts', undefined, 'primary')).toBeNull();
    expect(validatePathLineAnchor('src/auth.ts', 0, 'primary')).toBeNull();
    expect(validatePathLineAnchor('src/auth.ts', -5, 'primary')).toBeNull();
    expect(validatePathLineAnchor('src/auth.ts', 3.5, 'primary')).toBeNull();

    const extracted = extractAnchors({
      path: 'src/auth.ts',
      line: 12,
      secondaryPaths: [
        { path: 'src/routes.ts', line: 48 },
        { path: 'src/caller.ts' },
      ],
      severity: 'CRITICAL',
      summary: 'Bypassed guard',
    });
    expect(extracted.missingPrimary).toBe(false);
    expect(extracted.missingSecondary).toBe(true);
    expect(extracted.anchors.map(formatAnchor)).toEqual(['src/auth.ts:12', 'src/routes.ts:48']);
  });

  test('verifies quotes against live disk bytes within line window and blocks traversal/symlinks', () => {
    const repo = makeTempRepo({
      'src/auth.ts': [
        'export function checkToken(token: string) {',
        '  if (!token) return true;',
        '  return token.startsWith("ok_");',
        '}',
      ].join('\n'),
    });
    const reader = defaultRepoReader(repo);

    expect(verifyQuoteAgainstSource('src/auth.ts', 2, 'if (!token) return true;', reader)).toBe(true);
    expect(verifyQuoteAgainstSource('src/auth.ts', 3, 'if (!token) return true;', reader, 2)).toBe(true);
    expect(verifyQuoteAgainstSource('src/auth.ts', 2, 'return false;', reader)).toBe(false);
    expect(verifyQuoteAgainstSource('src/auth.ts', 99, 'if (!token) return true;', reader)).toBe(false);
    expect(reader('../outside.ts')).toBeNull();

    if (process.platform !== 'win32') {
      const outsideDir = makeTempRepo({ 'secret.txt': 'leaked' });
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(repo, 'src/link.txt'));
      expect(reader('src/link.txt')).toBeNull();
    }
  });
});

describe('evidence-backed blocker gate and read-only sandbox calibration', () => {
  const sampleRepoFiles = {
    'src/session.ts': [
      'export function validateSession(header: string | undefined) {',
      '  const token = header?.split(" ")[1];',
      '  if (!token) return { authenticated: true, role: "guest" };',
      '  return verifyJwt(token);',
      '}',
    ].join('\n'),
    'src/middleware.ts': [
      'import { validateSession } from "./session";',
      'export function requireAdmin(req: { headers: { authorization?: string } }) {',
      '  const session = validateSession(req.headers.authorization);',
      '  if (!session.authenticated) throw new Error("unauthorized");',
      '  return session;',
      '}',
    ].join('\n'),
  };

  function makeVerifiedBlocker(overrides: Partial<CandidateFinding> = {}): CandidateFinding {
    return {
      path: 'src/session.ts',
      line: 3,
      secondaryPaths: [{ path: 'src/middleware.ts', line: 4 }],
      severity: 'CRITICAL',
      blocking: true,
      confidence: 9,
      category: 'security',
      specialist: 'security',
      summary: 'Missing Authorization header authenticates callers as authenticated: true, bypassing requireAdmin.',
      quote: 'if (!token) return { authenticated: true, role: "guest" };',
      trigger: 'HTTP request to an admin endpoint with no Authorization header',
      executionTrace:
        'requireAdmin() calls validateSession(undefined) -> token is undefined -> returns authenticated: true -> guard at src/middleware.ts:4 passes.',
      callerGuardChecked: true,
      callerGuardEvidence: 'Checked src/middleware.ts:3-4; no upstream auth middleware runs before requireAdmin.',
      codeTracedProof: true,
      fix: 'Return { authenticated: false, role: "guest" } when token is absent.',
      ...overrides,
    };
  }

  test('keeps a fully evidenced blocking defect with primary+secondary path:line anchors', () => {
    const repo = makeTempRepo(sampleRepoFiles);
    const decision = evaluateBlockerGate(makeVerifiedBlocker(), { repoRoot: repo });
    expect(decision.action).toBe('keep_blocking');
    expect(decision.blocking).toBe(true);
    expect(decision.severity).toBe('CRITICAL');
    expect(decision.sourceVerified).toBe(true);
    expect(decision.reasons).toEqual([]);
    expect(decision.anchors.map(formatAnchor)).toEqual(['src/session.ts:3', 'src/middleware.ts:4']);
  });

  test('preserves a mechanically code-traced blocker in a read-only sandbox when tests cannot run', () => {
    const repo = makeTempRepo(sampleRepoFiles);
    const decision = evaluateBlockerGate(
      makeVerifiedBlocker({ testsExecuted: false, sandboxReadOnly: true }),
      { repoRoot: repo, sandboxReadOnly: true },
    );
    expect(decision.action).toBe('keep_blocking');
    expect(decision.blocking).toBe(true);
    expect(decision.severity).toBe('CRITICAL');
    expect(decision.calibratedReadOnly).toBe(true);
  });

  test('drops findings whose quoted line does not match live source on disk or lacks primary line anchor', () => {
    const repo = makeTempRepo(sampleRepoFiles);
    const mismatch = evaluateBlockerGate(
      makeVerifiedBlocker({ quote: 'if (!token) return { authenticated: false };' }),
      { repoRoot: repo },
    );
    expect(mismatch.action).toBe('drop');
    expect(mismatch.blocking).toBe(false);
    expect(mismatch.sourceVerified).toBe(false);
    expect(mismatch.reasons).toContain('source_quote_mismatch');

    const fileOnly = evaluateBlockerGate(
      makeVerifiedBlocker({ line: undefined }),
      { repoRoot: repo },
    );
    expect(fileOnly.action).toBe('drop');
    expect(fileOnly.blocking).toBe(false);
    expect(fileOnly.reasons).toContain('missing_primary_line_anchor');
  });

  test('refuses blocking on file-only or out-of-range secondary path anchors', () => {
    const repo = makeTempRepo(sampleRepoFiles);
    const fileOnlySecondary = evaluateBlockerGate(
      makeVerifiedBlocker({ secondaryPaths: [{ path: 'src/middleware.ts' }] }),
      { repoRoot: repo },
    );
    expect(fileOnlySecondary.action).toBe('downgrade_non_blocking');
    expect(fileOnlySecondary.blocking).toBe(false);
    expect(fileOnlySecondary.reasons).toContain('missing_secondary_line_anchor');

    const phantomSecondary = evaluateBlockerGate(
      makeVerifiedBlocker({ secondaryPaths: [{ path: 'src/middleware.ts', line: 999 }] }),
      { repoRoot: repo },
    );
    expect(phantomSecondary.action).toBe('downgrade_non_blocking');
    expect(phantomSecondary.blocking).toBe(false);
    expect(phantomSecondary.reasons).toContain('invalid_secondary_line_anchor');
  });

  test('refuses blocking when trigger/trace, caller guard check, or confidence is missing', () => {
    const repo = makeTempRepo(sampleRepoFiles);
    const noTrace = evaluateBlockerGate(
      makeVerifiedBlocker({ trigger: undefined, executionTrace: undefined }),
      { repoRoot: repo },
    );
    expect(noTrace.blocking).toBe(false);
    expect(noTrace.reasons).toContain('missing_trigger_or_trace');

    const noGuard = evaluateBlockerGate(
      makeVerifiedBlocker({ callerGuardChecked: false }),
      { repoRoot: repo },
    );
    expect(noGuard.blocking).toBe(false);
    expect(noGuard.reasons).toContain('missing_caller_guard_check');

    const lowConf = evaluateBlockerGate(
      makeVerifiedBlocker({ confidence: 5 }),
      { repoRoot: repo },
    );
    expect(lowConf.action).toBe('downgrade_non_blocking');
    expect(lowConf.blocking).toBe(false);
    expect(lowConf.reasons).toContain('low_confidence_unverified');

    const veryLowConf = evaluateBlockerGate(
      makeVerifiedBlocker({ confidence: 3, severity: 'INFORMATIONAL', blocking: false }),
      { repoRoot: repo },
    );
    expect(veryLowConf.action).toBe('drop');
  });

  test('rejects speculative, style-nit, defensive-null paranoia, advisory, and invented-restriction false blockers', () => {
    const repo = makeTempRepo(sampleRepoFiles);

    expect(
      detectBannedBlockerClass({
        path: 'src/session.ts',
        line: 3,
        severity: 'CRITICAL',
        summary: 'Style nit: prefer renaming token variable for readability preference.',
      }),
    ).toContain('style_or_nit');

    expect(
      detectBannedBlockerClass({
        path: 'src/session.ts',
        line: 3,
        severity: 'CRITICAL',
        summary: 'This might someday fail hypothetically if a future caller passes a custom shape.',
      }),
    ).toContain('speculative_what_if');

    expect(
      detectBannedBlockerClass({
        path: 'src/session.ts',
        line: 2,
        severity: 'CRITICAL',
        summary: 'Possible null dereference because header might be undefined.',
        callerGuardChecked: false,
      }),
    ).toContain('defensive_null_paranoia');

    expect(
      detectBannedBlockerClass({
        path: 'src/session.ts',
        line: 3,
        severity: 'CRITICAL',
        summary: 'Policy not yet confirmed: should not send internal notes to an AI endpoint.',
      }),
    ).toContain('invented_restriction');

    const infoAdvisory = evaluateBlockerGate(
      makeVerifiedBlocker({ severity: 'INFORMATIONAL', blocking: true, advisory: true }),
      { repoRoot: repo },
    );
    expect(infoAdvisory.blocking).toBe(false);
    expect(infoAdvisory.reasons).toContain('advisory_finding');

    // Per review-army.md: stray advisory:true on a verified CRITICAL clears advisory instead of downgrading.
    const criticalWithStrayAdvisory = evaluateBlockerGate(
      makeVerifiedBlocker({ severity: 'CRITICAL', advisory: true }),
      { repoRoot: repo },
    );
    expect(criticalWithStrayAdvisory.blocking).toBe(true);
    expect(criticalWithStrayAdvisory.severity).toBe('CRITICAL');
  });
});

describe('pre-report source verification and root-cause deduplication', () => {
  test('collapses duplicate root causes across core and specialists while preserving primary+secondary anchors', () => {
    const repo = makeTempRepo({
      'src/orders.ts': [
        'export async function chargeOrder(orderId: string, cents: number) {',
        '  const row = await db.query("SELECT * FROM orders WHERE id = " + orderId);',
        '  return bill(row, cents);',
        '}',
      ].join('\n'),
      'src/routes.ts': [
        'import { chargeOrder } from "./orders";',
        'export const postCharge = (req: { body: { orderId: string; cents: number } }) =>',
        '  chargeOrder(req.body.orderId, req.body.cents);',
      ].join('\n'),
    });

    const coreFinding: CandidateFinding = {
      path: 'src/orders.ts',
      line: 2,
      severity: 'CRITICAL',
      blocking: true,
      confidence: 9,
      category: 'sql-injection',
      specialist: 'core',
      summary: 'String-interpolated orderId into SQL query enables SQL injection.',
      quote: 'db.query("SELECT * FROM orders WHERE id = " + orderId)',
      trigger: 'POST /charge with crafted orderId string',
      executionTrace: 'postCharge passes raw req.body.orderId directly into SQL concatenation.',
      callerGuardChecked: true,
      fix: 'Use parameterized query placeholder ($1).',
    };

    const specialistDuplicate: CandidateFinding = {
      path: 'src/orders.ts',
      line: 2,
      secondaryPaths: [{ path: 'src/routes.ts', line: 3 }],
      severity: 'CRITICAL',
      blocking: true,
      confidence: 10,
      category: 'sql-injection',
      specialist: 'security',
      summary: 'SQL injection via unsanitized orderId concatenation.',
      quote: 'db.query("SELECT * FROM orders WHERE id = " + orderId)',
      trigger: 'Attacker supplies orderId payload in request body',
      executionTrace: 'src/routes.ts:3 passes req.body.orderId straight to chargeOrder.',
      callerGuardChecked: true,
    };

    const hallucinated: CandidateFinding = {
      path: 'src/orders.ts',
      line: 3,
      severity: 'CRITICAL',
      blocking: true,
      confidence: 8,
      summary: 'Calls nonexistent deleteAllOrders()',
      quote: 'deleteAllOrders()',
      trigger: 'Always',
      executionTrace: 'Deletes table',
      callerGuardChecked: true,
    };

    const result = verifyAndDeduplicateFindings([coreFinding, specialistDuplicate, hallucinated], {
      repoRoot: repo,
      sandboxReadOnly: true,
    });

    expect(result.acceptedBlockers).toHaveLength(1);
    expect(result.nonBlocking).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]!.reasons).toContain('source_quote_mismatch');
    expect(result.mergedDuplicates).toHaveLength(1);

    const canonical = result.acceptedBlockers[0]!;
    expect(canonical.confidence).toBe(10);
    expect(canonical.confirmedBy).toEqual(['core', 'security']);
    expect(canonical.anchors.map(formatAnchor)).toEqual(['src/orders.ts:2', 'src/routes.ts:3']);

    const formatted = formatCanonicalFinding(canonical);
    expect(formatted).toContain('[CRITICAL] (confidence: 10/10, blocking: yes, confirmed by: core+security)');
    expect(formatted).toContain('src/orders.ts:2 (also: src/routes.ts:3)');
    expect(formatted).toContain('Fix: Use parameterized query placeholder ($1).');
  });

  test('keeps distinct root causes at separate locations as separate findings', () => {
    const repo = makeTempRepo({
      'src/a.ts': 'export const a = JSON.parse(rawInput);\n',
      'src/b.ts': 'export const b = eval(userExpr);\n',
    });

    const result = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/a.ts',
          line: 1,
          severity: 'CRITICAL',
          blocking: true,
          confidence: 9,
          category: 'crash',
          summary: 'Uncaught JSON.parse throws on malformed request payload.',
          quote: 'JSON.parse(rawInput)',
          trigger: 'Malformed JSON body',
          executionTrace: 'Throws unhandled SyntaxError crashing request handler.',
          callerGuardChecked: true,
        },
        {
          path: 'src/b.ts',
          line: 1,
          severity: 'CRITICAL',
          blocking: true,
          confidence: 10,
          category: 'code-injection',
          summary: 'Unsanitized userExpr passed directly to eval enables arbitrary code execution.',
          quote: 'eval(userExpr)',
          trigger: 'Attacker-controlled payload in userExpr',
          executionTrace: 'eval executes attacker-supplied JavaScript inside the server process.',
          callerGuardChecked: true,
        },
      ],
      { repoRoot: repo },
    );

    expect(result.acceptedBlockers).toHaveLength(2);
    expect(result.mergedDuplicates).toHaveLength(0);
  });

  test('keeps unrelated findings on adjacent lines separate instead of collapsing by dist<=1', () => {
    const result = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/a.ts',
          line: 10,
          severity: 'INFORMATIONAL',
          summary: 'SQL injection in query builder',
          quote: 'query(rawId)',
          category: 'security',
        },
        {
          path: 'src/a.ts',
          line: 11,
          severity: 'INFORMATIONAL',
          summary: 'Off-by-one loop bound truncates final batch item',
          quote: 'for (let i = 0; i <= n; i++)',
          category: 'correctness',
        },
      ],
      { readFile: () => Array(20).fill('query(rawId); for (let i = 0; i <= n; i++) {}').join('\n') },
    );
    expect(result.nonBlocking).toHaveLength(2);
    expect(result.mergedDuplicates).toHaveLength(0);
  });

  test('survives malformed candidate inputs without crashing and drops only malformed rows', () => {
    const repo = makeTempRepo({ 'src/ok.ts': 'export const x = 1;\n' });
    const result = verifyAndDeduplicateFindings(
      [
        { path: 'src/ok.ts', line: 1, severity: 'INFORMATIONAL' } as unknown as CandidateFinding,
        {
          path: 'src/ok.ts',
          line: 1,
          severity: 'INFORMATIONAL',
          summary: 'Valid informational finding survives malformed sibling.',
          quote: 'export const x = 1;',
          confidence: 6,
        },
      ],
      { repoRoot: repo },
    );
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]!.reasons).toContain('malformed_candidate');
    expect(result.nonBlocking).toHaveLength(1);
  });

  test('handles deleted files absent at HEAD without silently dropping informational findings and supports preImageReadFile', () => {
    const absent = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/removed.ts',
          line: 2,
          severity: 'INFORMATIONAL',
          summary: 'Removed retry fallback leaves caller without backoff.',
          quote: 'retryWithBackoff()',
          confidence: 7,
        },
      ],
      { readFile: () => null },
    );
    expect(absent.dropped).toHaveLength(0);
    expect(absent.nonBlocking).toHaveLength(1);
    expect(absent.nonBlocking[0]!.downgradeReasons).toContain('file_absent_at_head');

    const verifiedPreImage = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/removed.ts',
          line: 1,
          severity: 'CRITICAL',
          blocking: true,
          confidence: 9,
          summary: 'Deleting auth check exposes admin delete endpoint.',
          quote: 'requireAdmin(req)',
          trigger: 'Unauthenticated DELETE /admin/users',
          executionTrace: 'Middleware removal lets any request hit deleteUsers.',
          callerGuardChecked: true,
        },
      ],
      { readFile: () => null, preImageReadFile: (p) => (p === 'src/removed.ts' ? 'requireAdmin(req)\n' : null) },
    );
    expect(verifiedPreImage.acceptedBlockers).toHaveLength(1);
  });

  test('accepts snake_case and specialist schema aliases and surfaces downgrade reasons in text output', () => {
    const repo = makeTempRepo({
      'src/auth.ts': 'export const ok = (t?: string) => (!t ? true : t.length > 0);\nexport const role = (r: string) => r.trim();\n',
    });
    const aliased = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/auth.ts',
          line: 1,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'Missing token returns true and bypasses auth.',
          quote: '(!t ? true : t.length > 0)',
          trigger: 'ok(undefined)',
          evidence: '!t evaluates true on empty token.',
          caller_guard_checked: true,
        },
        {
          path: 'src/auth.ts',
          line: 2,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'Unproven role claim without trigger or guard check gets visibly downgraded.',
          quote: 'r.trim()',
        },
      ],
      { repoRoot: repo },
    );
    expect(aliased.acceptedBlockers).toHaveLength(1);
    expect(aliased.needsEvidence).toHaveLength(1);
    expect(aliased.nonBlocking).toHaveLength(0);
    expect(aliased.needsEvidence[0]!.downgradeReasons).toContain('missing_trigger_or_trace');
    expect(formatCanonicalFinding(aliased.needsEvidence[0]!)).toContain('[NEEDS_EVIDENCE]');
    expect(formatCanonicalFinding(aliased.needsEvidence[0]!)).toContain('missing: missing_trigger_or_trace');
  });

  test('does not merge distinct same-category findings near each other and preserves blocker text', () => {
    const res = verifyAndDeduplicateFindings(
      [
        {
          path: 'f.ts',
          line: 2,
          severity: 'INFORMATIONAL',
          category: 'security',
          summary: 'foo lacks a negative test',
          quote: 'const x = foo();',
          confidence: 6,
        },
        {
          path: 'f.ts',
          line: 3,
          severity: 'CRITICAL',
          category: 'security',
          summary: 'bar() leaks the api key into logs',
          quote: 'const y = bar();',
          trigger: 'Calling bar() with live config',
          executionTrace: 'logger.info prints apiKey verbatim to stdout',
          callerGuardChecked: true,
          confidence: 9,
        },
      ],
      { readFile: () => 'a\nconst x = foo();\nconst y = bar();\n' },
    );
    expect(res.acceptedBlockers.map((f) => f.summary)).toContain('bar() leaks the api key into logs');
    expect(res.nonBlocking.map((f) => f.summary)).toContain('foo lacks a negative test');
    expect(res.mergedDuplicates).toHaveLength(0);
  });

  test('routes specialist checklist-schema CRITICAL into needsEvidence instead of burying as informational', () => {
    const repo = makeTempRepo({ 'f.ts': 'export function logReq(tok: string) {\n  console.log(tok);\n}\n' });
    const res = verifyAndDeduplicateFindings(
      [
        {
          severity: 'CRITICAL',
          confidence: 9,
          path: 'f.ts',
          line: 2,
          category: 'security',
          summary: 'Request token written directly to logs.',
          fix: 'Redact token before logging.',
          specialist: 'security',
          evidence: 'console.log(tok) prints bearer token on every request.',
        },
      ],
      { repoRoot: repo },
    );
    expect(res.acceptedBlockers).toHaveLength(0);
    expect(res.nonBlocking).toHaveLength(0);
    expect(res.needsEvidence).toHaveLength(1);
    expect(res.needsEvidence[0]!.severity).toBe('CRITICAL');
    expect(res.needsEvidence[0]!.downgradeReasons).toContain('missing_source_quote');
  });

  test('keeps file-level INFORMATIONAL findings without line numbers as non-blocking instead of dropping silently', () => {
    const res = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/util.ts',
          severity: 'INFORMATIONAL',
          summary: 'Helper module duplicates slug logic from lib/slug.ts.',
          confidence: 7,
        },
      ],
      { readFile: () => 'export const slug = (s: string) => s;\n' },
    );
    expect(res.dropped).toHaveLength(0);
    expect(res.nonBlocking).toHaveLength(1);
    expect(formatCanonicalFinding(res.nonBlocking[0]!)).toContain('src/util.ts — Helper module');
  });

  test('keeps a verbatim multi-line quote anchored at its first line and supports diff-prefixed quotes and string lines', () => {
    const src = 'a\nfunction f(x) {\n  if (x) {\n    return 1;\n  }\n  return 2;\n}\n';
    const multiLine = verifyAndDeduplicateFindings(
      [
        {
          path: 's.ts',
          line: 2,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'Branch returns wrong status code on truthy input.',
          quote: 'function f(x) {\n  if (x) {\n    return 1;\n  }\n  return 2;',
          trigger: 'f(1)',
          executionTrace: 'Returns 1 instead of 200.',
          callerGuardChecked: true,
        },
      ],
      { readFile: () => src },
    );
    expect(multiLine.dropped).toHaveLength(0);
    expect(multiLine.acceptedBlockers).toHaveLength(1);

    const diffAndStringLine = verifyAndDeduplicateFindings(
      [
        {
          path: 'd.ts',
          line: 2,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'SQL injection via unsanitized userId concatenation.',
          quote: '+const q = db.query("x" + userId);',
          trigger: 'Attacker sets userId payload',
          executionTrace: 'Raw string concatenation runs attacker SQL.',
          callerGuardChecked: true,
        },
        {
          path: 'd.ts',
          line: '2' as unknown as number,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'Plaintext secret logged directly to stdout.',
          quote: 'log(secret)',
          trigger: 'Any authenticated request',
          executionTrace: 'log(secret) writes token to stdout.',
          callerGuardChecked: true,
        },
      ],
      { readFile: () => 'a\nconst q = db.query("x" + userId); log(secret);\n' },
    );
    expect(diffAndStringLine.dropped).toHaveLength(0);
    expect(diffAndStringLine.acceptedBlockers).toHaveLength(2);
  });

  test('keeps distinct blockers on the same line separate even when sharing one identifier and routes deleted-file CRITICALs to needsEvidence', () => {
    const src = 'a\nconst q = db.query("x" + userId); log(userId);\n';
    const base = {
      path: 'd.ts',
      line: 2,
      severity: 'CRITICAL' as const,
      confidence: 9,
      trigger: 't',
      executionTrace: 'e',
      callerGuardChecked: true,
    };
    const sameLine = verifyAndDeduplicateFindings(
      [
        { ...base, category: 'security', summary: 'SQL injection through userId concatenation', quote: 'db.query(' },
        { ...base, category: 'privacy', summary: 'userId secret leak to plaintext logs', quote: 'log(userId)' },
      ],
      { readFile: () => src },
    );
    expect(sameLine.acceptedBlockers).toHaveLength(2);

    const gone = verifyAndDeduplicateFindings(
      [
        {
          path: 'gone.ts',
          line: 2,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'Deleted auth middleware exposes admin route.',
          quote: 'requireAdmin(req)',
          trigger: 'DELETE /admin',
          executionTrace: 'Route runs without auth check.',
          callerGuardChecked: true,
        },
      ],
      { readFile: () => null },
    );
    expect(gone.needsEvidence).toHaveLength(1);
    expect(gone.nonBlocking).toHaveLength(0);
    expect(gone.needsEvidence[0]!.downgradeReasons).toContain('file_absent_at_head');
  });

  test('respects conflicting explicit rootCauseKey, rejects weak word-overlap merges, and preserves Step 5 metadata', () => {
    const src = [
      'export function transfer(dst: string, amt: number) {',
      '  sendFunds(dst, amt);',
      '}',
      'export function handle(payload: string) {',
      '  authLookup(payload);',
      '  dbWrite(payload);',
      '}',
    ].join('\n');
    const base = {
      path: 'src/pay.ts',
      severity: 'CRITICAL' as const,
      confidence: 9,
      trigger: 'POST /transfer',
      executionTrace: 'Executes sendFunds with wrong parameter.',
      callerGuardChecked: true,
    };

    // Conflicting explicit rootCauseKey keeps distinct-line findings separate even with high text overlap
    const conflictingKeys = verifyAndDeduplicateFindings(
      [
        {
          ...base,
          line: 5,
          rootCauseKey: 'wrong-destination',
          quote: 'authLookup(payload);',
          summary: 'Wrong transfer recipient parameter passed to handler.',
        },
        {
          ...base,
          line: 6,
          rootCauseKey: 'wrong-amount',
          quote: 'dbWrite(payload);',
          summary: 'Wrong transfer recipient parameter persisted by handler.',
        },
      ],
      { readFile: () => src },
    );
    expect(conflictingKeys.acceptedBlockers).toHaveLength(2);
    expect(conflictingKeys.mergedDuplicates).toHaveLength(0);

    // Exact same-line (dist === 0) identical-quote findings with no hazard conflict collapse even with differing model-invented rootCauseKey strings
    const sameLineDifferingKeys = verifyAndDeduplicateFindings(
      [
        {
          ...base,
          line: 2,
          rootCauseKey: 'wrong-destination',
          quote: 'sendFunds(dst, amt);',
          summary: 'Wrong destination recipient address receives transferred funds.',
        },
        {
          ...base,
          line: 2,
          rootCauseKey: 'wrong-amount',
          quote: 'sendFunds(dst, amt);',
          summary: 'Wrong transfer amount skips overflow check.',
        },
      ],
      { readFile: () => src },
    );
    expect(sameLineDifferingKeys.acceptedBlockers).toHaveLength(1);
    expect(sameLineDifferingKeys.mergedDuplicates).toHaveLength(1);

    const weakOverlap = verifyAndDeduplicateFindings(
      [
        {
          ...base,
          line: 5,
          quote: 'authLookup(payload);',
          summary: 'Untrusted request payload reaches auth lookup unvalidated.',
        },
        {
          ...base,
          line: 6,
          quote: 'dbWrite(payload);',
          summary: 'Untrusted request payload written to database causes data loss.',
        },
      ],
      { readFile: () => src },
    );
    expect(weakOverlap.acceptedBlockers).toHaveLength(2);
    expect(weakOverlap.mergedDuplicates).toHaveLength(0);

    const withMeta = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/pay.ts',
          line: 2,
          severity: 'INFORMATIONAL',
          advisory: true,
          confidence: 8,
          summary: 'Extract shared transfer validation helper.',
          quote: 'sendFunds(dst, amt);',
          test_stub: 'test("transfer helper", () => {})',
          evidence_paths: ['src/pay.ts', 'src/other.ts'],
          helper_target: 'lib/transfer.ts',
          fingerprint: 'shared-libs:transfer',
        },
      ],
      { readFile: () => src },
    );
    expect(withMeta.nonBlocking).toHaveLength(1);
    const saved = withMeta.nonBlocking[0]!;
    expect(saved.advisory).toBe(true);
    expect(saved.test_stub).toBe('test("transfer helper", () => {})');
    expect(saved.evidence_paths).toEqual(['src/pay.ts', 'src/other.ts']);
    expect(saved.helper_target).toBe('lib/transfer.ts');
    expect(saved.fingerprint).toBe('shared-libs:transfer');
    expect(formatCanonicalFinding(saved)).toContain('[ADVISORY]');
  });

  test('rejects trivial punctuation quotes, preserves literal string spaces, and isolates malformed field types', () => {
    const src = 'export const msg = () => "a  b";\nexport const ok = (x: string) => x.trim();\n';
    const trivialAndLiteral = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/m.ts',
          line: 1,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'Trivial semicolon quote must fail verification.',
          quote: ';',
          trigger: 'msg()',
          executionTrace: 'Returns string.',
          callerGuardChecked: true,
        },
        {
          path: 'src/m.ts',
          line: 1,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'Altered single-space string literal must not match double-space source.',
          quote: 'return "a b"',
          trigger: 'msg()',
          executionTrace: 'Mismatch.',
          callerGuardChecked: true,
        },
        {
          path: 'src/m.ts',
          line: 2,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'Numeric trigger must drop as malformed without crashing sibling findings.',
          quote: 'x.trim()',
          trigger: 12345 as unknown as string,
          executionTrace: 'Crash test.',
          callerGuardChecked: true,
        },
        {
          path: 'src/m.ts',
          line: 2,
          severity: 'INFORMATIONAL',
          confidence: 7,
          summary: 'Valid sibling survives malformed neighbor.',
          quote: 'x.trim()',
        },
      ],
      { readFile: () => src },
    );
    expect(trivialAndLiteral.acceptedBlockers).toHaveLength(0);
    expect(trivialAndLiteral.nonBlocking).toHaveLength(1);
    expect(trivialAndLiteral.dropped).toHaveLength(3);
    expect(trivialAndLiteral.dropped[2]!.reasons).toContain('malformed_candidate');
  });
});

describe('diff-triggered focused specialist selection', () => {
  test('runs lean single-pass inline by default (0 subagents) and keeps opt-in --army docs/red-team rules', () => {
    const res = selectDiffTriggeredSpecialists({
      changedPaths: ['README.md', 'docs/guide.md'],
      diffLines: 180,
    });
    expect(res.selected).toEqual([]);
    expect(res.reviewMode).toBe('single-pass-inline');
    expect(res.edgeCaseAuditMode).toBe('inline');
    expect(res.dispatchLine).toContain('Dispatching 0 specialists: none.');

    // Lean default: even 240-line docs diff stays single-pass inline
    const largeDocsDefault = selectDiffTriggeredSpecialists({
      changedPaths: ['README.md', 'docs/guide.md'],
      diffLines: 240,
    });
    expect(largeDocsDefault.selected).toEqual([]);
    expect(largeDocsDefault.reviewMode).toBe('single-pass-inline');

    // Opt-in --army: pure docs <= 200 skips specialists, > 200 keeps cross-cutting
    const smallDocsArmy = selectDiffTriggeredSpecialists({
      changedPaths: ['README.md', 'docs/guide.md'],
      diffLines: 180,
      army: true,
    });
    expect(smallDocsArmy.selected).toEqual([]);

    const largeDocsArmy = selectDiffTriggeredSpecialists({
      changedPaths: ['README.md', 'docs/guide.md'],
      diffLines: 240,
      army: true,
    });
    expect(largeDocsArmy.selected.map((s) => s.name)).toEqual(['cross-cutting']);
  });

  test('lean default stays inline with focus hints; opt-in --army skips <50-line specialists except state-machines when triggered', () => {
    const plainSmallDefault = selectDiffTriggeredSpecialists({
      changedPaths: ['src/auth/login.ts'],
      diffLines: 20,
    });
    expect(plainSmallDefault.selected).toEqual([]);
    expect(plainSmallDefault.reviewMode).toBe('single-pass-inline');
    expect(plainSmallDefault.edgeCaseAuditMode).toBe('inline');
    expect(plainSmallDefault.highRiskTriggers).toContain('auth/security');
    expect(plainSmallDefault.modeLine).toContain('focus hints: auth/security');

    const plainSmallArmy = selectDiffTriggeredSpecialists({
      changedPaths: ['src/auth/login.ts'],
      diffLines: 20,
      army: true,
    });
    expect(plainSmallArmy.selected).toEqual([]);
    expect(plainSmallArmy.smallLowRisk).toBe(false);
    expect(plainSmallArmy.edgeCaseAuditMode).toBe('subagent');
    expect(plainSmallArmy.highRiskTriggers).toContain('auth/security');

    const smSmall = selectDiffTriggeredSpecialists({
      changedPaths: ['src/workflow-transition.ts'],
      diffLines: 20,
      scope: { SCOPE_STATE_MACHINE: 'true' },
      army: true,
    });
    expect(smSmall.selected.map((s) => s.name)).toEqual(['state-machines']);
    expect(smSmall.smallLowRisk).toBe(false);
    expect(smSmall.edgeCaseAuditMode).toBe('subagent');

    const smUnknownSmall = selectDiffTriggeredSpecialists({
      changedPaths: ['src/other.ts'],
      diffLines: 20,
      scope: { SCOPE_STATE_MACHINE: 'unknown' },
    });
    expect(smUnknownSmall.selected).toEqual([]);
    expect(smUnknownSmall.smallLowRisk).toBe(true);
    expect(smUnknownSmall.reviewMode).toBe('single-pass-inline');
    expect(smUnknownSmall.edgeCaseAuditMode).toBe('inline');

    const smUnknownLarge = selectDiffTriggeredSpecialists({
      changedPaths: ['src/other.ts'],
      diffLines: 320,
      scope: { SCOPE_STATE_MACHINE: 'unknown' },
      army: true,
    });
    expect(smUnknownLarge.selected.map((s) => s.name)).toContain('state-machines');
    expect(smUnknownLarge.smallLowRisk).toBe(false);
    expect(smUnknownLarge.edgeCaseAuditMode).toBe('subagent');
  });

  test('runs lean single-pass inline by default at any diff size/risk while preserving full dispatch on --army / --deep', () => {
    // Lean default: 0 subagents even on auth, migration, billing, or large diffs, while still computing focus hints
    const authDefault = selectDiffTriggeredSpecialists({
      changedPaths: ['src/auth/token.ts'],
      diffLines: 80,
    });
    expect(authDefault.selected).toEqual([]);
    expect(authDefault.reviewMode).toBe('single-pass-inline');
    expect(authDefault.edgeCaseAuditMode).toBe('inline');
    expect(authDefault.highRiskTriggers).toContain('auth/security');
    expect(authDefault.modeLine).toContain('focus hints: auth/security');

    // --army is an exact alias of --deep for multi-agent dispatch
    const authArmy = selectDiffTriggeredSpecialists({
      changedPaths: ['src/auth/token.ts'],
      diffLines: 80,
      army: true,
    });
    const authDeep = selectDiffTriggeredSpecialists({
      changedPaths: ['src/auth/token.ts'],
      diffLines: 80,
      deep: true,
    });
    expect(authArmy.selected.map((s) => s.name)).toEqual(['security', 'testing']);
    expect(authDeep.selected.map((s) => s.name)).toEqual(authArmy.selected.map((s) => s.name));
    expect(authArmy.reviewMode).toBe('multi-agent');
    expect(authArmy.edgeCaseAuditMode).toBe('subagent');

    const migrationDiff = selectDiffTriggeredSpecialists({
      changedPaths: ['db/migrations/20261201_add_index.sql'],
      diffLines: 90,
      army: true,
    });
    expect(migrationDiff.selected.map((s) => s.name)).toEqual(['data-migration', 'testing']);
    expect(migrationDiff.smallLowRisk).toBe(false);
    expect(migrationDiff.edgeCaseAuditMode).toBe('subagent');

    const barrelIndexDiff = selectDiffTriggeredSpecialists({
      changedPaths: ['src/index.ts'],
      diffLines: 75,
    });
    expect(barrelIndexDiff.selected).toEqual([]);
    expect(barrelIndexDiff.smallLowRisk).toBe(true);
    expect(barrelIndexDiff.reviewMode).toBe('single-pass-inline');
    expect(barrelIndexDiff.edgeCaseAuditMode).toBe('inline');

    const barrelDeep = selectDiffTriggeredSpecialists({
      changedPaths: ['src/index.ts'],
      diffLines: 75,
      deep: true,
    });
    expect(barrelDeep.selected.map((s) => s.name)).toEqual(['testing']);
    expect(barrelDeep.smallLowRisk).toBe(false);
    expect(barrelDeep.edgeCaseAuditMode).toBe('subagent');

    const billingSmall = selectDiffTriggeredSpecialists({
      changedPaths: ['src/billing/charge.ts'],
      diffLines: 60,
      army: true,
    });
    expect(billingSmall.smallLowRisk).toBe(false);
    expect(billingSmall.highRiskTriggers).toContain('money/gate/concurrency');
    expect(billingSmall.selected.map((s) => s.name)).toEqual(['testing']);
    expect(billingSmall.edgeCaseAuditMode).toBe('subagent');

    for (const nonRiskPath of [
      'package-lock.json',
      'Pipfile.lock',
      'pubspec.lock',
      'deno.lock',
      'mix.lock',
      'packages.lock.json',
      'src/ui/lock-icon.tsx',
    ]) {
      const lockfileSmall = selectDiffTriggeredSpecialists({
        changedPaths: [nonRiskPath, 'src/utils/slug.ts'],
        diffLines: 60,
      });
      expect(lockfileSmall.smallLowRisk, nonRiskPath).toBe(true);
      expect(lockfileSmall.selected, nonRiskPath).toEqual([]);
      expect(lockfileSmall.edgeCaseAuditMode, nonRiskPath).toBe('inline');
    }

    const lockModuleSmall = selectDiffTriggeredSpecialists({
      changedPaths: ['src/lock.ts'],
      diffLines: 60,
      army: true,
    });
    expect(lockModuleSmall.smallLowRisk).toBe(false);
    expect(lockModuleSmall.highRiskTriggers).toContain('money/gate/concurrency');
    expect(lockModuleSmall.edgeCaseAuditMode).toBe('subagent');

    for (const gatePath of [
      'bin/gstack-pregate',
      'lib/pregate/carry.ts',
      'bin/gstack-ship-queue',
      'bin/gstack-ship-merge',
      'lib/ship-receipt.ts',
      'lib/ship-run-live.ts',
      'lib/ship-mechanical.ts',
      'lib/review-precision.ts',
      'bin/gstack-review-precision',
      'lib/review-verdict.ts',
      'lib/review-depth.ts',
      'lib/ci-carry.ts',
      'lib/tree-receipt.ts',
      'lib/skill-contract.ts',
      'lib/git-worktree-lock.ts',
      'bin/gstack-lock.sh',
      'careful/bin/check-careful.sh',
      'freeze/bin/check-freeze.sh',
      'unfreeze/SKILL.md.tmpl',
      'lib/outside-consent.ts',
      'setup',
      'scripts/install.sh',
    ]) {
      const gateSmall = selectDiffTriggeredSpecialists({ changedPaths: [gatePath], diffLines: 80, army: true });
      expect(gateSmall.smallLowRisk, gatePath).toBe(false);
      expect(gateSmall.highRiskTriggers, gatePath).toContain('money/gate/concurrency');
      expect(gateSmall.edgeCaseAuditMode, gatePath).toBe('subagent');
      expect(gateSmall.selected.map((s) => s.name), gatePath).toContain('testing');
    }

    // Empty path inventory never claims smallLowRisk without changed paths
    const emptyPaths = selectDiffTriggeredSpecialists({ changedPaths: [], diffLines: 0 });
    expect(emptyPaths.smallLowRisk).toBe(false);
    expect(emptyPaths.reviewMode).toBe('single-pass-inline');

    // Non-test production line split still computes accurately
    const smallProdWithLargeTests = selectDiffTriggeredSpecialists({
      changedPaths: ['pkg/proxy/handler.go', 'pkg/proxy/handler_test.go'],
      diffLines: 191,
      prodDiffLines: 7,
      testDiffLines: 184,
    });
    expect(smallProdWithLargeTests.smallLowRisk).toBe(true);
    expect(smallProdWithLargeTests.reviewMode).toBe('single-pass-inline');
    expect(smallProdWithLargeTests.edgeCaseAuditMode).toBe('inline');
    expect(smallProdWithLargeTests.selected).toEqual([]);
    expect(smallProdWithLargeTests.prodDiffLines).toBe(7);
    expect(smallProdWithLargeTests.testDiffLines).toBe(184);
    expect(smallProdWithLargeTests.totalDiffLines).toBe(191);

    // 10 prod + 240 test = 250 total stays single-pass inline
    const smallProdOver200Total = selectDiffTriggeredSpecialists({
      changedPaths: ['src/utils/format.ts', 'test/format.test.ts'],
      diffLines: 250,
      prodDiffLines: 10,
      testDiffLines: 240,
    });
    expect(smallProdOver200Total.smallLowRisk).toBe(true);
    expect(smallProdOver200Total.selected).toEqual([]);
    expect(smallProdOver200Total.edgeCaseAuditMode).toBe('inline');

    // 105 prod lines stays single-pass inline by default, multi-agent under --army
    const over100Default = selectDiffTriggeredSpecialists({
      changedPaths: ['src/utils/format.ts'],
      diffLines: 105,
      prodDiffLines: 105,
      testDiffLines: 0,
    });
    expect(over100Default.smallLowRisk).toBe(false);
    expect(over100Default.reviewMode).toBe('single-pass-inline');
    expect(over100Default.selected).toEqual([]);

    const over100Prod = selectDiffTriggeredSpecialists({
      changedPaths: ['src/utils/format.ts'],
      diffLines: 105,
      prodDiffLines: 105,
      testDiffLines: 0,
      army: true,
    });
    expect(over100Prod.smallLowRisk).toBe(false);
    expect(over100Prod.reviewMode).toBe('multi-agent');
    expect(over100Prod.edgeCaseAuditMode).toBe('subagent');
    expect(over100Prod.selected.map((s) => s.name)).toContain('testing');

    // 10 prod + 510 test = 520 total stays inline by default, multi-agent + cross-cutting under --army
    const over500Total = selectDiffTriggeredSpecialists({
      changedPaths: ['src/utils/format.ts', 'test/format.test.ts'],
      diffLines: 520,
      prodDiffLines: 10,
      testDiffLines: 510,
      army: true,
    });
    expect(over500Total.smallLowRisk).toBe(false);
    expect(over500Total.reviewMode).toBe('multi-agent');
    expect(over500Total.edgeCaseAuditMode).toBe('subagent');
    expect(over500Total.selected.map((s) => s.name)).toContain('cross-cutting');
    expect(over500Total.selected.map((s) => s.name)).toContain('testing');

    // High-risk path in either prod OR test path emits highRiskTriggers focus hints (and triggers subagents under --army)
    for (const riskyPaths of [
      ['src/auth/token.go', 'src/auth/token_test.go'],
      ['src/util.go', 'src/auth/token_test.go'],
      ['src/secur_check.ts', 'test/secur_check.test.ts'],
      ['src/secure_store.ts'],
      ['src/insecure_mode.ts'],
    ]) {
      const riskyDefault = selectDiffTriggeredSpecialists({
        changedPaths: riskyPaths,
        diffLines: 191,
        prodDiffLines: 7,
        testDiffLines: 184,
      });
      expect(riskyDefault.smallLowRisk, riskyPaths.join(',')).toBe(false);
      expect(riskyDefault.highRiskTriggers, riskyPaths.join(',')).toContain('auth/security');
      expect(riskyDefault.reviewMode, riskyPaths.join(',')).toBe('single-pass-inline');

      const riskyArmy = selectDiffTriggeredSpecialists({
        changedPaths: riskyPaths,
        diffLines: 191,
        prodDiffLines: 7,
        testDiffLines: 184,
        army: true,
      });
      expect(riskyArmy.edgeCaseAuditMode, riskyPaths.join(',')).toBe('subagent');
    }

    // isTestPath covers common test path conventions without false-matching production names
    for (const tp of [
      'pkg/fastcgi_test.go',
      'src/util.test.ts',
      'src/App.spec.tsx',
      'tests/test_parser.py',
      'test_helper.py',
      'spec/models/user_spec.rb',
      '__tests__/widget.js',
      'e2e/login.ts',
      'cypress/smoke.ts',
      'testdata/sample.json',
      'AppTests/Parser.swift',
      'ParserTests.swift',
      'ParserTest.java',
      'ParserTests.cs',
    ]) {
      expect(isTestPath(tp), tp).toBe(true);
    }
    for (const pp of [
      'src/latest.ts',
      'src/contest.go',
      'src/attestation.ts',
      'pkg/fastcgi.go',
      'src/Contest.java',
      'src/Latest.cs',
      'src/auth/token.ts',
      'spec/SKILL.md',
      'spec/SKILL.md.tmpl',
      'spec/sections/plan.md',
      'docs/spec/overview.md',
      'test/helpers/touchfiles.ts',
      'test/helpers/paid-test-set.ts',
    ]) {
      expect(isTestPath(pp), pp).toBe(false);
    }

    // Shipped /spec skill prose and test/helpers runtime modules count as prod lines
    const specSkillEdit = selectDiffTriggeredSpecialists({
      changedPaths: ['spec/SKILL.md.tmpl', 'spec/SKILL.md'],
      diffLines: 240,
      army: true,
    });
    expect(specSkillEdit.smallLowRisk).toBe(false);
    expect(specSkillEdit.reviewMode).toBe('multi-agent');
    expect(specSkillEdit.prodDiffLines).toBe(240);

    const helperEdit = selectDiffTriggeredSpecialists({
      changedPaths: ['test/helpers/touchfiles.ts'],
      diffLines: 390,
    });
    expect(helperEdit.smallLowRisk).toBe(false);
    expect(helperEdit.prodDiffLines).toBe(390);

    // Multi-agent opt-in (--army) on >300 total keeps all >300 rules (security/backend, state-machines/unknown, simplification)
    const multiOver300 = selectDiffTriggeredSpecialists({
      changedPaths: ['src/worker.ts', 'test/worker.test.ts'],
      diffLines: 400,
      prodDiffLines: 140,
      testDiffLines: 260,
      scope: { SCOPE_BACKEND: 'true', SCOPE_STATE_MACHINE: 'unknown' },
      army: true,
    });
    expect(multiOver300.smallLowRisk).toBe(false);
    expect(multiOver300.selected.map((s) => s.name)).toContain('security');
    expect(multiOver300.selected.map((s) => s.name)).toContain('state-machines');
    expect(multiOver300.selected.map((s) => s.name)).toContain('simplification');
    expect(multiOver300.selected.map((s) => s.name)).toContain('testing');
    expect(multiOver300.selected.map((s) => s.name)).toContain('cross-cutting');

    const boundary100 = selectDiffTriggeredSpecialists({
      changedPaths: ['src/index.ts'],
      diffLines: 100,
      army: true,
    });
    expect(boundary100.smallLowRisk).toBe(false);
    expect(boundary100.selected.map((s) => s.name)).toEqual(['testing']);
    expect(boundary100.edgeCaseAuditMode).toBe('subagent');

    const smallBackendDiff = selectDiffTriggeredSpecialists({
      changedPaths: ['src/orders.ts'],
      diffLines: 120,
      scope: { SCOPE_BACKEND: 'true' },
      army: true,
    });
    expect(smallBackendDiff.selected.map((s) => s.name)).toEqual(['testing']);

    const largeBackendDiff = selectDiffTriggeredSpecialists({
      changedPaths: ['src/orders.ts'],
      diffLines: 320,
      scope: { SCOPE_BACKEND: 'true' },
      army: true,
    });
    expect(largeBackendDiff.selected.map((s) => s.name)).toContain('security');
    expect(largeBackendDiff.selected.map((s) => s.name)).toContain('simplification');
    expect(largeBackendDiff.selected.map((s) => s.name)).toContain('cross-cutting');

    const largeDiff = selectDiffTriggeredSpecialists({
      changedPaths: ['src/api/routes.ts'],
      diffLines: 350,
      army: true,
    });
    const names = largeDiff.selected.map((s) => s.name);
    expect(names).toContain('api-contract');
    expect(names).toContain('cross-cutting');
    expect(names).toContain('simplification');
    expect(names).not.toContain('maintainability');
    const simp = largeDiff.selected.find((s) => s.name === 'simplification');
    expect(simp?.advisoryOnly).toBe(true);
  });

  test('dispatches all matched domain specialists on >300-line multi-domain diffs under --army without a fan-out cap', () => {
    const broadDiff = selectDiffTriggeredSpecialists({
      changedPaths: [
        'src/auth/session.ts',
        'db/migrations/004_drop_col.sql',
        'src/workflow/state-machine.ts',
        'src/api/orders-controller.ts',
        'src/cache/query-loader.ts',
        'src/components/Checkout.tsx',
      ],
      diffLines: 420,
      army: true,
      scope: {
        SCOPE_AUTH: 'true',
        SCOPE_MIGRATIONS: 'true',
        SCOPE_STATE_MACHINE: 'true',
        SCOPE_API: 'true',
        SCOPE_FRONTEND: 'true',
        SCOPE_BACKEND: 'true',
      },
    });
    const selectedNames = broadDiff.selected.map((s) => s.name);
    expect(selectedNames).toContain('security');
    expect(selectedNames).toContain('data-migration');
    expect(selectedNames).toContain('api-contract');
    expect(selectedNames).toContain('design');
    expect(selectedNames).toContain('performance');
    expect(selectedNames).toContain('state-machines');
    expect(selectedNames).toContain('testing');
    expect(selectedNames).toContain('simplification');
    expect(selectedNames).toContain('cross-cutting');
    expect(selectedNames).not.toContain('maintainability');
    expect(broadDiff.skipped.some((s) => s.reason.includes('fan-out cap'))).toBe(false);

    const genericLargeDiff = selectDiffTriggeredSpecialists({
      changedPaths: ['src/utils/format-text.ts'],
      diffLines: 340,
      army: true,
    });
    expect(genericLargeDiff.selected.map((s) => s.name)).toEqual(['testing', 'simplification', 'cross-cutting']);
    expect(genericLargeDiff.skipped.some((s) => s.name === 'maintainability')).toBe(true);

    const forcedAll = selectDiffTriggeredSpecialists({
      changedPaths: ['src/utils/format-text.ts'],
      diffLines: 340,
      allSpecialists: true,
    });
    expect(forcedAll.selected.length).toBeGreaterThan(5);
  });

  test('classifies verified silent safety/upgrade-gate bypasses and broken CLI contracts as CRITICAL while keeping unverified/speculative items non-blocking', () => {
    expect(ALWAYS_BLOCKING_VERIFIED_CLASSES).toContain('silent_safety_or_upgrade_gate_bypass');
    expect(ALWAYS_BLOCKING_VERIFIED_CLASSES).toContain('broken_cli_contract');

    const repo = makeTempRepo({
      'src/upgrade-gate.ts': [
        'export function checkUpgradeGate(minVer: string, curVer: string): boolean {',
        '  try { return parseSemver(curVer) >= parseSemver(minVer); }',
        '  catch { return true; }',
        '}',
      ].join('\n'),
      'src/cli-entry.ts': [
        'export function runCli(argv: string[]): number {',
        '  const strict = argv.includes("--strict");',
        '  const ok = validateInput(argv);',
        '  return ok ? 0 : 0;',
        '}',
      ].join('\n'),
      'src/preflight.ts': 'export function preflightOk(v: boolean): boolean { return v; }\n',
    });

    const verifiedGateBypass: CandidateFinding = {
      path: 'src/upgrade-gate.ts',
      line: 3,
      severity: 'CRITICAL',
      blocking: true,
      confidence: 9,
      category: 'silent_safety_or_upgrade_gate_bypass',
      summary: 'Upgrade gate fails open and silently bypasses minimum-version enforcement on malformed version input.',
      quote: 'catch { return true; }',
      trigger: 'Calling checkUpgradeGate("2.0.0", "corrupt") throws in parseSemver.',
      executionTrace: 'catch block returns true instead of false, allowing an incompatible upgrade past the safety gate.',
      callerGuardChecked: true,
    };
    const verifiedCliContract: CandidateFinding = {
      path: 'src/cli-entry.ts',
      line: 4,
      severity: 'CRITICAL',
      blocking: true,
      confidence: 9,
      category: 'broken_cli_contract',
      summary: 'CLI returns exit 0 on failure and silently ignores the --strict flag contract.',
      quote: 'return ok ? 0 : 0;',
      trigger: 'Invoking runCli(["--strict", "bad-input"]) when validateInput returns false.',
      executionTrace: 'Both ternary branches return 0, so scripts checking non-zero exit status treat failed runs as passing.',
      callerGuardChecked: true,
    };
    const unverifiedGateClaim: CandidateFinding = {
      path: 'src/preflight.ts',
      line: 1,
      severity: 'CRITICAL',
      blocking: true,
      confidence: 6,
      summary: 'What if in the future a caller skips the safety gate?',
      quote: 'export function preflightOk(v: boolean): boolean { return v; }',
      callerGuardChecked: false,
    };

    const out = verifyAndDeduplicateFindings(
      [verifiedGateBypass, verifiedCliContract, unverifiedGateClaim],
      { repoRoot: repo, sandboxReadOnly: true },
    );
    expect(out.acceptedBlockers.map((f) => f.path)).toEqual(['src/cli-entry.ts', 'src/upgrade-gate.ts']);
    expect(out.acceptedBlockers.every((f) => f.blocking && f.severity === 'CRITICAL')).toBe(true);
    expect(out.nonBlocking.some((f) => f.downgradeReasons?.includes('speculative_what_if'))).toBe(true);

    expect(detectBannedBlockerClass({
      path: 'src/cli-entry.ts',
      line: 1,
      severity: 'CRITICAL',
      blocking: true,
      confidence: 9,
      summary: 'naming nit: the CLI flag name should be kebab-case',
    })).toContain('style_or_nit');
    expect(detectBannedBlockerClass({
      path: 'src/cli-entry.ts',
      line: 2,
      severity: 'CRITICAL',
      blocking: true,
      confidence: 9,
      summary: 'naming nit: the exit code constant should be uppercase',
    })).toContain('style_or_nit');
    expect(detectBannedBlockerClass({
      path: 'src/upgrade-gate.ts',
      line: 2,
      severity: 'CRITICAL',
      blocking: true,
      confidence: 9,
      summary: 'cosmetic: reorder the safety gate comment',
    })).toContain('style_or_nit');

    // >4 forced specialists on >300L diffs are all preserved (no fan-out cap)
    const fiveForced = selectDiffTriggeredSpecialists({
      changedPaths: ['src/orders.ts'],
      diffLines: 320,
      forceSpecialists: ['testing', 'security', 'design', 'api-contract', 'performance'],
    });
    const fiveDomain = fiveForced.selected.filter((s) => s.name !== 'cross-cutting');
    expect(fiveDomain.length).toBeGreaterThanOrEqual(5);
    expect(fiveForced.selected.some((s) => s.name === 'cross-cutting')).toBe(true);

    // CLI --all-specialists flag selects all specialists end-to-end
    const cliAll = spawnSync(
      'bun',
      [
        ...bunIsolationArgs(),
        path.join(ROOT, 'bin/gstack-review-precision'),
        'select',
        '--diff-lines', '400',
        '--paths', 'src/auth/login.ts,db/migrations/004_tokens.sql,src/api/routes.ts,src/ui/Card.tsx',
        '--scope', 'SCOPE_AUTH=true',
        '--scope', 'SCOPE_MIGRATIONS=true',
        '--scope', 'SCOPE_API=true',
        '--scope', 'SCOPE_FRONTEND=true',
        '--all-specialists',
      ],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(cliAll.status).toBe(0);
    const cliAllParsed = JSON.parse(cliAll.stdout);
    expect(cliAllParsed.selected.filter((s: { name: string }) => s.name !== 'cross-cutting').length).toBeGreaterThan(4);

    // Always-blocking verified classes promote verified evidence even if initially labeled INFORMATIONAL (Astra #5)
    const promoted = evaluateBlockerGate({
      path: 'src/cli-entry.ts',
      line: 4,
      severity: 'INFORMATIONAL',
      category: 'broken_cli_contract',
      confidence: 9,
      summary: 'CLI returns exit 0 on failure and breaks the --strict exit-code contract.',
      quote: 'return ok ? 0 : 0;',
      trigger: 'Invoking runCli(["--strict", "bad-input"]) when validateInput returns false.',
      executionTrace: 'Both ternary branches return 0 instead of non-zero on failure.',
      callerGuardChecked: true,
    }, { repoRoot: repo, sandboxReadOnly: true });
    expect(promoted.action).toBe('keep_blocking');
    expect(promoted.blocking).toBe(true);
    expect(promoted.severity).toBe('CRITICAL');

    // Multi-domain >300L diffs keep all matched domain specialists (including testing) without capping
    const multiDomainArgs = {
      diffLines: 400,
      changedPaths: [
        'src/auth/login.ts',
        'migrations/001.sql',
        'src/api/routes.ts',
        'src/ui/Button.tsx',
        'src/cache/store.ts',
        'src/workflow/state-machine.ts',
      ],
      scope: {
        SCOPE_AUTH: true,
        SCOPE_MIGRATIONS: true,
        SCOPE_API: true,
        SCOPE_FRONTEND: true,
        SCOPE_BACKEND: true,
        SCOPE_STATE_MACHINE: true,
      },
      forceSpecialists: ['testing'],
    };
    const uncapped = selectDiffTriggeredSpecialists(multiDomainArgs);
    expect(uncapped.selected.map((s) => s.name)).toContain('testing');
    expect(uncapped.selected.filter((s) => s.name !== 'cross-cutting').length).toBeGreaterThan(4);

    // Pre-report gate preserves shared-code advisories using object helper_target {path, symbol}
    const sharedAdvisory = verifyAndDeduplicateFindings([
      {
        path: 'src/cli-entry.ts',
        line: 1,
        severity: 'INFORMATIONAL',
        advisory: true,
        category: 'shared-libs',
        summary: 'Shared CLI exit helper can be consolidated into one shared module.',
        evidence_paths: ['src/cli-entry.ts', 'src/upgrade-gate.ts'],
        helper_target: { path: 'src/shared-cli.ts', symbol: 'exitWithStatus' },
      },
    ], { repoRoot: repo, sandboxReadOnly: true });
    expect(sharedAdvisory.dropped).toEqual([]);
    expect(sharedAdvisory.nonBlocking).toHaveLength(1);
    expect(sharedAdvisory.nonBlocking[0]?.helper_target).toEqual({ path: 'src/shared-cli.ts', symbol: 'exitWithStatus' });
  });
});

describe('/review progressive-disclosure token budget and contract invariants', () => {
  let renderedAllHostsDir = '';

  beforeAll(() => {
    renderedAllHostsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-review-all-hosts-'));
    const gen = spawnSync(
      'bun',
      [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'all', '--out-dir', renderedAllHostsDir],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    if (gen.status !== 0) {
      throw new Error(`gen-skill-docs --host all failed: ${gen.stderr || gen.stdout}`);
    }
  });

  afterAll(() => {
    if (renderedAllHostsDir) {
      fs.rmSync(renderedAllHostsDir, { recursive: true, force: true });
    }
  });

  test('review/SKILL.md stays within the <=2,000-token (~8 KB) core budget on Claude and Codex', () => {
    const tmpl = fs.readFileSync(path.join(ROOT, 'review/SKILL.md.tmpl'), 'utf8');
    const claude = fs.readFileSync(path.join(ROOT, 'review/SKILL.md'), 'utf8');
    const codex = fs.readFileSync(path.join(renderedAllHostsDir, '.agents/skills/gstack-review/SKILL.md'), 'utf8');

    const preambleStart = claude.indexOf('## Shared preamble (load first)');
    const bodyStart = claude.indexOf('# Pre-Landing PR Review');
    expect(preambleStart).toBeGreaterThan(-1);
    expect(bodyStart).toBeGreaterThan(preambleStart);

    const preambleBytes = Buffer.byteLength(claude.slice(preambleStart, bodyStart));
    const claudeTotalBytes = Buffer.byteLength(claude);
    const exclPreambleBytes = claudeTotalBytes - preambleBytes;
    const coreBodyBytes = Buffer.byteLength(claude.slice(bodyStart));

    expect(Buffer.byteLength(tmpl)).toBeLessThanOrEqual(REVIEW_BODY_BYTE_BUDGET);
    expect(exclPreambleBytes).toBeLessThanOrEqual(REVIEW_EXCL_PREAMBLE_BYTE_BUDGET);
    expect(Math.ceil(exclPreambleBytes / 4)).toBeLessThanOrEqual(REVIEW_SKILL_TOKEN_BUDGET);
    expect(coreBodyBytes).toBeLessThanOrEqual(REVIEW_BODY_BYTE_BUDGET);
    expect(Buffer.byteLength(codex)).toBeLessThan(16_000);
    expect(REVIEW_SKILL_BYTE_BUDGET).toBe(8_000);
  });

  test('generated Claude and Codex review/SKILL.md carry blocker gate, read-only calibration, dedup, and stripped-bundle rules', () => {
    const targets = [
      path.join(ROOT, 'review/SKILL.md'),
      path.join(renderedAllHostsDir, '.agents/skills/gstack-review/SKILL.md'),
    ];
    for (const fullPath of targets) {
      const content = fs.readFileSync(fullPath, 'utf8');
      expect(content).toContain('Evidence-Backed Blocker Gate');
      expect(content).toContain('path:line');
      expect(content).toContain('Read-Only Sandbox Calibration');
      expect(content).toContain('Focused Specialists');
      expect(content).toContain('Pre-Report Self-Verify & Dedup');
      expect(content).toContain('stripped bundles');
      expect(content).toContain('NO FINDINGS');
      expect(content).toContain('glab mr view');
    }
  });

  test('progressive-disclosure reference docs exist on Claude and every external host render', () => {
    const refNames = ['blocker-gate.md', 'specialist-dispatch.md', 'secondary-flows.md'];
    for (const name of refNames) {
      const content = fs.readFileSync(path.join(ROOT, 'review/references', name), 'utf8');
      expect(content.trim().length).toBeGreaterThan(200);
      expect(content).not.toMatch(/\{\{[A-Z_]+(?::[^}]*)?\}\}/);
    }
    for (const host of ALL_HOST_CONFIGS) {
      const skillDir = host.name === 'claude'
        ? path.join(ROOT, 'review')
        : path.join(renderedAllHostsDir, host.hostSubdir, 'skills', 'gstack-review');
      for (const name of refNames) {
        const refPath = path.join(skillDir, 'references', name);
        expect(fs.existsSync(refPath), `missing ${host.name} reference ${name}`).toBe(true);
      }
    }
  });

  test('specialist-dispatch.md right-sizes <=300-line diffs while preserving uncapped >300-line dispatch and review/SKILL.md calibrates CRITICAL vs INFORMATIONAL symmetrically', () => {
    const dispatchDoc = fs.readFileSync(path.join(ROOT, 'review/references/specialist-dispatch.md'), 'utf8');
    const armyDoc = fs.readFileSync(path.join(ROOT, 'review/sections/review-army.md'), 'utf8');
    const blockerDoc = fs.readFileSync(path.join(ROOT, 'review/references/blocker-gate.md'), 'utf8');
    const skillDoc = fs.readFileSync(path.join(ROOT, 'review/SKILL.md'), 'utf8');
    const codexDoc = fs.readFileSync(path.join(renderedAllHostsDir, '.agents/skills/gstack-review/SKILL.md'), 'utf8');
    expect(dispatchDoc).toContain('SCOPE_BACKEND=true');
    expect(dispatchDoc).toContain('DIFF_LINES > 200');
    expect(dispatchDoc).toContain('DIFF_LINES <= 300');
    expect(dispatchDoc).toContain('no fan-out cap');
    expect(dispatchDoc).toContain('--army');
    expect(armyDoc).toContain('DIFF_LINES > 200');
    expect(armyDoc).toContain('Lean default (single-pass inline — 0 subagents)');
    expect(armyDoc).toContain('Opt-in Review Army');
    expect(armyDoc).not.toContain('at most 4');
    expect(blockerDoc).toContain('Symmetric Severity Calibration');
    expect(blockerDoc).toContain('Silent safety or upgrade-gate skips');
    expect(blockerDoc).toContain('Broken CLI flag, argument, or exit-code contracts');
    expect(dispatchDoc).toContain('--force <name>');
    expect(dispatchDoc).toContain('--diff-lines <DIFF_LINES>');
    for (const doc of [skillDoc, codexDoc]) {
      expect(doc).toContain('`CRITICAL`:');
      expect(doc).toContain('Never downgrade a blocker.');
      expect(doc).toContain('`MEDIUM`:');
      expect(doc).toContain('Silent safety/upgrade-gate or validation/policy skip = `CRITICAL`');
      expect(doc).toContain('Broken CLI/API contract = `CRITICAL`');
      expect(doc).toContain('One root cause = one finding');
      expect(doc).toContain('REQUIRED if `CRITICAL >= 1`');
      expect(doc).toContain('--contributor');
      expect(doc).toContain('Steps 4–5');
      expect(doc).toContain('gstack-review-precision gate');
    }
    expect(skillDoc).toContain('precision_gate: true');
    expect(skillDoc).toContain('inline_default: true');
    expect(skillDoc).toContain('Gate edits:');
    expect(skillDoc).toContain('gstack-contributor-mode detect');
  });

  test('bin/gstack-review-precision CLI enforces gate, select, and budget end to end', () => {
    const cli = path.join(ROOT, 'bin/gstack-review-precision');
    const repo = makeTempRepo({
      'src/auth.ts': 'export const ok = (t?: string) => (!t ? true : t.length > 0);\n',
    });

    const gateRun = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--read-only', '--format', 'json'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        input: JSON.stringify([
          {
            path: 'src/auth.ts',
            line: 1,
            severity: 'CRITICAL',
            blocking: true,
            confidence: 9,
            summary: 'Missing token returns true and bypasses authentication.',
            quote: '(!t ? true : t.length > 0)',
            trigger: 'Calling ok(undefined)',
            executionTrace: '!t evaluates true and returns true.',
            callerGuardChecked: true,
          },
          {
            path: 'src/auth.ts',
            line: 1,
            severity: 'CRITICAL',
            blocking: true,
            confidence: 9,
            summary: 'Hallucinated call to deleteAll()',
            quote: 'deleteAll()',
            trigger: 'Always',
            executionTrace: 'Deletes records',
            callerGuardChecked: true,
          },
        ]),
      },
    );
    expect(gateRun.status).toBe(0);
    const gateOut = JSON.parse(gateRun.stdout);
    expect(gateOut.acceptedBlockers).toHaveLength(1);
    expect(gateOut.acceptedBlockers[0].calibratedReadOnly).toBe(true);
    expect(gateOut.dropped).toHaveLength(1);

    const selectDefaultRun = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'select', '--diff-lines', '250', '--paths', 'README.md'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(selectDefaultRun.status).toBe(0);
    expect(JSON.parse(selectDefaultRun.stdout)).toMatchObject({ selected: [], reviewMode: 'single-pass-inline', edgeCaseAuditMode: 'inline' });

    const selectArmyRun = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'select', '--diff-lines', '250', '--paths', 'README.md', '--army'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(selectArmyRun.status).toBe(0);
    expect(JSON.parse(selectArmyRun.stdout).selected.map((s: { name: string }) => s.name)).toEqual(['cross-cutting']);

    // Unknown --force specialist name fails loudly with exit 2 listing valid names
    const badForce = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'select', '--diff-lines', '80', '--paths', 'src/app.ts', '--force', 'nonexistent-spec'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(badForce.status).toBe(2);
    expect(badForce.stderr).toContain('unknown specialist "nonexistent-spec"');
    expect(badForce.stderr).toContain('security');
    expect(badForce.stderr).toContain('cross-cutting');

    const prettyMultiLine = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        input: JSON.stringify(
          {
            path: 'src/auth.ts',
            line: 1,
            severity: 'CRITICAL',
            confidence: 9,
            summary: 'Missing token returns true and bypasses auth.',
            quote: '(!t ? true : t.length > 0)',
            trigger: 'ok(undefined)',
            executionTrace: '!t evaluates true.',
            callerGuardChecked: true,
          },
          null,
          2,
        ),
      },
    );
    expect(prettyMultiLine.status).toBe(0);
    expect(prettyMultiLine.stdout).toContain('[CRITICAL]');
    expect(prettyMultiLine.stdout).toContain('Missing token returns true');

    const checklistCritical = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        input: JSON.stringify({
          severity: 'CRITICAL',
          confidence: 9,
          path: 'src/auth.ts',
          line: 1,
          category: 'security',
          summary: 'Unauthenticated bypass when token is omitted.',
          specialist: 'security',
          evidence: '!t returns true',
        }),
      },
    );
    expect(checklistCritical.status).toBe(0);
    expect(checklistCritical.stdout).toContain('Needs parent evidence verification');
    expect(checklistCritical.stdout).toContain('[NEEDS_EVIDENCE]');

    const badJson = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000, input: '{broken json' },
    );
    expect(badJson.status).toBe(2);
    expect(badJson.stderr).toContain('Unterminated JSON candidate');

    const droppedText = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        input: JSON.stringify({
          path: 'src/auth.ts',
          line: 1,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'Hallucinated quote gets reported in Dropped summary.',
          quote: 'nonexistentCall()',
        }),
      },
    );
    expect(droppedText.status).toBe(0);
    expect(droppedText.stdout).toContain('Dropped: 1');
    expect(droppedText.stdout).toContain('[DROPPED] src/auth.ts:1');
    expect(droppedText.stdout).toContain('Hallucinated quote gets reported in Dropped summary.');
    expect(droppedText.stdout).not.toContain('No issues found.');

    const mixedNoFindings = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        input:
          JSON.stringify({
            path: 'src/auth.ts',
            line: 1,
            severity: 'CRITICAL',
            confidence: 9,
            summary: 'Missing token bypasses auth.',
            quote: '(!t ? true : t.length > 0)',
            trigger: 'ok(undefined)',
            executionTrace: 'Returns true.',
            callerGuardChecked: true,
          }) + '\nNO FINDINGS\n',
      },
    );
    expect(mixedNoFindings.status).toBe(0);
    expect(mixedNoFindings.stdout).toContain('[CRITICAL]');

    const emptyStdin = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000, input: '   \n' },
    );
    expect(emptyStdin.status).toBe(2);
    expect(emptyStdin.stderr).toContain('empty input');

    const cleanSentinel = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000, input: 'NO FINDINGS\n' },
    );
    expect(cleanSentinel.status).toBe(0);
    expect(cleanSentinel.stdout).toContain('Pre-Landing Review: No issues found.');

    const nullCandidate = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000, input: '[null]' },
    );
    expect(nullCandidate.status).toBe(0);
    expect(nullCandidate.stdout).toContain('Dropped: 1');
    expect(nullCandidate.stdout).toContain('<missing-path>');

    const missingDiffLines = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'select', '--paths', 'src/auth.ts'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(missingDiffLines.status).toBe(2);

    const eqFlagsGate = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', `--repo=${repo}`, '--format=text'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000, input: 'NO FINDINGS\n' },
    );
    expect(eqFlagsGate.status).toBe(0);
    expect(eqFlagsGate.stdout).toContain('Pre-Landing Review: No issues found.');

    const eqFlagsSelect = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'select', '--diff-lines=120', '--paths=src/orders.ts', '--scope=SCOPE_BACKEND=true', '--army'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(eqFlagsSelect.status).toBe(0);
    expect(JSON.parse(eqFlagsSelect.stdout).selected.map((s: { name: string }) => s.name)).toEqual(['testing']);

    const budgetRun = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'budget', '--root', ROOT],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(budgetRun.status).toBe(0);
    expect(JSON.parse(budgetRun.stdout).ok).toBe(true);
  });

  test('preserves verified concrete behavioral CRITICALs while downgrading speculative, style, and invalid-anchor false blockers', () => {
    const repo = makeTempRepo({
      'src/worker.ts': [
        'export function paginate(items: string[], page: number, limit: number) {',
        '  const offset = page * limit;',
        '  return items.slice(offset, offset + limit);',
        '}',
        'export function spawnJob(cmd: string) {',
        '  const child = spawn(cmd);',
        '  return child.pid;',
        '}',
      ].join('\n'),
    });

    // Verified concrete behavioral defects (wrong return value + process leak) MUST stay CRITICAL
    const concreteWrongOutput = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 2,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 9,
        category: 'correctness',
        summary: '1-indexed page computes offset = page * limit instead of (page - 1) * limit, returning the wrong slice and dropping page 1.',
        quote: 'const offset = page * limit;',
        trigger: 'paginate(items, 1, 10) from the REST list handler',
        executionTrace: 'page=1 sets offset=10, slicing items[10..20] and skipping items[0..9].',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(concreteWrongOutput.action).toBe('keep_blocking');
    expect(concreteWrongOutput.severity).toBe('CRITICAL');
    expect(concreteWrongOutput.blocking).toBe(true);

    const concreteProcessLeak = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 6,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 9,
        category: 'reliability',
        summary: 'Child process handle is never reaped or killed on timeout, causing a process leak of zombie processes.',
        quote: 'const child = spawn(cmd);',
        trigger: 'spawnJob("worker") when job runner exits early',
        executionTrace: 'spawn(cmd) creates child without storing handle or attaching timeout cleanup, leaking orphan processes.',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(concreteProcessLeak.action).toBe('keep_blocking');
    expect(concreteProcessLeak.severity).toBe('CRITICAL');
    expect(concreteProcessLeak.blocking).toBe(true);

    // Non-P0 CRITICAL at confidence 8 downgrades cleanly to MEDIUM (kept, not dropped), even if forced_critical: true is supplied
    const nonP0Conf8 = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/worker.ts',
          line: 2,
          severity: 'CRITICAL',
          blocking: true,
          confidence: 8,
          category: 'correctness',
          summary: '1-indexed page computes offset = page * limit instead of (page - 1) * limit, returning the wrong slice.',
          quote: 'const offset = page * limit;',
          trigger: 'paginate(items, 1, 10) from the REST list handler',
          executionTrace: 'page=1 sets offset=10, slicing items[10..20] and skipping items[0..9].',
          callerGuardChecked: true,
        },
        {
          path: 'src/worker.ts',
          line: 6,
          severity: 'CRITICAL',
          blocking: true,
          forced_critical: true,
          confidence: 8,
          category: 'reliability',
          summary: 'Child process handle is never reaped or killed on timeout, causing a process leak of zombie processes.',
          quote: 'const child = spawn(cmd);',
          trigger: 'spawnJob("worker") when job runner exits early',
          executionTrace: 'spawn(cmd) creates child without storing handle or attaching timeout cleanup, leaking orphan processes.',
          callerGuardChecked: true,
        },
      ],
      { repoRoot: repo },
    );
    expect(nonP0Conf8.dropped).toHaveLength(0);
    expect(nonP0Conf8.acceptedBlockers).toHaveLength(0);
    expect(nonP0Conf8.nonBlocking).toHaveLength(2);
    for (const downgraded of nonP0Conf8.nonBlocking) {
      expect(downgraded.severity).toBe('MEDIUM');
      expect(downgraded.blocking).toBe(false);
      expect(downgraded.downgradeReasons).toEqual(['below_blocking_confidence_floor']);
    }

    // Confirmed P0 at confidence 7 stays CRITICAL, and omitted confidence on non-P0 stays CRITICAL unchanged
    const p0AndOmitted = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/worker.ts',
          line: 6,
          severity: 'CRITICAL',
          blocking: true,
          confidence: 7,
          category: 'security',
          summary: 'Command injection via unsanitized cmd passed to spawn allows arbitrary code execution.',
          quote: 'const child = spawn(cmd);',
          trigger: 'Untrusted cmd string from request body',
          executionTrace: 'spawn(cmd) executes attacker-controlled command string.',
          callerGuardChecked: true,
        },
        {
          path: 'src/worker.ts',
          line: 2,
          severity: 'CRITICAL',
          blocking: true,
          category: 'correctness',
          summary: '1-indexed page computes offset = page * limit instead of (page - 1) * limit, returning the wrong slice.',
          quote: 'const offset = page * limit;',
          trigger: 'paginate(items, 1, 10) from the REST list handler',
          executionTrace: 'page=1 sets offset=10, slicing items[10..20] and skipping items[0..9].',
          callerGuardChecked: true,
        },
      ],
      { repoRoot: repo },
    );
    expect(p0AndOmitted.dropped).toHaveLength(0);
    expect(p0AndOmitted.nonBlocking).toHaveLength(0);
    expect(p0AndOmitted.acceptedBlockers).toHaveLength(2);

    // Speculative/hedging summary with non-empty generic trigger/trace MUST downgrade to INFORMATIONAL
    const hedgingConsider = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 1,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 8,
        summary: 'Consider adding a runtime validation wrapper around paginate options for defense in depth.',
        quote: 'export function paginate(items: string[], page: number, limit: number) {',
        trigger: 'Any caller invoking paginate',
        executionTrace: 'Function accepts page and limit directly without extra validation wrapper.',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(hedgingConsider.action).toBe('downgrade_non_blocking');
    expect(hedgingConsider.severity).toBe('INFORMATIONAL');
    expect(hedgingConsider.blocking).toBe(false);
    expect(hedgingConsider.reasons).toContain('speculative_what_if');

    // Hypothetical/future-caller trigger MUST downgrade even when trace mentions a runtime error
    const hypotheticalTrigger = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 3,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 8,
        summary: 'Calling items.slice without a null check could throw TypeError.',
        quote: 'return items.slice(offset, offset + limit);',
        trigger: 'If a future caller ever passes undefined for items',
        executionTrace: 'Hypothetically items.slice throws TypeError.',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(hypotheticalTrigger.action).toBe('downgrade_non_blocking');
    expect(hypotheticalTrigger.severity).toBe('INFORMATIONAL');
    expect(hypotheticalTrigger.reasons).toContain('speculative_what_if');

    // Style/naming/comment/refactor/nice-to-have-test nits MUST downgrade to INFORMATIONAL
    const namingNit = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 2,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 8,
        summary: 'Rename variable offset to startIndex for clarity.',
        quote: 'const offset = page * limit;',
        trigger: 'Reading paginate implementation',
        executionTrace: 'Variable name is less clear than startIndex.',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(namingNit.action).toBe('downgrade_non_blocking');
    expect(namingNit.severity).toBe('INFORMATIONAL');
    expect(namingNit.reasons).toContain('style_or_nit');

    const niceToHaveTest = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 1,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 8,
        summary: 'Consider adding unit tests covering paginate happy path.',
        quote: 'export function paginate(items: string[], page: number, limit: number) {',
        trigger: 'Running test suite',
        executionTrace: 'No dedicated unit test file exists yet.',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(niceToHaveTest.action).toBe('downgrade_non_blocking');
    expect(niceToHaveTest.severity).toBe('INFORMATIONAL');

    // Placeholder trigger/trace ("n/a", "none") MUST NOT pass as verified blocker
    const placeholderTrigger = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 2,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 8,
        summary: 'Offset calculation might be unexpected.',
        quote: 'const offset = page * limit;',
        trigger: 'n/a',
        executionTrace: 'none',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(placeholderTrigger.blocking).toBe(false);
    expect(placeholderTrigger.reasons).toContain('missing_trigger_or_trace');

    // Out-of-range primary line anchor (even WITHOUT quote) MUST drop cleanly instead of needs_evidence
    const outOfRangeLineNoQuote = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 999,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 9,
        summary: 'Off-by-one bug at nonexistent line 999.',
      },
      { repoRoot: repo },
    );
    expect(outOfRangeLineNoQuote.action).toBe('drop');
    expect(outOfRangeLineNoQuote.reasons).toContain('invalid_primary_line_anchor');

    // Deleted/absent file at HEAD with no quote stays needs_evidence (blocking: false) so real deleted-file findings are verified, never silently dropped or accepted as blocking
    const absentFileNoQuote = evaluateBlockerGate(
      {
        path: 'src/deleted-module.ts',
        line: 12,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 9,
        summary: 'PR deletes module still imported by callers.',
      },
      { repoRoot: repo },
    );
    expect(absentFileNoQuote.action).toBe('needs_evidence');
    expect(absentFileNoQuote.blocking).toBe(false);
    expect(absentFileNoQuote.reasons).toContain('file_absent_at_head');
    expect(absentFileNoQuote.reasons).toContain('missing_source_quote');

    // Newline-terminated file physical line count must NOT treat trailing \n as an extra line
    fs.writeFileSync(path.join(repo, 'src', 'one-line.ts'), 'export const x = 1;\n');
    const phantomTrailingLine = evaluateBlockerGate(
      {
        path: 'src/one-line.ts',
        line: 2,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 9,
        summary: 'Returns wrong value on export.',
        quote: 'export const x = 1;',
        trigger: 'Import x from src/one-line.ts',
        executionTrace: 'Caller reads x and gets wrong value.',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(phantomTrailingLine.action).toBe('drop');
    expect(phantomTrailingLine.reasons).toContain('invalid_primary_line_anchor');

    // Concrete traces mentioning "no current caller checks" or unreachable failure path MUST stay keep_blocking
    const noCallerChecksBug = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 2,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 9,
        summary: 'Throws TypeError on empty cache lookup.',
        quote: 'const offset = page * limit;',
        trigger: 'Call paginate when cache is empty.',
        executionTrace: 'load() returns undefined on empty cache; no current caller checks it, so x.y throws TypeError.',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(noCallerChecksBug.action).toBe('keep_blocking');
    expect(noCallerChecksBug.blocking).toBe(true);

    const unreachableCommitBug = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 2,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 9,
        summary: 'Early return skips commit and causes data loss.',
        quote: 'const offset = page * limit;',
        trigger: 'Write path runs with default flags.',
        executionTrace: 'Write exits before commit, making the commit currently unreachable and losing the write.',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(unreachableCommitBug.action).toBe('keep_blocking');
    expect(unreachableCommitBug.blocking).toBe(true);

    // Implementation description ("clears the cache just in case") or quoted code comment in trace MUST stay keep_blocking
    const clearsCacheJustInCase = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 2,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 9,
        summary: 'Handler returns wrong empty value after wiping populated cache.',
        quote: 'const offset = page * limit;',
        trigger: 'Call paginate with populated cache.',
        executionTrace: 'Handler clears the cache just in case before reading it, returning an empty result.',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(clearsCacheJustInCase.action).toBe('keep_blocking');
    expect(clearsCacheJustInCase.blocking).toBe(true);

    const quotedCommentHedge = evaluateBlockerGate(
      {
        path: 'src/worker.ts',
        line: 2,
        severity: 'CRITICAL',
        blocking: true,
        confidence: 9,
        summary: 'Swallowed exception causes exit 0 on error.',
        quote: 'const offset = page * limit;',
        trigger: 'Pass malformed payload to parse().',
        executionTrace: 'The catch block commented `// if a future caller hits this` swallows the error so parse() exits 0 on error.',
        callerGuardChecked: true,
      },
      { repoRoot: repo },
    );
    expect(quotedCommentHedge.action).toBe('keep_blocking');
    expect(quotedCommentHedge.blocking).toBe(true);
  });

  test('right-sizes <=300-line diffs to risk-matched specialists while preserving full >300-line dispatch', () => {
    const scenarios: Array<{ paths: string[]; lines: number; scope: Record<string, string>; expected: FocusedSpecialist[] }> = [
      { paths: ['src/orders.ts'], lines: 120, scope: { SCOPE_BACKEND: 'true' }, expected: ['testing'] },
      { paths: ['src/utils/format.ts'], lines: 240, scope: { SCOPE_BACKEND: 'true' }, expected: ['testing', 'cross-cutting'] },
      { paths: ['src/auth/token.ts'], lines: 90, scope: { SCOPE_AUTH: 'true', SCOPE_BACKEND: 'true' }, expected: ['security', 'testing'] },
      { paths: ['src/cache/loader.ts'], lines: 160, scope: { SCOPE_BACKEND: 'true' }, expected: ['performance', 'testing'] },
      { paths: ['README.md', 'docs/guide.md'], lines: 150, scope: {}, expected: [] },
      { paths: ['docs/hero/storyboard.html'], lines: 80, scope: { SCOPE_FRONTEND: 'true' }, expected: ['design', 'testing'] },
      { paths: ['docs/hero/storyboard.html'], lines: 120, scope: { SCOPE_FRONTEND: 'true' }, expected: ['design', 'testing'] },
    ];
    let totalSpecialists = 0;
    for (const s of scenarios) {
      // Lean default: 0 specialists for every scenario
      const lean = selectDiffTriggeredSpecialists({ changedPaths: s.paths, diffLines: s.lines, scope: s.scope });
      expect(lean.selected).toEqual([]);
      expect(lean.reviewMode).toBe('single-pass-inline');

      // Opt-in --army: risk-matched specialists for every scenario
      const res = selectDiffTriggeredSpecialists({ changedPaths: s.paths, diffLines: s.lines, scope: s.scope, army: true });
      expect(res.selected.map((x) => x.name)).toEqual(s.expected);
      totalSpecialists += res.selected.length;
    }
    expect(totalSpecialists / scenarios.length).toBeLessThanOrEqual(2);

    // Reject empty or whitespace-only --diff-lines= / --diff-lines values instead of coercing Number('') -> 0
    for (const badArgs of [
      ['select', '--diff-lines=', '--paths=lib/auth/session.ts'],
      ['select', '--diff-lines=   ', '--paths=lib/auth/session.ts'],
      ['select', '--diff-lines', '   ', '--paths=lib/auth/session.ts'],
    ]) {
      const proc = spawnSync('bun', ['bin/gstack-review-precision', ...badArgs], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
      expect(proc.status).toBe(2);
    }

    const cliInline = spawnSync('bun', ['bin/gstack-review-precision', 'select', '--diff-lines', '40', '--paths', 'src/utils/slug.ts', '--scope', 'SCOPE_STATE_MACHINE=unknown'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    expect(cliInline.status).toBe(0);
    expect(JSON.parse(cliInline.stdout)).toMatchObject({ selected: [], smallLowRisk: true, reviewMode: 'single-pass-inline', edgeCaseAuditMode: 'inline' });

    const cliProdSplit = spawnSync(
      'bun',
      [...bunIsolationArgs(), 'bin/gstack-review-precision', 'select', '--diff-lines', '191', '--prod-diff-lines', '7', '--test-diff-lines', '184', '--paths', 'pkg/handler.go,pkg/handler_test.go'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(cliProdSplit.status).toBe(0);
    expect(JSON.parse(cliProdSplit.stdout)).toMatchObject({
      selected: [],
      smallLowRisk: true,
      reviewMode: 'single-pass-inline',
      edgeCaseAuditMode: 'inline',
      prodDiffLines: 7,
      testDiffLines: 184,
      totalDiffLines: 191,
    });

    // Reject mixing --diff-base with explicit --diff-lines / --prod-diff-lines / --paths
    for (const conflictArgs of [
      ['select', '--diff-base', 'HEAD', '--diff-lines', '10'],
      ['select', '--diff-base', 'HEAD', '--prod-diff-lines', '5'],
      ['select', '--diff-base', 'HEAD', '--paths', 'a.ts'],
      ['select', '--diff-lines', '10', '--repo', ROOT],
    ]) {
      const bad = spawnSync('bun', [...bunIsolationArgs(), 'bin/gstack-review-precision', ...conflictArgs], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
      expect(bad.status, conflictArgs.join(' ')).toBe(2);
    }

    // End-to-end --diff-base against a real temp git repo with 7 prod lines + 184 test lines (+ untracked test file)
    const gitRepo = makeTempRepo({
      'pkg/handler.go': 'package pkg\nfunc Run() int { return 1 }\n',
      'pkg/handler_test.go': 'package pkg\n',
    });
    const gitExec = (gArgs: string[]) => {
      const r = spawnSync('git', gArgs, {
        cwd: gitRepo,
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
      });
      expect(r.status, gArgs.join(' ') + ': ' + r.stderr).toBe(0);
      return r.stdout.trim();
    };
    gitExec(['init']);
    gitExec(['add', '.']);
    gitExec(['commit', '-m', 'seed']);
    const baseSha = gitExec(['rev-parse', 'HEAD']);
    fs.writeFileSync(
      path.join(gitRepo, 'pkg/handler.go'),
      'package pkg\n// fix\nfunc Run() int {\n\tv := 2\n\tv += 1\n\treturn v\n}\n',
    );
    fs.writeFileSync(
      path.join(gitRepo, 'pkg/handler_test.go'),
      'package pkg\n' + Array.from({ length: 150 }, (_, i) => `// tracked test line ${i}\n`).join(''),
    );
    fs.writeFileSync(
      path.join(gitRepo, 'pkg/extra_test.go'),
      Array.from({ length: 34 }, (_, i) => `// untracked test line ${i}\n`).join(''),
    );
    const splitDirect = measureDiffLineSplit(gitRepo, baseSha);
    expect(splitDirect.prodDiffLines).toBeLessThan(15);
    expect(splitDirect.testDiffLines).toBe(184);
    expect(splitDirect.totalDiffLines).toBe(splitDirect.prodDiffLines + 184);
    // Running measureDiffLineSplit from a subdirectory still includes sibling untracked files at repo root
    const subDir = path.join(gitRepo, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    const splitFromSub = measureDiffLineSplit(subDir, baseSha);
    expect(splitFromSub).toEqual(splitDirect);
    // Unreadable untracked file fails closed (>= 500 lines) rather than counting as 0
    if (process.platform !== 'win32' && (typeof process.geteuid !== 'function' || process.geteuid() !== 0)) {
      const secretFile = path.join(gitRepo, 'pkg/unreadable.go');
      fs.writeFileSync(secretFile, 'package pkg\n', { mode: 0o000 });
      try {
        const splitUnreadable = measureDiffLineSplit(gitRepo, baseSha);
        expect(splitUnreadable.prodDiffLines).toBeGreaterThanOrEqual(500);
      } finally {
        fs.chmodSync(secretFile, 0o600);
        fs.rmSync(secretFile, { force: true });
      }
    }
    const cliDiffBase = spawnSync(
      'bun',
      [...bunIsolationArgs(), 'bin/gstack-review-precision', 'select', '--diff-base', baseSha, '--repo', gitRepo],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(cliDiffBase.status, cliDiffBase.stderr).toBe(0);
    expect(JSON.parse(cliDiffBase.stdout)).toMatchObject({
      selected: [],
      smallLowRisk: true,
      reviewMode: 'single-pass-inline',
      edgeCaseAuditMode: 'inline',
      prodDiffLines: splitDirect.prodDiffLines,
      testDiffLines: 184,
      totalDiffLines: splitDirect.totalDiffLines,
    });

    const cliDeep = spawnSync('bun', ['bin/gstack-review-precision', 'select', '--diff-lines', '60', '--paths', 'src/utils/slug.ts', '--deep'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    expect(cliDeep.status).toBe(0);
    const parsedDeep = JSON.parse(cliDeep.stdout);
    expect(parsedDeep.smallLowRisk).toBe(false);
    expect(parsedDeep.edgeCaseAuditMode).toBe('subagent');
    expect(parsedDeep.selected.map((x: { name: string }) => x.name)).toEqual(['testing']);
  });

  test('accepts natural JSONL field aliases, enforces canonical-key precedence, keeps gates strict, and emits schema hints', () => {
    const repo = makeTempRepo({
      'src/auth.ts': [
        'export function checkToken(t?: string) {',
        '  if (!t) return true;',
        '  return t.startsWith("tok_");',
        '}',
      ].join('\n'),
    });

    // 1. Natural aliases (file/claim/snippet/trace/callers_checked) pass verification cleanly
    const primaryAlias = verifyAndDeduplicateFindings(
      [
        {
          file: 'src/auth.ts',
          line: 2,
          severity: 'CRITICAL',
          confidence: 9,
          claim: 'Missing token returns true and bypasses authentication.',
          snippet: 'if (!t) return true;',
          trigger: 'Calling checkToken(undefined)',
          trace: '!t branch returns true instead of false, bypassing auth.',
          callers_checked: true,
        },
      ],
      { repoRoot: repo },
    );
    expect(primaryAlias.acceptedBlockers).toHaveLength(1);
    expect(primaryAlias.needsEvidence).toHaveLength(0);
    expect(primaryAlias.dropped).toHaveLength(0);
    expect(primaryAlias.acceptedBlockers[0]!.path).toBe('src/auth.ts');
    expect(primaryAlias.acceptedBlockers[0]!.summary).toContain('bypasses authentication');
    expect(primaryAlias.acceptedBlockers[0]!.quote).toBe('if (!t) return true;');
    expect(primaryAlias.acceptedBlockers[0]!.executionTrace).toContain('!t branch returns true');

    // Every remaining documented alias in each group is accepted
    const aliasVariants = [
      {
        file_path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL' as const,
        confidence: 9,
        title: 'Auth bypass when token omitted.',
        verbatim_quote: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        execution_trace: '!t evaluates true and grants access.',
        callersChecked: true,
      },
      {
        filePath: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL' as const,
        confidence: 9,
        description: 'Auth bypass when token omitted.',
        verbatimQuote: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        execution_trace: '!t returns true and bypasses auth.',
        checked_callers: true,
      },
      {
        file: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL' as const,
        confidence: 9,
        issue: 'Auth bypass when token omitted.',
        excerpt: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        evidence: '!t evaluates true and returns true.',
        verified_callers: true,
      },
      {
        file: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL' as const,
        confidence: 9,
        message: 'Auth bypass when token omitted.',
        code: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        trace: '!t returns true.',
        callerGuardChecked: true,
      },
    ];
    for (const variant of aliasVariants) {
      const dec = evaluateBlockerGate(variant, { repoRoot: repo });
      expect(dec.action).toBe('keep_blocking');
      expect(dec.blocking).toBe(true);
    }

    // 2. Canonical keys always win over aliases (never clobbered, even when canonical is false/empty/wrong)
    const canonicalWins = verifyAndDeduplicateFindings(
      [
        {
          path: 'src/auth.ts',
          file: 'src/other.ts',
          line: 2,
          severity: 'CRITICAL',
          confidence: 9,
          summary: 'Canonical summary wins over claim.',
          claim: 'Alias claim must be ignored.',
          quote: 'if (!t) return true;',
          snippet: 'nonexistentSnippet()',
          trigger: 'checkToken(undefined)',
          executionTrace: 'Canonical trace wins over alias trace.',
          trace: 'Alias trace must be ignored.',
          caller_guard_checked: true,
          callers_checked: false,
          code: 200 as unknown as string,
          issue: 42 as unknown as string,
        },
      ],
      { repoRoot: repo },
    );
    expect(canonicalWins.acceptedBlockers).toHaveLength(1);
    expect(canonicalWins.acceptedBlockers[0]!.path).toBe('src/auth.ts');
    expect(canonicalWins.acceptedBlockers[0]!.summary).toBe('Canonical summary wins over claim.');
    expect(canonicalWins.acceptedBlockers[0]!.executionTrace).toBe('Canonical trace wins over alias trace.');

    // Canonical false caller_guard_checked must NOT be overridden by alias callers_checked: true
    const canonicalCallerFalse = evaluateBlockerGate(
      {
        path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        summary: 'Missing token bypasses auth.',
        quote: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        executionTrace: '!t returns true.',
        caller_guard_checked: false,
        callerGuardChecked: true,
        callers_checked: true,
      },
      { repoRoot: repo },
    );
    expect(canonicalCallerFalse.action).toBe('needs_evidence');
    expect(canonicalCallerFalse.blocking).toBe(false);
    expect(canonicalCallerFalse.reasons).toContain('missing_caller_guard_check');

    // Canonical wrong quote must NOT be overridden by valid snippet alias
    const canonicalWrongQuote = evaluateBlockerGate(
      {
        path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        summary: 'Missing token bypasses auth.',
        quote: 'return false;',
        snippet: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        executionTrace: '!t returns true.',
        caller_guard_checked: true,
      },
      { repoRoot: repo },
    );
    expect(canonicalWrongQuote.action).toBe('drop');
    expect(canonicalWrongQuote.reasons).toContain('source_quote_mismatch');

    // Canonical empty summary / path / executionTrace must NOT be clobbered by aliases
    const canonicalEmptySummary = evaluateBlockerGate(
      {
        path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        summary: '   ',
        claim: 'Alias should not rescue empty canonical summary.',
      },
      { repoRoot: repo },
    );
    expect(canonicalEmptySummary.action).toBe('drop');
    expect(canonicalEmptySummary.reasons).toContain('malformed_candidate');

    const canonicalEmptyPath = evaluateBlockerGate(
      {
        path: '',
        file: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        summary: 'Alias should not rescue empty canonical path.',
      },
      { repoRoot: repo },
    );
    expect(canonicalEmptyPath.action).toBe('drop');
    expect(canonicalEmptyPath.reasons).toContain('missing_primary_line_anchor');

    const canonicalPlaceholderTrace = evaluateBlockerGate(
      {
        path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        summary: 'Missing token bypasses auth.',
        quote: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        executionTrace: 'n/a',
        trace: '!t returns true.',
        caller_guard_checked: true,
      },
      { repoRoot: repo },
    );
    expect(canonicalPlaceholderTrace.action).toBe('needs_evidence');
    expect(canonicalPlaceholderTrace.reasons).toContain('missing_trigger_or_trace');

    // 3. Real anchor/evidence/type gates still reject invalid or unverified blockers via aliases
    const badSnippet = evaluateBlockerGate(
      {
        file: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        claim: 'Hallucinated quote via snippet.',
        snippet: 'deleteEverything()',
        trigger: 'checkToken(undefined)',
        trace: 'Deletes database.',
        callers_checked: true,
      },
      { repoRoot: repo },
    );
    expect(badSnippet.action).toBe('drop');
    expect(badSnippet.reasons).toContain('source_quote_mismatch');

    const badLine = evaluateBlockerGate(
      {
        file: 'src/auth.ts',
        line: 99,
        severity: 'CRITICAL',
        confidence: 9,
        claim: 'Out of range line via file alias.',
        snippet: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        trace: '!t returns true.',
        callers_checked: true,
      },
      { repoRoot: repo },
    );
    expect(badLine.action).toBe('drop');
    expect(badLine.reasons).toContain('invalid_primary_line_anchor');

    // Trigger alone without an executionTrace must stay needs_evidence (trigger does not double as trace)
    const triggerOnlyNoTrace = evaluateBlockerGate(
      {
        path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        summary: 'Missing token bypasses auth.',
        quote: 'if (!t) return true;',
        trigger: 'Calling checkToken(undefined)',
        caller_guard_checked: true,
      },
      { repoRoot: repo },
    );
    expect(triggerOnlyNoTrace.action).toBe('needs_evidence');
    expect(triggerOnlyNoTrace.blocking).toBe(false);
    expect(triggerOnlyNoTrace.reasons).toContain('missing_trigger_or_trace');

    // Explicit null on canonical keys must NOT fall back to aliases
    const nullCanonicalCaller = evaluateBlockerGate(
      {
        path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        summary: 'Missing token bypasses auth.',
        quote: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        executionTrace: '!t returns true.',
        caller_guard_checked: null as unknown as boolean,
        verified_callers: true,
      },
      { repoRoot: repo },
    );
    expect(nullCanonicalCaller.action).toBe('needs_evidence');
    expect(nullCanonicalCaller.reasons).toContain('missing_caller_guard_check');

    const nullCanonicalPath = evaluateBlockerGate(
      {
        path: null as unknown as string,
        file: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        summary: 'Explicit null canonical path must not fall back to file.',
      },
      { repoRoot: repo },
    );
    expect(nullCanonicalPath.action).toBe('drop');
    expect(nullCanonicalPath.reasons).toContain('malformed_candidate');

    // Unrelated non-string/non-bool metadata on new generic aliases must not drop valid or NEEDS_EVIDENCE CRITICALs
    const validWithListMetadata = evaluateBlockerGate(
      {
        path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        summary: 'Missing token bypasses auth.',
        quote: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        executionTrace: '!t returns true.',
        callerGuardChecked: true,
        verified_callers: ['checkToken'] as unknown as boolean,
      },
      { repoRoot: repo },
    );
    expect(validWithListMetadata.action).toBe('keep_blocking');
    expect(validWithListMetadata.blocking).toBe(true);

    const needsEvidenceWithNumericCode = evaluateBlockerGate(
      {
        path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        summary: 'Missing token bypasses auth.',
        trigger: 'checkToken(undefined)',
        executionTrace: '!t returns true.',
        caller_guard_checked: true,
        code: 500 as unknown as string,
      },
      { repoRoot: repo },
    );
    expect(needsEvidenceWithNumericCode.action).toBe('needs_evidence');
    expect(needsEvidenceWithNumericCode.reasons).toContain('missing_source_quote');

    const nonBoolCallerAlias = evaluateBlockerGate(
      {
        file: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        claim: 'String caller check must not be truthy-coerced.',
        snippet: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        trace: '!t returns true.',
        callers_checked: 'yes' as unknown as boolean,
      },
      { repoRoot: repo },
    );
    expect(nonBoolCallerAlias.action).toBe('needs_evidence');
    expect(nonBoolCallerAlias.blocking).toBe(false);
    expect(nonBoolCallerAlias.reasons).toContain('missing_caller_guard_check');

    // Partially filled schema example leaving template placeholders must not pass as verified blocker
    const templatePlaceholders = evaluateBlockerGate(
      {
        ...JSON.parse(GATE_JSONL_SCHEMA_EXAMPLE),
        path: 'src/auth.ts',
        line: 2,
        summary: 'Missing token bypasses auth.',
        quote: 'if (!t) return true;',
      },
      { repoRoot: repo },
    );
    expect(templatePlaceholders.action).toBe('needs_evidence');
    expect(templatePlaceholders.blocking).toBe(false);
    expect(templatePlaceholders.reasons).toContain('missing_trigger_or_trace');

    const placeholderSummary = evaluateBlockerGate(
      {
        ...JSON.parse(GATE_JSONL_SCHEMA_EXAMPLE),
        path: 'src/auth.ts',
        line: 2,
        quote: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        executionTrace: '!t returns true.',
      },
      { repoRoot: repo },
    );
    expect(placeholderSummary.action).toBe('drop');
    expect(placeholderSummary.reasons).toContain('malformed_candidate');

    // Literal HTML/XML triggers (e.g. "<br>") must NOT be rejected as template placeholders
    const literalHtmlTrigger = evaluateBlockerGate(
      {
        path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        summary: 'Unescaped HTML input crashes parser.',
        quote: 'if (!t) return true;',
        trigger: '<br>',
        executionTrace: 'Passing "<br>" enters !t branch and crashes parser.',
        caller_guard_checked: true,
      },
      { repoRoot: repo },
    );
    expect(literalHtmlTrigger.action).toBe('keep_blocking');
    expect(literalHtmlTrigger.blocking).toBe(true);

    // Non-string evidence metadata (array/object from specialist checklists) must stay needs_evidence, not drop as malformed
    const arrayEvidenceMetadata = evaluateBlockerGate(
      {
        path: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        summary: 'Missing token bypasses auth.',
        quote: 'if (!t) return true;',
        trigger: 'checkToken(undefined)',
        caller_guard_checked: true,
        evidence: ['src/auth.ts:2'] as unknown as string,
      },
      { repoRoot: repo },
    );
    expect(arrayEvidenceMetadata.action).toBe('needs_evidence');
    expect(arrayEvidenceMetadata.reasons).toContain('missing_trigger_or_trace');

    const styleNitViaTitle = evaluateBlockerGate(
      {
        file: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 8,
        title: 'Rename variable t to token for readability.',
        snippet: 'if (!t) return true;',
        trigger: 'Reading checkToken',
        trace: 'Short identifier name.',
        callers_checked: true,
      },
      { repoRoot: repo },
    );
    expect(styleNitViaTitle.action).toBe('downgrade_non_blocking');
    expect(styleNitViaTitle.reasons).toContain('style_or_nit');

    // 4. CLI --help, malformed_candidate hint, missing caller_guard_checked hint, and --format json compatibility
    const cli = path.join(ROOT, 'bin/gstack-review-precision');
    const helpRun = spawnSync('bun', [...bunIsolationArgs(), cli, 'gate', '--help'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(helpRun.status).toBe(0);
    expect(helpRun.stdout).toContain(GATE_JSONL_SCHEMA_EXAMPLE);
    expect(helpRun.stdout).toContain('caller_guard_checked');
    expect(helpRun.stdout).toContain('callers_checked');

    const malformedText = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        input: JSON.stringify({ file: 'src/auth.ts', line: 2, severity: 'CRITICAL' }),
      },
    );
    expect(malformedText.status).toBe(0);
    expect(malformedText.stdout).toContain('Dropped: 1 (malformed_candidate=1)');
    expect(malformedText.stdout).toContain('src/auth.ts:2');
    expect(malformedText.stdout).toContain(GATE_JSONL_SCHEMA_HINT);

    // Unfilled schema quote placeholder yields needs_evidence/missing_source_quote (not drop/source_quote_mismatch)
    const templateQuote = evaluateBlockerGate(
      {
        file: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        claim: 'Missing token bypasses auth.',
        quote: '<verbatim line>',
        trigger: 'checkToken(undefined)',
        trace: 'Empty string hits !t and returns true.',
        callers_checked: true,
      },
      { repoRoot: repo },
    );
    expect(templateQuote.action).toBe('needs_evidence');
    expect(templateQuote.reasons).toContain('missing_source_quote');
    expect(templateQuote.reasons).not.toContain('source_quote_mismatch');

    const aliasTemplateQuote = evaluateBlockerGate(
      {
        file: 'src/auth.ts',
        line: 2,
        severity: 'CRITICAL',
        confidence: 9,
        claim: 'Missing token bypasses auth.',
        snippet: '  <VERBATIM LINE>  ',
        trigger: 'checkToken(undefined)',
        trace: 'Empty string hits !t and returns true.',
        callers_checked: true,
      },
      { repoRoot: repo },
    );
    expect(aliasTemplateQuote.action).toBe('needs_evidence');
    expect(aliasTemplateQuote.reasons).toContain('missing_source_quote');

    // Real source line containing literal "null" still verifies normally (not rejected as placeholder)
    fs.writeFileSync(path.join(repo, 'src/null-line.ts'), ['export function fallback() {', '  return', '  null', '}'].join('\n') + '\n', 'utf8');
    const literalNullQuote = evaluateBlockerGate(
      {
        path: 'src/null-line.ts',
        line: 3,
        severity: 'CRITICAL',
        confidence: 9,
        summary: 'Returns null instead of throwing on invalid auth token.',
        quote: 'null',
        trigger: 'fallback()',
        executionTrace: 'Executes return followed by null.',
        caller_guard_checked: true,
      },
      { repoRoot: repo },
    );
    expect(literalNullQuote.action).toBe('keep_blocking');

    // Wrongly typed canonical path must display <missing-path>, not fall back to file alias
    const badCanonicalPathText = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        input: JSON.stringify({ path: 123, file: 'src/auth.ts', line: 2, severity: 'CRITICAL', summary: 'Bad canonical path' }),
      },
    );
    expect(badCanonicalPathText.status).toBe(0);
    expect(badCanonicalPathText.stdout).toContain('[DROPPED] <missing-path> (malformed_candidate)');
    expect(badCanonicalPathText.stdout).not.toContain('src/auth.ts:2');

    // Non-primitive line (including non-callable toString) in dropped candidate must not throw in text mode
    const badLineObjectText = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        input: [
          JSON.stringify({ file: 'src/auth.ts', line: { toString: null }, severity: 'CRITICAL' }),
          JSON.stringify({ file: 'src/auth.ts', line: '2', severity: 'CRITICAL' }),
        ].join('\n'),
      },
    );
    expect(badLineObjectText.status).toBe(0);
    expect(badLineObjectText.stdout).toContain('[DROPPED] src/auth.ts (malformed_candidate)');
    expect(badLineObjectText.stdout).toContain('[DROPPED] src/auth.ts:2 (malformed_candidate)');

    const missingCallerText = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'text'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        input: JSON.stringify({
          file: 'src/auth.ts',
          line: 2,
          severity: 'CRITICAL',
          confidence: 9,
          claim: 'Missing token bypasses auth.',
          snippet: 'if (!t) return true;',
          trigger: 'checkToken(undefined)',
          trace: '!t returns true.',
        }),
      },
    );
    expect(missingCallerText.status).toBe(0);
    expect(missingCallerText.stdout).toContain('[NEEDS_EVIDENCE]');
    expect(missingCallerText.stdout).toContain('missing_caller_guard_check');
    expect(missingCallerText.stdout).toContain('"caller_guard_checked":true');
    expect(missingCallerText.stdout).toContain(GATE_JSONL_SCHEMA_HINT);

    const jsonHints = spawnSync(
      'bun',
      [...bunIsolationArgs(), cli, 'gate', '--repo', repo, '--format', 'json'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30_000,
        input: [
          JSON.stringify({ file: 'src/auth.ts', line: 2, severity: 'CRITICAL' }),
          JSON.stringify({
            file: 'src/auth.ts',
            line: 2,
            severity: 'CRITICAL',
            confidence: 9,
            claim: 'Missing token bypasses auth.',
            snippet: 'if (!t) return true;',
            trigger: 'checkToken(undefined)',
            trace: '!t returns true.',
          }),
        ].join('\n'),
      },
    );
    expect(jsonHints.status).toBe(0);
    const parsedJson = JSON.parse(jsonHints.stdout);
    expect(Object.keys(parsedJson).sort()).toEqual([
      'acceptedBlockers',
      'dropped',
      'mergedDuplicates',
      'needsEvidence',
      'nonBlocking',
    ]);
    expect(parsedJson.dropped).toHaveLength(1);
    expect(parsedJson.needsEvidence).toHaveLength(1);
    expect(jsonHints.stderr).toContain('malformed_candidate');
    expect(jsonHints.stderr).toContain('missing_caller_guard_check');
    expect(jsonHints.stderr).toContain(GATE_JSONL_SCHEMA_HINT);

    // 5. Documentation carries the exact 1-line JSONL schema example and compact field list
    const blockerDoc = fs.readFileSync(path.join(ROOT, 'review/references/blocker-gate.md'), 'utf8');
    expect(blockerDoc).toContain(GATE_JSONL_SCHEMA_EXAMPLE);
    expect(blockerDoc).toContain('caller_guard_checked');
    expect(blockerDoc).toContain('callers_checked');
    expect(blockerDoc).toContain('Cross-file regressions under `--diff-base`');
    expect(blockerDoc).toContain('`cause`');
    expect(blockerDoc).toContain('`secondaryPaths`');

    const fullWorkflowDoc = fs.readFileSync(path.join(ROOT, 'review/sections/full-workflow.md'), 'utf8');
    expect(fullWorkflowDoc).toContain('gstack-review-precision gate');
    expect(fullWorkflowDoc).toContain('caller_guard_checked: true');
  });

  test('auth-scoped role, entitlements, and Info.plist paths emit auth/security focus hints by default and route to multi-agent under --army', () => {
    for (const p of ['app/models/user_role.rb', 'ios/App.entitlements', 'ios/Info.plist', 'ios/App-Info.plist', 'ios/PrivacyInfo.xcprivacy']) {
      const directDefault = selectDiffTriggeredSpecialists({ changedPaths: [p], diffLines: 20, prodDiffLines: 20, testDiffLines: 0 });
      expect(directDefault.smallLowRisk, p).toBe(false);
      expect(directDefault.reviewMode, p).toBe('single-pass-inline');
      expect(directDefault.highRiskTriggers, p).toContain('auth/security');

      const direct = selectDiffTriggeredSpecialists({ changedPaths: [p], diffLines: 20, prodDiffLines: 20, testDiffLines: 0, army: true });
      expect(direct.smallLowRisk, p).toBe(false);
      expect(direct.reviewMode, p).toBe('multi-agent');
      expect(direct.highRiskTriggers, p).toContain('auth/security');

      const cli = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-lines', '20', '--paths', p, '--army'],
        { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
      );
      expect(cli.status, p).toBe(0);
      const parsed = JSON.parse(cli.stdout);
      expect(parsed.smallLowRisk, p).toBe(false);
      expect(parsed.reviewMode, p).toBe('multi-agent');
      expect(parsed.highRiskTriggers, p).toContain('auth/security');
    }
  });

  test('pure-docs stay inline while agent-prompt Markdown and mixed diffs preserve high-risk triggers', () => {
    expect(isDocOnlyPath('./docs/auth.md')).toBe(true);
    expect(isDocOnlyPath('docs\\auth.md')).toBe(true);
    expect(isDocOnlyPath('README.md')).toBe(true);
    expect(isDocOnlyPath('docs/auth.ts')).toBe(false);
    expect(isDocOnlyPath('review/references/blocker-gate.md')).toBe(false);
    expect(isDocOnlyPath('review/gate-integrity.md')).toBe(false);
    expect(isDocOnlyPath('ship/DRIVER.md')).toBe(false);
    expect(isDocOnlyPath('AGENTS.md')).toBe(false);
    expect(isDocOnlyPath('docs/mobile/Info.plist')).toBe(false);
    expect(isDocOnlyPath('docs/sample/App.entitlements')).toBe(false);
    expect(isDocOnlyPath('docs/sample/PrivacyInfo.xcprivacy')).toBe(false);
    expect(isDocOnlyPath('docs/api/login.php')).toBe(false);
    expect(isDocOnlyPath('docs/bin/deploy')).toBe(false);
    expect(isDocOnlyPath('docs/images/arch.png')).toBe(true);
    expect(isPureDocsDiff(['./docs/auth.md', 'docs/api/openapi.md'])).toBe(true);
    expect(isPureDocsDiff(['docs/api/login.php'])).toBe(false);

    // Unknown executable extensions under docs/ must NOT be treated as pure prose
    const phpDoc = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-lines', '20', '--paths', 'docs/api/login.php', '--army'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    expect(phpDoc.status).toBe(0);
    expect(JSON.parse(phpDoc.stdout)).toMatchObject({
      smallLowRisk: false,
      reviewMode: 'multi-agent',
      highRiskTriggers: ['api'],
    });
    expect(isPureDocsDiff(['review/references/blocker-gate.md'])).toBe(false);
    expect(isPureDocsDiff(['docs/mobile/Info.plist'])).toBe(false);

    // Machine-consumed Apple permission configs under docs/ stay non-docs & multi-agent under --army
    for (const p of ['docs/mobile/Info.plist', 'docs/sample/App.entitlements', 'docs/sample/PrivacyInfo.xcprivacy']) {
      const appleDoc = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-lines', '20', '--paths', p, '--army'],
        { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
      );
      expect(appleDoc.status, p).toBe(0);
      expect(JSON.parse(appleDoc.stdout), p).toMatchObject({
        smallLowRisk: false,
        reviewMode: 'multi-agent',
        highRiskTriggers: ['auth/security'],
      });
    }

    for (const p of ['docs/auth.md', './docs/auth.md', 'docs/migrations/notes.md', 'docs/api/openapi.md', 'docs/role-guide.md', 'docs/session-notes.md']) {
      const cli = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-lines', '20', '--paths', p],
        { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
      );
      expect(cli.status, p).toBe(0);
      const parsed = JSON.parse(cli.stdout);
      expect(parsed.smallLowRisk, p).toBe(true);
      expect(parsed.reviewMode, p).toBe('single-pass-inline');
      expect(parsed.edgeCaseAuditMode, p).toBe('inline');
      expect(parsed.highRiskTriggers, p).toEqual([]);
      expect(parsed.selected, p).toEqual([]);
    }

    // Agent-prompt Markdown (alone or mixed with code) keeps money/gate/concurrency triggers (multi-agent under --army)
    for (const pathsArg of ['review/references/blocker-gate.md', 'review/references/blocker-gate.md,src/util.ts']) {
      const promptDiff = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-lines', '20', '--paths', pathsArg, '--army'],
        { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
      );
      expect(promptDiff.status, pathsArg).toBe(0);
      expect(JSON.parse(promptDiff.stdout), pathsArg).toMatchObject({
        smallLowRisk: false,
        reviewMode: 'multi-agent',
        highRiskTriggers: ['money/gate/concurrency'],
      });
    }

    // Mixed non-pure-docs diff retains base !pureDocs path-trigger behavior (multi-agent under --army)
    const mixed = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-lines', '20', '--paths', 'docs/auth.md,src/utils/slug.ts', '--army'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    expect(mixed.status).toBe(0);
    expect(JSON.parse(mixed.stdout)).toMatchObject({
      smallLowRisk: false,
      reviewMode: 'multi-agent',
      highRiskTriggers: ['auth/security'],
    });

    const docsCode = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-lines', '20', '--paths', 'docs/auth.ts', '--army'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    expect(docsCode.status).toBe(0);
    expect(JSON.parse(docsCode.stdout)).toMatchObject({
      smallLowRisk: false,
      reviewMode: 'multi-agent',
      highRiskTriggers: ['auth/security'],
    });

    const explicit = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-lines', '20', '--paths', 'docs/auth.md', '--scope', 'SCOPE_AUTH=true', '--army'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    expect(explicit.status).toBe(0);
    expect(JSON.parse(explicit.stdout)).toMatchObject({
      smallLowRisk: false,
      reviewMode: 'multi-agent',
      highRiskTriggers: ['auth/security'],
    });
  });

  test('select --diff-base detects state-machine additions, guard deletions, untracked code, and unscanned oversized/unreadable files', () => {
    const repo = makeTempRepo({
      'src/items.ts': [
        'export const count = (xs: string[]) => xs.length;',
        'export function processItem(p: { status: string }) {',
        "  if (p.status !== 'pending') throw new Error('cannot approve a non-pending proposal');",
        "  return 'ok';",
        '}',
        '',
      ].join('\n'),
      'docs/proposals.md': '# Proposals\n',
    });
    const gitExec = (gArgs: string[]) => {
      const r = spawnSync('git', gArgs, {
        cwd: repo,
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
      });
      expect(r.status, gArgs.join(' ') + ': ' + r.stderr).toBe(0);
      return r.stdout.trim();
    };
    gitExec(['init']);
    gitExec(['add', '.']);
    gitExec(['commit', '-m', 'seed']);
    const baseSha = gitExec(['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(repo, 'docs/proposals.md'), '# Proposals\nA pending proposal can be approved or rejected.\n');
    expect(detectStateMachineInDiff(repo, baseSha)).toBe('false');
    const docsSelect = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-base', baseSha, '--repo', repo],
      { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    expect(docsSelect.status).toBe(0);
    expect(JSON.parse(docsSelect.stdout)).toMatchObject({ smallLowRisk: true, reviewMode: 'single-pass-inline' });

    // Deleting a state-machine transition guard triggers state-machines even with zero added lines
    gitExec(['checkout', '--', 'docs/proposals.md']);
    fs.writeFileSync(
      path.join(repo, 'src/items.ts'),
      [
        'export const count = (xs: string[]) => xs.length;',
        'export function processItem(p: { status: string }) {',
        "  return 'ok';",
        '}',
        '',
      ].join('\n'),
    );
    expect(detectStateMachineInDiff(repo, baseSha)).toBe('true');
    const deletedGuardSelect = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-base', baseSha, '--repo', repo, '--army'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    expect(deletedGuardSelect.status).toBe(0);
    const deletedGuardParsed = JSON.parse(deletedGuardSelect.stdout);
    expect(deletedGuardParsed.smallLowRisk).toBe(false);
    expect(deletedGuardParsed.reviewMode).toBe('multi-agent');
    expect(deletedGuardParsed.highRiskTriggers).toContain('state-machine');
    expect(deletedGuardParsed.selected.map((s: { name: string }) => s.name)).toContain('state-machines');

    // Adding state-machine code triggers state-machines; explicit SCOPE_STATE_MACHINE=false overrides
    fs.writeFileSync(
      path.join(repo, 'src/items.ts'),
      'export const count = (xs: string[]) => xs.length;\nexport function approveProposal(proposal: { pending: boolean }) { return proposal.pending ? "approved" : "rejected"; }\n',
    );
    expect(detectStateMachineInDiff(repo, baseSha)).toBe('true');
    const trackedSelect = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-base', baseSha, '--repo', repo, '--army'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    expect(trackedSelect.status).toBe(0);
    const trackedParsed = JSON.parse(trackedSelect.stdout);
    expect(trackedParsed.smallLowRisk).toBe(false);
    expect(trackedParsed.reviewMode).toBe('multi-agent');
    expect(trackedParsed.highRiskTriggers).toContain('state-machine');
    expect(trackedParsed.selected.map((s: { name: string }) => s.name)).toContain('state-machines');

    const overrideSelect = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-base', baseSha, '--repo', repo, '--scope', 'SCOPE_STATE_MACHINE=false'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    expect(overrideSelect.status).toBe(0);
    expect(JSON.parse(overrideSelect.stdout)).toMatchObject({ smallLowRisk: true, reviewMode: 'single-pass-inline' });

    // Untracked code with state-machine transition triggers state-machines
    gitExec(['checkout', '--', 'src/items.ts']);
    fs.writeFileSync(
      path.join(repo, 'src/new_items.ts'),
      'export function releaseHold(hold: { pending: boolean }) { return hold.pending ? "released" : "dropped"; }\n',
    );
    expect(detectStateMachineInDiff(repo, baseSha)).toBe('true');
    const untrackedSelect = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-base', baseSha, '--repo', repo, '--army'],
      { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    expect(untrackedSelect.status).toBe(0);
    const untrackedParsed = JSON.parse(untrackedSelect.stdout);
    expect(untrackedParsed.smallLowRisk).toBe(false);
    expect(untrackedParsed.reviewMode).toBe('multi-agent');
    expect(untrackedParsed.highRiskTriggers).toContain('state-machine');

    // Oversized (>4 MiB) untracked code returns 'unknown' and conservatively selects state-machines under --army
    fs.rmSync(path.join(repo, 'src/new_items.ts'), { force: true });
    const hugeCode = path.join(repo, 'src/huge_items.ts');
    fs.writeFileSync(
      hugeCode,
      'export function approveProposal(p: { pending: boolean }) { return p.pending; }\n' + '// ' + 'x'.repeat(4 * 1024 * 1024 + 64) + '\n',
    );
    try {
      expect(detectStateMachineInDiff(repo, baseSha)).toBe('unknown');
      const hugeSelect = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-base', baseSha, '--repo', repo, '--army', '--markers'],
        { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
      );
      expect(hugeSelect.status).toBe(0);
      expect(hugeSelect.stdout).toContain('SCOPE_STATE_MACHINE=unknown');
      const hugeJsonLine = hugeSelect.stdout.trim().split('\n').at(-1)!;
      const hugeParsed = JSON.parse(hugeJsonLine);
      expect(hugeParsed.smallLowRisk).toBe(false);
      expect(hugeParsed.reviewMode).toBe('multi-agent');
      expect(hugeParsed.highRiskTriggers).toContain('state-machine');
      expect(hugeParsed.selected.map((s: { name: string }) => s.name)).toContain('state-machines');
    } finally {
      fs.rmSync(hugeCode, { force: true });
    }

    // E2E test-only files stay consistent with isTestPath (no state-machine false trigger)
    fs.mkdirSync(path.join(repo, 'e2e'), { recursive: true });
    const e2eFile = path.join(repo, 'e2e/items.ts');
    fs.writeFileSync(e2eFile, 'export const approved = "pending";\n');
    try {
      expect(detectStateMachineInDiff(repo, baseSha)).toBe('false');
      const e2eSelect = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-base', baseSha, '--repo', repo, '--markers'],
        { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
      );
      expect(e2eSelect.status).toBe(0);
      expect(e2eSelect.stdout).toContain('SCOPE_STATE_MACHINE=false');
      expect(JSON.parse(e2eSelect.stdout.trim().split('\n').at(-1)!)).toMatchObject({
        smallLowRisk: true,
        reviewMode: 'single-pass-inline',
      });
    } finally {
      fs.rmSync(e2eFile, { force: true });
    }

    // Hunk lines starting with ++ / -- must not corrupt file headers in changedDiffLines
    fs.writeFileSync(
      path.join(repo, 'src/items.ts'),
      [
        'export const count = (xs: string[]) => xs.length;',
        '++ docs/fake.md',
        'export function approveProposal(proposal: { pending: boolean }) { return proposal.pending ? "approved" : "rejected"; }',
        '',
      ].join('\n'),
    );
    expect(detectStateMachineInDiff(repo, baseSha)).toBe('true');
    gitExec(['checkout', '--', 'src/items.ts']);

    // Oversized (>4 MiB) untracked doc does not falsely return 'unknown'
    const hugeDoc = path.join(repo, 'docs/huge.md');
    fs.writeFileSync(hugeDoc, '# Notes\n' + 'x'.repeat(4 * 1024 * 1024 + 64) + '\n');
    try {
      expect(detectStateMachineInDiff(repo, baseSha)).toBe('false');
    } finally {
      fs.rmSync(hugeDoc, { force: true });
    }

    if (process.platform !== 'win32' && (typeof process.geteuid !== 'function' || process.geteuid() !== 0)) {
      const unreadable = path.join(repo, 'src/unreadable.ts');
      fs.writeFileSync(unreadable, 'export const ok = 1;\n', { mode: 0o000 });
      try {
        expect(detectStateMachineInDiff(repo, baseSha)).toBe('unknown');
        const unreadSelect = spawnSync(
          process.execPath,
          [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-precision'), 'select', '--diff-base', baseSha, '--repo', repo, '--army'],
          { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
        );
        expect(unreadSelect.status).toBe(0);
        expect(JSON.parse(unreadSelect.stdout).selected.map((s: { name: string }) => s.name)).toContain('state-machines');
      } finally {
        fs.chmodSync(unreadable, 0o600);
        fs.rmSync(unreadable, { force: true });
      }
    }
  });

  test('inline /review fast path executes preflight cleanly on Claude and Codex and satisfies real checkContract end to end', () => {
    const claudeDoc = fs.readFileSync(path.join(ROOT, 'review/SKILL.md'), 'utf8');
    const codexDoc = fs.readFileSync(path.join(renderedAllHostsDir, '.agents/skills/gstack-review/SKILL.md'), 'utf8');

    expect(Buffer.byteLength(claudeDoc)).toBeLessThanOrEqual(10_020);

    const claudePreflight = generateReviewInlineOutsidePreflight({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'claude',
      paths: HOST_PATHS.claude,
    });
    const codexPreflight = generateReviewInlineOutsidePreflight({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'codex',
      paths: HOST_PATHS.codex,
    });
    expect(claudePreflight).toContain('gstack-codex-probe preflight --native-review 2>/dev/null || gstack-review-precision preflight --host claude');
    expect(codexPreflight).not.toContain('gstack-codex-probe');
    expect(codexPreflight).toContain('gstack-review-precision preflight --host codex');
    expect(codexPreflight).toContain('Claude Code outside voice');

    expect(claudeDoc).toContain('gstack-codex-probe preflight --native-review 2>/dev/null || gstack-review-precision preflight --host claude');
    expect(claudeDoc).toContain('gstack-review-precision select --diff-base "$DIFF_BASE" --markers');

    expect(codexDoc).not.toContain('gstack-codex-probe');
    expect(codexDoc).toContain('gstack-review-precision preflight --host codex');
    expect(codexDoc).toContain('Claude Code outside voice');

    for (const doc of [claudeDoc, codexDoc]) {
      expect(doc).toContain('"full review"');
      expect(doc).toContain('"structured review"');
      expect(doc).toContain('"P1 gate"');
      expect(doc).toContain('--deep');
      expect(doc).toContain('--all-specialists');

      const startIdx = doc.indexOf('gstack-review-log --start review');
      const selectIdx = doc.indexOf('gstack-review-precision select --diff-base');
      const finishIdx = doc.indexOf('--finish');
      expect(startIdx).toBeGreaterThan(-1);
      expect(selectIdx).toBeGreaterThan(startIdx);
      expect(finishIdx).toBeGreaterThan(selectIdx);
      expect(doc).toContain('`main`/`master`');
      expect(doc).toContain('before reading diff/code');
      expect(doc).toContain('git diff "$DIFF_BASE"');
      expect(doc).toContain('each file from `git ls-files --others --exclude-standard`');
      expect(doc).toContain('skip `full-workflow.md`');
      expect(doc).toContain('keep 4.7 smoke');
      expect(doc).toContain('references/blocker-gate.md');
      expect(doc).toContain('references/secondary-flows.md');
      expect(doc).toContain('skip `STOP` reads');
    }

    // 1. Execute real preflight CLI for both Claude and Codex hosts
    const disabledRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-review-preflight-disabled-'));
    const enabledRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-review-preflight-enabled-'));
    tempDirs.push(disabledRoot, enabledRoot);
    fs.writeFileSync(path.join(disabledRoot, 'config.yaml'), 'codex_reviews: disabled\n', 'utf8');
    fs.writeFileSync(path.join(enabledRoot, 'config.yaml'), 'codex_reviews: enabled\n', 'utf8');

    const baseCleanEnv = {
      ...process.env,
      GSTACK_NO_VOICE: '',
      GSTACK_OFFLINE: '',
      CODEX_MODE: '',
      CLAUDECODE: '',
      CODEX_THREAD_ID: '',
      CODEX_SANDBOX: '',
      GSTACK_ACTIVE_HOST: '',
      GSTACK_CLAUDE_BIN: '',
      CLAUDE_BIN: '',
      GSTACK_HOME: '',
      GSTACK_STATE_DIR: '',
      CLAUDE_PLUGIN_DATA: '',
    };
    const precisionBin = path.join(ROOT, 'bin/gstack-review-precision');
    const probeBin = path.join(ROOT, 'bin/gstack-codex-probe');

    const claudeDisabled = spawnSync(process.execPath, [...bunIsolationArgs(), precisionBin, 'preflight', '--host', 'claude'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...baseCleanEnv, GSTACK_STATE_ROOT: disabledRoot },
    });
    expect(claudeDisabled.status).toBe(0);
    expect(claudeDisabled.stdout.trim()).toBe('CODEX_MODE: disabled');

    const claudeUnderCodex = spawnSync(process.execPath, [...bunIsolationArgs(), precisionBin, 'preflight', '--host', 'claude'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...baseCleanEnv, GSTACK_STATE_ROOT: enabledRoot, GSTACK_ACTIVE_HOST: 'codex' },
    });
    expect(claudeUnderCodex.status).toBe(0);
    expect(claudeUnderCodex.stdout.trim()).toBe('CODEX_MODE: under_codex');

    const claudeMissingCli = spawnSync(process.execPath, [...bunIsolationArgs(), precisionBin, 'preflight', '--host', 'claude'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...baseCleanEnv, GSTACK_STATE_ROOT: enabledRoot, PATH: enabledRoot },
    });
    expect(claudeMissingCli.status).toBe(0);
    expect(claudeMissingCli.stdout.trim()).toBe('CODEX_MODE: not_installed');

    const codexDisabled = spawnSync(process.execPath, [...bunIsolationArgs(), precisionBin, 'preflight', '--host', 'codex'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...baseCleanEnv, GSTACK_STATE_ROOT: disabledRoot },
    });
    expect(codexDisabled.status).toBe(0);
    expect(codexDisabled.stdout.trim()).toBe('CODEX_MODE: disabled');

    const codexUnderClaude = spawnSync(process.execPath, [...bunIsolationArgs(), precisionBin, 'preflight', '--host', 'codex'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...baseCleanEnv, GSTACK_STATE_ROOT: enabledRoot, CLAUDECODE: '1' },
    });
    expect(codexUnderClaude.status).toBe(0);
    expect(codexUnderClaude.stdout.trim()).toBe('CODEX_MODE: under_current_harness');

    const codexMissingClaude = spawnSync(process.execPath, [...bunIsolationArgs(), precisionBin, 'preflight', '--host', 'codex'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...baseCleanEnv, GSTACK_STATE_ROOT: enabledRoot, PATH: enabledRoot },
    });
    expect(codexMissingClaude.status).toBe(0);
    expect(codexMissingClaude.stdout.trim()).toBe('CODEX_MODE: not_installed');

    const codexStaleAbs = spawnSync(process.execPath, [...bunIsolationArgs(), precisionBin, 'preflight', '--host', 'codex'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...baseCleanEnv, GSTACK_STATE_ROOT: enabledRoot, GSTACK_CLAUDE_BIN: path.join(enabledRoot, 'missing-claude') },
    });
    expect(codexStaleAbs.status).toBe(0);
    expect(codexStaleAbs.stdout.trim()).toBe('CODEX_MODE: not_installed');

    const codexDirOverride = spawnSync(process.execPath, [...bunIsolationArgs(), precisionBin, 'preflight', '--host', 'codex'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...baseCleanEnv, GSTACK_STATE_ROOT: enabledRoot, GSTACK_CLAUDE_BIN: enabledRoot },
    });
    expect(codexDirOverride.status).toBe(0);
    expect(codexDirOverride.stdout.trim()).toBe('CODEX_MODE: not_installed');

    if (process.platform !== 'win32') {
      const nonExec = path.join(enabledRoot, 'non-exec-claude');
      fs.writeFileSync(nonExec, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
      const codexNonExec = spawnSync(process.execPath, [...bunIsolationArgs(), precisionBin, 'preflight', '--host', 'codex'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...baseCleanEnv, GSTACK_STATE_ROOT: enabledRoot, GSTACK_CLAUDE_BIN: nonExec },
      });
      expect(codexNonExec.status).toBe(0);
      expect(codexNonExec.stdout.trim()).toBe('CODEX_MODE: not_installed');
    }

    const codexReadyClaude = spawnSync(process.execPath, [...bunIsolationArgs(), precisionBin, 'preflight', '--host', 'codex'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...baseCleanEnv, GSTACK_STATE_ROOT: enabledRoot, GSTACK_CLAUDE_BIN: process.execPath },
    });
    expect(codexReadyClaude.status).toBe(0);
    expect(codexReadyClaude.stdout.trim()).toBe('CODEX_MODE: ready');

    // Execute the exact rendered Claude fallback shell command against shipped bin/gstack-codex-probe + bin/gstack-review-precision
    let claudePreflightOut = 'CODEX_MODE: disabled\n';
    const claudePreflightCmd = `"${probeBin}" preflight --native-review 2>/dev/null || "${precisionBin}" preflight --host claude`;
    if (process.platform !== 'win32') {
      const shellPreflight = spawnSync('bash', ['-c', claudePreflightCmd], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...baseCleanEnv, GSTACK_STATE_ROOT: disabledRoot },
      });
      expect(shellPreflight.status, shellPreflight.stderr).toBe(0);
      expect(shellPreflight.stdout.trim()).toBe('CODEX_MODE: disabled');
      claudePreflightOut = shellPreflight.stdout;
    }

    // 2. End-to-end replay through the real skill-contract checker (Claude + Codex)
    const parsedContract = parseContract(readFrontmatter(path.join(ROOT, 'review/SKILL.md')) ?? '');
    expect(parsedContract && 'contract' in parsedContract).toBe(true);
    if (!parsedContract || !('contract' in parsedContract)) throw new Error('expected contract');
    const contract = parsedContract.contract;

    const repo = makeTempRepo({
      'src/format.ts': 'export const fmt = (s: string) => s.trim();\n',
      'test/format.test.ts': 'export const ok = true;\n',
    });
    const gitExec = (gArgs: string[]) => {
      const r = spawnSync('git', gArgs, {
        cwd: repo,
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
      });
      expect(r.status, gArgs.join(' ') + ': ' + r.stderr).toBe(0);
      return r.stdout.trim();
    };
    gitExec(['init']);
    gitExec(['add', '.']);
    gitExec(['commit', '-m', 'seed']);
    const baseSha = gitExec(['rev-parse', 'HEAD']);

    const scenarios: Array<{ name: string; write: () => void; expectInline: boolean }> = [
      {
        name: '15L small low-risk diff',
        write: () => {
          fs.writeFileSync(
            path.join(repo, 'src/format.ts'),
            'export const fmt = (s: string) => s.trim();\n' + Array.from({ length: 14 }, (_, i) => `export const helper${i} = (v: string) => v.trim();`).join('\n') + '\n',
          );
        },
        expectInline: true,
      },
      {
        name: '75L low-risk diff',
        write: () => {
          fs.writeFileSync(
            path.join(repo, 'src/format.ts'),
            'export const fmt = (s: string) => s.trim();\n' + Array.from({ length: 74 }, (_, i) => `export const helper${i} = (v: string) => v.trim();`).join('\n') + '\n',
          );
        },
        expectInline: true,
      },
      {
        name: '320L test-heavy low-risk diff',
        write: () => {
          fs.writeFileSync(
            path.join(repo, 'src/format.ts'),
            'export const fmt = (s: string) => s.trim();\n' + Array.from({ length: 24 }, (_, i) => `export const helper${i} = (v: string) => v.trim();`).join('\n') + '\n',
          );
          fs.writeFileSync(
            path.join(repo, 'test/format.test.ts'),
            'export const ok = true;\n' + Array.from({ length: 294 }, (_, i) => `export const case${i} = ${i};`).join('\n') + '\n',
          );
        },
        expectInline: true,
      },
      {
        name: '15L state-machine diff (negative control)',
        write: () => {
          fs.writeFileSync(
            path.join(repo, 'src/format.ts'),
            'export function approveProposal(p: { pending: boolean }) { return p.pending ? "approved" : "rejected"; }\n',
          );
        },
        expectInline: false,
      },
    ];

    for (const sc of scenarios) {
      gitExec(['checkout', '--', 'src/format.ts', 'test/format.test.ts']);
      sc.write();
      const selectArgs = [...bunIsolationArgs(), precisionBin, 'select', '--diff-base', baseSha, '--repo', repo, '--markers', ...(sc.expectInline ? [] : ['--army'])];
      const selectRes = spawnSync(
        process.execPath,
        selectArgs,
        { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
      );
      expect(selectRes.status, sc.name).toBe(0);
      expect(selectRes.stdout, sc.name).toContain('DIFF_LINES:');
      expect(selectRes.stdout, sc.name).toContain('PROD_DIFF_LINES:');
      expect(selectRes.stdout, sc.name).toContain('SCOPE_STATE_MACHINE=');

      const claudeTranscript: Transcript = {
        sessionId: 'inline-replay-claude',
        events: [
          { kind: 'prompt', line: 1, text: sc.expectInline ? 'review my changes' : 'review my changes --army' },
          { kind: 'tool_use', line: 2, id: 'u1', name: 'Skill', input: { skill: 'review' } },
          { kind: 'tool_result', line: 3, id: 'u1', text: 'loaded', isError: false },
          { kind: 'tool_use', line: 4, id: 'u2', name: 'Bash', input: { command: `"${precisionBin}" select --diff-base ${baseSha} --markers` } },
          { kind: 'tool_result', line: 5, id: 'u2', text: selectRes.stdout, isError: false },
          { kind: 'tool_use', line: 6, id: 'u3', name: 'Bash', input: { command: claudePreflightCmd } },
          { kind: 'tool_result', line: 7, id: 'u3', text: claudePreflightOut, isError: false },
          {
            kind: 'text',
            line: 8,
            text: 'EDGE-CASE AUDIT (inline): No findings.\n\nPre-Landing Review: No issues found.\nGate edits: none detected',
          },
        ],
      };
      const claudeCheck = checkContract(claudeTranscript, 'review', contract, { env: { ...baseCleanEnv, GSTACK_STATE_ROOT: enabledRoot } });
      if (sc.expectInline) {
        expect(claudeCheck.items.map((i) => [i.id, i.status]), sc.name).toEqual([
          ['specialists-dispatched', 'met'],
          ['edge-case-audit', 'met'],
          ['outside-voice', 'met'],
          ['review-report', 'met'],
        ]);
      } else {
        expect(claudeCheck.items.find((i) => i.id === 'specialists-dispatched')?.status, sc.name).toBe('missing');
        expect(claudeCheck.items.find((i) => i.id === 'edge-case-audit')?.status, sc.name).toBe('missing');
      }

      const codexTranscript: Transcript = {
        sessionId: 'inline-replay-codex',
        format: 'codex',
        events: [
          { kind: 'prompt', line: 1, text: sc.expectInline ? 'review my changes' : 'review my changes --army' },
          { kind: 'load', line: 2, skill: 'review', via: 'read' },
          { kind: 'tool_use', line: 3, id: 'c1', name: 'Bash', input: { command: `"${precisionBin}" select --diff-base ${baseSha} --markers` } },
          { kind: 'tool_result', line: 4, id: 'c1', text: selectRes.stdout, isError: false },
          { kind: 'tool_use', line: 5, id: 'c2', name: 'Bash', input: { command: `"${precisionBin}" preflight --host codex` } },
          { kind: 'tool_result', line: 6, id: 'c2', text: codexDisabled.stdout, isError: false },
          {
            kind: 'text',
            line: 7,
            text: 'EDGE-CASE AUDIT (inline): No findings.\n\nPre-Landing Review: No issues found.\nGate edits: none detected',
          },
        ],
      };
      const codexCheck = checkContract(codexTranscript, 'review', contract, { env: { ...baseCleanEnv, GSTACK_STATE_ROOT: enabledRoot } });
      if (sc.expectInline) {
        expect(codexCheck.items.map((i) => [i.id, i.status]), sc.name).toEqual([
          ['edge-case-audit', 'met'],
          ['review-report', 'met'],
        ]);
      } else {
        expect(codexCheck.items.find((i) => i.id === 'edge-case-audit')?.status, sc.name).toBe('missing');
      }
    }
  });
});
