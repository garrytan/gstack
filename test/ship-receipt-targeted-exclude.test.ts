/**
 * The receipt's targeted check under review_exclude_paths (GST-1900; HARN-1, harness-evals#322): a file the base policy
 * excludes names no targeted class at receipt write, carry or the queue.
 * An exclusion that is not active (no key, a pattern only the branch adds, a gate scan the receipt does not bind) excludes
 * nothing, so every class is still named.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { extractReceipt } from '../lib/ship-receipt';
import { bindShippedReceipt, receiptReviewAtHead, receiptTargetedAtHead, targetedClassesSince } from '../lib/ship-receipt-depth';
import { REVIEW_EXCLUDE_KEY_VERSION } from '../lib/ship-policy';
import { cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const SQLITE = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(64, 1)]);
const LEDGER = 'probe/probe-cc.ledger.sqlite';
const policyFile = (patterns: string[]) => ({ '.gstack/ship-policy.json': JSON.stringify({ review_exclude_paths: patterns, min_gstack_version: REVIEW_EXCLUDE_KEY_VERSION }) + '\n' });

/** A branch that commits SQLite ledgers (HARN-1's probe ledger shape) and a docs note; the policy sits on the base, or on the branch only. */
function branch(patterns: string[] | null, ledgers: string[], on: 'base' | 'branch' = 'base'): FixtureRepo {
  const repo = makeFixtureRepo({ prefix: 'gstack-targeted-exclude-', baseFiles: patterns && on === 'base' ? policyFile(patterns) : {} });
  repos.push(repo);
  for (const rel of ledgers) {
    fs.mkdirSync(path.dirname(path.join(repo.work, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.work, rel), SQLITE);
    repo.git('add', rel);
  }
  commit(repo, { 'docs/probe.md': '# probe\n', ...(patterns && on === 'branch' ? policyFile(patterns) : {}) });
  return repo;
}
const planOf = (repo: FixtureRepo) => JSON.parse(runBin(repo, 'gstack-review-plan', ['--base', 'main', '--json']).out);
const requiredIn = (text: string) => /REVIEW_TARGETED: required=(\S+)/.exec(text)?.[1];
/** Receipt write with no targeted record and the digest the plan printed, as /ship writes it when the plan names no class. */
function writeReceipt(repo: FixtureRepo, digest: string) {
  const body = path.join(repo.root, 'body.md');
  const r = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '7', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--body', body, '--review-exclude', digest]);
  return { ...r, body };
}

/** The targeted verdict at HEAD for the receipt the plan's exclusion digest was written into. */
function verdictAtHead(repo: FixtureRepo, body: string) {
  const { ok, line } = receiptTargetedAtHead(repo.work, 'origin/main', extractReceipt(fs.readFileSync(body, 'utf8')).receipt!, repo.git('rev-parse', 'HEAD'));
  return { ok, line };
}

describe('the receipt reads the targeted classes at the head the exclusion was read at (GST-1900)', () => {
  // Value: protects=a ledger under review_exclude_paths names no money class at receipt write, carry or ready
  //   fails_when=receiptTargetedAtHead classifies excluded paths (HARN-1: REVIEW_TARGETED required=money)
  //   why_new=the exclusion tests check the receipt digest, never the receipt's targeted verdict
  //   seam=gstack-review-plan --json, gstack-ship-receipt write, receiptTargetedAtHead, bindShippedReceipt on one head
  test('an excluded money path gives no class at write or at the queue', () => {
    const repo = branch(['probe/**'], [LEDGER]);
    const plan = planOf(repo);
    expect(plan.review_exclude).toMatchObject({ state: 'active', excluded: 1, kept: 0 });
    expect(plan.targeted.classes).toEqual([]);
    const bare = writeReceipt({ ...repo, reviewed: false }, plan.review_exclude.digest);
    expect({ status: bare.status, dispatches: plan.dispatches }, bare.err).toEqual({ status: EXIT.ok, dispatches: [] });
    expect(bare.err).toContain('REVIEWERS: not_required');
    const w = writeReceipt(repo, plan.review_exclude.digest);
    expect({ status: w.status, targeted: requiredIn(w.err) ?? null }).toEqual({ status: EXIT.ok, targeted: null });
    const text = fs.readFileSync(w.body, 'utf8');
    const receipt = extractReceipt(text).receipt!;
    const head = repo.git('rev-parse', 'HEAD');
    const atHead = receiptTargetedAtHead(repo.work, 'origin/main', receipt, head);
    expect({ ok: atHead.ok, required: requiredIn(atHead.line) }).toEqual({ ok: true, required: 'none' });
    const queue = bindShippedReceipt(repo.work, 'origin/main', text, undefined, [head]);
    expect(requiredIn(queue.ok ? queue.targetedLine : queue.targetedLine ?? queue.message)).toBe('none');
  }, 180_000);

  // Value: protects=a money path outside the patterns still names money beside an excluded one
  //   fails_when=the exclusion fix drops every path, or classifies only the excluded file set
  //   why_new=the narrowing must keep the classes of the paths reviewers read
  //   seam=gstack-review-plan --json and gstack-ship-receipt write on one head
  test('a money path the patterns do not match still names money at write', () => {
    const repo = branch(['probe/**'], [LEDGER, 'results/spend.ledger.sqlite']);
    const plan = planOf(repo);
    expect(plan.review_exclude).toMatchObject({ state: 'active', excluded: 1 });
    const w = writeReceipt(repo, plan.review_exclude.digest);
    expect(w.status, w.err).toBe(EXIT.ok);
    expect(verdictAtHead(repo, w.body)).toEqual({ ok: true, line: 'REVIEW_TARGETED: required=money receipt=none verdict=not-required' });
  }, 180_000);

  // Value: protects=no key, or a pattern only the branch adds, excludes nothing, so the ledger still names money
  //   fails_when=the receipt reads a head-only or absent policy as an exclusion
  //   why_new=these are the states the exclusion must not narrow
  //   seam=gstack-review-plan --json and gstack-ship-receipt write on one head
  for (const [name, patterns, on] of [['no review_exclude_paths', null, 'base'], ['a pattern only the branch adds', ['probe/**'], 'branch']] as const) {
    test(`${name} still names money at write`, () => {
      const repo = branch(patterns ? [...patterns] : null, [LEDGER], on);
      const plan = planOf(repo);
      expect(plan.review_exclude?.state ?? 'none').not.toBe('active');
      const w = writeReceipt(repo, 'none');
      expect(w.status, w.err).toBe(EXIT.ok);
      expect(requiredIn(verdictAtHead(repo, w.body).line)).toBe('money');
    }, 180_000);
  }

  // Value: protects=a receipt whose gate scan names another head narrows nothing: every class is named
  //   fails_when=the targeted check takes the exclusion without the receipt's bound gate scan
  //   why_new=the gate scan decides which candidates the exclusion keeps; an unbound scan keeps them all
  //   seam=receiptTargetedAtHead on a written receipt with its gate_scan head moved
  test('a receipt that does not bind the gate scan to its head names every class', () => {
    const repo = branch(['probe/**'], [LEDGER]);
    const w = writeReceipt(repo, planOf(repo).review_exclude.digest);
    expect(w.status).toBe(EXIT.ok);
    const receipt = extractReceipt(fs.readFileSync(w.body, 'utf8')).receipt!;
    const unbound = { ...receipt, review_depth: { ...receipt.review_depth!, gate_scan: { ...receipt.review_depth!.gate_scan, head: '0'.repeat(40) } } };
    const v = receiptTargetedAtHead(repo.work, 'origin/main', unbound, repo.git('rev-parse', 'HEAD'));
    expect(requiredIn(v.line)).toBe('money,gate,auth,secret');
  }, 180_000);

  // Value: protects=a targeted record carries past a later commit that only changes an excluded ledger
  //   fails_when=targetedClassesSince classifies paths the head's exclusion leaves out
  //   why_new=write's since read is the other targeted read in lib/ship-receipt-depth.ts with no exclusion
  //   seam=targetedClassesSince with the exclusion receiptReviewAtHead gives write; no_claim=the CLI's product-patch check
  test('the change since a targeted read names no class for a ledger the head excludes, and money without the exclusion', () => {
    const repo = branch(['probe/**'], []);
    const read = repo.git('rev-parse', 'HEAD');
    fs.mkdirSync(path.join(repo.work, 'probe'), { recursive: true });
    fs.writeFileSync(path.join(repo.work, LEDGER), SQLITE);
    repo.git('add', LEDGER);
    const head = commit(repo, { 'docs/probe.md': '# probe\n\nThe ledger is committed.\n' }, 'probe ledger');
    const prior = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = path.join(repo.root, 'receipt-state');
    try {
      const { exclude } = receiptReviewAtHead(repo.work, 'main', path.join(import.meta.dir, '..', 'bin'), head);
      expect(exclude.state === 'active' ? [...exclude.excluded] : exclude.state).toEqual([LEDGER]);
      expect(targetedClassesSince(repo.work, read, head, 'main', exclude.state === 'active' ? exclude.excluded : undefined)).toEqual([]);
      expect(targetedClassesSince(repo.work, read, head, 'main')).toEqual(['money']);
    } finally { if (prior === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prior; }
  }, 180_000);
});
