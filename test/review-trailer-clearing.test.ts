/**
 * #4597: an open blocker closes at write, with no owner ruling, when a fix commit carries its Review-Finding trailer and a later
 * complete full review read the branch clean (lib/review-trailer-clearing.ts). Moved from the fix-check clearing tests when
 * GST-3562 part 4 removed the granted fix-check route; the fixtures are synthetic and follow #4597's shape, not its bytes.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchRoundsPath, recordBranchStop } from '../lib/branch-review-rounds';
import { checkReviewSummary } from '../lib/review-eligibility';
import { prOutsideDiffChecker } from '../lib/review-outside-defer';
import { clearByReview, clearByTrailer } from '../lib/review-trailer-clearing';
import { readRuledNotes, shiftedFinding, traceFinding } from '../lib/ruled-notes';
import { securityFingerprints } from '../lib/security-findings';
import { ruledOn } from '../lib/gate-dispositions';
import { extractReceipt } from '../lib/ship-receipt';
import { RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);
const BIN = path.dirname(RELEASE);
const fxs: ShipFx[] = [];
afterEach(() => { while (fxs.length) fxs.pop()!.cleanup(); });

const ID = 'p1/outside-voice#1', FP = 'src/x.ts:1:outside-voice';
const blocker = { fingerprint: FP, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: ID, raised_by: 'outside-voice' };
const CLEAN = { completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] };

type LoggedRun = { f: ShipFx; run: (bin: string, args: string[]) => ReturnType<ShipFx['run']>; body: string; since: string; fixRun: string };
const headOf = (f: ShipFx) => f.git('rev-parse', 'HEAD').stdout.trim();
const ok = (r: { status: number | null; stderr: string; stdout: string }) => { expect(r.status, r.stderr + r.stdout).toBe(0); return r.stdout; };

/** A full review row through the logger: --start, then the row with --finish, bound to the committed HEAD. */
function logRow(g: Pick<LoggedRun, 'run'>, skill: string, row: Record<string, unknown>) {
  const start = ok(g.run('gstack-review-log', ['--start', skill])).trim();
  ok(g.run('gstack-review-log', [JSON.stringify({ skill, timestamp: new Date().toISOString(), via: 'ship', review_scope: 'frozen', ...row }), '--finish', start]));
}

const rowsOf = (g: LoggedRun) => g.run('gstack-review-read', []).stdout.split('\n---CONFIG---')[0]!.split('\n').flatMap(l => { try { const v = JSON.parse(l); return v && typeof v === 'object' ? [v] : []; } catch { return []; } });

/** /ship Step 19: the summary since the stopped run began, then write for the fix run. */
function summaryThenWrite(g: LoggedRun, extra: string[] = []) {
  const loop = path.join(g.f.root, 'loop.json');
  ok(g.run('gstack-review-scope', ['summary', '--since', g.since, '--no-ledger', '--out', loop]));
  return { loop: JSON.parse(fs.readFileSync(loop, 'utf8')), w: g.run('gstack-ship-receipt', ['write', '--pr', '7', '--run', g.fixRun, '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loop, '--body', g.body, ...extra]) };
}

describe('a Review-Finding trailer plus a later clean full round closes the finding (#4597)', () => {
  // Value: protects=#4597, a fix whose Review-Finding trailer a later full round read clean closes; fails_when=write refuses
  //   RECEIPT_BLOCKER_OPEN because the round-2 row left the finding out; seam=gstack-ship-receipt write
  test('#4597: a trailer plus a later clean full round closes the voice finding', () => {
    const f = shipFixture({ 'src/x.ts': 'export const x = 1;\n' }, { 'src/x.ts': 'export const x = 2;\n' });
    fxs.push(f);
    const run = (bin: string, args: string[]) => f.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
    const g = { f, run, body: path.join(f.root, 'body.md'), since: new Date(Date.now() - 1000).toISOString(), fixRun: 'r1' } as LoggedRun;
    fs.writeFileSync(g.body, 'Fixes a thing.\n');
    logRow(g, 'review', { pass: 1, ...CLEAN });
    logRow(g, 'adversarial-review', { status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, findings: [blocker] });
    f.write({ 'src/x.ts': 'export const x = 3;\n' });
    f.git('add', '-A'); f.git('commit', '-qm', 'fix the outside voice blocker', '--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice');
    const before = summaryThenWrite(g);
    expect(before.w.status).toBe(3);
    logRow(g, 'review', { pass: 2, ...CLEAN });
    const { loop, w } = summaryThenWrite(g);
    expect(loop.open).toEqual([{ id: ID, fingerprint: FP }]);
    expect(w.status, w.stderr).toBe(0);
    expect(w.stderr).toContain('TRAILER_CLEAR: ' + ID + ' (fixed by ' + headOf(f).slice(0, 12));
    expect(extractReceipt(fs.readFileSync(g.body, 'utf8')).receipt?.cleared_by_trailer).toEqual([{ id: ID, commit: headOf(f), review: headOf(f) }]);
    // Value: protects=a later round that left anything open never clears by trailer, even with its findings in a findings file;
    //   fails_when=a round-2 row whose status says issues remain closes the trailer's finding; seam=clearByTrailer
    const rows = rowsOf(g), pass2 = rows.filter(r => r.skill === 'review').at(-1)!;
    const byTrailer = (r2: Record<string, unknown>) => clearByTrailer(f.work, { head: headOf(f), baseRef: 'origin/main', rows: [...rows.filter(r => r !== pass2), r2], open: loop.open });
    expect(byTrailer(pass2)).toHaveLength(1);
    expect(byTrailer({ ...pass2, status: 'issues_found', findings_open: 1, findings_file: '/tmp/f.jsonl', status_source: 'derived' })).toEqual([]);
    expect(byTrailer({ ...pass2, findings: [{ fingerprint: 'src/x.ts:9:style', severity: 'INFORMATIONAL', action: 'open' }] })).toEqual([]);
    // Value: protects=only a finished, converged full round that read the fix closes by trailer (#4664 trail read, flag 2);
    //   fails_when=a completed round that made its own fixes (converged false, bound incomplete), or whose range starts at or after
    //   the fix commit, closes the trailer's finding; seam=clearByTrailer
    expect(byTrailer({ ...pass2, converged: false, review_binding: { ...pass2.review_binding, state: 'incomplete' } })).toEqual([]);
    expect(byTrailer({ ...pass2, range_base: headOf(f) })).toEqual([]);
    // Value: protects=a pass 1, which logs range_base null, reads the whole PR and still closes a committed fix by trailer (#4696
    //   ship-4696c, p1/outside-voice#4); fails_when=null reads as a range that leaves the fix out; seam=clearByTrailer
    expect(byTrailer({ ...pass2, range_base: null })).toHaveLength(1);
  });
  // Value: protects=a security-class fingerprint never closes by trailer, so no closure line puts its location in the public body
  //   (#4664 trail read, flag 3); fails_when=a blocker with no ledger id closes by its raw path:line:security fingerprint;
  //   why_new=the #4597 replay uses a ledger id; seam=clearByTrailer; no_claim=closure by ledger id, which carries no location
  test('a trailer naming a security fingerprint closes nothing, while the same trailer on a plain fingerprint closes', () => {
    const byFingerprint = (fp: string) => {
      const f = shipFixture({ 'src/x.ts': 'export const x = 1;\n' }, { 'src/x.ts': 'export const x = 2;\n' });
      fxs.push(f);
      const run = (bin: string, args: string[]) => f.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
      const g = { run } as LoggedRun;
      logRow(g, 'review', { pass: 1, ...CLEAN });
      logRow(g, 'adversarial-review', { status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, findings: [{ fingerprint: fp, severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice' }] });
      f.write({ 'src/x.ts': 'export const x = 3;\n' });
      f.git('add', '-A'); f.git('commit', '-qm', 'fix the blocker', '--trailer', 'Review-Finding: ' + fp + ' reader=outside-voice');
      logRow(g, 'review', { pass: 2, ...CLEAN });
      return clearByTrailer(f.work, { head: headOf(f), baseRef: 'origin/main', rows: rowsOf(g as LoggedRun), open: [fp] });
    };
    expect(byFingerprint('src/x.ts:1:style').map(t => t.id)).toEqual(['src/x.ts:1:style']);
    expect(byFingerprint('src/x.ts:1:security')).toEqual([]);
    expect(byFingerprint('src/x.ts::security')).toEqual([]);
  });
});

const lines = (n: number, tag = 'v') => Array.from({ length: n }, (_, i) => `export const ${tag}${i + 1} = ${i + 1};`).join('\n') + '\n';

/** One run of /ship up to a stop: pass 1 clean, then Step 11 raises `finding` at the current HEAD. */
function raised(files: Record<string, string>, finding: Record<string, unknown>) {
  const f = shipFixture({ 'src/x.ts': 'export const x = 1;\n', 'src/y.ts': 'export const y = 1;\n' }, files);
  fxs.push(f);
  const run = (bin: string, args: string[]) => f.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
  const g = { f, run, body: path.join(f.root, 'body.md'), since: new Date(Date.now() - 1000).toISOString(), fixRun: 'r1' } as LoggedRun;
  fs.writeFileSync(g.body, 'Fixes a thing.\n');
  logRow(g, 'review', { pass: 1, ...CLEAN });
  logRow(g, 'adversarial-review', { status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, findings: [finding] });
  return g;
}

describe('GSKI-1 #4: a fix with no Review-Finding trailer closes once a later clean full review read it', () => {
  // Value: protects=a blocker fixed in a commit with no trailer closes when a later complete full review of a head holding that
  //   commit read the branch clean and the commit changed the finding's file after it was raised (GSKI-1 #4, 8426619);
  //   fails_when=write refuses RECEIPT_BLOCKER_OPEN after the clean read-only final review; seam=gstack-ship-receipt write
  test('a fix commit that changed the finding\'s file, with no trailer, plus a later clean full round closes the blocker', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'fix the outside voice blocker');
    expect(summaryThenWrite(g).w.status).toBe(3);
    logRow(g, 'review', { pass: 2, ...CLEAN });
    const { loop, w } = summaryThenWrite(g);
    expect(loop.open).toEqual([{ id: ID, fingerprint: FP }]);
    expect(w.status, w.stderr).toBe(0);
    expect(w.stderr).toContain('REVIEW_CLEAR: ' + ID + ' (fixed by ' + headOf(g.f).slice(0, 12));
    const receipt = extractReceipt(fs.readFileSync(g.body, 'utf8')).receipt;
    expect(receipt?.cleared_by_review).toEqual([{ id: ID, commit: headOf(g.f), review: headOf(g.f) }]);
    expect(receipt?.cleared_by_trailer).toBeUndefined();
  });
  // Value: protects=a clean full round never closes a blocker no commit after the raise touched (the fix went elsewhere, or the
  //   only change to its file came before it was raised); fails_when=a later clean round alone closes an unaddressed blocker;
  //   seam=gstack-ship-receipt write and clearByReview
  // Value: protects=a commit that changed the finding's file but not its line never closes it, even with a clean whole-PR review
  //   (pass-2 voices on #4875: two blockers in one file, one fixed); fails_when=any edit to the same file closes an untouched blocker;
  //   seam=gstack-ship-receipt write and clearByReview
  test('a commit that changed another line of the finding\'s file leaves the blocker open', () => {
    const g = raised({ 'src/x.ts': lines(30) }, { ...blocker, fingerprint: 'src/x.ts:5:outside-voice' });
    g.f.write({ 'src/x.ts': lines(30).replace('export const v20 = 20;', 'export const v20 = 2000;') });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'edit another line');
    logRow(g, 'review', { pass: 2, ...CLEAN });
    const { w } = summaryThenWrite(g);
    expect(w.status).toBe(3);
    expect(w.stderr).toContain('RECEIPT_BLOCKER_OPEN');
  });
  test('negative controls: no change to the finding\'s file after the raise, a dirty later round, a security or pathless finding', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    g.f.write({ 'src/y.ts': 'export const y = 2;\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'an unrelated change');
    logRow(g, 'review', { pass: 2, ...CLEAN });
    const { loop, w } = summaryThenWrite(g);
    expect(w.status).toBe(3);
    expect(w.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    const rows = rowsOf(g), pass2 = rows.filter(r => r.skill === 'review').at(-1)!;
    expect(clearByReview(g.f.work, { head: headOf(g.f), baseRef: 'origin/main', rows, open: loop.open })).toEqual([]);
    const fixed = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    fixed.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    fixed.f.git('add', '-A'); fixed.f.git('commit', '-qm', 'fix');
    logRow(fixed, 'review', { pass: 2, ...CLEAN });
    const fixedRows = rowsOf(fixed), fixedPass2 = fixedRows.filter(r => r.skill === 'review').at(-1)!;
    const by = (r2: Record<string, unknown>, open: unknown[] = [{ id: ID, fingerprint: FP }], rows = fixedRows.filter(r => r !== fixedPass2)) =>
      clearByReview(fixed.f.work, { head: headOf(fixed.f), baseRef: 'origin/main', rows: [...rows, r2], open: open as any });
    expect(by(fixedPass2)).toHaveLength(1);
    expect(by({ ...fixedPass2, status: 'issues_found', findings: [{ fingerprint: 'src/y.ts:1:style', severity: 'INFORMATIONAL', action: 'open' }] })).toEqual([]);
    expect(by({ ...fixedPass2, converged: false, review_binding: { ...fixedPass2.review_binding, state: 'incomplete' } })).toEqual([]);
    expect(by({ ...fixedPass2, range_base: headOf(fixed.f) })).toEqual([]);
    expect(by({ ...fixedPass2, scope: 'scoped' })).toEqual([]);
    // Value: protects=a repeat round that read only its range never closes a trailerless blocker outside it (pass-2 voices on #4875);
    //   fails_when=a clean range review closes it; seam=clearByReview
    expect(by({ ...fixedPass2, range_base: fixed.f.git('rev-parse', 'HEAD~1').stdout.trim() })).toEqual([]);
    const reused = { skill: 'review', via: 'ship', timestamp: '2026-01-01T00:00:00Z', commit_full: fixed.f.git('rev-parse', 'HEAD~1').stdout.trim(), findings: [{ ...blocker, fingerprint: 'src/y.ts:1:outside-voice' }] };
    expect(by(fixedPass2, [{ id: ID, fingerprint: FP }], [reused, ...fixedRows.filter(r => r !== fixedPass2)])).toHaveLength(1);
    const sec = fixedRows.filter(r => r !== fixedPass2).map(r => r.skill === 'adversarial-review' ? { ...r, findings: [{ ...blocker, fingerprint: 'src/x.ts:1:security', ledger_id: undefined }] } : r);
    expect(by(fixedPass2, ['src/x.ts:1:security'], sec)).toEqual([]);
    const pathless = fixedRows.filter(r => r !== fixedPass2).map(r => r.skill === 'adversarial-review' ? { ...r, findings: [{ ...blocker, fingerprint: 'p1/outside-voice#1' }] } : r);
    expect(by(fixedPass2, [ID], pathless)).toEqual([]);
    void pass2;
  });
  // Value: protects=a commit only closes a trailerless blocker when git shows its line changed or its file deleted; a binary file or
  //   a git failure proves nothing (p3/specialist-batched#1 on #4875); fails_when=a byte edit to a binary file, read as "line
  //   changed" because the diff could not be mapped, closes the blocker; seam=clearByReview and traceFinding
  test('fails closed: a binary file edit proves nothing, a deleted file counts as changed', () => {
    const bin = { ...blocker, fingerprint: 'bin.dat:1:outside-voice' };
    const g = raised({ 'bin.dat': 'a\0b\n' }, bin);
    g.f.write({ 'bin.dat': 'a\0c\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'touch the binary file');
    logRow(g, 'review', { pass: 2, ...CLEAN });
    expect(clearByReview(g.f.work, { head: headOf(g.f), baseRef: 'origin/main', rows: rowsOf(g), open: [{ id: ID, fingerprint: 'bin.dat:1:outside-voice' }] })).toEqual([]);
    const before = headOf(g.f);
    g.f.git('rm', '-q', 'src/x.ts'); g.f.git('commit', '-qm', 'delete the file');
    expect(traceFinding(g.f.work, FP, before, headOf(g.f))).toBe('changed');
    expect(traceFinding(g.f.work, FP, before, 'not-a-commit')).toBeNull();
  });

  // Value: protects=prior-head ledger-identified security blockers fixed on a descendant commit and verified blocking=0 by a
  //   completed whole-PR review clear via clearByReview without leaking raw path:line:security into public PR bodies, while
  //   clearByTrailer still rejects security blockers, strict opaque reader IDs reject file paths, derived --findings rows
  //   verify real files fail-closed, and short-commit / descendant / post-review stop controls stay fail-closed;
  //   fails_when=gstack-ship-receipt write or checkReviewSummary refuses a cleanly verified fixed security finding, OR any
  //   bypass clears an unverified/unfixed/non-opaque/post-review-stopped blocker;
  //   seam=clearByTrailer, clearByReview, checkReviewSummary, and gstack-ship-receipt write
  test('security blockers: clearByReview clears ledger-identified security findings after line fix + clean whole-PR review while clearByTrailer and fail-closed controls reject', () => {
    const secId = 'p2/red-team#1';
    const secFp = 'src/x.ts:1:security';
    const secBlocker = {
      fingerprint: secFp,
      category: 'security',
      specialist: 'red-team',
      severity: 'CRITICAL',
      action: 'open',
      blocking: true,
      ledger_id: secId,
      raised_by: 'red-team',
    };
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, secBlocker);
    const raiseHead = headOf(g.f);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix security blocker', '--trailer', 'Review-Finding: ' + secId + ' reader=red-team');
    const fixHead = headOf(g.f);
    expect(summaryThenWrite(g).w.status).toBe(3);

    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    logRow(g, 'adversarial-review', { status: 'clean', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, findings: [] });
    const rows = rowsOf(g);
    const open = [{ id: secId, fingerprint: secFp }];

    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows, open })).toEqual([]);
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows, open })).toEqual([
      { id: secId, commit: fixHead, review: fixHead },
    ]);

    const { loop, w } = summaryThenWrite(g);
    expect(loop.open).toEqual(open);
    expect(w.status, w.stderr).toBe(0);
    expect(w.stderr).toContain('REVIEW_CLEAR: ' + secId);
    const bodyText = fs.readFileSync(g.body, 'utf8');
    expect(securityFingerprints(bodyText)).toEqual([]);
    expect(extractReceipt(bodyText).receipt?.cleared_by_review).toEqual([
      { id: secId, commit: fixHead, review: fixHead },
    ]);
    expect(extractReceipt(bodyText).receipt?.cleared_by_trailer).toBeUndefined();

    const pass2 = rows.filter(r => r.skill === 'review').at(-1)!;
    const baseRows = rows.filter(r => r !== pass2 && !(r.skill === 'adversarial-review' && r.commit_full === fixHead));
    const checkWith = (extraRows: Record<string, unknown>[], checkOpen: any[] = open, targetHead = fixHead) =>
      clearByReview(g.f.work, { head: targetHead, baseRef: 'origin/main', rows: [...baseRows, ...extraRows], open: checkOpen });

    expect(checkWith([{ ...pass2, status: 'PASSED' }])).toHaveLength(1);
    expect(checkWith([
      pass2,
      {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: fixHead, tree: pass2.tree,
        completed: true, timestamp: new Date(Date.now() + 500).toISOString(),
        findings: [
          { fingerprint: 'src/x.ts:1:style', severity: 'INFORMATIONAL', blocking: false, action: 'noted' },
          { fingerprint: 'src/x.ts:1:minor', severity: 'CRITICAL', blocking: true, action: 'fixed' },
        ],
      },
    ])).toHaveLength(1);
    expect(checkWith([
      pass2,
      {
        skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
        completed: true, findings_open: 0, timestamp: new Date(Date.now() + 500).toISOString(),
        findings: [
          { fingerprint: 'src/x.ts:1:derived-fixed', severity: 'CRITICAL', blocking: true, disposition: 'fixed' },
          { fingerprint: 'src/x.ts:1:derived-resolved', severity: 'CRITICAL', blocking: true, status: 'resolved' },
        ],
      },
    ])).toEqual([]);

    expect(checkWith([{ ...pass2, status: 'stopped' }])).toEqual([]);
    expect(checkWith([{ ...pass2, status: 'ISSUES_FOUND' }])).toEqual([]);
    expect(checkWith([{ ...pass2, status: 'unavailable' }])).toEqual([]);
    expect(checkWith([{ ...pass2, issues_found: 1 }])).toEqual([]);
    expect(checkWith([{ ...pass2, critical: 1 }])).toEqual([]);
    expect(checkWith([{ ...pass2, findings_unread: 'findings file unreadable' }])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
        completed: true, findings_unread: 'sibling findings file unreadable', timestamp: new Date(Date.now() + 500).toISOString(),
      },
    ])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: fixHead, tree: pass2.tree,
        completed: true, timestamp: new Date(Date.now() + 500).toISOString(),
        findings: [{ fingerprint: 'src/x.ts:1:unruled-def', severity: 'CRITICAL', blocking: true, action: 'deferred' }],
      },
    ])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: fixHead, tree: pass2.tree,
        completed: true, timestamp: new Date(Date.now() + 500).toISOString(),
        findings: [{ fingerprint: 'src/x.ts:1:unruled-note', severity: 'CRITICAL', action: 'noted' }],
      },
    ])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: fixHead, tree: pass2.tree,
        completed: true, timestamp: new Date(Date.now() + 500).toISOString(),
        findings: [{ fingerprint: 'src/x.ts:1:crit-no-block', severity: 'CRITICAL', blocking: false, action: 'deferred' }],
      },
    ])).toEqual([]);
    expect(checkWith([{ ...pass2, range_base: raiseHead }])).toEqual([]);
    expect(checkWith([{ ...pass2, scope: 'scoped' }])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'adversarial-review', via: 'ship', timestamp: new Date(Date.now() + 500).toISOString(),
        commit_full: fixHead, tree: pass2.tree, status: 'issues_found', completed: true,
        findings: [{ fingerprint: 'src/x.ts:1:other', severity: 'CRITICAL', action: 'open', blocking: true }],
      },
    ])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'codex-review', via: 'ship', timestamp: new Date(Date.now() + 500).toISOString(),
        commit_full: fixHead, tree: pass2.tree, status: 'issues_found', findings_open: 1, completed: true, findings: [],
      },
    ])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: fixHead,
        tree: '', review_binding: { end_wtree: pass2.tree }, findings: [], timestamp: new Date(Date.now() + 1000).toISOString(),
      },
    ])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead,
        tree: pass2.tree, findings: [{ fingerprint: 'src/x.ts:2:edge', action: 'open' }], timestamp: new Date(Date.now() + 1000).toISOString(),
      },
    ])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'codex-review', via: 'ship', status: 'completed', commit: fixHead.slice(0, 7),
        findings: 2, findings_fixed: 1, timestamp: new Date(Date.now() + 1000).toISOString(),
      },
    ])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'codex-review', via: 'ship', status: 'issues_found', findings_open: 1,
        timestamp: new Date(Date.now() + 1500).toISOString(),
      },
    ])).toEqual([]);
    expect(checkWith([
      pass2,
      {
        ...pass2, status: 'issues_found', converged: false, findings_open: 1,
        findings: [{ fingerprint: 'src/x.ts:2:bug', severity: 'CRITICAL', action: 'open' }],
        timestamp: new Date(Date.now() + 2000).toISOString(),
      },
    ])).toEqual([]);
    const gateRows = baseRows.map(r => r.skill === 'adversarial-review'
      ? { ...r, findings: [{ ...secBlocker, gate: 'RH-1' }] }
      : r);
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...gateRows, pass2], open })).toEqual([]);

    const bareRows = baseRows.map(r => r.skill === 'adversarial-review'
      ? { ...r, findings: [{ ...secBlocker, ledger_id: undefined }] }
      : r);
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...bareRows, pass2], open: [secFp] })).toEqual([]);
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...bareRows, pass2], open: [{ id: 'p2/red-team#1', fingerprint: secFp }] })).toEqual([]);
    for (const badId of [
      'src/auth/token.ts',
      'p2/src/auth/token.ts',
      'auth.ts',
      'auth.ts/red-team#1',
      'p2/red-team/token.ts#1',
      'p2/red-team#0',
      'p0/red-team#1',
      'src/x.ts:1:leak',
      'security/xss#1',
      'security/src/auth.ts#1',
      'p1/security/token#1',
    ]) {
      const badIdRows = baseRows.map(r => r.skill === 'adversarial-review'
        ? { ...r, findings: [{ ...secBlocker, ledger_id: badId }] }
        : r);
      expect(
        clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...badIdRows, pass2], open: [{ id: badId, fingerprint: secFp }] }),
        'rejected non-opaque id: ' + badId,
      ).toEqual([]);
    }
    for (const goodId of [
      'p1/specialist/security#1',
      'p1-voices/outside-voice/astra-read-only#1',
      'p1/specialist-batched#1/2#1',
      'fc2/fix-check#1',
      'sf-0123456789ab',
    ]) {
      const goodIdRows = baseRows.map(r => r.skill === 'adversarial-review'
        ? { ...r, findings: [{ ...secBlocker, ledger_id: goodId }] }
        : r);
      expect(
        clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...goodIdRows, pass2], open: [{ id: goodId, fingerprint: secFp }] }),
        'accepted opaque id: ' + goodId,
      ).toEqual([{ id: goodId, commit: fixHead, review: fixHead }]);
    }
    const sqliFp = 'src/x.ts:1:sqli';
    const sqliRows = baseRows.map(r => r.skill === 'adversarial-review'
      ? { ...r, findings: [{ ...secBlocker, fingerprint: sqliFp, category: 'security', ledger_id: undefined }] }
      : r);
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...sqliRows, pass2], open: [sqliFp] })).toEqual([]);

    const cleanDerivedFile = path.join(g.f.root, 'clean-derived.jsonl');
    const cleanVoiceFile = path.join(g.f.root, 'clean-voice.jsonl');
    fs.writeFileSync(cleanDerivedFile, [
      JSON.stringify({ fingerprint: 'src/x.ts:1:style', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }),
      JSON.stringify({ fingerprint: 'src/x.ts:1:fixed-crit', severity: 'CRITICAL', blocking: true, disposition: 'fixed' }),
    ].join('\n') + '\n');
    fs.writeFileSync(cleanVoiceFile, [
      JSON.stringify({ fingerprint: 'src/x.ts:1:voice-fixed', severity: 'CRITICAL', blocking: true, disposition: 'fixed' }),
      JSON.stringify({ fingerprint: 'src/x.ts:1:voice-info', severity: 'INFORMATIONAL', blocking: false, disposition: 'deferred' }),
    ].join('\n') + '\n');
    const derivedCleanPass2 = {
      ...pass2, status: 'clean', status_source: 'derived', findings_file: cleanDerivedFile,
      unresolved: 0, issues_found: 2, critical_gaps: 0, findings_total: 2, findings_open: 0, findings_resolved: 2, findings: undefined,
    };
    const derivedCleanVoice = {
      skill: 'adversarial-review', via: 'ship', status: 'clean', status_source: 'derived', findings_file: cleanVoiceFile,
      unresolved: 0, issues_found: 2, critical_gaps: 0, findings_total: 2, findings_open: 0, findings_resolved: 2,
      commit_full: fixHead, tree: pass2.tree, completed: true, timestamp: new Date(Date.now() + 1000).toISOString(),
    };
    expect(checkWith([derivedCleanPass2, derivedCleanVoice])).toHaveLength(1);

    const nonSecId = 'p1/specialist-batched#1';
    const nonSecFp = 'src/x.ts:1:bug';
    const gTrailer = raised({ 'src/x.ts': 'export const x = 2;\n' }, {
      fingerprint: nonSecFp, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: nonSecId, raised_by: 'specialist-batched',
    });
    gTrailer.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    gTrailer.f.git('add', '-A');
    gTrailer.f.git('commit', '-qm', 'fix bug with trailer', '--trailer', 'Review-Finding: ' + nonSecId + ' reader=specialist');
    const trailerHead = headOf(gTrailer.f);
    logRow(gTrailer, 'review', { pass: 2, range_base: null, ...CLEAN });
    const trailerRows = rowsOf(gTrailer);
    const trailerPass2 = trailerRows.filter(r => r.skill === 'review').at(-1)!;
    const trailerBase = trailerRows.filter(r => r !== trailerPass2);
    const trailerDerivedPass2 = {
      ...trailerPass2, status: 'clean', status_source: 'derived', findings_file: cleanDerivedFile,
      unresolved: 0, issues_found: 2, critical_gaps: 0, findings_total: 2, findings_open: 0, findings_resolved: 2, findings: undefined,
    };
    const trailerDerivedVoice = { ...derivedCleanVoice, commit_full: trailerHead, tree: trailerPass2.tree };
    expect(clearByTrailer(gTrailer.f.work, {
      head: trailerHead, baseRef: 'origin/main',
      rows: [...trailerBase, trailerDerivedPass2, trailerDerivedVoice],
      open: [{ id: nonSecId, fingerprint: nonSecFp }],
    })).toEqual([{ id: nonSecId, commit: trailerHead, review: trailerHead }]);

    for (const badDisp of ['deferred', 'rejected', 'accepted', 'partially_accepted']) {
      const badFile = path.join(g.f.root, 'derived-' + badDisp + '.jsonl');
      fs.writeFileSync(badFile, JSON.stringify({
        fingerprint: 'src/x.ts:1:unfixed', severity: 'CRITICAL', blocking: true, disposition: badDisp,
      }) + '\n');
      const forgedPass2 = {
        ...pass2, status: 'clean', status_source: 'derived', findings_file: badFile,
        unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1, findings: undefined,
      };
      const forgedVoice = {
        skill: 'adversarial-review', via: 'ship', status: 'clean', status_source: 'derived', findings_file: badFile,
        unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
        commit_full: fixHead, tree: pass2.tree, completed: true, timestamp: new Date(Date.now() + 1000).toISOString(),
      };
      expect(checkWith([forgedPass2]), 'review derived ' + badDisp).toEqual([]);
      expect(checkWith([pass2, forgedVoice]), 'voice derived ' + badDisp).toEqual([]);
      expect(clearByTrailer(gTrailer.f.work, {
        head: trailerHead, baseRef: 'origin/main',
        rows: [...trailerBase, { ...trailerPass2, status: 'clean', status_source: 'derived', findings_file: badFile, unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1, findings: undefined }],
        open: [{ id: nonSecId, fingerprint: nonSecFp }],
      }), 'trailer derived ' + badDisp).toEqual([]);
    }
    const missingFile = path.join(g.f.root, 'does-not-exist.jsonl');
    expect(checkWith([{ ...derivedCleanPass2, findings_file: missingFile }])).toEqual([]);
    expect(checkWith([pass2, { ...derivedCleanVoice, findings_file: missingFile }])).toEqual([]);
    const malformedFile = path.join(g.f.root, 'malformed.jsonl');
    fs.writeFileSync(malformedFile, '{not json\n');
    expect(checkWith([{ ...derivedCleanPass2, findings_file: malformedFile }])).toEqual([]);
    expect(checkWith([{ ...derivedCleanPass2, issues_found: 1, findings_total: 1, findings_resolved: 1 }])).toEqual([]);

    const withStateEnv = <T>(state: string, fn: () => T): T => {
      const saved = { GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
      try {
        process.env.GSTACK_STATE_ROOT = state;
        process.env.GSTACK_HOME = state;
        return fn();
      } finally {
        if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
        if (saved.GSTACK_HOME === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.GSTACK_HOME;
      }
    };
    expect(withStateEnv(g.f.state, () => checkReviewSummary(g.f.work, ['--base', 'main', '--since', g.since, '--no-ledger']))).toBeUndefined();

    const envWithState = { ...process.env, GSTACK_STATE_ROOT: g.f.state, GSTACK_HOME: g.f.state, GSTACK_APPROVALS_MIRROR: '0' };
    const stopRes = recordBranchStop(g.f.work, envWithState, {
      run: 'post-clean-stop', head: fixHead, tree: pass2.tree, passes: 2,
      unresolvedBlockers: [secFp], reason: 'PR_ROUND_CAP',
    });
    expect(stopRes.ok).toBe(true);
    expect(withStateEnv(g.f.state, () => checkReviewSummary(g.f.work, ['--base', 'main', '--since', g.since, '--no-ledger']))).toContain('REVIEW_UNRECORDED_BLOCKERS');
    const roundsLoc = branchRoundsPath(g.f.work, envWithState);
    if (fs.existsSync(roundsLoc.file)) fs.rmSync(roundsLoc.file, { force: true });

    g.f.write({ 'src/y.ts': 'export const y = 2;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'descendant commit after clean review');
    const descHead = headOf(g.f);
    const descTree = g.f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    expect(checkWith([pass2], open, descHead)).toHaveLength(1);
    expect(checkWith([
      pass2,
      {
        skill: 'review', via: 'ship', pass: 3, status: 'issues_found', commit_full: descHead, tree: descTree,
        completed: true, converged: false, timestamp: new Date(Date.now() + 2000).toISOString(),
        findings: [{ fingerprint: 'src/y.ts:1:later-bug', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ], open, descHead)).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'review-fix-check', via: 'ship', status: 'issues_open', commit_full: descHead, tree: descTree,
        completed: true, findings_open: 1, timestamp: new Date(Date.now() + 2000).toISOString(), findings: [],
      },
    ], open, descHead)).toEqual([]);
    expect(checkWith([
      pass2,
      {
        skill: 'codex-review', via: 'ship', status: 'completed', commit: descHead.slice(0, 7),
        findings: 1, findings_fixed: 0, timestamp: new Date(Date.now() + 2000).toISOString(),
      },
    ], open, descHead)).toEqual([]);

    const gOther = raised({ 'src/x.ts': lines(30) }, { ...secBlocker, fingerprint: 'src/x.ts:5:security' });
    gOther.f.write({ 'src/x.ts': lines(30).replace('export const v20 = 20;', 'export const v20 = 2000;') });
    gOther.f.git('add', '-A');
    gOther.f.git('commit', '-qm', 'edit unrelated line');
    logRow(gOther, 'review', { pass: 2, range_base: null, ...CLEAN });
    expect(clearByReview(gOther.f.work, {
      head: headOf(gOther.f), baseRef: 'origin/main', rows: rowsOf(gOther),
      open: [{ id: secId, fingerprint: 'src/x.ts:5:security' }],
    })).toEqual([]);
    expect(withStateEnv(gOther.f.state, () => checkReviewSummary(gOther.f.work, ['--base', 'main', '--since', gOther.since, '--no-ledger']))).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('gate findings, advisory+blocking, raised_by security, revert bounce/post-review edit, amended headTree, and borrowed findings_from controls', () => {
    const secFp = 'src/x.ts:1:security';
    const secId = 'p1/red-team#1';
    const secBlocker = {
      fingerprint: secFp, severity: 'CRITICAL', action: 'open', blocking: true,
      ledger_id: secId, raised_by: 'red-team',
    };
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, secBlocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix security line');
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const pass2 = rows.filter(r => r.skill === 'review').at(-1)!;
    const baseRows = rows.filter(r => r !== pass2);
    const open = [{ id: secId, fingerprint: secFp }];
    const checkWith = (extraRows: Record<string, unknown>[], targetHead = fixHead, checkOpen: any[] = open) =>
      clearByReview(g.f.work, { head: targetHead, baseRef: 'origin/main', rows: [...baseRows, ...extraRows], open: checkOpen });

    // 1. Gate findings fail closed on unattended/boolean/gate_id-only restored; interactive string gate restored and verified owner kept pass.
    const gateIdDerivedFile = path.join(g.f.root, 'gate-id-derived.jsonl');
    fs.writeFileSync(gateIdDerivedFile, JSON.stringify({
      fingerprint: 'src/x.ts:1:gate', gate_id: 'G-1', severity: 'CRITICAL', blocking: true, action: 'kept', disposition: 'accepted',
    }) + '\n');
    expect(checkWith([{
      ...pass2, status: 'clean', status_source: 'derived', findings_file: gateIdDerivedFile,
      unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1, findings: undefined,
    }])).toEqual([]);
    const boolGateDerivedFile = path.join(g.f.root, 'bool-gate-derived.jsonl');
    fs.writeFileSync(boolGateDerivedFile, JSON.stringify({
      fingerprint: 'src/x.ts:1:gate', gate: true, severity: 'CRITICAL', blocking: true, action: 'fixed',
    }) + '\n');
    expect(checkWith([{
      ...pass2, status: 'clean', status_source: 'derived', findings_file: boolGateDerivedFile,
      unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1, findings: undefined,
    }])).toEqual([]);
    for (const forgedGate of [
      { fingerprint: 'src/x.ts:1:g', gate_id: 'G-1', severity: 'CRITICAL', action: 'kept', disposition: 'accepted' },
      { fingerprint: 'src/x.ts:1:g', gate: 'RH-1', severity: 'CRITICAL', action: 'fixed' },
      { fingerprint: 'src/x.ts:1:g', gate_id: 'G-1', severity: 'CRITICAL', disposition: 'resolved' },
      { fingerprint: 'src/x.ts:1:g', gate: 'RH-1', severity: 'CRITICAL', action: 'restored' },
      { fingerprint: 'src/x.ts:1:g', gate: 'RH-1', severity: 'CRITICAL', action: 'restored', actor: 'unattended' },
      { fingerprint: 'src/x.ts:1:g', gate: 'RH-1', severity: 'CRITICAL', action: 'restored', actor: 'spawned' },
      { fingerprint: 'src/x.ts:1:g', gate_id: 'G-1', severity: 'CRITICAL', action: 'restored', actor: 'interactive' },
      { fingerprint: 'src/x.ts:1:g', gate: true, severity: 'CRITICAL', action: 'restored', actor: 'interactive' },
    ]) {
      expect(checkWith([pass2, {
        skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
        completed: true, timestamp: new Date(Date.now() + 500).toISOString(), findings: [forgedGate],
      }]), 'forged gate ' + JSON.stringify(forgedGate)).toEqual([]);
    }
    // Forged gate_dispositions on raw row with no approval store record must fail closed, while interactive restored clears.
    expect(checkWith([pass2, {
      skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
      completed: true, timestamp: new Date(Date.now() + 500).toISOString(),
      gate_dispositions: ['appr-42'],
      findings: [
        { fingerprint: 'src/x.ts:1:g1', gate: 'RH-1', gate_id: 'G-1', severity: 'CRITICAL', action: 'kept', disposition: 'appr-42' },
      ],
    }])).toEqual([]);
    expect(checkWith([pass2, {
      skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
      completed: true, timestamp: new Date(Date.now() + 500).toISOString(),
      findings: [
        { fingerprint: 'src/x.ts:1:g2', gate: 'RH-1', severity: 'CRITICAL', action: 'restored', actor: 'interactive' },
      ],
    }])).toHaveLength(1);
    const gateIdRaisedRows = baseRows.map(r => r.skill === 'adversarial-review'
      ? { ...r, findings: [{ ...secBlocker, gate_id: 'G-9' }] }
      : r);
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...gateIdRaisedRows, pass2], open })).toEqual([]);

    // 2. blocking:true overrides advisory:true on non-CRITICAL findings (both derived and inline).
    const advBlockFile = path.join(g.f.root, 'adv-block.jsonl');
    fs.writeFileSync(advBlockFile, JSON.stringify({
      fingerprint: 'src/x.ts:1:hi', severity: 'HIGH', blocking: true, advisory: true, disposition: 'deferred',
    }) + '\n');
    expect(checkWith([{
      ...pass2, status: 'clean', status_source: 'derived', findings_file: advBlockFile,
      unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1, findings: undefined,
    }])).toEqual([]);
    expect(checkWith([pass2, {
      skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
      completed: true, timestamp: new Date(Date.now() + 500).toISOString(),
      findings: [{ fingerprint: 'src/x.ts:1:hi', severity: 'HIGH', blocking: true, advisory: true }],
    }])).toEqual([]);
    expect(checkWith([pass2, {
      skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
      completed: true, timestamp: new Date(Date.now() + 500).toISOString(),
      findings: [{ fingerprint: 'src/x.ts:1:adv', severity: 'HIGH', advisory: true, disposition: 'deferred' }],
    }])).toHaveLength(1);

    // 3. raised_by security/red-team with non-literal suffix & slice suffixes reject clearByTrailer and raw-id clearByReview.
    const gInj = raised({ 'src/x.ts': 'export const x = 2;\n' }, {
      fingerprint: 'src/x.ts:1:injection', severity: 'CRITICAL', action: 'open', blocking: true,
      raised_by: 'security', ledger_id: 'p1/specialist-batched/security#1',
    });
    gInj.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    gInj.f.git('add', '-A');
    gInj.f.git('commit', '-qm', 'fix injection', '--trailer', 'Review-Finding: p1/specialist-batched/security#1 reader=security');
    const injHead = headOf(gInj.f);
    logRow(gInj, 'review', { pass: 2, range_base: null, ...CLEAN });
    const injRows = rowsOf(gInj);
    expect(clearByTrailer(gInj.f.work, {
      head: injHead, baseRef: 'origin/main', rows: injRows,
      open: [{ id: 'p1/specialist-batched/security#1', fingerprint: 'src/x.ts:1:injection' }],
    })).toEqual([]);
    const injNoIdRows = injRows.map(r => r.skill === 'adversarial-review'
      ? { ...r, findings: [{ fingerprint: 'src/x.ts:1:injection', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'security' }] }
      : r);
    expect(clearByReview(gInj.f.work, {
      head: injHead, baseRef: 'origin/main', rows: injNoIdRows, open: ['src/x.ts:1:injection'],
    })).toEqual([]);
    expect(clearByReview(gInj.f.work, {
      head: injHead, baseRef: 'origin/main', rows: injRows,
      open: [{ id: 'p1/specialist-batched/security#1', fingerprint: 'src/x.ts:1:injection' }],
    })).toEqual([{ id: 'p1/specialist-batched/security#1', commit: injHead, review: injHead }]);
    const gAuthPath = raised({ 'src/auth/helper.ts': 'export const a = 1;\n' }, {
      fingerprint: 'src/auth/helper.ts:1:correctness', severity: 'CRITICAL', action: 'open', blocking: true,
      raised_by: 'testing', ledger_id: 'p1/specialist-batched#1',
    });
    gAuthPath.f.write({ 'src/auth/helper.ts': 'export const a = 2;\n' });
    gAuthPath.f.git('add', '-A');
    gAuthPath.f.git('commit', '-qm', 'fix helper', '--trailer', 'Review-Finding: p1/specialist-batched#1 reader=specialist');
    logRow(gAuthPath, 'review', { pass: 2, range_base: null, ...CLEAN });
    expect(clearByTrailer(gAuthPath.f.work, {
      head: headOf(gAuthPath.f), baseRef: 'origin/main', rows: rowsOf(gAuthPath),
      open: [{ id: 'p1/specialist-batched#1', fingerprint: 'src/auth/helper.ts:1:correctness' }],
    })).toEqual([{ id: 'p1/specialist-batched#1', commit: headOf(gAuthPath.f), review: headOf(gAuthPath.f) }]);

    // 4. Post-review file revert fails closed in BOTH clearByReview and clearByTrailer; pre-review revert bounce fails closed.
    const gRev = raised({ 'src/x.ts': 'export const x = 2;\n' }, secBlocker);
    gRev.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    gRev.f.git('add', '-A');
    gRev.f.git('commit', '-qm', 'fix x');
    logRow(gRev, 'review', { pass: 2, range_base: null, ...CLEAN });
    gRev.f.write({ 'src/x.ts': 'export const x = 2;\n' });
    gRev.f.git('add', '-A');
    gRev.f.git('commit', '-qm', 'unreviewed revert');
    expect(clearByReview(gRev.f.work, { head: headOf(gRev.f), baseRef: 'origin/main', rows: rowsOf(gRev), open })).toEqual([]);
    gAuthPath.f.write({ 'src/auth/helper.ts': 'export const a = 1;\n' });
    gAuthPath.f.git('add', '-A');
    gAuthPath.f.git('commit', '-qm', 'unreviewed revert after trailer clean review');
    expect(clearByTrailer(gAuthPath.f.work, {
      head: headOf(gAuthPath.f), baseRef: 'origin/main', rows: rowsOf(gAuthPath),
      open: [{ id: 'p1/specialist-batched#1', fingerprint: 'src/auth/helper.ts:1:correctness' }],
    })).toEqual([]);
    const gBounce = raised({ 'src/x.ts': 'export const x = 2;\n' }, secBlocker);
    gBounce.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    gBounce.f.git('add', '-A');
    gBounce.f.git('commit', '-qm', 'temp edit');
    gBounce.f.write({ 'src/x.ts': 'export const x = 2;\n' });
    gBounce.f.git('add', '-A');
    gBounce.f.git('commit', '-qm', 'revert to vuln before clean review');
    logRow(gBounce, 'review', { pass: 2, range_base: null, ...CLEAN });
    expect(clearByReview(gBounce.f.work, { head: headOf(gBounce.f), baseRef: 'origin/main', rows: rowsOf(gBounce), open })).toEqual([]);

    // 5. Commit-less later open row on intermediate tree T3 & amended headTree block.
    g.f.write({ 'src/z.ts': 'export const z = 1;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'intermediate h3');
    const t3 = g.f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    g.f.write({ 'src/z.ts': 'export const z = 2;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'later h4');
    const h4 = headOf(g.f);
    expect(checkWith([pass2, {
      skill: 'adversarial-review', via: 'ship', status: 'issues_found', tree: t3, findings_open: 1,
      timestamp: new Date(Date.now() + 2000).toISOString(),
    }], h4)).toEqual([]);
    const t4 = g.f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    g.f.git('commit', '--amend', '-qm', 'amended h4 same tree');
    const h4Amended = headOf(g.f);
    expect(h4Amended).not.toBe(h4);
    expect(checkWith([pass2, {
      skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: h4, tree: t4, findings_open: 1,
      timestamp: new Date(Date.now() + 2000).toISOString(),
    }], h4Amended)).toEqual([]);

    // 6. Borrowed findings_from from withCollectedFindings fails closed on BOTH issues_found and completed/issues_found>0 rows.
    const gBorrow = raised({ 'src/x.ts': 'export const x = 2;\n' }, secBlocker);
    gBorrow.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    gBorrow.f.git('add', '-A');
    gBorrow.f.git('commit', '-qm', 'fix x for borrow test');
    const borrowHead = headOf(gBorrow.f);
    logRow(gBorrow, 'review', {
      pass: 2, range_base: null, status: 'issues_found', issues_found: 1, critical: 0,
      completed: true, converged: true, review_scope: 'frozen',
      findings: [{ fingerprint: 'src/x.ts:1:style', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
    });
    logRow(gBorrow, 'adversarial-review', {
      pass: 2, status: 'issues_found', completed: true, findings: [],
    });
    const borrowRows = rowsOf(gBorrow);
    const borrowedVoice = borrowRows.find(r => r.skill === 'adversarial-review' && r.commit_full === borrowHead);
    expect(typeof borrowedVoice?.findings_from).toBe('string');
    expect(clearByReview(gBorrow.f.work, { head: borrowHead, baseRef: 'origin/main', rows: borrowRows, open })).toEqual([]);
    const borrowPass2 = borrowRows.find(r => r.skill === 'review' && r.commit_full === borrowHead)!;
    const cleanBorrowPass2 = { ...borrowPass2, status: 'clean', issues_found: 0, findings: [] };
    const edgeBorrowed = {
      skill: 'edge-case-audit', via: 'ship', pass: 2, status: 'completed', issues_found: 1, critical: 0,
      commit_full: borrowHead, tree: borrowPass2.tree, completed: true, timestamp: new Date(Date.now() + 500).toISOString(),
      findings: [{ fingerprint: 'src/x.ts:1:style', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
      findings_from: 'the pass 2 review row',
    };
    const edgeBorrowedCrit = {
      ...edgeBorrowed, issues_found: 1, critical: 1,
      findings: [{ fingerprint: 'src/x.ts:1:minor', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    };
    const borrowBase = borrowRows.filter(r => r !== borrowPass2 && r !== borrowedVoice);
    expect(clearByReview(gBorrow.f.work, { head: borrowHead, baseRef: 'origin/main', rows: [...borrowBase, cleanBorrowPass2, edgeBorrowed], open })).toEqual([]);
    expect(clearByReview(gBorrow.f.work, { head: borrowHead, baseRef: 'origin/main', rows: [...borrowBase, cleanBorrowPass2, edgeBorrowedCrit], open })).toEqual([]);
  });

  // Value: protects=legitimate Step 11 review-late-defer outside-diff deferrals under frozen review_scope stay allowed in both
  //   clearByTrailer and clearByReview while in-diff/spoofed/non-frozen/gate/open/empty late-defer rows fail closed, and all
  //   security ledger IDs, trailer reader roles, post-raise trailer ordering, bare-ID/cause/diff-tree path checks, subdirectory cwd,
  //   colliding ledger_id open rows, and date-only timestamps without review_binding.started_at stay fail-closed;
  //   fails_when=valid outside late-defer breaks clearing OR any security/trailer/path/cwd/collision/timestamp bypass succeeds;
  //   seam=clearByTrailer, clearByReview, and lib/review-outside-defer.ts
  test('outside-defer late-defer, standalone security IDs, trailer post-raise & path checks, subdirectory cwd, collisions, and date-only timestamps', () => {
    // 1. Legitimate Step 11 review-late-defer (untouched base file under frozen review_scope) clears in BOTH clearByReview and clearByTrailer.
    const fOut = shipFixture(
      { 'src/x.ts': 'export const x = 1;\n', 'src/untouched.ts': 'export const keep = 1;\n' },
      { 'src/x.ts': 'export const x = 2;\n' },
    );
    fxs.push(fOut);
    const runOut = (bin: string, args: string[]) => fOut.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
    const gOut = { f: fOut, run: runOut, body: path.join(fOut.root, 'body.md'), since: new Date(Date.now() - 1000).toISOString(), fixRun: 'r1' } as LoggedRun;
    const secId = 'p1/red-team#1', secFp = 'src/x.ts:1:security';
    const bugId = 'p1/specialist-batched#1', bugFp = 'src/x.ts:1:bug';
    logRow(gOut, 'review', { pass: 1, ...CLEAN });
    logRow(gOut, 'adversarial-review', {
      status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true,
      findings: [
        { fingerprint: secFp, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: secId, raised_by: 'red-team' },
        { fingerprint: bugFp, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: bugId, raised_by: 'specialist-batched' },
      ],
    });
    fOut.write({ 'src/x.ts': 'export const x = 3;\n' });
    fOut.git('add', '-A');
    fOut.git('commit', '-qm', 'fix both findings', '--trailer', 'Review-Finding: ' + bugId + ' reader=specialist');
    const outFixHead = headOf(fOut);
    logRow(gOut, 'review', { pass: 2, range_base: null, ...CLEAN });
    const outRows = rowsOf(gOut);
    const outPass2 = outRows.filter(r => r.skill === 'review').at(-1)!;
    const validOutsideFinding = {
      path: 'src/untouched.ts', fingerprint: 'src/untouched.ts:1:null-deref',
      severity: 'CRITICAL', blocking: true, locus: 'outside', scope: 'defer', action: 'deferred',
    };
    const validLateDeferRow = {
      skill: 'review-late-defer', via: 'ship', status: 'issues_found', issues_found: 0, critical: 0, informational: 0,
      pass: 2, review_scope: 'frozen', commit_full: outFixHead, tree: outPass2.tree,
      timestamp: new Date(Date.now() + 500).toISOString(),
      findings: [validOutsideFinding],
    };
    expect(clearByReview(fOut.work, {
      head: outFixHead, baseRef: 'origin/main', rows: [...outRows, validLateDeferRow], open: [{ id: secId, fingerprint: secFp }],
    })).toEqual([{ id: secId, commit: outFixHead, review: outFixHead }]);
    expect(clearByTrailer(fOut.work, {
      head: outFixHead, baseRef: 'origin/main', rows: [...outRows, validLateDeferRow], open: [{ id: bugId, fingerprint: bugFp }],
    })).toEqual([{ id: bugId, commit: outFixHead, review: outFixHead }]);

    // Negative controls on review-late-defer: spoofed outside on modified file, locus=diff, missing scope=defer,
    // non-frozen review_scope (row or parent review), gate/gate_id, action=open, and empty findings all fail closed.
    const badLateDefers: Array<[string, Record<string, unknown>, Record<string, unknown>?]> = [
      ['spoofed outside on modified file', { ...validLateDeferRow, findings: [{ ...validOutsideFinding, path: 'src/x.ts', fingerprint: 'src/x.ts:1:spoof' }] }],
      ['locus=diff', { ...validLateDeferRow, findings: [{ ...validOutsideFinding, locus: 'diff' }] }],
      ['missing scope=defer', { ...validLateDeferRow, findings: [{ ...validOutsideFinding, scope: 'fix' }] }],
      ['non-frozen row review_scope', { ...validLateDeferRow, review_scope: 'diff-plus-blocking' }],
      ['non-frozen parent review_scope', { ...validLateDeferRow, review_scope: undefined }, { review_scope: 'all' }],
      ['gate on outside defer', { ...validLateDeferRow, findings: [{ ...validOutsideFinding, gate: 'RH-1' }] }],
      ['gate_id on outside defer', { ...validLateDeferRow, findings: [{ ...validOutsideFinding, gate_id: 'G-1' }] }],
      ['action=open on outside defer', { ...validLateDeferRow, findings: [{ ...validOutsideFinding, action: 'open' }] }],
      ['empty findings on issues_found', { ...validLateDeferRow, findings: [] }],
    ];
    for (const [label, lateRow, pass2Override] of badLateDefers) {
      const testRows = pass2Override
        ? outRows.map(r => (r === outPass2 ? { ...r, ...pass2Override } : r))
        : outRows;
      expect(clearByReview(fOut.work, {
        head: outFixHead, baseRef: 'origin/main', rows: [...testRows, lateRow], open: [{ id: secId, fingerprint: secFp }],
      }), 'clearByReview ' + label).toEqual([]);
      expect(clearByTrailer(fOut.work, {
        head: outFixHead, baseRef: 'origin/main', rows: [...testRows, lateRow], open: [{ id: bugId, fingerprint: bugFp }],
      }), 'clearByTrailer ' + label).toEqual([]);
    }
    // Non-frozen base .gstack/ship-policy.json disables outside-defer exemption even when row says review_scope='frozen'.
    fOut.git('checkout', '-q', 'main');
    fOut.write({ '.gstack/ship-policy.json': JSON.stringify({ review_scope: 'diff-plus-blocking' }) + '\n' });
    fOut.git('add', '.gstack/ship-policy.json');
    fOut.git('commit', '-qm', 'base policy non-frozen');
    fOut.git('push', '-q', 'origin', 'main');
    fOut.git('checkout', '-q', '-');
    expect(clearByReview(fOut.work, {
      head: outFixHead, baseRef: 'origin/main', rows: [...outRows, validLateDeferRow], open: [{ id: secId, fingerprint: secFp }],
    })).toEqual([]);

    // 2. Standalone security ledger IDs (security/xss#1, auth/bypass#1, secret/key#1, p1/red_team#1, sf-hash) + security trailer reader + sliced raised_by.
    const gSecBase = raised({ 'src/x.ts': 'export const x = 2;\n' }, {
      fingerprint: 'src/x.ts:1:check', severity: 'CRITICAL', action: 'open', blocking: true,
      ledger_id: 'p1/specialist-batched#1', raised_by: 'specialist-batched',
    });
    const baseSecHead = headOf(gSecBase.f);
    for (const [secLedgerId, readerRole] of [
      ['security/xss#1', 'specialist'],
      ['auth/bypass#1', 'specialist'],
      ['secret/key#1', 'specialist'],
      ['p1/red_team#1', 'specialist'],
      ['sf-0123456789ab', 'specialist'],
      ['p1/specialist-batched#1', 'red-team'],
      ['p1/specialist-batched#1', 'security'],
      ['p1/specialist-batched#1', 'auth'],
      ['p1/specialist-batched#1', 'secret'],
      ['p1/specialist-batched#1', 'cross-cutting'],
    ] as const) {
      gSecBase.f.git('reset', '--hard', baseSecHead);
      gSecBase.f.write({ 'src/x.ts': 'export const x = ' + JSON.stringify(secLedgerId + readerRole) + ';\n' });
      gSecBase.f.git('add', '-A');
      gSecBase.f.git('commit', '-qm', 'fix', '--trailer', 'Review-Finding: ' + secLedgerId + ' reader=' + readerRole);
      const fixSha = headOf(gSecBase.f);
      const fixTree = gSecBase.f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
      const baseRowsSec = rowsOf(gSecBase).map(r => r.skill === 'adversarial-review'
        ? { ...r, findings: [{ fingerprint: 'src/x.ts:1:check', severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: secLedgerId, raised_by: 'specialist-batched' }] }
        : r);
      const cleanPass = {
        ...outPass2, commit_full: fixSha, tree: fixTree, wtree: fixTree,
        timestamp: new Date(Date.now() + 2000).toISOString(),
        review_binding: { state: 'verified', started_at: new Date(Date.now() + 2000).toISOString(), start_wtree: fixTree, end_wtree: fixTree },
      };
      expect(clearByTrailer(gSecBase.f.work, {
        head: fixSha, baseRef: 'origin/main', rows: [...baseRowsSec, cleanPass],
        open: [{ id: secLedgerId, fingerprint: 'src/x.ts:1:check' }],
      }), 'clearByTrailer rejects ' + secLedgerId + ' reader=' + readerRole).toEqual([]);
    }
    for (const slicedRaiser of ['red-team#1/2', 'specialist/security#1/2']) {
      const gSlice = raised({ 'src/x.ts': 'export const x = 2;\n' }, {
        fingerprint: 'src/x.ts:1:check', severity: 'CRITICAL', action: 'open', blocking: true,
        ledger_id: 'p1/specialist-batched#1', raised_by: slicedRaiser,
      });
      gSlice.f.write({ 'src/x.ts': 'export const x = 3;\n' });
      gSlice.f.git('add', '-A');
      gSlice.f.git('commit', '-qm', 'fix', '--trailer', 'Review-Finding: p1/specialist-batched#1 reader=specialist');
      logRow(gSlice, 'review', { pass: 2, range_base: null, ...CLEAN });
      expect(clearByTrailer(gSlice.f.work, {
        head: headOf(gSlice.f), baseRef: 'origin/main', rows: rowsOf(gSlice),
        open: [{ id: 'p1/specialist-batched#1', fingerprint: 'src/x.ts:1:check' }],
      }), 'clearByTrailer rejects sliced raised_by ' + slicedRaiser).toEqual([]);
      const noIdSliceRows = rowsOf(gSlice).map(r => r.skill === 'adversarial-review'
        ? { ...r, findings: [{ fingerprint: 'src/x.ts:1:check', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: slicedRaiser }] }
        : r);
      expect(clearByReview(gSlice.f.work, {
        head: headOf(gSlice.f), baseRef: 'origin/main', rows: noIdSliceRows, open: ['src/x.ts:1:check'],
      }), 'clearByReview rejects raw id for sliced raised_by ' + slicedRaiser).toEqual([]);
    }

    // 3. clearByTrailer post-raise commit verification & iterating candidate trailers (pre-raise collision skipped, post-raise matched).
    const fPre = shipFixture({ 'src/x.ts': 'export const x = 1;\n' }, { 'src/x.ts': 'export const x = 2;\n' });
    fxs.push(fPre);
    fPre.write({ 'src/x.ts': 'export const x = 20;\n' });
    fPre.git('add', '-A');
    fPre.git('commit', '-qm', 'earlier pre-raise commit', '--trailer', 'Review-Finding: ' + bugId + ' reader=specialist');
    const runPre = (bin: string, args: string[]) => fPre.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
    const gPre = { f: fPre, run: runPre, body: path.join(fPre.root, 'body.md'), since: new Date(Date.now() - 1000).toISOString(), fixRun: 'r1' } as LoggedRun;
    logRow(gPre, 'review', { pass: 1, ...CLEAN });
    logRow(gPre, 'adversarial-review', {
      status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true,
      findings: [{ fingerprint: bugFp, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: bugId, raised_by: 'specialist-batched' }],
    });
    logRow(gPre, 'review', { pass: 2, range_base: null, ...CLEAN });
    // Only pre-raise colliding trailer exists -> MUST NOT clear.
    expect(clearByTrailer(fPre.work, {
      head: headOf(fPre), baseRef: 'origin/main', rows: rowsOf(gPre), open: [{ id: bugId, fingerprint: bugFp }],
    })).toEqual([]);
    // Now add a real post-raise fix commit with the same trailer + clean review -> iterates past pre-raise and clears on post-raise commit!
    fPre.write({ 'src/x.ts': 'export const x = 21;\n' });
    fPre.git('add', '-A');
    fPre.git('commit', '-qm', 'post-raise fix commit', '--trailer', 'Review-Finding: ' + bugId + ' reader=specialist');
    const postFixSha = headOf(fPre);
    logRow(gPre, 'review', { pass: 3, range_base: null, ...CLEAN });
    expect(clearByTrailer(fPre.work, {
      head: postFixSha, baseRef: 'origin/main', rows: rowsOf(gPre), open: [{ id: bugId, fingerprint: bugFp }],
    })).toEqual([{ id: bugId, commit: postFixSha, review: postFixSha }]);
    // Missing commit_full on raising row fails closed in clearByTrailer.
    const noCommitRows = rowsOf(gPre).map(r => r.skill === 'adversarial-review' ? { ...r, commit_full: undefined } : r);
    expect(clearByTrailer(fPre.work, {
      head: postFixSha, baseRef: 'origin/main', rows: noCommitRows, open: [{ id: bugId, fingerprint: bugFp }],
    })).toEqual([]);

    // 4. clearByTrailer path guards: bare string ledger ID, cause.path, diff-tree modified file, and sentinel '?' + empty commit.
    const fPath = shipFixture(
      { 'src/x.ts': 'export const x = 1;\n', 'src/cause.ts': 'export const c = 1;\n', 'src/fix.ts': 'export const k = 1;\n' },
      { 'src/x.ts': 'export const x = 2;\n', 'src/cause.ts': 'export const c = 2;\n', 'src/fix.ts': 'export const k = 2;\n' },
    );
    fxs.push(fPath);
    const runPath = (bin: string, args: string[]) => fPath.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
    const gPath = { f: fPath, run: runPath, body: path.join(fPath.root, 'body.md'), since: new Date(Date.now() - 1000).toISOString(), fixRun: 'r1' } as LoggedRun;
    logRow(gPath, 'review', { pass: 1, ...CLEAN });
    logRow(gPath, 'adversarial-review', {
      status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true,
      findings: [{
        fingerprint: 'src/x.ts:1:outside-voice', path: 'src/x.ts', cause: { path: 'src/cause.ts', line: 1 },
        severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: ID, raised_by: 'outside-voice',
      }],
    });
    fPath.write({ 'src/fix.ts': 'export const k = 3;\n' });
    fPath.git('add', '-A');
    fPath.git('commit', '-qm', 'fix via src/fix.ts', '--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice');
    const pathFixHead = headOf(fPath);
    logRow(gPath, 'review', { pass: 2, range_base: null, ...CLEAN });
    const pathRows = rowsOf(gPath);
    // At review head, bare string ledger ID clears.
    expect(clearByTrailer(fPath.work, { head: pathFixHead, baseRef: 'origin/main', rows: pathRows, open: [ID] })).toEqual([
      { id: ID, commit: pathFixHead, review: pathFixHead },
    ]);
    // Subdirectory cwd succeeds on clean fix!
    expect(clearByTrailer(path.join(fPath.work, 'src'), { head: pathFixHead, baseRef: 'origin/main', rows: pathRows, open: [ID] })).toEqual([
      { id: ID, commit: pathFixHead, review: pathFixHead },
    ]);
    // Post-review edit to src/fix.ts (only discovered via git diff-tree) fails closed, including from subdirectory cwd!
    fPath.write({ 'src/fix.ts': 'export const k = 4;\n' });
    fPath.git('add', '-A');
    fPath.git('commit', '-qm', 'post-review edit to diff-tree file');
    expect(clearByTrailer(fPath.work, { head: headOf(fPath), baseRef: 'origin/main', rows: pathRows, open: [ID] })).toEqual([]);
    expect(clearByTrailer(path.join(fPath.work, 'src'), { head: headOf(fPath), baseRef: 'origin/main', rows: pathRows, open: [ID] })).toEqual([]);
    // Reset to pathFixHead and test post-review edit to src/cause.ts and src/x.ts (bare string ID only!).
    fPath.git('reset', '--hard', pathFixHead);
    fPath.write({ 'src/cause.ts': 'export const c = 9;\n' });
    fPath.git('add', '-A');
    fPath.git('commit', '-qm', 'post-review edit to cause.path');
    expect(clearByTrailer(fPath.work, { head: headOf(fPath), baseRef: 'origin/main', rows: pathRows, open: [ID] })).toEqual([]);
    fPath.git('reset', '--hard', pathFixHead);
    fPath.write({ 'src/x.ts': 'export const x = 9;\n' });
    fPath.git('add', '-A');
    fPath.git('commit', '-qm', 'post-review edit to raised fingerprint path');
    expect(clearByTrailer(fPath.work, { head: headOf(fPath), baseRef: 'origin/main', rows: pathRows, open: [ID] })).toEqual([]);

    // Sentinel '?' + empty fix commit + descendant commit after review (zero real paths resolved) fails closed!
    const fEmpty = shipFixture({ 'src/x.ts': 'export const x = 1;\n' }, { 'src/x.ts': 'export const x = 2;\n' });
    fxs.push(fEmpty);
    const runEmpty = (bin: string, args: string[]) => fEmpty.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
    const gEmpty = { f: fEmpty, run: runEmpty, body: path.join(fEmpty.root, 'body.md'), since: new Date(Date.now() - 1000).toISOString(), fixRun: 'r1' } as LoggedRun;
    logRow(gEmpty, 'review', { pass: 1, ...CLEAN });
    logRow(gEmpty, 'adversarial-review', {
      status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true,
      findings: [{ fingerprint: '?:1:bug', path: '?', severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: ID, raised_by: 'outside-voice' }],
    });
    fEmpty.git('commit', '--allow-empty', '-qm', 'empty fix', '--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice');
    logRow(gEmpty, 'review', { pass: 2, range_base: null, ...CLEAN });
    const emptyRows = rowsOf(gEmpty);
    fEmpty.write({ 'src/x.ts': 'export const x = 3;\n' });
    fEmpty.git('add', '-A');
    fEmpty.git('commit', '-qm', 'descendant commit after clean review');
    expect(clearByTrailer(fEmpty.work, {
      head: headOf(fEmpty), baseRef: 'origin/main', rows: emptyRows, open: [{ id: ID, fingerprint: '?:1:bug' }],
    })).toEqual([]);

    // 5. Subdirectory cwd & non-repo cwd for clearByReview + dash-prefixed baseRef guards.
    const gSub = raised({ 'src/x.ts': 'export const x = 2;\n' }, {
      fingerprint: secFp, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: secId, raised_by: 'red-team',
    });
    gSub.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    gSub.f.git('add', '-A');
    gSub.f.git('commit', '-qm', 'fix x');
    const subFixHead = headOf(gSub.f);
    logRow(gSub, 'review', { pass: 2, range_base: null, ...CLEAN });
    const subRows = rowsOf(gSub);
    expect(clearByReview(path.join(gSub.f.work, 'src'), {
      head: subFixHead, baseRef: 'origin/main', rows: subRows, open: [{ id: secId, fingerprint: secFp }],
    })).toEqual([{ id: secId, commit: subFixHead, review: subFixHead }]);
    expect(clearByReview(os.tmpdir(), {
      head: subFixHead, baseRef: 'origin/main', rows: subRows, open: [{ id: secId, fingerprint: secFp }],
    })).toEqual([]);
    for (const badRef of ['-x', '--output=/tmp/x', 'origin/--foo', 'main..HEAD']) {
      expect(clearByReview(gSub.f.work, { head: subFixHead, baseRef: badRef, rows: subRows, open: [{ id: secId, fingerprint: secFp }] })).toEqual([]);
      expect(clearByTrailer(gSub.f.work, { head: subFixHead, baseRef: badRef, rows: subRows, open: [{ id: secId, fingerprint: secFp }] })).toEqual([]);
    }
    gSub.f.write({ 'src/x.ts': 'export const x = 2;\n' });
    gSub.f.git('add', '-A');
    gSub.f.git('commit', '-qm', 'unreviewed post-review revert');
    expect(clearByReview(path.join(gSub.f.work, 'src'), {
      head: headOf(gSub.f), baseRef: 'origin/main', rows: subRows, open: [{ id: secId, fingerprint: secFp }],
    })).toEqual([]);

    // 6. clearByReview colliding second open row under same ledger_id (missing fp, gate_id, security metadata, same-run diff fp) fails closed.
    const gCol = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    gCol.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    gCol.f.git('add', '-A');
    gCol.f.git('commit', '-qm', 'fix x');
    const colFixHead = headOf(gCol.f);
    logRow(gCol, 'review', { pass: 2, range_base: null, ...CLEAN });
    const colRows = rowsOf(gCol);
    const colRaiseRow = colRows.find(r => r.skill === 'adversarial-review')!;
    const collisionFindings: Array<[string, Record<string, unknown>]> = [
      ['missing fingerprint', { ledger_id: ID, severity: 'CRITICAL', action: 'open', blocking: true }],
      ['gate_id collision', { ledger_id: ID, fingerprint: 'src/y.ts:1:gate', gate_id: 'G-7', severity: 'CRITICAL', action: 'open', blocking: true }],
      ['security metadata collision', { ledger_id: ID, fingerprint: 'src/y.ts:1:security', category: 'security', severity: 'CRITICAL', action: 'open', blocking: true }],
      ['same-run different fingerprint', { ledger_id: ID, fingerprint: 'src/y.ts:1:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true }],
    ];
    for (const [label, extraFinding] of collisionFindings) {
      const collidingRow = {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found',
        commit_full: colRaiseRow.commit_full, tree: colRaiseRow.tree,
        timestamp: colRaiseRow.timestamp, completed: true,
        findings: [extraFinding],
      };
      expect(clearByReview(gCol.f.work, {
        head: colFixHead, baseRef: 'origin/main', rows: [...colRows, collidingRow], open: [{ id: ID, fingerprint: FP }],
      }), 'collision ' + label).toEqual([]);
    }

    // 7. Missing review_binding.started_at with caller date-only timestamp ('2026-01-01') after pass2 still blocks via idx > reviewIdx fallback.
    const dateOnlyLateRow = {
      skill: 'codex-review', via: 'ship', status: 'issues_found', findings_open: 1,
      timestamp: '2026-01-01', findings: [{ fingerprint: 'src/x.ts:1:late-bug', severity: 'CRITICAL', blocking: true, action: 'open' }],
    };
    expect(clearByReview(gCol.f.work, {
      head: colFixHead, baseRef: 'origin/main', rows: [...colRows, dateOnlyLateRow], open: [{ id: ID, fingerprint: FP }],
    })).toEqual([]);
  });

  // Value: protects=Pass 1 review fixes (non-gate restored blocking, clearByReview companion-file stability,
  //   unclassified/unknown-severity fail-closed, malformed findings & findings_open fail-closed, and prOutsideDiffChecker
  //   targetHead + strict commit validation); fails_when=any fail-open regression clears blockers or skips diff checks;
  //   seam=lib/review-trailer-clearing.ts and lib/review-outside-defer.ts
  test('Pass 1 security fixes: non-gate restored, companion fix files, unclassified severities, malformed rows, and prOutsideDiffChecker targetHead/commit', () => {
    // 1. Non-gate finding with action/disposition/status='restored' stays OPEN and blocks clearByReview and clearByTrailer.
    const gRest = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    gRest.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    gRest.f.git('add', '-A');
    gRest.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const restHead = headOf(gRest.f);
    logRow(gRest, 'review', { pass: 2, range_base: null, ...CLEAN });
    const restRows = rowsOf(gRest);
    const restPass2 = restRows.find(r => r.skill === 'review' && r.pass === 2)!;
    const restoredSiblings = [
      { fingerprint: 'src/x.ts:1:sec', severity: 'CRITICAL', blocking: true, action: 'restored' },
      { fingerprint: 'src/x.ts:1:sec', severity: 'CRITICAL', blocking: true, disposition: 'restored' },
      { fingerprint: 'src/x.ts:1:sec', severity: 'CRITICAL', blocking: true, status: 'restored' },
      { fingerprint: 'src/x.ts:1:note', severity: 'INFORMATIONAL', blocking: false, action: 'restored' },
    ];
    for (const fItem of restoredSiblings) {
      const sibling = {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found',
        commit_full: restHead, tree: restPass2.tree, completed: true,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        findings: [fItem],
      };
      expect(clearByReview(gRest.f.work, {
        head: restHead, baseRef: 'origin/main', rows: [...restRows, sibling], open: [{ id: ID, fingerprint: FP }],
      })).toEqual([]);
      expect(clearByTrailer(gRest.f.work, {
        head: restHead, baseRef: 'origin/main', rows: [...restRows, sibling], open: [{ id: ID, fingerprint: FP }],
      })).toEqual([]);
    }

    // 2. clearByReview rejects post-review edit/revert to a companion file touched by the fix commit.
    const gComp = raised({ 'src/handler.ts': 'export const handle = () => 1;\n', 'src/auth.ts': 'export const check = () => false;\n' }, {
      fingerprint: 'src/handler.ts:1:security', category: 'security', severity: 'CRITICAL',
      action: 'open', blocking: true, ledger_id: 'p1/specialist/security#1', raised_by: 'security',
    });
    gComp.f.write({
      'src/handler.ts': 'export const handle = () => check();\n',
      'src/auth.ts': 'export const check = () => true;\n',
    });
    gComp.f.git('add', '-A');
    gComp.f.git('commit', '-qm', 'fix handler and companion auth helper');
    const compFixHead = headOf(gComp.f);
    logRow(gComp, 'review', { pass: 2, range_base: null, ...CLEAN });
    const compRows = rowsOf(gComp);
    expect(clearByReview(gComp.f.work, {
      head: compFixHead, baseRef: 'origin/main', rows: compRows,
      open: [{ id: 'p1/specialist/security#1', fingerprint: 'src/handler.ts:1:security' }],
    }).length).toBe(1);
    // Revert only the companion file after review while leaving src/handler.ts untouched
    gComp.f.write({ 'src/auth.ts': 'export const check = () => false;\n' });
    gComp.f.git('add', '-A');
    gComp.f.git('commit', '-qm', 'revert companion auth helper after review');
    expect(clearByReview(gComp.f.work, {
      head: headOf(gComp.f), baseRef: 'origin/main', rows: compRows,
      open: [{ id: 'p1/specialist/security#1', fingerprint: 'src/handler.ts:1:security' }],
    })).toEqual([]);

    // 3. Unclassified review-late-defer and null/empty/unknown severity findings fail closed; known below-floor severities pass.
    const unclassifiedCases: Array<[string, Record<string, unknown>]> = [
      ['in-diff review-late-defer omitting severity/blocking', { skill: 'review-late-defer', findings: [{ fingerprint: 'src/x.ts:1:bug', action: 'deferred', locus: 'diff', scope: 'defer' }] }],
      ['null severity no action', { skill: 'adversarial-review', findings: [{ fingerprint: 'src/x.ts:1:bug', severity: null }] }],
      ['empty severity no action', { skill: 'adversarial-review', findings: [{ fingerprint: 'src/x.ts:1:bug', severity: '' }] }],
      ['unknown severity Blocker deferred', { skill: 'adversarial-review', findings: [{ fingerprint: 'src/x.ts:1:bug', severity: 'Blocker', action: 'deferred' }] }],
      ['unknown severity Blocker no action', { skill: 'adversarial-review', findings: [{ fingerprint: 'src/x.ts:1:bug', severity: 'Blocker' }] }],
    ];
    for (const [label, extra] of unclassifiedCases) {
      const sibling = {
        via: 'ship', status: 'issues_found', commit_full: restHead, tree: restPass2.tree, completed: true,
        timestamp: new Date(Date.now() + 1500).toISOString(), ...extra,
      };
      expect(clearByReview(gRest.f.work, {
        head: restHead, baseRef: 'origin/main', rows: [...restRows, sibling], open: [{ id: ID, fingerprint: FP }],
      }), 'unclassified ' + label).toEqual([]);
    }
    // Control: known below-floor severity deferred/noted does NOT block.
    const belowFloorSibling = {
      skill: 'adversarial-review', via: 'ship', status: 'issues_found',
      commit_full: restHead, tree: restPass2.tree, completed: true,
      timestamp: new Date(Date.now() + 1500).toISOString(),
      findings: [
        { fingerprint: 'src/x.ts:1:info', severity: 'INFORMATIONAL', action: 'deferred' },
        { fingerprint: 'src/x.ts:1:low', severity: 'LOW', action: 'noted' },
        { fingerprint: 'src/x.ts:1:nb', blocking: false, action: 'deferred' },
      ],
    };
    expect(clearByReview(gRest.f.work, {
      head: restHead, baseRef: 'origin/main', rows: [...restRows, belowFloorSibling], open: [{ id: ID, fingerprint: FP }],
    }).length).toBe(1);

    // 4. Malformed non-object findings entries and negative/coerced findings_open fail closed.
    const malformedRows: Array<[string, Record<string, unknown>]> = [
      ['string finding element', { findings: ['CRITICAL auth bypass in src/auth.ts'] }],
      ['null finding element', { findings: [null] }],
      ['array finding element', { findings: [[]] }],
      ['non-array non-number findings', { findings: 'none' }],
      ['negative findings_open', { findings: [], findings_open: -1 }],
      ['empty-string findings_open', { findings: [], findings_open: '' }],
      ['boolean false findings_open', { findings: [], findings_open: false }],
      ['NaN findings_open', { findings: [], findings_open: Number.NaN }],
      ['negative numeric findings', { findings: -1 }],
    ];
    for (const [label, extra] of malformedRows) {
      const sibling = {
        skill: 'adversarial-review', via: 'ship', status: 'clean',
        commit_full: restHead, tree: restPass2.tree, completed: true,
        timestamp: new Date(Date.now() + 1500).toISOString(), ...extra,
      };
      expect(clearByReview(gRest.f.work, {
        head: restHead, baseRef: 'origin/main', rows: [...restRows, sibling], open: [{ id: ID, fingerprint: FP }],
      }), 'malformed ' + label).toEqual([]);
    }

    // 5. prOutsideDiffChecker honors targetHead behind HEAD, ignores dirty HEAD worktree for older targetHead,
    //    and fails closed on malformed targetHead, targetHead === baseSha, and malformed/short commit arguments.
    const fOut = shipFixture(
      { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' },
      { 'src/a.ts': 'export const a = 2;\n' },
    );
    fxs.push(fOut);
    const baseSha = fOut.git('rev-parse', 'origin/main').stdout.trim();
    const h1 = headOf(fOut);
    fOut.write({ 'src/b.ts': 'export const b = 2;\n' });
    fOut.git('add', '-A');
    fOut.git('commit', '-qm', 'h2 touches b');
    const h2 = headOf(fOut);
    // Dirty working tree at HEAD (h2) touches src/b.ts and adds untracked file
    fOut.write({ 'src/b.ts': 'export const b = 999;\n', 'src/untracked.ts': 'export const u = 1;\n' });
    const atH1 = prOutsideDiffChecker(fOut.work, 'main', undefined, h1);
    expect(atH1).toBeDefined();
    expect(atH1!('src/a.ts')).toBe(false);
    expect(atH1!('src/b.ts')).toBe(true);
    const atH2 = prOutsideDiffChecker(fOut.work, 'main', undefined, h2);
    expect(atH2).toBeDefined();
    expect(atH2!('src/a.ts')).toBe(false);
    expect(atH2!('src/b.ts')).toBe(false);
    expect(prOutsideDiffChecker(fOut.work, 'main', undefined, 'not-a-sha')).toBeUndefined();
    expect(prOutsideDiffChecker(fOut.work, 'main', undefined, h1.slice(0, 7))).toBeUndefined();
    expect(prOutsideDiffChecker(fOut.work, 'main', undefined, baseSha)).toBeUndefined();
    // Malformed / short / empty / whitespace commit arguments fail closed (not silently skipped).
    expect(prOutsideDiffChecker(fOut.work, 'main', 'not-a-sha', h2)).toBeUndefined();
    expect(prOutsideDiffChecker(fOut.work, 'main', h1.slice(0, 7), h2)).toBeUndefined();
    expect(prOutsideDiffChecker(fOut.work, 'main', '', h2)).toBeUndefined();
    expect(prOutsideDiffChecker(fOut.work, 'main', ` ${h1} `, h2)).toBeUndefined();
    // Valid 40-hex commit resolves normally
    const withCommit = prOutsideDiffChecker(fOut.work, 'main', h1, h2);
    expect(withCommit).toBeDefined();
    expect(withCommit!('src/a.ts')).toBe(false);
    expect(withCommit!('src/b.ts')).toBe(false);
  });
});

describe('GSKI-1 #5: a ruled finding stays ruled when edits above it move its line', () => {
  const rule = (g: LoggedRun, finding: string) => {
    ok(g.run('gstack-approvals', ['rule', '--finding', finding, '--head', headOf(g.f), '--reason', 'ships as a note', '--words', 'ship it as a note', '--by', 'Captain Fixture (FX-1)']));
    fs.writeFileSync(g.body, 'Fixes a thing.\n\n' + ok(g.run('gstack-approvals', ['rulings'])));
  };
  const reraise = (g: LoggedRun, finding: Record<string, unknown>) => {
    logRow(g, 'review', { pass: 2, ...CLEAN });
    logRow(g, 'adversarial-review', { status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, findings: [finding] });
  };
  const AT43 = 'src/x.ts:43:outside-voice', AT54 = 'src/x.ts:54:outside-voice';
  const ruledAt43 = () => {
    const g = raised({ 'src/x.ts': lines(60) }, { ...blocker, fingerprint: AT43, ledger_id: 'p1/outside-voice#1' });
    rule(g, AT43);
    g.f.write({ 'src/x.ts': lines(11, 'added') + lines(60) });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'add eleven lines at the top');
    return g;
  };
  // Value: protects=a ruling on path:43:voice covers the same unchanged line re-raised at :54 after 11 lines were added above it
  //   (GSKI-1 #5); fails_when=write refuses RECEIPT_BLOCKER_OPEN on the shifted fingerprint; seam=gstack-ship-receipt write
  test('the same finding re-raised at its shifted line stays ruled', () => {
    const g = ruledAt43();
    reraise(g, { ...blocker, fingerprint: AT54, ledger_id: 'p2/outside-voice#1' });
    const { loop, w } = summaryThenWrite(g);
    expect(loop.open).toEqual([{ id: 'p1/outside-voice#1', fingerprint: AT43 }, { id: 'p2/outside-voice#1', fingerprint: AT54 }]);
    expect(w.status, w.stderr).toBe(0);
    expect(w.stderr).toContain('RULED_SHIFT: p2/outside-voice#1 is ' + AT43);
    expect(shiftedFinding(g.f.work, AT43, g.f.git('rev-parse', 'HEAD~1').stdout.trim(), headOf(g.f))).toBe(AT54);
    // Value: protects=Step 11.5 reads the shifted ruling too, so a stopped round-2 row that re-raised it binds like the receipt;
    //   fails_when=ruledOn matches only the exact fingerprint; seam=lib/gate-dispositions.ts ruledOn
    const notes = readRuledNotes(g.f.work, { ...process.env, GSTACK_STATE_ROOT: g.f.state, GSTACK_HOME: g.f.state, GSTACK_APPROVALS_MIRROR: '0' });
    const row2 = { commit_full: headOf(g.f), range_base: g.f.git('rev-parse', 'HEAD~1').stdout.trim(), findings: [{ fingerprint: AT54, action: 'open' }, { fingerprint: 'src/x.ts:20:outside-voice', action: 'open' }] };
    expect(ruledOn(g.f.work, row2, notes).map(n => n.finding)).toEqual([AT54]);
  });
  // Value: protects=a different finding in the same file, the same line after its text changed, another voice or a security
  //   finding never inherits a ruling (fail closed); fails_when=any of them writes a receipt; seam=gstack-ship-receipt write and shiftedFinding
  test('adversarial controls: another line, an edited ruled line, another voice and a security finding still block', () => {
    const other = ruledAt43();
    reraise(other, { ...blocker, fingerprint: 'src/x.ts:20:outside-voice', ledger_id: 'p2/outside-voice#1' });
    const w1 = summaryThenWrite(other).w;
    expect(w1.status).toBe(3);
    expect(w1.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    const voice = ruledAt43();
    reraise(voice, { ...blocker, fingerprint: 'src/x.ts:54:red-team', raised_by: 'red-team', ledger_id: 'p2/red-team#1' });
    expect(summaryThenWrite(voice).w.status).toBe(3);
    const edited = ruledAt43();
    const was = headOf(edited.f);
    edited.f.write({ 'src/x.ts': (lines(11, 'added') + lines(60)).replace('export const v43 = 43;', 'export const v43 = 4300;') });
    edited.f.git('add', '-A'); edited.f.git('commit', '-qm', 'edit the ruled line');
    reraise(edited, { ...blocker, fingerprint: AT54, ledger_id: 'p2/outside-voice#1' });
    expect(summaryThenWrite(edited).w.status).toBe(3);
    const ruledHead = edited.f.git('rev-parse', 'HEAD~2').stdout.trim();
    expect(shiftedFinding(edited.f.work, AT43, ruledHead, was)).toBe(AT54);
    expect(shiftedFinding(edited.f.work, AT43, ruledHead, headOf(edited.f))).toBeNull();
    expect(shiftedFinding(edited.f.work, 'src/x.ts:43:security', ruledHead, was)).toBeNull();
    expect(shiftedFinding(edited.f.work, AT43, was, ruledHead)).toBeNull();
    expect(shiftedFinding(edited.f.work, 'src/x.ts::outside-voice', ruledHead, was)).toBeNull();
    expect(shiftedFinding(edited.f.work, 'src/x.ts:5:outside-voice', ruledHead, was)).toBe('src/x.ts:16:outside-voice');
  });
});

describe('Round-2 surgical rebuild: range diff-union, conjunctive openness, strict commit resolution, and numeric findings guards', () => {
  // Value: protects=p2/specialist-batched#1 follow-up commit touching targetFile cannot drop companion fix files from
  //   post-review stability checks; fails_when=C3 reverting companion src/auth.ts still clears via C2; seam=clearByReview
  test('1. clearByReview guards companion files across newest..review.commit_full even when a follow-up commit touches targetFile', () => {
    const secId = 'p1/specialist/security#1';
    const secFp = 'src/handler.ts:1:security';
    const g = raised(
      { 'src/handler.ts': 'export const handle = () => 1;\n', 'src/auth.ts': 'export const check = () => false;\n' },
      { fingerprint: secFp, category: 'security', severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: secId, raised_by: 'security' },
    );
    // C1 fixes both handler and auth
    g.f.write({ 'src/handler.ts': 'export const handle = () => check();\n', 'src/auth.ts': 'export const check = () => true;\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'C1: fix handler and auth');
    // C2 follow-up touches only handler (appears first in git log -- src/handler.ts)
    g.f.write({ 'src/handler.ts': 'export const handle = () => Boolean(check());\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'C2: follow-up on handler');
    const c2 = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const open = [{ id: secId, fingerprint: secFp }];
    expect(clearByReview(g.f.work, { head: c2, baseRef: 'origin/main', rows, open })).toHaveLength(1);
    // C3 reverts companion src/auth.ts while leaving src/handler.ts untouched since C2
    g.f.write({ 'src/auth.ts': 'export const check = () => false;\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'C3: revert companion auth');
    expect(clearByReview(g.f.work, { head: headOf(g.f), baseRef: 'origin/main', rows, open })).toEqual([]);
  });

  // Value: protects=p2/specialist-batched#1 split fix across C1 (targetFile) and C2 (companion) guards C2's files
  //   across review..head; fails_when=C3 reverting C2's companion file still clears via C1; seam=clearByReview
  test('2. clearByReview guards companion files from split fix commits across newest..review.commit_full', () => {
    const secId = 'p1/specialist/security#2';
    const secFp = 'src/handler.ts:1:security';
    const g = raised(
      { 'src/handler.ts': 'export const handle = () => 1;\n', 'src/auth.ts': 'export const check = () => false;\n' },
      { fingerprint: secFp, category: 'security', severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: secId, raised_by: 'security' },
    );
    // C1 touches only handler; C2 touches only companion auth
    g.f.write({ 'src/handler.ts': 'export const handle = () => check();\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'C1: edit handler');
    g.f.write({ 'src/auth.ts': 'export const check = () => true;\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'C2: edit companion auth');
    const c2 = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const open = [{ id: secId, fingerprint: secFp }];
    expect(clearByReview(g.f.work, { head: c2, baseRef: 'origin/main', rows, open })).toHaveLength(1);
    // C3 reverts companion src/auth.ts
    g.f.write({ 'src/auth.ts': 'export const check = () => false;\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'C3: revert companion auth');
    expect(clearByReview(g.f.work, { head: headOf(g.f), baseRef: 'origin/main', rows, open })).toEqual([]);
  });

  // Value: protects=p2/red-team#3 clearByTrailer guards companion files touched between newest and review.commit_full;
  //   fails_when=C4 reverting C3's companion helper still clears via C2's trailer commit; seam=clearByTrailer
  test('3. clearByTrailer guards companion files touched in newest..review.commit_full against post-review reverts', () => {
    const bugId = 'p1/outside-voice#1';
    const bugFp = 'src/handler.ts:1:outside-voice';
    const g = raised(
      { 'src/handler.ts': 'export const handle = () => 1;\n', 'src/helper.ts': 'export const help = () => false;\n' },
      { fingerprint: bugFp, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: bugId, raised_by: 'outside-voice' },
    );
    // C2 touches handler with Review-Finding trailer; C3 touches companion helper
    g.f.write({ 'src/handler.ts': 'export const handle = () => help();\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'C2: fix handler', '--trailer', `Review-Finding: ${bugId} reader=outside-voice`);
    g.f.write({ 'src/helper.ts': 'export const help = () => true;\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'C3: fix helper');
    const c3 = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const open = [{ id: bugId, fingerprint: bugFp }];
    expect(clearByTrailer(g.f.work, { head: c3, baseRef: 'origin/main', rows, open })).toHaveLength(1);
    // C4 reverts companion src/helper.ts
    g.f.write({ 'src/helper.ts': 'export const help = () => false;\n' });
    g.f.git('add', '-A'); g.f.git('commit', '-qm', 'C4: revert companion helper');
    expect(clearByTrailer(g.f.work, { head: headOf(g.f), baseRef: 'origin/main', rows, open })).toEqual([]);
  });

  // Value: protects=p2/specialist-batched#2 blocking:false cannot bypass unknown/null/empty severity in isOpenFindingItem;
  //   fails_when=Blocker/null/empty severity with blocking:false and action:deferred clears; seam=clearByReview, clearByTrailer
  test('4. belowFloor rejects blocking:false paired with unknown, null, or empty severities while keeping omitted/known below-floor valid', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const pass2 = rows.find(r => r.skill === 'review' && r.pass === 2)!;
    const open = [{ id: ID, fingerprint: FP }];
    for (const badSev of ['Blocker', null, ''] as const) {
      const sibling = {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found',
        commit_full: fixHead, tree: pass2.tree, completed: true,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        findings: [{ fingerprint: 'src/x.ts:1:bug', severity: badSev, blocking: false, action: 'deferred' }],
      };
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), 'review sev=' + JSON.stringify(badSev)).toEqual([]);
      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), 'trailer sev=' + JSON.stringify(badSev)).toEqual([]);
    }
    const okSibling = {
      skill: 'adversarial-review', via: 'ship', status: 'issues_found',
      commit_full: fixHead, tree: pass2.tree, completed: true,
      timestamp: new Date(Date.now() + 1000).toISOString(),
      findings: [
        { fingerprint: 'src/x.ts:1:nb', blocking: false, action: 'deferred' },
        { fingerprint: 'src/x.ts:1:info', severity: 'INFORMATIONAL', blocking: false, action: 'deferred' },
      ],
    };
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, okSibling], open })).toHaveLength(1);
    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, okSibling], open })).toHaveLength(1);
  });

  // Value: protects=p2/red-team#2 derived findings_file row with action:fixed + disposition:rejected cannot fail open;
  //   fails_when=isOpenFindingItem short-circuits on action:fixed before inspecting disposition; seam=clearByReview, clearByTrailer
  test('5. derived findings_file row with action:fixed and disposition:rejected fails closed', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const pass2 = rows.find(r => r.skill === 'review' && r.pass === 2)!;
    const baseRows = rows.filter(r => r !== pass2);
    const open = [{ id: ID, fingerprint: FP }];
    const badFile = path.join(g.f.root, 'derived-fixed-rejected.jsonl');
    fs.writeFileSync(badFile, JSON.stringify({
      fingerprint: 'src/x.ts:1:unfixed', severity: 'Critical', blocking: true, action: 'fixed', disposition: 'rejected',
    }) + '\n');
    const derivedRow = {
      status: 'clean', status_source: 'derived', findings_file: badFile,
      unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
    };
    const forgedPass2 = { ...pass2, ...derivedRow, findings: undefined };
    const forgedVoice = {
      skill: 'adversarial-review', via: 'ship', ...derivedRow,
      commit_full: fixHead, tree: pass2.tree, completed: true,
      timestamp: new Date(Date.now() + 1000).toISOString(),
    };
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, forgedPass2], open })).toEqual([]);
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, forgedVoice], open })).toEqual([]);
    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, forgedPass2], open })).toEqual([]);
    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, forgedVoice], open })).toEqual([]);
  });

  // Value: protects=p2/red-team#2 conjunctive action/disposition/status checks, non-string/whitespace token guards, and
  //   outside-defer status check; fails_when=conflicting status:unresolved or non-string action passes as closed; seam=isOpenFindingItem
  test('6. inline conflicting action/disposition/status, non-string or blank tokens, and outside-defer status:unresolved all fail closed', () => {
    const f = shipFixture(
      { 'src/x.ts': 'export const x = 1;\n', 'src/untouched.ts': 'export const u = 1;\n' },
      { 'src/x.ts': 'export const x = 2;\n' },
    );
    fxs.push(f);
    const run = (bin: string, args: string[]) => f.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
    const g = { f, run, body: path.join(f.root, 'body.md'), since: new Date(Date.now() - 1000).toISOString(), fixRun: 'r1' } as LoggedRun;
    logRow(g, 'review', { pass: 1, ...CLEAN });
    logRow(g, 'adversarial-review', { status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, findings: [blocker] });
    f.write({ 'src/x.ts': 'export const x = 3;\n' });
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const pass2 = rows.find(r => r.skill === 'review' && r.pass === 2)!;
    const open = [{ id: ID, fingerprint: FP }];
    const badFindings: Array<[string, Record<string, unknown>, string]> = [
      ['action fixed + status unresolved', { fingerprint: 'src/x.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'fixed', status: 'unresolved' }, 'adversarial-review'],
      ['disposition fixed + status unresolved', { fingerprint: 'src/x.ts:1:bug', severity: 'CRITICAL', blocking: true, disposition: 'fixed', status: 'unresolved' }, 'adversarial-review'],
      ['non-string action 123 on informational', { fingerprint: 'src/x.ts:1:bug', severity: 'INFORMATIONAL', blocking: false, action: 123 }, 'adversarial-review'],
      ['non-string disposition 123 with action fixed', { fingerprint: 'src/x.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'fixed', disposition: 123 }, 'adversarial-review'],
      ['whitespace action on informational', { fingerprint: 'src/x.ts:1:bug', severity: 'INFORMATIONAL', blocking: false, action: '   ' }, 'adversarial-review'],
      ['empty status with action fixed', { fingerprint: 'src/x.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'fixed', status: '' }, 'adversarial-review'],
      ['outside-deferred with status unresolved', { path: 'src/untouched.ts', fingerprint: 'src/untouched.ts:1:null-deref', severity: 'CRITICAL', blocking: true, locus: 'outside', scope: 'defer', action: 'deferred', status: 'unresolved' }, 'review-late-defer'],
    ];
    for (const [label, finding, skill] of badFindings) {
      const sibling = {
        skill, via: 'ship', status: 'issues_found', review_scope: 'frozen',
        commit_full: fixHead, tree: pass2.tree, completed: true,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        findings: [finding],
      };
      expect(clearByReview(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), 'review ' + label).toEqual([]);
      expect(clearByTrailer(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), 'trailer ' + label).toEqual([]);
    }
  });

  // Value: protects=p2/red-team#1 strict commit resolution and non-aliased outside-diff cache on sibling review-late-defer;
  //   fails_when=empty/malformed/missing/unresolvable commit falls back to head-only outside check or r.commit; seam=hasOpenRowAtOrAfterReview
  test('7. sibling review-late-defer with malformed, short, missing, or unresolvable commit fails closed without head-only fallback', () => {
    const f = shipFixture(
      { 'src/x.ts': 'export const x = 1;\n', 'src/untouched.ts': 'export const u = 1;\n' },
      { 'src/x.ts': 'export const x = 2;\n' },
    );
    fxs.push(f);
    const run = (bin: string, args: string[]) => f.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
    const g = { f, run, body: path.join(f.root, 'body.md'), since: new Date(Date.now() - 1000).toISOString(), fixRun: 'r1' } as LoggedRun;
    logRow(g, 'review', { pass: 1, ...CLEAN });
    logRow(g, 'adversarial-review', { status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, findings: [blocker] });
    f.write({ 'src/x.ts': 'export const x = 3;\n' });
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const pass2 = rows.find(r => r.skill === 'review' && r.pass === 2)!;
    const open = [{ id: ID, fingerprint: FP }];
    const outsideFinding = {
      path: 'src/untouched.ts', fingerprint: 'src/untouched.ts:1:null-deref',
      severity: 'CRITICAL', blocking: true, locus: 'outside', scope: 'defer', action: 'deferred',
    };
    const baseLateDefer = {
      skill: 'review-late-defer', via: 'ship', status: 'issues_found', issues_found: 0, critical: 0, informational: 0,
      pass: 2, review_scope: 'frozen', tree: pass2.tree,
      timestamp: new Date(Date.now() + 1000).toISOString(),
      findings: [outsideFinding],
    };
    // Positive control: valid 40-hex commit_full clears
    expect(clearByReview(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, { ...baseLateDefer, commit_full: fixHead }], open })).toHaveLength(1);
    const badCommits: Array<[string, Record<string, unknown>]> = [
      ['empty commit_full', { commit_full: '' }],
      ['short commit_full deadbeef', { commit_full: 'deadbeef' }],
      ['39-char commit_full', { commit_full: '0'.repeat(39) }],
      ['malformed commit_full with valid commit fallback attempt', { commit_full: 'not-a-sha', commit: fixHead.slice(0, 7) }],
      ['unresolvable short commit 0000000', { commit: '0000000' }],
      ['omitted commit and commit_full', {}],
      ['unresolvable 40-hex commit_full', { commit_full: '0'.repeat(40) }],
    ];
    for (const [label, commitFields] of badCommits) {
      const sibling = { ...baseLateDefer, ...commitFields };
      expect(clearByReview(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), 'review ' + label).toEqual([]);
      expect(clearByTrailer(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), 'trailer ' + label).toEqual([]);
    }
  });

  // Value: protects=p2/red-team#4 numeric r.findings restricted to codex-review and issues_found/critical still enforced;
  //   fails_when=edge-case-audit or codex-review with numeric findings:0 and issues_found:2/critical:1 passes clean; seam=rowHasOpenBlocker
  test('8. numeric findings restricted to codex-review and issues_found/critical remain enforced on numeric rows', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const pass2 = rows.find(r => r.skill === 'review' && r.pass === 2)!;
    const open = [{ id: ID, fingerprint: FP }];
    const badNumericRows: Array<[string, Record<string, unknown>]> = [
      ['edge-case-audit findings:0 issues_found:2 critical:1', { skill: 'edge-case-audit', status: 'clean', findings: 0, issues_found: 2, critical: 1 }],
      ['edge-case-audit numeric findings:0', { skill: 'edge-case-audit', status: 'clean', findings: 0 }],
      ['codex-review findings:0 issues_found:2 critical:1', { skill: 'codex-review', status: 'clean', findings: 0, issues_found: 2, critical: 1 }],
      ['codex-review findings:0 issues_found:2', { skill: 'codex-review', status: 'clean', findings: 0, issues_found: 2 }],
      ['codex-review findings:1 findings_fixed:1 critical:1', { skill: 'codex-review', status: 'clean', findings: 1, findings_fixed: 1, critical: 1 }],
      ['codex-review findings:1 findings_fixed:1 issues_found:2', { skill: 'codex-review', status: 'clean', findings: 1, findings_fixed: 1, issues_found: 2 }],
    ];
    for (const [label, extra] of badNumericRows) {
      const sibling = {
        via: 'ship', commit_full: fixHead, tree: pass2.tree, completed: true,
        timestamp: new Date(Date.now() + 1000).toISOString(), ...extra,
      };
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), 'review ' + label).toEqual([]);
      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), 'trailer ' + label).toEqual([]);
    }
  });

  // Value: protects=p2/specialist-batched#3 and p2/specialist-batched#4 edge-case coverage for hasNumericUnfixedFindings
  //   (NaN/Infinity/non-numeric findings_fixed + valid control) and prOutsideDiffChecker (invalid 40-hex commit + commit diff union);
  //   fails_when=malformed numeric codex counters clear or commit diff union misses files touched at commit; seam=rowHasOpenBlocker, prOutsideDiffChecker
  test('Round-2 INFO coverage: codex-review numeric counter edge cases and prOutsideDiffChecker invalid-commit + commit diff union', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const pass2 = rows.find(r => r.skill === 'review' && r.pass === 2)!;
    const open = [{ id: ID, fingerprint: FP }];
    const badCodexCases: Array<[string, Record<string, unknown>]> = [
      ['findings: NaN', { findings: Number.NaN }],
      ['findings: Infinity', { findings: Number.POSITIVE_INFINITY }],
      ['findings: 1, findings_fixed: true', { findings: 1, findings_fixed: true }],
      ['findings: 1, findings_fixed: "99"', { findings: 1, findings_fixed: '99' }],
      ['findings: 1, findings_fixed: -1', { findings: 1, findings_fixed: -1 }],
      ['findings: 1, findings_fixed: NaN', { findings: 1, findings_fixed: Number.NaN }],
      ['findings: 1, findings_fixed: null', { findings: 1, findings_fixed: null }],
      ['findings: 1, findings_fixed: undefined', { findings: 1, findings_fixed: undefined }],
    ];
    for (const [label, extra] of badCodexCases) {
      const sibling = {
        skill: 'codex-review', via: 'ship', status: 'clean',
        commit_full: fixHead, tree: pass2.tree, completed: true,
        timestamp: new Date(Date.now() + 1000).toISOString(), ...extra,
      };
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), label).toEqual([]);
    }
    const validCodexSibling = {
      skill: 'codex-review', via: 'ship', status: 'clean',
      commit_full: fixHead, tree: pass2.tree, completed: true,
      timestamp: new Date(Date.now() + 1000).toISOString(),
      findings: 1, findings_fixed: 1,
    };
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, validCodexSibling], open })).toHaveLength(1);
    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, validCodexSibling], open })).toHaveLength(1);

    // prOutsideDiffChecker: invalid 40-hex commit returns undefined; commit's own diff is unioned into touched.
    const fOut = shipFixture(
      { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' },
      { 'src/a.ts': 'export const a = 2;\n' },
    );
    fxs.push(fOut);
    const h1 = headOf(fOut);
    fOut.write({ 'src/b.ts': 'export const b = 2;\n' });
    fOut.git('add', '-A');
    fOut.git('commit', '-qm', 'h2 touches b');
    const h2 = headOf(fOut);
    expect(prOutsideDiffChecker(fOut.work, 'main', '0'.repeat(40), h2)).toBeUndefined();
    const unioned = prOutsideDiffChecker(fOut.work, 'main', h2, h1);
    expect(unioned).toBeDefined();
    expect(unioned!('src/b.ts')).toBe(false);
    expect(prOutsideDiffChecker(fOut.work, 'main', h1, h1)!('src/b.ts')).toBe(true);

    // p1/specialist-batched#2: dirty worktree edit to an untouched base file is rejected when targetHead === HEAD,
    // while still outside-diff when evaluating an earlier targetHead (h1 !== HEAD).
    const fDirty = shipFixture(
      { 'src/a.ts': 'export const a = 1;\n', 'src/c.ts': 'export const c = 1;\n' },
      { 'src/a.ts': 'export const a = 2;\n' },
    );
    fxs.push(fDirty);
    const dh1 = headOf(fDirty);
    fDirty.write({ 'src/a.ts': 'export const a = 3;\n' });
    fDirty.git('add', '-A');
    fDirty.git('commit', '-qm', 'dh2');
    const dh2 = headOf(fDirty);
    fDirty.write({ 'src/c.ts': 'export const c = 2;\n' });
    expect(prOutsideDiffChecker(fDirty.work, 'main', undefined, dh2)!('src/c.ts')).toBe(false);
    expect(prOutsideDiffChecker(fDirty.work, 'main', undefined, dh1)!('src/c.ts')).toBe(true);
  });

  // Value: protects=p1/red-team#1 claimed/non-derived rows cannot treat status:'resolved' or disposition:'fixed'
  //   without an action field as closed, while real status_source:'derived' findings_file rows still clear;
  //   fails_when=un-actioned CRITICAL with status:'resolved' or disposition:'fixed' clears on a claimed row; seam=isOpenFindingItem
  test('Pass 1 fix verification A (p1/red-team#1): claimed rows require action for CRITICAL findings and reject status/disposition-only closures', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const pass2 = rows.find(r => r.skill === 'review' && r.pass === 2)!;
    const baseRows = rows.filter(r => r !== pass2);
    const open = [{ id: ID, fingerprint: FP }];
    const spoofedFindings: Array<[string, Record<string, unknown>]> = [
      ['CRITICAL blocking:false status:resolved', { fingerprint: 'src/x.ts:10:security', severity: 'CRITICAL', blocking: false, status: 'resolved' }],
      ['CRITICAL blocking:true status:resolved', { fingerprint: 'src/x.ts:10:security', severity: 'CRITICAL', blocking: true, status: 'resolved' }],
      ['CRITICAL blocking:true disposition:fixed', { fingerprint: 'src/x.ts:10:security', severity: 'CRITICAL', blocking: true, disposition: 'fixed' }],
      ['unknown severity blocking:false status:resolved', { fingerprint: 'src/x.ts:10:bug', severity: 'Blocker', blocking: false, status: 'resolved' }],
    ];
    for (const [label, fItem] of spoofedFindings) {
      // On claimed pass2 review row with issues_found: 0
      const claimedPass2 = { ...pass2, issues_found: 0, critical: 0, findings: [fItem] };
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, claimedPass2], open }), 'claimed review ' + label).toEqual([]);
      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, claimedPass2], open }), 'claimed trailer review ' + label).toEqual([]);
      // On claimed sibling voice rows (adversarial-review, edge-case-audit, codex-review)
      for (const skill of ['adversarial-review', 'edge-case-audit', 'codex-review'] as const) {
        const sibling = {
          skill, via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
          completed: true, findings_open: 0, timestamp: new Date(Date.now() + 1000).toISOString(),
          findings: [fItem],
        };
        expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), skill + ' ' + label).toEqual([]);
        expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, sibling], open }), 'trailer ' + skill + ' ' + label).toEqual([]);
      }
      // On spoofed zero-derived row carrying inline un-actioned finding
      const spoofZeroDerived = {
        skill: 'adversarial-review', via: 'ship', status: 'clean', status_source: 'derived',
        issues_found: 0, critical: 0, findings_total: 0, findings_open: 0, findings_resolved: 0,
        commit_full: fixHead, tree: pass2.tree, completed: true,
        timestamp: new Date(Date.now() + 1000).toISOString(),
        findings: [fItem],
      };
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, spoofZeroDerived], open }), 'zero-derived ' + label).toEqual([]);
    }
    // Positive control: real status_source:'derived' with valid findings_file containing disposition:'fixed' and status:'resolved' clears
    const derivedFile = path.join(g.f.root, 'derived-valid-closed.jsonl');
    fs.writeFileSync(derivedFile, [
      JSON.stringify({ fingerprint: 'src/x.ts:1:derived-fixed', severity: 'CRITICAL', blocking: true, disposition: 'fixed' }),
      JSON.stringify({ fingerprint: 'src/x.ts:1:derived-resolved', severity: 'CRITICAL', blocking: true, status: 'resolved' }),
    ].join('\n') + '\n');
    const validDerivedSibling = {
      skill: 'adversarial-review', via: 'ship', status: 'clean', status_source: 'derived', findings_file: derivedFile,
      unresolved: 0, issues_found: 2, critical_gaps: 0, findings_total: 2, findings_open: 0, findings_resolved: 2,
      commit_full: fixHead, tree: pass2.tree, completed: true, timestamp: new Date(Date.now() + 1000).toISOString(),
    };
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, validDerivedSibling], open })).toHaveLength(1);
    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, validDerivedSibling], open })).toHaveLength(1);
  });

  // Value: protects=Auto-Review finding 01M9XRDCJRXFAW082BJ6MSVA4K mixed reviewed-fix + owner-ruled sibling voice finding
  //   clears fixed blocker while forged ruled_notes, unruled findings, wrong-commit rulings, and gate findings fail closed;
  //   fails_when=owner-ruled sibling voice finding vetoes clearByReview/clearByTrailer/receipt write; seam=hasOpenRowAtOrAfterReview
  test('Pass 1 fix verification B: owner-ruled sibling voice finding allows clearing fixed blocker while forged or unruled siblings fail closed', () => {
    const secId = 'p1/red-team#1';
    const secFp = 'src/x.ts:1:security';
    const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/y.ts': 'export const y = 2;\n' }, {
      fingerprint: secFp, category: 'security', severity: 'CRITICAL',
      action: 'open', blocking: true, ledger_id: secId, raised_by: 'red-team',
    });
    const raiseHead = headOf(g.f);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix security blocker');
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const siblingFp = 'src/y.ts:1:outside-voice';
    const siblingId = 'p2/outside-voice#1';
    logRow(g, 'adversarial-review', {
      status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational',
      completed: true, issues_found: 1, critical: 1,
      findings: [{ fingerprint: siblingFp, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: siblingId, raised_by: 'outside-voice' }],
    });
    const withStateEnv = <T>(fn: () => T): T => {
      const saved = { GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
      try {
        process.env.GSTACK_STATE_ROOT = g.f.state;
        process.env.GSTACK_HOME = g.f.state;
        return fn();
      } finally {
        if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
        if (saved.GSTACK_HOME === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.GSTACK_HOME;
      }
    };
    const open = [{ id: secId, fingerprint: secFp }];
    // Before owner ruling: unruled sibling finding blocks clearing (even with caller-forged ruled_notes!)
    const rowsBefore = rowsOf(g);
    const forgedRows = rowsBefore.map(r => r.skill === 'adversarial-review' && r.commit_full === fixHead ? { ...r, ruled_notes: ['appr-forged'] } : r);
    expect(withStateEnv(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: forgedRows, open }))).toEqual([]);
    // Owner rules the exact sibling finding at an earlier commit (raiseHead, not in sibling row's range): still blocked!
    ok(g.run('gstack-approvals', ['rule', '--finding', siblingFp, '--head', raiseHead, '--reason', 'wrong commit', '--words', 'ship it', '--by', 'Captain Fixture (FX-1)']));
    const rowsWrongHead = rowsOf(g);
    expect(withStateEnv(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsWrongHead, open }))).toEqual([]);
    expect(withStateEnv(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsWrongHead, open }))).toEqual([]);
    // Owner rules the real sibling finding at fixHead -> now clearByReview AND gstack-ship-receipt write succeed!
    ok(g.run('gstack-approvals', ['rule', '--finding', siblingFp, '--head', fixHead, '--reason', 'ships as a note', '--words', 'ship it as a note', '--by', 'Captain Fixture (FX-1)']));
    fs.writeFileSync(g.body, 'Fixes a security issue.\n\n' + ok(g.run('gstack-approvals', ['rulings'])));
    const rowsAfter = rowsOf(g);
    expect(withStateEnv(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsAfter, open }))).toEqual([
      { id: secId, commit: fixHead, review: fixHead },
    ]);
    expect(withStateEnv(() => checkReviewSummary(g.f.work, ['--base', 'main', '--since', g.since, '--no-ledger']))).toBeUndefined();
    const { w } = summaryThenWrite(g);
    expect(w.status, w.stderr).toBe(0);
    expect(w.stderr).toContain('REVIEW_CLEAR: ' + secId);
    // Negative control: adding an unruled second finding or a gate finding on the sibling still blocks!
    const siblingWithExtra = rowsAfter.map(r => r.skill === 'adversarial-review' && r.commit_full === fixHead
      ? { ...r, issues_found: 2, critical: 2, findings: [...r.findings, { fingerprint: 'src/y.ts:2:unruled', severity: 'CRITICAL', action: 'open', blocking: true }] }
      : r);
    expect(withStateEnv(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: siblingWithExtra, open }))).toEqual([]);
    const siblingWithGate = rowsAfter.map(r => r.skill === 'adversarial-review' && r.commit_full === fixHead
      ? { ...r, findings: [{ ...r.findings[0], gate: 'RH-1', gate_id: 'G-1' }] }
      : r);
    expect(withStateEnv(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: siblingWithGate, open }))).toEqual([]);
  });

  // Value: protects=p2/specialist-batched#1 caller-supplied inline findings on status_source:'derived' rows (when findings_from !== findings_file)
  //   must be evaluated with derived=false so un-actioned inline CRITICAL status:'resolved' or disposition:'fixed' cannot bypass p1/red-team#1;
  //   fails_when=caller-supplied inline finding on a derived review or sibling row clears clearByReview or clearByTrailer; seam=rowHasOpenBlocker
  test('Pass 2 fix verification 1 (p2/specialist-batched#1): caller-supplied inline findings on derived rows require action and reject status/disposition-only closures', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    const cleanFile = path.join(g.f.root, 'clean-derived.jsonl');
    fs.writeFileSync(cleanFile, JSON.stringify({
      fingerprint: 'src/x.ts:9:clean-fixed', severity: 'CRITICAL', blocking: true, disposition: 'fixed',
    }) + '\n');
    const logDerived = (skill: string, row: Record<string, unknown>) => {
      const start = ok(g.run('gstack-review-log', ['--start', skill])).trim();
      ok(g.run('gstack-review-log', ['--findings', cleanFile, JSON.stringify({
        skill, timestamp: new Date().toISOString(), via: 'ship', review_scope: 'frozen', ...row,
      }), '--finish', start]));
    };
    logDerived('review', { pass: 2, range_base: null, completed: true, converged: true });
    const cleanRows = rowsOf(g);
    const pass2 = cleanRows.find(r => r.skill === 'review' && r.pass === 2)!;
    const baseRows = cleanRows.filter(r => r !== pass2);
    const open = [{ id: ID, fingerprint: FP }];
    // Positive control: clean derived review row with no spoofed inline findings clears both routes
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: cleanRows, open })).toHaveLength(1);
    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: cleanRows, open })).toHaveLength(1);

    const inlineSpoofs: Array<[string, Record<string, unknown>]> = [
      ['status:resolved', { fingerprint: 'src/x.ts:10:security', severity: 'CRITICAL', blocking: true, status: 'resolved' }],
      ['disposition:fixed', { fingerprint: 'src/x.ts:10:security', severity: 'CRITICAL', blocking: true, disposition: 'fixed' }],
    ];
    for (const [label, fItem] of inlineSpoofs) {
      // Derived review row carrying caller-supplied inline finding alongside --findings clean.jsonl
      const derivedReviewWithInline = { ...pass2, findings: [fItem] };
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, derivedReviewWithInline], open }), 'derived review ' + label).toEqual([]);
      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, derivedReviewWithInline], open }), 'trailer derived review ' + label).toEqual([]);
      // Derived sibling adversarial-review row carrying caller-supplied inline finding alongside --findings clean.jsonl
      const derivedSiblingWithInline = {
        skill: 'adversarial-review', via: 'ship', status: 'clean', status_source: 'derived', findings_file: cleanFile,
        unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
        commit_full: fixHead, tree: pass2.tree, completed: true, timestamp: new Date(Date.now() + 1000).toISOString(),
        findings: [fItem],
      };
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, derivedSiblingWithInline], open }), 'derived sibling ' + label).toEqual([]);
      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, derivedSiblingWithInline], open }), 'trailer derived sibling ' + label).toEqual([]);
    }
    // Write-time contract: gstack-review-log refuses hybrid --findings + inline findings and preserves the start token
    const hybridStart = ok(g.run('gstack-review-log', ['--start', 'adversarial-review'])).trim();
    const hybridRes = g.run('gstack-review-log', ['--findings', cleanFile, JSON.stringify({
      skill: 'adversarial-review', timestamp: new Date().toISOString(), via: 'ship', review_scope: 'frozen',
      source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true,
      findings: [{ fingerprint: 'src/x.ts:10:security', severity: 'CRITICAL', blocking: true, status: 'resolved' }],
    }), '--finish', hybridStart]);
    expect(hybridRes.status).toBe(1);
    expect(hybridRes.stderr).toContain('REVIEW_HYBRID_FINDINGS_REFUSED');
    // Legacy hybrid row already on disk still fails closed end-to-end through gstack-review-read
    const logDir = path.join(g.f.state, 'projects');
    const slugDir = fs.readdirSync(logDir)[0]!;
    const logFile = fs.readdirSync(path.join(logDir, slugDir)).find(f => f.endsWith('-reviews.jsonl'))!;
    fs.appendFileSync(path.join(logDir, slugDir, logFile), JSON.stringify({
      skill: 'adversarial-review', via: 'ship', status: 'clean', status_source: 'derived', findings_file: cleanFile,
      unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
      commit_full: fixHead, tree: pass2.tree, completed: true, timestamp: new Date(Date.now() + 1000).toISOString(),
      source: 'outside-voice', phase: 'adversarial', gate: 'informational',
      findings: [{ fingerprint: 'src/x.ts:10:security', severity: 'CRITICAL', blocking: true, status: 'resolved' }],
    }) + '\n');
    const endToEndRows = rowsOf(g);
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: endToEndRows, open })).toEqual([]);
    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: endToEndRows, open })).toEqual([]);
  });

  // Value: protects=p2/specialist-batched#2 derived sibling rows hydrated through gstack-review-read (which sets findings_from=findings_file
  //   and strips f.disposition) evaluate disk rows with intact disposition after verifying inline parity modulo disposition, while tampered inline rows fail closed;
  //   fails_when=stripped f.disposition on hydrated derived sibling falsely blocks clearing or tampered inline findings bypass disk check; seam=derivedFindingsOpenOrUnreadable
  test('Pass 2 fix verification 2 (p2/specialist-batched#2): hydrated derived sibling clears through gstack-review-read while tampered inline fails closed', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/y.ts': 'export const y = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const siblingFile = path.join(g.f.root, 'derived-sibling.jsonl');
    const ruledFp = 'src/y.ts:2:derived-ruled';
    fs.writeFileSync(siblingFile, [
      JSON.stringify({ fingerprint: 'src/y.ts:1:derived-fixed', severity: 'CRITICAL', blocking: true, disposition: 'fixed' }),
      JSON.stringify({ fingerprint: ruledFp, severity: 'CRITICAL', blocking: true, disposition: 'open' }),
    ].join('\n') + '\n');
    const start = ok(g.run('gstack-review-log', ['--start', 'adversarial-review'])).trim();
    ok(g.run('gstack-review-log', ['--findings', siblingFile, JSON.stringify({
      skill: 'adversarial-review', timestamp: new Date(Date.now() + 1000).toISOString(), via: 'ship', review_scope: 'frozen',
      source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true,
    }), '--finish', start]));
    const withState = <T>(fn: () => T): T => {
      const saved = { GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
      try {
        process.env.GSTACK_STATE_ROOT = g.f.state;
        process.env.GSTACK_HOME = g.f.state;
        return fn();
      } finally {
        if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
        if (saved.GSTACK_HOME === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.GSTACK_HOME;
      }
    };
    const open = [{ id: ID, fingerprint: FP }];
    // Before owner ruling: unruled open item blocks both routes
    const rowsBefore = rowsOf(g);
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsBefore, open }))).toEqual([]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsBefore, open }))).toEqual([]);

    // Owner rules the open item at fixHead, then read end-to-end through gstack-review-read
    ok(g.run('gstack-approvals', ['rule', '--finding', ruledFp, '--head', fixHead, '--reason', 'accepted note', '--words', 'ship as note', '--by', 'Captain Fixture (FX-1)']));
    const rowsAfter = rowsOf(g);
    const hydrated = rowsAfter.find(r => r.skill === 'adversarial-review' && r.commit_full === fixHead)!;
    expect(hydrated.status_source).toBe('derived');
    expect(hydrated.findings_from).toBe(hydrated.findings_file);
    expect(Array.isArray(hydrated.findings) && hydrated.findings.length === 2).toBe(true);
    // gstack-review-read preserves semantic finding dispositions ('fixed', 'open') while stripping forged approval IDs
    expect(hydrated.findings[0].disposition).toBe('fixed');
    expect(hydrated.findings[1].disposition).toBe('open');

    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsAfter, open }))).toEqual([
      { id: ID, commit: fixHead, review: fixHead },
    ]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsAfter, open }))).toEqual([
      { id: ID, commit: fixHead, review: fixHead },
    ]);

    // Negative controls: tampered hydrated inline r.findings mismatching disk must fail closed
    const tamperCases: Array<[string, Record<string, unknown>[]]> = [
      ['extra item appended', [...hydrated.findings, { fingerprint: 'src/y.ts:9:extra', severity: 'INFORMATIONAL', action: 'noted' }]],
      ['field modified', [hydrated.findings[0], { ...hydrated.findings[1], severity: 'INFORMATIONAL' }]],
      ['tampered disposition', [hydrated.findings[0], { ...hydrated.findings[1], disposition: 'fixed' }]],
      ['truncated empty array', []],
    ];
    for (const [label, tampered] of tamperCases) {
      const badRows = rowsAfter.map(r => (r === hydrated ? { ...r, findings: tampered } : r));
      expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: badRows, open })), 'review ' + label).toEqual([]);
      expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: badRows, open })), 'trailer ' + label).toEqual([]);
    }
  });

  // Value: protects=p2/red-team#1 hasOpenRowAtOrAfterReview must strip range_base when calling ruledOn so stale earlier-commit
  //   rulings (at raiseHead) never clear new, rewritten, or security-class blockers on sibling or later repeat review rows at fixHead;
  //   fails_when=stale raiseHead ruling clears rewritten line-5 security or logic blocker on a sibling/later row with range_base:raiseHead; seam=hasOpenRowAtOrAfterReview
  test('Pass 2 fix verification 3 (p2/red-team#1): stale earlier-commit rulings never clear rewritten or security blockers via other.range_base', () => {
    const f = shipFixture(
      { 'src/auth.ts': lines(6, 'a'), 'src/x.ts': lines(6, 'x'), 'src/y.ts': 'export const y = 1;\n' },
      { 'src/auth.ts': lines(6, 'a').replace('a5 = 5', 'a5 = 50'), 'src/x.ts': lines(6, 'x').replace('x5 = 5', 'x5 = 50'), 'src/y.ts': 'export const y = 2;\n' },
    );
    fxs.push(f);
    const run = (bin: string, args: string[]) => f.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
    const g = { f, run, body: path.join(f.root, 'body.md'), since: new Date(Date.now() - 1000).toISOString(), fixRun: 'r1' } as LoggedRun;
    fs.writeFileSync(g.body, 'Fixes a thing.\n');
    const yId = 'p1/outside-voice#1', yFp = 'src/y.ts:1:outside-voice';
    logRow(g, 'review', { pass: 1, ...CLEAN });
    logRow(g, 'adversarial-review', {
      status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true,
      findings: [{ fingerprint: yFp, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: yId, raised_by: 'outside-voice' }],
    });
    const raiseHead = headOf(f);
    // Owner rules both security and non-security findings at raiseHead
    ok(run('gstack-approvals', ['rule', '--finding', 'src/auth.ts:5:security', '--head', raiseHead, '--reason', 'old auth note', '--words', 'ship old auth', '--by', 'Captain Fixture (FX-1)']));
    ok(run('gstack-approvals', ['rule', '--finding', 'src/x.ts:5:logic', '--head', raiseHead, '--reason', 'old logic note', '--words', 'ship old logic', '--by', 'Captain Fixture (FX-1)']));

    // Commit fixHead fixes src/y.ts (with trailer) AND rewrites line 5 of both src/auth.ts and src/x.ts
    f.write({
      'src/auth.ts': lines(6, 'a').replace('a5 = 5', 'a5 = 500'),
      'src/x.ts': lines(6, 'x').replace('x5 = 5', 'x5 = 500'),
      'src/y.ts': 'export const y = 3;\n',
    });
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix y and rewrite line 5', '--trailer', `Review-Finding: ${yId} reader=outside-voice`);
    const fixHead = headOf(f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const baseRows = rowsOf(g);
    const pass2 = baseRows.find(r => r.skill === 'review' && r.pass === 2)!;
    const open = [{ id: yId, fingerprint: yFp }];
    const withState = <T>(fn: () => T): T => {
      const saved = { GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
      try {
        process.env.GSTACK_STATE_ROOT = f.state;
        process.env.GSTACK_HOME = f.state;
        return fn();
      } finally {
        if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
        if (saved.GSTACK_HOME === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.GSTACK_HOME;
      }
    };

    for (const [label, fp, category] of [
      ['security', 'src/auth.ts:5:security', 'security'],
      ['non-security logic', 'src/x.ts:5:logic', 'logic'],
    ] as const) {
      const finding = { fingerprint: fp, category, severity: 'CRITICAL', action: 'open', blocking: true };
      const siblingWithRange = {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', source: 'outside-voice', phase: 'adversarial',
        gate: 'informational', commit_full: fixHead, tree: pass2.tree, range_base: raiseHead, completed: true,
        issues_found: 1, critical: 1, timestamp: new Date(Date.now() + 1000).toISOString(),
        findings: [finding],
      };
      expect(withState(() => clearByReview(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, siblingWithRange], open })), 'sibling review ' + label).toEqual([]);
      expect(withState(() => clearByTrailer(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, siblingWithRange], open })), 'sibling trailer ' + label).toEqual([]);

      const laterRepeatReview = {
        skill: 'review', via: 'ship', pass: 3, status: 'issues_found', commit_full: fixHead, tree: pass2.tree,
        range_base: raiseHead, completed: true, converged: false, issues_found: 1, critical: 1,
        timestamp: new Date(Date.now() + 2000).toISOString(),
        findings: [finding],
      };
      expect(withState(() => clearByReview(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, laterRepeatReview], open })), 'repeat review ' + label).toEqual([]);
      expect(withState(() => clearByTrailer(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, laterRepeatReview], open })), 'repeat trailer ' + label).toEqual([]);
    }

    // Positive control: a fresh exact-commit ruling at fixHead clears the sibling row even when other.range_base is set
    ok(run('gstack-approvals', ['rule', '--finding', 'src/x.ts:5:logic', '--head', fixHead, '--reason', 'new logic note at fixHead', '--words', 'ship new logic', '--by', 'Captain Fixture (FX-1)']));
    const ruledSibling = {
      skill: 'adversarial-review', via: 'ship', status: 'issues_found', source: 'outside-voice', phase: 'adversarial',
      gate: 'informational', commit_full: fixHead, tree: pass2.tree, range_base: raiseHead, completed: true,
      issues_found: 1, critical: 1, timestamp: new Date(Date.now() + 1000).toISOString(),
      findings: [{ fingerprint: 'src/x.ts:5:logic', category: 'logic', severity: 'CRITICAL', action: 'open', blocking: true }],
    };
    expect(withState(() => clearByReview(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, ruledSibling], open }))).toHaveLength(1);
    expect(withState(() => clearByTrailer(f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, ruledSibling], open }))).toHaveLength(1);
  });

  // Value: protects=p2/specialist-batched#4 clearByTrailer with ruled sibling at fixHead, rowHasOpenBlocker count/status boundary guards,
  //   and loadLiveRulings filtering non-ancestor/descendant rulings;
  //   fails_when=count/status mismatch or non-ancestor ruling clears or clearByTrailer rejects a validly ruled sibling; seam=rowHasOpenBlocker, loadLiveRulings
  test('Pass 2 INFO coverage (p2/specialist-batched#4): clearByTrailer ruled sibling, count/status boundary guards, and non-ancestor ruling filter', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/y.ts': 'export const y = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const siblingFp = 'src/y.ts:1:sibling-ruled';
    const highFp = 'src/y.ts:2:high-ruled';
    const lowFp = 'src/y.ts:3:below-floor-noted';
    logRow(g, 'adversarial-review', {
      status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational',
      completed: true, issues_found: 1, critical: 1,
      findings: [{ fingerprint: siblingFp, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: 'p2/outside-voice#1', raised_by: 'outside-voice' }],
    });
    const baseRows = rowsOf(g);
    const pass2 = baseRows.find(r => r.skill === 'review' && r.pass === 2)!;
    const rowsWithoutSibling = baseRows.filter(r => !(r.skill === 'adversarial-review' && r.commit_full === fixHead));
    const open = [{ id: ID, fingerprint: FP }];
    const withState = <T>(fn: () => T): T => {
      const saved = { GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
      try {
        process.env.GSTACK_STATE_ROOT = g.f.state;
        process.env.GSTACK_HOME = g.f.state;
        return fn();
      } finally {
        if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
        if (saved.GSTACK_HOME === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.GSTACK_HOME;
      }
    };

    // Create a descendant commit past fixHead and a diverged non-ancestor commit; rulings there must be ignored at fixHead
    const origBranch = g.f.git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    g.f.write({ 'src/y.ts': 'export const y = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'descendant commit');
    const descHead = headOf(g.f);
    g.f.git('checkout', '-qb', 'other-branch', fixHead);
    g.f.write({ 'src/y.ts': 'export const y = 4;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'non-ancestor commit');
    const nonAncestorHead = headOf(g.f);
    g.f.git('checkout', '-q', origBranch);
    g.f.git('reset', '--hard', '-q', fixHead);

    ok(g.run('gstack-approvals', ['rule', '--finding', siblingFp, '--head', descHead, '--reason', 'descendant', '--words', 'ship', '--by', 'Captain Fixture (FX-1)']));
    ok(g.run('gstack-approvals', ['rule', '--finding', siblingFp, '--head', nonAncestorHead, '--reason', 'non-ancestor', '--words', 'ship', '--by', 'Captain Fixture (FX-1)']));
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: baseRows, open }))).toEqual([]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: baseRows, open }))).toEqual([]);

    // Valid ruling at fixHead -> clearByTrailer AND clearByReview both succeed
    ok(g.run('gstack-approvals', ['rule', '--finding', siblingFp, '--head', fixHead, '--reason', 'accepted', '--words', 'ship it', '--by', 'Captain Fixture (FX-1)']));
    ok(g.run('gstack-approvals', ['rule', '--finding', highFp, '--head', fixHead, '--reason', 'accepted high', '--words', 'ship high', '--by', 'Captain Fixture (FX-1)']));
    ok(g.run('gstack-approvals', ['rule', '--finding', lowFp, '--head', fixHead, '--reason', 'accepted low', '--words', 'ship low', '--by', 'Captain Fixture (FX-1)']));
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: baseRows, open }))).toEqual([
      { id: ID, commit: fixHead, review: fixHead },
    ]);
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: baseRows, open }))).toEqual([
      { id: ID, commit: fixHead, review: fixHead },
    ]);

    // Count/status boundary guards on rowHasOpenBlocker
    const mkSibling = (extra: Record<string, unknown>) => ({
      skill: 'adversarial-review', via: 'ship', status: 'issues_found', source: 'outside-voice', phase: 'adversarial',
      gate: 'informational', commit_full: fixHead, tree: pass2.tree, completed: true,
      timestamp: new Date(Date.now() + 1000).toISOString(), ...extra,
    });
    const critItem = { fingerprint: siblingFp, severity: 'CRITICAL', action: 'open', blocking: true };
    const highItem = { fingerprint: highFp, severity: 'HIGH', action: 'open', blocking: true };
    const belowFloorItem = { fingerprint: lowFp, severity: 'HIGH', blocking: false, action: 'noted' };
    const boundaryCases: Array<[string, Record<string, unknown>]> = [
      ['findings_open:2 with ruledCount:1', { findings_open: 2, issues_found: 1, critical: 1, findings: [critItem] }],
      ['critical_gaps:1 with only HIGH ruled', { findings_open: 1, critical_gaps: 1, issues_found: 1, critical: 0, findings: [highItem] }],
      ['status:issues_open with ruledCount:0', { status: 'issues_open', findings_open: 0, issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/y.ts:9:fixed', severity: 'CRITICAL', action: 'fixed' }] }],
      ['below-floor ruled cannot inflate ruledCount (alone)', { findings_open: 1, issues_found: 1, critical: 0, findings: [belowFloorItem] }],
      ['below-floor ruled cannot inflate ruledCount (with crit)', { findings_open: 2, issues_found: 2, critical: 1, findings: [critItem, belowFloorItem] }],
    ];
    for (const [label, extra] of boundaryCases) {
      const testRows = [...rowsWithoutSibling, mkSibling(extra)];
      expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: testRows, open })), 'review ' + label).toEqual([]);
      expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: testRows, open })), 'trailer ' + label).toEqual([]);
    }
  });

  // Value: protects=p1/specialist-batched#1 zero-count status_source:'derived' review and sibling rows must always verify
  //   findings_file fail-closed instead of skipping file verification via explicitlyZeroDerived;
  //   fails_when=zero-count derived row with omitted, missing, malformed, or mutated findings_file clears open blockers; seam=rowHasOpenBlocker
  test('Pass 1 rebuild fix 1 (p1/specialist-batched#1): zero-count derived rows always verify findings_file fail-closed', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const rows = rowsOf(g);
    const pass2 = rows.find(r => r.skill === 'review' && r.pass === 2)!;
    const baseRows = rows.filter(r => r !== pass2);
    const open = [{ id: ID, fingerprint: FP }];

    const emptyFile = path.join(g.f.root, 'empty-derived.jsonl');
    const missingFile = path.join(g.f.root, 'missing-derived.jsonl');
    const malformedFile = path.join(g.f.root, 'malformed-derived.jsonl');
    const mutatedFile = path.join(g.f.root, 'mutated-derived.jsonl');
    fs.writeFileSync(emptyFile, '');
    fs.writeFileSync(malformedFile, '{not-json\n');
    fs.writeFileSync(mutatedFile, JSON.stringify({
      fingerprint: 'src/x.ts:1:mutated-crit', severity: 'CRITICAL', blocking: true, action: 'open',
    }) + '\n');

    const zeroDerivedBase = {
      status: 'clean', status_source: 'derived',
      unresolved: 0, issues_found: 0, critical: 0, critical_gaps: 0,
      findings_total: 0, findings_open: 0, findings_resolved: 0,
    };
    const badCases: Array<[string, Record<string, unknown>]> = [
      ['omitted findings_file', { ...zeroDerivedBase, findings_file: undefined }],
      ['missing findings_file', { ...zeroDerivedBase, findings_file: missingFile }],
      ['malformed findings_file', { ...zeroDerivedBase, findings_file: malformedFile }],
      ['mutated findings_file with open CRITICAL', { ...zeroDerivedBase, findings_file: mutatedFile }],
    ];
    for (const [label, extra] of badCases) {
      const badPass2 = { ...pass2, ...extra, findings: undefined };
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, badPass2], open }), 'review pass2 ' + label).toEqual([]);
      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, badPass2], open }), 'trailer pass2 ' + label).toEqual([]);
      const badSibling = {
        skill: 'adversarial-review', via: 'ship', commit_full: fixHead, tree: pass2.tree, completed: true,
        timestamp: new Date(Date.now() + 1000).toISOString(), ...extra,
      };
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, badSibling], open }), 'review sibling ' + label).toEqual([]);
      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...rows, badSibling], open }), 'trailer sibling ' + label).toEqual([]);
    }

    // Positive control: legitimate empty --findings file clears both review and sibling rows
    const okPass2 = { ...pass2, ...zeroDerivedBase, findings_file: emptyFile, findings: undefined };
    const okSibling = {
      skill: 'adversarial-review', via: 'ship', commit_full: fixHead, tree: pass2.tree, completed: true,
      timestamp: new Date(Date.now() + 1000).toISOString(), ...zeroDerivedBase, findings_file: emptyFile,
    };
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, okPass2, okSibling], open })).toHaveLength(1);
    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, okPass2, okSibling], open })).toHaveLength(1);
  });

  // Value: protects=p1/red-team#1 derived status:'issues_open' rows (e.g. P1/High/fixable deferred without blocking:false,
  //   standalone unblocked informational note) and undisposed findings without action/disposition/status must fail closed;
  //   fails_when=derived issues_open sibling or undisposed P1/High finding clears open blockers; seam=derivedFindingsOpenOrUnreadable, isOpenFindingItem
  test('Pass 1 rebuild fix 2 (p1/red-team#1): derived issues_open rows and undisposed or unblocked P1/fixable findings block clearing', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/auth.ts': 'export const a = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const cleanRows = rowsOf(g);
    const pass2 = cleanRows.find(r => r.skill === 'review' && r.pass === 2)!;
    const open = [{ id: ID, fingerprint: FP }];
    const withState = <T>(fn: () => T): T => {
      const saved = { GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
      try {
        process.env.GSTACK_STATE_ROOT = g.f.state;
        process.env.GSTACK_HOME = g.f.state;
        return fn();
      } finally {
        if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
        if (saved.GSTACK_HOME === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.GSTACK_HOME;
      }
    };

    // 1. Derived --findings rows that deriveReviewStatus marks issues_open (findings_open > 0) must block unless ruled/outside-deferred
    const derivedOpenCases: Array<[string, Record<string, unknown>]> = [
      ['P1 deferred without blocking:false', { fingerprint: 'src/auth.ts:1:auth', severity: 'P1', action: 'deferred' }],
      ['fixable deferred without blocking:false', { fingerprint: 'src/auth.ts:2:fix', severity: 'fixable', action: 'deferred' }],
      ['HIGH deferred without blocking:false', { fingerprint: 'src/auth.ts:3:hi', severity: 'HIGH', action: 'deferred' }],
      ['undisposed P1', { fingerprint: 'src/auth.ts:4:auth', severity: 'P1' }],
      ['standalone INFORMATIONAL noted without blocking:false', { fingerprint: 'src/auth.ts:5:note', severity: 'INFORMATIONAL', action: 'noted' }],
    ];
    for (const [label, item] of derivedOpenCases) {
      const fPath = path.join(g.f.root, 'derived-open-' + label.replace(/[^a-z0-9]+/gi, '-') + '.jsonl');
      fs.writeFileSync(fPath, JSON.stringify(item) + '\n');
      const sibling = {
        skill: 'adversarial-review', via: 'ship', status: 'issues_open', status_source: 'derived', findings_file: fPath,
        unresolved: 1, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 1, findings_resolved: 0,
        commit_full: fixHead, tree: pass2.tree, completed: true, timestamp: new Date(Date.now() + 1000).toISOString(),
      };
      expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, sibling], open })), 'derived review ' + label).toEqual([]);
      expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, sibling], open })), 'derived trailer ' + label).toEqual([]);
    }

    // 2. Claimed inline rows with undisposed findings or P1/fixable without blocking:false must block
    const claimedBlockedCases: Array<[string, Record<string, unknown>]> = [
      ['undisposed P1', { fingerprint: 'src/auth.ts:1:auth', severity: 'P1' }],
      ['undisposed HIGH', { fingerprint: 'src/auth.ts:2:hi', severity: 'HIGH' }],
      ['undisposed INFORMATIONAL', { fingerprint: 'src/auth.ts:3:info', severity: 'INFORMATIONAL' }],
      ['P1 deferred without blocking:false', { fingerprint: 'src/auth.ts:4:auth', severity: 'P1', action: 'deferred' }],
      ['fixable deferred without blocking:false', { fingerprint: 'src/auth.ts:5:fix', severity: 'fixable', action: 'deferred' }],
    ];
    for (const [label, item] of claimedBlockedCases) {
      const sibling = {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: fixHead, tree: pass2.tree,
        completed: true, issues_found: 1, critical: 0, timestamp: new Date(Date.now() + 1000).toISOString(),
        findings: [item],
      };
      expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, sibling], open })), 'claimed review ' + label).toEqual([]);
      expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, sibling], open })), 'claimed trailer ' + label).toEqual([]);
    }

    // 3. End-to-end bindReview(--findings) with P1 deferred blocks before ruling, and clears once owner-ruled at fixHead (even beside a non-blocking informational note)
    const p1Fp = 'src/auth.ts:1:p1-ruled';
    const e2eFile = path.join(g.f.root, 'derived-p1-e2e.jsonl');
    fs.writeFileSync(e2eFile, [
      JSON.stringify({ fingerprint: p1Fp, severity: 'P1', action: 'deferred' }),
      JSON.stringify({ fingerprint: 'src/auth.ts:2:info', severity: 'INFORMATIONAL', action: 'noted' }),
    ].join('\n') + '\n');
    const start = ok(g.run('gstack-review-log', ['--start', 'adversarial-review'])).trim();
    ok(g.run('gstack-review-log', ['--findings', e2eFile, JSON.stringify({
      skill: 'adversarial-review', timestamp: new Date(Date.now() + 1000).toISOString(), via: 'ship', review_scope: 'frozen',
      source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true,
    }), '--finish', start]));
    const rowsBefore = rowsOf(g);
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsBefore, open }))).toEqual([]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsBefore, open }))).toEqual([]);
    ok(g.run('gstack-approvals', ['rule', '--finding', p1Fp, '--head', fixHead, '--reason', 'accepted p1', '--words', 'ship p1', '--by', 'Captain Fixture (FX-1)']));
    const rowsAfter = rowsOf(g);
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsAfter, open }))).toHaveLength(1);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsAfter, open }))).toHaveLength(1);
  });

  // Value: protects=Auto-Review 01M9XYHBJCBN4Q6Y1WGB6RBSTF and p1/red-team#2 gate dispositions derive solely from the verified
  //   approval store via readGateDispositions/dispositionedOn, rejecting forged row fields while honoring verified owner gate
  //   dispositions on both raw and gstack-review-read hydrated derived sibling rows;
  //   fails_when=forged r.gate_dispositions clears or verified owner gate disposition on a derived sibling row blocks clearing; seam=derivedFindingsOpenOrUnreadable, rowHasOpenBlocker
  test('Pass 1 rebuild fix 3 (Auto-Review & p1/red-team#2): verified approval-store gate dispositions work on derived rows and reject forged row fields', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/y.ts': 'export const y = 2;\n' }, blocker);
    const raiseHead = headOf(g.f);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', `Review-Finding: ${ID} reader=outside-voice`);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const baseCleanRows = rowsOf(g);
    const pass2 = baseCleanRows.find(r => r.skill === 'review' && r.pass === 2)!;
    const open = [{ id: ID, fingerprint: FP }];
    const withState = <T>(fn: () => T): T => {
      const saved = { GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
      try {
        process.env.GSTACK_STATE_ROOT = g.f.state;
        process.env.GSTACK_HOME = g.f.state;
        return fn();
      } finally {
        if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
        if (saved.GSTACK_HOME === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.GSTACK_HOME;
      }
    };

    const gateFp = 'src/y.ts:1:gate-relax';
    const gateId = 'G-1';
    const derivedGateFile = path.join(g.f.root, 'derived-gate.jsonl');
    fs.writeFileSync(derivedGateFile, JSON.stringify({
      fingerprint: gateFp, gate: 'RH-1', gate_id: gateId, severity: 'CRITICAL', blocking: true, action: 'open',
    }) + '\n');
    const start = ok(g.run('gstack-review-log', ['--start', 'adversarial-review'])).trim();
    ok(g.run('gstack-review-log', ['--findings', derivedGateFile, JSON.stringify({
      skill: 'adversarial-review', timestamp: new Date(Date.now() + 1000).toISOString(), via: 'ship', review_scope: 'frozen',
      source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true,
    }), '--finish', start]));

    // 1. Forged gate_dispositions on raw inline sibling row with zero approval records must fail closed
    const forgedInline = {
      skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
      completed: true, timestamp: new Date(Date.now() + 1000).toISOString(),
      gate_dispositions: ['a-forged000000'],
      findings: [{ fingerprint: gateFp, gate: 'RH-1', gate_id: gateId, severity: 'CRITICAL', action: 'kept', disposition: 'a-forged000000' }],
    };
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseCleanRows, forgedInline], open }))).toEqual([]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseCleanRows, forgedInline], open }))).toEqual([]);

    // 2. Stale earlier-commit gate disposition at raiseHead must NOT clear fixHead sibling (even with range_base: raiseHead)
    ok(g.run('gstack-approvals', ['gate', '--finding', gateFp, '--gate-id', gateId, '--head', raiseHead, '--reason', 'stale head', '--words', 'keep stale', '--by', 'Captain Fixture (FX-1)']));
    const rowsStale = rowsOf(g).map(r => (r.skill === 'adversarial-review' && r.commit_full === fixHead ? { ...r, range_base: raiseHead } : r));
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsStale, open }))).toEqual([]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsStale, open }))).toEqual([]);

    // 3. Verified owner gate disposition at exact fixHead clears hydrated derived sibling, raw derived sibling, inline sibling, AND receipt write
    ok(g.run('gstack-approvals', ['gate', '--finding', gateFp, '--gate-id', gateId, '--head', fixHead, '--reason', 'intentional test relaxation', '--words', 'keep gate', '--by', 'Captain Fixture (FX-1)']));
    const rowsAfter = rowsOf(g);
    const hydrated = rowsAfter.find(r => r.skill === 'adversarial-review' && r.commit_full === fixHead)!;
    expect(hydrated.status_source).toBe('derived');
    expect(hydrated.findings_from).toBe(hydrated.findings_file);
    expect(hydrated.findings[0].action).toBe('kept');
    expect(Array.isArray(hydrated.gate_dispositions) && hydrated.gate_dispositions.length === 1).toBe(true);

    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsAfter, open }))).toEqual([
      { id: ID, commit: fixHead, review: fixHead },
    ]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsAfter, open }))).toEqual([
      { id: ID, commit: fixHead, review: fixHead },
    ]);
    // Raw un-hydrated derived sibling also clears
    const rawDerivedRows = rowsAfter.map(r => (r === hydrated ? { ...r, findings: undefined, findings_from: undefined, gate_dispositions: undefined } : r));
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rawDerivedRows, open }))).toHaveLength(1);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rawDerivedRows, open }))).toHaveLength(1);
    // Inline claimed sibling with verified gate disposition also clears (even when row has no r.gate_dispositions)
    const inlineClaimed = {
      skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: fixHead, tree: pass2.tree,
      completed: true, issues_found: 1, critical: 1, findings_open: 1, unresolved: 1, critical_gaps: 1,
      timestamp: new Date(Date.now() + 1000).toISOString(),
      findings: [{ fingerprint: gateFp, gate: 'RH-1', gate_id: gateId, severity: 'CRITICAL', action: 'open', blocking: true }],
    };
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseCleanRows, inlineClaimed], open }))).toHaveLength(1);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseCleanRows, inlineClaimed], open }))).toHaveLength(1);

    // 4. Negative controls on hydrated derived gate row: tampered reason, wrong approval id, interactive actor, or extra item fail closed
    const badHydratedCases: Array<[string, Record<string, unknown>[]]> = [
      ['tampered reason', [{ ...hydrated.findings[0], reason: 'tampered reason' }]],
      ['wrong disposition id', [{ ...hydrated.findings[0], disposition: 'a-forged000000' }]],
      ['tampered severity', [{ ...hydrated.findings[0], severity: 'INFORMATIONAL' }]],
      ['tampered actor interactive', [{ ...hydrated.findings[0], actor: 'interactive' }]],
      ['extra finding appended', [...hydrated.findings, { fingerprint: 'src/y.ts:9:extra', severity: 'INFORMATIONAL', action: 'noted' }]],
    ];
    for (const [label, badFindings] of badHydratedCases) {
      const badRows = rowsAfter.map(r => (r === hydrated ? { ...r, findings: badFindings } : r));
      expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: badRows, open })), 'review ' + label).toEqual([]);
      expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: badRows, open })), 'trailer ' + label).toEqual([]);
    }
  });

  // Value: protects=read-only clearing never writes .repo-identity or slug-cache files into an ambient or empty state root
  //   when no approvals store exists; fails_when=loadLiveGateDispositions creates projects/ or slug-cache/ in empty GSTACK_STATE_ROOT;
  //   seam=clearByTrailer, clearByReview, loadLiveGateDispositions
  test('read-only clearing never writes to an isolated empty GSTACK_STATE_ROOT when no approvals store exists', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/y.ts': 'export const y = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice');
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const cleanRows = rowsOf(g);
    const pass2 = cleanRows.find(r => r.skill === 'review' && r.pass === 2)!;
    const emptyDerivedFile = path.join(g.f.root, 'empty-home-iso.jsonl');
    fs.writeFileSync(emptyDerivedFile, '');
    const derivedRow = {
      skill: 'adversarial-review', via: 'ship', status: 'clean', status_source: 'derived',
      findings_file: emptyDerivedFile, unresolved: 0, issues_found: 0, critical: 0, critical_gaps: 0,
      findings_total: 0, findings_open: 0, findings_resolved: 0,
      commit_full: fixHead, tree: pass2.tree, completed: true, timestamp: new Date(Date.now() + 1000).toISOString(),
    };
    const gateRow = {
      skill: 'adversarial-review', via: 'ship', status: 'issues_found',
      commit_full: fixHead, tree: pass2.tree, completed: true, issues_found: 1, critical: 1,
      timestamp: new Date(Date.now() + 2000).toISOString(),
      findings: [{ fingerprint: 'src/y.ts:1:gate-iso', gate: 'RH-1', gate_id: 'G-ISO', severity: 'CRITICAL', action: 'open', blocking: true }],
    };
    const open = [{ id: ID, fingerprint: FP }];
    const emptyStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-state-root-'));
    const envKeys = ['GSTACK_STATE_ROOT', 'GSTACK_HOME', 'GSTACK_STATE_DIR', 'CLAUDE_PLUGIN_DATA', 'GSTACK_APPROVALS_DIR', 'GSTACK_CAPY', 'GSTACK_APPROVALS_MIRROR'] as const;
    const saved: Record<string, string | undefined> = {};
    for (const k of envKeys) saved[k] = process.env[k];
    try {
      for (const k of envKeys) delete process.env[k];
      process.env.GSTACK_STATE_ROOT = emptyStateRoot;
      process.env.GSTACK_HOME = emptyStateRoot;

      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, derivedRow, gateRow], open: [] })).toEqual([]);
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, derivedRow, gateRow], open: [] })).toEqual([]);
      expect(fs.readdirSync(emptyStateRoot)).toEqual([]);

      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: cleanRows, open })).toHaveLength(1);
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: cleanRows, open })).toHaveLength(1);
      expect(fs.readdirSync(emptyStateRoot)).toEqual([]);

      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, derivedRow], open })).toHaveLength(1);
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, derivedRow], open })).toHaveLength(1);
      expect(fs.readdirSync(emptyStateRoot)).toEqual([]);

      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, gateRow], open })).toEqual([]);
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, gateRow], open })).toEqual([]);
      expect(fs.readdirSync(emptyStateRoot)).toEqual([]);
    } finally {
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
      }
      fs.rmSync(emptyStateRoot, { recursive: true, force: true });
    }
  });

  // Value: protects=owner-ruled standalone informational derived siblings (skipped with blocking:false, or noted without blocking:false)
  //   block before ruling and clear once ruled at fixHead; fails_when=hasClearedOpen excludes ruled informational notes; seam=derivedFindingsOpenOrUnreadable
  test('owner-ruled standalone informational derived siblings block before ruling and clear after ruling at fixHead', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['INFORMATIONAL skipped with blocking:false', { fingerprint: 'src/y.ts:1:info-skipped', severity: 'INFORMATIONAL', action: 'skipped', blocking: false }],
      ['INFORMATIONAL noted without blocking:false', { fingerprint: 'src/y.ts:2:info-noted', severity: 'INFORMATIONAL', action: 'noted' }],
    ];
    for (const [label, item] of cases) {
      const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/y.ts': 'export const y = 2;\n' }, blocker);
      g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
      g.f.git('add', '-A');
      g.f.git('commit', '-qm', 'fix x', '--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice');
      const fixHead = headOf(g.f);
      logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
      const fp = String(item.fingerprint);
      const fPath = path.join(g.f.root, 'derived-info-' + label.replace(/[^a-z0-9]+/gi, '-') + '.jsonl');
      fs.writeFileSync(fPath, JSON.stringify(item) + '\n');
      const start = ok(g.run('gstack-review-log', ['--start', 'adversarial-review'])).trim();
      ok(g.run('gstack-review-log', ['--findings', fPath, JSON.stringify({
        skill: 'adversarial-review', timestamp: new Date(Date.now() + 1000).toISOString(), via: 'ship', review_scope: 'frozen',
        source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, converged: false,
      }), '--finish', start]));
      const open = [{ id: ID, fingerprint: FP }];
      const withState = <T>(fn: () => T): T => {
        const saved = { GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
        try {
          process.env.GSTACK_STATE_ROOT = g.f.state;
          process.env.GSTACK_HOME = g.f.state;
          return fn();
        } finally {
          if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
          if (saved.GSTACK_HOME === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.GSTACK_HOME;
        }
      };

      const rowsBefore = rowsOf(g);
      expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsBefore, open })), 'before review ' + label).toEqual([]);
      expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsBefore, open })), 'before trailer ' + label).toEqual([]);

      ok(g.run('gstack-approvals', ['rule', '--finding', fp, '--head', fixHead, '--reason', 'accepted informational note', '--words', 'ship note', '--by', 'Captain Fixture (FX-1)']));
      const rowsAfter = rowsOf(g);
      const siblingAfter = rowsAfter.find(r => r.skill === 'adversarial-review' && r.commit_full === fixHead)!;
      expect(siblingAfter.review_freshness?.status, 'freshness ' + label).toBe('CURRENT');
      expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsAfter, open })), 'after review ' + label).toEqual([
        { id: ID, commit: fixHead, review: fixHead },
      ]);
      expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: rowsAfter, open })), 'after trailer ' + label).toEqual([
        { id: ID, commit: fixHead, review: fixHead },
      ]);
    }
  });

  // Value: protects=ranged sibling rows with verified gate dispositions at both raiseHead (d1) and fixHead (d2) clear after
  //   gstack-review-read stamps oldest d1 via showDispositioned, while stale raiseHead-only d1 still fails closed;
  //   fails_when=exact-commit gate authorization rejects showDispositioned d1 display or accepts stale d1 without exact d2;
  //   seam=buildVerifiedGates, isOpenFindingItem, hydratedMatchesStampedRow, hasOpenRowAtOrAfterReview
  test('ranged sibling rows with verified gate dispositions at both raiseHead and fixHead clear while raiseHead-only still blocks', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/y.ts': 'export const y = 2;\n' }, blocker);
    const raiseHead = headOf(g.f);
    const derivedGateFp = 'src/y.ts:1:gate-ranged-derived';
    const derivedGateId = 'G-RD1';
    const inlineGateFp = 'src/y.ts:2:gate-ranged-inline';
    const inlineGateId = 'G-RI1';
    const staleOnlyFp = 'src/y.ts:3:gate-stale-only';
    const staleOnlyId = 'G-SO1';

    const recD1 = ok(g.run('gstack-approvals', ['gate', '--finding', derivedGateFp, '--gate-id', derivedGateId, '--head', raiseHead, '--reason', 'raise-head derived gate', '--words', 'keep d1', '--by', 'Captain Fixture (FX-1)']));
    const d1Approval = recD1.trim().split(' ')[1]!;
    const recD1Inline = ok(g.run('gstack-approvals', ['gate', '--finding', inlineGateFp, '--gate-id', inlineGateId, '--head', raiseHead, '--reason', 'raise-head inline gate', '--words', 'keep d1 inline', '--by', 'Captain Fixture (FX-1)']));
    const d1InlineApproval = recD1Inline.trim().split(' ')[1]!;
    ok(g.run('gstack-approvals', ['gate', '--finding', staleOnlyFp, '--gate-id', staleOnlyId, '--head', raiseHead, '--reason', 'stale only gate', '--words', 'keep stale', '--by', 'Captain Fixture (FX-1)']));

    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice');
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });

    // Log derived --findings sibling at fixHead with range_base: raiseHead
    const derivedFile = path.join(g.f.root, 'ranged-derived-gate.jsonl');
    fs.writeFileSync(derivedFile, JSON.stringify({
      fingerprint: derivedGateFp, gate: 'RH-1', gate_id: derivedGateId, severity: 'CRITICAL', blocking: true, action: 'open',
    }) + '\n');
    const startD = ok(g.run('gstack-review-log', ['--start', 'adversarial-review'])).trim();
    ok(g.run('gstack-review-log', ['--findings', derivedFile, JSON.stringify({
      skill: 'adversarial-review', timestamp: new Date(Date.now() + 1000).toISOString(), via: 'ship', review_scope: 'frozen',
      source: 'outside-voice', phase: 'adversarial', gate: 'informational', range_base: raiseHead, completed: true, converged: false,
    }), '--finish', startD]));

    // Log claimed inline sibling (unattended) at fixHead with range_base: raiseHead
    const unattendedEnv = { GSTACK_APPROVALS_MIRROR: '0', GSTACK_SESSION_KIND: 'unattended' };
    const startI = ok(g.f.run(path.join(BIN, 'gstack-review-log'), ['--start', 'codex-review'], unattendedEnv)).trim();
    ok(g.f.run(path.join(BIN, 'gstack-review-log'), [JSON.stringify({
      skill: 'codex-review', timestamp: new Date(Date.now() + 2000).toISOString(), via: 'ship', review_scope: 'frozen',
      status: 'issues_open', range_base: raiseHead, completed: true, converged: false, issues_found: 1, critical: 1, findings_open: 1, unresolved: 1, critical_gaps: 1,
      findings: [{ fingerprint: inlineGateFp, gate: 'RH-2', gate_id: inlineGateId, severity: 'CRITICAL', blocking: true, action: 'open' }],
    }), '--finish', startI], unattendedEnv));

    const open = [{ id: ID, fingerprint: FP }];
    const withState = <T>(fn: () => T): T => {
      const saved = { GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
      try {
        process.env.GSTACK_STATE_ROOT = g.f.state;
        process.env.GSTACK_HOME = g.f.state;
        return fn();
      } finally {
        if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
        if (saved.GSTACK_HOME === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.GSTACK_HOME;
      }
    };

    // Negative control: with ONLY raiseHead dispositions (d1), both derived and claimed ranged siblings fail closed
    const staleRows = rowsOf(g);
    const staleDerivedOnly = staleRows.filter(r => r.skill !== 'codex-review');
    const staleInlineOnly = staleRows.filter(r => !(r.skill === 'adversarial-review' && r.commit_full === fixHead));
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: staleDerivedOnly, open }))).toEqual([]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: staleDerivedOnly, open }))).toEqual([]);
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: staleInlineOnly, open }))).toEqual([]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: staleInlineOnly, open }))).toEqual([]);

    // Positive control: add exact fixHead dispositions (d2) for both gates; gstack-review-read stamps oldest d1 via showDispositioned
    ok(g.run('gstack-approvals', ['gate', '--finding', derivedGateFp, '--gate-id', derivedGateId, '--head', fixHead, '--reason', 'fix-head derived gate', '--words', 'keep d2', '--by', 'Captain Fixture (FX-1)']));
    ok(g.run('gstack-approvals', ['gate', '--finding', inlineGateFp, '--gate-id', inlineGateId, '--head', fixHead, '--reason', 'fix-head inline gate', '--words', 'keep d2 inline', '--by', 'Captain Fixture (FX-1)']));

    const bothRows = rowsOf(g);
    const derivedRow = bothRows.find(r => r.skill === 'adversarial-review' && r.commit_full === fixHead)!;
    const inlineRow = bothRows.find(r => r.skill === 'codex-review' && r.commit_full === fixHead)!;
    expect(derivedRow.review_freshness?.status).toBe('CURRENT');
    expect(inlineRow.review_freshness?.status).toBe('CURRENT');
    expect(derivedRow.findings[0].disposition).toBe(d1Approval);
    expect(inlineRow.findings[0].disposition).toBe(d1InlineApproval);

    const derivedOnlyRows = bothRows.filter(r => r !== inlineRow);
    const inlineOnlyRows = bothRows.filter(r => r !== derivedRow);
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: derivedOnlyRows, open }))).toEqual([
      { id: ID, commit: fixHead, review: fixHead },
    ]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: derivedOnlyRows, open }))).toEqual([
      { id: ID, commit: fixHead, review: fixHead },
    ]);
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: inlineOnlyRows, open }))).toEqual([
      { id: ID, commit: fixHead, review: fixHead },
    ]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: inlineOnlyRows, open }))).toEqual([
      { id: ID, commit: fixHead, review: fixHead },
    ]);

    // Multi-gate negative control: a ranged sibling carrying one exact-verified gate AND one raiseHead-only gate still blocks
    const mixedRow = {
      ...inlineRow,
      issues_found: 2, critical: 2, findings_open: 2, unresolved: 2, critical_gaps: 2,
      findings: [
        inlineRow.findings[0],
        { fingerprint: staleOnlyFp, gate: 'RH-3', gate_id: staleOnlyId, severity: 'CRITICAL', blocking: true, action: 'open' },
      ],
    };
    const mixedRows = [...bothRows.filter(r => r !== derivedRow && r !== inlineRow), mixedRow];
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: mixedRows, open }))).toEqual([]);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: mixedRows, open }))).toEqual([]);
  });

  // Value: protects=P1 and fixable with blocking:false and action:deferred clear on derived and claimed rows while P0 with
  //   blocking:false and action:deferred still blocks; fails_when=isNonBlockingAllowedSeverity admits P0 or rejects P1/fixable;
  //   seam=isOpenFindingItem, derivedFindingsOpenOrUnreadable
  test('P1 and fixable with blocking:false and action:deferred clear on derived and claimed rows while P0 still blocks', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/y.ts': 'export const y = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice');
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const cleanRows = rowsOf(g);
    const pass2 = cleanRows.find(r => r.skill === 'review' && r.pass === 2)!;
    const open = [{ id: ID, fingerprint: FP }];

    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      ['P1 blocking:false deferred', { fingerprint: 'src/y.ts:1:p1-nb', severity: 'P1', blocking: false, action: 'deferred' }, true],
      ['fixable blocking:false deferred', { fingerprint: 'src/y.ts:2:fix-nb', severity: 'fixable', blocking: false, action: 'deferred' }, true],
      ['P0 blocking:false deferred', { fingerprint: 'src/y.ts:3:p0-nb', severity: 'P0', blocking: false, action: 'deferred' }, false],
    ];
    for (const [label, item, shouldClear] of cases) {
      const fPath = path.join(g.f.root, 'nb-sev-' + label.replace(/[^a-z0-9]+/gi, '-') + '.jsonl');
      fs.writeFileSync(fPath, JSON.stringify(item) + '\n');
      const derivedSibling = {
        skill: 'adversarial-review', via: 'ship', status: 'clean', status_source: 'derived', findings_file: fPath,
        unresolved: 0, issues_found: 1, critical: item.severity === 'P0' ? 1 : 0, critical_gaps: 0,
        findings_total: 1, findings_open: 0, findings_resolved: 1,
        commit_full: fixHead, tree: pass2.tree, completed: true, timestamp: new Date(Date.now() + 1000).toISOString(),
      };
      const claimedSibling = {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found',
        commit_full: fixHead, tree: pass2.tree, completed: true, issues_found: 1, critical: item.severity === 'P0' ? 1 : 0,
        timestamp: new Date(Date.now() + 1000).toISOString(), findings: [item],
      };
      const expectedLen = shouldClear ? 1 : 0;
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, derivedSibling], open }), 'derived review ' + label).toHaveLength(expectedLen);
      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, derivedSibling], open }), 'derived trailer ' + label).toHaveLength(expectedLen);
      expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, claimedSibling], open }), 'claimed review ' + label).toHaveLength(expectedLen);
      expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, claimedSibling], open }), 'claimed trailer ' + label).toHaveLength(expectedLen);
    }
  });

  // Value: protects=gate disposition boundary guards (inflated findings_open, critical_gaps on non-CRITICAL gate, interactive kept,
  //   wrong disposition id, derived findings_total:0 with non-empty inline findings), status:issues_open clearance, and end-to-end
  //   summaryThenWrite with gstack-approvals dispositions; fails_when=boundary mismatch clears or valid gate disposition fails receipt write;
  //   seam=rowHasOpenBlocker, isOpenFindingItem, gstack-ship-receipt write
  test('verified gate disposition boundary guards, status:issues_open clearance, and end-to-end summaryThenWrite', () => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/y.ts': 'export const y = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix x', '--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice');
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    const cleanRows = rowsOf(g);
    const pass2 = cleanRows.find(r => r.skill === 'review' && r.pass === 2)!;
    const open = [{ id: ID, fingerprint: FP }];
    const withState = <T>(fn: () => T): T => {
      const saved = { GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
      try {
        process.env.GSTACK_STATE_ROOT = g.f.state;
        process.env.GSTACK_HOME = g.f.state;
        return fn();
      } finally {
        if (saved.GSTACK_STATE_ROOT === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = saved.GSTACK_STATE_ROOT;
        if (saved.GSTACK_HOME === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = saved.GSTACK_HOME;
      }
    };

    const critGateFp = 'src/y.ts:1:gate-crit-bound';
    const critGateId = 'G-CB1';
    const highGateFp = 'src/y.ts:2:gate-high-bound';
    const highGateId = 'G-HB1';
    const recCrit = ok(g.run('gstack-approvals', ['gate', '--finding', critGateFp, '--gate-id', critGateId, '--head', fixHead, '--reason', 'approved crit gate', '--words', 'keep crit', '--by', 'Captain Fixture (FX-1)']));
    const critApproval = recCrit.trim().split(' ')[1]!;
    ok(g.run('gstack-approvals', ['gate', '--finding', highGateFp, '--gate-id', highGateId, '--head', fixHead, '--reason', 'approved high gate', '--words', 'keep high', '--by', 'Captain Fixture (FX-1)']));

    const emptyFile = path.join(g.f.root, 'empty-gate-bound.jsonl');
    fs.writeFileSync(emptyFile, '');
    const mkSibling = (extra: Record<string, unknown>) => ({
      skill: 'adversarial-review', via: 'ship', status: 'issues_found',
      commit_full: fixHead, tree: pass2.tree, completed: true,
      timestamp: new Date(Date.now() + 1000).toISOString(), ...extra,
    });
    const critGateItem = { fingerprint: critGateFp, gate: 'RH-1', gate_id: critGateId, severity: 'CRITICAL', action: 'open', blocking: true };
    const highGateItem = { fingerprint: highGateFp, gate: 'RH-2', gate_id: highGateId, severity: 'HIGH', action: 'open', blocking: true };

    const blockedCases: Array<[string, Record<string, unknown>]> = [
      ['inflated findings_open:2 with 1 verified gate', { findings_open: 2, issues_found: 1, critical: 1, findings: [critGateItem] }],
      ['critical_gaps:1 on non-CRITICAL gate', { findings_open: 1, critical_gaps: 1, issues_found: 1, critical: 0, findings: [highGateItem] }],
      ['actor:interactive kept gate finding', { findings_open: 0, issues_found: 1, critical: 1, findings: [{ ...critGateItem, action: 'kept', actor: 'interactive', disposition: critApproval }] }],
      ['wrong disposition approval id', { findings_open: 1, issues_found: 1, critical: 1, findings: [{ ...critGateItem, action: 'kept', disposition: 'a-forged000000' }] }],
      ['derived findings_total:0 with non-empty inline findings', {
        status: 'clean', status_source: 'derived', findings_file: emptyFile,
        unresolved: 0, issues_found: 0, critical: 0, critical_gaps: 0, findings_total: 0, findings_open: 0, findings_resolved: 0,
        findings: [{ fingerprint: 'src/y.ts:9:sneaky', severity: 'INFORMATIONAL', action: 'noted', blocking: false }],
      }],
    ];
    for (const [label, extra] of blockedCases) {
      const rows = [...cleanRows, mkSibling(extra)];
      expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows, open })), 'review ' + label).toEqual([]);
      expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows, open })), 'trailer ' + label).toEqual([]);
    }

    // Positive control: status:issues_open with verified CRITICAL gate disposition clears
    const issuesOpenRow = mkSibling({
      status: 'issues_open', findings_open: 1, unresolved: 1, critical_gaps: 1, issues_found: 1, critical: 1,
      findings: [critGateItem],
    });
    expect(withState(() => clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, issuesOpenRow], open }))).toHaveLength(1);
    expect(withState(() => clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...cleanRows, issuesOpenRow], open }))).toHaveLength(1);

    // End-to-end summaryThenWrite with derived gate sibling + gstack-approvals dispositions rendered into PR body
    const derivedGateFile = path.join(g.f.root, 'e2e-gate-bound.jsonl');
    fs.writeFileSync(derivedGateFile, JSON.stringify(critGateItem) + '\n');
    const start = ok(g.run('gstack-review-log', ['--start', 'adversarial-review'])).trim();
    ok(g.run('gstack-review-log', ['--findings', derivedGateFile, JSON.stringify({
      skill: 'adversarial-review', timestamp: new Date(Date.now() + 2000).toISOString(), via: 'ship', review_scope: 'frozen',
      source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true,
    }), '--finish', start]));
    const dispLines = ok(g.run('gstack-approvals', ['dispositions'])).trim();
    expect(dispLines).toContain('approval ' + critApproval);
    fs.writeFileSync(g.body, 'Fixes a thing.\n\n' + dispLines + '\n');
    const { w } = summaryThenWrite(g);
    expect(w.status, w.stderr).toBe(0);
    const receipt = extractReceipt(fs.readFileSync(g.body, 'utf8')).receipt;
    expect(receipt?.cleared_by_trailer).toEqual([{ id: ID, commit: fixHead, review: fixHead }]);
    expect(receipt?.gate_dispositions?.some((d: { approval?: string }) => d.approval === critApproval)).toBe(true);
  });
});

describe('whole-PR pass recognition and range/diff_base fail-closed guards', () => {
  const ownedDirs: string[] = [];
  afterEach(() => {
    for (const dir of ownedDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function git(cwd: string, args: string[]): string {
    const res = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        GIT_AUTHOR_NAME: 'Test Author',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test Author',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    expect(res.status, res.stderr).toBe(0);
    return res.stdout.trim();
  }

  function mkWholePrRepo(opts: { withTrailer?: boolean } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-whole-pr-clearing-'));
    ownedDirs.push(dir);
    git(dir, ['init', '-b', 'main']);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 1;\nexport const other = 1;\n');
    fs.writeFileSync(path.join(dir, 'src', 'base.ts'), 'export const baseVal = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'ancestor A']);
    const ancestorA = git(dir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 2;\nexport const other = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'merge-base B']);
    const mergeBase = git(dir, ['rev-parse', 'HEAD']);

    git(dir, ['checkout', '-b', 'feat/whole-pr-clearing']);
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 3;\nexport const other = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'introduce issue on branch']);
    const h1 = git(dir, ['rev-parse', 'HEAD']);
    const t1 = git(dir, ['rev-parse', 'HEAD^{tree}']);

    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 1;\nexport const other = 1;\n');
    git(dir, ['add', '.']);
    if (opts.withTrailer) {
      git(dir, ['commit', '-m', 'fix prior finding', '--trailer', 'Review-Finding: p1/specialist#1 reader=specialist']);
    } else {
      git(dir, ['commit', '-m', 'fix prior finding']);
    }
    const h2 = git(dir, ['rev-parse', 'HEAD']);
    const t2 = git(dir, ['rev-parse', 'HEAD^{tree}']);

    return { dir, ancestorA, mergeBase, h1, t1, h2, t2 };
  }

  const mkOpenRow = (h1: string, t1: string) => ({
    skill: 'review',
    via: 'ship',
    pass: 1,
    status: 'issues_found',
    completed: true,
    converged: false,
    timestamp: '2026-12-16T23:00:00Z',
    commit_full: h1,
    tree: t1,
    review_scope: 'frozen',
    review_binding: { state: 'verified', started_at: '2026-12-16T22:59:00Z', start_wtree: t1, end_wtree: t1 },
    findings: [
      {
        fingerprint: 'src/app.ts:1:wrong-value',
        ledger_id: 'p1/specialist#1',
        severity: 'high',
        blocking: true,
        action: 'open',
      },
    ],
  });

  const mkCleanRow = (commit: string, tree: string, overrides: Record<string, unknown> = {}) => ({
    skill: 'review',
    via: 'ship',
    pass: 2,
    status: 'clean',
    issues_found: 0,
    critical: 0,
    completed: true,
    converged: true,
    timestamp: '2026-12-17T00:05:00Z',
    commit_full: commit,
    tree,
    review_scope: 'frozen',
    review_binding: { state: 'verified', started_at: '2026-12-17T00:04:00Z', start_wtree: tree, end_wtree: tree },
    findings: [],
    ...overrides,
  });

  const WHOLE_OPEN = [{ id: 'p1/specialist#1', fingerprint: 'src/app.ts:1:wrong-value' }];

  test('positive: clearByReview recognizes whole-PR passes via diff_base === mergeBase or range_base === mergeBase', () => {
    const f = mkWholePrRepo();
    const openRow = mkOpenRow(f.h1, f.t1);

    // 1. Explicit diff_base === mergeBase with non-null branch range_base (frozen scope)
    const withDiffBase = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase });
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, withDiffBase], open: WHOLE_OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: f.h2 },
    ]);

    // 2. range_base itself equals mergeBase (no explicit diff_base)
    const rangeIsMergeBase = mkCleanRow(f.h2, f.t2, { range_base: f.mergeBase });
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, rangeIsMergeBase], open: WHOLE_OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: f.h2 },
    ]);

    // 3. review_scope === 'all' clears when effective diff covers mergeBase (diff_base === mergeBase or range_base === null)
    const scopeAllWithDiffBase = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase, review_scope: 'all' });
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, scopeAllWithDiffBase], open: WHOLE_OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: f.h2 },
    ]);
    const scopeAllNullRange = mkCleanRow(f.h2, f.t2, { range_base: null, review_scope: 'all' });
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, scopeAllNullRange], open: WHOLE_OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: f.h2 },
    ]);

    // 4. Explicit scope: 'full' with abbreviated and uppercase commit OIDs
    const shortUpper = mkCleanRow(f.h2, f.t2, {
      scope: 'full',
      range_base: f.h1.slice(0, 12),
      diff_base: f.mergeBase.toUpperCase(),
    });
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, shortUpper], open: WHOLE_OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: f.h2 },
    ]);
  });

  test('positive + negative: post-review base merge and RANGE_BASE_MOVED keep exact review-commit merge-base matching', () => {
    const f = mkWholePrRepo();
    git(f.dir, ['checkout', 'main']);
    fs.writeFileSync(path.join(f.dir, 'src', 'base.ts'), 'export const baseVal = 2;\n');
    git(f.dir, ['add', '.']);
    git(f.dir, ['commit', '-m', 'advance main']);
    const m2 = git(f.dir, ['rev-parse', 'HEAD']);

    git(f.dir, ['checkout', 'feat/whole-pr-clearing']);
    git(f.dir, ['merge', '--no-edit', 'main']);
    const h3 = git(f.dir, ['rev-parse', 'HEAD']);
    const t3 = git(f.dir, ['rev-parse', 'HEAD^{tree}']);

    const openRow = mkOpenRow(f.h1, f.t1);

    // Review at h2 used h2's exact merge-base (f.mergeBase) before main merged at h3 -> clears.
    const validPriorBase = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase });
    expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [openRow, validPriorBase], open: WHOLE_OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: f.h2 },
    ]);

    // RANGE_BASE_MOVED: review at h3 (after base merge) has range_base=h1 (pre-merge branch commit) and diff_base=m2 (h3's merge-base) -> clears.
    const rangeBaseMoved = mkCleanRow(h3, t3, { pass: 3, range_base: f.h1, diff_base: m2 });
    expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [openRow, rangeBaseMoved], open: WHOLE_OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: h3 },
    ]);

    // Stacked-PR RANGE_BASE_MOVED: prior range_base (f.mergeBase) is now an ancestor of baseRef (m2), while diff_base === m2 proves whole-PR coverage -> clears.
    const stackedMoved = mkCleanRow(h3, t3, { pass: 3, range_base: f.mergeBase, diff_base: m2 });
    expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [openRow, stackedMoved], open: WHOLE_OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: h3 },
    ]);

    // Unmerged future base commit m2 on a review at h2 (where merge-base was f.mergeBase) -> fails closed.
    const futureDiffBase = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: m2 });
    expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [openRow, futureDiffBase], open: WHOLE_OPEN })).toEqual([]);
    const futureRangeAll = mkCleanRow(f.h2, f.t2, { review_scope: 'all', range_base: m2 });
    expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [openRow, futureRangeAll], open: WHOLE_OPEN })).toEqual([]);
  });

  test('negative: partial diff_base, cancelling ancestor, relative refs, non-allowlisted scopes, blank diff_base, and orphan baseRef all fail closed in clearByReview', () => {
    const f = mkWholePrRepo();
    const openRow = mkOpenRow(f.h1, f.t1);

    // Extra commit h3 so relative ref 'HEAD~3' drifts from ancestorA (at h2) onto mergeBase (at h3).
    fs.writeFileSync(path.join(f.dir, 'src', 'other.ts'), 'export const extra = 1;\n');
    git(f.dir, ['add', '.']);
    git(f.dir, ['commit', '-m', 'advance branch HEAD to h3']);
    const h3 = git(f.dir, ['rev-parse', 'HEAD']);
    expect(git(f.dir, ['rev-parse', 'HEAD~3'])).toBe(f.mergeBase);

    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['partial diff_base under review_scope=all', { review_scope: 'all', range_base: f.h1, diff_base: f.h1 }, f.h2],
      ['partial diff_base with null range_base', { review_scope: 'frozen', range_base: null, diff_base: f.h1 }, f.h2],
      ['branch range_base under review_scope=frozen', { review_scope: 'frozen', range_base: f.h1 }, f.h2],
      ['branch range_base under review_scope=diff-plus-blocking', { review_scope: 'diff-plus-blocking', range_base: f.h1 }, f.h2],
      ['partial branch range_base under review_scope=all without diff_base', { review_scope: 'all', range_base: f.h1 }, f.h2],
      ['branch range_base under review_scope=scoped', { review_scope: 'scoped', range_base: f.h1 }, f.h2],
      ['null range_base under review_scope=scoped', { review_scope: 'scoped', range_base: null }, f.h2],
      ['mergeBase diff_base under review_scope=scoped', { review_scope: 'scoped', range_base: f.h1, diff_base: f.mergeBase }, f.h2],
      ['mergeBase diff_base under review_scope=fix-range', { review_scope: 'fix-range', range_base: f.h1, diff_base: f.mergeBase }, f.h2],
      ['uppercase/unknown review_scope SCOPED', { review_scope: 'SCOPED', range_base: null }, f.h2],
      ['unknown review_scope targeted', { review_scope: 'targeted', range_base: null }, f.h2],
      ['scope=scoped even with mergeBase diff_base', { scope: 'scoped', review_scope: 'all', range_base: f.h1, diff_base: f.mergeBase }, f.h2],
      ['scope=fix-range even with mergeBase diff_base', { scope: 'fix-range', review_scope: 'all', range_base: f.h1, diff_base: f.mergeBase }, f.h2],
      ['uppercase scope=SCOPED', { scope: 'SCOPED', range_base: null }, f.h2],
      ['non-null fix_base rejects clearing', { fix_base: f.h1, range_base: null }, f.h2],
      ['empty string fix_base rejects clearing', { fix_base: '', range_base: null }, f.h2],
      ['non-string scope rejects clearing', { scope: 123, range_base: null }, f.h2],
      ['non-string review_scope rejects clearing', { review_scope: 123, range_base: null }, f.h2],
      ['non-commit tree SHA as diff_base fails closed', { range_base: f.h1, diff_base: f.t2 }, f.h2],
      ['non-commit tree SHA as range_base fails closed', { range_base: f.t2, review_scope: 'all' }, f.h2],
      ['empty string diff_base fails closed', { review_scope: 'all', range_base: null, diff_base: '' }, f.h2],
      ['whitespace diff_base fails closed', { review_scope: 'all', range_base: f.h1, diff_base: '   ' }, f.h2],
      ['empty string range_base fails closed', { review_scope: 'frozen', range_base: '', diff_base: f.mergeBase }, f.h2],
      ['unresolvable diff_base with null range_base', { review_scope: 'all', range_base: null, diff_base: 'not-a-commit' }, f.h2],
      ['flag-like diff_base', { review_scope: 'all', range_base: f.h1, diff_base: '--all' }, f.h2],
      ['non-string diff_base number', { review_scope: 'all', range_base: null, diff_base: 123 }, f.h2],
      ['non-string diff_base empty array', { review_scope: 'all', range_base: null, diff_base: [] }, f.h2],
      ['relative ref HEAD~3 drifting onto mergeBase', { review_scope: 'frozen', range_base: f.h1, diff_base: 'HEAD~3' }, h3],
      ['symbolic ref main as diff_base', { review_scope: 'frozen', range_base: f.h1, diff_base: 'main' }, f.h2],
      ['symbolic ref main as range_base', { review_scope: 'frozen', range_base: 'main' }, f.h2],
      ['cancelling ancestorA diff_base with branch range_base', { range_base: f.h1, diff_base: f.ancestorA }, f.h2],
      ['cancelling ancestorA diff_base with null range_base', { range_base: null, diff_base: f.ancestorA }, f.h2],
      ['cancelling ancestorA diff_base with review_scope=all', { review_scope: 'all', range_base: f.h1, diff_base: f.ancestorA }, f.h2],
      ['cancelling ancestorA range_base under frozen', { review_scope: 'frozen', range_base: f.ancestorA }, f.h2],
      ['cancelling ancestorA range_base under review_scope=all', { review_scope: 'all', range_base: f.ancestorA }, f.h2],
      ['range_base === fix with no diff_base', { range_base: f.h2 }, f.h2],
      ['range_base === fix under review_scope=all with no diff_base', { review_scope: 'all', range_base: f.h2 }, f.h2],
      ['range_base === h3 (not ancestor of reviewCommit h2) even with mergeBase diff_base', { range_base: h3, diff_base: f.mergeBase }, h3],
    ];

    for (const [label, overrides, headSha] of cases) {
      const candidate = mkCleanRow(f.h2, f.t2, overrides);
      expect(
        clearByReview(f.dir, { head: headSha, baseRef: 'main', rows: [openRow, candidate], open: WHOLE_OPEN }),
        label,
      ).toEqual([]);
    }

    // Untouched finding line fails closed even with exact merge-base diff_base.
    const untouchedOpen = {
      ...openRow,
      findings: [{ fingerprint: 'src/app.ts:2:untouched', ledger_id: 'p1/specialist#2', severity: 'high', blocking: true, action: 'open' }],
    };
    const validWhole = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase });
    expect(clearByReview(f.dir, {
      head: f.h2, baseRef: 'main', rows: [untouchedOpen, validWhole],
      open: [{ id: 'p1/specialist#2', fingerprint: 'src/app.ts:2:untouched' }],
    })).toEqual([]);

    // Orphan baseRef (no common merge-base) fails closed even with null range_base or review_scope=all.
    git(f.dir, ['checkout', '--orphan', 'orphan-base']);
    git(f.dir, ['rm', '-rf', '.']);
    fs.writeFileSync(path.join(f.dir, 'README.md'), 'orphan\n');
    git(f.dir, ['add', '.']);
    git(f.dir, ['commit', '-m', 'orphan commit']);
    git(f.dir, ['checkout', 'feat/whole-pr-clearing']);
    expect(clearByReview(f.dir, {
      head: f.h2, baseRef: 'orphan-base', rows: [openRow, mkCleanRow(f.h2, f.t2, { range_base: null })], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByReview(f.dir, {
      head: f.h2, baseRef: 'orphan-base', rows: [openRow, mkCleanRow(f.h2, f.t2, { range_base: f.h1, review_scope: 'all' })], open: WHOLE_OPEN,
    })).toEqual([]);
  });

  test('clearByTrailer: validates diff_base, range_base ancestry, HEX_COMMIT, and allowlisted scopes fail-closed', () => {
    const f = mkWholePrRepo({ withTrailer: true });
    // Advance main with an unmerged commit m2.
    git(f.dir, ['checkout', 'main']);
    fs.writeFileSync(path.join(f.dir, 'src', 'base.ts'), 'export const baseVal = 9;\n');
    git(f.dir, ['add', '.']);
    git(f.dir, ['commit', '-m', 'unmerged main commit']);
    const m2 = git(f.dir, ['rev-parse', 'HEAD']);
    git(f.dir, ['checkout', 'feat/whole-pr-clearing']);

    const openRow = mkOpenRow(f.h1, f.t1);

    // Positive controls for clearByTrailer:
    expect(clearByTrailer(f.dir, {
      head: f.h2, baseRef: 'main', rows: [openRow, mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase })], open: WHOLE_OPEN,
    })).toEqual([{ id: 'p1/specialist#1', commit: f.h2, review: f.h2 }]);
    expect(clearByTrailer(f.dir, {
      head: f.h2, baseRef: 'main', rows: [openRow, mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.h1 })], open: WHOLE_OPEN,
    })).toEqual([{ id: 'p1/specialist#1', commit: f.h2, review: f.h2 }]);
    expect(clearByTrailer(f.dir, {
      head: f.h2, baseRef: 'main', rows: [openRow, mkCleanRow(f.h2, f.t2, { range_base: null, diff_base: f.mergeBase })], open: WHOLE_OPEN,
    })).toEqual([{ id: 'p1/specialist#1', commit: f.h2, review: f.h2 }]);

    // Negative controls for clearByTrailer:
    const badTrailerCases: Array<[string, Record<string, unknown>]> = [
      ['range_base === fix with partial diff_base', { range_base: f.h2, diff_base: f.h1 }],
      ['range_base === fix with no diff_base', { range_base: f.h2 }],
      ['range_base === fix with unmerged m2 diff_base', { range_base: f.h2, diff_base: m2 }],
      ['unmerged m2 range_base even with mergeBase diff_base', { range_base: m2, diff_base: f.mergeBase }],
      ['range_base === h1 with unmerged m2 diff_base', { range_base: f.h1, diff_base: m2 }],
      ['range_base === h1 with cancelling ancestorA diff_base', { range_base: f.h1, diff_base: f.ancestorA }],
      ['range_base === ancestorA with no diff_base', { range_base: f.ancestorA }],
      ['range_base === m2 with no diff_base', { range_base: m2 }],
      ['blank diff_base', { range_base: f.h1, diff_base: '' }],
      ['invalid diff_base', { range_base: f.h1, diff_base: 'bad' }],
      ['relative ref diff_base', { range_base: f.h1, diff_base: 'HEAD~1' }],
      ['review_scope=scoped', { review_scope: 'scoped', range_base: null }],
      ['review_scope=fix-range', { review_scope: 'fix-range', range_base: null }],
      ['review_scope=SCOPED', { review_scope: 'SCOPED', range_base: null }],
      ['fix_base set', { fix_base: f.h1, range_base: null }],
      ['fix_base empty string', { fix_base: '', range_base: null }],
      ['diff_base === fix with branch range_base', { range_base: f.h1, diff_base: f.h2 }],
      ['non-commit tree SHA diff_base', { range_base: f.h1, diff_base: f.t2 }],
    ];
    for (const [label, overrides] of badTrailerCases) {
      expect(
        clearByTrailer(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, mkCleanRow(f.h2, f.t2, overrides)], open: WHOLE_OPEN }),
        label,
      ).toEqual([]);
    }
  });

  test('negative: hex-named mutable tags/branches never resolve as commit OIDs in range bounds or sibling open-row checks', () => {
    const f = mkWholePrRepo({ withTrailer: true });
    const openRow = mkOpenRow(f.h1, f.t1);
    const hexLongTag = 'a'.repeat(44);
    git(f.dir, ['tag', '20261217', f.mergeBase]);
    git(f.dir, ['branch', 'deadbeef', f.mergeBase]);
    git(f.dir, ['branch', 'CAFEBABE', f.mergeBase]);
    git(f.dir, ['tag', hexLongTag, f.mergeBase]);

    for (const refName of ['20261217', 'deadbeef', 'DEADBEEF', 'CAFEBABE', hexLongTag]) {
      expect(
        clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: refName })], open: WHOLE_OPEN }),
        `clearByReview diff_base=${refName}`,
      ).toEqual([]);
      expect(
        clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, mkCleanRow(f.h2, f.t2, { range_base: refName, review_scope: 'all' })], open: WHOLE_OPEN }),
        `clearByReview range_base=${refName}`,
      ).toEqual([]);
      expect(
        clearByTrailer(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: refName })], open: WHOLE_OPEN }),
        `clearByTrailer diff_base=${refName}`,
      ).toEqual([]);
      expect(
        clearByTrailer(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, mkCleanRow(f.h2, f.t2, { range_base: refName })], open: WHOLE_OPEN }),
        `clearByTrailer range_base=${refName}`,
      ).toEqual([]);
    }

    // Later open voice row whose short commit matches a hex-named tag/branch stays unanchored (fail-closed), never dropped.
    const cleanRow = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase });
    for (const refName of ['20261217', 'deadbeef', 'DEADBEEF', 'CAFEBABE']) {
      const laterOpenVoice = {
        skill: 'codex-review',
        via: 'ship',
        completed: true,
        timestamp: '2026-12-17T00:10:00Z',
        commit: refName,
        status: 'issues_found',
        issues_found: 1,
        critical: 1,
        findings_open: 1,
        findings: [{ fingerprint: 'src/sec.ts:1:security', path: 'src/sec.ts', line: 1, severity: 'CRITICAL', action: 'open', blocking: true }],
      };
      expect(
        clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, cleanRow, laterOpenVoice], open: WHOLE_OPEN }),
        `clearByReview laterOpenVoice commit=${refName}`,
      ).toEqual([]);
      expect(
        clearByTrailer(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, cleanRow, laterOpenVoice], open: WHOLE_OPEN }),
        `clearByTrailer laterOpenVoice commit=${refName}`,
      ).toEqual([]);
    }

    // Colliding tag named after reviewCommit's short SHA must NOT shadow the real commit OID in ODB:
    // earlier-indexed sibling open voice row at reviewCommit still matches samePoint and blocks clearing.
    git(f.dir, ['tag', f.h2.slice(0, 8), f.mergeBase]);
    git(f.dir, ['tag', f.mergeBase.slice(0, 8), f.h1]);
    const earlierSiblingVoice = {
      skill: 'codex-review',
      via: 'ship',
      completed: true,
      timestamp: '2026-12-17T00:03:50Z',
      commit: f.h2.slice(0, 8),
      status: 'issues_found',
      issues_found: 1,
      critical: 1,
      findings_open: 1,
      findings: [{ fingerprint: 'src/sec.ts:1:security', path: 'src/sec.ts', line: 1, severity: 'CRITICAL', action: 'open', blocking: true }],
    };
    expect(clearByReview(f.dir, {
      head: f.h2, baseRef: 'main', rows: [openRow, earlierSiblingVoice, cleanRow], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByTrailer(f.dir, {
      head: f.h2, baseRef: 'main', rows: [openRow, earlierSiblingVoice, cleanRow], open: WHOLE_OPEN,
    })).toEqual([]);
    // Positive control: abbreviated diff_base still resolves to mergeBase from ODB even when a tag shares its 8-char prefix.
    expect(clearByReview(f.dir, {
      head: f.h2, baseRef: 'main', rows: [openRow, mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase.slice(0, 8) })], open: WHOLE_OPEN,
    })).toEqual([{ id: 'p1/specialist#1', commit: f.h2, review: f.h2 }]);
  });

  test('positive + negative: Pass 3+ whole-PR diff_base === mergeBase clears when range_base >= fix, while partial ranges fail closed', () => {
    const f = mkWholePrRepo({ withTrailer: true });
    const openRow = mkOpenRow(f.h1, f.t1);

    fs.writeFileSync(path.join(f.dir, 'src', 'extra1.ts'), 'export const e1 = 1;\n');
    git(f.dir, ['add', '.']);
    git(f.dir, ['commit', '-m', 'follow-up h3']);
    const h3 = git(f.dir, ['rev-parse', 'HEAD']);
    const t3 = git(f.dir, ['rev-parse', 'HEAD^{tree}']);

    fs.writeFileSync(path.join(f.dir, 'src', 'extra2.ts'), 'export const e2 = 2;\n');
    git(f.dir, ['add', '.']);
    git(f.dir, ['commit', '-m', 'follow-up h4']);
    const h4 = git(f.dir, ['rev-parse', 'HEAD']);
    const t4 = git(f.dir, ['rev-parse', 'HEAD^{tree}']);

    // Positive: Pass 3+ whole-PR clean pass (diff_base === mergeBase) clears even when range_base === fix (h2) or range_base > fix (h3).
    expect(clearByReview(f.dir, {
      head: h3, baseRef: 'main', rows: [openRow, mkCleanRow(h3, t3, { pass: 3, range_base: f.h2, diff_base: f.mergeBase })], open: WHOLE_OPEN,
    })).toEqual([{ id: 'p1/specialist#1', commit: f.h2, review: h3 }]);
    expect(clearByTrailer(f.dir, {
      head: h3, baseRef: 'main', rows: [openRow, mkCleanRow(h3, t3, { pass: 3, range_base: f.h2, diff_base: f.mergeBase })], open: WHOLE_OPEN,
    })).toEqual([{ id: 'p1/specialist#1', commit: f.h2, review: h3 }]);
    expect(clearByReview(f.dir, {
      head: h4, baseRef: 'main', rows: [openRow, mkCleanRow(h4, t4, { pass: 4, range_base: h3, diff_base: f.mergeBase })], open: WHOLE_OPEN,
    })).toEqual([{ id: 'p1/specialist#1', commit: f.h2, review: h4 }]);
    expect(clearByTrailer(f.dir, {
      head: h4, baseRef: 'main', rows: [openRow, mkCleanRow(h4, t4, { pass: 4, range_base: h3, diff_base: f.mergeBase })], open: WHOLE_OPEN,
    })).toEqual([{ id: 'p1/specialist#1', commit: f.h2, review: h4 }]);

    // Negative: without diff_base === mergeBase, partial range_base >= fix fails closed in both clearByReview and clearByTrailer.
    expect(clearByReview(f.dir, {
      head: h3, baseRef: 'main', rows: [openRow, mkCleanRow(h3, t3, { range_base: f.h2 })], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByTrailer(f.dir, {
      head: h3, baseRef: 'main', rows: [openRow, mkCleanRow(h3, t3, { range_base: f.h2 })], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByReview(f.dir, {
      head: h4, baseRef: 'main', rows: [openRow, mkCleanRow(h4, t4, { range_base: h3, review_scope: 'all' })], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByTrailer(f.dir, {
      head: h4, baseRef: 'main', rows: [openRow, mkCleanRow(h4, t4, { range_base: h3 })], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByTrailer(f.dir, {
      head: h4, baseRef: 'main', rows: [openRow, mkCleanRow(h4, t4, { range_base: h3, diff_base: f.h1 })], open: WHOLE_OPEN,
    })).toEqual([]);
    // Negative: even with diff_base === mergeBase, range_base after reviewCommit (h4 > h3) fails closed.
    expect(clearByReview(f.dir, {
      head: h4, baseRef: 'main', rows: [openRow, mkCleanRow(h3, t3, { range_base: h4, diff_base: f.mergeBase })], open: WHOLE_OPEN,
    })).toEqual([]);
  });

  test('negative: side-branch merge omitting fix diff and criss-cross merge pre-merge-base ancestors fail closed', () => {
    // 1. Side-branch merge M = merge(h2, s1) where s1 already has h2's app.ts state -> git diff s1..M is empty.
    const f = mkWholePrRepo({ withTrailer: true });
    const openRow = mkOpenRow(f.h1, f.t1);

    git(f.dir, ['checkout', '-b', 'side-branch', f.h1]);
    fs.writeFileSync(path.join(f.dir, 'src', 'app.ts'), 'export const value = 1;\nexport const other = 1;\n');
    git(f.dir, ['add', '.']);
    git(f.dir, ['commit', '-m', 'side commit matching fix state']);
    const s1 = git(f.dir, ['rev-parse', 'HEAD']);

    git(f.dir, ['checkout', 'feat/whole-pr-clearing']);
    git(f.dir, ['merge', '--no-edit', 'side-branch']);
    const mHead = git(f.dir, ['rev-parse', 'HEAD']);
    const mTree = git(f.dir, ['rev-parse', 'HEAD^{tree}']);
    expect(git(f.dir, ['diff', s1, mHead])).toBe('');

    expect(clearByTrailer(f.dir, {
      head: mHead, baseRef: 'main', rows: [openRow, mkCleanRow(mHead, mTree, { range_base: s1 })], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByReview(f.dir, {
      head: mHead, baseRef: 'main', rows: [openRow, mkCleanRow(mHead, mTree, { range_base: s1, review_scope: 'all' })], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByTrailer(f.dir, {
      head: mHead, baseRef: 'main', rows: [openRow, mkCleanRow(mHead, mTree, { range_base: s1, diff_base: f.h1 })], open: WHOLE_OPEN,
    })).toEqual([]);
    // Positive control on the merge commit: diff_base=mergeBase covers the full PR diff (mergeBase..mHead).
    expect(clearByReview(f.dir, {
      head: mHead, baseRef: 'main', rows: [openRow, mkCleanRow(mHead, mTree, { range_base: s1, diff_base: f.mergeBase })], open: WHOLE_OPEN,
    })).toEqual([{ id: 'p1/specialist#1', commit: f.h2, review: mHead }]);

    // 2. Criss-cross merge with two merge-bases: pre-merge-base ancestors on main (via either merge-base) fail closed.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-crisscross-clearing-'));
    ownedDirs.push(dir);
    git(dir, ['init', '-b', 'main']);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'root']);
    const rootSha = git(dir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'a1']);
    const a1 = git(dir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 2;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'c1']);
    const c1 = git(dir, ['rev-parse', 'HEAD']);

    git(dir, ['checkout', '-b', 'feat/cc', rootSha]);
    fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const b = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'b1']);
    const b1 = git(dir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const b = 2;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'c2']);
    const c2 = git(dir, ['rev-parse', 'HEAD']);

    git(dir, ['checkout', 'main']);
    git(dir, ['merge', '--no-edit', c2]);
    git(dir, ['checkout', 'feat/cc']);
    git(dir, ['merge', '--no-edit', c1]);

    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 3;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'raise on cc branch']);
    const ccH1 = git(dir, ['rev-parse', 'HEAD']);
    const ccT1 = git(dir, ['rev-parse', 'HEAD^{tree}']);

    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 4;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'fix on cc branch', '--trailer', 'Review-Finding: p1/specialist#1 reader=specialist']);
    const ccH2 = git(dir, ['rev-parse', 'HEAD']);
    const ccT2 = git(dir, ['rev-parse', 'HEAD^{tree}']);

    const allMbs = git(dir, ['merge-base', '--all', 'main', ccH2]).split('\n').filter(Boolean);
    expect(allMbs.length).toBe(2);
    const primaryMb = git(dir, ['merge-base', 'main', ccH2]);
    const ccOpen = mkOpenRow(ccH1, ccT1);

    // Criss-cross merges have no unique merge-base (git merge-base --all returns >=2):
    // every candidate bound (including primaryMb, null range_base, and stale ancestors) fails closed in both routes.
    for (const bound of [rootSha, a1, b1, c1, c2]) {
      expect(
        clearByTrailer(dir, { head: ccH2, baseRef: 'main', rows: [ccOpen, mkCleanRow(ccH2, ccT2, { range_base: bound })], open: WHOLE_OPEN }),
        `clearByTrailer crisscross range_base=${bound}`,
      ).toEqual([]);
      expect(
        clearByReview(dir, { head: ccH2, baseRef: 'main', rows: [ccOpen, mkCleanRow(ccH2, ccT2, { range_base: bound, review_scope: 'all' })], open: WHOLE_OPEN }),
        `clearByReview crisscross range_base=${bound}`,
      ).toEqual([]);
    }
    expect(clearByReview(dir, {
      head: ccH2, baseRef: 'main', rows: [ccOpen, mkCleanRow(ccH2, ccT2, { range_base: ccH1, diff_base: primaryMb })], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByReview(dir, {
      head: ccH2, baseRef: 'main', rows: [ccOpen, mkCleanRow(ccH2, ccT2, { range_base: null })], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByTrailer(dir, {
      head: ccH2, baseRef: 'main', rows: [ccOpen, mkCleanRow(ccH2, ccT2, { range_base: null })], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByTrailer(dir, {
      head: ccH2, baseRef: 'main', rows: [ccOpen, mkCleanRow(ccH2, ccT2, { range_base: ccH1, diff_base: primaryMb })], open: WHOLE_OPEN,
    })).toEqual([]);

    // 3. Unresolvable secondary raising-row commit_full fails closed in both clearByTrailer and clearByReview.
    const missingCommit = '0'.repeat(40);
    const missingRaiseRow = {
      ...openRow,
      timestamp: '2026-12-16T22:50:00Z',
      commit_full: missingCommit,
      review_binding: { state: 'verified', started_at: '2026-12-16T22:49:00Z', start_wtree: f.t1, end_wtree: f.t1 },
    };
    const validCleanAtH2 = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase });
    expect(clearByTrailer(f.dir, {
      head: f.h2, baseRef: 'main', rows: [missingRaiseRow, openRow, validCleanAtH2], open: WHOLE_OPEN,
    })).toEqual([]);
    expect(clearByReview(f.dir, {
      head: f.h2, baseRef: 'main', rows: [missingRaiseRow, openRow, validCleanAtH2], open: WHOLE_OPEN,
    })).toEqual([]);

    // 4. Protected findings (one_way, data-loss, sql-injection, tagless gate-integrity, and id-only security reader) fail closed on clearByTrailer/clearByReview.
    for (const [label, patch, fp] of [
      ['one_way:true', { one_way: true }, 'src/app.ts:1:logic'],
      ['category:data-loss', { category: 'data-loss' }, 'src/app.ts:1:data-loss'],
      ['category:sql-injection', { category: 'sql-injection' }, 'src/app.ts:1:sql-injection'],
      ['tagless gate-integrity', { category: 'gate-integrity' }, 'src/app.ts:1:gate-integrity'],
      ['id-only security reader', { id: 'specialist/security#1' }, 'src/app.ts:1:bug'],
    ] as const) {
      const protOpenRow = {
        ...openRow,
        findings: [{ ledger_id: 'p1/specialist#1', fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'open', ...patch }],
      };
      const protOpen = [{ id: 'p1/specialist#1', fingerprint: fp }];
      expect(clearByTrailer(f.dir, { head: f.h2, baseRef: 'main', rows: [protOpenRow, validCleanAtH2], open: protOpen }), 'clearByTrailer ' + label).toEqual([]);
      const rawOpenRow = { ...openRow, findings: [{ fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'open', ...patch }] };
      expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [rawOpenRow, validCleanAtH2], open: [{ id: fp, fingerprint: fp }] }), 'clearByReview raw ' + label).toEqual([]);
      if (label === 'tagless gate-integrity') {
        expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [protOpenRow, validCleanAtH2], open: protOpen }), 'clearByReview ledger gate-integrity').toEqual([]);
      }
    }

    // 5. collectFindingPaths honors f.file and f.cause.file: post-review edit to a guarded f.file / f.cause.file invalidates clearByReview while untouched sibling still clears
    git(f.dir, ['checkout', '-q', f.h2]);
    fs.writeFileSync(path.join(f.dir, 'src', 'cause.ts'), 'export const c = 2;\n');
    git(f.dir, ['add', '.']);
    git(f.dir, ['commit', '-qm', 'post-review edit to cause.ts']);
    const h3 = git(f.dir, ['rev-parse', 'HEAD']);
    expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [openRow, validCleanAtH2], open: WHOLE_OPEN }).length).toBe(1);
    for (const [label, patch] of [
      ['f.file', { file: 'src/cause.ts' }],
      ['f.cause.file', { cause: { file: 'src/cause.ts', line: 1 } }],
    ] as const) {
      const guardedRow = {
        ...openRow,
        findings: [{ ledger_id: 'p1/specialist#1', fingerprint: 'src/app.ts:1:logic', severity: 'CRITICAL', blocking: true, action: 'open', ...patch }],
      };
      expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [guardedRow, validCleanAtH2], open: [{ id: 'p1/specialist#1', fingerprint: 'src/app.ts:1:logic' }] }), label).toEqual([]);
    }
  });

  test('p4 specialist-batched #1: fixed contradictory rank-4 finding clears while open/noted still fail closed', () => {
    const f = mkWholePrRepo({ withTrailer: false });
    const openRow = mkOpenRow(f.h1, f.t1);
    const makeRow = (action: string) => mkCleanRow(f.h2, f.t2, {
      range_base: f.h1, diff_base: f.mergeBase,
      findings: [{
        fingerprint: 'src/app.ts:9:contra', severity_tier: 'critical',
        stated: { blocks: 'no' }, blocking: true, action,
      }],
    });
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, makeRow('fixed')], open: WHOLE_OPEN }).length).toBe(1);
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, makeRow('noted')], open: WHOLE_OPEN })).toEqual([]);
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, makeRow('open')], open: WHOLE_OPEN })).toEqual([]);
    const authNotedContra = mkCleanRow(f.h2, f.t2, {
      range_base: f.h1, diff_base: f.mergeBase,
      findings: [{
        fingerprint: 'src/app.ts:9:contra', severity_tier: 'critical',
        stated: { blocks: 'no' }, blocking: false, action: 'noted',
        authorized_nonblocking_note: true,
      }],
    });
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, authNotedContra], open: WHOLE_OPEN })).toEqual([]);
  });
});


