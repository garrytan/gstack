/**
 * GST-3532 (GBRA-615, gbrain#10059): Step 14.5's docs audit corrected one line in a doc the review keeps for reviewers to read
 * (docs/guides/secret-store.md, a gate path) after the PR's last review round. Receipt write refused on review_exclude, because
 * the docs-audit exception binds only docs the exclusion hides or keeps because code names them, and the only fix it offered was
 * another review round, which the round cap forbids. Write now asks for one scoped reader of that audit change instead (not a
 * review round under R51): it writes the packet, and a clean record bound to the packet binds into the receipt. A finding, a stale
 * record, or an edit too large for one reader still refuses.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { REVIEW_EXCLUDE_KEY_VERSION } from '../lib/ship-policy';
import { cleanup, commit, makeFixtureRepo, runBin, write, type FixtureRepo } from './helpers/pregate-fixture';
import { seedCleanReviewLoop, seedRepoReviewLoop } from './helpers/review-loop-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const DOC = 'docs/guides/secret-store.md';
const policyText = JSON.stringify({ review_exclude_paths: ['docs/**'], min_gstack_version: REVIEW_EXCLUDE_KEY_VERSION }) + '\n';
const STORE = ['# Secret store', '', 'A token is read from the store and retried 4 times on a timeout.', ''];

/** The PR adds the store and its doc; the review reads them; the docs audit then edits the doc (`lines` replace the retry line) and adds a page the exclusion hides, which changes the selection. */
function auditedAfterReview(lines = ['A token is read from the store and retried 2 times on a timeout.'], { store = STORE, crlf = false } = {}) {
  const repo = makeFixtureRepo({ prefix: 'gst3532-', baseFiles: { '.gstack/ship-policy.json': policyText, 'lib/index.js': 'exports.i = 1;\n' } });
  repos.push(repo);
  if (crlf) repo.git('config', 'core.autocrlf', 'true');
  commit(repo, { 'lib/secret-store.js': 'exports.retries = 2;\n', [DOC]: store.join('\n') }, 'feat: secret store');
  if (crlf) { fs.rmSync(path.join(repo.work, DOC)); repo.git('checkout', '--', DOC); expect(fs.readFileSync(path.join(repo.work, DOC), 'utf8')).toContain('\r\n'); }
  const plan = JSON.parse(runBin(repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).out);
  const reviewed = plan.review_exclude.digest as string;
  const base = repo.git('rev-parse', 'origin/main');
  const snapshot = (out: string, extra: string[] = []) => runBin(repo, 'gstack-docs-candidate', ['snapshot', '--out', out, '--audit-id', 'ship-docs-1', '--mode', 'edit', '--base', base, '--docs', 'docs', '--run', '/records/ship-record.md', ...extra]);
  const pre = path.join(repo.root, 'docs-audit.json');
  expect(snapshot(pre).status).toBe(0);
  write(repo.work, DOC, [store[0], store[1], ...lines, ''].join('\n'));
  write(repo.work, 'docs/guides/restore.md', '# Restore\n\nRestore reads the sealed copy back.\n');
  const post = path.join(repo.root, 'ship-docs-1-post.json');
  expect(snapshot(post, ['--pre', pre]).status).toBe(0);
  commit(repo, {}, 'docs audit');
  const head = repo.git('rev-parse', 'HEAD');
  const body = path.join(repo.root, 'body.md');
  const writeReceipt = (extra: string[] = []) => runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '10059', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo), '--body', body,
    '--review-exclude', reviewed, '--docs-post', post, '--docs-pre', pre,
    '--review-targeted', JSON.stringify({ classes: ['money', 'gate', 'auth', 'secret'], rules: 'r', brief_sha: 'a'.repeat(64), status: 'done', findings: 0, raised_by: 'targeted', head }), ...extra]);
  const record = (over: Record<string, unknown>) => { const f = path.join(repo.root, 'docs-read.json'); fs.writeFileSync(f, JSON.stringify({ head, paths: [DOC], reviewer: 'claude-opus-5-5', verdict: 'clean', ...over })); return f; };
  return { repo, head, body, reviewed, writeReceipt, record };
}
const packetOf = (err: string) => /reads (\S+\.md)/.exec(err)?.[1];
const shaOf = (err: string) => /"packet_sha256":"([0-9a-f]{64})"/.exec(err)?.[1];

describe('a docs-audit edit to a doc the reviewers read takes one scoped reader after the round cap (GST-3532)', () => {
  // Value: protects=a /ship run whose docs audit corrected a reviewed gate-path doc after the last round still gets its receipt
  //   (gbrain#10059 was waived to land); fails_when=write offers only another review round, or binds without anyone reading the
  //   audit's change; seam=gstack-ship-receipt write --docs-post --docs-audit-read; no_claim=gh
  test('the gbrain#10059 shape: write asks for one reader, and its clean record binds into the receipt', () => {
    const s = auditedAfterReview();
    const ask = s.writeReceipt();
    expect(ask.status).toBe(EXIT.fail);
    expect(ask.err).toContain('RECEIPT_DOCS_AUDIT_READ');
    expect(ask.err).toContain('not a review round');
    const packet = packetOf(ask.err)!;
    const text = fs.readFileSync(packet, 'utf8');
    expect(text).toContain('-A token is read from the store and retried 4 times on a timeout.');
    expect(text).toContain('+A token is read from the store and retried 2 times on a timeout.');
    const w = s.writeReceipt(['--docs-audit-read', s.record({ packet_sha256: shaOf(ask.err) })]);
    expect({ status: w.status, err: w.status === EXIT.ok ? '' : w.err }).toEqual({ status: EXIT.ok, err: '' });
    expect(w.err).toContain('REVIEW_EXCLUDE_DOCS_AUDIT:');
    expect(JSON.parse(/```gstack-ship-receipt\n([\s\S]*?)\n```/.exec(fs.readFileSync(s.body, 'utf8'))![1]!).docs_audit_read).toEqual({ paths: [DOC], reviewer: 'claude-opus-5-5', packet_sha256: shaOf(ask.err) });
  }, 240_000);

  // Value: protects=a reader's finding, a record for another packet or head, and an edit too big for one reader keep refusing
  //   (negative controls); fails_when=any record binds; seam=gstack-ship-receipt write --docs-audit-read; no_claim=-
  test('a finding, a stale record or a large edit still refuses', () => {
    const s = auditedAfterReview();
    const sha = shaOf(s.writeReceipt().err);
    const finding = s.writeReceipt(['--docs-audit-read', s.record({ packet_sha256: sha, verdict: 'findings' })]);
    expect(finding.status).toBe(EXIT.fail);
    expect(finding.err).toContain('not clean');
    const stale = s.writeReceipt(['--docs-audit-read', s.record({ packet_sha256: '0'.repeat(64) })]);
    expect(stale.status).toBe(EXIT.fail);
    expect(stale.err).toContain('packet_sha256');
    const other = s.writeReceipt(['--docs-audit-read', s.record({ packet_sha256: sha, head: '0'.repeat(40) })]);
    expect(other.status).toBe(EXIT.fail);
    const big = auditedAfterReview(Array.from({ length: 25 }, (_, i) => `Line ${i} of a rewritten section.`));
    const r = big.writeReceipt();
    expect(r.status).toBe(EXIT.fail);
    expect(r.err).not.toContain('RECEIPT_DOCS_AUDIT_READ');
    expect(r.err).toContain('too large for one scoped reader');
  }, 240_000);

  // Value: protects=the packet shows the reader every line the audit changed, including doc lines that begin with "-- " or "++ ",
  //   and builds from git's blob when autocrlf left the snapshot hashing CRLF bytes; fails_when=the packet drops such a line, or
  //   write refuses because the snapshot's CRLF hash is no git object; seam=gstack-ship-receipt write --docs-post; no_claim=-
  test('the packet keeps dash-led doc lines and survives autocrlf', () => {
    const dashed = auditedAfterReview([STORE[2]!, '++ The sealed copy is kept for a day.'], { store: [...STORE.slice(0, 3), '-- The old copy is kept for a week.', ''] });
    const ask = dashed.writeReceipt();
    expect(ask.err).toContain('RECEIPT_DOCS_AUDIT_READ');
    const text = fs.readFileSync(packetOf(ask.err)!, 'utf8');
    expect(text).toContain('\n--- The old copy is kept for a week.\n');
    expect(text).toContain('\n+++ The sealed copy is kept for a day.\n');
    const crlf = auditedAfterReview(undefined, { crlf: true });
    const w = crlf.writeReceipt();
    expect(w.err).toContain('RECEIPT_DOCS_AUDIT_READ');
    expect(fs.readFileSync(packetOf(w.err)!, 'utf8')).toContain('+A token is read from the store and retried 2 times on a timeout.');
  }, 240_000);

  // Value: protects=an audit change git shows with no text hunk (a NUL byte, or a doc over core.bigFileThreshold) refuses instead of
  //   handing the reader an empty packet a clean record would bind; fails_when=write asks for a reader of an empty diff;
  //   seam=gstack-ship-receipt write --docs-post; no_claim=-
  test('a change git shows with no text hunk refuses', () => {
    const nul = auditedAfterReview(['A token is read from the store and retried\0 2 times on a timeout.']).writeReceipt();
    const big = auditedAfterReview();
    big.repo.git('config', 'core.bigFileThreshold', '16');
    const large = big.writeReceipt();
    for (const r of [nul, large]) {
      expect(r.status).toBe(EXIT.fail);
      expect(r.err).not.toContain('RECEIPT_DOCS_AUDIT_READ');
      expect(r.err).toContain('with no text hunk');
    }
  }, 240_000);
});

describe('gstack-ship-receipt write binds review_exclude when only verified ruled edits changed the selection', () => {
  // Value: protects=a Captain-ruled edit (edit:<path>) that adds, modifies, or deletes files under review_exclude_paths
  //   after the final review binds into gstack-ship-receipt write without demanding another review round;
  //   negative controls keep unruled or post-ruling edits refused; seam=lib/ship-receipt-depth.ts writeExcludeBinds
  test('verified edit:<path> rulings bind the changed review_exclude selection; missing or stale rulings still refuse', () => {
    const repo = makeFixtureRepo({ prefix: 'exclude-ruled-', baseFiles: { '.gstack/ship-policy.json': policyText, 'lib/index.js': 'exports.i = 1;\n' } });
    repos.push(repo);
    const env = { GSTACK_APPROVALS_MIRROR: '0' };
    commit(repo, { 'lib/feature.js': 'exports.v = 1;\n', 'docs/guides/notes.md': '# Notes\n\nInitial doc.\n' }, 'feat: initial');
    const plan = JSON.parse(runBin(repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json'], env).out);
    const reviewed = plan.review_exclude.digest as string;

    commit(repo, {
      'docs/guides/notes.md': '# Notes\n\nUpdated doc after review.\n',
      'docs/guides/extra.md': '# Extra\n\nAdded doc after review.\n',
    }, 'post-review ruled doc edits');
    const head = repo.git('rev-parse', 'HEAD');
    const body = path.join(repo.root, 'body.md');
    const writeReceipt = () => runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '42', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo, env), '--body', body, '--review-exclude', reviewed], env);
    const rule = (file: string) => runBin(repo, 'gstack-approvals', ['rule', '--finding', `edit:${file}`, '--head', head, '--reason', 'ships as a disclosed note', '--words', 'ship it with the note', '--by', 'Main Reviewer'], env);

    // Unruled: must refuse.
    fs.writeFileSync(body, '## Summary\n\nChange.\n');
    const unruled = writeReceipt();
    expect(unruled.status).toBe(EXIT.fail);
    expect(unruled.err).toContain('field=review_exclude');

    // Only one of the two changed files ruled: must still refuse.
    expect(rule('docs/guides/notes.md').status).toBe(0);
    const ruling1 = runBin(repo, 'gstack-approvals', ['rulings'], env).out.trim();
    fs.writeFileSync(body, `## Summary\n\nChange.\n\n${ruling1}\n`);
    const partial = writeReceipt();
    expect(partial.status).toBe(EXIT.fail);
    expect(partial.err).toContain('field=review_exclude');

    // Both changed files ruled at HEAD: must bind cleanly and record HEAD's digest.
    expect(rule('docs/guides/extra.md').status).toBe(0);
    const rulings = runBin(repo, 'gstack-approvals', ['rulings'], env).out.trim();
    fs.writeFileSync(body, `## Summary\n\nChange.\n\n${rulings}\n`);
    const ok = writeReceipt();
    expect({ status: ok.status, err: ok.status === EXIT.ok ? '' : ok.err }).toEqual({ status: EXIT.ok, err: '' });
    expect(ok.err).toContain('REVIEW_EXCLUDE_RULED_EDIT:');
    const receipt = JSON.parse(/```gstack-ship-receipt\n([\s\S]*?)\n```/.exec(fs.readFileSync(body, 'utf8'))![1]!);
    expect(receipt.review_exclude.digest).not.toBe(reviewed);

    // Negative control: editing a ruled file again after the ruling must refuse again.
    commit(repo, { 'docs/guides/extra.md': '# Extra\n\nUnruled edit after ruling.\n' }, 'unruled edit');
    const stale = writeReceipt();
    expect(stale.status).toBe(EXIT.fail);
    expect(stale.err).toContain('field=review_exclude');
  }, 240_000);

  test('combined Step 14.5 docs audit and a subsequent verified ruled edit bind together', () => {
    const repo = makeFixtureRepo({ prefix: 'exclude-ruled-audit-', baseFiles: { '.gstack/ship-policy.json': policyText, 'lib/index.js': 'exports.i = 1;\n' } });
    repos.push(repo);
    const env = { GSTACK_APPROVALS_MIRROR: '0' };
    commit(repo, { 'lib/feature.js': 'exports.v = 1;\n', 'docs/guides/notes.md': '# Notes\n\nInitial doc.\n' }, 'feat: initial');
    const plan = JSON.parse(runBin(repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json'], env).out);
    const reviewed = plan.review_exclude.digest as string;
    const base = repo.git('rev-parse', 'origin/main');
    const snapshot = (out: string, extra: string[] = []) => runBin(repo, 'gstack-docs-candidate', ['snapshot', '--out', out, '--audit-id', 'ship-docs-1', '--mode', 'edit', '--base', base, '--docs', 'docs', '--run', '/records/ship-record.md', ...extra], env);
    const pre = path.join(repo.root, 'pre.json');
    expect(snapshot(pre).status).toBe(0);
    write(repo.work, 'docs/guides/audited.md', '# Audited\n\nAdded by Step 14.5 docs audit.\n');
    const post = path.join(repo.root, 'post.json');
    expect(snapshot(post, ['--pre', pre]).status).toBe(0);
    commit(repo, {}, 'docs audit');
    commit(repo, { 'docs/guides/ruled.md': '# Ruled\n\nAdded by a ruled edit.\n' }, 'ruled edit');
    const head = repo.git('rev-parse', 'HEAD');
    expect(runBin(repo, 'gstack-approvals', ['rule', '--finding', 'edit:docs/guides/ruled.md', '--head', head, '--reason', 'ships as a disclosed note', '--words', 'ship it with the note', '--by', 'Main Reviewer'], env).status).toBe(0);
    const rulings = runBin(repo, 'gstack-approvals', ['rulings'], env).out.trim();
    const body = path.join(repo.root, 'body.md');
    fs.writeFileSync(body, `## Summary\n\nChange.\n\n${rulings}\n`);
    const ok = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '43', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo, env), '--body', body, '--review-exclude', reviewed, '--docs-post', post, '--docs-pre', pre], env);
    expect({ status: ok.status, err: ok.status === EXIT.ok ? '' : ok.err }).toEqual({ status: EXIT.ok, err: '' });
    expect(ok.err).toContain('REVIEW_EXCLUDE_RULED_EDIT:');
    expect(ok.err).toContain('REVIEW_EXCLUDE_DOCS_AUDIT:');
  }, 240_000);

  test('combined Step 14.5 docs audit requiring a scoped docsRead and a later ruled edit emits packet and binds docsRead at real HEAD', () => {
    const s = auditedAfterReview();
    const env = { GSTACK_APPROVALS_MIRROR: '0' };
    commit(s.repo, { 'docs/guides/ruled-after.md': '# Ruled\n\nAdded after docs audit.\n' }, 'ruled edit after docs audit');
    const head = s.repo.git('rev-parse', 'HEAD');
    expect(runBin(s.repo, 'gstack-approvals', ['rule', '--finding', 'edit:docs/guides/ruled-after.md', '--head', head, '--reason', 'ships as a disclosed note', '--words', 'ship it with the note', '--by', 'Main Reviewer'], env).status).toBe(0);
    const rulings = runBin(s.repo, 'gstack-approvals', ['rulings'], env).out.trim();
    fs.writeFileSync(s.body, `## Summary\n\nChange.\n\n${rulings}\n`);
    const post = path.join(s.repo.root, 'ship-docs-1-post.json');
    const pre = path.join(s.repo.root, 'docs-audit.json');
    const seedLoop = seedRepoReviewLoop(s.repo, env);
    const writeAtHead = (extra: string[] = []) => runBin(s.repo, 'gstack-ship-receipt', [
      'write', '--pr', '10059', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedLoop, '--body', s.body,
      '--review-exclude', s.reviewed, '--docs-post', post, '--docs-pre', pre,
      '--review-targeted', JSON.stringify({ classes: ['money', 'gate', 'auth', 'secret'], rules: 'r', brief_sha: 'a'.repeat(64), status: 'done', findings: 0, raised_by: 'targeted', head }),
      ...extra,
    ], env);
    const ask = writeAtHead();
    expect(ask.status).toBe(EXIT.fail);
    expect(ask.err).toContain('RECEIPT_DOCS_AUDIT_READ');
    const sha = shaOf(ask.err);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    const readRec = path.join(s.repo.root, 'docs-read-at-head.json');
    fs.writeFileSync(readRec, JSON.stringify({ head, paths: [DOC], reviewer: 'claude-opus-5-5', verdict: 'clean', packet_sha256: sha }));
    const bound = writeAtHead(['--docs-audit-read', readRec]);
    expect(bound.status, bound.err).toBe(EXIT.ok);
    expect(bound.err).toContain('REVIEW_EXCLUDE_RULED_EDIT:');
    expect(bound.err).toContain('REVIEW_EXCLUDE_DOCS_AUDIT:');
  }, 240_000);

  test('ruled edit that flips an unruled excluded file to named-by-code refuses, and a ruled edit before a no-op docs audit binds with --docs-post', () => {
    const repo = makeFixtureRepo({ prefix: 'exclude-ruled-edge-', baseFiles: { '.gstack/ship-policy.json': policyText, 'lib/index.js': 'exports.i = 1;\n' } });
    repos.push(repo);
    const env = { GSTACK_APPROVALS_MIRROR: '0' };
    commit(repo, { 'lib/feature.js': 'exports.v = 1;\n', 'docs/guides/notes.md': '# Notes\n\nExcluded doc.\n' }, 'feat: initial');
    const plan = JSON.parse(runBin(repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json'], env).out);
    const reviewed = plan.review_exclude.digest as string;

    // 1. Ruled edit before a no-op Step 14.5 docs audit must still bind when --docs-post is passed.
    commit(repo, { 'docs/guides/ruled-only.md': '# Ruled\n\nAdded before docs audit.\n' }, 'ruled edit');
    const head1 = repo.git('rev-parse', 'HEAD');
    const base = repo.git('rev-parse', 'origin/main');
    const snapshot = (out: string, extra: string[] = []) => runBin(repo, 'gstack-docs-candidate', ['snapshot', '--out', out, '--audit-id', 'ship-docs-noop', '--mode', 'edit', '--base', base, '--docs', 'docs', '--run', '/records/ship-record.md', ...extra], env);
    const pre = path.join(repo.root, 'noop-pre.json');
    const post = path.join(repo.root, 'noop-post.json');
    expect(snapshot(pre).status).toBe(0);
    expect(snapshot(post, ['--pre', pre]).status).toBe(0);
    expect(runBin(repo, 'gstack-approvals', ['rule', '--finding', 'edit:docs/guides/ruled-only.md', '--head', head1, '--reason', 'ships as a disclosed note', '--words', 'ship it with the note', '--by', 'Main Reviewer'], env).status).toBe(0);
    const body = path.join(repo.root, 'body-edge.md');
    fs.writeFileSync(body, `## Summary\n\nChange.\n\n${runBin(repo, 'gstack-approvals', ['rulings'], env).out.trim()}\n`);
    const noopOk = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '44', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', ...seedRepoReviewLoop(repo, env), '--body', body, '--review-exclude', reviewed, '--docs-post', post, '--docs-pre', pre], env);
    expect({ status: noopOk.status, err: noopOk.status === EXIT.ok ? '' : noopOk.err }).toEqual({ status: EXIT.ok, err: '' });
    expect(noopOk.err).toContain('REVIEW_EXCLUDE_RULED_EDIT:');

    // 2. Ruled source edit that starts naming an unruled excluded doc (flipping it to named-by-code) must refuse.
    commit(repo, { 'lib/feature.js': "exports.v = 'docs/guides/notes.md';\n" }, 'code starts naming excluded doc');
    const head2 = repo.git('rev-parse', 'HEAD');
    expect(runBin(repo, 'gstack-approvals', ['rule', '--finding', 'edit:lib/feature.js', '--head', head2, '--reason', 'ships as a disclosed note', '--words', 'ship it with the note', '--by', 'Main Reviewer'], env).status).toBe(0);
    fs.writeFileSync(body, `## Summary\n\nChange.\n\n${runBin(repo, 'gstack-approvals', ['rulings'], env).out.trim()}\n`);
    const flipped = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '44', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--body', body, '--review-exclude', reviewed], env);
    expect(flipped.status).toBe(EXIT.fail);
    expect(flipped.err).toContain('field=review_exclude');
  }, 240_000);
});
