/**
 * #4597: an open blocker closes at write, with no owner ruling, when a fix commit carries its Review-Finding trailer and a later
 * complete full review read the branch clean (lib/review-trailer-clearing.ts). Moved from the fix-check clearing tests when
 * GST-3562 part 4 removed the granted fix-check route; the fixtures are synthetic and follow #4597's shape, not its bytes.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchRoundsPath, recordBranchStop } from '../lib/branch-review-rounds';
import { checkReviewSummary } from '../lib/review-eligibility';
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
  //   verify real files fail-closed (rejecting unread, missing, tampered, and unfixed deferred/rejected CRITICAL items),
  //   and short-commit / descendant / post-review stop controls stay fail-closed;
  //   fails_when=gstack-ship-receipt write or checkReviewSummary refuses a cleanly verified fixed security finding, OR
  //   clearByTrailer / non-clean status / path-shaped ledger_id / unverified clean derived --findings / findings_unread /
  //   unruled deferred CRITICAL / short-commit numeric voice / descendant open review / post-review source:stop bypasses enforcement;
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
    // Before whole-PR clean review, write still refuses.
    expect(summaryThenWrite(g).w.status).toBe(3);

    // Completed whole-PR review (range_base: null) + clean voice row at descendant HEAD.
    logRow(g, 'review', { pass: 2, range_base: null, ...CLEAN });
    logRow(g, 'adversarial-review', { status: 'clean', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, findings: [] });
    const rows = rowsOf(g);
    const open = [{ id: secId, fingerprint: secFp }];

    // clearByTrailer MUST keep excluding security findings even with a matching Review-Finding trailer + clean review.
    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows, open })).toEqual([]);
    // clearByReview clears the ledger-identified security finding after line change + clean whole-PR review.
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows, open })).toEqual([
      { id: secId, commit: fixHead, review: fixHead },
    ]);

    // End-to-end gstack-ship-receipt write succeeds with zero raw path:line:security leaks in the public body.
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

    // Positive controls: allowlisted case-insensitive 'PASSED' status, legitimate Step-11 adversarial-review
    // with status='issues_found' containing only below-floor noted/fixed findings, and inline rows
    // with disposition:'fixed' or status:'resolved' (no action field) MUST NOT falsely block clearing.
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
    ])).toHaveLength(1);

    // Negative controls on cleanReviewOf allowlist & finding semantics:
    // (a) Non-allowlisted statuses ('stopped', 'ISSUES_FOUND', 'unavailable') and non-zero issues_found/critical/unread reject.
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
    // (b) Unruled CRITICAL / blocking:true finding with action:'deferred' or action:'noted' (even blocking:false on CRITICAL) stays open.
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
    // (c) Range-only / scoped review NEVER clears a security blocker.
    expect(checkWith([{ ...pass2, range_base: raiseHead }])).toEqual([]);
    expect(checkWith([{ ...pass2, scope: 'scoped' }])).toEqual([]);
    // (d) Sibling voice rows: open blocker, empty-findings issues_found, unanchored later open voice, short-commit legacy numeric codex-review, and later open review all block.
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
    // (e) Gate security finding NEVER clears via clearByReview.
    const gateRows = baseRows.map(r => r.skill === 'adversarial-review'
      ? { ...r, findings: [{ ...secBlocker, gate: 'RH-1' }] }
      : r);
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...gateRows, pass2], open })).toEqual([]);
    // (f) Strict opaque security ID enforcement: bare security fingerprints, synthetic IDs over id-less rows,
    // and file-path-shaped ledger_ids (matched identically on both the raising row and open list) MUST all fail closed,
    // while legitimate opaque reader/hash IDs clear.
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

    // (f2) Clean --findings derived review and sibling voice rows: real JSONL files containing only genuinely closed/non-blocking
    // items succeed in BOTH clearByReview and clearByTrailer, while derived clean rows pointing to deferred/rejected/accepted CRITICALs,
    // missing files, malformed JSONL, or mismatched derived counts ALL fail closed.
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

    // Separate non-security trailer fixture proving clearByTrailer accepts verified clean derived rows and rejects unverified/deferred ones.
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

    // Derived clean bypass negative controls: autoplan dispositions (deferred/rejected/accepted/partially_accepted) on CRITICAL,
    // missing file, malformed JSONL, and count mismatch MUST fail closed in both clearByReview and clearByTrailer.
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
    // Count mismatch (file has 2 items, row claims 1) fails closed.
    expect(checkWith([{ ...derivedCleanPass2, issues_found: 1, findings_total: 1, findings_resolved: 1 }])).toEqual([]);

    // (g) checkReviewSummary (Steps 16-17 finish/push gate): clears fixed security blocker after clean whole-PR review,
    // AND refuses when a post-review source:'stop' blocker is recorded at HEAD after that clean review!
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

    // Record a post-review source:'stop' blocker at HEAD after the clean review -> checkReviewSummary MUST refuse!
    const envWithState = { ...process.env, GSTACK_STATE_ROOT: g.f.state, GSTACK_HOME: g.f.state, GSTACK_APPROVALS_MIRROR: '0' };
    const stopRes = recordBranchStop(g.f.work, envWithState, {
      run: 'post-clean-stop', head: fixHead, tree: pass2.tree, passes: 2,
      unresolvedBlockers: [secFp], reason: 'PR_ROUND_CAP',
    });
    expect(stopRes.ok).toBe(true);
    expect(withStateEnv(g.f.state, () => checkReviewSummary(g.f.work, ['--base', 'main', '--since', g.since, '--no-ledger']))).toContain('REVIEW_UNRECORDED_BLOCKERS');
    const roundsLoc = branchRoundsPath(g.f.work, envWithState);
    if (fs.existsSync(roundsLoc.file)) fs.rmSync(roundsLoc.file, { force: true });

    // (h) Descendant commits on review.commit_full..head with open review / review-fix-check / voice rows block clearing!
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

    // (i) Editing a different line in the same file + clean whole-PR review still fails closed for security blockers & checkReviewSummary.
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

  test('Pass 1 review regressions: gate_id, advisory+blocking, late-defer, intermediate commit-less tree, raised_by security, revert bounce/post-review edit, amended headTree, and borrowed findings_from', () => {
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

    // 1. Gate findings (gate_id-only, boolean gate, forged kept/fixed/resolved) fail closed; restored or verified owner disposition closes.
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
    ]) {
      expect(checkWith([pass2, {
        skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
        completed: true, timestamp: new Date(Date.now() + 500).toISOString(), findings: [forgedGate],
      }])).toEqual([]);
    }
    expect(checkWith([pass2, {
      skill: 'adversarial-review', via: 'ship', status: 'clean', commit_full: fixHead, tree: pass2.tree,
      completed: true, timestamp: new Date(Date.now() + 500).toISOString(),
      gate_dispositions: ['appr-42'],
      findings: [
        { fingerprint: 'src/x.ts:1:g1', gate_id: 'G-1', severity: 'CRITICAL', action: 'kept', disposition: 'appr-42' },
        { fingerprint: 'src/x.ts:1:g2', gate: 'RH-1', severity: 'CRITICAL', action: 'restored' },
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

    // 3. review-late-defer with unruled CRITICAL/blocking deferred finding blocks; informational late defer passes.
    expect(checkWith([pass2, {
      skill: 'review-late-defer', via: 'ship', commit_full: fixHead, tree: pass2.tree,
      timestamp: new Date(Date.now() + 500).toISOString(),
      findings: [{ fingerprint: 'src/x.ts:1:late', severity: 'CRITICAL', blocking: true, action: 'deferred' }],
    }])).toEqual([]);
    expect(checkWith([pass2, {
      skill: 'review-late-defer', via: 'ship', commit_full: fixHead, tree: pass2.tree,
      timestamp: new Date(Date.now() + 500).toISOString(),
      findings: [{ fingerprint: 'src/x.ts:1:info-late', severity: 'INFORMATIONAL', blocking: false, action: 'deferred' }],
    }])).toHaveLength(1);

    // 4. raised_by security/red-team with non-literal suffix rejects clearByTrailer and raw-id clearByReview, but clears with opaque ledger_id.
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
    // Non-security finding in a path containing "auth/" still clears via clearByTrailer!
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

    // 5. Post-review file revert fails closed in BOTH clearByReview and clearByTrailer; pre-review revert bounce fails closed in clearByReview.
    const gRev = raised({ 'src/x.ts': 'export const x = 2;\n' }, secBlocker);
    gRev.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    gRev.f.git('add', '-A');
    gRev.f.git('commit', '-qm', 'fix x');
    logRow(gRev, 'review', { pass: 2, range_base: null, ...CLEAN });
    gRev.f.write({ 'src/x.ts': 'export const x = 2;\n' });
    gRev.f.git('add', '-A');
    gRev.f.git('commit', '-qm', 'unreviewed revert');
    expect(clearByReview(gRev.f.work, { head: headOf(gRev.f), baseRef: 'origin/main', rows: rowsOf(gRev), open })).toEqual([]);
    // Post-review edit also blocks clearByTrailer on the same file.
    gAuthPath.f.write({ 'src/auth/helper.ts': 'export const a = 1;\n' });
    gAuthPath.f.git('add', '-A');
    gAuthPath.f.git('commit', '-qm', 'unreviewed revert after trailer clean review');
    expect(clearByTrailer(gAuthPath.f.work, {
      head: headOf(gAuthPath.f), baseRef: 'origin/main', rows: rowsOf(gAuthPath),
      open: [{ id: 'p1/specialist-batched#1', fingerprint: 'src/auth/helper.ts:1:correctness' }],
    })).toEqual([]);
    // Pre-review revert bounce h1->h2(edit)->h3(revert to h1, clean review on h3) fails closed.
    const gBounce = raised({ 'src/x.ts': 'export const x = 2;\n' }, secBlocker);
    gBounce.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    gBounce.f.git('add', '-A');
    gBounce.f.git('commit', '-qm', 'temp edit');
    gBounce.f.write({ 'src/x.ts': 'export const x = 2;\n' });
    gBounce.f.git('add', '-A');
    gBounce.f.git('commit', '-qm', 'revert to vuln before clean review');
    logRow(gBounce, 'review', { pass: 2, range_base: null, ...CLEAN });
    expect(clearByReview(gBounce.f.work, { head: headOf(gBounce.f), baseRef: 'origin/main', rows: rowsOf(gBounce), open })).toEqual([]);

    // 6. Commit-less later open row on intermediate tree T3 (while HEAD is h4/T4) blocks, AND amending h4->h4' keeping headTree T4 blocks.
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

    // 7. Cross-module withCollectedFindings: adversarial-review status:'issues_found' with empty inline findings borrowing
    // a clean pass review's below-floor noted finding (findings_from set by gstack-review-read) MUST still fail closed!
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
