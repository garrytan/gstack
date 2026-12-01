/**
 * #4597: an open blocker closes at write, with no owner ruling, when a fix commit carries its Review-Finding trailer and a later
 * complete full review read the branch clean (lib/review-trailer-clearing.ts). Moved from the fix-check clearing tests when
 * GST-3562 part 4 removed the granted fix-check route; the fixtures are synthetic and follow #4597's shape, not its bytes.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { clearByReview, clearByTrailer } from '../lib/review-trailer-clearing';
import { deriveReviewStatus } from '../lib/headless-artifacts';
import { buildRow } from '../lib/approval-record';
import { readRuledNotes, ruledNotes as parseRuledNotes, shiftedFinding, traceFinding, type RuledNote } from '../lib/ruled-notes';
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

describe('a later full review whose own open findings are closed by verified rulings clears fixed earlier blockers', () => {
  const P3_ID = 'p3/specialist-batched#1', P3_FP = 'src/y.ts:1:correctness';
  const p3Blocker = { fingerprint: P3_FP, severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: P3_ID, raised_by: 'specialist-batched' };
  const p3Note = { fingerprint: 'src/y.ts:1:style', severity: 'INFORMATIONAL', action: 'noted', blocking: false, gate: null, raised_by: 'specialist-batched' };
  const ruleAt = (g: LoggedRun, finding: string, head = headOf(g.f), extra: string[] = []) => {
    ok(g.run('gstack-approvals', ['rule', '--finding', finding, '--head', head, '--reason', 'ships as a note', '--words', 'ship it as a note', '--by', 'Captain Fixture (FX-1)', ...extra]));
    fs.writeFileSync(g.body, 'Fixes a thing.\n\n' + ok(g.run('gstack-approvals', ['rulings'])));
  };
  const logPass3WithFindingsFile = (g: LoggedRun, rows: Record<string, unknown>[], extra: Record<string, unknown> = {}) => {
    const file = path.join(g.f.root, 'p3-findings.jsonl');
    fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const start = ok(g.run('gstack-review-log', ['--start', 'review'])).trim();
    ok(g.run('gstack-review-log', [JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', review_scope: 'frozen', pass: 3, range_base: null, completed: true, converged: false, ...extra }), '--finish', start, '--findings', file]));
    return file;
  };
  const setupFixed = (withTrailer: boolean) => {
    const g = raised({ 'src/x.ts': 'export const x = 2;\n', 'src/y.ts': 'export const y = 2;\n' }, blocker);
    g.f.write({ 'src/x.ts': 'export const x = 3;\n' });
    g.f.git('add', '-A');
    g.f.git('commit', '-qm', 'fix the pass 2 blocker', ...(withTrailer ? ['--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice'] : []));
    return g;
  };

  // Value: protects=a complete Pass 3 review whose own non-security, non-gate findings are all closed by verified rulings
  //   clears fixed Pass 2 blockers via Review-Finding trailer; fails_when=write refuses RECEIPT_BLOCKER_OPEN on the fixed
  //   Pass 2 blocker because cleanReviewOf checks raw status/findings_open before rulings; seam=gstack-ship-receipt write
  test('ruled Pass 3 clears fixed Pass 2 via Review-Finding trailer (stopped row and --findings derived row)', () => {
    const g = setupFixed(true);
    logRow(g, 'review', { pass: 3, range_base: null, completed: true, converged: false, status: 'issues_found', issues_found: 2, critical: 1, informational: 1, findings: [p3Blocker, p3Note] });
    const before = summaryThenWrite(g);
    expect(before.w.status).toBe(3);
    expect(before.w.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    ruleAt(g, P3_FP);
    const { w } = summaryThenWrite(g);
    expect(w.status, w.stderr).toBe(0);
    expect(w.stderr).toContain('TRAILER_CLEAR: ' + ID + ' (fixed by ' + headOf(g.f).slice(0, 12));
    const receipt = extractReceipt(fs.readFileSync(g.body, 'utf8')).receipt;
    expect(receipt?.cleared_by_trailer).toEqual([{ id: ID, commit: headOf(g.f), review: headOf(g.f) }]);
    expect(receipt?.ruled_notes?.map(n => n.finding)).toEqual([P3_FP]);

    const derived = setupFixed(true);
    logPass3WithFindingsFile(derived, [p3Blocker, p3Note]);
    ruleAt(derived, P3_FP);
    const dw = summaryThenWrite(derived).w;
    expect(dw.status, dw.stderr).toBe(0);
    expect(dw.stderr).toContain('TRAILER_CLEAR: ' + ID);
  });

  // Value: protects=a complete read-only Pass 3 whose own non-security, non-gate findings are ruled clears fixed Pass 2
  //   blockers on the trailerless line-change route too; fails_when=clearByReview rejects the ruled Pass 3 row;
  //   seam=gstack-ship-receipt write and clearByReview
  test('ruled Pass 3 clears fixed Pass 2 via line change (clearByReview)', () => {
    const g = setupFixed(false);
    logRow(g, 'review', { pass: 3, range_base: null, completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, findings: [p3Blocker] });
    expect(summaryThenWrite(g).w.status).toBe(3);
    ruleAt(g, P3_FP);
    const { w } = summaryThenWrite(g);
    expect(w.status, w.stderr).toBe(0);
    expect(w.stderr).toContain('REVIEW_CLEAR: ' + ID + ' (fixed by ' + headOf(g.f).slice(0, 12));
    const receipt = extractReceipt(fs.readFileSync(g.body, 'utf8')).receipt;
    expect(receipt?.cleared_by_review).toEqual([{ id: ID, commit: headOf(g.f), review: headOf(g.f) }]);
    expect(receipt?.cleared_by_trailer).toBeUndefined();
  });

  // Value: protects=a converged:true ruled final review also clears, while a range-limited Pass 3 still cannot clear
  //   trailerless blockers and every fail-closed invariant (unruled findings, security/gate findings, unenumerated counts,
  //   wrong-head/unverified/revoked rulings, and incomplete/changed bindings) rejects clearing; fails_when=any negative
  //   control clears the Pass 2 blocker; seam=clearByTrailer, clearByReview, and ruledNotes
  test('fail-closed controls: unruled findings, security/gate findings, unenumerated counts, wrong/unverified/revoked rulings, and bad bindings', () => {
    const g = setupFixed(true);
    const fixHead = headOf(g.f);
    const earlierHead = g.f.git('rev-parse', 'HEAD~1').stdout.trim();
    logRow(g, 'review', { pass: 3, range_base: null, completed: true, converged: false, status: 'issues_found', issues_found: 2, critical: 1, informational: 1, findings: [p3Blocker, p3Note] });
    ruleAt(g, P3_FP, fixHead);
    const env = { ...process.env, GSTACK_STATE_ROOT: g.f.state, GSTACK_HOME: g.f.state, GSTACK_APPROVALS_MIRROR: '0' };
    const verifiedNotes = readRuledNotes(g.f.work, env);
    expect(verifiedNotes).toHaveLength(1);
    const rows = rowsOf(g);
    const pass3 = rows.filter(r => r.skill === 'review').at(-1)!;
    const baseRows = rows.filter(r => r !== pass3);
    const open = [{ id: ID, fingerprint: FP }];
    const runBoth = (r3: Record<string, unknown>, notes: readonly RuledNote[] = verifiedNotes) => [
      clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, r3], open, ruledNotes: notes }),
      clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...baseRows, r3], open, ruledNotes: notes }),
    ];

    // Positive: stopped Pass 3 (converged:false, incomplete) AND converged:true Pass 3 both clear on both routes
    expect(runBoth(pass3).map(x => x.length)).toEqual([1, 1]);
    expect(runBoth({ ...pass3, converged: true, review_binding: { ...pass3.review_binding, state: 'verified' } }).map(x => x.length)).toEqual([1, 1]);
    // Range-limited Pass 3 clears by trailer when fix is in range, never by review (whole-PR required)
    const rangeP3 = { ...pass3, range_base: earlierHead };
    expect(runBoth(rangeP3).map(x => x.length)).toEqual([1, 0]);

    // Unruled Pass 3 finding alongside a ruled one (blocking open, INFO open, and noted CRITICAL)
    const extraOpen = { fingerprint: 'src/y.ts:2:correctness', severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: 'p3/specialist-batched#2' };
    const extraInfoOpen = { fingerprint: 'src/y.ts:2:style', severity: 'INFORMATIONAL', action: 'open' };
    const extraNotedCrit = { fingerprint: 'src/y.ts:2:correctness', severity: 'CRITICAL', action: 'noted', blocking: false };
    for (const extra of [extraOpen, extraInfoOpen, extraNotedCrit]) {
      expect(runBoth({ ...pass3, issues_found: 3, critical: 2, findings: [p3Blocker, p3Note, extra] })).toEqual([[], []]);
    }

    // Security-class Pass 3 findings never clear even with a matching ruling (including --not-security and raised_by red-team)
    const secCases: Array<{ fp: string; f: Record<string, unknown>; extra?: string[] }> = [
      { fp: 'src/y.ts:1:security', f: { ...p3Blocker, fingerprint: 'src/y.ts:1:security' } },
      { fp: 'src/y.ts:1:auth', f: { ...p3Blocker, fingerprint: 'src/y.ts:1:auth' } },
      { fp: 'src/y.ts:1:secret', f: { ...p3Blocker, fingerprint: 'src/y.ts:1:secret' } },
      { fp: 'src/y.ts:1:red-team', f: { ...p3Blocker, fingerprint: 'src/y.ts:1:red-team', raised_by: 'red-team' }, extra: ['--not-security'] },
      { fp: 'src/y.ts:1:logic', f: { ...p3Blocker, fingerprint: 'src/y.ts:1:logic', raised_by: 'red-team' } },
      { fp: 'src/y.ts:1:logic', f: { ...p3Blocker, fingerprint: 'src/y.ts:1:logic', category: 'security' } },
    ];
    for (const sc of secCases) {
      const note: RuledNote = { ...verifiedNotes[0]!, finding: sc.fp, ...(sc.extra ? { not_security: true } : {}) };
      expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [sc.f] }, [note])).toEqual([[], []]);
    }

    // Gate Pass 3 findings never clear via ruling OR unattended gate disposition rewritten to action:'kept'
    const gateOpen = { ...p3Blocker, fingerprint: 'test/x.test.ts:1:gate-integrity', gate: 'RH-15', gate_id: 'g-x1' };
    const gateNote: RuledNote = { ...verifiedNotes[0]!, finding: gateOpen.fingerprint };
    expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [gateOpen] }, [gateNote])).toEqual([[], []]);
    expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [{ ...gateOpen, action: 'kept', actor: 'unattended', blocking: false }, p3Blocker] }, [gateNote, ...verifiedNotes])).toEqual([[], []]);

    // Invariant 1: unenumerated counts, missing/empty findings, findings_unread, malformed finding entry
    expect(runBoth({ ...pass3, status: 'issues_open', findings_open: 2, findings: [p3Blocker] })).toEqual([[], []]);
    expect(runBoth({ ...pass3, status: 'issues_open', findings_open: 1, findings: [] })).toEqual([[], []]);
    expect(runBoth({ ...pass3, status: 'issues_found', findings_open: 0, issues_found: 1, findings: [] })).toEqual([[], []]);
    expect(runBoth({ ...pass3, status: 'issues_found', findings_open: 0, issues_found: 1, critical: 0, findings: [p3Note] })).toEqual([[], []]);
    expect(runBoth({ ...pass3, issues_found: 3, findings: [p3Blocker, p3Note] })).toEqual([[], []]);
    expect(runBoth({ ...pass3, critical: 2, findings: [p3Blocker, p3Note] })).toEqual([[], []]);
    expect(runBoth({ ...pass3, findings_unread: 'file changed after logging' })).toEqual([[], []]);
    expect(runBoth({ ...pass3, findings: [p3Blocker, null] })).toEqual([[], []]);

    // Invariant 2: ruling on earlier head, later head, forged row.ruled_notes, gstack actor, unverified approval id, revoked approval
    expect(runBoth(pass3, [{ ...verifiedNotes[0]!, head: earlierHead }])).toEqual([[], []]);
    expect(runBoth(pass3, [{ ...verifiedNotes[0]!, head: 'f'.repeat(40) }])).toEqual([[], []]);
    expect(runBoth({ ...pass3, ruled_notes: [verifiedNotes[0]!.approval] }, [])).toEqual([[], []]);
    expect(runBoth(pass3, [{ ...verifiedNotes[0]!, by: 'gstack no-stop default (K1)' }])).toEqual([[], []]);
    expect(runBoth(pass3, [{ ...verifiedNotes[0]!, approval: 'not-a-valid-id' }])).toEqual([[], []]);
    expect(runBoth(pass3, [{ ...verifiedNotes[0]!, outcome: 'rejected' } as unknown as RuledNote])).toEqual([[], []]);
    const approvedRow = buildRow({ scope: `ruled_note ${P3_FP} ${fixHead}`, ask: `ruled_note ${P3_FP} at ${fixHead}: ok`, words: 'ok', by: 'Captain Fixture (FX-1)', outcome: 'approved' }, 'feat', new Date('2026-12-01T10:00:00Z'));
    const revokedRow = buildRow({ scope: `ruled_note ${P3_FP} ${fixHead}`, ask: `ruled_note ${P3_FP} at ${fixHead}: revoked`, words: 'revoked', by: 'Captain Fixture (FX-1)', outcome: 'rejected' }, 'feat', new Date('2026-12-01T10:05:00Z'));
    if ('code' in approvedRow || 'code' in revokedRow) throw new Error('fixture row build failed');
    expect(parseRuledNotes([approvedRow])).toHaveLength(1);
    expect(parseRuledNotes([approvedRow, revokedRow])).toEqual([]);

    // Invariant 4: bad convergence/binding/status never clear even with valid rulings present
    expect(runBoth({ ...pass3, completed: false })).toEqual([[], []]);
    expect(runBoth({ ...pass3, review_binding: { ...pass3.review_binding, state: 'changed' } })).toEqual([[], []]);
    expect(runBoth({ ...pass3, status: 'unavailable' })).toEqual([[], []]);
    expect(runBoth({ ...pass3, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] })).toEqual([[], []]);
  });

  // Value: protects=a ruling bound to an earlier head never clears a Pass 3 finding end-to-end in gstack-ship-receipt write,
  //   and Pass 3 re-raising the exact Pass 2 blocker (by ledger id, exact fingerprint, or traced shifted line) never self-clears;
  //   fails_when=write accepts an earlier-head ruling or marks a still-raised blocker cleared_by_trailer/cleared_by_review;
  //   seam=gstack-ship-receipt write, clearByTrailer, and clearByReview
  test('fail-closed end-to-end: earlier-head ruling and Pass 3 re-raising the same Pass 2 blocker (exact or shifted line)', () => {
    // Earlier-head ruling on Pass 3 finding fails closed in gstack-ship-receipt write
    const early = setupFixed(true);
    const prevHead = early.f.git('rev-parse', 'HEAD~1').stdout.trim();
    logRow(early, 'review', { pass: 3, range_base: null, completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, findings: [p3Blocker] });
    ruleAt(early, P3_FP, prevHead);
    const ew = summaryThenWrite(early).w;
    expect(ew.status).toBe(3);
    expect(ew.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    expect(ew.stderr).toContain(ID);

    // Pass 3 re-raising the exact Pass 2 blocker (same fingerprint under new ledger id, only new ledger id ruled)
    const sameFp = setupFixed(true);
    const sameP3 = { fingerprint: FP, severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/outside-voice#1', raised_by: 'outside-voice' };
    logRow(sameFp, 'review', { pass: 3, range_base: null, completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, findings: [sameP3] });
    ruleAt(sameFp, 'p3/outside-voice#1');
    const sw = summaryThenWrite(sameFp).w;
    expect(sw.status).toBe(3);
    expect(sw.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    expect(sw.stderr).toContain(ID);
    const envSame = { ...process.env, GSTACK_STATE_ROOT: sameFp.f.state, GSTACK_HOME: sameFp.f.state, GSTACK_APPROVALS_MIRROR: '0' };
    const sameNotes = readRuledNotes(sameFp.f.work, envSame);
    expect(clearByTrailer(sameFp.f.work, { head: headOf(sameFp.f), baseRef: 'origin/main', rows: rowsOf(sameFp), open: [{ id: ID, fingerprint: FP }], ruledNotes: sameNotes })).toEqual([]);
    expect(clearByReview(sameFp.f.work, { head: headOf(sameFp.f), baseRef: 'origin/main', rows: rowsOf(sameFp), open: [{ id: ID, fingerprint: FP }], ruledNotes: sameNotes })).toEqual([]);

    // Pass 3 re-raising the Pass 2 blocker at its traced shifted line (5 lines inserted above line 10, unfixed bug now at line 15)
    const shifted = raised({ 'src/x.ts': lines(20), 'src/y.ts': 'export const y = 2;\n' }, { ...blocker, fingerprint: 'src/x.ts:10:outside-voice', ledger_id: ID });
    shifted.f.write({ 'src/x.ts': lines(5, 'top') + lines(20) });
    shifted.f.git('add', '-A');
    shifted.f.git('commit', '-qm', 'insert five lines above unfixed blocker', '--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice');
    const shiftedP3 = { fingerprint: 'src/x.ts:15:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/outside-voice#1', raised_by: 'outside-voice' };
    logRow(shifted, 'review', { pass: 3, range_base: null, completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, findings: [shiftedP3] });
    ruleAt(shifted, 'src/x.ts:15:outside-voice');
    const trw = summaryThenWrite(shifted).w;
    expect(trw.status).toBe(3);
    expect(trw.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    expect(trw.stderr).toContain(ID);
  });

  // Value: protects=Pass 1 review fixes — compound/sliced security ledger_ids and raised_by never clear via rulings or
  //   clearByReview, derived/status-open and boolean gate:true findings never bypass holdingFinding/stillRaisedIn,
  //   stillRaisedIn falls back to path:line:category identity, and direct callers passing uncollapsed revocations fail closed;
  //   fails_when=any of those bypasses clears an earlier blocker; seam=clearByTrailer and clearByReview
  test('Pass 1 hardening: compound/sliced security ids, derived status:open, boolean gate:true, identity fallback, and uncollapsed revocations', () => {
    const g = setupFixed(true);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 3, range_base: null, completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, findings: [p3Blocker] });
    ruleAt(g, P3_FP, fixHead);
    const env = { ...process.env, GSTACK_STATE_ROOT: g.f.state, GSTACK_HOME: g.f.state, GSTACK_APPROVALS_MIRROR: '0' };
    const verifiedNotes = readRuledNotes(g.f.work, env);
    const rows = rowsOf(g);
    const pass3 = rows.filter(r => r.skill === 'review').at(-1)!;
    const baseRows = rows.filter(r => r !== pass3);
    const open = [{ id: ID, fingerprint: FP }];
    const runBoth = (r3: Record<string, unknown>, notes: readonly RuledNote[] = verifiedNotes, openList = open, prior = baseRows) => [
      clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...prior, r3], open: openList, ruledNotes: notes }),
      clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...prior, r3], open: openList, ruledNotes: notes }),
    ];

    // Security ledger IDs & compound/sliced reader keys never clear via ruling (whether ruled by ledger_id or generic fingerprint)
    const secLedgerFindings: Record<string, unknown>[] = [
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/red-team#1' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/security#1' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/auth#1' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/secret#1' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/specialist/security#1' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/specialist/security#1/2#1' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/red-team#1/2#1' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/red-team#2.1' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/red-team#v1' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, raised_by: 'specialist/security', ledger_id: 'p3/other#1' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, raised_by: 'red-team#1/2', ledger_id: 'p3/other#2' },
      { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, specialist: 'specialist/security', ledger_id: 'p3/other#3' },
    ];
    for (const f of secLedgerFindings) {
      const lid = String(f.ledger_id);
      expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [f] }, [{ ...verifiedNotes[0]!, finding: lid }])).toEqual([[], []]);
      expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [f] }, [{ ...verifiedNotes[0]!, finding: 'src/y.ts:1:logic' }])).toEqual([[], []]);
    }
    // Earlier Pass 1 security blocker identified only by ledger_id or compound raised_by never clears via clearByReview
    const secP1 = baseRows.map(r => r.skill === 'adversarial-review'
      ? { ...r, findings: [{ fingerprint: 'src/x.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: 'p1/red-team#1', raised_by: 'specialist/security' }] }
      : r);
    expect(clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...secP1, pass3], open: [{ id: 'p1/red-team#1', fingerprint: 'src/x.ts:1:logic' }], ruledNotes: verifiedNotes })).toEqual([]);
    // Gate finding with only gate_id set never clears on either route
    const gateIdP1 = baseRows.map(r => r.skill === 'adversarial-review'
      ? { ...r, findings: [{ ...blocker, gate_id: 'g-only' }] }
      : r);
    expect(runBoth(pass3, verifiedNotes, open, gateIdP1)).toEqual([[], []]);
    // Positive control: a plain logic finding in a file whose path contains /auth/ is NOT treated as security
    const authPathFinding = { fingerprint: 'lib/auth/helper.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/correctness#1', raised_by: 'specialist/correctness' };
    expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [authPathFinding] }, [{ ...verifiedNotes[0]!, finding: 'lib/auth/helper.ts:1:logic' }]).map(x => x.length)).toEqual([1, 1]);

    // Derived row with {action:'fixed', status:'open'} security finding or re-raised blocker never bypasses holdingFinding/stillRaisedIn
    const fSecOpen = { fingerprint: 'src/sec.ts:1:security', severity: 'CRITICAL', action: 'fixed', status: 'open' };
    const fRuledFixedStatus = { fingerprint: P3_FP, severity: 'CRITICAL', action: 'noted', status: 'fixed', blocking: true };
    const derivedSec = deriveReviewStatus([fSecOpen, fRuledFixedStatus]);
    expect(runBoth({ ...pass3, ...derivedSec, status_source: 'derived', findings: [fSecOpen, fRuledFixedStatus] })).toEqual([[], []]);
    const fReraisedOpen = { fingerprint: FP, severity: 'CRITICAL', action: 'fixed', status: 'open' };
    const derivedReraised = deriveReviewStatus([fReraisedOpen, fRuledFixedStatus]);
    expect(runBoth({ ...pass3, ...derivedReraised, status_source: 'derived', findings: [fReraisedOpen, fRuledFixedStatus] })).toEqual([[], []]);
    // Claimed row with {action:'fixed', disposition:'open'} never clears
    expect(runBoth({ ...pass3, issues_found: 2, critical: 2, findings: [p3Blocker, { fingerprint: 'src/z.ts:1:logic', severity: 'CRITICAL', action: 'fixed', disposition: 'open' }] })).toEqual([[], []]);

    // Boolean gate:true findings never slip past holdingFinding (whether action:'skipped' or action:'kept' with actor:'interactive')
    const boolGateSkipped = { fingerprint: 'src/g.ts:1:gate', severity: 'CRITICAL', gate: true, action: 'skipped' };
    const boolGateKept = { fingerprint: 'src/g.ts:1:gate', severity: 'CRITICAL', gate: true, action: 'kept', actor: 'interactive' };
    expect(runBoth({ ...pass3, issues_found: 2, critical: 2, findings: [p3Blocker, boolGateSkipped] })).toEqual([[], []]);
    expect(runBoth({ ...pass3, issues_found: 2, critical: 2, findings: [p3Blocker, boolGateKept] })).toEqual([[], []]);
    // Positive control: a real string gate kept interactively (non-blocking) does not block clearing alongside a ruled non-gate finding
    const realInteractiveGate = { fingerprint: 'src/g.ts:1:gate', severity: 'INFORMATIONAL', gate: 'RH-1', gate_id: 'g1', action: 'kept', actor: 'interactive', blocking: false };
    expect(runBoth({ ...pass3, issues_found: 2, critical: 1, findings: [p3Blocker, realInteractiveGate] }).map(x => x.length)).toEqual([1, 1]);

    // stillRaisedIn falls back to path:line:category when Pass 3 omits fingerprint under a new ruled ledger_id
    const noFpReraise = { ledger_id: 'p3/correctness#1', path: 'src/x.ts', line: 1, category: 'outside-voice', severity: 'CRITICAL', action: 'open', blocking: true };
    expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [noFpReraise] }, [{ ...verifiedNotes[0]!, finding: 'p3/correctness#1' }])).toEqual([[], []]);

    // Direct caller passing uncollapsed ruling history (approved followed by rejected) fails closed
    const uncollapsed = [
      { ...verifiedNotes[0]!, outcome: 'approved' },
      { ...verifiedNotes[0]!, at: '2026-12-01T13:00:00Z', approval: 'a-222222222222', outcome: 'rejected' },
    ] as unknown as RuledNote[];
    expect(runBoth(pass3, uncollapsed)).toEqual([[], []]);
  });

  // Value: protects=Pass 2 red-team fixes: (1) stillRaisedIn traces line-shifted security findings while traceFinding/shiftedFinding
  //   stay fail-closed for security by default; (2) gstack-review-read preserves FindingRow.disposition on non-string-gate findings so
  //   derived --findings rows with action:fixed + disposition:open fail closed end-to-end; (3) clearByTrailer blocks raw path:line
  //   security fingerprints and security-row findings with colons in id or trailer while keeping opaque security ledger ids clearable;
  //   fails_when=any of the three red-team bypasses or leaks succeeds; seam=lib/review-trailer-clearing.ts, lib/ruled-notes.ts, bin/gstack-review-read
  test('Pass 2 red-team fixes: shifted security stillRaisedIn, gstack-review-read disposition preservation, and security-row colon guard', () => {
    // 1. Line-shifted security finding re-raised with a non-holding disposition stays blocked in clearByTrailer
    const secId = 'p1/red-team#1', secFp10 = 'src/auth.ts:10:red-team', secFp15 = 'src/auth.ts:15:red-team';
    const secShifted = raised(
      { 'src/auth.ts': lines(20), 'src/y.ts': 'export const y = 2;\n' },
      { fingerprint: secFp10, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: secId, raised_by: 'red-team' },
    );
    const beforeShift = headOf(secShifted.f);
    secShifted.f.write({ 'src/auth.ts': lines(5, 'top') + lines(20) });
    secShifted.f.git('add', '-A');
    secShifted.f.git('commit', '-qm', 'insert five lines above security blocker', '--trailer', 'Review-Finding: ' + secId + ' reader=red-team');
    const afterShift = headOf(secShifted.f);
    expect(traceFinding(secShifted.f.work, secFp10, beforeShift, afterShift)).toBeNull();
    expect(traceFinding(secShifted.f.work, secFp10, beforeShift, afterShift, { allowSecurity: true })).toBe(secFp15);
    expect(shiftedFinding(secShifted.f.work, secFp10, beforeShift, afterShift)).toBeNull();
    logRow(secShifted, 'review', {
      pass: 2,
      range_base: beforeShift,
      completed: true,
      converged: true,
      status: 'clean',
      issues_found: 0,
      critical: 0,
      informational: 1,
      findings: [{ fingerprint: secFp15, severity: 'INFORMATIONAL', action: 'deferred', blocking: false, ledger_id: 'p2/red-team#1', raised_by: 'red-team' }],
    });
    const shiftRows = rowsOf(secShifted);
    expect(clearByTrailer(secShifted.f.work, { head: afterShift, baseRef: 'origin/main', rows: shiftRows, open: [{ id: secId, fingerprint: secFp10 }] })).toEqual([]);
    // Positive control: once Pass 2 does not re-raise the shifted security finding, opaque ledger id clears
    const cleanSecRows = shiftRows.map(r => (r.skill === 'review' && r.pass === 2 ? { ...r, findings: [], informational: 0 } : r));
    expect(clearByTrailer(secShifted.f.work, { head: afterShift, baseRef: 'origin/main', rows: cleanSecRows, open: [{ id: secId, fingerprint: secFp10 }] }).map(t => t.id)).toEqual([secId]);

    // 2. Live gstack-review-read preserves FindingRow.disposition on non-gate and non-string-gate --findings rows
    for (const extra of [{}, { gate_id: 'g-1' }, { gate: true }]) {
      const disp = setupFixed(true);
      const dispHead = headOf(disp.f);
      const dispEnv = { ...process.env, GSTACK_STATE_ROOT: disp.f.state, GSTACK_HOME: disp.f.state, GSTACK_APPROVALS_MIRROR: '0' };
      logPass3WithFindingsFile(disp, [
        { fingerprint: FP, severity: 'CRITICAL', action: 'fixed', disposition: 'open', ledger_id: 'p3/specialist#1', ...extra },
        { fingerprint: P3_FP, severity: 'CRITICAL', action: 'deferred', blocking: true, disposition: 'deferred', ledger_id: P3_ID },
      ]);
      ruleAt(disp, P3_FP, dispHead);
      const readRows = rowsOf(disp);
      const p3Row = readRows.filter(r => r.skill === 'review' && r.pass === 3).at(-1)!;
      expect(p3Row.findings[0].disposition).toBe('open');
      expect(p3Row.findings[1].disposition).toBe('deferred');
      const dispNotes = readRuledNotes(disp.f.work, dispEnv);
      expect(clearByTrailer(disp.f.work, { head: dispHead, baseRef: 'origin/main', rows: readRows, open: [{ id: ID, fingerprint: FP }], ruledNotes: dispNotes })).toEqual([]);
      const dw = summaryThenWrite(disp).w;
      expect(dw.status).toBe(3);
      expect(dw.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    }

    // 3. clearByTrailer rejects raw path:line fingerprints on security-row findings and security ids
    const leakFixture = (finding: Record<string, unknown>, trailerFinding: string, openEntry: string | { id: string; fingerprint: string }) => {
      const f = shipFixture({ 'src/auth.ts': 'export const a = 1;\n' }, { 'src/auth.ts': 'export const a = 2;\n' });
      fxs.push(f);
      const run = (bin: string, args: string[]) => f.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
      const g = { run } as LoggedRun;
      logRow(g, 'review', { pass: 1, ...CLEAN });
      logRow(g, 'adversarial-review', { status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, findings: [finding] });
      f.write({ 'src/auth.ts': 'export const a = 3;\n' });
      f.git('add', '-A');
      f.git('commit', '-qm', 'fix security finding', '--trailer', 'Review-Finding: ' + trailerFinding + ' reader=security');
      logRow(g, 'review', { pass: 2, ...CLEAN });
      return clearByTrailer(f.work, { head: headOf(f), baseRef: 'origin/main', rows: rowsOf(g), open: [openEntry] });
    };
    expect(leakFixture({ fingerprint: 'src/auth.ts:10:xss', specialist: 'security', severity: 'CRITICAL', action: 'open', blocking: true }, 'src/auth.ts:10:xss', 'src/auth.ts:10:xss')).toEqual([]);
    expect(leakFixture({ fingerprint: 'src/auth.ts:10:sqli', category: 'security', severity: 'CRITICAL', action: 'open', blocking: true }, 'src/auth.ts:10:sqli', 'src/auth.ts:10:sqli')).toEqual([]);
    expect(leakFixture({ fingerprint: 'src/auth.ts:10:bypass', raised_by: 'red-team', severity: 'CRITICAL', action: 'open', blocking: true }, 'src/auth.ts:10:bypass', 'src/auth.ts:10:bypass')).toEqual([]);
    expect(leakFixture({ fingerprint: 'src/auth.ts:10:xss', severity: 'CRITICAL', action: 'open', blocking: true }, 'src/auth.ts:10:xss', { id: 'src/auth.ts:10:security', fingerprint: 'src/auth.ts:10:xss' })).toEqual([]);
    expect(leakFixture({ fingerprint: 'src/auth.ts:10:xss', raised_by: 'red-team', ledger_id: 'p1/red-team#1', severity: 'CRITICAL', action: 'open', blocking: true }, 'src/auth.ts:10:xss', { id: 'p1/red-team#1', fingerprint: 'src/auth.ts:10:xss' })).toEqual([]);
    // Positive control: opaque security ledger id with matching opaque trailer still clears
    expect(leakFixture({ fingerprint: 'src/auth.ts:10:xss', raised_by: 'red-team', ledger_id: 'p1/red-team#1', severity: 'CRITICAL', action: 'open', blocking: true }, 'p1/red-team#1', { id: 'p1/red-team#1', fingerprint: 'src/auth.ts:10:xss' }).map(t => t.id)).toEqual(['p1/red-team#1']);
  });

  // Value: protects=all 3 adversarial-native blockers + 5 hardening items: (1) holdingFinding runs isOpenFinding on non-gate
  //   claimed findings (exempting only shared-libs advisory skips); (2) derived --findings rows fail closed when findings_from !==
  //   findings_file and deriveFromFindings strips caller-supplied inline findings; (3) clearByTrailer enforces an opaque ledger-id
  //   allowlist on security-row findings; (4a) non-null non-array findings rejected; (4b) restored gate requires string gate +
  //   interactive actor and fixed/auto-fixed gate findings rejected; (4c) isSecurityLedgerId drops segment 0 only for pass prefixes;
  //   (4d) stillRaisedIn matches path:line regardless of category (exact and shifted); fails_when=any bypass clears an earlier
  //   blocker or breaks a positive control; seam=lib/review-trailer-clearing.ts, lib/review-evidence.ts, gstack-ship-receipt write
  test('adversarial-native final hardening: claimed isOpenFinding, derived findings_from, opaque security allowlist, gate/ledger/path:line checks', () => {
    const g = setupFixed(true);
    const fixHead = headOf(g.f);
    logRow(g, 'review', { pass: 3, range_base: null, completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, findings: [p3Blocker] });
    ruleAt(g, P3_FP, fixHead);
    const env = { ...process.env, GSTACK_STATE_ROOT: g.f.state, GSTACK_HOME: g.f.state, GSTACK_APPROVALS_MIRROR: '0' };
    const verifiedNotes = readRuledNotes(g.f.work, env);
    const rows = rowsOf(g);
    const pass3 = rows.filter(r => r.skill === 'review').at(-1)!;
    const baseRows = rows.filter(r => r !== pass3);
    const open = [{ id: ID, fingerprint: FP }];
    const runBoth = (r3: Record<string, unknown>, notes: readonly RuledNote[] = verifiedNotes, openList = open, prior = baseRows) => [
      clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...prior, r3], open: openList, ruledNotes: notes }),
      clearByReview(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...prior, r3], open: openList, ruledNotes: notes }),
    ];

    // Blocker 1: non-gate claimed findings run isOpenFinding; only shared-libs informational advisory skips are exempt
    const claimedOpenBypass: Record<string, unknown>[] = [
      { fingerprint: 'src/y.ts:2:security', severity: 'HIGH', action: 'skipped' },
      { fingerprint: 'src/y.ts:2:logic', severity: 'MEDIUM', action: 'skipped' },
      { fingerprint: 'src/y.ts:2:logic', severity: 'INFORMATIONAL', action: 'skipped' },
      { fingerprint: 'src/y.ts:2:logic', severity: 'HIGH', advisory: true, action: 'skipped' },
      { fingerprint: 'src/y.ts:2:security', severity: 'INFORMATIONAL', advisory: true, action: 'skipped', category: 'security' },
      { fingerprint: 'src/y.ts:2:logic', severity: 'INFORMATIONAL', advisory: true, action: 'skipped', blocking: true },
      { fingerprint: 'src/y.ts:2:logic', severity: 'MEDIUM', action: 'deferred' },
      { fingerprint: 'src/y.ts:2:logic', severity: 'HIGH', action: 'noted' },
      { fingerprint: 'src/y.ts:2:logic', severity: 'LOW', action: 'wontfix' },
    ];
    for (const f of claimedOpenBypass) {
      expect(runBoth({ ...pass3, issues_found: 2, critical: 1, findings: [p3Blocker, f] })).toEqual([[], []]);
      expect(runBoth({ ...pass3, converged: true, review_binding: { ...pass3.review_binding, state: 'verified' }, status: 'clean', issues_found: 0, critical: 0, findings: [f] }, [])).toEqual([[], []]);
    }
    const advisorySkip = { fingerprint: 'shared-libs:' + 'a'.repeat(64), severity: 'INFORMATIONAL', advisory: true, action: 'skipped', category: 'shared-libs' };
    expect(runBoth({ ...pass3, issues_found: 2, critical: 1, findings: [p3Blocker, advisorySkip] }).map(x => x.length)).toEqual([1, 1]);
    expect(runBoth({ ...pass3, converged: true, review_binding: { ...pass3.review_binding, state: 'verified' }, status: 'clean', issues_found: 0, critical: 0, findings: [advisorySkip] }, []).map(x => x.length)).toEqual([1, 1]);

    // Blocker 2: derived row with findings_file whose findings_from !== findings_file fails closed; end-to-end --findings strips inline findings
    expect(runBoth({ ...pass3, status: 'issues_open', status_source: 'derived', findings_file: '/tmp/real.jsonl', findings_open: 1, findings_total: 1, unresolved: 1, critical_gaps: 1, findings: [p3Blocker] })).toEqual([[], []]);
    expect(runBoth({ ...pass3, status: 'issues_open', status_source: 'derived', findings_file: '/tmp/real.jsonl', findings_from: '/tmp/other.jsonl', findings_open: 1, findings_total: 1, unresolved: 1, critical_gaps: 1, findings: [p3Blocker] })).toEqual([[], []]);
    // Positive control: clean derived row without findings_from still clears as rawClean
    expect(runBoth({ ...pass3, converged: true, review_binding: { ...pass3.review_binding, state: 'verified' }, status: 'clean', status_source: 'derived', findings_file: '/tmp/clean.jsonl', findings_open: 0, findings_total: 1, issues_found: 1, unresolved: 0, critical: 0, critical_gaps: 0, findings: undefined }, []).map(x => x.length)).toEqual([1, 1]);
    // End-to-end: inline benign ruled finding cannot shadow an unruled security finding in --findings file
    const shadowed = setupFixed(true);
    const shadowFile = path.join(shadowed.f.root, 'shadow-findings.jsonl');
    fs.writeFileSync(shadowFile, JSON.stringify({ fingerprint: 'src/sec.ts:1:security', severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: 'p3/security#1' }) + '\n');
    const shadowStart = ok(shadowed.run('gstack-review-log', ['--start', 'review'])).trim();
    ok(shadowed.run('gstack-review-log', [JSON.stringify({
      skill: 'review', timestamp: new Date().toISOString(), via: 'ship', review_scope: 'frozen',
      pass: 3, range_base: null, completed: true, converged: false, findings: [p3Blocker],
    }), '--finish', shadowStart, '--findings', shadowFile]));
    ruleAt(shadowed, P3_FP);
    const shadowP3 = rowsOf(shadowed).filter(r => r.skill === 'review' && r.pass === 3).at(-1)!;
    expect(shadowP3.findings_from).toBe(shadowFile);
    expect(shadowP3.findings[0].fingerprint).toBe('src/sec.ts:1:security');
    const sw = summaryThenWrite(shadowed).w;
    expect(sw.status).toBe(3);
    expect(sw.stderr).toContain('RECEIPT_BLOCKER_OPEN');

    // Blocker 3: clearByTrailer requires opaque ledger-id allowlist on security-row findings (no colon-free file paths or slugs)
    const secTrailerFx = (finding: Record<string, unknown>, trailerFinding: string, openEntry: string | { id: string; fingerprint: string }) => {
      const f = shipFixture({ 'src/auth.ts': 'export const a = 1;\n' }, { 'src/auth.ts': 'export const a = 2;\n' });
      fxs.push(f);
      const run = (bin: string, args: string[]) => f.run(path.join(BIN, bin), args, { GSTACK_APPROVALS_MIRROR: '0' });
      const fx = { run } as LoggedRun;
      logRow(fx, 'review', { pass: 1, ...CLEAN });
      logRow(fx, 'adversarial-review', { status: 'issues_found', source: 'outside-voice', phase: 'adversarial', gate: 'informational', completed: true, findings: [finding] });
      f.write({ 'src/auth.ts': 'export const a = 3;\n' });
      f.git('add', '-A');
      f.git('commit', '-qm', 'fix security finding', '--trailer', 'Review-Finding: ' + trailerFinding + ' reader=security');
      logRow(fx, 'review', { pass: 2, ...CLEAN });
      return clearByTrailer(f.work, { head: headOf(f), baseRef: 'origin/main', rows: rowsOf(fx), open: [openEntry] });
    };
    expect(secTrailerFx({ fingerprint: 'src/auth.ts', specialist: 'security', severity: 'CRITICAL', action: 'open', blocking: true }, 'src/auth.ts', 'src/auth.ts')).toEqual([]);
    expect(secTrailerFx({ fingerprint: 'auth-bypass-login', category: 'security', severity: 'CRITICAL', action: 'open', blocking: true }, 'auth-bypass-login', 'auth-bypass-login')).toEqual([]);
    expect(secTrailerFx({ fingerprint: 'src/auth.ts#line10', raised_by: 'red-team', severity: 'CRITICAL', action: 'open', blocking: true }, 'src/auth.ts#line10', 'src/auth.ts#line10')).toEqual([]);
    // Mixed raised rows: one with matching opaque ledger_id and one without ledger_id fails closed
    const mixedSec = baseRows.map(r => r.skill === 'adversarial-review'
      ? {
          ...r,
          findings: [
            { fingerprint: FP, severity: 'CRITICAL', action: 'open', blocking: true, ledger_id: 'p1/red-team#1', raised_by: 'red-team' },
            { fingerprint: FP, severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'red-team' },
          ],
        }
      : r);
    expect(clearByTrailer(g.f.work, { head: fixHead, baseRef: 'origin/main', rows: [...mixedSec, { ...pass3, converged: true, review_binding: { ...pass3.review_binding, state: 'verified' }, status: 'clean', issues_found: 0, critical: 0, findings: [] }], open: [{ id: 'p1/red-team#1', fingerprint: FP }] })).toEqual([]);

    // Hardening (a): non-null non-array r.findings rejected
    for (const badFindings of [2, 'open', { action: 'open' }, true]) {
      expect(runBoth({ ...pass3, converged: true, review_binding: { ...pass3.review_binding, state: 'verified' }, status: 'clean', issues_found: 0, critical: 0, findings: badFindings }, [])).toEqual([[], []]);
      expect(runBoth({ ...pass3, findings: badFindings })).toEqual([[], []]);
    }
    expect(runBoth({ ...pass3, converged: true, review_binding: { ...pass3.review_binding, state: 'verified' }, status: 'clean', issues_found: 0, critical: 0, findings: null }, []).map(x => x.length)).toEqual([1, 1]);

    // Hardening (b): restored gate requires string gate + interactive actor; fixed/auto-fixed gate findings rejected
    const badGateFindings: Record<string, unknown>[] = [
      { fingerprint: 'src/g.ts:1:gate', severity: 'INFORMATIONAL', gate: 'RH-1', gate_id: 'g1', action: 'restored', actor: 'unattended', blocking: false },
      { fingerprint: 'src/g.ts:1:gate', severity: 'INFORMATIONAL', gate: 'RH-1', gate_id: 'g1', action: 'restored', blocking: false },
      { fingerprint: 'src/g.ts:1:gate', severity: 'INFORMATIONAL', gate: true, action: 'restored', actor: 'interactive', blocking: false },
      { fingerprint: 'src/g.ts:1:gate', severity: 'INFORMATIONAL', gate_id: 'g1', action: 'restored', actor: 'interactive', blocking: false },
      { fingerprint: 'src/g.ts:1:gate', severity: 'INFORMATIONAL', gate: 'RH-1', gate_id: 'g1', action: 'fixed', actor: 'interactive', blocking: false },
      { fingerprint: 'src/g.ts:1:gate', severity: 'INFORMATIONAL', gate: 'RH-1', gate_id: 'g1', action: 'auto-fixed', actor: 'interactive', blocking: false },
    ];
    for (const gf of badGateFindings) {
      expect(runBoth({ ...pass3, issues_found: 2, critical: 1, findings: [p3Blocker, gf] })).toEqual([[], []]);
    }
    const validRestoredGate = { fingerprint: 'src/g.ts:1:gate', severity: 'INFORMATIONAL', gate: 'RH-1', gate_id: 'g1', action: 'restored', actor: 'interactive', blocking: false };
    expect(runBoth({ ...pass3, issues_found: 2, critical: 1, findings: [p3Blocker, validRestoredGate] }).map(x => x.length)).toEqual([1, 1]);

    // Hardening (c): isSecurityLedgerId drops segment 0 only when it is a pass prefix (p<n> or fc)
    for (const secLid of ['security/xss#1', 'red-team/bypass#2', 'auth/oauth#1', 'secret/token#1', 'fc/red-team#1']) {
      const f = { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: secLid };
      expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [f] }, [{ ...verifiedNotes[0]!, finding: secLid }])).toEqual([[], []]);
      expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [f] }, [{ ...verifiedNotes[0]!, finding: 'src/y.ts:1:logic' }])).toEqual([[], []]);
    }
    const fcNonSec = { fingerprint: 'src/y.ts:1:logic', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'fc/correctness#1' };
    expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [fcNonSec] }, [{ ...verifiedNotes[0]!, finding: 'fc/correctness#1' }]).map(x => x.length)).toEqual([1, 1]);

    // Hardening (d): stillRaisedIn matches path:line regardless of category (exact and shifted)
    const diffCatSameLine = { fingerprint: 'src/x.ts:1:correctness', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/correctness#1' };
    expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [diffCatSameLine] }, [{ ...verifiedNotes[0]!, finding: 'src/x.ts:1:correctness' }])).toEqual([[], []]);
    const shiftedDiffCat = raised({ 'src/x.ts': lines(20), 'src/y.ts': 'export const y = 2;\n' }, { ...blocker, fingerprint: 'src/x.ts:10:outside-voice', ledger_id: ID });
    shiftedDiffCat.f.write({ 'src/x.ts': lines(5, 'top') + lines(20) });
    shiftedDiffCat.f.git('add', '-A');
    shiftedDiffCat.f.git('commit', '-qm', 'shift unfixed line', '--trailer', 'Review-Finding: ' + ID + ' reader=outside-voice');
    logRow(shiftedDiffCat, 'review', {
      pass: 3, range_base: null, completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
      findings: [{ fingerprint: 'src/x.ts:15:correctness', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/correctness#1' }],
    });
    ruleAt(shiftedDiffCat, 'src/x.ts:15:correctness');
    const sdcW = summaryThenWrite(shiftedDiffCat).w;
    expect(sdcW.status).toBe(3);
    expect(sdcW.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    // Positive control: a ruled finding on a different line of the same file still clears
    const diffLineSameFile = { fingerprint: 'src/x.ts:2:correctness', severity: 'CRITICAL', action: 'open', blocking: true, gate: null, ledger_id: 'p3/correctness#2' };
    expect(runBoth({ ...pass3, issues_found: 1, critical: 1, findings: [diffLineSameFile] }, [{ ...verifiedNotes[0]!, finding: 'src/x.ts:2:correctness' }]).map(x => x.length)).toEqual([1, 1]);
  });
});
