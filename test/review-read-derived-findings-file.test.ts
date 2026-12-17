import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { dispositionedOn, ruledOn, showDispositioned } from '../lib/gate-dispositions';
import { hasNonZeroDerivedCount, hydratedMatchesDiskRows, isDerivedContradictory, readContainedFindingsFile } from '../lib/review-derived-findings';
import { evaluateReviewRun, validateShipRow } from '../lib/review-eligibility';
import { ReviewLogError, bindReview, deriveFromFindings, isFileHydratedDerivedRow, reviewFreshness, rulingGap, withCollectedFindings } from '../lib/review-evidence';
import { reviewRowKey, summarizeReviewLoop } from '../lib/review-scope';
import { clearByReview, clearByTrailer } from '../lib/review-trailer-clearing';
import { shiftedRulings } from '../lib/ruled-notes';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const WTREE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function notedFindingsJsonl(count: number): string {
  return Array.from({ length: count }, (_, idx) => JSON.stringify({
    fingerprint: `src/a.ts:${idx + 1}:nit`,
    severity: 'INFORMATIONAL',
    blocking: false,
    action: 'noted',
    path: 'src/a.ts',
    line: idx + 1,
    summary: `noted item #${idx + 1}`,
  })).join('\n') + '\n';
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function baseCleanDerivedRow(
  findingsFile: string,
  findingsSha?: string,
  count = 4,
): Record<string, any> {
  return {
    skill: 'review',
    via: 'ship',
    status: 'clean',
    status_source: 'derived',
    completed: true,
    converged: true,
    issues_found: count,
    unresolved: 0,
    critical_gaps: 0,
    critical: 0,
    findings_total: count,
    findings_open: 0,
    findings_resolved: count,
    findings_file: findingsFile,
    ...(findingsSha !== undefined ? { findings_sha256: findingsSha } : {}),
    wtree: WTREE,
    review_binding: { state: 'verified', start_wtree: WTREE, end_wtree: WTREE },
  };
}

describe('withCollectedFindings and reviewFreshness on clean derived rows', () => {
  test('resolves clean derived rows with issues_found > 0 under stateRoot, cwd, and os.tmpdir()', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-clean-'));
    try {
      const stateRoot = path.join(tmp, 'state');
      const cwd = path.join(tmp, 'repo');
      const tmpFindingsDir = path.join(tmp, 'tmp-findings');
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(tmpFindingsDir, { recursive: true });

      const content = notedFindingsJsonl(4);
      const digest = sha256(content);

      const stateFile = path.join(stateRoot, 'findings-state.jsonl');
      const cwdFile = path.join(cwd, 'findings-cwd.jsonl');
      const tmpFile = path.join(tmpFindingsDir, 'findings-tmp.jsonl');
      fs.writeFileSync(stateFile, content);
      fs.writeFileSync(cwdFile, content);
      fs.writeFileSync(tmpFile, content);

      for (const [label, fileArg] of [
        ['stateRoot absolute', stateFile],
        ['cwd absolute', cwdFile],
        ['cwd relative', 'findings-cwd.jsonl'],
        ['os.tmpdir() absolute', tmpFile],
      ] as const) {
        const row = baseCleanDerivedRow(fileArg, digest, 4);
        withCollectedFindings([row], { stateRoot, cwd });
        expect(row.findings_unread, label).toBeUndefined();
        expect(Array.isArray(row.findings), label).toBe(true);
        expect(row.findings.length, label).toBe(4);
        expect(row.findings_from, label).toBe(fileArg);
        expect(reviewFreshness(row, WTREE)?.status, label).toBe('CURRENT');
        expect(rulingGap(row, new Set(), new Set()), label).toBeUndefined();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('keeps stopped derived row CURRENT when all findings are owner-ruled leaving cleared.findings empty', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-ruled-'));
    try {
      const fp = 'src/a.ts:10:bug';
      const content = JSON.stringify({
        fingerprint: fp,
        severity: 'CRITICAL',
        blocking: true,
        action: 'open',
      }) + '\n';
      const file = path.join(tmp, 'stopped-one.jsonl');
      fs.writeFileSync(file, content);
      const row: Record<string, any> = {
        skill: 'review',
        via: 'ship',
        status: 'issues_open',
        status_source: 'derived',
        completed: true,
        converged: false,
        issues_found: 1,
        unresolved: 1,
        critical_gaps: 1,
        critical: 1,
        findings_total: 1,
        findings_open: 1,
        findings_resolved: 0,
        findings_file: file,
        findings_sha256: sha256(content),
        wtree: WTREE,
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([row], { stateRoot: tmp, cwd: tmp });
      expect(row.findings_unread).toBeUndefined();
      expect(row.findings).toHaveLength(1);
      expect(reviewFreshness(row, WTREE, new Set([fp]), new Set())?.status).toBe('CURRENT');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('leaves zero-finding clean derived rows skipped and CURRENT', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-zero-'));
    try {
      const emptyFile = path.join(tmp, 'empty.jsonl');
      fs.writeFileSync(emptyFile, '');
      const row = baseCleanDerivedRow(emptyFile, sha256(''), 0);
      withCollectedFindings([row], { stateRoot: tmp, cwd: tmp });
      expect(row.findings_unread).toBeUndefined();
      expect(row.findings).toBeUndefined();
      expect(reviewFreshness(row, WTREE)?.status).toBe('CURRENT');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('fails closed on missing, tampered digest, invalid digest, count mismatch, malformed, oversize, and unloaded rows', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-neg-'));
    try {
      const stateRoot = path.join(tmp, 'state');
      const cwd = path.join(tmp, 'repo');
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });

      // Missing file inside allowed root
      const missingPath = path.join(stateRoot, 'does-not-exist.jsonl');
      const rMissing = baseCleanDerivedRow(missingPath, '0'.repeat(64), 4);
      withCollectedFindings([rMissing], { stateRoot, cwd });
      expect(rMissing.findings).toBeUndefined();
      expect(rMissing.findings_unread).toContain('unreadable');
      expect(reviewFreshness(rMissing, WTREE)?.status).toBe('UNVERIFIED');

      // Empty findings_file path
      const rEmpty = baseCleanDerivedRow('   ', '0'.repeat(64), 4);
      withCollectedFindings([rEmpty], { stateRoot, cwd });
      expect(rEmpty.findings).toBeUndefined();
      expect(rEmpty.findings_unread).toContain('empty');
      expect(reviewFreshness(rEmpty, WTREE)?.status).toBe('UNVERIFIED');

      // Tampered digest (same counts, wrong sha256)
      const twoLines = notedFindingsJsonl(2);
      const validFile = path.join(stateRoot, 'two.jsonl');
      fs.writeFileSync(validFile, twoLines);
      const rBadSha = baseCleanDerivedRow(validFile, 'f'.repeat(64), 2);
      withCollectedFindings([rBadSha], { stateRoot, cwd });
      expect(rBadSha.findings).toBeUndefined();
      expect(rBadSha.findings_unread).toContain('digest mismatch');
      expect(reviewFreshness(rBadSha, WTREE)?.status).toBe('UNVERIFIED');

      // Tampered content in place (same counts and status, different line bytes)
      const originalSha = sha256(twoLines);
      const tamperedFile = path.join(stateRoot, 'tampered.jsonl');
      fs.writeFileSync(tamperedFile, twoLines.replace('noted item #1', 'altered item #1'));
      const rTamperedBytes = baseCleanDerivedRow(tamperedFile, originalSha, 2);
      withCollectedFindings([rTamperedBytes], { stateRoot, cwd });
      expect(rTamperedBytes.findings).toBeUndefined();
      expect(rTamperedBytes.findings_unread).toContain('digest mismatch');
      expect(reviewFreshness(rTamperedBytes, WTREE)?.status).toBe('UNVERIFIED');

      // Malformed / empty findings_sha256 value
      for (const badDigest of ['', 'not-a-hex-digest', null, 123]) {
        const rInvalidSha = baseCleanDerivedRow(validFile, undefined, 2);
        rInvalidSha.findings_sha256 = badDigest;
        withCollectedFindings([rInvalidSha], { stateRoot, cwd });
        expect(rInvalidSha.findings).toBeUndefined();
        expect(rInvalidSha.findings_unread).toContain('invalid findings_sha256');
        expect(reviewFreshness(rInvalidSha, WTREE)?.status).toBe('UNVERIFIED');
      }

      // Count mismatch (file has 2 rows, row claims 4)
      const rCountMismatch = baseCleanDerivedRow(validFile, sha256(twoLines), 4);
      withCollectedFindings([rCountMismatch], { stateRoot, cwd });
      expect(rCountMismatch.findings).toBeUndefined();
      expect(rCountMismatch.findings_unread).toContain('no longer holds');
      expect(reviewFreshness(rCountMismatch, WTREE)?.status).toBe('UNVERIFIED');

      // Status mismatch (file contains an open finding while row claims clean)
      const openFile = path.join(stateRoot, 'open.jsonl');
      const openLine = JSON.stringify({
        fingerprint: 'src/a.ts:1:bug',
        severity: 'CRITICAL',
        blocking: true,
        action: 'open',
      }) + '\n';
      fs.writeFileSync(openFile, openLine);
      const rStatusMismatch = baseCleanDerivedRow(openFile, sha256(openLine), 1);
      withCollectedFindings([rStatusMismatch], { stateRoot, cwd });
      expect(rStatusMismatch.findings).toBeUndefined();
      expect(rStatusMismatch.findings_unread).toContain('no longer holds');
      expect(reviewFreshness(rStatusMismatch, WTREE)?.status).toBe('UNVERIFIED');

      // Malformed JSONL
      const badJsonl = path.join(stateRoot, 'bad.jsonl');
      fs.writeFileSync(badJsonl, '{not valid json\n');
      const rMalformed = baseCleanDerivedRow(badJsonl, sha256('{not valid json\n'), 1);
      withCollectedFindings([rMalformed], { stateRoot, cwd });
      expect(rMalformed.findings).toBeUndefined();
      expect(rMalformed.findings_unread).toContain('malformed');
      expect(reviewFreshness(rMalformed, WTREE)?.status).toBe('UNVERIFIED');

      // Directory instead of regular file
      const rDir = baseCleanDerivedRow(stateRoot, '0'.repeat(64), 1);
      withCollectedFindings([rDir], { stateRoot, cwd });
      expect(rDir.findings).toBeUndefined();
      expect(rDir.findings_unread).toContain('symlink, non-file, or oversize');
      expect(reviewFreshness(rDir, WTREE)?.status).toBe('UNVERIFIED');

      // Oversize file (> 2 MiB)
      const bigFile = path.join(stateRoot, 'oversize.jsonl');
      fs.writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024 + 1, 0x20));
      const rBig = baseCleanDerivedRow(bigFile, '0'.repeat(64), 1);
      withCollectedFindings([rBig], { stateRoot, cwd });
      expect(rBig.findings).toBeUndefined();
      expect(rBig.findings_unread).toContain('symlink, non-file, or oversize');
      expect(reviewFreshness(rBig, WTREE)?.status).toBe('UNVERIFIED');

      // Direct reviewFreshness without withCollectedFindings fails closed
      const rUnloaded = baseCleanDerivedRow(validFile, sha256(twoLines), 2);
      const unloadedFreshness = reviewFreshness(rUnloaded, WTREE);
      expect(unloadedFreshness?.status).toBe('UNVERIFIED');
      expect(unloadedFreshness?.reason).toContain('derived findings file was not loaded');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('fails closed on path escapes outside stateRoot, cwd, and os.tmpdir()', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-esc-'));
    try {
      const stateRoot = path.join(tmp, 'state');
      const cwd = path.join(tmp, 'repo');
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });

      const siblingFile = path.join(tmp, 'sibling-outside-cwd.jsonl');
      const content = notedFindingsJsonl(2);
      fs.writeFileSync(siblingFile, content);

      // Absolute system path outside all allowed roots
      const outsideSystemPath = process.platform === 'win32'
        ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
        : '/etc/passwd';
      const rSystem = baseCleanDerivedRow(outsideSystemPath, '0'.repeat(64), 2);
      withCollectedFindings([rSystem], { stateRoot, cwd });
      expect(rSystem.findings).toBeUndefined();
      expect(rSystem.findings_unread).toContain('escapes allowed roots');
      expect(reviewFreshness(rSystem, WTREE)?.status).toBe('UNVERIFIED');

      // Parent traversal escaping allowed roots
      const parentEscape = path.join(stateRoot, '..', '..', '..', '..', '..', '..', 'outside-escape.jsonl');
      const rParent = baseCleanDerivedRow(parentEscape, '0'.repeat(64), 2);
      withCollectedFindings([rParent], { stateRoot, cwd });
      expect(rParent.findings).toBeUndefined();
      expect(rParent.findings_unread).toContain('escapes allowed roots');
      expect(reviewFreshness(rParent, WTREE)?.status).toBe('UNVERIFIED');

      // Relative path escaping cwd even though the resolved target sits under os.tmpdir()
      const rRelEscape = baseCleanDerivedRow('../sibling-outside-cwd.jsonl', sha256(content), 2);
      withCollectedFindings([rRelEscape], { stateRoot, cwd });
      expect(rRelEscape.findings).toBeUndefined();
      expect(rRelEscape.findings_unread).toContain('escapes allowed roots');
      expect(reviewFreshness(rRelEscape, WTREE)?.status).toBe('UNVERIFIED');

      // Home directory path outside stateRoot/cwd/os.tmpdir() must not be implicitly allowed
      const homeOutsidePath = path.join(os.homedir(), '.gstack-non-allowed-findings-dir', 'findings.jsonl');
      const rHomeOutside = baseCleanDerivedRow(homeOutsidePath, '0'.repeat(64), 2);
      withCollectedFindings([rHomeOutside], { stateRoot, cwd });
      expect(rHomeOutside.findings).toBeUndefined();
      expect(rHomeOutside.findings_unread).toContain('escapes allowed roots');
      expect(reviewFreshness(rHomeOutside, WTREE)?.status).toBe('UNVERIFIED');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('rejects direct file symlinks and directory symlinks escaping allowed roots', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-sym-'));
    try {
      const stateRoot = path.join(tmp, 'state');
      const cwd = path.join(tmp, 'repo');
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });

      const target = path.join(stateRoot, 'real.jsonl');
      const content = notedFindingsJsonl(2);
      fs.writeFileSync(target, content);

      // Direct symlink file inside allowed root
      const fileLink = path.join(stateRoot, 'link.jsonl');
      fs.symlinkSync(target, fileLink);
      const rFileLink = baseCleanDerivedRow(fileLink, sha256(content), 2);
      withCollectedFindings([rFileLink], { stateRoot, cwd });
      expect(rFileLink.findings).toBeUndefined();
      expect(rFileLink.findings_unread).toContain('symlink, non-file, or oversize');
      expect(reviewFreshness(rFileLink, WTREE)?.status).toBe('UNVERIFIED');

      // Directory symlink inside allowed root pointing outside allowed roots (/etc)
      const dirLink = path.join(stateRoot, 'etc-link');
      fs.symlinkSync('/etc', dirLink);
      const rDirLink = baseCleanDerivedRow(path.join(dirLink, 'passwd'), '0'.repeat(64), 2);
      withCollectedFindings([rDirLink], { stateRoot, cwd });
      expect(rDirLink.findings).toBeUndefined();
      expect(rDirLink.findings_unread).toContain('escapes allowed roots');
      expect(reviewFreshness(rDirLink, WTREE)?.status).toBe('UNVERIFIED');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('bin/gstack-review-read resolves clean derived findings_file end-to-end and fails closed on tamper', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-cli-'));
    try {
      const repo = path.join(tmp, 'repo');
      const stateRoot = path.join(tmp, 'state');
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(stateRoot, { recursive: true });

      const git = (...args: string[]) => {
        const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 15_000 });
        expect(res.status, res.stderr).toBe(0);
        return res.stdout.trim();
      };
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'Test User');
      git('config', 'user.email', 'test@example.com');
      fs.writeFileSync(path.join(repo, 'src.ts'), 'export const a = 1;\n');
      git('add', 'src.ts');
      git('commit', '-qm', 'init');
      git('checkout', '-qb', 'feat/clean-derived');
      fs.writeFileSync(path.join(repo, 'src.ts'), 'export const a = 2;\n');
      git('add', 'src.ts');
      git('commit', '-qm', 'change');

      const env = {
        ...process.env,
        GSTACK_STATE_ROOT: stateRoot,
        GSTACK_HOME: stateRoot,
        GSTACK_APPROVALS_MIRROR: '0',
      };
      const runBin = (name: string, args: string[]) =>
        spawnSync(path.join(BIN, name), args, { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });

      const findingsFile = path.join(stateRoot, 'clean-notes.jsonl');
      const content = notedFindingsJsonl(4);
      fs.writeFileSync(findingsFile, content);

      const start = runBin('gstack-review-log', ['--start', 'review']);
      expect(start.status, start.stderr).toBe(0);
      const token = start.stdout.trim();

      const logged = runBin('gstack-review-log', [
        JSON.stringify({
          skill: 'review',
          via: 'ship',
          pass: 1,
          review_scope: 'frozen',
          completed: true,
          converged: true,
          critical: 0,
          informational: 4,
          timestamp: '2026-12-16T00:00:00Z',
        }),
        '--finish',
        token,
        '--findings',
        findingsFile,
      ]);
      expect(logged.status, logged.stderr).toBe(0);

      const readOk = runBin('gstack-review-read', []);
      expect(readOk.status, readOk.stderr).toBe(0);
      const rowsOk = readOk.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(rowsOk).toHaveLength(1);
      expect(rowsOk[0].status).toBe('clean');
      expect(rowsOk[0].issues_found).toBe(4);
      expect(rowsOk[0].findings).toHaveLength(4);
      expect(rowsOk[0].findings_from).toBe(findingsFile);
      expect(rowsOk[0].findings_unread).toBeUndefined();
      expect(rowsOk[0].review_freshness).toEqual({
        status: 'CURRENT',
        reason: 'completed clean pass on unchanged content',
      });

      // Canonical disposition-only resolved CRITICAL findings stay CURRENT through gstack-review-read and pass validateShipRow
      const canonicalFile = path.join(stateRoot, 'canonical-fixed.jsonl');
      const canonicalContent = [
        JSON.stringify({ schema_version: 1, run: 'r1', phase: 'review', voice: 'native', id: 'f-1', title: 'fixed crit', severity: 'Critical', disposition: 'fixed' }),
        JSON.stringify({ schema_version: 1, run: 'r1', phase: 'review', voice: 'native', id: 'f-2', title: 'resolved crit', severity: 'Critical', status: 'resolved' }),
      ].join('\n') + '\n';
      fs.writeFileSync(canonicalFile, canonicalContent);
      const start2 = runBin('gstack-review-log', ['--start', 'review']);
      expect(start2.status, start2.stderr).toBe(0);
      const logged2 = runBin('gstack-review-log', [
        JSON.stringify({
          skill: 'review',
          via: 'ship',
          pass: 2,
          review_scope: 'frozen',
          completed: true,
          converged: true,
          critical: 0,
          timestamp: '2026-12-16T00:01:00Z',
        }),
        '--finish',
        start2.stdout.trim(),
        '--findings',
        canonicalFile,
      ]);
      expect(logged2.status, logged2.stderr).toBe(0);

      const readCanonical = runBin('gstack-review-read', []);
      expect(readCanonical.status, readCanonical.stderr).toBe(0);
      const canonicalRows = readCanonical.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      const canonicalRow = canonicalRows.at(-1)!;
      expect(canonicalRow.status).toBe('clean');
      expect(canonicalRow.issues_found).toBe(2);
      expect(canonicalRow.findings).toHaveLength(2);
      expect(canonicalRow.findings_from).toBe(canonicalFile);
      expect(canonicalRow.findings.every((f: Record<string, unknown>) => f.disposition === undefined)).toBe(true);
      expect(canonicalRow.review_freshness).toEqual({
        status: 'CURRENT',
        reason: 'completed clean pass on unchanged content',
      });
      expect(() => validateShipRow(canonicalRow)).not.toThrow();
      expect(() => validateShipRow({ ...canonicalRow, findings: canonicalRow.findings.slice(0, 1) })).toThrow('REVIEW_CRITICAL_WITHOUT_FINDINGS');

      // Negative control: canonical CRITICAL with disposition: deferred (non-fixed) fails closed as UNVERIFIED
      const deferredCritFile = path.join(stateRoot, 'deferred-crit.jsonl');
      fs.writeFileSync(
        deferredCritFile,
        JSON.stringify({ schema_version: 1, run: 'r1', phase: 'review', voice: 'native', id: 'f-3', title: 'deferred crit', severity: 'Critical', disposition: 'deferred' }) + '\n',
      );
      const start3 = runBin('gstack-review-log', ['--start', 'review']);
      expect(start3.status, start3.stderr).toBe(0);
      const logged3 = runBin('gstack-review-log', [
        JSON.stringify({
          skill: 'review',
          via: 'ship',
          pass: 3,
          review_scope: 'frozen',
          completed: true,
          converged: true,
          critical: 0,
          timestamp: '2026-12-16T00:02:00Z',
        }),
        '--finish',
        start3.stdout.trim(),
        '--findings',
        deferredCritFile,
      ]);
      expect(logged3.status, logged3.stderr).toBe(0);
      const readDeferredCrit = runBin('gstack-review-read', []);
      expect(readDeferredCrit.status, readDeferredCrit.stderr).toBe(0);
      const deferredCritRow = readDeferredCrit.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l)).at(-1)!;
      expect(deferredCritRow.review_freshness.status).toBe('UNVERIFIED');

      // Tamper the findings file in place (same count, changed summary) -> digest mismatch -> UNVERIFIED
      fs.writeFileSync(findingsFile, content.replace('noted item #1', 'tampered item #1'));
      const readTampered = runBin('gstack-review-read', []);
      expect(readTampered.status, readTampered.stderr).toBe(0);
      const rowsTampered = readTampered.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(rowsTampered).toHaveLength(3);
      expect(rowsTampered[0].findings).toBeUndefined();
      expect(rowsTampered[0].findings_unread).toContain('digest mismatch');
      expect(rowsTampered[0].review_freshness.status).toBe('UNVERIFIED');
      expect(rowsTampered[0].review_freshness.reason).toContain('digest mismatch');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('fails closed on contradictory resolution fields, gate dispositions, non-CRITICAL blocking/P0 deferred, hybrid rows, and null-byte path', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-neg-'));
    try {
      const stateRoot = path.join(tmp, 'state');
      const repoDir = path.join(tmp, 'repo');
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.mkdirSync(repoDir, { recursive: true });

      const cases: Array<{ name: string; finding: Record<string, unknown> }> = [
        { name: 'action fixed + disposition deferred', finding: { severity: 'Critical', action: 'fixed', disposition: 'deferred' } },
        { name: 'disposition fixed + status open', finding: { severity: 'Critical', disposition: 'fixed', status: 'open' } },
        { name: 'empty disposition string', finding: { severity: 'Critical', action: 'fixed', disposition: '   ' } },
        { name: 'gate with disposition fixed', finding: { severity: 'Critical', gate: 'RH-1', gate_id: 'g1', disposition: 'fixed' } },
        { name: 'gate_id-only with action fixed', finding: { severity: 'CRITICAL', gate_id: 'g1', action: 'fixed' } },
        { name: 'non-string truthy gate with disposition deferred', finding: { severity: 'CRITICAL', gate: true, disposition: 'deferred' } },
        { name: 'non-CRITICAL blocking deferred', finding: { severity: 'High', blocking: true, disposition: 'deferred' } },
        { name: 'P0 deferred', finding: { severity: 'P0', disposition: 'deferred' } },
        { name: '[CRITICAL] deferred', finding: { severity: '[CRITICAL]', disposition: 'deferred' } },
      ];

      for (const [idx, c] of cases.entries()) {
        const file = path.join(stateRoot, `case-${idx}.jsonl`);
        const content = JSON.stringify({ fingerprint: `src/a.ts:${idx + 1}:x`, ...c.finding }) + '\n';
        fs.writeFileSync(file, content);
        const row = baseCleanDerivedRow(file, sha256(content), 1);
        withCollectedFindings([row], { stateRoot, cwd: repoDir });
        expect(reviewFreshness(row, WTREE)?.status, c.name).toBe('UNVERIFIED');
      }

      // Null-byte path rejected
      const nullRow = baseCleanDerivedRow(path.join(stateRoot, 'bad\0.jsonl'), undefined, 1);
      withCollectedFindings([nullRow], { stateRoot, cwd: repoDir });
      expect(nullRow.findings_unread).toContain('invalid');
      expect(reviewFreshness(nullRow, WTREE)?.status).toBe('UNVERIFIED');

      // Hybrid derived row carrying inline findings alongside findings_file fails closed everywhere
      const hybridFile = path.join(stateRoot, 'hybrid.jsonl');
      const hybridContent = JSON.stringify({ severity: 'Critical', disposition: 'deferred' }) + '\n';
      fs.writeFileSync(hybridFile, hybridContent);
      const hybridRow: Record<string, any> = {
        ...baseCleanDerivedRow(hybridFile, sha256(hybridContent), 1),
        findings: [{ fingerprint: 'src/a.ts:1:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
      };
      // Direct reviewFreshness fails closed even before withCollectedFindings
      expect(reviewFreshness({ ...hybridRow }, WTREE)?.status).toBe('UNVERIFIED');
      withCollectedFindings([hybridRow], { stateRoot, cwd: repoDir });
      expect(hybridRow.findings_unread).toContain('hybrid derived row');
      expect(reviewFreshness(hybridRow, WTREE)?.status).toBe('UNVERIFIED');
      expect(() => validateShipRow(hybridRow)).toThrow('REVIEW_CRITICAL_WITHOUT_FINDINGS');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('stopped derived pass combining canonical fixed CRITICAL and owner-ruled CRITICAL clears in withoutRuledNotes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-ruled-'));
    try {
      const stateRoot = path.join(tmp, 'state');
      const repoDir = path.join(tmp, 'repo');
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.mkdirSync(repoDir, { recursive: true });

      const fixedAndOpen = path.join(stateRoot, 'mixed.jsonl');
      const content = [
        JSON.stringify({ fingerprint: 'a.ts:1:bug', severity: 'Critical', disposition: 'fixed' }),
        JSON.stringify({ fingerprint: 'b.ts:2:bug', severity: 'Critical', action: 'open' }),
      ].join('\n') + '\n';
      fs.writeFileSync(fixedAndOpen, content);

      const stoppedRow: Record<string, any> = {
        skill: 'review',
        via: 'ship',
        pass: 1,
        review_scope: 'frozen',
        status: 'issues_open',
        status_source: 'derived',
        issues_found: 2,
        unresolved: 1,
        critical_gaps: 1,
        findings_total: 2,
        findings_open: 1,
        findings_resolved: 1,
        critical: 0,
        completed: true,
        converged: false,
        findings_file: fixedAndOpen,
        findings_sha256: sha256(content),
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([stoppedRow], { stateRoot, cwd: repoDir });
      expect(stoppedRow.findings_from).toBe(fixedAndOpen);
      const ruled = new Set(['b.ts:2:bug']);
      expect(reviewFreshness(stoppedRow, WTREE, ruled)).toEqual({
        status: 'CURRENT',
        reason: 'completed clean pass on unchanged content',
      });
      expect(rulingGap(stoppedRow, ruled, new Set())).toBeUndefined();

      // Negative control: deferred (unfixed) CRITICAL beside owner-ruled CRITICAL stays UNVERIFIED
      const deferredAndOpen = path.join(stateRoot, 'mixed-deferred.jsonl');
      const deferredContent = [
        JSON.stringify({ fingerprint: 'a.ts:1:bug', severity: 'Critical', disposition: 'deferred' }),
        JSON.stringify({ fingerprint: 'b.ts:2:bug', severity: 'Critical', action: 'open' }),
      ].join('\n') + '\n';
      fs.writeFileSync(deferredAndOpen, deferredContent);
      const blockedRow: Record<string, any> = {
        ...stoppedRow,
        findings: undefined,
        findings_from: undefined,
        findings_unread: undefined,
        findings_file: deferredAndOpen,
        findings_sha256: sha256(deferredContent),
      };
      withCollectedFindings([blockedRow], { stateRoot, cwd: repoDir });
      expect(reviewFreshness(blockedRow, WTREE, ruled)?.status).toBe('UNVERIFIED');
      expect(rulingGap(blockedRow, ruled, new Set())).toContain('a.ts:1:bug');

      // Negative control: writer-open cased/padded disposition ("Fixed") beside owner-ruled CRITICAL stays UNVERIFIED
      const casedFile = path.join(stateRoot, 'mixed-cased.jsonl');
      const casedContent = [
        JSON.stringify({ fingerprint: 'a.ts:1:bug', severity: 'Critical', disposition: 'Fixed' }),
        JSON.stringify({ fingerprint: 'b.ts:2:bug', severity: 'Critical', action: 'open' }),
      ].join('\n') + '\n';
      fs.writeFileSync(casedFile, casedContent);
      const casedRow: Record<string, any> = {
        ...stoppedRow,
        findings: undefined,
        findings_from: undefined,
        findings_unread: undefined,
        unresolved: 2,
        critical_gaps: 2,
        findings_open: 2,
        findings_resolved: 0,
        findings_file: casedFile,
        findings_sha256: sha256(casedContent),
      };
      withCollectedFindings([casedRow], { stateRoot, cwd: repoDir });
      expect(reviewFreshness(casedRow, WTREE, ruled)?.status).toBe('UNVERIFIED');
      expect(rulingGap(casedRow, ruled, new Set())).toContain('a.ts:1:bug');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('gstack-review-scope summary accepts canonical fixed derived rows, resolves repo-root files from subdirs, and fails closed on escape/tamper/hybrid', () => {
    const varTmpBase = fs.existsSync('/var/tmp') && fs.realpathSync('/var/tmp') !== fs.realpathSync(os.tmpdir())
      ? '/var/tmp'
      : os.tmpdir();
    const outer = fs.mkdtempSync(path.join(varTmpBase, 'gstack-derived-scope-'));
    try {
      const repo = path.join(outer, 'repo');
      const subDir = path.join(repo, 'sub');
      const stateRoot = path.join(outer, 'state');
      const escapedDir = path.join(outer, 'outside');
      fs.mkdirSync(subDir, { recursive: true });
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.mkdirSync(escapedDir, { recursive: true });

      const git = (...args: string[]) => {
        const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 15_000 });
        expect(res.status, res.stderr).toBe(0);
        return res.stdout.trim();
      };
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'Test User');
      git('config', 'user.email', 'test@example.com');
      fs.writeFileSync(path.join(repo, 'src.ts'), 'export const a = 1;\n');
      git('add', 'src.ts');
      git('commit', '-qm', 'init');
      git('checkout', '-qb', 'feat/scope-derived');
      fs.writeFileSync(path.join(repo, 'src.ts'), 'export const a = 2;\n');
      git('add', 'src.ts');
      git('commit', '-qm', 'change');

      const env = {
        ...process.env,
        GSTACK_STATE_ROOT: stateRoot,
        GSTACK_HOME: stateRoot,
        GSTACK_APPROVALS_MIRROR: '0',
      };
      const runBin = (name: string, args: string[], cwd = repo) =>
        spawnSync(path.join(BIN, name), args, { cwd, env, encoding: 'utf8', timeout: 30_000 });

      // 1. Canonical disposition:'fixed' and status:'resolved' CRITICAL findings at repo root pass
      //    gstack-review-read and gstack-review-scope summary even when invoked from a subdirectory
      const repoFindings = path.join(repo, '.context-findings.jsonl');
      const canonicalContent = [
        JSON.stringify({ schema_version: 1, run: 'r1', phase: 'review', voice: 'native', id: 'f-1', fingerprint: 'src.ts:1:bug', title: 'fixed crit', severity: 'Critical', disposition: 'fixed' }),
        JSON.stringify({ schema_version: 1, run: 'r1', phase: 'review', voice: 'native', id: 'f-2', fingerprint: 'src.ts:2:bug', title: 'resolved crit', severity: 'Critical', status: 'resolved' }),
      ].join('\n') + '\n';
      fs.writeFileSync(repoFindings, canonicalContent);
      const start1 = runBin('gstack-review-log', ['--start', 'review']);
      expect(start1.status, start1.stderr).toBe(0);
      const log1 = runBin('gstack-review-log', [
        JSON.stringify({
          skill: 'review',
          via: 'ship',
          pass: 1,
          review_scope: 'frozen',
          completed: true,
          converged: true,
          critical: 0,
          timestamp: '2026-12-16T00:01:00Z',
        }),
        '--finish',
        start1.stdout.trim(),
        '--findings',
        repoFindings,
      ]);
      expect(log1.status, log1.stderr).toBe(0);

      const readFromSub = runBin('gstack-review-read', [], subDir);
      expect(readFromSub.status, readFromSub.stderr).toBe(0);
      const subRows = readFromSub.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(subRows[0].review_freshness.status).toBe('CURRENT');
      expect(subRows[0].findings_from).toBe(repoFindings);

      const scopeOk = runBin('gstack-review-scope', ['summary', '--no-ledger', '--since', '2026-12-16T00:00:00Z', '--json'], subDir);
      expect(scopeOk.status, scopeOk.stderr).toBe(0);
      const scopeJson = JSON.parse(scopeOk.stdout);
      expect(scopeJson.blocking_found).toBe(2);
      expect(scopeJson.fixed).toBe(2);
      expect(scopeJson.unrecorded ?? 0).toBe(0);

      // Direct evaluateReviewRun refuses tampered hydrated findings content even when count matches
      const tamperedHydrated = {
        ...subRows[0],
        findings: [
          { ...subRows[0].findings[0], title: 'tampered title' },
          subRows[0].findings[1],
        ],
      };
      const evalTampered = evaluateReviewRun({
        summary: summarizeReviewLoop([tamperedHydrated], '2026-12-16T00:00:00Z', [], [], [], { repoRoot: repo }),
        rows: [tamperedHydrated],
        files: [],
        since: '2026-12-16T00:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
        repoRoot: repo,
      });
      expect(evalTampered.refusal).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');

      // 2. Post-log tamper of repoFindings from fixed -> open fails closed in gstack-review-scope summary
      fs.writeFileSync(
        repoFindings,
        canonicalContent.replace('"disposition":"fixed"', '"disposition":"open"'),
      );
      const scopeTampered = runBin('gstack-review-scope', ['summary', '--no-ledger', '--since', '2026-12-16T00:00:00Z', '--json']);
      expect(scopeTampered.status).toBe(3);
      expect(scopeTampered.stderr).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');

      // Restore clean file, then verify escaped-root findings_file fails closed in gstack-review-scope summary
      fs.writeFileSync(repoFindings, canonicalContent);
      if (varTmpBase === '/var/tmp') {
        const escapedFile = path.join(escapedDir, 'escaped.jsonl');
        fs.writeFileSync(
          escapedFile,
          JSON.stringify({ schema_version: 1, run: 'r1', phase: 'review', voice: 'native', id: 'f-e', fingerprint: 'src.ts:3:bug', severity: 'Critical', disposition: 'fixed' }) + '\n',
        );
        const startEsc = runBin('gstack-review-log', ['--start', 'review']);
        expect(startEsc.status, startEsc.stderr).toBe(0);
        const logEsc = runBin('gstack-review-log', [
          JSON.stringify({
            skill: 'review',
            via: 'ship',
            pass: 2,
            review_scope: 'frozen',
            completed: true,
            converged: true,
            critical: 0,
            timestamp: '2026-12-16T00:02:00Z',
          }),
          '--finish',
          startEsc.stdout.trim(),
          '--findings',
          escapedFile,
        ]);
        expect(logEsc.status).toBe(1);
        expect(logEsc.stderr).toContain('ARTIFACT_PATH_ESCAPE');
        // Legacy/forged review log row pointing outside allowed roots still fails closed at read time
        const logDir = path.join(stateRoot, 'projects');
        const slugDir = fs.readdirSync(logDir)[0]!;
        const logFiles = fs.readdirSync(path.join(logDir, slugDir)).filter(f => f.endsWith('-reviews.jsonl'));
        const forgedRow = {
          skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'clean', status_source: 'derived',
          completed: true, converged: true, critical: 0, issues_found: 1, findings_total: 1, findings_open: 0, findings_resolved: 1,
          findings_file: escapedFile, findings_sha256: sha256(fs.readFileSync(escapedFile, 'utf8')),
          timestamp: '2026-12-16T00:02:00Z',
        };
        fs.appendFileSync(path.join(logDir, slugDir, logFiles[0]!), JSON.stringify(forgedRow) + '\n');
        const scopeEsc = runBin('gstack-review-scope', ['summary', '--no-ledger', '--since', '2026-12-16T00:01:30Z', '--json']);
        expect(scopeEsc.status).toBe(3);
        expect(scopeEsc.stderr).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');
      }

      // 3. Hybrid derived row (inline findings + --findings file, even after file deleted) fails closed
      const hybridFile = path.join(stateRoot, 'crit-deferred.jsonl');
      fs.writeFileSync(
        hybridFile,
        JSON.stringify({ fingerprint: 'src.ts:4:bug', severity: 'Critical', disposition: 'deferred' }) + '\n',
      );
      const startHyb = runBin('gstack-review-log', ['--start', 'review']);
      expect(startHyb.status, startHyb.stderr).toBe(0);
      const logHyb = runBin('gstack-review-log', [
        JSON.stringify({
          skill: 'review',
          via: 'ship',
          pass: 3,
          review_scope: 'frozen',
          completed: true,
          converged: true,
          critical: 0,
          findings: [{ fingerprint: 'src.ts:4:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
          timestamp: '2026-12-16T00:03:00Z',
        }),
        '--finish',
        startHyb.stdout.trim(),
        '--findings',
        hybridFile,
      ]);
      expect(logHyb.status, logHyb.stderr).toBe(0);
      fs.unlinkSync(hybridFile);
      const readHyb = runBin('gstack-review-read', []);
      expect(readHyb.status, readHyb.stderr).toBe(0);
      const hybRow = readHyb.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l)).at(-1)!;
      expect(hybRow.findings_unread).toContain('hybrid derived row');
      expect(hybRow.review_freshness.status).toBe('UNVERIFIED');
      const scopeHyb = runBin('gstack-review-scope', ['summary', '--no-ledger', '--since', '2026-12-16T00:02:30Z', '--json']);
      expect(scopeHyb.status).toBe(3);
      expect(scopeHyb.stderr).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  }, 60_000);

  test('closes gate_id-only ruling bypass, contradictory scope fixed credit, hybrid edge-case-audit, non-zero unresolved/critical_gaps, rulingGap P0/fixed+deferred, blank/non-object JSONL, and cwd-relative tmpdir symlink', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-sec-'));
    try {
      const stateRoot = path.join(tmp, 'state');
      const repoDir = path.join(tmp, 'repo');
      const tmpTarget = path.join(tmp, 'tmp-target');
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(tmpTarget, { recursive: true });

      // 1. gate_id-only derived finding cannot be cleared by a plain owner ruling (isRuledBy, ruledOn, rulingGap)
      const gateIdFile = path.join(stateRoot, 'gate-id-only.jsonl');
      const gateIdContent = JSON.stringify({ fingerprint: 'src/g.ts:1:gate', severity: 'CRITICAL', gate_id: 'g1', action: 'fixed' }) + '\n';
      fs.writeFileSync(gateIdFile, gateIdContent);
      const gateIdRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 1, unresolved: 1, critical_gaps: 1, findings_total: 1, findings_open: 1, findings_resolved: 0,
        critical: 0, completed: true, converged: false, findings_file: gateIdFile, findings_sha256: sha256(gateIdContent),
        commit_full: 'a'.repeat(40),
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([gateIdRow], { stateRoot, cwd: repoDir });
      expect(reviewFreshness(gateIdRow, WTREE, new Set(['src/g.ts:1:gate']), new Set())?.status).toBe('UNVERIFIED');
      expect(rulingGap(gateIdRow, new Set(['src/g.ts:1:gate']), new Set())).toContain('needs a gate disposition, not a ruling');
      expect(ruledOn(repoDir, gateIdRow, [{
        finding: 'src/g.ts:1:gate', head: 'a'.repeat(40), by: 'owner', reason: 'r', at: '2026-12-16T00:00:00Z', approval: 'a-123456789abc',
      }])).toEqual([]);

      // 2. summarizeReviewLoop rejects contradictory derived action:fixed + disposition:deferred / status:open
      const contraFile = path.join(stateRoot, 'contra.jsonl');
      const contraContent = JSON.stringify({ fingerprint: 'src/c.ts:1:bug', severity: 'Critical', action: 'fixed', disposition: 'deferred' }) + '\n';
      fs.writeFileSync(contraFile, contraContent);
      const contraRow: Record<string, any> = {
        ...baseCleanDerivedRow(contraFile, sha256(contraContent), 1),
        pass: 1, review_scope: 'frozen', timestamp: '2026-12-16T00:01:00Z',
      };
      const contraSummary = summarizeReviewLoop([contraRow], '2026-12-16T00:00:00Z', [], [], [], { stateRoot, cwd: repoDir });
      expect(contraSummary.fixed).toBe(0);
      expect(contraSummary.unrecorded).toBe(1);

      // 2b. Non-contradictory derived action:'noted' CRITICAL and action:'deferred' blocker stay disposed in summarizeReviewLoop/evaluateReviewRun so owner rulings can clear them
      const notedCritFile = path.join(stateRoot, 'noted-crit.jsonl');
      const notedCritContent = [
        JSON.stringify({ fingerprint: 'src/n.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'noted' }),
        JSON.stringify({ fingerprint: 'src/d.ts:2:bug', severity: 'High', blocking: true, action: 'deferred' }),
      ].join('\n') + '\n';
      fs.writeFileSync(notedCritFile, notedCritContent);
      const notedCritRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 2, unresolved: 2, critical_gaps: 1, findings_total: 2, findings_open: 2, findings_resolved: 0,
        critical: 1, completed: true, converged: false, findings_file: notedCritFile, findings_sha256: sha256(notedCritContent),
        timestamp: '2026-12-16T00:01:00Z',
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([notedCritRow], { stateRoot, cwd: repoDir });
      const notedSummary = summarizeReviewLoop([notedCritRow], '2026-12-16T00:00:00Z', [], [], [], { stateRoot, cwd: repoDir });
      expect(notedSummary.unrecorded ?? 0).toBe(0);
      expect(notedSummary.noted).toBe(1);
      expect(notedSummary.deferred).toBe(1);
      expect(notedSummary.fixed).toBe(0);
      const notedEval = evaluateReviewRun({
        summary: notedSummary, rows: [notedCritRow], files: [], since: '2026-12-16T00:00:00Z',
        base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
      });
      expect(notedEval.refusal).toBeUndefined();
      const ruledBoth = new Set(['src/n.ts:1:bug', 'src/d.ts:2:bug']);
      expect(rulingGap(notedCritRow, ruledBoth, new Set())).toBeUndefined();
      expect(reviewFreshness(notedCritRow, WTREE, ruledBoth, new Set())?.status).toBe('CURRENT');

      // 3. summarizeReviewLoop & evaluateReviewRun reject hybrid/tampered derived edge-case-audit rows
      const passRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', completed: true, converged: true,
        issues_found: 0, critical: 0, timestamp: '2026-12-16T00:01:00Z', findings: [],
      };
      const hybridEdgeRow: Record<string, any> = {
        skill: 'edge-case-audit', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', status_source: 'derived',
        completed: true, converged: true, issues_found: 1, findings_total: 1, findings_open: 0, findings_resolved: 1,
        findings_file: contraFile, findings_sha256: sha256(contraContent), timestamp: '2026-12-16T00:02:00Z',
        findings: [{ fingerprint: 'src/e.ts:1:bug', severity: 'Critical', action: 'fixed' }],
      };
      const edgeSummary = summarizeReviewLoop([passRow, hybridEdgeRow], '2026-12-16T00:00:00Z', [], [], [], { stateRoot, cwd: repoDir });
      expect(edgeSummary.unbound?.some(u => u.includes('hybrid derived row'))).toBe(true);
      expect(edgeSummary.fixed).toBe(0);
      const edgeEval = evaluateReviewRun({
        summary: edgeSummary, rows: [passRow, hybridEdgeRow], files: [], since: '2026-12-16T00:00:00Z',
        base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
      });
      expect(edgeEval.refusal).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');

      // 4. Non-zero unresolved/critical_gaps/findings_open forces findings_file verification even when issues_found=0
      const zeroIssuesRow: Record<string, any> = {
        ...baseCleanDerivedRow('/nonexistent/escaped.jsonl', '0'.repeat(64), 0),
        pass: 1, review_scope: 'frozen', unresolved: 2, critical_gaps: 1, findings_open: 1,
      };
      withCollectedFindings([zeroIssuesRow], { stateRoot, cwd: repoDir });
      expect(zeroIssuesRow.findings_unread).toBeDefined();
      expect(reviewFreshness(zeroIssuesRow, WTREE)?.status).toBe('UNVERIFIED');
      expect(() => validateShipRow(zeroIssuesRow)).toThrow('REVIEW_CRITICAL_WITHOUT_FINDINGS');

      // 5. rulingGap names unfixed P0 deferred and action:fixed+disposition:deferred findings beside an owner-ruled finding
      const p0MixedFile = path.join(stateRoot, 'p0-mixed.jsonl');
      const p0MixedContent = [
        JSON.stringify({ fingerprint: 'src/p0.ts:1:bug', severity: 'P0', disposition: 'deferred' }),
        JSON.stringify({ fingerprint: 'src/fx.ts:2:bug', severity: 'Critical', action: 'fixed', disposition: 'deferred' }),
        JSON.stringify({ fingerprint: 'src/op.ts:3:bug', severity: 'Critical', action: 'open' }),
      ].join('\n') + '\n';
      fs.writeFileSync(p0MixedFile, p0MixedContent);
      const p0StoppedRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 3, unresolved: 1, critical_gaps: 1, findings_total: 3, findings_open: 1, findings_resolved: 2,
        critical: 0, completed: true, converged: false, findings_file: p0MixedFile, findings_sha256: sha256(p0MixedContent),
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([p0StoppedRow], { stateRoot, cwd: repoDir });
      const p0Gap = rulingGap(p0StoppedRow, new Set(['src/op.ts:3:bug']), new Set());
      expect(p0Gap).toContain('src/p0.ts:1:bug');
      expect(p0Gap).toContain('src/fx.ts:2:bug');

      // 6. Interior blank lines, non-object JSON lines, and cwd-relative symlink into os.tmpdir() fail closed
      for (const [name, badBody] of [
        ['blank-line', '{"severity":"INFORMATIONAL","action":"noted"}\n\n{"severity":"INFORMATIONAL","action":"noted"}\n'],
        ['array-line', '[]\n'],
        ['scalar-line', '123\n'],
        ['null-line', 'null\n'],
      ] as const) {
        const badFile = path.join(stateRoot, `${name}.jsonl`);
        fs.writeFileSync(badFile, badBody);
        const badRow = baseCleanDerivedRow(badFile, sha256(badBody), 1);
        withCollectedFindings([badRow], { stateRoot, cwd: repoDir });
        expect(badRow.findings_unread, name).toContain('malformed');
        expect(reviewFreshness(badRow, WTREE)?.status, name).toBe('UNVERIFIED');
      }

      if (process.platform !== 'win32') {
        const tmpFile = path.join(tmpTarget, 'in-tmp.jsonl');
        const okContent = notedFindingsJsonl(1);
        fs.writeFileSync(tmpFile, okContent);
        const relLink = path.join(repoDir, 'link-to-tmp');
        fs.symlinkSync(tmpTarget, relLink);
        const relRow = baseCleanDerivedRow('link-to-tmp/in-tmp.jsonl', sha256(okContent), 1);
        withCollectedFindings([relRow], { stateRoot, cwd: repoDir });
        expect(relRow.findings_unread).toContain('escapes allowed roots');
        expect(reviewFreshness(relRow, WTREE)?.status).toBe('UNVERIFIED');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('covers multi-pass derived transitions, borrowed companion rows, outside-defer disposition:open, owner rulings on canonical blockers, count/field validation, and review-late-defer', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-review-p2-fixes-'));
    const stateRoot = path.join(tmp, 'state');
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    const opts = { stateRoot, cwd: repoDir };
    const fp = 'src/core.ts:42:security';
    const commit1 = '1'.repeat(40);
    const commit2 = '2'.repeat(40);
    try {
      // 1. Multi-pass: Pass 1 action:'open' + Pass 2 contradictory derived {action:'fixed', disposition:'deferred'} fails closed
      const contraP2File = path.join(stateRoot, 'contra-p2.jsonl');
      const contraP2Content = JSON.stringify({
        fingerprint: fp, severity: 'Critical', blocking: true, action: 'fixed', disposition: 'deferred',
      }) + '\n';
      fs.writeFileSync(contraP2File, contraP2Content);
      const pass1Open: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_found',
        commit_full: commit1, timestamp: '2026-12-16T00:01:00Z',
        findings: [{ fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'open' }],
      };
      const pass2Contra: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'clean', status_source: 'derived',
        commit_full: commit2, issues_found: 1, unresolved: 0, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
        findings_file: contraP2File, findings_sha256: sha256(contraP2Content), timestamp: '2026-12-16T00:02:00Z',
      };
      const contraMulti = summarizeReviewLoop([pass1Open, pass2Contra], '2026-12-16T00:00:00Z', [], [], [], opts);
      expect(contraMulti.unrecorded).toBe(1);
      expect(contraMulti.fixed).toBe(0);
      expect(contraMulti.open).toContain(fp);
      expect(evaluateReviewRun({
        summary: contraMulti, rows: [pass1Open, pass2Contra], files: [], since: '2026-12-16T00:00:00Z',
        base: 'main', unlogged: [], blockers: 0, allowLegacy: false, stateRoot,
      }).refusal).toContain('REVIEW_UNRECORDED_BLOCKERS');

      // 2. Multi-pass: Pass 1 action:'open' + Pass 2 canonical derived {disposition:'fixed'} clears open blocker
      const fixedP2File = path.join(stateRoot, 'fixed-p2.jsonl');
      const fixedP2Content = JSON.stringify({
        fingerprint: fp, severity: 'Critical', blocking: true, disposition: 'fixed',
      }) + '\n';
      fs.writeFileSync(fixedP2File, fixedP2Content);
      const pass2Fixed: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'clean', status_source: 'derived',
        commit_full: commit2, issues_found: 1, unresolved: 0, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
        findings_file: fixedP2File, findings_sha256: sha256(fixedP2Content), timestamp: '2026-12-16T00:02:00Z',
      };
      const fixedMulti = summarizeReviewLoop([pass1Open, pass2Fixed], '2026-12-16T00:00:00Z', [], [], [], opts);
      expect(fixedMulti.fixed).toBe(1);
      expect(fixedMulti.open).toBeUndefined();
      expect(fixedMulti.unrecorded).toBeUndefined();
      expect(evaluateReviewRun({
        summary: fixedMulti, rows: [pass1Open, pass2Fixed], files: [], since: '2026-12-16T00:00:00Z',
        base: 'main', unlogged: [], blockers: 0, allowLegacy: false, stateRoot,
      }).refusal).toBeUndefined();

      // 3. Multi-pass canonical re-open + single-pass contradictory non-fixed action
      const reopenFile = path.join(stateRoot, 'reopen-p2.jsonl');
      const reopenContent = JSON.stringify({
        fingerprint: fp, severity: 'Critical', blocking: true, disposition: 'open',
      }) + '\n';
      fs.writeFileSync(reopenFile, reopenContent);
      const pass1Fixed: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean',
        commit_full: commit1, timestamp: '2026-12-16T00:01:00Z',
        findings: [{ fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'fixed' }],
      };
      const pass2Reopen: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        commit_full: commit2, issues_found: 1, unresolved: 1, critical_gaps: 1, findings_total: 1, findings_open: 1, findings_resolved: 0,
        findings_file: reopenFile, findings_sha256: sha256(reopenContent), timestamp: '2026-12-16T00:02:00Z',
      };
      const reopenMulti = summarizeReviewLoop([pass1Fixed, pass2Reopen], '2026-12-16T00:00:00Z', [], [], [], opts);
      expect(reopenMulti.fixed).toBe(0);
      expect(reopenMulti.open).toContain(fp);

      const contraDefFile = path.join(stateRoot, 'contra-def.jsonl');
      const contraDefContent = JSON.stringify({
        fingerprint: fp, severity: 'Critical', blocking: true, action: 'deferred', disposition: 'open',
      }) + '\n';
      fs.writeFileSync(contraDefFile, contraDefContent);
      const contraDefRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        commit_full: commit1, issues_found: 1, unresolved: 1, critical_gaps: 1, findings_total: 1, findings_open: 1, findings_resolved: 0,
        findings_file: contraDefFile, findings_sha256: sha256(contraDefContent), timestamp: '2026-12-16T00:01:00Z',
      };
      const contraDefSummary = summarizeReviewLoop([contraDefRow], '2026-12-16T00:00:00Z', [], [], [], opts);
      expect(contraDefSummary.unrecorded).toBe(1);
      expect(contraDefSummary.deferred).toBe(0);
      expect(evaluateReviewRun({
        summary: contraDefSummary, rows: [contraDefRow], files: [], since: '2026-12-16T00:00:00Z',
        base: 'main', unlogged: [], blockers: 0, allowLegacy: false, stateRoot,
      }).refusal).toContain('REVIEW_UNRECORDED_BLOCKERS');

      // 4. Borrowed companion adversarial-review preserves derived semantics in-process AND cross-process after disposition stripping
      const borrowedFile = path.join(stateRoot, 'borrowed-p0.jsonl');
      const borrowedContent = [
        JSON.stringify({ fingerprint: 'src/a.ts:1:sec', severity: 'P0', disposition: 'deferred' }),
        JSON.stringify({ fingerprint: 'src/b.ts:2:sec', severity: 'Critical', action: 'open' }),
      ].join('\n') + '\n';
      fs.writeFileSync(borrowedFile, borrowedContent);
      const derivedPass: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        commit_full: commit1, issues_found: 2, unresolved: 1, critical_gaps: 1, findings_total: 2, findings_open: 1, findings_resolved: 1,
        completed: true, converged: false, findings_file: borrowedFile, findings_sha256: sha256(borrowedContent),
        timestamp: '2026-12-16T00:01:00Z', review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      const companionAdv: Record<string, any> = {
        skill: 'adversarial-review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_found', status_source: 'claimed',
        commit_full: commit1, issues_found: 2, critical: 1, completed: true, converged: false,
        timestamp: '2026-12-16T00:01:30Z', review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      const failedDerivedEdge: Record<string, any> = {
        skill: 'edge-case-audit', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        commit_full: commit1, issues_found: 1, findings_total: 1, findings_open: 1, findings_resolved: 0,
        findings_file: '/nonexistent/missing-edge.jsonl', findings_sha256: '0'.repeat(64),
        completed: true, converged: false, timestamp: '2026-12-16T00:01:40Z',
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([derivedPass, companionAdv, failedDerivedEdge], opts);
      expect(isFileHydratedDerivedRow(companionAdv)).toBe(true);
      expect(failedDerivedEdge.findings_unread).toContain('escapes allowed roots');
      expect(failedDerivedEdge.findings).toBeUndefined();
      expect(reviewFreshness(companionAdv, WTREE, new Set(['src/b.ts:2:sec']), new Set())?.status).toBe('UNVERIFIED');
      expect(reviewFreshness(companionAdv, WTREE, new Set(['src/a.ts:1:sec', 'src/b.ts:2:sec']), new Set())?.status).toBe('CURRENT');

      const crossContraFile = path.join(stateRoot, 'cross-contra.jsonl');
      const crossContraContent = JSON.stringify({
        fingerprint: fp, severity: 'Critical', blocking: true, action: 'fixed', disposition: 'open',
      }) + '\n';
      fs.writeFileSync(crossContraFile, crossContraContent);
      const crossPass: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        commit_full: commit1, issues_found: 1, unresolved: 1, critical_gaps: 1, findings_total: 1, findings_open: 1, findings_resolved: 0,
        findings_file: crossContraFile, findings_sha256: sha256(crossContraContent), timestamp: '2026-12-16T00:01:00Z',
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      const crossComp: Record<string, any> = {
        skill: 'adversarial-review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_found', status_source: 'claimed',
        commit_full: commit1, issues_found: 1, critical: 1, timestamp: '2026-12-16T00:01:30Z',
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([crossPass, crossComp], opts);
      const strippedRows = JSON.parse(JSON.stringify([crossPass, crossComp])).map((r: any) => {
        for (const f of r.findings ?? []) delete f.disposition;
        return r;
      });
      const crossSummary = summarizeReviewLoop(strippedRows, '2026-12-16T00:00:00Z', [], [], [], opts);
      expect(crossSummary.unrecorded).toBe(1);
      expect(crossSummary.fixed).toBe(0);
      expect(evaluateReviewRun({
        summary: crossSummary, rows: strippedRows, files: [], since: '2026-12-16T00:00:00Z',
        base: 'main', unlogged: [], blockers: 0, allowLegacy: false, stateRoot,
      }).refusal).toContain('REVIEW_UNRECORDED_BLOCKERS');

      // 5. Outside-deferred with disposition:'open' stays UNVERIFIED on derived rows
      const outOpenFile = path.join(stateRoot, 'outside-open.jsonl');
      const outOpenContent = JSON.stringify({
        fingerprint: 'README.md:1:bug', path: 'README.md', severity: 'CRITICAL', blocking: true,
        action: 'deferred', locus: 'outside', scope: 'defer', disposition: 'open',
      }) + '\n';
      fs.writeFileSync(outOpenFile, outOpenContent);
      const outOpenRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 1, unresolved: 1, critical_gaps: 1, findings_total: 1, findings_open: 1, findings_resolved: 0,
        completed: true, converged: true, wtree: WTREE, findings_file: outOpenFile, findings_sha256: sha256(outOpenContent),
        review_binding: { state: 'verified', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([outOpenRow], opts);
      expect(reviewFreshness(outOpenRow, WTREE, new Set(), new Set(), undefined, () => true)?.status).toBe('UNVERIFIED');

      // 6. Owner rulings clear canonical derived CRITICAL (disposition: deferred | accepted | rejected without action)
      for (const disp of ['deferred', 'accepted', 'rejected'] as const) {
        const canonFile = path.join(stateRoot, 'canon-' + disp + '.jsonl');
        const canonContent = JSON.stringify({ fingerprint: fp, severity: 'Critical', blocking: true, disposition: disp }) + '\n';
        fs.writeFileSync(canonFile, canonContent);
        const canonRow: Record<string, any> = {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', status_source: 'derived',
          issues_found: 1, unresolved: 0, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
          completed: true, converged: true, wtree: WTREE, findings_file: canonFile, findings_sha256: sha256(canonContent),
          timestamp: '2026-12-16T00:01:00Z', review_binding: { state: 'verified', start_wtree: WTREE, end_wtree: WTREE },
        };
        withCollectedFindings([canonRow], opts);
        expect(reviewFreshness(canonRow, WTREE, new Set(), new Set())?.status, disp).toBe('UNVERIFIED');
        expect(reviewFreshness(canonRow, WTREE, new Set([fp]), new Set())?.status, disp).toBe('CURRENT');
        const canonSummary = summarizeReviewLoop([canonRow], '2026-12-16T00:00:00Z', [], [], [], opts);
        expect(canonSummary.unrecorded, disp).toBeUndefined();
        expect(canonSummary.open, disp).toContain(fp);
      }

      // 7. Non-numeric/omitted counts, null findings_file, non-clean 0-count derived row, negative critical, reviewRowKey, empty roots, deriveFromFindings parity, and hybrid review-late-defer
      expect(hasNonZeroDerivedCount({ findings_total: '0', issues_found: '' })).toBe(true);
      expect(hasNonZeroDerivedCount({ findings_total: 0, issues_found: 0, unresolved: false })).toBe(true);
      expect(hasNonZeroDerivedCount({ findings_open: 0 })).toBe(true);
      expect(hasNonZeroDerivedCount({ findings_total: 0, issues_found: 0, findings_open: 0, findings_resolved: 0, unresolved: 0, critical_gaps: 0 })).toBe(false);

      const nullFileRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', status_source: 'derived',
        issues_found: 2, findings_total: 2, findings_open: 0, findings_resolved: 2, findings_file: null,
        completed: true, converged: true, wtree: WTREE, timestamp: '2026-12-16T00:01:00Z',
        review_binding: { state: 'verified', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([nullFileRow], opts);
      expect(nullFileRow.findings_unread).toBeDefined();
      expect(reviewFreshness(nullFileRow, WTREE)?.status).toBe('UNVERIFIED');
      expect(summarizeReviewLoop([nullFileRow], '2026-12-16T00:00:00Z', [], [], [], opts).unbound?.length).toBe(1);
      expect(() => validateShipRow(nullFileRow)).toThrow('REVIEW_CRITICAL_WITHOUT_FINDINGS');

      const nonCleanZeroRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 0, findings_total: 0, findings_open: 0, findings_resolved: 0,
        findings_file: '/nonexistent/escaped.jsonl', findings_sha256: '0'.repeat(64),
        timestamp: '2026-12-16T00:01:00Z',
      };
      expect(summarizeReviewLoop([nonCleanZeroRow], '2026-12-16T00:00:00Z', [], [], [], opts).unbound?.length).toBe(1);
      expect(() => validateShipRow(nonCleanZeroRow)).toThrow('REVIEW_CRITICAL_WITHOUT_FINDINGS');

      const negCritRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', status_source: 'derived',
        issues_found: 0, critical: -1, findings_total: 0, findings_open: 0, findings_resolved: 0,
        findings_file: path.join(stateRoot, 'missing-neg.jsonl'),
      };
      expect(() => validateShipRow(negCritRow)).toThrow('REVIEW_CRITICAL_WITHOUT_FINDINGS');

      const badKeyRow = { skill: 'review', via: 'ship', pass: 1, commit_full: commit1, status_source: 'derived', findings_file: '/bad', findings_unread: 'bad', timestamp: '2026-12-16T00:01:00Z' };
      const emptyKeyRow = { skill: 'review', via: 'ship', pass: 1, commit_full: commit1, findings: [], timestamp: '2026-12-16T00:02:00Z' };
      expect(reviewRowKey(badKeyRow)).not.toBe(reviewRowKey(emptyKeyRow));
      expect(summarizeReviewLoop([badKeyRow, emptyKeyRow], '2026-12-16T00:00:00Z', [], [], [], opts).unbound?.length).toBe(1);

      expect(readContainedFindingsFile('rel.jsonl', [])).toEqual({ ok: false, reason: 'its findings_file allowed roots are empty' });

      const gateFile = path.join(stateRoot, 'gate-interactive.jsonl');
      fs.writeFileSync(gateFile, JSON.stringify({ fingerprint: 'src/g.ts:1:gate', gate: 'pregate', gate_id: 'g1', severity: 'CRITICAL', action: 'restored', disposition: 'fixed' }) + '\n');
      const derivedGate = deriveFromFindings({ skill: 'review', via: 'ship' }, gateFile, 'interactive');
      expect(derivedGate.status).toBe('issues_open');
      expect(derivedGate.findings_open).toBe(1);
      withCollectedFindings([derivedGate], opts);
      expect(derivedGate.findings_unread).toBeUndefined();

      const lateDeferRow: Record<string, any> = {
        skill: 'review-late-defer', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 0, findings_resolved: 1,
        findings_file: fixedP2File, findings_sha256: sha256(fixedP2Content),
        findings: [{ fingerprint: fp, severity: 'CRITICAL', action: 'deferred' }],
        timestamp: '2026-12-16T00:03:00Z',
      };
      expect(() => validateShipRow(lateDeferRow)).toThrow('hybrid derived row');
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', rounds: 1 },
        rows: [pass1Fixed, lateDeferRow], files: [], since: '2026-12-16T00:00:00Z',
        base: 'main', unlogged: [], blockers: 0, allowLegacy: false, stateRoot,
      }).refusal).toContain('hybrid derived row');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('regression controls: contradictory actions, trailer-proof reopens, hybrid companion propagation, pre-since sources, write-time containment, hydratedMatchesDiskRows, and canonical derived clearing', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-v2-'));
    const repo = path.join(tmp, 'repo');
    const stateRoot = path.join(tmp, 'state');
    const opts = { cwd: repo, repoRoot: repo, stateRoot };
    const commit1 = '1'.repeat(40);
    const fp = 'src/target.ts:10:bug';
    try {
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(stateRoot, { recursive: true });

      // 1. isDerivedContradictory rejects null/empty/bogus/gate-only actions and cross-family status/disposition mismatches
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: null, disposition: 'open' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: '', disposition: 'open' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: 'bogus' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: 'kept' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: 'restored' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: 'deferred', disposition: 'fixed' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: 'noted', status: 'resolved' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: 'deferred', disposition: 'bogus' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: 'open', disposition: 'fixed' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', disposition: 'fixed', status: 'open' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', disposition: 'open', status: 'resolved' })).toBe(true);
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: 'fixed', disposition: 'fixed' })).toBe(false);
      expect(isDerivedContradictory({ severity: 'CRITICAL', action: 'deferred', disposition: 'deferred' })).toBe(false);
      expect(isDerivedContradictory({ severity: 'CRITICAL', gate: 'ship-policy', gate_id: 'g1', action: 'kept' })).toBe(false);

      // 2. Pass 1 deferred + matching Review-Finding trailer + Pass 2 contradictory reopen stays open & unrecorded
      const p1DefFile = path.join(stateRoot, 'p1-def.jsonl');
      const p1DefContent = JSON.stringify({ fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'deferred', ledger_id: 'p1/rt#1' }) + '\n';
      fs.writeFileSync(p1DefFile, p1DefContent);
      const p2ContraFile = path.join(stateRoot, 'p2-contra.jsonl');
      const p2ContraContent = JSON.stringify({ fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'open', ledger_id: 'p1/rt#1' }) + '\n';
      fs.writeFileSync(p2ContraFile, p2ContraContent);
      const p1DefRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 1, findings_resolved: 0, unresolved: 1, critical_gaps: 1,
        findings_file: p1DefFile, findings_sha256: sha256(p1DefContent), timestamp: '2026-12-16T00:01:00Z',
      };
      const p2ContraRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 1, findings_resolved: 0, unresolved: 1, critical_gaps: 1,
        findings_file: p2ContraFile, findings_sha256: sha256(p2ContraContent), timestamp: '2026-12-16T00:02:00Z',
      };
      const trailers = [{ commit: commit1, finding: 'p1/rt#1', reader: 'red-team' }];
      const contraSum = summarizeReviewLoop([p1DefRow, p2ContraRow], '2026-12-16T00:00:00Z', [], [], trailers, opts);
      expect(contraSum.unrecorded).toBe(1);
      expect(contraSum.fixed).toBe(0);
      expect(contraSum.deferred).toBe(0);
      expect(contraSum.open).toEqual([{ id: 'p1/rt#1', fingerprint: fp }]);

      // Pass 1 fixed -> Pass 2 deferred clears stale fixed count
      const p1FixFile = path.join(stateRoot, 'p1-fix.jsonl');
      const p1FixContent = JSON.stringify({ fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'fixed', ledger_id: 'p1/rt#1' }) + '\n';
      fs.writeFileSync(p1FixFile, p1FixContent);
      const p1FixRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 0, findings_resolved: 1, unresolved: 0, critical_gaps: 0,
        findings_file: p1FixFile, findings_sha256: sha256(p1FixContent), timestamp: '2026-12-16T00:01:00Z',
      };
      const p2DefRow: Record<string, any> = { ...p1DefRow, pass: 2, timestamp: '2026-12-16T00:02:00Z' };
      const flipSum = summarizeReviewLoop([p1FixRow, p2DefRow], '2026-12-16T00:00:00Z', [], [], [], opts);
      expect(flipSum.fixed).toBe(0);
      expect(flipSum.deferred).toBe(1);

      // 3. Hybrid derived pass propagates findings_unread to companion row (never lets companion borrow spoofed inline findings),
      //    and companion findings_unread fails closed in summarizeReviewLoop and evaluateReviewRun
      const hybridPass: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 1, findings_resolved: 0, commit_full: commit1,
        findings_file: p1FixFile, findings_sha256: sha256(p1FixContent),
        findings: [{ fingerprint: fp, severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
        timestamp: '2026-12-16T00:01:00Z',
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      const companion: Record<string, any> = {
        skill: 'adversarial-review', via: 'ship', pass: 1, status: 'issues_found', commit_full: commit1,
        timestamp: '2026-12-16T00:02:00Z',
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([hybridPass, companion], opts);
      expect(hybridPass.findings_unread).toContain('hybrid derived row');
      expect(companion.findings_unread).toContain('hybrid derived row');
      expect(companion.findings).toBeUndefined();
      expect(summarizeReviewLoop([companion], '2026-12-16T00:00:00Z', [], [], [], opts).unbound?.[0]).toContain('hybrid derived row');
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', rounds: 1 },
        rows: [companion], allRows: [hybridPass, companion], files: [], since: '2026-12-16T00:00:00Z',
        base: 'main', unlogged: [], blockers: 0, allowLegacy: false, stateRoot, repoRoot: repo,
      }).refusal).toContain('hybrid derived row');

      // 4. Pre-since derived source resolves via allRows in evaluateReviewRun, and tampered borrowed row without scalar claims refuses
      const preSinceSource: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 1, findings_resolved: 0, unresolved: 1, critical_gaps: 1,
        commit_full: commit1, findings_file: p1DefFile, findings_sha256: sha256(p1DefContent),
        timestamp: '2026-12-15T23:59:00Z',
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      const postSinceCompanion: Record<string, any> = {
        skill: 'adversarial-review', via: 'ship', pass: 1, status: 'issues_found', commit_full: commit1,
        findings_from: `the pass 1 review row (${p1DefFile})`,
        findings: [{ fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'deferred', ledger_id: 'p1/rt#1' }],
        timestamp: '2026-12-16T00:05:00Z',
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      expect(isFileHydratedDerivedRow(postSinceCompanion)).toBe(true);
      // Without allRows, missing source refuses; with allRows, verified source clears scalarProblem (and tampered inline refuses even with no scalar counts)
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 1, deferred: 1, noted: 0, fixed: 0, scope: 'frozen', rounds: 1 },
        rows: [postSinceCompanion], files: [], since: '2026-12-16T00:00:00Z',
        base: 'main', unlogged: [], blockers: 0, allowLegacy: false, stateRoot, repoRoot: repo,
      }).refusal).toContain('borrowed derived findings source');
      const tamperedCompanion = { ...postSinceCompanion, findings: [{ fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'fixed', ledger_id: 'p1/rt#1' }] };
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 1, deferred: 1, noted: 0, fixed: 0, scope: 'frozen', rounds: 1 },
        rows: [tamperedCompanion], allRows: [preSinceSource, tamperedCompanion], files: [], since: '2026-12-16T00:00:00Z',
        base: 'main', unlogged: [], blockers: 0, allowLegacy: false, stateRoot, repoRoot: repo,
      }).refusal).toContain('hydrated findings disagree');

      // 5. Write-time containment: deriveFromFindings and bindReview reject out-of-root paths with ARTIFACT_PATH_ESCAPE before consuming the start token,
      //    and reject control chars in paths
      const escapedPath = path.resolve(path.parse(os.tmpdir()).root, 'gstack-outside-root-test', 'ov-findings.jsonl');
      let caught: any;
      try { deriveFromFindings({ skill: 'review', via: 'ship' }, escapedPath, undefined, opts); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(ReviewLogError);
      expect(caught.code).toBe('ARTIFACT_PATH_ESCAPE');
      expect(readContainedFindingsFile('bad\npath.jsonl', [stateRoot]).ok).toBe(false);

      const startDir = path.join(stateRoot, 'starts');
      const token = '12345678-1234-1234-1234-1234567890ab';
      fs.mkdirSync(path.join(startDir, '.review-starts'), { recursive: true });
      const tokenFile = path.join(startDir, '.review-starts', `${token}.json`);
      fs.writeFileSync(tokenFile, JSON.stringify({ skill: 'review', wtree: WTREE, started_at: '2026-12-16T00:00:00Z' }));
      expect(() => bindReview(
        { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true },
        token,
        { GSTACK_REVIEW_DIR: startDir, GSTACK_REVIEW_STATE_ROOT: stateRoot, GSTACK_REVIEW_REPO: repo, GSTACK_STAMP_WTREE: WTREE },
        escapedPath,
      )).toThrow(ReviewLogError);
      expect(fs.existsSync(tokenFile)).toBe(true);

      // bindReview stamps gate findings unattended BEFORE validateShipRow so a gate finding without action is valid
      const gateNoActionFile = path.join(stateRoot, 'gate-no-action.jsonl');
      fs.writeFileSync(gateNoActionFile, JSON.stringify({ fingerprint: 'src/g.ts:1:gate', gate: 'ship-policy', gate_id: 'g1', severity: 'CRITICAL' }) + '\n');
      const boundGate = bindReview(
        { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false },
        token,
        { GSTACK_REVIEW_DIR: startDir, GSTACK_REVIEW_STATE_ROOT: stateRoot, GSTACK_REVIEW_REPO: repo, GSTACK_STAMP_WTREE: WTREE },
        gateNoActionFile,
      );
      expect(boundGate.status).toBe('issues_open');
      expect(boundGate.findings_open).toBe(1);
      expect(fs.existsSync(tokenFile)).toBe(false);

      // 6. hydratedMatchesDiskRows accepts exact match, stripped disposition, and valid owner gate disposition, while rejecting spoofed fields/approvals
      const diskGate = { fingerprint: 'src/g.ts:1:gate', gate: 'ship-policy', gate_id: 'g1', severity: 'CRITICAL', action: 'open', actor: 'unattended' };
      const dispApproval = 'a-0123456789ab';
      const dispRow = { ...diskGate, action: 'kept', disposition: dispApproval, reason: `owner disposition ${dispApproval}: accepted` };
      expect(hydratedMatchesDiskRows([dispRow], [diskGate])).toBe(true);
      expect(hydratedMatchesDiskRows([{ ...dispRow, disposition: 'not-an-id' }], [diskGate])).toBe(false);
      expect(hydratedMatchesDiskRows([{ ...dispRow, reason: 'spoofed reason' }], [diskGate])).toBe(false);
      expect(hydratedMatchesDiskRows([{ ...diskGate, gate: '   ', action: 'kept', disposition: dispApproval, reason: `owner disposition ${dispApproval}: x` }], [{ ...diskGate, gate: '   ' }])).toBe(false);
      const wsGateRow: Record<string, any> = { commit_full: commit1, findings: [{ fingerprint: 'src/g.ts:1:gate', gate: '   ', gate_id: 'g1', action: 'open' }] };
      expect(dispositionedOn(repo, wsGateRow, [{ approval: dispApproval, finding: 'src/g.ts:1:gate', gate_id: 'g1', head: commit1, reason: 'ok' } as any])).toEqual([]);
      showDispositioned(wsGateRow, [{ approval: dispApproval, finding: 'src/g.ts:1:gate', gate_id: 'g1', head: commit1, reason: 'ok' } as any]);
      expect(wsGateRow.findings[0].action).toBe('open');

      // 7. reviewFreshness rejects derived row with findings_from mismatch (unhydrated inline findings) and counts P0 criticals consistently
      const badFromRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 0, findings_resolved: 1,
        findings_file: p1FixFile, findings_from: '/other/file.jsonl',
        findings: [{ fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'fixed' }],
        completed: true, converged: true, wtree: WTREE,
        review_binding: { state: 'verified', start_wtree: WTREE, end_wtree: WTREE },
      };
      expect(reviewFreshness(badFromRow, WTREE)?.status).toBe('UNVERIFIED');
      const p0StoppedRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 1, critical: 1, findings_total: 1, findings_open: 1, findings_resolved: 0,
        findings_file: p1DefFile, findings_from: p1DefFile,
        findings: [{ fingerprint: fp, severity: 'P0', blocking: true, action: 'open' }],
        completed: true, converged: false, wtree: WTREE,
        review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
      };
      expect(rulingGap(p0StoppedRow, new Set([fp]), new Set())).toBeUndefined();

      // 8. Canonical derived blocker (disposition: 'open', no action) remains clearable via clearByReview even after gstack-review-read strips disposition
      const gitRepo = path.join(tmp, 'git-clear');
      fs.mkdirSync(gitRepo, { recursive: true });
      const gitRun = (...args: string[]) => spawnSync('git', args, { cwd: gitRepo, encoding: 'utf8', timeout: 15_000 });
      expect(gitRun('init', '-b', 'main').status).toBe(0);
      expect(gitRun('config', 'user.email', 'test@example.com').status).toBe(0);
      expect(gitRun('config', 'user.name', 'Test').status).toBe(0);
      fs.writeFileSync(path.join(gitRepo, 'app.ts'), 'export const x = 1;\n');
      expect(gitRun('add', '.').status).toBe(0);
      expect(gitRun('commit', '-m', 'base').status).toBe(0);
      expect(gitRun('checkout', '-b', 'feat').status).toBe(0);
      fs.writeFileSync(path.join(gitRepo, 'app.ts'), 'export const x = 2;\n');
      expect(gitRun('add', '.').status).toBe(0);
      expect(gitRun('commit', '-m', 'bug').status).toBe(0);
      const bugSha = gitRun('rev-parse', 'HEAD').stdout.trim();
      const bugTree = gitRun('rev-parse', 'HEAD^{tree}').stdout.trim();
      fs.writeFileSync(path.join(gitRepo, 'app.ts'), 'export const x = 3;\n');
      expect(gitRun('add', '.').status).toBe(0);
      expect(gitRun('commit', '-m', 'fix').status).toBe(0);
      const fixSha = gitRun('rev-parse', 'HEAD').stdout.trim();
      const fixTree = gitRun('rev-parse', 'HEAD^{tree}').stdout.trim();

      const canonOpenFile = path.join(stateRoot, 'canon-open.jsonl');
      const canonOpenContent = JSON.stringify({ fingerprint: 'app.ts:1:bug', severity: 'CRITICAL', blocking: true, disposition: 'open', path: 'app.ts', line: 1 }) + '\n';
      fs.writeFileSync(canonOpenFile, canonOpenContent);
      // Simulate gstack-review-read stdout: hydrated inline finding has f.disposition stripped
      const raisedRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 1, findings_resolved: 0, unresolved: 1, critical_gaps: 1,
        commit_full: bugSha, tree: bugTree, wtree: bugTree, completed: true, converged: false,
        findings_file: canonOpenFile, findings_sha256: sha256(canonOpenContent), findings_from: canonOpenFile,
        findings: [{ fingerprint: 'app.ts:1:bug', severity: 'CRITICAL', blocking: true, path: 'app.ts', line: 1 }],
        timestamp: '2026-12-16T00:01:00Z',
        review_binding: { state: 'incomplete', start_wtree: bugTree, end_wtree: bugTree, started_at: '2026-12-16T00:00:50Z' },
      };
      const cleanRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'clean', status_source: 'claimed',
        issues_found: 0, critical: 0, findings: [],
        commit_full: fixSha, tree: fixTree, wtree: fixTree, completed: true, converged: true,
        timestamp: '2026-12-16T00:03:00Z',
        review_binding: { state: 'verified', start_wtree: fixTree, end_wtree: fixTree, started_at: '2026-12-16T00:02:50Z' },
      };
      const cleared = clearByReview(gitRepo, { head: fixSha, baseRef: 'main', rows: [raisedRow, cleanRow], open: ['app.ts:1:bug'] });
      expect(cleared.length).toBe(1);
      expect(cleared[0]!.id).toBe('app.ts:1:bug');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('post-v4 regression controls: rank-4 claimed rows, trimmed findings_file + resolveStateRoot, contradictory freshness, fail-closed trailer clearing, followedIds, and shiftedRulings', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-derived-v4-'));
    const repo = path.join(tmp, 'repo');
    const stateRoot = path.join(tmp, 'state');
    const altStateDir = path.join(tmp, 'alt-state-dir');
    const opts = { cwd: repo, repoRoot: repo, stateRoot };
    const fp1 = 'src/a.ts:10:bug';
    const fp2 = 'src/b.ts:20:bug';
    try {
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.mkdirSync(altStateDir, { recursive: true });

      // 1. Ruling one finding on a claimed row with an unruled P0 or [CRITICAL] finding stays UNVERIFIED
      for (const sev of ['P0', '[CRITICAL]']) {
        const claimedP0Row: Record<string, any> = {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_found', status_source: 'claimed',
          issues_found: 2, critical: 2, completed: true, converged: false, wtree: WTREE,
          findings: [
            { fingerprint: fp1, severity: 'CRITICAL', action: 'deferred' },
            { fingerprint: fp2, severity: sev, action: 'deferred' },
          ],
          review_binding: { state: 'incomplete', start_wtree: WTREE, end_wtree: WTREE },
        };
        expect(reviewFreshness(claimedP0Row, WTREE, new Set([fp1]))?.status, sev).toBe('UNVERIFIED');
      }

      // 2. deriveFromFindings persists trimmed resolved path, honors readOpts.cwd, and bindReview uses resolveStateRoot(env)
      const relFile = path.join(repo, 'rel-derived.jsonl');
      fs.writeFileSync(relFile, JSON.stringify({ fingerprint: fp1, severity: 'CRITICAL', blocking: true, disposition: 'fixed' }) + '\n');
      const paddedDerived = deriveFromFindings({ skill: 'review', via: 'ship' }, `  ${relFile}  `, undefined, opts);
      expect(paddedDerived.findings_file).toBe(relFile);
      const relDerived = deriveFromFindings({ skill: 'review', via: 'ship' }, 'rel-derived.jsonl', undefined, opts);
      expect(relDerived.findings_file).toBe(relFile);

      const altFile = path.join(altStateDir, 'from-state-dir.jsonl');
      fs.writeFileSync(altFile, JSON.stringify({ fingerprint: fp1, severity: 'INFORMATIONAL', blocking: false, action: 'noted' }) + '\n');
      const startDir = path.join(altStateDir, 'starts');
      const token = 'abcdef12-1234-1234-1234-1234567890ab';
      fs.mkdirSync(path.join(startDir, '.review-starts'), { recursive: true });
      fs.writeFileSync(path.join(startDir, '.review-starts', `${token}.json`), JSON.stringify({ skill: 'review', wtree: WTREE, started_at: '2026-12-16T00:00:00Z' }));
      const boundAlt = bindReview(
        { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true },
        token,
        { GSTACK_REVIEW_DIR: startDir, GSTACK_STATE_DIR: altStateDir, GSTACK_STAMP_WTREE: WTREE },
        altFile,
      );
      expect(boundAlt.status).toBe('clean');
      expect(boundAlt.findings_file).toBe(altFile);

      // 3. reviewFreshness and rulings fail closed on contradictory derived findings
      const contraHighFile = path.join(stateRoot, 'contra-high.jsonl');
      const contraHighContent = JSON.stringify({ fingerprint: fp1, severity: 'High', disposition: 'fixed', status: 'open' }) + '\n';
      fs.writeFileSync(contraHighFile, contraHighContent);
      const contraHighRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 0, findings_resolved: 1, unresolved: 0, critical_gaps: 0,
        findings_file: contraHighFile, findings_sha256: sha256(contraHighContent),
        completed: true, converged: true, wtree: WTREE,
        review_binding: { state: 'verified', start_wtree: WTREE, end_wtree: WTREE },
      };
      withCollectedFindings([contraHighRow], opts);
      expect(reviewFreshness(contraHighRow, WTREE)?.status).toBe('UNVERIFIED');
      expect(reviewFreshness(contraHighRow, WTREE, new Set([fp1]))?.status).toBe('UNVERIFIED');

      // 4. Unlogged fix-check ledger (followedIds) cannot clear a contradictory derived blocker
      const contraOpenFile = path.join(stateRoot, 'contra-open.jsonl');
      const contraOpenContent = JSON.stringify({ fingerprint: fp1, severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'open', ledger_id: 'p1/rt#1' }) + '\n';
      fs.writeFileSync(contraOpenFile, contraOpenContent);
      const contraRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 1, findings_resolved: 0, unresolved: 1, critical_gaps: 1,
        findings_file: contraOpenFile, findings_sha256: sha256(contraOpenContent), timestamp: '2026-12-16T00:01:00Z',
      };
      const followedSum = summarizeReviewLoop(
        [contraRow],
        '2026-12-16T00:00:00Z',
        [[{ id: 'rt#1', key: 'p1/rt#1', locus: 'src/a.ts:10' }]],
        [
          { started: Date.parse('2026-12-16T00:00:30Z'), fixCheck: false, name: 'p1', ids: ['p1/rt#1'], judged: true },
          { started: Date.parse('2026-12-16T00:02:00Z'), fixCheck: true, name: 'fc', ids: [] },
        ],
        [],
        opts,
      );
      expect(followedSum.unrecorded).toBe(1);
      expect(followedSum.fixed).toBe(0);

      // 5. Git fixture for clearByTrailer, clearByReview, tampered raisedBy, escaped/tampered Pass 2, and shiftedRulings
      const gitRepo = path.join(tmp, 'git-v4');
      fs.mkdirSync(gitRepo, { recursive: true });
      const gitRun = (...args: string[]) => spawnSync('git', args, { cwd: gitRepo, encoding: 'utf8', timeout: 15_000 });
      expect(gitRun('init', '-b', 'main').status).toBe(0);
      expect(gitRun('config', 'user.email', 'test@example.com').status).toBe(0);
      expect(gitRun('config', 'user.name', 'Test').status).toBe(0);
      fs.writeFileSync(path.join(gitRepo, 'app.ts'), 'export const a = 1;\nexport const b = 2;\n');
      expect(gitRun('add', '.').status).toBe(0);
      expect(gitRun('commit', '-m', 'base').status).toBe(0);
      expect(gitRun('checkout', '-b', 'feat').status).toBe(0);
      fs.writeFileSync(path.join(gitRepo, 'app.ts'), 'export const a = 10;\nexport const b = 2;\n');
      expect(gitRun('add', '.').status).toBe(0);
      expect(gitRun('commit', '-m', 'raise').status).toBe(0);
      const raiseSha = gitRun('rev-parse', 'HEAD').stdout.trim();
      const raiseTree = gitRun('rev-parse', 'HEAD^{tree}').stdout.trim();

      // Insert 2 lines above line 1 and modify line 1 so both shiftedRulings (on line 2 -> line 4) and clearByTrailer/clearByReview work
      fs.writeFileSync(path.join(gitRepo, 'app.ts'), '// pad1\n// pad2\nexport const a = 11;\nexport const b = 2;\n');
      expect(gitRun('add', '.').status).toBe(0);
      expect(gitRun('commit', '-m', 'fix app', '--trailer', 'Review-Finding: p1/sp#1 reader=specialist-batched').status).toBe(0);
      const fixSha = gitRun('rev-parse', 'HEAD').stdout.trim();
      const fixTree = gitRun('rev-parse', 'HEAD^{tree}').stdout.trim();

      // Canonical derived deferred blocker clears via BOTH clearByTrailer and clearByReview
      const canonDefFile = path.join(stateRoot, 'canon-def.jsonl');
      const canonDefContent = JSON.stringify({ ledger_id: 'p1/sp#1', fingerprint: 'app.ts:1:bug', severity: 'CRITICAL', blocking: true, disposition: 'deferred', path: 'app.ts', line: 1 }) + '\n';
      fs.writeFileSync(canonDefFile, canonDefContent);
      const raisedDefRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 0, findings_resolved: 1, unresolved: 0, critical_gaps: 0,
        commit_full: raiseSha, tree: raiseTree, wtree: raiseTree, completed: true, converged: false,
        findings_file: canonDefFile, findings_sha256: sha256(canonDefContent), findings_from: canonDefFile,
        findings: [{ ledger_id: 'p1/sp#1', fingerprint: 'app.ts:1:bug', severity: 'CRITICAL', blocking: true, path: 'app.ts', line: 1 }],
        timestamp: '2026-12-16T00:01:00Z',
        review_binding: { state: 'incomplete', start_wtree: raiseTree, end_wtree: raiseTree, started_at: '2026-12-16T00:00:50Z' },
      };
      const cleanClaimedPass2: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'clean', status_source: 'claimed',
        issues_found: 0, critical: 0, findings: [],
        commit_full: fixSha, tree: fixTree, wtree: fixTree, completed: true, converged: true,
        timestamp: '2026-12-16T00:03:00Z',
        review_binding: { state: 'verified', start_wtree: fixTree, end_wtree: fixTree, started_at: '2026-12-16T00:02:50Z' },
      };
      const openSpec = [{ id: 'p1/sp#1', fingerprint: 'app.ts:1:bug' }];
      expect(clearByTrailer(gitRepo, { head: fixSha, baseRef: 'main', rows: [raisedDefRow, cleanClaimedPass2], open: openSpec })).toHaveLength(1);
      expect(clearByReview(gitRepo, { head: fixSha, baseRef: 'main', rows: [raisedDefRow, cleanClaimedPass2], open: openSpec })).toHaveLength(1);

      // Tampered derived raisedBy row (bad sha256) fails closed instead of falling back to unverified inline findings
      const tamperedRaisedRow = {
        ...raisedDefRow,
        findings_sha256: '0'.repeat(64),
        findings: [{ ledger_id: 'p1/sp#1', fingerprint: 'app.ts:1:bug', severity: 'CRITICAL', action: 'open', path: 'app.ts', line: 1 }],
      };
      expect(clearByTrailer(gitRepo, { head: fixSha, baseRef: 'main', rows: [tamperedRaisedRow, cleanClaimedPass2], open: openSpec })).toEqual([]);
      expect(clearByReview(gitRepo, { head: fixSha, baseRef: 'main', rows: [tamperedRaisedRow, cleanClaimedPass2], open: openSpec })).toEqual([]);

      // Pass 2 clean derived row with mismatched sha256 or hybrid inline findings fails closed in cleanReviewOf
      const emptyFile = path.join(stateRoot, 'empty-pass2.jsonl');
      fs.writeFileSync(emptyFile, '');
      const badShaPass2 = {
        ...cleanClaimedPass2, status_source: 'derived', findings_file: emptyFile, findings_sha256: 'f'.repeat(64),
        findings_total: 0, findings_open: 0, findings_resolved: 0, unresolved: 0, critical_gaps: 0, findings: undefined,
      };
      expect(clearByTrailer(gitRepo, { head: fixSha, baseRef: 'main', rows: [raisedDefRow, badShaPass2], open: openSpec })).toEqual([]);
      const hybridPass2 = {
        ...cleanClaimedPass2, status_source: 'derived', findings_file: emptyFile, findings_sha256: sha256(''),
        findings_total: 0, findings_open: 0, findings_resolved: 0, unresolved: 0, critical_gaps: 0,
        findings: [{ fingerprint: 'app.ts:2:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
      };
      expect(clearByTrailer(gitRepo, { head: fixSha, baseRef: 'main', rows: [raisedDefRow, hybridPass2], open: openSpec })).toEqual([]);

      // shiftedRulings matches canonical derived blocker at shifted line 4 after review-read strips disposition
      const shiftedFile = path.join(stateRoot, 'shifted-canon.jsonl');
      const shiftedContent = JSON.stringify({ fingerprint: 'app.ts:4:bug', severity: 'CRITICAL', blocking: true, disposition: 'open', path: 'app.ts', line: 4 }) + '\n';
      fs.writeFileSync(shiftedFile, shiftedContent);
      const shiftedRow: Record<string, any> = {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'issues_open', status_source: 'derived',
        issues_found: 1, findings_total: 1, findings_open: 1, findings_resolved: 0, unresolved: 1, critical_gaps: 1,
        commit_full: fixSha, tree: fixTree, findings_file: shiftedFile, findings_sha256: sha256(shiftedContent),
        findings: [{ fingerprint: 'app.ts:4:bug', severity: 'CRITICAL', blocking: true, path: 'app.ts', line: 4 }],
      };
      const shifted = shiftedRulings(
        gitRepo,
        ['app.ts:4:bug'],
        [shiftedRow],
        [{ finding: 'app.ts:2:bug', head: raiseSha, by: 'owner', reason: 'accepted note', at: '2026-12-16T00:01:00Z', approval: 'a-0123456789ab' }],
        () => true,
      );
      expect(shifted).toHaveLength(1);
      expect(shifted[0]!.finding).toBe('app.ts:4:bug');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
