/**
 * GST-6852: Stop recursive review-of-review loops while preserving actual correctness checks.
 *
 * Part 1: Step 14.5 broad documentation audits cap at 1 pass per PR/branch across invocations,
 * auto-recorded by result and enforced by snapshot/broad-cap, with bounded direct verification
 * preserving prior freshness coverage.
 *
 * Part 2: Non-executable Markdown/text prose edits and non-billing review-ledger / round-cap
 * plumbing do not falsely trigger targeted (money) or invalidate a clean runtime targeted carry,
 * while real billing/payment/charge/invoice/pricing/auth/secret/security/data/gate diffs,
 * code/script .tmpl files, executable prose scripts, caller spend-ledger caps, and financial
 * doc claims remain strictly protected.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { collectCommit, collectLive } from '../lib/review-collect';
import { classifyDiff, depthOfCommitInput } from '../lib/review-depth';
import { AGENT_SKILL_PROMPT_PATH, FINANCIAL_WORDS, isMoneyPath, matchRisk, NON_BILLING_REVIEW_FILES, NON_MONEY_LEDGER_QUALIFIERS, RISK_RULES } from '../lib/review-risk';
import { TARGETED_RULES, targetedClasses, type TargetedInput } from '../lib/review-targeted';
import { ruledCarries, targetedDelta } from '../lib/review-targeted-delta';
import { admitBroadAudit, broadCompletionBlockReason, DOCS_BROAD_AUDIT_CAP, DOCS_BROAD_FAILURE_CAP, DOCS_VERIFY_CAP, docsVerifyPrompt, parseDocsResultFile, protectedDocsEdits, withBroadLaunch, withoutPendingBroadPrepare, withVerifyLaunch, type BroadAuditState, type DocsResult } from '../lib/ship-docs-result';
import { docsChangeSince, parseReviewTargeted, plainDocsSince, ruledEditsSince, targetedClassesSince } from '../lib/ship-receipt-depth';
import { checkoutTree } from '../lib/review-brief';
import { EXIT } from '../lib/headless-artifacts';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

setDefaultTimeout(120_000);
const ROOT = path.resolve(import.meta.dir, '..');
const repos: FixtureRepo[] = [];
const savedEnv = { ...process.env };
function restoreEnv() {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
}
const useRepoEnv = (repo: FixtureRepo, extra: Record<string, string> = {}) => {
  Object.assign(process.env, repo.env, extra);
  delete process.env.GSTACK_APPROVALS_DIR;
};
afterEach(() => {
  restoreEnv();
  while (repos.length) cleanup(repos.pop()!);
});

const commit = (repo: FixtureRepo, files: Record<string, string>, msg: string) => {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo.work, f)), { recursive: true });
    fs.writeFileSync(path.join(repo.work, f), text);
  }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', msg);
  return repo.git('rev-parse', 'HEAD');
};

const targetedInput = (paths: string[], o: Partial<TargetedInput> = {}): TargetedInput => ({
  paths,
  added: {},
  removed: {},
  scope: { SCOPE_AUTH: 'false' },
  gateTagged: 0,
  ...o,
});

const SAMPLE_PRIOR_RESULT: DocsResult = {
  schema_version: 1,
  audit_id: 'docs-broad-1',
  status: 'blocked',
  files_updated: [],
  files_reviewed: ['docs/guide.md', 'docs/api.md'],
  blockers: ['docs/guide.md:2 still has outdated flag description'],
  decisions: ['docs/api.md:1 verified current'],
  documentation_section: 'Broad audit found one accuracy blocker in docs/guide.md.',
};

describe('Part 1: Step 14.5 broad documentation audit 1-pass cap and bounded direct verification (GST-6852)', () => {
  // Value: protects=Step 14.5 broad audits cap at 1 pass per PR/branch across fresh invocation directories, auto-recorded by
  //   result and enforced mechanically by snapshot/broad-cap; fails_when=a second broad snapshot is admitted in a new record dir
  //   after result recorded completion, a corrupt cap file fails open, or --record succeeds with --kind verify; seam=gstack-docs-candidate
  test('broad cap persists across fresh invocation directories, auto-records on result, and refuses a second broad snapshot', () => {
    expect(DOCS_BROAD_AUDIT_CAP).toBe(1);
    expect(admitBroadAudit(null, 'broad')).toEqual({ allowed: true, kind: 'broad' });

    const repo = makeFixtureRepo({ prefix: 'gst6852-cap-' });
    repos.push(repo);
    commit(repo, { 'docs/guide.md': '# Guide\n', 'docs/api.md': '# API\n' }, 'seed docs');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat');
    commit(repo, { 'docs/guide.md': '# Guide\n\nUpdated guide.\n' }, 'branch change');

    const run1Dir = path.join(repo.root, 'ship-run-1');
    const run2Dir = path.join(repo.root, 'ship-run-2');
    fs.mkdirSync(run1Dir, { recursive: true });
    fs.mkdirSync(run2Dir, { recursive: true });

    const allowFirst = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--kind', 'broad']);
    expect([allowFirst.status, allowFirst.out.trim()]).toEqual([0, 'DOCS_BROAD_CAP: allow kind=broad (0/1 broad audit used)']);

    const snap1 = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', path.join(run1Dir, 'docs-broad-1.json'), '--audit-id', 'docs-broad-1', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md,docs/api.md',
    ]);
    expect(snap1.status, snap1.err).toBe(0);

    const childOut = path.join(run1Dir, 'child-1.txt');
    fs.writeFileSync(childOut, 'SESSION_KIND: spawned\n' + JSON.stringify(SAMPLE_PRIOR_RESULT) + '\n');
    const res1 = runBin(repo, 'gstack-docs-candidate', ['result', childOut, '--audit-id', 'docs-broad-1', '--out-dir', run1Dir]);
    expect(res1.status, res1.err).toBe(0);
    expect(res1.out).toContain('DOCS_RESULT: ok status=blocked');
    expect(res1.out).toContain('DOCS_BROAD_CAP: recorded audit_id=docs-broad-1 status=blocked');
    const priorResultFile = path.join(run1Dir, 'docs-broad-1-result.json');

    const refusedCap = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--kind', 'broad']);
    expect(refusedCap.status).toBe(3);
    expect(refusedCap.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');
    expect(refusedCap.out).toContain(`PRIOR_RESULT: ${priorResultFile}`);

    const refusedSnap2 = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', path.join(run2Dir, 'docs-broad-2.json'), '--audit-id', 'docs-broad-2', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md,docs/api.md',
    ]);
    expect(refusedSnap2.status).toBe(3);
    expect(refusedSnap2.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');
    expect(fs.existsSync(path.join(run2Dir, 'docs-broad-2.json'))).toBe(false);

    const allowVerify = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--kind', 'verify']);
    expect(allowVerify.status, allowVerify.err).toBe(0);
    expect(allowVerify.out).toContain('DOCS_BROAD_CAP: allow kind=verify (prior=docs-broad-1; bounded direct verification only)');

    const badRecord = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--kind', 'verify', '--record', priorResultFile]);
    expect(badRecord.status).toBe(1);
    expect(badRecord.err).toContain('--record requires --kind broad');

    const corrupt = path.join(repo.root, 'corrupt-broad-cap.json');
    fs.writeFileSync(corrupt, '{not-json');
    const corruptBroad = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--state', corrupt, '--kind', 'broad']);
    expect(corruptBroad.status).toBe(3);
    expect(corruptBroad.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');
    const corruptVerify = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--state', corrupt, '--kind', 'verify']);
    expect(corruptVerify.status).toBe(3);
    expect(corruptVerify.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');

    // Failed/invalid/stopped broad runs count persistently across fresh run dirs and stop after DOCS_BROAD_FAILURE_CAP (2)
    expect(DOCS_BROAD_FAILURE_CAP).toBe(2);
    const failRepo = makeFixtureRepo({ prefix: 'gst6852-fail-cap-' });
    repos.push(failRepo);
    commit(failRepo, { 'docs/guide.md': '# Guide\n' }, 'seed docs');
    failRepo.git('push', '-q', 'origin', 'main');
    failRepo.git('checkout', '-q', '-b', 'feat-fail');
    commit(failRepo, { 'docs/guide.md': '# Guide\n\nChanged.\n' }, 'branch change');
    const fDir1 = path.join(failRepo.root, 'run-f1');
    const fDir2 = path.join(failRepo.root, 'run-f2');
    const fDir3 = path.join(failRepo.root, 'run-f3');
    for (const d of [fDir1, fDir2, fDir3]) fs.mkdirSync(d, { recursive: true });
    const bad1 = path.join(fDir1, 'bad-1.md');
    fs.writeFileSync(bad1, 'not valid json at all\n');
    // Both attempt and result on the same output file deduplicate to 1 failure (leaving 1 retry)
    expect(runBin(failRepo, 'gstack-docs-candidate', ['attempt', bad1, '--state', path.join(fDir1, 'att.json')]).out.trim()).toBe('ATTEMPT: counted');
    const resBad1 = runBin(failRepo, 'gstack-docs-candidate', ['result', bad1, '--audit-id', 'b1', '--out-dir', fDir1]);
    expect(resBad1.status).toBe(1);
    expect(resBad1.out).toContain('(1/2 failed broad attempts recorded)');
    // Retry #2 is still admitted
    expect(runBin(failRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(fDir2, 'b2.json'), '--audit-id', 'b2', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md']).status).toBe(0);
    const bad2 = path.join(fDir2, 'bad-2.md');
    fs.writeFileSync(bad2, 'still broken\n');
    const resBad2 = runBin(failRepo, 'gstack-docs-candidate', ['result', bad2, '--audit-id', 'b2', '--out-dir', fDir2]);
    expect(resBad2.status).toBe(1);
    expect(resBad2.out).toContain('(2/2 failed broad attempts recorded)');
    // 3rd broad launch in a fresh run dir is refused with exit 3
    const refusedBad3 = runBin(failRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(fDir3, 'b3.json'), '--audit-id', 'b3', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md']);
    expect(refusedBad3.status).toBe(3);
    expect(refusedBad3.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');

    // Detached HEAD stays stably keyed across commits (new detached commits do not reset broad cap)
    const detRepo = makeFixtureRepo({ prefix: 'gst6852-detached-' });
    repos.push(detRepo);
    commit(detRepo, { 'docs/guide.md': '# Guide\n' }, 'seed');
    detRepo.git('push', '-q', 'origin', 'main');
    detRepo.git('checkout', '-q', '--detach', 'HEAD');
    commit(detRepo, { 'docs/guide.md': '# Guide\n\nDetached 1.\n' }, 'detached 1');
    const detDir = path.join(detRepo.root, 'det-run');
    fs.mkdirSync(detDir, { recursive: true });
    const detOut = path.join(detDir, 'child.md');
    fs.writeFileSync(detOut, 'SESSION_KIND: spawned\n' + JSON.stringify({ ...SAMPLE_PRIOR_RESULT, audit_id: 'det-1', files_reviewed: ['docs/guide.md'], blockers: ['fix'], decisions: [] }) + '\n');
    expect(runBin(detRepo, 'gstack-docs-candidate', ['result', detOut, '--audit-id', 'det-1', '--out-dir', detDir]).status).toBe(0);
    commit(detRepo, { 'docs/guide.md': '# Guide\n\nDetached 2.\n' }, 'detached 2');
    const detRefused = runBin(detRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(detDir, 'det-2.json'), '--audit-id', 'det-2', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md']);
    expect(detRefused.status).toBe(3);
    expect(detRefused.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');

    // result --broad-cap auto fails closed outside any git repo
    const outsideOut = path.join(detRepo.root, 'outside-child.md');
    fs.writeFileSync(outsideOut, JSON.stringify({ ...SAMPLE_PRIOR_RESULT, audit_id: 'out-1', files_reviewed: ['docs/guide.md'], blockers: ['fix'], decisions: [] }) + '\n');
    const outsideAuto = runBin(detRepo, 'gstack-docs-candidate', ['result', outsideOut, '--audit-id', 'out-1', '--out-dir', path.join(detRepo.root, 'out-res'), '--broad-cap', 'auto'], {}, detRepo.root);
    expect(outsideAuto.status).toBe(1);
    expect(outsideAuto.err).toContain('--broad-cap auto requires running inside a git repository');

    // Reusing audit_id cannot bypass DOCS_VERIFY_CAP or DOCS_BROAD_FAILURE_CAP
    let vState: BroadAuditState | null = null;
    vState = withVerifyLaunch(vState, 'same-v', 'b1').state;
    vState = withVerifyLaunch(vState, 'same-v', 'b1').state;
    expect(admitBroadAudit(vState, 'verify').allowed).toBe(false);
    let bState: BroadAuditState | null = null;
    bState = withBroadLaunch(bState, '/r1/out:sha1', 'DOCS_RESULT_INVALID', 'same-b').state;
    bState = withBroadLaunch(bState, '/r2/out:sha2', 'DOCS_RESULT_INVALID', 'same-b').state;
    expect(admitBroadAudit(bState, 'broad').allowed).toBe(false);

    // 1. Direct broad snapshots WITHOUT prior broad-cap --kind broad exhaust DOCS_BROAD_FAILURE_CAP (Subagent 5 #1)
    const toRepo = makeFixtureRepo({ prefix: 'gst6852-timeout-cap-' });
    repos.push(toRepo);
    commit(toRepo, { 'docs/guide.md': '# Guide\n' }, 'seed');
    toRepo.git('push', '-q', 'origin', 'main');
    toRepo.git('checkout', '-q', '-b', 'feat-to');
    commit(toRepo, { 'docs/guide.md': '# Guide\n\nEdited.\n' }, 'edit');
    expect(runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 't1.json'), '--audit-id', 't1', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md']).status).toBe(0);
    expect(runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 't2.json'), '--audit-id', 't2', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md']).status).toBe(0);
    const toRefused = runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 't3.json'), '--audit-id', 't3', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md']);
    expect(toRefused.status).toBe(3);
    expect(toRefused.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');

    // 2. Recurring install refusals across FRESH --state files cap at 1 branch-wide refund (Subagent 5 #2)
    const refCap = path.join(toRepo.root, 'refusal-cap.json');
    const refusalOut = path.join(toRepo.root, 'refusal.txt');
    fs.writeFileSync(refusalOut, 'INSTALL: fail verdict\nGSTACK_RESULT: skill=document-release status=refused run=-\n');
    expect(runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 'r1.json'), '--audit-id', 'r1', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', refCap]).status).toBe(0);
    expect(runBin(toRepo, 'gstack-docs-candidate', ['attempt', refusalOut, '--state', path.join(toRepo.root, 'att-1.json'), '--broad-cap', refCap]).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(refCap, 'utf8'))).toMatchObject({ broad_launches: [], install_refusal_refunds: 1 });
    // Fresh invocation with fresh --state file AND no --audit-id (matching template call shape): refusal allowance spent -> exit 3, binds P_r2 once (not double-counted!), and r3 retry still admitted before r4 refuses (Subagent 6 #2 / Round 6)
    expect(runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 'r2.json'), '--audit-id', 'r2', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', refCap]).status).toBe(0);
    const freshRefusal = runBin(toRepo, 'gstack-docs-candidate', ['attempt', refusalOut, '--state', path.join(toRepo.root, 'att-2.json'), '--broad-cap', refCap]);
    expect(freshRefusal.status).toBe(3);
    expect(JSON.parse(fs.readFileSync(refCap, 'utf8')).broad_launches).toHaveLength(1);
    expect(runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 'r3.json'), '--audit-id', 'r3', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', refCap]).status).toBe(0);
    const refCapExhausted = runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 'r4.json'), '--audit-id', 'r4', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', refCap]);
    expect(refCapExhausted.status).toBe(3);
    expect(refCapExhausted.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');

    // 2b. Reused output path with identical non-JSON failure output across distinct audits hits DOCS_BROAD_FAILURE_CAP (Subagent 6 #1)
    let reuseState: BroadAuditState | null = null;
    const sameOutKey = '/r/out.md:deadbeef';
    for (const id of ['d1', 'd2']) {
      reuseState = withBroadLaunch(reuseState, `prepare:${id}`, 'SNAPSHOT_PREPARE', id).state;
      reuseState = withBroadLaunch(reuseState, sameOutKey, 'ATTEMPT_COUNTED').state;
      reuseState = withBroadLaunch(reuseState, sameOutKey, 'DOCS_RESULT_INVALID', id).state;
    }
    expect(reuseState?.broad_launches).toHaveLength(2);
    expect(admitBroadAudit(reuseState, 'broad').allowed).toBe(false);

    // 2c. Provenance guard (Subagent 7): bound SNAPSHOT_PREPARE slots never collapse across audits; post-refund wrong audit_id never double-counts or steals prior timed-out slot
    let p2 = withBroadLaunch(withBroadLaunch(null, 'p:a1', 'SNAPSHOT_PREPARE', 'a1').state, 'p:a2', 'SNAPSHOT_PREPARE', 'a2').state;
    p2 = withBroadLaunch(p2, '/o:1', 'ATTEMPT_COUNTED', 'a2').state;
    p2 = withBroadLaunch(p2, '/o:1', 'DOCS_RESULT_INVALID', 'a1').state;
    expect(p2.broad_launches).toHaveLength(2);
    expect(admitBroadAudit(p2, 'broad').allowed).toBe(false);

    let rWrong = withoutPendingBroadPrepare(withBroadLaunch(null, 'p:a1', 'SNAPSHOT_PREPARE', 'a1').state).state;
    rWrong = withBroadLaunch(rWrong, '/o:2', 'ATTEMPT_COUNTED', 'wrong').state;
    rWrong = withBroadLaunch(rWrong, '/o:2', 'DOCS_RESULT_INVALID', 'a1').state;
    expect(rWrong.broad_launches).toHaveLength(1);
    expect(admitBroadAudit(rWrong, 'broad').allowed).toBe(true);

    let rTimed = withBroadLaunch(withBroadLaunch(null, 'p:y', 'SNAPSHOT_PREPARE', 'y').state, 'p:x', 'SNAPSHOT_PREPARE', 'x').state;
    rTimed = withoutPendingBroadPrepare(rTimed).state;
    rTimed = withBroadLaunch(rTimed, '/o:3', 'ATTEMPT_COUNTED', 'wrong').state;
    rTimed = withBroadLaunch(rTimed, '/o:3', 'DOCS_RESULT_INVALID', 'y').state;
    expect(rTimed.broad_launches).toHaveLength(2);
    expect(admitBroadAudit(rTimed, 'broad').allowed).toBe(false);

    // 3. Timed-out launch Y + install-refusal-refunded launch X relaunched without snapshot cannot steal Y's prepare slot (Round 5)
    const slotCap = path.join(toRepo.root, 'slot-cap.json');
    expect(runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 'y.json'), '--audit-id', 'audit-Y', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', slotCap]).status).toBe(0);
    expect(runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 'x.json'), '--audit-id', 'audit-X', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', slotCap]).status).toBe(0);
    // X hits 1st install refusal -> refunds X only, keeping Y's slot intact
    expect(runBin(toRepo, 'gstack-docs-candidate', ['attempt', refusalOut, '--state', path.join(toRepo.root, 'x-att.json'), '--broad-cap', slotCap]).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(slotCap, 'utf8')).broad_launches.map((e: { audit_id?: string }) => e.audit_id)).toEqual(['audit-Y']);
    // X relaunches without a new snapshot and produces an invalid result -> must count as 2/2 (NOT bind Y's slot!)
    const xBadOut = path.join(toRepo.root, 'x-bad.txt');
    fs.writeFileSync(xBadOut, 'not valid json output\n');
    expect(runBin(toRepo, 'gstack-docs-candidate', ['attempt', xBadOut, '--state', path.join(toRepo.root, 'x-att.json'), '--broad-cap', slotCap]).status).toBe(0);
    const xRes = runBin(toRepo, 'gstack-docs-candidate', ['result', xBadOut, '--audit-id', 'audit-X', '--out-dir', path.join(toRepo.root, 'x-out'), '--broad-cap', slotCap]);
    expect(xRes.status).toBe(1);
    expect(xRes.out).toContain('(2/2 failed broad attempts recorded)');
    const zRefused = runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 'z.json'), '--audit-id', 'audit-Z', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', slotCap]);
    expect(zRefused.status).toBe(3);

    // 4. Format-repairable attempt 1 + attempt + failed result --repair-of counts as 1/2 (not 2/2), preserving retry (Subagent 5 #3)
    const repCap = path.join(toRepo.root, 'repair-cap.json');
    expect(runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 'rep1.json'), '--audit-id', 'rep-1', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', repCap]).status).toBe(0);
    const repOrig = path.join(toRepo.root, 'rep-orig.txt');
    fs.writeFileSync(repOrig, JSON.stringify({ schema_version: 1, audit_id: 'rep-1', status: 'current', files_updated: [], files_reviewed: ['docs/guide.md'], blockers: [], decisions: [] }) + '\n');
    expect(runBin(toRepo, 'gstack-docs-candidate', ['attempt', repOrig, '--state', path.join(toRepo.root, 'rep-att.json'), '--broad-cap', repCap]).status).toBe(0);
    const repCheck = runBin(toRepo, 'gstack-docs-candidate', ['result', repOrig, '--audit-id', 'rep-1', '--out-dir', path.join(toRepo.root, 'rep-out'), '--broad-cap', repCap]);
    expect(repCheck.status).toBe(1);
    expect(repCheck.out).toContain('FORMAT_REPAIR:');
    const repReply = path.join(toRepo.root, 'rep-reply.txt');
    fs.writeFileSync(repReply, 'not json repair reply\n');
    const repFailed = runBin(toRepo, 'gstack-docs-candidate', ['result', repReply, '--audit-id', 'rep-1', '--out-dir', path.join(toRepo.root, 'rep-out'), '--repair-of', repOrig, '--broad-cap', repCap]);
    expect(repFailed.status).toBe(1);
    expect(repFailed.out).toContain('(1/2 failed broad attempts recorded)');
    expect(runBin(toRepo, 'gstack-docs-candidate', ['snapshot', '--out', path.join(toRepo.root, 'rep2.json'), '--audit-id', 'rep-2', '--mode', 'read-only', '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', repCap]).status).toBe(0);
  });

  // Value: protects=bounded verification scopes the child prompt and verify_docs to fixed paths while preserving prior
  //   broad-audit freshness coverage in hashes so later edits to untouched broad-audited docs are caught by compare;
  //   fails_when=verify-prompt omits the no-broad-sweep guard or accepts globs/traversal, or snapshot --verify-of drops
  //   docs/api.md from freshness hashes; seam=gstack-docs-candidate
  test('verify-prompt and snapshot --verify-of bound verification scope while preserving broad-audit freshness coverage', () => {
    const prompt = docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', ['docs/guide.md'], {
      mode: 'read-only',
      branch: 'fix/stop-recursive-review-loops',
      base: 'main',
    });
    expect(prompt).toContain('BROAD AUDIT CAP (1 PASS)');
    expect(prompt).toContain('document-release/SKILL.md');
    expect(prompt).toContain('GSTACK_SESSION_KIND=spawned ');
    expect(prompt).toContain('SESSION_KIND: spawned');
    expect(prompt).toContain('docs-broad-1');
    expect(prompt).toContain('Do NOT run another broad documentation sweep');
    expect(prompt).toContain('- docs/guide.md');
    expect(prompt).toContain('[blocker] docs/guide.md:2');
    expect(prompt).toContain('<<<PRIOR_FINDINGS');
    expect(() => docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', [])).toThrow();
    expect(() => docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', ['../escape.md'])).toThrow();
    expect(() => docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-2', ['docs/*.md'])).toThrow();

    const badResult = parseDocsResultFile('{"schema_version":1,"audit_id":"x","status":"current","files_updated":["a.md"],"files_reviewed":[],"blockers":[],"decisions":[],"documentation_section":"ok"}');
    expect(badResult.ok).toBe(false);

    const repo = makeFixtureRepo({ prefix: 'gst6852-verify-' });
    repos.push(repo);
    commit(repo, { 'docs/guide.md': '# Guide\n', 'docs/api.md': '# API\n' }, 'seed docs');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat');
    commit(repo, { 'docs/guide.md': '# Guide\n\nClarified flag description.\n' }, 'fix doc blocker');

    const priorFile = path.join(repo.root, 'docs-broad-1-result.json');
    fs.writeFileSync(priorFile, JSON.stringify(SAMPLE_PRIOR_RESULT) + '\n');

    const cliPrompt = runBin(repo, 'gstack-docs-candidate', [
      'verify-prompt', priorFile, '--audit-id', 'docs-verify-2', '--paths', 'docs/guide.md', '--mode', 'read-only',
    ]);
    expect(cliPrompt.status, cliPrompt.err).toBe(0);
    expect(cliPrompt.out).toContain('BROAD AUDIT CAP (1 PASS)');
    expect(cliPrompt.out).toContain('- docs/guide.md');

    const unnarrowed = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', path.join(repo.root, 'bad-pre.json'), '--audit-id', 'docs-verify-2', '--mode', 'read-only', '--base', 'main', '--verify-of', priorFile,
    ]);
    expect(unnarrowed.status).toBe(1);
    expect(unnarrowed.err).toContain('--verify-of requires explicit --docs');

    const dirVerifySnap = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', path.join(repo.root, 'bad-dir.json'), '--audit-id', 'docs-verify-dir', '--mode', 'read-only', '--base', 'main', '--docs', 'docs', '--verify-of', priorFile,
    ]);
    expect(dirVerifySnap.status).toBe(1);
    expect(dirVerifySnap.err).toContain('not directory roots');

    const dirVerifyPrompt = runBin(repo, 'gstack-docs-candidate', [
      'verify-prompt', priorFile, '--audit-id', 'docs-verify-dir', '--paths', 'docs', '--mode', 'read-only',
    ]);
    expect(dirVerifyPrompt.status).toBe(1);
    expect(dirVerifyPrompt.err).toContain('not directories');

    const prePath = path.join(repo.root, 'v2-pre.json');
    const postPath = path.join(repo.root, 'v2-post.json');
    const pre = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', prePath, '--audit-id', 'docs-verify-2', '--mode', 'read-only', '--base', 'main',
      '--select', 'docs/guide.md', '--docs', 'docs/guide.md', '--verify-of', priorFile,
    ]);
    expect(pre.status, pre.err).toBe(0);
    expect(pre.out).toContain('AUDIT_KIND: verify (prior=docs-broad-1; bounded direct verification)');
    const preJson = JSON.parse(fs.readFileSync(prePath, 'utf8'));
    expect(preJson).toMatchObject({ audit_kind: 'verify', verify_of: 'docs-broad-1', verify_docs: ['docs/guide.md'] });
    expect(preJson.docs).toContain('docs/api.md');
    expect(Object.keys(preJson.hashes)).toContain('docs/api.md');

    const post = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', postPath, '--audit-id', 'docs-verify-2', '--mode', 'read-only', '--base', 'main',
      '--select', 'docs/guide.md', '--docs', 'docs/guide.md', '--pre', prePath,
    ]);
    expect(post.status, post.err).toBe(0);
    const postJson = JSON.parse(fs.readFileSync(postPath, 'utf8'));
    expect(postJson).toMatchObject({ audit_kind: 'verify', verify_of: 'docs-broad-1', verify_docs: ['docs/guide.md'] });
    expect(Object.keys(postJson.hashes)).toContain('docs/api.md');

    fs.writeFileSync(path.join(repo.work, 'docs/api.md'), '# API\n\nUnverified late drift.\n');
    const cmp = runBin(repo, 'gstack-docs-candidate', ['compare', postPath]);
    expect(cmp.status, cmp.err).toBe(0);
    expect(JSON.parse(cmp.out).content_changed).toContain('docs/api.md');

    // Bounded verify launches are also finitely capped per branch (DOCS_VERIFY_CAP = 2)
    expect(DOCS_VERIFY_CAP).toBe(2);
    const pre2 = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', path.join(repo.root, 'v3-pre.json'), '--audit-id', 'docs-verify-3', '--mode', 'read-only', '--base', 'main',
      '--select', 'docs/guide.md', '--docs', 'docs/guide.md', '--verify-of', priorFile,
    ]);
    expect(pre2.status, pre2.err).toBe(0);
    const refusedVerify3 = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', path.join(repo.root, 'v4-pre.json'), '--audit-id', 'docs-verify-4', '--mode', 'read-only', '--base', 'main',
      '--select', 'docs/guide.md', '--docs', 'docs/guide.md', '--verify-of', priorFile,
    ]);
    expect(refusedVerify3.status).toBe(3);
    expect(refusedVerify3.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');
  });

  // Value: protects=stale or preflight-incomplete broad audits (stale-before/stale-after input drift or missing spawned
  //   marker) do not burn broad_completed, allowing a fresh broad Attempt 2 while still enforcing the 2-attempt failure cap
  //   and idempotent single-attempt accounting across result+attempt; fails_when=result burns broad_completed on stale/empty
  //   attempts or double-counts one failed attempt; seam=bin/gstack-docs-candidate & lib/ship-docs-result.ts
  test('stale or preflight-incomplete broad audits do not burn broad_completed and allow a fresh broad retry within the 2-attempt cap', () => {
    const repo = makeFixtureRepo({ prefix: 'docs-broad-stale-' });
    repos.push(repo);
    commit(repo, { 'app.ts': 'export const format = "text";\n', 'docs/guide.md': '# Guide\n\nDefault format: text.\n' }, 'seed');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat');
    commit(repo, { 'app.ts': 'export const format = "text";\n// feat\n' }, 'feat change');

    const cap = path.join(repo.root, 'stale-cap.json');
    const c1 = path.join(repo.root, 'c1.json');
    const snap1 = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', c1, '--audit-id', 'ship-docs-a1', '--mode', 'edit',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', cap,
    ]);
    expect(snap1.status, snap1.err).toBe(0);

    // Code drifts after snapshot 1 (models stale-before and stale-after)
    fs.writeFileSync(path.join(repo.work, 'app.ts'), 'export const format = "json";\n');

    const a1Raw = path.join(repo.root, 'a1-raw.txt');
    fs.writeFileSync(a1Raw, 'SESSION_KIND: spawned\n' + JSON.stringify({
      schema_version: 1, audit_id: 'ship-docs-a1', status: 'current',
      files_updated: [], files_reviewed: ['docs/guide.md'],
      blockers: [], decisions: [], documentation_section: 'Current for text.',
    }) + '\n');

    const res1 = runBin(repo, 'gstack-docs-candidate', [
      'result', a1Raw, '--audit-id', 'ship-docs-a1',
      '--out-dir', path.join(repo.root, 'out'), '--broad-cap', cap,
    ]);
    expect(res1.status, res1.err).toBe(0);
    expect(res1.out).toContain('DOCS_BROAD_CAP: not-recorded audit_id=ship-docs-a1 reason=BROAD_STALE_OR_REJECTED');
    expect(res1.out).not.toContain('DOCS_BROAD_CAP: recorded');

    // Recording attempt on the same output after result must remain 1/2 (idempotent, not 2/2)
    const att1 = runBin(repo, 'gstack-docs-candidate', [
      'attempt', a1Raw, '--state', path.join(repo.root, 'att.json'), '--broad-cap', cap,
    ]);
    expect(att1.status, att1.err).toBe(0);
    const stateAfter1 = JSON.parse(fs.readFileSync(cap, 'utf8'));
    expect(stateAfter1.broad_completed).toBeUndefined();
    expect(stateAfter1.broad_launches).toHaveLength(1);
    expect(stateAfter1.broad_launches[0].reason).toBe('BROAD_STALE_OR_REJECTED');

    // Fresh broad Attempt 2 is still allowed
    expect(runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--state', cap, '--kind', 'broad']).status).toBe(0);
    const c2 = path.join(repo.root, 'c2.json');
    expect(runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', c2, '--audit-id', 'ship-docs-a2', '--mode', 'edit',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', cap,
    ]).status).toBe(0);

    // Attempt 2 completes fresh -> consumes broad_completed and closes broad slot
    const a2Raw = path.join(repo.root, 'a2-raw.txt');
    fs.writeFileSync(a2Raw, 'SESSION_KIND: spawned\n' + JSON.stringify({
      schema_version: 1, audit_id: 'ship-docs-a2', status: 'current',
      files_updated: [], files_reviewed: ['docs/guide.md'],
      blockers: [], decisions: [], documentation_section: 'Current for json.',
    }) + '\n');
    const res2 = runBin(repo, 'gstack-docs-candidate', [
      'result', a2Raw, '--audit-id', 'ship-docs-a2', '--candidate', c2,
      '--out-dir', path.join(repo.root, 'out'), '--broad-cap', cap,
    ]);
    expect(res2.status, res2.err).toBe(0);
    expect(res2.out).toContain('DOCS_BROAD_CAP: recorded audit_id=ship-docs-a2 status=current');

    const broadAfterDone = runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--state', cap, '--kind', 'broad']);
    expect(broadAfterDone.status).toBe(3);
    expect(broadAfterDone.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');

    // Separate cap file: preflight-blocked result with empty files_reviewed (e.g. Missing spawned marker)
    // must not consume broad_completed, and two incomplete attempts must still trip the 2-attempt cap.
    const incCap = path.join(repo.root, 'incomplete-cap.json');
    const ic1 = path.join(repo.root, 'ic1.json');
    expect(runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', ic1, '--audit-id', 'inc-a1', '--mode', 'edit',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', incCap,
    ]).status).toBe(0);
    const inc1Raw = path.join(repo.root, 'inc1.txt');
    fs.writeFileSync(inc1Raw, JSON.stringify({
      schema_version: 1, audit_id: 'inc-a1', status: 'blocked',
      files_updated: [], files_reviewed: [],
      blockers: ['Missing spawned marker'], decisions: [], documentation_section: 'Blocked: missing spawned marker before audit started.',
    }) + '\n');
    const incRes1 = runBin(repo, 'gstack-docs-candidate', [
      'result', inc1Raw, '--audit-id', 'inc-a1', '--candidate', ic1,
      '--out-dir', path.join(repo.root, 'inc-out'), '--broad-cap', incCap,
    ]);
    expect(incRes1.status, incRes1.err).toBe(0);
    expect(incRes1.out).toContain('DOCS_BROAD_CAP: not-recorded audit_id=inc-a1 reason=BROAD_NOT_COMPLETED');

    // Explicit broad-cap --record also refuses an empty preflight-blocked result
    const explicitRec = runBin(repo, 'gstack-docs-candidate', [
      'broad-cap', '--state', incCap, '--kind', 'broad', '--record', path.join(repo.root, 'inc-out', 'inc-a1-result.json'),
    ]);
    expect(explicitRec.status).toBe(1);
    expect(explicitRec.err).toContain('preflight-blocked audits do not consume the 1-pass broad cap');

    // Attempt 2 is allowed, and if it also fails preflight/stale, Attempt 3 is capped at exit 3
    const ic2 = path.join(repo.root, 'ic2.json');
    expect(runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', ic2, '--audit-id', 'inc-a2', '--mode', 'edit',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', incCap,
    ]).status).toBe(0);
    const inc2Raw = path.join(repo.root, 'inc2.txt');
    fs.writeFileSync(inc2Raw, JSON.stringify({
      schema_version: 1, audit_id: 'inc-a2', status: 'blocked',
      files_updated: [], files_reviewed: [],
      blockers: ['Missing spawned marker'], decisions: [], documentation_section: 'Blocked again.',
    }) + '\n');
    expect(runBin(repo, 'gstack-docs-candidate', [
      'result', inc2Raw, '--audit-id', 'inc-a2', '--candidate', ic2,
      '--out-dir', path.join(repo.root, 'inc-out'), '--broad-cap', incCap,
    ]).status).toBe(0);
    const ic3 = runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', path.join(repo.root, 'ic3.json'), '--audit-id', 'inc-a3', '--mode', 'edit',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', incCap,
    ]);
    expect(ic3.status).toBe(3);
    expect(ic3.out).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');

    // Absent SESSION_KIND marker on an otherwise valid current result must NOT consume broad_completed
    const nmCap = path.join(repo.root, 'no-marker-cap.json');
    const nm1 = path.join(repo.root, 'nm1.json');
    expect(runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', nm1, '--audit-id', 'nm-a1', '--mode', 'edit',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', nmCap,
    ]).status).toBe(0);
    const nm1Raw = path.join(repo.root, 'nm1.txt');
    fs.writeFileSync(nm1Raw, JSON.stringify({
      schema_version: 1, audit_id: 'nm-a1', status: 'current',
      files_updated: [], files_reviewed: ['docs/guide.md'],
      blockers: [], decisions: [], documentation_section: 'Current docs with omitted session marker.',
    }) + '\n');
    const nmRes = runBin(repo, 'gstack-docs-candidate', [
      'result', nm1Raw, '--audit-id', 'nm-a1', '--candidate', nm1,
      '--out-dir', path.join(repo.root, 'nm-out'), '--broad-cap', nmCap,
    ]);
    expect(nmRes.status, nmRes.err).toBe(0);
    expect(nmRes.out).toContain('DOCS_BROAD_CAP: not-recorded audit_id=nm-a1 reason=BROAD_NOT_COMPLETED');
    expect(nmRes.out).toContain('missing SESSION_KIND: spawned marker');
    expect(runBin(repo, 'gstack-docs-candidate', ['broad-cap', '--state', nmCap, '--kind', 'broad']).status).toBe(0);

    // Protected-file write (package.json) or out-of-scope write (app.ts), even when honestly reported in files_updated,
    // must NOT consume broad_completed so a fresh broad retry remains available after reconciliation.
    const protRepo = makeFixtureRepo({ prefix: 'docs-broad-protected-' });
    repos.push(protRepo);
    commit(protRepo, {
      'package.json': '{"name":"fixture","version":"1.0.0"}\n',
      'app.ts': 'export const x = 1;\n',
      'docs/guide.md': '# Guide\n',
    }, 'seed');
    protRepo.git('push', '-q', 'origin', 'main');
    protRepo.git('checkout', '-q', '-b', 'feat');
    commit(protRepo, { 'app.ts': 'export const x = 2;\n' }, 'feat');

    const protCap = path.join(protRepo.root, 'prot-cap.json');
    const pc1 = path.join(protRepo.root, 'pc1.json');
    expect(runBin(protRepo, 'gstack-docs-candidate', [
      'snapshot', '--out', pc1, '--audit-id', 'prot-a1', '--mode', 'edit',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', protCap,
    ]).status).toBe(0);
    fs.writeFileSync(path.join(protRepo.work, 'package.json'), '{"name":"fixture","version":"9.9.9"}\n');
    const protRaw = path.join(protRepo.root, 'prot1.txt');
    fs.writeFileSync(protRaw, 'SESSION_KIND: spawned\n' + JSON.stringify({
      schema_version: 1, audit_id: 'prot-a1', status: 'updated',
      files_updated: ['package.json'], files_reviewed: ['docs/guide.md'],
      blockers: [], decisions: [], documentation_section: 'Improperly touched package manifest.',
    }) + '\n');
    const protRes = runBin(protRepo, 'gstack-docs-candidate', [
      'result', protRaw, '--audit-id', 'prot-a1', '--candidate', pc1,
      '--out-dir', path.join(protRepo.root, 'prot-out'), '--broad-cap', protCap,
    ]);
    expect(protRes.status, protRes.err).toBe(0);
    expect(protRes.out).toContain('DOCS_BROAD_CAP: not-recorded audit_id=prot-a1 reason=BROAD_STALE_OR_REJECTED');
    expect(protRes.out).toContain('protected file edits');
    expect(runBin(protRepo, 'gstack-docs-candidate', ['broad-cap', '--state', protCap, '--kind', 'broad']).status).toBe(0);

    // Explicit broad-cap --record also refuses protected file edits
    const protRec = runBin(protRepo, 'gstack-docs-candidate', [
      'broad-cap', '--state', protCap, '--kind', 'broad', '--record', path.join(protRepo.root, 'prot-out', 'prot-a1-result.json'),
    ]);
    expect(protRec.status).toBe(1);
    expect(protRec.err).toContain('protected file edits');

    // Out-of-scope source edit (app.ts outside --docs) honestly listed in files_updated also does not consume broad_completed
    const scopeCap = path.join(protRepo.root, 'scope-cap.json');
    const sc1 = path.join(protRepo.root, 'sc1.json');
    expect(runBin(protRepo, 'gstack-docs-candidate', [
      'snapshot', '--out', sc1, '--audit-id', 'scope-a1', '--mode', 'edit',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', scopeCap,
    ]).status).toBe(0);
    fs.writeFileSync(path.join(protRepo.work, 'app.ts'), 'export const x = 3;\n');
    const scopeRaw = path.join(protRepo.root, 'scope1.txt');
    fs.writeFileSync(scopeRaw, 'SESSION_KIND: spawned\n' + JSON.stringify({
      schema_version: 1, audit_id: 'scope-a1', status: 'updated',
      files_updated: ['app.ts'], files_reviewed: ['docs/guide.md'],
      blockers: [], decisions: [], documentation_section: 'Improperly edited non-doc source file.',
    }) + '\n');
    const scopeRes = runBin(protRepo, 'gstack-docs-candidate', [
      'result', scopeRaw, '--audit-id', 'scope-a1', '--candidate', sc1,
      '--out-dir', path.join(protRepo.root, 'scope-out'), '--broad-cap', scopeCap,
    ]);
    expect(scopeRes.status, scopeRes.err).toBe(0);
    expect(scopeRes.out).toContain('DOCS_BROAD_CAP: not-recorded audit_id=scope-a1 reason=BROAD_STALE_OR_REJECTED');
    expect(scopeRes.out).toContain('outside permitted docs scope');
    expect(runBin(protRepo, 'gstack-docs-candidate', ['broad-cap', '--state', scopeCap, '--kind', 'broad']).status).toBe(0);

    // Permitted docs whose basename contains "block"/"lock" (e.g. review/references/blocker-gate.md) are not lockfiles,
    // while actual lockfiles remain protected.
    expect(protectedDocsEdits([
      'review/references/blocker-gate.md',
      'docs/file-lock.md',
      'docs/clock.md',
      'bun.lock',
      'bun.lockb',
      'pnpm-lock.yaml',
      'package-lock.json',
      'Cargo.lock',
      'nested/yarn.lock',
    ])).toEqual(['Cargo.lock', 'bun.lock', 'bun.lockb', 'nested/yarn.lock', 'package-lock.json', 'pnpm-lock.yaml']);
  });

  // Value: protects=generated ship/sections/documentation.md publishes the 1-pass broad audit cap and bounded verification
  //   contract alongside existing attempt-budget invariants; fails_when=template drift drops the cap; seam=ship/sections/documentation.md
  test('ship/sections/documentation.md documents the 1-pass broad audit cap and bounded direct verification', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'ship', 'sections', 'documentation.md'), 'utf8');
    expect(doc).toContain('Broad audit cap (1 pass)');
    expect(doc).toContain('gstack-docs-candidate broad-cap');
    expect(doc).toContain('--verify-of <prior-result.json>');
    expect(doc).toContain('verify-prompt');
    expect(doc).toContain('DOCS_BROAD_AUDIT_CAP_REACHED');
    expect(doc).toContain('an initial audit plus ONE repair/re-audit');
    expect(doc).toContain('never a third attempt');
    expect(doc).toContain('stale inputs/base');
    expect(doc).toContain('bare standalone line');
    expect(docsVerifyPrompt(SAMPLE_PRIOR_RESULT, 'docs-verify-line', ['docs/guide.md'])).toContain('bare standalone line');
  });

  // Value: protects=broadCompletionBlockReason uses Bun.markdown CommonMark parsing to accept strictly standalone bare
  //   or single-backticked SESSION_KIND: spawned markers (including optional unknown-kind notes) while rejecting JSON,
  //   fenced/indented/list-item code blocks, nested/lazy blockquotes, HTML blocks/comments, multiline code spans,
  //   headings, inline formatting/prose, and conflicting non-spawned markers;
  //   fails_when=valid standalone backticked echoes are rejected as BROAD_NOT_COMPLETED, or fenced/indented/blockquoted/
  //   HTML/prose/conflicting mentions are falsely accepted; seam=lib/ship-docs-result.ts
  test('broadCompletionBlockReason uses CommonMark parsing to accept standalone bare or backticked markers and reject code, blockquotes, HTML, prose, and conflicts', () => {
    const okResult: DocsResult = {
      ...SAMPLE_PRIOR_RESULT,
      status: 'current',
      blockers: [],
      documentation_section: 'Docs reviewed and current.',
    };
    const jsonTail = JSON.stringify(okResult);

    // Positive controls: bare and single-backticked standalone lines outside excluded Markdown blocks
    const accepted: Array<[string, string]> = [
      ['bare standalone', 'SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['backticked standalone', '`SESSION_KIND: spawned`\n' + jsonTail + '\n'],
      ['backticked standalone with leading/trailing ASCII spaces and CRLF', '  `SESSION_KIND: spawned`  \r\n' + jsonTail + '\r\n'],
      ['bare standalone with 3-space indent and trailing tab', '   SESSION_KIND: spawned\t\n' + jsonTail + '\n'],
      ['bare standalone with bare CR line endings', 'Intro\rSESSION_KIND: spawned\r' + jsonTail + '\r'],
      ['bare standalone with unknown-kind suffix', "SESSION_KIND: spawned (unknown kind 'custom')\n" + jsonTail + '\n'],
      ['backticked standalone with unknown-kind suffix', "`SESSION_KIND: spawned (unknown kind 'custom')`\n" + jsonTail + '\n'],
      ['bare standalone with underscored unknown-kind suffix', "SESSION_KIND: spawned (unknown kind '_custom_')\n" + jsonTail + '\n'],
      ['standalone spawned after closed fenced block containing interactive', '```\nSESSION_KIND: interactive\n```\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after blockquote quoting prompt and fence', '> ```\n> SESSION_KIND: interactive\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned alongside single-line triple-backtick code span', '```SESSION_KIND: interactive```\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after fenced diff containing 4-space-indented fence', '```diff\n    ```\n```\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after unordered list-item fenced block', '- ```bash\n  git status\n  ```\n\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after ordered list-item fenced block', '1. ```bash\n   git status\n   ```\n\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after multi-line list-item fenced block', '- item\n\n  ```bash\n  SESSION_KIND: interactive\n  ```\n\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after bullet list with blank line', '- README.md: current\n- AGENTS.md: current\n\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned alongside bullet list mentioning non-spawned fallback', 'SESSION_KIND: spawned\n\n- `docs/unattended.md` documents the fallback line:\n  `SESSION_KIND: interactive`\n' + jsonTail + '\n'],
      ['standalone spawned alongside colon-wrapped prose mentioning non-spawned fallback', 'SESSION_KIND: spawned\n\nConfirmed `docs/unattended.md` documents:\n`SESSION_KIND: unattended`\n' + jsonTail + '\n'],
      ['standalone spawned directly after Markdown table without blank line', '| File | Status |\n| --- | --- |\n| README.md | current |\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after HTML comment block', '<!-- note -->\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after closed inline HTML code span and angle-bracket placeholder', 'Branch: <branch> — <code>ok</code>\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after backticked inline HTML tag in prose', 'Updated `<code>` docs\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after HTML div block with blank line', '<div>\nSESSION_KIND: interactive\n</div>\n\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned after mid-paragraph non-interrupting 2. fence line', 'Intro\n2. ```bash\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone backticked marker as own paragraph after intro', 'Intro\n\n`SESSION_KIND: spawned`\n' + jsonTail + '\n'],
      ['standalone spawned after hard line break (bare column-0)', 'Intro  \nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned when output contains internal sentinel prefix and numeric collisions', 'GSTACKSESSIONKIND0\nGSTACKSESSIONKIND00\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['standalone spawned between tilde shell path and JSON HEAD~1', 'Ran ~/.claude/skills/gstack/bin/gstack-skill-start --skill document-release\nSESSION_KIND: spawned\n' + JSON.stringify({ ...okResult, decisions: ['Checked diff against HEAD~1'] }) + '\n'],
      ['standalone spawned between tilde shell path and prose HEAD~1', 'Ran ~/.claude/skills/gstack/bin/gstack-skill-start --skill document-release\nSESSION_KIND: spawned\nDiff against HEAD~1\n' + jsonTail + '\n'],
      ['standalone spawned between docs/*.md glob and JSON docs/*.md', 'Checked docs/*.md\nSESSION_KIND: spawned\n' + JSON.stringify({ ...okResult, documentation_section: '**Status:** current — verified docs/*.md.' }) + '\n'],
      ['standalone spawned inside raw gstack-skill-start stdout with underscores', 'BRANCH: feat/_internal\nSESSION_KIND: spawned\nSTATE_ROOT: /tmp/test_/.gstack\n' + jsonTail + '\n'],
      ['standalone spawned after odd backtick line before JSON containing backticks', 'Note: odd ` tick\nSESSION_KIND: spawned\n' + JSON.stringify({ ...okResult, documentation_section: 'Updated `README.md`.' }) + '\n'],
      ['bare standalone with no trailing JSON line', 'SESSION_KIND: spawned\n'],
      ['bare standalone followed by malformed brace line', 'SESSION_KIND: spawned\n{malformed}\n'],
    ];
    for (const [label, raw] of accepted) {
      expect(broadCompletionBlockReason(raw, okResult), label).toBeNull();
    }

    // Negative controls: JSON, fenced/indented/list-item code blocks, nested/lazy blockquotes,
    // HTML blocks/comments, multiline code spans, inline formatting, and inline prose
    const rejectedMissing: Array<[string, string]> = [
      ['absent marker (JSON-only)', jsonTail + '\n'],
      ['JSON string containing marker', JSON.stringify({ ...okResult, documentation_section: 'SESSION_KIND: spawned' }) + '\n'],
      ['pretty-printed JSON containing marker', '{\n  "documentation_section": "SESSION_KIND: spawned"\n}\n' + jsonTail + '\n'],
      ['backtick fenced block', '```\nSESSION_KIND: spawned\n```\n' + jsonTail + '\n'],
      ['backtick fenced block with info string and backticked marker', '```bash\n`SESSION_KIND: spawned`\n```\n' + jsonTail + '\n'],
      ['tilde fenced block', '~~~\nSESSION_KIND: spawned\n~~~\n' + jsonTail + '\n'],
      ['4-backtick fence not closed by 3-backtick line', '````markdown\n```\nSESSION_KIND: spawned\n````\n' + jsonTail + '\n'],
      ['closing fence with info string does not close fence', '```\n```bash\nSESSION_KIND: spawned\n```\n' + jsonTail + '\n'],
      ['unclosed fence before marker', '```\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['bare-CR fenced block', '```\rSESSION_KIND: spawned\r```\r' + jsonTail + '\r'],
      ['4-space indented code block', '    SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['tab-indented code block', '\tSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['space+tab indented code block', ' \tSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['4-space indented paragraph continuation', 'Intro\n    SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['4-space indented closing fence inside fenced block does not close fence', '```markdown\n    ```\nSESSION_KIND: spawned\n```\n' + jsonTail + '\n'],
      ['space+tab indented closing fence inside fenced block does not close fence', '```markdown\n \t```\nSESSION_KIND: spawned\n```\n' + jsonTail + '\n'],
      ['single-line list-item fenced block', '- ```\n  SESSION_KIND: spawned\n  ```\n' + jsonTail + '\n'],
      ['multi-line list-item fenced block (tight)', '- item\n  ```bash\n  SESSION_KIND: spawned\n  ```\n' + jsonTail + '\n'],
      ['multi-line list-item fenced block (loose)', '- item\n\n  ```bash\n  SESSION_KIND: spawned\n  ```\n' + jsonTail + '\n'],
      ['nested list-item fenced block', '- outer\n  - ```\n    SESSION_KIND: spawned\n    ```\n' + jsonTail + '\n'],
      ['ordered list-item tilde fenced block', '1. ~~~\n   SESSION_KIND: spawned\n   ~~~\n' + jsonTail + '\n'],
      ['mid-paragraph 1. list-item fence', 'Intro\n1. ```bash\n   SESSION_KIND: spawned\n   ```\n' + jsonTail + '\n'],
      ['list-item indented code block', '- item\n\n      SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['blockquoted bare marker', '> SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['blockquoted backticked marker', '> `SESSION_KIND: spawned`\n' + jsonTail + '\n'],
      ['nested blockquote marker', '> > SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['lazy blockquote continuation', '> quote\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['nested lazy blockquote continuation', '> > quote\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['list-item blockquote marker', '- > SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['blockquote containing list marker', '> - item\n>   SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['quoted Step 14.5 prompt', '> Prefix gstack-skill-start with `GSTACK_SESSION_KIND=spawned `. Echo its actual `SESSION_KIND: spawned` on a bare standalone line.\n' + jsonTail + '\n'],
      ['HTML block div', '<div>\nSESSION_KIND: spawned\n</div>\n\n' + jsonTail + '\n'],
      ['HTML block comment', '<!--\nSESSION_KIND: spawned\n-->\n\n' + jsonTail + '\n'],
      ['HTML block pre', '<pre>\nSESSION_KIND: spawned\n</pre>\n\n' + jsonTail + '\n'],
      ['HTML block script', '<script>\nSESSION_KIND: spawned\n</script>\n\n' + jsonTail + '\n'],
      ['unclosed HTML comment block', '<!--\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['multi-line inline HTML comment inside paragraph', 'foo <!--\nSESSION_KIND: spawned\n--> bar\n' + jsonTail + '\n'],
      ['multi-line inline HTML tag attribute inside paragraph', 'foo <a title="\nSESSION_KIND: spawned\n">bar</a>\n' + jsonTail + '\n'],
      ['multi-line code span bare', '`\nSESSION_KIND: spawned\n`\n' + jsonTail + '\n'],
      ['multi-line code span in prose', 'foo `\nSESSION_KIND: spawned\n` bar\n' + jsonTail + '\n'],
      ['multi-line double-backtick span wrapping backticked marker', '``\n`SESSION_KIND: spawned`\n``\n' + jsonTail + '\n'],
      ['multi-line single-backtick span wrapping backticked marker', '`\n`SESSION_KIND: spawned`\n`\n' + jsonTail + '\n'],
      ['unclosed single-backtick before backticked marker', 'foo `\n`SESSION_KIND: spawned`\n' + jsonTail + '\n'],
      ['single-line emphasis wrapping marker', '*SESSION_KIND: spawned*\n' + jsonTail + '\n'],
      ['single-line strong wrapping marker', '**SESSION_KIND: spawned**\n' + jsonTail + '\n'],
      ['single-line strikethrough wrapping marker', '~~SESSION_KIND: spawned~~\n' + jsonTail + '\n'],
      ['single-line link wrapping marker', '[SESSION_KIND: spawned](https://example.com)\n' + jsonTail + '\n'],
      ['single-line image wrapping marker', '![SESSION_KIND: spawned](https://example.com/x.png)\n' + jsonTail + '\n'],
      ['multi-line link title wrapping marker', '[foo](https://example.com "\nSESSION_KIND: spawned\n")\n' + jsonTail + '\n'],
      ['ATX heading', '# SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['Setext H1 heading', 'SESSION_KIND: spawned\n===\n' + jsonTail + '\n'],
      ['Setext H2 heading', 'SESSION_KIND: spawned\n---\n' + jsonTail + '\n'],
      ['link reference definition title', '[a]: /url "\nSESSION_KIND: spawned\n"\n' + jsonTail + '\n'],
      ['non-standalone prose echo', 'The start command echoed `SESSION_KIND: spawned` and finished.\n' + jsonTail + '\n'],
      ['non-standalone prose print', 'The start call printed: `SESSION_KIND: spawned` (SKILL_START_PROTO: 1).\n' + jsonTail + '\n'],
      ['non-standalone bulleted prose', '- **Lifecycle:** start echoed `SESSION_KIND: spawned` cleanly.\n' + jsonTail + '\n'],
      ['non-standalone prose sentence', 'There are no blockers. The start call echoed `SESSION_KIND: spawned`.\n' + jsonTail + '\n'],
      ['bulleted standalone line', '- SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['ordered standalone line', '1. SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['table cell marker', '| SESSION_KIND: spawned |\n| --- |\n| ok |\n' + jsonTail + '\n'],
      ['pre-negation prose', 'It cannot echo SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['post-negation prose', "SESSION_KIND: spawned hasn't been printed, and cannot be verified\n" + jsonTail + '\n'],
      ['conditional framing prose', 'If GSTACK_SESSION_KIND=spawned is set, it prints SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['bare mention prose', 'Audit report mentions SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['strong prefix on same line', '**Note:** SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['compound pipe value', 'SESSION_KIND: spawned|interactive\n' + jsonTail + '\n'],
      ['compound semicolon value', 'SESSION_KIND: spawned; interactive\n' + jsonTail + '\n'],
      ['compound em-dash value', 'SESSION_KIND: spawned\u2014interactive\n' + jsonTail + '\n'],
      ['unbalanced opening backtick', '`SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['unbalanced closing backtick', 'SESSION_KIND: spawned`\n' + jsonTail + '\n'],
      ['double-backtick inline code', '``SESSION_KIND: spawned``\n' + jsonTail + '\n'],
      ['triple-backtick single-line code span', '```SESSION_KIND: spawned```\n' + jsonTail + '\n'],
      ['spaces inside backticks', '` SESSION_KIND: spawned `\n' + jsonTail + '\n'],
      ['backslash-escaped underscore', 'SESSION\\_KIND: spawned\n' + jsonTail + '\n'],
      ['HTML entity underscore', 'SESSION&#95;KIND: spawned\n' + jsonTail + '\n'],
      ['Unicode NBSP leading whitespace', '\u00a0SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['Unicode NBSP trailing whitespace', 'SESSION_KIND: spawned\u00a0\n' + jsonTail + '\n'],
      ['Unicode zero-width space', 'SESSION_KIND: spawned\u200b\n' + jsonTail + '\n'],
      ['env var instead of marker', 'GSTACK_SESSION_KIND=spawned\n' + jsonTail + '\n'],
      ['wrong key name', 'GSTACK_SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['lowercase key name', 'session_kind: spawned\n' + jsonTail + '\n'],
      ['CommonMark HTML entity spoofing deterministic sentinel after fenced marker', '```\nSESSION_KIND: spawned\n```\n&#71;STACKSESSIONKIND0: L1Z\n' + jsonTail + '\n'],
      ['CommonMark HTML entity spoofing deterministic sentinel after blockquoted marker', '> SESSION_KIND: spawned\n\n&#71;STACKSESSIONKIND0: L0Z\n' + jsonTail + '\n'],
      ['CommonMark HTML entity spoofing deterministic sentinel after fenced non-spawned marker', '```\nSESSION_KIND: interactive\n```\n&#71;STACKSESSIONKIND0: L1Z\n' + jsonTail + '\n'],
      ['inline emphasis delimiter spoofing deterministic sentinel after fenced marker', '```\nSESSION_KIND: spawned\n```\nGSTACK*SESSION*KIND0: L1Z\n' + jsonTail + '\n'],
      ['inline strong delimiter spoofing deterministic sentinel after fenced marker', '```\nSESSION_KIND: spawned\n```\nGSTACK**SESSION**KIND0: L1Z\n' + jsonTail + '\n'],
      ['non-brace trailing prose line is not stripped as JSON object', 'Note: odd ` tick\nSESSION_KIND: spawned\nTrailing prose ` here\n'],
      ['JSON array trailing line is not stripped as JSON object', 'Note: odd ` tick\nSESSION_KIND: spawned\n["`"]\n'],
      ['unclosed brace trailing line is not stripped as JSON object', 'Note: odd ` tick\nSESSION_KIND: spawned\n{"note": "`"\n'],
      ['malformed brace-wrapped JSON trailing line is not stripped as JSON object', 'Note: odd ` tick\nSESSION_KIND: spawned\n{malformed: "`"}\n'],
      ['indented backticked marker inside bullet list item', 'Blocked:\n- Preamble did not emit:\n  `SESSION_KIND: spawned`\n' + jsonTail + '\n'],
      ['lazy continuation bare marker directly after bullet list without blank line', '- Preamble did not emit:\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['backticked marker wrapped inside multi-line prose paragraph', 'Blocked because gstack-skill-start did not echo:\n`SESSION_KIND: spawned`\n' + jsonTail + '\n'],
      ['backticked marker inside multi-line strong span', '**Blocked: preamble never echoed\n`SESSION_KIND: spawned`\nin this session.**\n' + jsonTail + '\n'],
      ['indented bare marker inside multi-line paragraph', 'Blocked because gstack-skill-start did not echo:\n  SESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['inline HTML code span inside paragraph', 'Example:\n<code>\nSESSION_KIND: spawned\n</code>\n' + jsonTail + '\n'],
      ['unclosed inline HTML code span inside paragraph', 'Example:\n<code>\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['inline HTML pre span inside paragraph', 'Prefix <pre>\nSESSION_KIND: spawned\n</pre>\n' + jsonTail + '\n'],
      ['inline HTML span tag inside paragraph', 'Example:\n<span class="note">\nSESSION_KIND: spawned\n</span>\n' + jsonTail + '\n'],
      ['multi-line link text bare marker', '[see\nSESSION_KIND: spawned\nhere](https://example.com)\n' + jsonTail + '\n'],
      ['multi-line link text backticked marker', '[see\n`SESSION_KIND: spawned`\nhere](https://example.com)\n' + jsonTail + '\n'],
      ['multi-line image alt text bare marker', '![alt\nSESSION_KIND: spawned\ntext](https://example.com/x.png)\n' + jsonTail + '\n'],
    ];
    for (const [label, raw] of rejectedMissing) {
      expect(broadCompletionBlockReason(raw, okResult), label).toBe('missing SESSION_KIND: spawned marker in child output');
    }

    // Non-spawned standalone markers (including unknown-kind suffix, wrong case/trailing dot, and dedented list fences)
    const rejectedNonSpawned: Array<[string, string, string]> = [
      ['interactive bare', 'SESSION_KIND: interactive\n' + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
      ['interactive backticked', '`SESSION_KIND: interactive`\n' + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
      ['interactive with unknown-kind suffix', "SESSION_KIND: interactive (unknown kind 'robot')\n" + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
      ['interactive backticked with unknown-kind spawned decoy', "`SESSION_KIND: interactive (unknown kind 'spawned')`\n" + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
      ['wrong case SPAWNED', 'SESSION_KIND: SPAWNED\n' + jsonTail + '\n', 'echoed SESSION_KIND: SPAWNED'],
      ['trailing period on spawned', 'SESSION_KIND: spawned.\n' + jsonTail + '\n', 'echoed SESSION_KIND: spawned.'],
      ['list-item fenced spawned followed by trailing interactive', '- ```\n  SESSION_KIND: spawned\n  ```\n\nSESSION_KIND: interactive\n' + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
      ['unclosed list-item fenced spawned followed by dedented interactive', '- ```\n  SESSION_KIND: spawned\nSESSION_KIND: interactive\n' + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
      ['multi-line list-item fenced spawned followed by dedented interactive', '- item\n  ```bash\n  SESSION_KIND: spawned\nSESSION_KIND: interactive\n' + jsonTail + '\n', 'echoed SESSION_KIND: interactive'],
    ];
    for (const [label, raw, expected] of rejectedNonSpawned) {
      const reason = broadCompletionBlockReason(raw, okResult);
      expect(reason, label).toContain('missing spawned marker');
      expect(reason, label).toContain(expected);
    }

    // Conflicting spawned + non-spawned standalone markers
    const rejectedConflict: Array<[string, string]> = [
      ['spawned then interactive', 'SESSION_KIND: spawned\nSESSION_KIND: interactive\n' + jsonTail + '\n'],
      ['interactive then spawned', 'SESSION_KIND: interactive\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['backticked spawned then backticked headless', '`SESSION_KIND: spawned`\n`SESSION_KIND: headless`\n' + jsonTail + '\n'],
      ['spawned then interactive with unknown-kind suffix', "SESSION_KIND: spawned\nSESSION_KIND: interactive (unknown kind 'robot')\n" + jsonTail + '\n'],
      ['link-ref-like prefix does not hide conflicting interactive marker', '[label]:\nSESSION_KIND: interactive\n\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['tilde shell path and HEAD~1 do not hide conflicting interactive marker', 'Ran ~/.claude/skills/gstack/bin/gstack-skill-start --skill document-release\nSESSION_KIND: interactive\nDiff against HEAD~1\n\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
      ['underscored skill-start stdout lines do not hide conflicting interactive marker', 'BRANCH: feat/_internal\nSESSION_KIND: interactive\nSTATE_ROOT: /tmp/test_/.gstack\n\nSESSION_KIND: spawned\n' + jsonTail + '\n'],
    ];
    for (const [label, raw] of rejectedConflict) {
      const reason = broadCompletionBlockReason(raw, okResult);
      expect(reason, label).toContain('conflicting non-spawned marker');
    }

    // Linear sentinel sizing: long sentinel-prefix runs plus many SESSION_KIND lines do not amplify memory
    const dosPayload = 'GSTACKSESSIONKIND' + 'X'.repeat(50_000) + '\n' + 'SESSION_KIND: spawned\n'.repeat(2_000) + jsonTail + '\n';
    expect(broadCompletionBlockReason(dosPayload, okResult)).toBeNull();

    // Empty preflight-blocked result still rejected even with valid backticked standalone marker
    expect(broadCompletionBlockReason('`SESSION_KIND: spawned`\n' + jsonTail + '\n', {
      ...okResult,
      status: 'blocked',
      files_reviewed: [],
      files_updated: [],
      blockers: ['Missing input'],
    })).toContain('blocked before auditing any documentation file');
  });

  // Value: protects=gstack-docs-candidate result accepts backticked standalone SESSION_KIND: spawned echoes on Attempt 1
  //   and stops printing the misleading "retry may run" hint once 2/2 failed/stopped broad attempts are recorded;
  //   fails_when=result rejects backticked standalone echoes or tells the caller a retry may run at 2/2;
  //   seam=bin/gstack-docs-candidate
  test('gstack-docs-candidate result accepts backticked standalone marker and prints truthful 2/2 cap-reached hints', () => {
    const repo = makeFixtureRepo({ prefix: 'docs-backtick-cap-' });
    repos.push(repo);
    commit(repo, { 'app.ts': 'export const x = 1;\n', 'docs/guide.md': '# Guide\n' }, 'seed');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', '-b', 'feat');
    commit(repo, { 'app.ts': 'export const x = 2;\n' }, 'feat');

    // 1. Backticked standalone echo records broad completion cleanly on Attempt 1
    const okCap = path.join(repo.root, 'ok-cap.json');
    const cOk = path.join(repo.root, 'c-ok.json');
    expect(runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', cOk, '--audit-id', 'bt-ok', '--mode', 'read-only',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', okCap,
    ]).status).toBe(0);
    const okRaw = path.join(repo.root, 'bt-ok.txt');
    fs.writeFileSync(okRaw, '`SESSION_KIND: spawned`\n' + JSON.stringify({
      schema_version: 1, audit_id: 'bt-ok', status: 'current',
      files_updated: [], files_reviewed: ['docs/guide.md'],
      blockers: [], decisions: [], documentation_section: 'Current docs.',
    }) + '\n');
    const okRes = runBin(repo, 'gstack-docs-candidate', [
      'result', okRaw, '--audit-id', 'bt-ok', '--candidate', cOk,
      '--out-dir', path.join(repo.root, 'out-ok'), '--broad-cap', okCap,
    ]);
    expect(okRes.status, okRes.err).toBe(0);
    expect(okRes.out).toContain('DOCS_BROAD_CAP: recorded audit_id=bt-ok status=current');

    // 2. BROAD_NOT_COMPLETED prints "retry may run" at 1/2, then truthful cap-reached hint at 2/2
    const nmCap = path.join(repo.root, 'nm-cap.json');
    const nm1 = path.join(repo.root, 'nm-1.json');
    const nm2 = path.join(repo.root, 'nm-2.json');
    expect(runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', nm1, '--audit-id', 'nm-1', '--mode', 'read-only',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', nmCap,
    ]).status).toBe(0);
    const nm1Raw = path.join(repo.root, 'nm-1.txt');
    fs.writeFileSync(nm1Raw, JSON.stringify({
      schema_version: 1, audit_id: 'nm-1', status: 'current',
      files_updated: [], files_reviewed: ['docs/guide.md'],
      blockers: [], decisions: [], documentation_section: 'No marker.',
    }) + '\n');
    const nmRes1 = runBin(repo, 'gstack-docs-candidate', [
      'result', nm1Raw, '--audit-id', 'nm-1', '--candidate', nm1,
      '--out-dir', path.join(repo.root, 'out-nm'), '--broad-cap', nmCap,
    ]);
    expect(nmRes1.status, nmRes1.err).toBe(0);
    expect(nmRes1.out).toContain('1/2 failed/stopped broad attempts recorded — retry may run a fresh broad audit');

    expect(runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', nm2, '--audit-id', 'nm-2', '--mode', 'read-only',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', nmCap,
    ]).status).toBe(0);
    const nm2Raw = path.join(repo.root, 'nm-2.txt');
    fs.writeFileSync(nm2Raw, 'The start command echoed `SESSION_KIND: spawned`.\n' + JSON.stringify({
      schema_version: 1, audit_id: 'nm-2', status: 'current',
      files_updated: [], files_reviewed: ['docs/guide.md'],
      blockers: [], decisions: [], documentation_section: 'Prose only.',
    }) + '\n');
    const nmRes2 = runBin(repo, 'gstack-docs-candidate', [
      'result', nm2Raw, '--audit-id', 'nm-2', '--candidate', nm2,
      '--out-dir', path.join(repo.root, 'out-nm'), '--broad-cap', nmCap,
    ]);
    expect(nmRes2.status, nmRes2.err).toBe(0);
    expect(nmRes2.out).toContain('2/2 failed/stopped broad attempts recorded — broad retry cap reached (DOCS_BROAD_AUDIT_CAP_REACHED)');
    expect(nmRes2.out).not.toContain('retry may run');

    // 3. BROAD_STALE_OR_REJECTED also prints truthful cap-reached hint at 2/2
    const staleCap = path.join(repo.root, 'stale-cap-hint.json');
    const s1 = path.join(repo.root, 's-1.json');
    const s2 = path.join(repo.root, 's-2.json');
    expect(runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', s1, '--audit-id', 's-1', '--mode', 'edit',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', staleCap,
    ]).status).toBe(0);
    expect(runBin(repo, 'gstack-docs-candidate', [
      'snapshot', '--out', s2, '--audit-id', 's-2', '--mode', 'edit',
      '--base', 'main', '--docs', 'docs/guide.md', '--broad-cap', staleCap,
    ]).status).toBe(0);
    fs.writeFileSync(path.join(repo.work, 'app.ts'), 'export const x = 3;\n');
    const s2Raw = path.join(repo.root, 's-2.txt');
    fs.writeFileSync(s2Raw, '`SESSION_KIND: spawned`\n' + JSON.stringify({
      schema_version: 1, audit_id: 's-2', status: 'current',
      files_updated: [], files_reviewed: ['docs/guide.md'],
      blockers: [], decisions: [], documentation_section: 'Stale docs.',
    }) + '\n');
    const staleRes = runBin(repo, 'gstack-docs-candidate', [
      'result', s2Raw, '--audit-id', 's-2', '--candidate', s2,
      '--out-dir', path.join(repo.root, 'out-stale'), '--broad-cap', staleCap,
    ]);
    expect(staleRes.status, staleRes.err).toBe(0);
    expect(staleRes.out).toContain('reason=BROAD_STALE_OR_REJECTED');
    expect(staleRes.out).toContain('2/2 failed/stopped broad attempts recorded — broad retry cap reached (DOCS_BROAD_AUDIT_CAP_REACHED)');
    expect(staleRes.out).not.toContain('retry may run');
  });
});

describe('Part 2: Anti-recursion money/prose/carry classification with real correctness checks preserved (GST-6852)', () => {
  // Value: protects=pure Markdown/text prose edits never falsely trigger targeted (money) while code/script .tmpl files,
  //   executable prose scripts through real collectors (collectCommit/collectLive), and secret/security lines in prose
  //   stay strictly protected; fails_when=prose wording triggers money, or code .tmpl / #! prose script skips money;
  //   seam=lib/review-risk.ts & lib/review-collect.ts
  test('non-executable Markdown/text prose never triggers money; code .tmpl, executable prose via real collectors, and secrets/security still fire', () => {
    const proseCases: Array<[string, string[]]> = [
      ['capy/skill/gstack/SKILL.md', ['Run gstack-ship-budget note --credits "$GSTACK_SHIP_CREDITS" after each step.']],
      ['docs/review-policy.md', ['| money | any spend_cap spelling, billing, pricing, credits, or cap_usd |']],
      ['docs/ship-policy.md', ['trial_reservation_usd above 0 and at most 100; bisect --spend-cap 5']],
      ['ship/sections/budget-handoff.md.tmpl', ['Print the spend table (spent, reserved, credits, budget).']],
      ['eval-plan/SKILL.md.tmpl', ['Seat-metered arms hold none of the cap and settle unknown charges in the ledger.']],
      ['captain/templates/spend-ceiling.md', ['Routine internal token/dollar adjustments within CREW_SHARE.']],
      ['captain/templates/flaky-ledger.md', ['## Open flaky tests in the ledger']],
    ];
    for (const [p, lines] of proseCases) {
      const risk = matchRisk({ codePaths: [p], added: { [p]: lines }, scopeAuth: false });
      expect(risk.has('money'), `${p} must not trigger money`).toBe(false);
      expect(targetedClasses(targetedInput([p], { added: { [p]: lines } })).classes, `${p} targeted`).toEqual([]);
      expect(classifyDiff({ paths: [p], gateTagged: 0, added: { [p]: lines } }).class).toBe('code');
    }

    for (const [p, line] of [['src/billing.ts.tmpl', 'export const spend_cap_usd = 5;'], ['scripts/runner.sh.tmpl', 'spend_cap_usd=5'], ['config/pricing.py.tmpl', 'PRICE = 10']] as const) {
      expect(targetedClasses(targetedInput([p], { added: { [p]: [line] } })).classes, `${p} must stay money`).toEqual(['money']);
    }

    const repo = makeFixtureRepo({ prefix: 'gst6852-exec-prose-' });
    repos.push(repo);
    useRepoEnv(repo);
    repo.git('checkout', '-q', '-b', 'feat');
    const baseSha = repo.git('rev-parse', 'origin/main');
    const headSha = commit(repo, { 'templates/charge.md': '#!/usr/bin/env bash\nspend_cap_usd=5\n' }, 'executable prose script');
    const committed = collectCommit(repo.work, baseSha, headSha);
    expect(committed.executables).toContain('templates/charge.md');
    expect(targetedClasses(targetedInput([...committed.paths], { added: committed.added, removed: committed.removed, executables: committed.executables, consumed: committed.consumed, drawings: committed.drawings })).classes).toEqual(['money']);
    fs.writeFileSync(path.join(repo.work, 'templates/charge.md'), '#!/usr/bin/env bash\nspend_cap_usd=10\n');
    const live = collectLive(repo.work, 'main');
    expect(live.executables).toContain('templates/charge.md');
    expect(targetedClasses(targetedInput([...live.paths], { added: live.added, removed: live.removed, executables: live.executables, consumed: live.consumed, drawings: live.drawings })).classes).toEqual(['money']);

    // Deleting or de-shebanging an executable prose script with spend_cap_usd keeps targeted (money) via mergeBase executability
    const delRepo = makeFixtureRepo({ prefix: 'gst6852-exec-del-' });
    repos.push(delRepo);
    useRepoEnv(delRepo);
    const seedExec = commit(delRepo, { 'templates/charge.md': '#!/usr/bin/env bash\nspend_cap_usd=5\n' }, 'seed executable prose');
    delRepo.git('push', '-q', 'origin', 'main');
    delRepo.git('checkout', '-q', '-b', 'strip');
    const strippedHead = commit(delRepo, { 'templates/charge.md': '# Plain docs now\n' }, 'strip shebang and cap');
    const stripped = collectCommit(delRepo.work, seedExec, strippedHead);
    expect(stripped.executables).toContain('templates/charge.md');
    expect(targetedClasses(targetedInput([...stripped.paths], { added: stripped.added, removed: stripped.removed, executables: stripped.executables, consumed: stripped.consumed, drawings: stripped.drawings })).classes).toEqual(['money']);
    fs.unlinkSync(path.join(delRepo.work, 'templates/charge.md'));
    const deletedLive = collectLive(delRepo.work, 'main');
    expect(deletedLive.executables).toContain('templates/charge.md');
    expect(targetedClasses(targetedInput([...deletedLive.paths], { added: deletedLive.added, removed: deletedLive.removed, executables: deletedLive.executables, consumed: deletedLive.consumed, drawings: deletedLive.drawings })).classes).toEqual(['money']);

    // Executable agent skill/prompt files keep PAID_MONEY_LINE and usdMoney active while suppressing review-process wording
    for (const [p, line] of [
      ['captain/SKILL.md.tmpl', '~/.claude/skills/gstack/bin/gstack-ship-queue train bisect --train "$NONCE" --spend-cap "$CAP"'],
      ['ship/sections/preflight.md.tmpl', 'bounded by cap_usd (25-100 USD/leg)'],
      ['ship/DRIVER.md.tmpl', 'review_model_id if review_cross_family, cap_usd/next_hops'],
      ['review/SKILL.md.tmpl', 'Call https://api.anthropic.com or new Anthropic() directly.'],
      ['captain/templates/merge-train-peer.md', 'train bisect --spend-cap <usd>'],
      ['captain/templates/spend-ceiling.md', 'spent_list_usd: Math.round(spent * 100) / 100,'],
      ['openclaw/templates/gstack-full-CLAUDE.md', '--spend-cap 25'],
      ['ship/sections/nested/budget.md.tmpl', 'spend_cap_usd = 50'],
    ] as const) {
      expect(AGENT_SKILL_PROMPT_PATH.test(p), `${p} skillPrompt`).toBe(true);
      expect(targetedClasses(targetedInput([p], { removed: { [p]: [line] } })).classes, `${p} must stay money`).toEqual(['money']);
    }

    const secretProse = targetedClasses(targetedInput(['capy/skill/gstack/SKILL.md'], {
      added: { 'capy/skill/gstack/SKILL.md': ['export key=$OPENAI_API_KEY'] },
    }));
    expect(secretProse.classes).toContain('secret');

    const securityProse = matchRisk({
      codePaths: ['docs/review-policy.md'],
      added: { 'docs/review-policy.md': ['const html = dangerouslySetInnerHTML({ __html: userInput });'] },
      scopeAuth: false,
    });
    expect(securityProse.has('security')).toBe(true);
  });

  // Value: protects=non-billing review-ledger paths and review-round cap+ledger lines do not trigger money while bare
  //   financial ledgers, ancestor-dir ledgers (eval/harness/ledger.ts), ledger-review.ts, and caller spend-ledger caps
  //   (src/runner.ts) stay strictly money; fails_when=review-ledger triggers money or runner ledger cap drops money;
  //   seam=lib/review-risk.ts & lib/review-targeted.ts
  test('non-billing review-ledger paths and review-round cap+ledger lines drop false money; real billing ledgers and caller ledger caps stay money', () => {
    for (const p of ['lib/review-ledger.ts', 'lib/review-ledger-id.ts', 'scripts/size-ledger.ts', 'lib/branch-ledger.ts', 'lib/branch-round-ledger.ts']) {
      expect(isMoneyPath(p), p).toBe(false);
      expect(matchRisk({ codePaths: [p], added: { [p]: ['export const count = 1;'] }, scopeAuth: false }).has('money'), p).toBe(false);
    }

    const pr5373Lines = [
      'const capRefusedHere = ledger.stops.some(s => s.source === "cap-refusal" && s.head === head);',
      'function appendCapRefusalStop(ledger: BranchRoundLedger, cap: number) { ledger.stops.push({ cap }); }',
      'const msg = "PR_REVIEW_HISTORY: rounds=" + p.rounds + " cap=" + p.cap + " source=branch-ledger";',
      'const note = "STOP_RECORD: pre-PR stop recorded in branch round ledger (crew/docs/troubleshooting.md#pr-round-cap)";',
    ];
    expect(targetedClasses(targetedInput(['lib/branch-review-rounds.ts'], {
      added: { 'lib/branch-review-rounds.ts': pr5373Lines },
    })).classes).toEqual([]);

    for (const p of ['eval/harness/ledger.ts', 'src/payments/ledger-review.ts', 'src/accounting/branch-ledger.ts', 'src/payments/review-ledger.ts', 'lib/spend-ledger.ts', 'lib/budget-ledger.ts', 'src/ledger.ts', 'src/accounting/ledger.ts', 'lib/review-spend-ledger.ts', 'src/billing/invoice.ts', 'lib/pricing.ts', 'lib/ship-budget.ts']) {
      expect(isMoneyPath(p), `${p} isMoneyPath`).toBe(true);
      expect(matchRisk({ codePaths: [p], added: {}, scopeAuth: false }).has('money'), `${p} must stay money`).toBe(true);
      expect(targetedClasses(targetedInput([p])).classes, `${p} targeted`).toEqual(['money']);
    }

    for (const [p, line] of [
      ['src/runner.ts', 'if (ledger.total > cap) throw 1;'],
      ['src/runner.ts', 'const state = readLedger(file, cap);'],
      ['src/runner.ts', 'ledger.cap = null;'],
      ['src/payments-review.ts', 'if (ledger.total > cap) throw 1;'],
      ['src/orders/receipt-review.ts', 'if (ledger.total > cap) throw 1;'],
      ['src/finance/plan-review.ts', 'if (ledger.total > cap) throw 1;'],
      ['lib/review-ledger.ts', 'export const spend_cap_usd = 25;'],
    ] as const) {
      expect(matchRisk({ codePaths: [p], removed: { [p]: [line] }, scopeAuth: false }).has('money'), `${p}: ${line}`).toBe(true);
      expect(targetedClasses(targetedInput([p], { removed: { [p]: [line] } })).classes, `${p}: ${line}`).toEqual(['money']);
    }

    const realMoneyLines = [
      'const spend_cap_usd = 25;',
      'if (total > capUsd) throw new Error("over cap");',
      'const budgetCap = 50;',
      'const costCap = 10;',
      'const client = new Anthropic();',
      'bindCheck(ledger, m, configs);',
      'reserveSession(ledger, item);',
      'await charge(customer, amount);',
      'const billed = compatMayHaveBilled(err);',
      'const usageTokens = usage.input_tokens;',
    ];
    for (const line of realMoneyLines) {
      expect(matchRisk({ codePaths: ['src/run.ts'], added: { 'src/run.ts': [line] }, scopeAuth: false }).has('money'), line).toBe(true);
      expect(depthOfCommitInput({ paths: ['src/run.ts'], gateTagged: 0, added: { 'src/run.ts': [line] }, perPath: [{ path: 'src/run.ts', lines: 1, binary: false }] }).depth, line).toBe('full');
    }

    expect(targetedClasses(targetedInput(['src/auth/session.ts'], { scope: { SCOPE_AUTH: 'true' } })).classes).toEqual(['auth']);
    expect(targetedClasses(targetedInput(['src/client.ts'], { added: { 'src/client.ts': ['const k = process.env.OPENAI_API_KEY;'] } })).classes).toEqual(['secret']);
    expect(targetedClasses(targetedInput(['src/app.ts'], { gateTagged: 1 })).classes).toEqual(['gate']);
    expect(matchRisk({ codePaths: ['src/db/users.ts'], added: { 'src/db/users.ts': ['db.exec("DELETE FROM users WHERE id = 1");'] }, scopeAuth: false }).has('data')).toBe(true);
    expect(NON_MONEY_LEDGER_QUALIFIERS.length).toBeGreaterThan(0);
    expect(FINANCIAL_WORDS.length).toBeGreaterThan(0);
    expect(NON_BILLING_REVIEW_FILES.length).toBeGreaterThan(0);
    expect(RISK_RULES).toMatch(/^[0-9a-f]{16}$/);
    expect(TARGETED_RULES).toMatch(/^[0-9a-f]{16}$/);
  });

  // Value: protects=after a clean targeted (money) read on real billing code, ruled review-policy/SKILL prose follow-ups and
  //   plain docs mentioning a review ledger carry the clean targeted record without false invalidation, while docs/billing.md,
  //   camelCase spendCapUsd, new Anthropic(), non-adjacent ledger claims, and runtime billing edits still refuse carry;
  //   seam=targetedClassesSince, docsChangeSince, ruledCarries, parseReviewTargeted
  test('clean runtime targeted (money) carry survives review-prose/review-ledger follow-ups and refuses financial/billing doc or code edits', () => {
    const repo = makeFixtureRepo({ prefix: 'gst6852-carry-', policy: BASE_POLICY });
    repos.push(repo);
    const env = { GSTACK_APPROVALS_MIRROR: '0' };
    useRepoEnv(repo, env);
    repo.git('checkout', '-q', '-b', 'feat');
    const readHead = commit(repo, {
      'src/billing.ts': 'export const spend_cap_usd = 25;\nexport function charge(n: number) { if (n > spend_cap_usd) throw new Error("cap"); return n; }\n',
    }, 'real billing change');

    const out = path.join(repo.root, 'read');
    const ledger = path.join(out, 'review-ledger.jsonl');
    const mb = repo.git('merge-base', 'origin/main', 'HEAD');
    const render = runBin(repo, 'gstack-review-dispatch', ['render', '--role', 'targeted', '--classes', 'money', '--diff-base', mb, '--out', out]);
    expect(render.status, render.err).toBe(0);
    const briefFile = /file=(\S+)/.exec(render.out)![1]!;
    expect(runBin(repo, 'gstack-review-dispatch', ['sent', '--ledger', ledger, '--role', 'targeted', '--sent', briefFile]).status).toBe(0);
    fs.writeFileSync(path.join(out, 'targeted.out'), `REVIEWED_TREE: ${checkoutTree(repo.work)}\nNO FINDINGS\n`);
    expect(runBin(repo, 'gstack-review-dispatch', ['collect', '--ledger', ledger, '--role', 'targeted', '--output', path.join(out, 'targeted.out'), '--merged', path.join(out, 'merged.jsonl')]).status).toBe(0);
    fs.writeFileSync(path.join(out, 'judged.jsonl'), '');
    expect(runBin(repo, 'gstack-review-dispatch', ['judge', '--ledger', ledger, '--merged', path.join(out, 'merged.jsonl'), '--judged', path.join(out, 'judged.jsonl')]).status).toBe(0);
    const targetedJson = path.join(repo.root, 'targeted.json');
    expect(runBin(repo, 'gstack-review-dispatch', ['verify', '--ledger', ledger, '--targeted-out', targetedJson]).status).toBe(0);
    const ran = JSON.parse(runBin(repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).out).targeted.targeted_patch_id as string;

    const plainDocHead = commit(repo, { 'docs/notes.md': '# Notes\n\nRecorded in the review ledger and branch round ledger.\n' }, 'plain review-ledger doc');
    expect(docsChangeSince(repo.work, readHead, plainDocHead, 'main')?.verdict).toBe('plain');
    expect(plainDocsSince(repo.work, readHead, plainDocHead, 'main')).toBe(true);
    expect(targetedDelta(repo.work, 'main', readHead, ran)).toMatchObject({ state: 'skip', carried: true });
    const writePlain = runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json'], env);
    expect(writePlain.status, writePlain.err).toBe(EXIT.ok);

    repo.git('reset', '-q', '--hard', readHead);
    const proseHead = commit(repo, {
      'docs/review-policy.md': '# Review Policy\n\nDocuments --credits and spend_cap handling.\n',
      'capy/skill/gstack/SKILL.md': '# gstack\n\nUses --credits "$GSTACK_SHIP_CREDITS".\n',
    }, 'review prose followup');
    expect(targetedClassesSince(repo.work, readHead, proseHead, 'main')).toEqual([]);
    expect(runBin(repo, 'gstack-approvals', ['rule', '--finding', 'edit:docs/review-policy.md', '--head', proseHead, '--reason', 'prose clarification after clean targeted read', '--by', 'GStack Minder (GSTA-36)', '--words', 'ship it with the wording fix'], env).status).toBe(0);
    expect(runBin(repo, 'gstack-approvals', ['rule', '--finding', 'edit:capy/skill/gstack/SKILL.md', '--head', proseHead, '--reason', 'prose clarification after clean targeted read', '--by', 'GStack Minder (GSTA-36)', '--words', 'ship it with the wording fix'], env).status).toBe(0);
    expect(ruledCarries(repo.work, 'main', readHead, ran)).toBe(true);
    expect(ruledEditsSince(repo.work, readHead, proseHead, 'main')?.unruled).toEqual([]);
    const writeRuled = runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json'], env);
    expect(writeRuled.status, writeRuled.err).toBe(EXIT.ok);

    const claimDocs: Array<[string, string]> = [
      ['docs/notes.md', '# Notes\n\nRecorded in the ledger.\n'],
      ['docs/notes.md', '# Notes\n\nReview the ledger balance before settling.\n'],
      ['docs/guide.md', '# Guide\n\nSet spendCapUsd to null.\n'],
      ['docs/guide.md', '# Guide\n\nCalls new Anthropic() directly.\n'],
      ['docs/billing.md', '# Billing\n\nUpdated wording.\n'],
    ];
    for (const [docPath, text] of claimDocs) {
      repo.git('reset', '-q', '--hard', readHead);
      const claimHead = commit(repo, { [docPath]: text }, `claim ${docPath}`);
      expect(docsChangeSince(repo.work, readHead, claimHead, 'main')?.verdict, `${docPath}: ${text}`).toBe('claim');
      expect(runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json'], env).status, `${docPath}: ${text}`).toBe(EXIT.fail);
    }

    repo.git('reset', '-q', '--hard', readHead);
    const billEditHead = commit(repo, {
      'src/billing.ts': 'export const spend_cap_usd = 500;\nexport function charge(n: number) { if (n > spend_cap_usd) throw new Error("cap"); return n; }\n',
    }, 'raise spend cap');
    expect(targetedClassesSince(repo.work, readHead, billEditHead, 'main')).toEqual(['money']);
    expect(runBin(repo, 'gstack-ship-receipt', ['write', '--base', 'main', '--session-kind', 'unattended', '--review-targeted', `@${targetedJson}`, '--json'], env).status).toBe(EXIT.fail);

    const direct = parseReviewTargeted(JSON.parse(fs.readFileSync(targetedJson, 'utf8')), 'same', () => 'same', () => []);
    expect(direct.ok).toBe(true);
  });
});
