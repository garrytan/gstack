import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import {
  cleanup,
  FAST_ROLES,
  makeMultiPassRepo,
  readJson,
  readJsonlLines,
  writeJson,
  writeJsonl,
  type FixtureRepo,
} from './helpers/review-exact-head-fixture';

setDefaultTimeout(120_000);

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

describe.skipIf(process.platform === 'win32')('verified exact-head full-pass auto-clearing fail-closed negative controls', () => {
  let f: ReturnType<typeof makeMultiPassRepo>;
  let p1Head = '';
  let p2Head = '';
  let p2Tree = '';
  let runSnap = '';
  let logSnap = '';

  beforeAll(() => {
    f = makeMultiPassRepo('feat-neg-controls');
    const p1 = f.dispatchPass({
      passNum: 1,
      roles: FAST_ROLES,
      blockersByRole: { 'red-team': 2 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'worker.ts',
        content: 'export function run(n: number) {\n  if (!Number.isFinite(n)) throw new RangeError("bad");\n  return n + 1;\n}\n',
        message: 'fix both pass 1 blockers',
      },
    });
    p1Head = p1.head;
    const p2 = f.dispatchPass({
      passNum: 2,
      roles: FAST_ROLES,
      logMode: 'derived',
      converged: true,
    });
    p2Head = p2.head;
    p2Tree = p2.tree;

    const baseRes = f.summarize();
    expect(baseRes.status, baseRes.err).toBe(EXIT.ok);
    expect(baseRes.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    expect(JSON.parse(baseRes.out).unrecorded).toBeUndefined();

    runSnap = path.join(f.root, 'run-snapshot');
    logSnap = path.join(f.root, 'log-snapshot.jsonl');
    fs.cpSync(f.run, runSnap, { recursive: true });
    fs.copyFileSync(f.log, logSnap);
  });

  afterAll(() => {
    if (f) cleanup(f.repo);
  });

  function restoreBaseline() {
    f.git('checkout', '-q', 'feat-neg-controls');
    f.git('reset', '--hard', '-q', p2Head);
    f.git('clean', '-fd', '-q');
    fs.rmSync(f.run, { recursive: true, force: true });
    fs.cpSync(runSnap, f.run, { recursive: true });
    fs.copyFileSync(logSnap, f.log);
  }

  test('dirty worktree and post-review code edit fail closed', () => {
    restoreBaseline();
    fs.writeFileSync(path.join(f.work, 'worker.ts'), 'export function run(n: number) { return n + 99; }\n');
    const dirty = f.summarize();
    expect(dirty.status).toBe(EXIT.refused);
    expect(JSON.parse(dirty.out).unrecorded).toBe(3);

    restoreBaseline();
    f.commitChange('worker.ts', 'export function run(n: number) { return n + 42; }\n', 'post-review edit');
    const moved = f.summarize();
    expect(moved.status).toBe(EXIT.refused);
    expect(JSON.parse(moved.out).unrecorded).toBe(3);
  });

  test('a second row with the same number does not refuse for its number, and never hides an open blocker', () => {
    restoreBaseline();
    const dupStart = f.ok('review-log', '--start', 'review');
    f.ok('review-log', '--finish', dupStart, JSON.stringify({
      skill: 'review',
      via: 'ship',
      pass: 2,
      review_scope: 'frozen',
      completed: true,
      converged: true,
      status: 'clean',
      findings: [],
    }));
    const res = f.summarize();
    expect(res.status).toBe(EXIT.refused);
    expect(JSON.parse(res.out).unrecorded).toBe(3);

    const cleanRepo = makeMultiPassRepo('feat-conflict-dup-clean', repos);
    cleanRepo.dispatchPass({ passNum: 1, roles: FAST_ROLES, logMode: 'derived', converged: true });
    const logSameNumber = (fields: object) => cleanRepo.ok('review-log', '--finish', cleanRepo.ok('review-log', '--start', 'review'), JSON.stringify({
      skill: 'review',
      via: 'ship',
      pass: 1,
      review_scope: 'frozen',
      completed: true,
      converged: true,
      status: 'clean',
      findings: [],
      ...fields,
    }));
    logSameNumber({});
    const sameNumber = cleanRepo.summarize();
    expect(sameNumber.status, sameNumber.err).toBe(EXIT.ok);
    expect(sameNumber.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    logSameNumber({ converged: false, status: 'issues_found', findings: [{ severity: 'CRITICAL', path: 'worker.ts', line: 1, summary: 'still broken', specialist: 'red-team', blocking: true, action: 'open' }] });
    expect(JSON.parse(cleanRepo.summarize().out).open).toHaveLength(1);
  });

  test('narrowed review_scope, dropped role, docs_only downgrade, and light-reliability downgrade fail closed', () => {
    restoreBaseline();
    const rows = readJsonlLines(f.log);
    rows[rows.length - 1].review_scope = 'frozen';
    writeJsonl(f.log, rows);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    const m2Path = path.join(f.run, 'p2', 'pass-manifest.json');
    restoreBaseline();
    const m2 = readJson(m2Path);
    m2.readers = m2.readers.filter((r: any) => r.role !== 'red-team');
    writeJson(m2Path, m2);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    restoreBaseline();
    const m2Docs = readJson(m2Path);
    for (const r of m2Docs.readers) if (r.role === 'outside-voice') r.docs_only = true;
    writeJson(m2Path, m2Docs);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    restoreBaseline();
    const m2Light = readJson(m2Path);
    for (const r of m2Light.readers) if (r.role === 'red-team') r.brief_profile = 'light-reliability';
    writeJson(m2Path, m2Light);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);
  });

  test('changed exclusions, targeted next, narrowed diff_base, and missing prior manifest fail closed', () => {
    const m2Path = path.join(f.run, 'p2', 'pass-manifest.json');

    restoreBaseline();
    const m2Ex = readJson(m2Path);
    m2Ex.review_exclude = { digest: 'sha256:different-exclusions' };
    writeJson(m2Path, m2Ex);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    restoreBaseline();
    const m2Tgt = readJson(m2Path);
    m2Tgt.next = 'targeted';
    writeJson(m2Path, m2Tgt);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    restoreBaseline();
    const m2Base = readJson(m2Path);
    m2Base.diff_base = p1Head;
    for (const r of m2Base.readers) if (r.diff_base) r.diff_base = p1Head;
    writeJson(m2Path, m2Base);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    restoreBaseline();
    fs.rmSync(path.join(f.run, 'p1', 'pass-manifest.json'));
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);
  });

  test('gate or reopened finding in prior judged.jsonl, tampered latest judged.jsonl, and open sibling row fail closed', () => {
    restoreBaseline();
    const p1Judged = path.join(f.run, 'p1', 'judged.jsonl');
    const p1Ledger = path.join(f.run, 'p1', 'review-ledger.jsonl');
    const p1Merged = path.join(f.run, 'p1', 'merged.jsonl');
    const jRows = readJsonlLines(p1Judged);
    jRows[0].reopened = true;
    writeJsonl(p1Judged, jRows);
    f.ok('review-dispatch', 'judge', '--ledger', p1Ledger, '--merged', p1Merged, '--judged', p1Judged);
    // Tampering p1/judged.jsonl after logging fails closed on findings_sha256 digest mismatch
    const tamperedOut = JSON.parse(f.summarize().out);
    expect(tamperedOut.blocked).toBe(true);
    expect(tamperedOut.findings_unread?.length).toBeGreaterThan(0);
    expect(tamperedOut.unrecorded).toBe(2);
    // Updating p1's logged findings_sha256 to match the reopened file still fails closed on the reopened finding
    const logRowsReopen = readJsonlLines(f.log);
    const p1Sha = createHash('sha256').update(fs.readFileSync(p1Judged)).digest('hex');
    for (const r of logRowsReopen) if (r.pass === 1 && r.findings_sha256) r.findings_sha256 = p1Sha;
    writeJsonl(f.log, logRowsReopen);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(4);

    restoreBaseline();
    fs.appendFileSync(path.join(f.run, 'p2', 'judged.jsonl'), ' ');
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    // Prior merged.jsonl holding raw category:"gate" (even with clean {id,severity} judged.jsonl) fails closed
    restoreBaseline();
    const p1MergedPath = path.join(f.run, 'p1', 'merged.jsonl');
    const mRows = readJsonlLines(p1MergedPath);
    mRows[0].raw = JSON.stringify({ severity: 'CRITICAL', category: 'gate', path: 'worker.ts', line: 1, summary: 'gate rule broken' });
    writeJsonl(p1MergedPath, mRows);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    // Latest pass-bearing ledger event missing pass field fails closed
    restoreBaseline();
    const p2LedgerPath = path.join(f.run, 'p2', 'review-ledger.jsonl');
    const l2Rows = readJsonlLines(p2LedgerPath);
    const renderedIdx = l2Rows.findIndex((e: any) => e.event === 'rendered');
    delete l2Rows[renderedIdx].pass;
    writeJsonl(p2LedgerPath, l2Rows);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    restoreBaseline();
    const rows = readJsonlLines(f.log);
    rows.push({
      skill: 'codex-review',
      via: 'ship',
      commit_full: p2Head,
      tree: p2Tree,
      status: 'issues_open',
      unresolved: 1,
      timestamp: new Date(Date.now() + 1_000).toISOString(),
    });
    writeJsonl(f.log, rows);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);
  });

  test('same-tree rerun, pure base merge, and doc-only commit fail closed (no real PR code fix)', () => {
    const sameRepo = makeMultiPassRepo('feat-same-tree', repos);
    sameRepo.dispatchPass({ passNum: 1, roles: FAST_ROLES, blockersByRole: { 'red-team': 1 }, logMode: 'derived', converged: false });
    sameRepo.dispatchPass({ passNum: 2, newRun: true, roles: FAST_ROLES, logMode: 'derived', converged: true });
    expect(JSON.parse(sameRepo.summarize().out).unrecorded).toBe(2);

    const mergeRepo = makeMultiPassRepo('feat-pure-merge', repos);
    mergeRepo.dispatchPass({ passNum: 1, roles: FAST_ROLES, blockersByRole: { 'red-team': 1 }, logMode: 'derived', converged: false });
    mergeRepo.git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(mergeRepo.work, 'upstream.ts'), 'export const upstream = 1;\n');
    mergeRepo.git('add', 'upstream.ts');
    mergeRepo.git('commit', '-qm', 'upstream main change');
    mergeRepo.git('push', '-q', 'origin', 'main');
    mergeRepo.git('checkout', '-q', 'feat-pure-merge');
    mergeRepo.git('merge', '--no-edit', '-q', 'origin/main');
    mergeRepo.dispatchPass({ passNum: 2, roles: FAST_ROLES, logMode: 'derived', converged: true });
    expect(JSON.parse(mergeRepo.summarize().out).unrecorded).toBe(2);

    const docRepo = makeMultiPassRepo('feat-doc-tweak', repos);
    docRepo.dispatchPass({
      passNum: 1,
      roles: FAST_ROLES,
      blockersByRole: { 'red-team': 1 },
      logMode: 'derived',
      converged: false,
      commitFixBeforeFinish: {
        file: 'README.md',
        content: '# unrelated doc edit\n',
        message: 'docs tweak only',
      },
    });
    docRepo.dispatchPass({ passNum: 2, roles: FAST_ROLES, logMode: 'derived', converged: true });
    expect(JSON.parse(docRepo.summarize().out).unrecorded).toBe(2);
  });

  test('Pass 3 CLI controls: unrelated-file edit (outside-voice#1), unledgered later pass, ledger rendered downgrade, split delegated voice omission, malformed manifest, and post-merge fix vs revert', () => {
    // 1. Unledgered later skill="review" pass (pass: 3) fails closed (adversarial-native#2)
    restoreBaseline();
    const rows = readJsonlLines(f.log);
    rows.push({
      skill: 'review', via: 'ship', pass: 3, review_scope: 'all', completed: true, converged: true,
      commit_full: p2Head, tree: p2Tree, wtree: p2Tree,
      review_binding: { state: 'verified', started_at: new Date(Date.now() + 500).toISOString(), start_wtree: p2Tree, end_wtree: p2Tree },
      findings: [{ ledger_id: 'p1/red-team#1', severity: 'CRITICAL', blocking: true }],
    });
    writeJsonl(f.log, rows);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    // 2. Ledger rendered brief_scope:"docs" / brief_profile:"light-reliability" omitted from pass-manifest.json fails closed (specialist-batched#3)
    restoreBaseline();
    const p2LedgerPath = path.join(f.run, 'p2', 'review-ledger.jsonl');
    const l2Rows = readJsonlLines(p2LedgerPath);
    const ovRender = l2Rows.find((e: any) => e.event === 'rendered' && e.reader === 'outside-voice');
    ovRender.brief_scope = 'docs';
    writeJsonl(p2LedgerPath, l2Rows);
    expect(JSON.parse(f.summarize().out).unrecorded).toBe(3);

    // 3. Malformed null prior pass-manifest.json fails closed gracefully without crashing summary (outside-voice#5)
    restoreBaseline();
    const p1ManifestPath = path.join(f.run, 'p1', 'pass-manifest.json');
    const p1ManifestOrig = fs.readFileSync(p1ManifestPath, 'utf8');
    fs.writeFileSync(p1ManifestPath, 'null\n');
    const malformed = f.summarize();
    expect(malformed.status).toBe(EXIT.refused);
    expect(JSON.parse(malformed.out).unrecorded).toBe(3);
    fs.writeFileSync(p1ManifestPath, p1ManifestOrig);

    // 4. Editing only an unrelated file while leaving the prior blocker's file untouched fails closed (outside-voice#1)
    const unrelRepo = makeMultiPassRepo('feat-unrelated-edit', repos);
    unrelRepo.dispatchPass({
      passNum: 1, roles: FAST_ROLES, blockersByRole: { 'red-team': 1 }, logMode: 'derived', converged: false,
      commitFixBeforeFinish: { file: 'unrelated.ts', content: 'export const u = 1;\n', message: 'edit unrelated file only' },
    });
    unrelRepo.dispatchPass({ passNum: 2, roles: FAST_ROLES, logMode: 'derived', converged: true });
    expect(JSON.parse(unrelRepo.summarize().out).unrecorded).toBe(2);

    // 5. Real buildManifest split layout fails closed when p2-voices omits a delegated planned voice from p2/pass-manifest.json (red-team#1)
    const splitDropRepo = makeMultiPassRepo('feat-split-missing-voice', repos);
    splitDropRepo.dispatchPass({
      passNum: 1, layout: 'split', blockersByRole: { 'red-team': 1 }, logMode: 'derived', converged: false,
      commitFixBeforeFinish: { file: 'worker.ts', content: 'export function run(n: number) { return n + 5; }\n', message: 'fix worker' },
    });
    splitDropRepo.dispatchPass({ passNum: 2, layout: 'split', logMode: 'derived', converged: true });
    const p2vManifestPath = path.join(splitDropRepo.run, 'p2-voices', 'pass-manifest.json');
    const p2vManifest = readJson(p2vManifestPath);
    p2vManifest.readers = p2vManifest.readers.filter((r: any) => r.reader !== 'outside-voice');
    writeJson(p2vManifestPath, p2vManifest);
    expect(JSON.parse(splitDropRepo.summarize().out).unrecorded).toBe(2);
  });

  test('--reviewed-tree preserves clearing after metadata-only commit and refuses mismatched tree', () => {
    restoreBaseline();
    f.commitChange('changelog.d/feat-neg-controls.md', 'Validate worker inputs with finite check.\n', 'metadata changelog update');

    expect(f.summarize().status).toBe(EXIT.refused);

    const withFlag = f.summarize('--reviewed-tree', p2Tree);
    expect(withFlag.status, withFlag.err).toBe(EXIT.ok);
    expect(withFlag.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    expect(JSON.parse(withFlag.out).unrecorded).toBeUndefined();

    expect(f.summarize('--reviewed-tree', '0'.repeat(40)).status).toBe(EXIT.refused);
  });

  test('1-pass CLI run fails closed against nested decoy findings_file (preserves runDirReal on early exit)', () => {
    const decoyRepo = makeMultiPassRepo('feat-decoy-1pass', repos);
    decoyRepo.dispatchPass({ passNum: 1, roles: FAST_ROLES, blockersByRole: { 'red-team': 1 }, logMode: 'derived', converged: false });
    const decoyDir = path.join(decoyRepo.run, 'nested', 'p1');
    fs.mkdirSync(decoyDir, { recursive: true });
    const decoyFile = path.join(decoyDir, 'judged.jsonl');
    fs.writeFileSync(decoyFile, `${JSON.stringify({ id: 'red-team#1', severity: 'LOW', blocking: false, action: 'noted', status: 'open' })}\n`);
    const rows = readJsonlLines(decoyRepo.log);
    const r = rows.find((x: any) => x.skill === 'review' && x.pass === 1);
    r.findings_file = decoyFile;
    r.findings_from = decoyFile;
    r.converged = true;
    r.status = 'clean';
    delete r.findings_sha256;
    writeJsonl(decoyRepo.log, rows);
    const res = decoyRepo.summarize();
    expect(res.status).toBe(EXIT.refused);
    expect(JSON.parse(res.out).unrecorded).toBe(1);
  });

  test('CLI fails closed on judge-rejected p1/judged.jsonl with zero code fix and same-tree Pass 2 clean', () => {
    const rejRepo = makeMultiPassRepo('feat-judge-rej', repos);
    rejRepo.dispatchPass({ passNum: 1, roles: FAST_ROLES, blockersByRole: { 'red-team': 1 }, logMode: 'derived', converged: false });
    const p1LedgerPath = path.join(rejRepo.run, 'p1', 'review-ledger.jsonl');
    const p1JudgedPath = path.join(rejRepo.run, 'p1', 'judged.jsonl');
    fs.writeFileSync(p1JudgedPath, `${JSON.stringify({ id: 'red-team#1', severity: 'LOW', blocking: false, action: 'noted', status: 'open' })}\n`);
    const ledgerLines = readJsonlLines(p1LedgerPath);
    const jEvt = [...ledgerLines].reverse().find((e: any) => e.event === 'judge');
    if (jEvt) jEvt.ok = false;
    writeJsonl(p1LedgerPath, ledgerLines);
    const logRows = readJsonlLines(rejRepo.log);
    const r1 = logRows.find((x: any) => x.skill === 'review' && x.pass === 1);
    delete r1.findings_sha256;
    writeJsonl(rejRepo.log, logRows);
    rejRepo.dispatchPass({ passNum: 2, newRun: true, roles: FAST_ROLES, logMode: 'derived', converged: true });
    const rejRes = rejRepo.summarize();
    expect(rejRes.status).toBe(EXIT.refused);
    expect(JSON.parse(rejRes.out).unrecorded).toBeGreaterThanOrEqual(1);
  });
});
