/**
 * B7: review-log status derived from findings. Pins the write-time rule
 * (`status: clean` beside open findings is rejected with
 * REVIEW_STATUS_MISMATCH, exit 1, nothing written), the derived counters
 * (findings_total/open/resolved, status_source), the exit matrix (usage 2),
 * validation before the start token is consumed (a rejected write retries),
 * and reviewFreshness reading findings_open so resolved critical findings no
 * longer downgrade a clean row.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchRoundsPath, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { ReviewLogError, bindReview, deriveFromFindings, reviewFreshness } from '../lib/review-evidence';
import { hydrateRowFindings } from '../lib/review-finding-state';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-review-log');

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-revlog-findings-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(BIN, args, { cwd: ROOT, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GSTACK_HOME: home, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function writtenRows(): any[] {
  const projects = path.join(home, 'projects');
  if (!fs.existsSync(projects)) return [];
  return fs.readdirSync(projects).flatMap(slug => fs.readdirSync(path.join(projects, slug))
    .filter(f => f.endsWith('-reviews.jsonl'))
    .flatMap(f => fs.readFileSync(path.join(projects, slug, f), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))));
}
function findings(rows: Record<string, unknown>[], name = 'findings.jsonl'): string {
  const file = path.join(home, name);
  fs.writeFileSync(file, rows.map(r => JSON.stringify({ schema_version: 1, run: 'r', phase: 'eng', voice: 'native', title: 't', ...r })).join('\n') + '\n');
  return file;
}
const open176 = Array.from({ length: 176 }, (_, i) => ({ id: `r-eng-native-${i + 1}`, severity: i < 3 ? 'Critical' : 'High', disposition: 'open' }));

describe('write-time derivation (the hand-written clean-beside-176 incident)', () => {
  test('claimed clean beside open findings is rejected: exit 1, REVIEW_STATUS_MISMATCH on stderr, nothing written', () => {
    const file = findings(open176);
    const r = run([JSON.stringify({ skill: 'plan-eng-review', status: 'clean', issues_found: 176 }), '--findings', file]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^review-log: status mismatch: claimed status "clean", findings file has "issues_open" \(176 open of 176\) \(REVIEW_STATUS_MISMATCH\)$/m);
    expect(r.err).not.toContain('invalid JSON');
    expect(writtenRows()).toEqual([]);
  });

  test('a row without claims is derived from the file and tagged status_source derived', () => {
    const file = findings(open176);
    const r = run([JSON.stringify({ skill: 'plan-eng-review', mode: 'FULL_REVIEW' }), '--findings', file]);
    expect(r.code).toBe(0);
    const [row] = writtenRows();
    expect(row).toMatchObject({ skill: 'plan-eng-review', status: 'issues_open', unresolved: 176, issues_found: 176, critical_gaps: 3,
      findings_total: 176, findings_open: 176, findings_resolved: 0, status_source: 'derived', findings_file: file });
  });

  test('claimed values that agree with the file pass; mismatched counters are named', () => {
    const file = findings([
      { id: 'r-eng-native-1', severity: 'Critical', disposition: 'accepted' },
      { id: 'r-eng-native-2', severity: 'High', disposition: 'open' },
    ]);
    expect(run([JSON.stringify({ skill: 'plan-eng-review', status: 'issues_open', unresolved: 1, critical_gaps: 0 }), '--findings', file]).code).toBe(0);
    const bad = run([JSON.stringify({ skill: 'plan-eng-review', status: 'issues_open', unresolved: 0, critical_gaps: 1 }), '--findings', file]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('claimed unresolved 0, findings file has 1');
    expect(bad.err).toContain('claimed critical_gaps 1, findings file has 0');
    expect(writtenRows()).toHaveLength(1);
  });

  test('resolved critical findings derive a clean row with findings_total > 0 (migration case)', () => {
    const file = findings([
      { id: 'r-1', severity: 'Critical', disposition: 'fixed' },
      { id: 'r-2', severity: 'Critical', disposition: 'accepted' },
      { id: 'r-3', severity: 'Low', disposition: 'deferred' },
    ]);
    const r = run([JSON.stringify({ skill: 'plan-ceo-review', via: 'autoplan' }), '--findings', file]);
    expect(r.code).toBe(0);
    expect(writtenRows()[0]).toMatchObject({ status: 'clean', unresolved: 0, issues_found: 3, critical_gaps: 0, findings_total: 3, findings_open: 0, findings_resolved: 3 });
  });

  test('rows written without --findings are tagged status_source claimed and keep their values', () => {
    const r = run([JSON.stringify({ skill: 'plan-eng-review', status: 'clean', issues_found: 2 })]);
    expect(r.code).toBe(0);
    expect(writtenRows()[0]).toMatchObject({ status: 'clean', issues_found: 2, status_source: 'claimed' });
    expect(writtenRows()[0].findings_open).toBeUndefined();
  });

  test('caller-supplied derived tags are discarded, never trusted', () => {
    const r = run([JSON.stringify({ skill: 'plan-eng-review', status: 'clean', status_source: 'derived', findings_open: 0, findings_total: 9 })]);
    expect(r.code).toBe(0);
    expect(writtenRows()[0]).toMatchObject({ status_source: 'claimed' });
    expect(writtenRows()[0].findings_total).toBeUndefined();
  });

  test('a malformed findings tail or a missing file rejects the row with its artifact code', () => {
    const file = findings(open176.slice(0, 2));
    fs.appendFileSync(file, '{"schema_version": 1, "id": "r-eng-nat');
    const tail = run([JSON.stringify({ skill: 'plan-eng-review' }), '--findings', file]);
    expect(tail.code).toBe(1);
    expect(tail.err).toContain('(ARTIFACT_MALFORMED_JSONL)');
    const missing = run([JSON.stringify({ skill: 'plan-eng-review' }), '--findings', path.join(home, 'nope.jsonl')]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('(ARTIFACT_MISSING)');
    expect(writtenRows()).toEqual([]);
  });
});

describe('exit matrix and token handling', () => {
  test('usage is 2: no args, unknown flag, flag without value, bare flag as the record', () => {
    for (const args of [[], ['{}', '--bogus'], ['{}', '--findings'], ['--finish', 'x']]) {
      const r = run(args);
      expect(r.code).toBe(2);
      expect(r.err).toContain('Exit codes: 0 written · 1 rejected · 2 usage');
    }
  });

  test('invalid JSON is 1 with its own message (not folded into a binding failure)', () => {
    const r = run(['not json']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^gstack-review-log: invalid JSON, skipping/m);
  });

  test('a rejected --findings write leaves the start token for the retry; the corrected row consumes it', () => {
    const token = run(['--start', 'review']).out.trim();
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    const file = findings([{ id: 'r-review-native-1', severity: 'High', disposition: 'open' }]);
    const rejected = run([JSON.stringify({ skill: 'review', status: 'clean', completed: true, converged: true }), '--finish', token, '--findings', file]);
    expect(rejected.code).toBe(1);
    expect(rejected.err).toContain('(REVIEW_STATUS_MISMATCH)');
    const starts = fs.readdirSync(path.join(home, 'projects')).flatMap(slug => {
      const dir = path.join(home, 'projects', slug, '.review-starts');
      return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    });
    expect(starts).toEqual([`${token}.json`]);
    const retry = run([JSON.stringify({ skill: 'review', completed: true, converged: true }), '--finish', token, '--findings', file]);
    expect(retry.code).toBe(0);
    const [row] = writtenRows();
    expect(row).toMatchObject({ status: 'issues_open', findings_open: 1, status_source: 'derived' });
    expect(row.review_binding.state).toBe('verified');
    expect(run([JSON.stringify({ skill: 'review', completed: true, converged: true }), '--finish', token]).code).toBe(0);
    expect(writtenRows()[1].review_binding.state).toBe('uncaptured');
  });

  test('unattended session: the row is written but the sync enqueue is skipped with an explicit line', () => {
    const r = run([JSON.stringify({ skill: 'plan-eng-review', status: 'clean' })], { GSTACK_SESSION_KIND: 'unattended' });
    expect(r.code).toBe(0);
    expect(r.err.trim()).toBe('review-log: sync skipped (unattended session)');
    expect(writtenRows()).toHaveLength(1);
  });
});

describe('lib: deriveFromFindings, bindReview order and reviewFreshness', () => {
  test('deriveFromFindings throws a typed ReviewLogError on mismatch and succeeds without claims', () => {
    const file = findings(open176.slice(0, 5));
    let caught: unknown;
    try { deriveFromFindings({ skill: 'x', status: 'clean' }, file); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(ReviewLogError);
    expect((caught as ReviewLogError).code).toBe('REVIEW_STATUS_MISMATCH');
    expect(deriveFromFindings({ skill: 'x' }, file)).toMatchObject({ status: 'issues_open', findings_open: 5, critical_gaps: 3 });
  });

  test('bindReview validates the findings file before touching the token file', () => {
    const dir = path.join(home, 'starts', '.review-starts');
    fs.mkdirSync(dir, { recursive: true });
    const token = '11111111-2222-3333-4444-555555555555';
    fs.writeFileSync(path.join(dir, `${token}.json`), JSON.stringify({ skill: 'review', repo: '/r', branch: 'b', wtree: 'a'.repeat(64), started_at: 't' }));
    const env = { GSTACK_REVIEW_DIR: path.join(home, 'starts'), GSTACK_REVIEW_REPO: '/r', GSTACK_REVIEW_BRANCH: 'b', GSTACK_STAMP_WTREE: 'a'.repeat(64) };
    const file = findings([{ id: 'r-1', severity: 'High', disposition: 'open' }]);
    expect(() => bindReview({ skill: 'review', status: 'clean', completed: true, converged: true }, token, env, file)).toThrow(ReviewLogError);
    expect(fs.existsSync(path.join(dir, `${token}.json`))).toBe(true);
    const bound = bindReview({ skill: 'review', completed: true, converged: true }, token, env, file);
    expect(bound.review_binding.state).toBe('verified');
    expect(bound.findings_open).toBe(1);
    expect(fs.existsSync(path.join(dir, `${token}.json`))).toBe(false);
  });

  test('a review-fix-check record binds like a pass, so Step 11.5 can read its CURRENT freshness', () => {
    const dir = path.join(home, 'starts', '.review-starts');
    fs.mkdirSync(dir, { recursive: true });
    const token = '66666666-2222-3333-4444-555555555555';
    const w = 'c'.repeat(64);
    fs.writeFileSync(path.join(dir, `${token}.json`), JSON.stringify({ skill: 'review-fix-check', repo: '/r', branch: 'b', wtree: w, started_at: 't' }));
    const env = { GSTACK_REVIEW_DIR: path.join(home, 'starts'), GSTACK_REVIEW_REPO: '/r', GSTACK_REVIEW_BRANCH: 'b', GSTACK_STAMP_WTREE: w };
    const bound = bindReview({ skill: 'review-fix-check', status: 'clean', completed: true, converged: true }, token, env);
    expect(bound.review_binding).toMatchObject({ state: 'verified', start_wtree: w, end_wtree: w });
    expect(reviewFreshness(bound, w)?.status).toBe('CURRENT');
    expect(reviewFreshness(bound, 'd'.repeat(64))?.status).toBe('STALE');
  });

  // Value: protects=a fix-check row is written with the fields review-read verifies (GEVA-218: the row lacked them, so it read
  //   UNVERIFIED and finish could not count it); fails_when=the logger accepts a review-fix-check row without completed and
  //   converged, or consumes the start token while refusing it; seam=bindReview
  test('a review-fix-check row without completed and converged is refused and keeps its start token (GST-1130)', () => {
    const dir = path.join(home, 'starts', '.review-starts');
    fs.mkdirSync(dir, { recursive: true });
    const token = '77777777-2222-3333-4444-555555555555';
    const w = 'e'.repeat(64);
    fs.writeFileSync(path.join(dir, `${token}.json`), JSON.stringify({ skill: 'review-fix-check', repo: '/r', branch: 'b', wtree: w, started_at: 't' }));
    const env = { GSTACK_REVIEW_DIR: path.join(home, 'starts'), GSTACK_REVIEW_REPO: '/r', GSTACK_REVIEW_BRANCH: 'b', GSTACK_STAMP_WTREE: w };
    for (const row of [{}, { completed: true }, { converged: true }, { completed: 'yes', converged: true }]) {
      expect(() => bindReview({ skill: 'review-fix-check', status: 'clean', ...row }, token, env)).toThrow('review-log: a review-fix-check row must carry completed and converged as true or false');
    }
    expect(fs.existsSync(path.join(dir, `${token}.json`))).toBe(true);
    expect(bindReview({ skill: 'review-fix-check', status: 'clean', completed: true, converged: true }, token, env).review_binding.state).toBe('verified');
  });

  test('reviewFreshness reads findings_open: resolved criticals are CURRENT, claimed issues_found stays conservative', () => {
    const w = 'b'.repeat(64);
    const base = { skill: 'review', completed: true, converged: true, wtree: w, review_binding: { state: 'verified', start_wtree: w, end_wtree: w } };
    expect(reviewFreshness({ ...base, status: 'clean', issues_found: 3, findings_total: 3, findings_open: 0, findings_resolved: 3, status_source: 'derived' }, w))
      .toEqual({ status: 'CURRENT', reason: 'completed clean pass on unchanged content' });
    expect(reviewFreshness({ ...base, status: 'clean', issues_found: 3, status_source: 'claimed' }, w)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness({ ...base, status: 'clean', findings_open: 1, issues_found: 1 }, w)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness({ ...base, status: 'clean', findings_open: 0, critical: 1 }, w)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness({ ...base, skill: 'codex-review', status: 'clean', findings_open: 0, findings: 2, findings_fixed: 1 }, w)?.status).toBe('UNVERIFIED');
  });
});

describe('write-time hybrid findings refusal, clean --findings round-trip, and tamper fail-closed (#5630/#5633)', () => {
  test('gstack-review-log refuses non-empty or non-array inline findings alongside --findings without consuming the start token, and strips empty findings:[]', () => {
    const cleanFile = findings([
      { id: 'p1/specialist-batched#1', fingerprint: 'src/a.ts:10:logic', severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'fixed' },
    ], 'clean-fixed.jsonl');
    const startDir = path.join(home, 'hybrid-starts', '.review-starts');
    fs.mkdirSync(startDir, { recursive: true });
    const token = '88888888-2222-3333-4444-555555555555';
    const w = 'a'.repeat(40);
    const tokenPath = path.join(startDir, `${token}.json`);
    fs.writeFileSync(tokenPath, JSON.stringify({ skill: 'review', repo: '/r', branch: 'feat/hybrid', wtree: w, started_at: new Date().toISOString() }));
    const env = { GSTACK_REVIEW_DIR: path.join(home, 'hybrid-starts'), GSTACK_REVIEW_REPO: '/r', GSTACK_REVIEW_BRANCH: 'feat/hybrid', GSTACK_STAMP_WTREE: w };

    // Non-empty inline findings with --findings fails closed with REVIEW_HYBRID_FINDINGS_REFUSED and preserves the token
    expect(() => bindReview(
      { skill: 'review', via: 'ship', completed: true, converged: true, findings: [{ id: 'p1/specialist-batched#1', severity: 'CRITICAL', action: 'fixed' }] },
      token, env, cleanFile,
    )).toThrow('REVIEW_HYBRID_FINDINGS_REFUSED');
    expect(fs.existsSync(tokenPath)).toBe(true);

    // Non-array inline findings with --findings also fails closed
    expect(() => deriveFromFindings({ skill: 'review', findings: 1 }, cleanFile)).toThrow('REVIEW_HYBRID_FINDINGS_REFUSED');

    // Empty findings:[] is stripped cleanly and consumes the preserved start token
    const bound = bindReview({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, findings: [] }, token, env, cleanFile);
    expect(bound.status).toBe('clean');
    expect(bound.status_source).toBe('derived');
    expect(bound.findings).toBeUndefined();
    expect(bound.findings_file).toBe(cleanFile);
    expect(fs.existsSync(tokenPath)).toBe(false);
  });

  test('clean --findings row round-trips end-to-end across review-log, review-read, readBranchRoundSummary, and review-scope summary, while tampered files fail closed', () => {
    const repo = path.join(home, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' } });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1;\n');
    git('add', '.'); git('commit', '-qm', 'seed');
    git('checkout', '-qb', 'feat/derived-roundtrip');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 2;\n');
    git('add', '.'); git('commit', '-qm', 'feat: update v');

    const env = { ...process.env, GSTACK_HOME: home, GSTACK_STATE_ROOT: home };
    const runBinLocal = (binName: string, args: string[]) =>
      spawnSync(path.join(ROOT, 'bin', binName), args, { cwd: repo, encoding: 'utf8', timeout: 60_000, env });

    const cleanFindingsFile = path.join(home, 'derived-clean.jsonl');
    const cleanFinding = {
      schema_version: 1, run: 'r1', phase: 'review', voice: 'native',
      id: 'p1/specialist-batched#1', ledger_id: 'p1/specialist-batched#1', fingerprint: 'app.ts:1:logic',
      path: 'app.ts', line: 1, severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 'fixed',
      raised_by: 'specialist-batched', locus: 'diff', title: 'fixed issue',
    };
    fs.writeFileSync(cleanFindingsFile, JSON.stringify(cleanFinding) + '\n');

    const since = new Date(Date.now() - 5_000).toISOString();
    const startRes = runBinLocal('gstack-review-log', ['--start', 'review']);
    expect(startRes.status, startRes.stderr).toBe(0);
    const token = startRes.stdout.trim();

    // CLI write-time hybrid check
    const hybridCli = runBinLocal('gstack-review-log', [
      '--findings', cleanFindingsFile, '--finish', token,
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, findings: [cleanFinding] }),
    ]);
    expect(hybridCli.status).toBe(1);
    expect(hybridCli.stderr).toContain('REVIEW_HYBRID_FINDINGS_REFUSED');

    // Clean write using the preserved start token
    const logRes = runBinLocal('gstack-review-log', [
      '--findings', cleanFindingsFile, '--finish', token,
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, timestamp: new Date().toISOString() }),
    ]);
    expect(logRes.status, logRes.stderr).toBe(0);

    // gstack-review-read hydrates clean derived rows, strips f.disposition, and keeps CURRENT freshness
    const parseReviewReadRows = (out: string) =>
      out.split('\n---CONFIG---')[0]!.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const readRes = runBinLocal('gstack-review-read', []);
    expect(readRes.status, readRes.stderr).toBe(0);
    const rows = parseReviewReadRows(readRes.stdout);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('clean');
    expect(rows[0].findings_from).toBe(cleanFindingsFile);
    expect(rows[0].findings).toHaveLength(1);
    expect(rows[0].findings[0].disposition).toBeUndefined();
    expect(rows[0].review_freshness?.status).toBe('CURRENT');

    // readBranchRoundSummary reads clean exact-head evidence
    const summary = readBranchRoundSummary(repo, env, { base: 'main' })!;
    expect(summary.evidence.valid).toBe(true);
    expect(summary.unresolved_blockers).toEqual([]);

    // gstack-review-scope summary round-trips cleanly with 0 open blockers
    const scopeRes = runBinLocal('gstack-review-scope', ['summary', '--since', since, '--no-ledger', '--json']);
    expect(scopeRes.status, scopeRes.stderr).toBe(0);
    const scopeJson = JSON.parse(scopeRes.stdout);
    expect(scopeJson.passes).toBe(1);
    expect(scopeJson.fixed).toBe(1);
    expect(scopeJson.unrecorded ?? 0).toBe(0);
    expect(scopeJson.open ?? []).toEqual([]);

    // Tamper test (same counts, modified content -> caught by findings_sha256)
    fs.writeFileSync(cleanFindingsFile, JSON.stringify({ ...cleanFinding, title: 'tampered post-log title' }) + '\n');
    const loc = branchRoundsPath(repo, env);
    const rawLoggedRow = JSON.parse(fs.readFileSync(loc.reviewLog, 'utf8').trim().split('\n').at(-1)!);
    const tamperedHydration = hydrateRowFindings(rawLoggedRow, { stateRoot: home, cwd: repo });
    expect(tamperedHydration.ok).toBe(false);
    expect(tamperedHydration.ok ? '' : tamperedHydration.reason).toBe('findings_file_digest_mismatch');

    const readTampered = runBinLocal('gstack-review-read', []);
    expect(readTampered.status, readTampered.stderr).toBe(0);
    const tamperedRow = parseReviewReadRows(readTampered.stdout).at(-1)!;
    expect(tamperedRow.findings_unread).toContain('digest no longer matches findings_sha256');
    expect(tamperedRow.review_freshness?.status).toBe('UNVERIFIED');

    const tamperedSummary = readBranchRoundSummary(repo, env, { base: 'main' })!;
    expect(tamperedSummary.evidence.valid).toBe(false);
  });
});
