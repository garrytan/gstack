import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseReviewTargeted, plainDocsSince, targetedClassesSince } from '../lib/ship-receipt-depth';
import { targetedPatchId } from '../lib/review-targeted';
import { targetedDelta } from '../lib/review-targeted-delta';

const BIN = path.join(import.meta.dir, '..', 'bin');
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

const MONEY_CODE = 'export const spendCapUsd = 25;\nexport function charge(amountUsd: number) { if (amountUsd > spendCapUsd) throw new Error("over cap"); return amountUsd; }\n';

/** A branch whose reviewed head adds money code (the targeted reader read it), as on harness-evals #225 at 563f858. */
function reviewed(baseFiles: Record<string, string> = {}, branchFiles: Record<string, string> = { 'src/billing.ts': MONEY_CODE }): { dir: string; env: NodeJS.ProcessEnv; git: (...a: string[]) => string; commit: (files: Record<string, string>, msg: string) => string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'targeted-delta-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'targeted-delta-state-'));
  dirs.push(dir, state);
  const env: NodeJS.ProcessEnv = { ...process.env, GSTACK_STATE_ROOT: state, GSTACK_APPROVALS_MIRROR: '0' };
  delete env.GSTACK_APPROVALS_DIR;
  const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
  const commit = (files: Record<string, string>, msg: string) => {
    for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text); }
    git('add', '.'); git('commit', '-qm', msg);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
  commit({ 'README.md': '# x\n', ...baseFiles }, 'base');
  git('checkout', '-qb', 'feat');
  commit(branchFiles, 'money');
  return { dir, env, git, commit };
}
const plan = (r: { dir: string; env: NodeJS.ProcessEnv }, args: string[]) => spawnSync(path.join(BIN, 'gstack-review-plan'), ['--base', 'main', '--gate-tagged', '0', ...args], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: r.env });
const patchOf = (r: { dir: string; env: NodeJS.ProcessEnv }) => JSON.parse(plan(r, ['--json']).stdout).targeted.targeted_patch_id as string;
const dispatches = (stdout: string) => stdout.split('\n').filter(l => l.startsWith('DISPATCH: '));
/** The loop finished clean: a clean round 2, nothing open. */
const done = (rangeBase: string, ran: string) => ['--pass', '2', '--last', 'full', '--range-base', rangeBase, '--targeted-ran', ran];

describe('GST-1598: a delta after an earlier targeted read', () => {
  // Value: protects=a code change after the loop keeps today's route (the review loop, not a targeted-only read: since GST-3562
  //   part 4 the plan refuses until the step names its fix); fails_when=the targeted-only step admits a code delta; seam=bin/gstack-review-plan; no_claim=how finish routes it
  test('a code delta after the read refuses until the step names its fix', () => {
    const r = reviewed();
    const read = r.git('rev-parse', 'HEAD');
    const readPatch = patchOf(r);
    r.commit({ 'src/billing.ts': MONEY_CODE.replace('25', '50'), 'changelog.d/eval-cost.md': '- Cap raised to $50.\n' }, 'code');
    const p = plan(r, done(read, readPatch));
    expect(p.status, p.stderr).toBe(3);
    expect(p.stderr).toContain('review_required_no_readers');
    expect(dispatches(p.stdout)).toEqual([]);
  });

  // Value: protects=a plain docs change still carries the record, so no reader is spent on it (GST-1195), and the range_base must be
  //   the commit the targeted reader read; fails_when=the plan dispatches on plain docs or on a range_base whose patch the passed
  //   --targeted-ran does not name (since GST-3562 part 4 that plan refuses until the step names its fix); seam=bin/gstack-review-plan; no_claim=receipt carry itself (parseReviewTargeted's tests)
  test('plain docs, or a range_base the targeted read did not read, dispatch nothing', () => {
    const r = reviewed();
    const read = r.git('rev-parse', 'HEAD');
    const readPatch = patchOf(r);
    r.commit({ 'docs/howto.md': '# How to\nRun the setup script first.\n' }, 'plain docs');
    expect(dispatches(plan(r, done(read, readPatch)).stdout)).toEqual([]);
    const plainHead = r.git('rev-parse', 'HEAD');
    r.commit({ 'changelog.d/eval-cost.md': '- Each PR eval run now costs about $4.20.\n' }, 'claim');
    const wrong = plan(r, done(plainHead, readPatch));
    expect(dispatches(wrong.stdout)).toEqual([]);
    expect([wrong.status, wrong.stderr.includes('review_required_no_readers')]).toEqual([3, true]);
  });

  // Value: protects=--force targeted no longer dispatches zero readers in silence: targeted is not a specialist, so the flag refuses and
  //   names the route; fails_when=--force targeted exits 0; seam=bin/gstack-review-plan; no_claim=other --force names
  test('--force targeted refuses and names the route', () => {
    const r = reviewed();
    const p = plan(r, ['--force', 'targeted']);
    expect(p.status).toBe(2);
    expect(p.stderr).toContain('--range-base');
    expect(p.stderr).toContain('--targeted-ran');
  });
});

describe('a targeted read on a non-ASCII path (#4520 ruled note)', () => {
  // Value: protects=the patch-id the targeted record stores and the one targetedDelta recomputes hash the same diff text when a
  //   path is non-ASCII, so a plain-docs follow-up carries the read; fails_when=targetedPatchId quotes the path (core.quotePath
  //   default) while the check does not, and the read never matches; seam=targetedPatchId and targetedDelta over a real git repo
  test('a plain-docs change after the read carries it instead of refusing --targeted-ran', () => {
    const r = reviewed({}, { 'src/caf\u00e9/billing.ts': MONEY_CODE });
    const read = r.git('rev-parse', 'HEAD');
    const ran = targetedPatchId(r.dir, r.git('merge-base', 'main', 'HEAD'));
    expect(ran).toMatch(/^[0-9a-f]{40}$/);
    r.commit({ 'docs/notes.md': '# Notes\n\nA plain paragraph.\n' }, 'docs');
    expect(targetedDelta(r.dir, 'main', read, ran)).toEqual({ state: 'skip', reason: expect.stringContaining('plain docs'), carried: true });
  });

  // Value: protects=a docs delta after an earlier targeted read never finishes unread, and the receipt still refuses that older
  //   record for a claim it never read; fails_when=the plan prints NEXT: done or dispatches a targeted reader, or the receipt binds the older record;
  //   seam=bin/gstack-review-plan, parseReviewTargeted with the receipt's own carry predicates
  test('the #225 shape: a money claim after the read refuses to finish until the step names its fix, and the receipt binds only a record read at HEAD', () => {
    const r = reviewed();
    const read = r.git('rev-parse', 'HEAD');
    const readPatch = patchOf(r);
    const head = r.commit({ 'changelog.d/eval-cost.md': '- Each PR eval run now costs about $4.20 instead of $11.\n' }, 'changelog');
    const p = plan(r, done(read, readPatch));
    expect(p.status).toBe(3);
    expect(p.stderr).toContain('(review_required_no_readers)');
    expect(dispatches(p.stdout)).toEqual([]);
    const named = plan(r, [...done(read, readPatch), '--fixed-below', '--adversarial-ran']);
    expect(named.status, named.stderr).toBe(0);
    expect(dispatches(named.stdout).length).toBeGreaterThan(0);
    const record = (at: string) => ({ classes: ['money'], rules: 'r', brief_sha: 'a'.repeat(64), status: 'done', findings: 0, raised_by: 'targeted', head: at });
    const productOf = (c: string) => spawnSync('git', ['patch-id', '--verbatim'], { input: spawnSync('git', ['diff', 'main', c], { cwd: r.dir, encoding: 'utf8', timeout: 10_000 }).stdout, cwd: r.dir, encoding: 'utf8', timeout: 10_000 }).stdout.split(' ')[0];
    const bind = (at: string) => parseReviewTargeted(record(at), productOf(head)!, productOf, from => targetedClassesSince(r.dir, from, head, 'main'), from => plainDocsSince(r.dir, from, head, 'main'));
    expect(bind(read).ok).toBe(false);
    expect(bind(head)).toMatchObject({ ok: true, targeted: { classes: ['money'], status: 'done' } });
  });

  test('a base merge that only moves context next to a branch hunk still refuses to finish on the claim after it', () => {
    const billing = (cap: string, note: string) => ['// billing', '// rates', `// ${note}`, '', `export const spendCapUsd = ${cap};`, 'export function charge(amountUsd: number) { if (amountUsd > spendCapUsd) throw new Error("over cap"); return amountUsd; }', ''].join('\n');
    const r = reviewed({ 'src/billing.ts': billing('25', 'old note') }, { 'src/billing.ts': billing('30', 'old note') });
    const read = r.git('rev-parse', 'HEAD');
    const readPatch = patchOf(r);
    r.git('checkout', '-q', 'main');
    r.commit({ 'src/billing.ts': billing('25', 'new note') }, 'base comment');
    r.git('checkout', '-q', 'feat');
    r.git('merge', '-q', '--no-edit', 'main');
    r.commit({ 'changelog.d/eval-cost.md': '- The spend cap is now $30.\n' }, 'claim');
    const p = plan(r, done(read, readPatch));
    expect(p.status).toBe(3);
    expect(p.stderr).toContain('(review_required_no_readers)');
    expect(dispatches(p.stdout)).toEqual([]);
    const named = plan(r, [...done(read, readPatch), '--fixed-below', '--adversarial-ran']);
    expect(named.status, named.stderr).toBe(0);
    expect(dispatches(named.stdout).length).toBeGreaterThan(0);
  });
});
