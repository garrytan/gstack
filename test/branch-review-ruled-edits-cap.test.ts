/**
 * Deterministic CLI regressions for owner ruled-edits after a recorded refusal stop (rejected read_only_review):
 *  - Gate A (dispatch): allows non-round targeted review (plan NEXT: targeted, dispatch pass
 *    nextStep='targeted', stage --stage voices on a genuine targeted manifest, render --role
 *    targeted) after a cap-refusal stop strictly when zero unresolved blockers remain, the
 *    working tree is clean, no unconsumed unmatched review starts exist, and every changed
 *    path since the latest completed reviewed head carries a verified owner edit:<path> ruling.
 *  - Gate B (receipt): clears a cap-refusal stop on gstack-ship-receipt write, verify, and
 *    cross-branch unresolvedCapStopAt (ship-queue path) strictly when the same ruled-edits
 *    disposition holds AND any required targeted review on HEAD (bound to HEAD's exact
 *    product_patch_id, non-carried, covering every changed targeted class / docs claim) passed.
 *  - Fail-closed negative controls: unruled blocker (including orphan-stopped masking),
 *    unruled edit path, missing/carried/partial/stale targeted review on money/secret ruled
 *    edits, dirty working tree, forged non-targeted manifest, and a further full/specialist round.
 *
 * Value: protects=post-stop owner ruled-edits targeted review and receipt write/verify;
 * fails_when=owner-ruled edits deadlock at PR_ROUND_CAP or RECEIPT_BLOCKER_OPEN, or any
 * unruled blocker, unruled path, missing targeted read, dirty tree, or further round bypasses;
 * why_new=exercises Gate A and Gate B end-to-end across real CLI binaries after a recorded refusal;
 * seam=lib/branch-review-rounds.ts, lib/branch-review-starts.ts, lib/ruled-notes.ts,
 * lib/gate-dispositions.ts, lib/ship-receipt-depth.ts, bin/gstack-review-plan,
 * bin/gstack-review-dispatch, bin/gstack-ship-receipt;
 * no_claim=live GitHub API or LLM providers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { checkStageTreeCarry } from '../lib/review-stage-carry';
import { targetedClassesAtHead } from '../lib/ship-receipt-depth';
import { checkoutTree } from '../lib/review-brief';
import { readManifest } from '../lib/review-pass';
import { TARGETED_RULES, targetedBriefSha } from '../lib/review-targeted';
import { runScriptSync } from '../lib/script-invocation';
import { productPatchAgainstBase, productRules } from '../lib/ship-receipt-patch';
import {
  branchRoundsPath,
  readBranchRoundSummary,
  reviewRecordIds,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { gitArgvIn } from './helpers/scratch-repo';
import { withRecordedReview } from './helpers/recorded-review-fixture';
import { answeredByReviewer } from './helpers/reviewer-answer';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const tmps: string[] = [];

afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Fixture {
  rootTmp: string;
  bare: string;
  dir: string;
  stateDir: string;
  workDir: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  head: () => string;
  mergeBase: () => string;
  patchId: (rev?: string) => string;
}

function makeFixture(opts: { branch: string; kind: 'money' | 'light' | 'money-secret' }): Fixture {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-ruled-cap-'));
  tmps.push(rootTmp);
  const bare = path.join(rootTmp, 'origin.git');
  const dir = path.join(rootTmp, 'repo');
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const gitConfig = path.join(rootTmp, 'gitconfig');
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    gitConfig,
    '[user]\n\tname = Test Author\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n',
  );
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GSTACK_STATE_ROOT: stateDir,
    GSTACK_HOME: stateDir,
    GSTACK_STATE_DIR: stateDir,
    HOME: stateDir,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfig,
  };
  const gitIn = (cwd: string, ...args: string[]): string => {
    const r = gitArgvIn(cwd, args, 30_000, env);
    if (r.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stdout}\n${r.stderr}`);
    }
    return (r.stdout ?? '').toString().trim();
  };
  const git = (...args: string[]) => gitIn(dir, ...args);

  gitIn(bare, 'init', '-q', '--bare', '-b', 'main');
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', bare);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  if (opts.kind === 'light') {
    fs.writeFileSync(path.join(dir, 'src/util.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  } else {
    fs.writeFileSync(path.join(dir, 'src/billing.ts'), 'export const basePriceCents = 100;\n');
    if (opts.kind === 'money-secret') {
      fs.writeFileSync(path.join(dir, 'src/secrets.ts'), 'export const tokenHeader = "x-app-token";\n');
    }
  }
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('push', '-q', '-u', 'origin', 'main');
  git('checkout', '-qb', opts.branch);

  if (opts.kind === 'light') {
    fs.writeFileSync(
      path.join(dir, 'src/util.ts'),
      'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n',
    );
  } else {
    fs.writeFileSync(
      path.join(dir, 'src/billing.ts'),
      'export const basePriceCents = 100;\nexport function charge(cents: number) { return cents * 100; }\n',
    );
    if (opts.kind === 'money-secret') {
      fs.writeFileSync(
        path.join(dir, 'src/secrets.ts'),
        'export const tokenHeader = "x-app-token";\nexport function readSecret(name: string) { return process.env[name] ?? ""; }\n',
      );
    }
  }
  git('add', '-A');
  git('commit', '-qm', 'round1-change');

  return {
    rootTmp,
    bare,
    dir,
    stateDir,
    workDir,
    env,
    git,
    head: () => git('rev-parse', 'HEAD'),
    mergeBase: () => git('merge-base', 'main', 'HEAD'),
    patchId: (rev = 'HEAD') => {
      const id = productPatchAgainstBase(dir, productRules(dir, 'main', []), 'origin/main', rev);
      if (typeof id !== 'string') throw new Error(`failed to compute product patch id at ${rev}`);
      return id || 'none';
    },
  };
}

function runBin(f: Fixture, name: string, args: string[], cwd?: string) {
  const r = withRecordedReview({ root: String(f.env.GSTACK_STATE_ROOT), env: f.env }, name, args, {}, cwd ?? f.dir, () => runScriptSync(path.join(BIN, name), args, {
    cwd: cwd ?? f.dir,
    env: f.env,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  }));
  return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function cleanReplyFor(role: string, tree: string): string {
  const header = `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=0`;
  if (role === 'adversarial-native' || role === 'outside-voice') {
    return `${header}\n\nNo issues found after reading the branch diff.\n\nRecommendation: approve`;
  }
  return `${header}\n\nNO FINDINGS`;
}

function completeReader(
  f: Fixture,
  ledger: string,
  merged: string,
  briefFile: string,
  role: string,
  name: string | undefined,
  tree: string,
  extraCollectArgs: string[] = [],
): void {
  const sent = runBin(f, 'gstack-review-dispatch', [
    'sent', '--ledger', ledger, '--role', role, ...(name ? ['--name', name] : []), '--sent', briefFile,
  ]);
  expect(sent.status, sent.out + sent.err).toBe(EXIT.ok);
  const outFile = path.join(path.dirname(ledger), `out-${role}-${name ?? 'default'}.txt`);
  fs.writeFileSync(outFile, cleanReplyFor(role, tree));
  const collect = runBin(f, 'gstack-review-dispatch', [
    'collect', '--ledger', ledger, '--role', role, ...(name ? ['--name', name] : []),
    '--output', outFile, '--merged', merged, ...extraCollectArgs,
  ]);
  expect(collect.status, collect.out + collect.err).toBe(EXIT.ok);
}

function markCollected(f: Fixture, mfPath: string, reader: string): void {
  expect(runBin(f, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', reader, '--state', 'intent']).status).toBe(EXIT.ok);
  expect(runBin(f, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', reader, '--state', 'created', '--path', '2']).status).toBe(EXIT.ok);
  expect(runBin(f, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', reader, '--state', 'collected']).status).toBe(EXIT.ok);
}

function logReviewRow(
  f: Fixture,
  skill: 'review' | 'adversarial-review' | 'codex-review',
  opts: {
    status: 'clean' | 'issues_found';
    pass?: number;
    converged?: boolean;
    findings?: Array<{ id?: string; fingerprint?: string; severity: string; action?: string; blocking?: boolean; summary?: string }>;
  },
): void {
  const start = runBin(f, 'gstack-review-log', ['--start', skill]);
  expect(start.status, start.out + start.err).toBe(EXIT.ok);
  const token = start.out.trim();
  const commit = f.git('rev-parse', '--short', 'HEAD');
  const payload = JSON.stringify({
    skill,
    via: 'ship',
    ...(skill === 'review' ? { pass: opts.pass ?? 1, review_scope: 'frozen' } : {}),
    status: opts.status,
    completed: true,
    converged: opts.converged ?? (opts.status === 'clean'),
    commit,
    timestamp: new Date().toISOString(),
    ...(opts.findings ? { findings: opts.findings } : {}),
  });
  const fin = runBin(f, 'gstack-review-log', ['--finish', token, payload]);
  expect(fin.status, fin.out + fin.err).toBe(EXIT.ok);
}

function completeRound(
  f: Fixture,
  out: string,
  passId: string,
  planExtraArgs: string[],
  logOpts: {
    status: 'clean' | 'issues_found';
    pass: number;
    converged?: boolean;
    findings?: Array<{ id?: string; fingerprint?: string; severity: string; action?: string; blocking?: boolean }>;
  },
): string {
  const res = runBin(f, 'gstack-review-dispatch', [
    'pass', '--base', 'main', '--out', out, '--pass', passId, '--', '--gate-tagged', '0', ...planExtraArgs,
  ]);
  expect(res.status, res.out + res.err).toBe(EXIT.ok);
  const mfPath = path.join(out, 'pass-manifest.json');
  const tree = checkoutTree(f.dir)!;
  const m0 = readManifest(mfPath);
  for (const r of m0.readers.filter(x => x.stage === 'first' || x.stage === 'specialists')) {
    completeReader(f, m0.ledger, m0.merged, r.file!, r.role!, r.name, tree);
    markCollected(f, mfPath, r.reader);
  }
  if (m0.readers.some(x => x.stage === 'red-team')) {
    const rtStage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']);
    expect(rtStage.status, rtStage.out + rtStage.err).toBe(EXIT.ok);
    const m1 = readManifest(mfPath);
    for (const r of m1.readers.filter(x => x.stage === 'red-team')) {
      completeReader(f, m1.ledger, m1.merged, r.file!, r.role!, r.name, tree);
      markCollected(f, mfPath, r.reader);
    }
  }
  const judged = path.join(out, 'judged.jsonl');
  expect(runBin(f, 'gstack-review-dispatch', ['judge', '--ledger', m0.ledger, '--merged', m0.merged, '--judged', judged]).status).toBe(EXIT.ok);
  logReviewRow(f, 'review', logOpts);
  return mfPath;
}

function ruleFinding(f: Fixture, finding: string, head: string, reason = 'owner approved as disclosed note'): void {
  const r = runBin(f, 'gstack-approvals', [
    'rule', '--finding', finding, '--head', head,
    '--reason', reason,
    '--by', 'Project Owner',
    '--words', `approve ${finding} to ship as a note`,
  ]);
  expect(r.status, r.out + r.err).toBe(EXIT.ok);
}

function ruledBodyText(f: Fixture, summaryLine = 'Automated ruled-edits cap regression fixture.'): string {
  const rulings = runBin(f, 'gstack-approvals', ['rulings']);
  expect(rulings.status, rulings.out + rulings.err).toBe(EXIT.ok);
  const lines = rulings.out.trim();
  return lines && lines !== 'RULED_NOTES: none'
    ? `## Summary\n\n${summaryLine}\n\n${lines}\n`
    : `## Summary\n\n${summaryLine}\n`;
}

/** The Captain rejects another review of this exact head; the next pass attempt records that refusal as a stop. */
function rejectReviewAt(f: Fixture, head: string): void {
  const r = runBin(f, 'gstack-approvals', [
    'add', '--ask', `Review ${head} again`, '--scope', `read_only_review ${head}`,
    '--words', 'No further review of this head', '--by', 'Project Captain', '--outcome', 'rejected',
  ]);
  expect(r.status, r.out + r.err).toBe(EXIT.ok);
}

/** Finish round 2 at H6, commit post-R2 edit H7, and record a real refusal stop at H7 (rejected read_only_review). */
function reachCappedH7(
  f: Fixture,
  opts: {
    r2Blocker?: string;
    h7Edits: Record<string, string>;
  },
): { h1: string; h6: string; h7: string; p2Mf: string } {
  const h1 = f.head();
  completeRound(f, path.join(f.workDir, 'run/p1'), 'p1', [], {
    status: 'issues_found',
    pass: 1,
    converged: false,
    findings: [{ id: 'R1-1', severity: 'CRITICAL', action: 'fixed', blocking: true }],
  });

  // Fix commit H6 for Round 2
  const r2File = fs.existsSync(path.join(f.dir, 'src/billing.ts')) ? 'src/billing.ts' : 'src/util.ts';
  fs.appendFileSync(path.join(f.dir, r2File), 'export const round2Fix = 1;\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'fix: round 1 findings');
  const h6 = f.head();

  const p2Mf = completeRound(
    f,
    path.join(f.workDir, 'run/p2'),
    'p2',
    ['--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1],
    opts.r2Blocker
      ? {
          status: 'issues_found',
          pass: 2,
          converged: false,
          findings: [answeredByReviewer(f, { id: 'R1-1', severity: 'CRITICAL', blocking: true }), { id: opts.r2Blocker, fingerprint: opts.r2Blocker, severity: 'CRITICAL', action: 'open', blocking: true }],
        }
      : { status: 'clean', pass: 2, converged: true, findings: [answeredByReviewer(f, { id: 'R1-1', severity: 'CRITICAL', blocking: true })] },
  );
  expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(2);

  // Post-R2 commit H7
  for (const [rel, content] of Object.entries(opts.h7Edits)) {
    const abs = path.join(f.dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  f.git('add', '-A');
  f.git('commit', '-qm', 'chore: post-review edit on H7');
  const h7 = f.head();

  // A review pass on the rejected head before owner rulings is refused and writes a cap-refusal stop at H7
  rejectReviewAt(f, h7);
  const capTrip = runBin(f, 'gstack-review-dispatch', [
    'pass', '--base', 'main', '--out', path.join(f.workDir, 'run/p3-blocked'), '--pass', 'p3',
    '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--fixed-blocking', '--range-base', h6,
  ]);
  expect(capTrip.status).toBe(EXIT.refused);
  expect(capTrip.out + capTrip.err).toContain('PR_ROUND_CAP');
  expect(capTrip.out + capTrip.err).toContain('Captain rejected read_only_review for this HEAD');

  const summary = readBranchRoundSummary(f.dir, f.env)!;
  expect(summary.stops.some(s => s.source === 'cap-refusal' && s.head === h7)).toBe(true);
  return { h1, h6, h7, p2Mf };
}

describe.skipIf(process.platform === 'win32')('owner ruled-edits after a recorded refusal stop', () => {
  test('Positive 1: stopped money PR with ruled R2 blocker + ruled H7 edit unblocks targeted review (Gate A) and receipt write/verify/queue (Gate B) without adding a round', () => {
    const f = makeFixture({ branch: 'feat/ruled-money-cap', kind: 'money' });
    const blocker = 'src/billing.ts:2:money';
    const { h6, h7 } = reachCappedH7(f, {
      r2Blocker: blocker,
      h7Edits: {
        'src/billing.ts': 'export const basePriceCents = 100;\nexport function charge(cents: number) { return cents * 100; }\nexport const round2Fix = 1;\nexport const feeCents = 25;\n',
      },
    });

    // Before owner rulings, targeted render is refused by the active cap-refusal stop
    const preRuleRender = runBin(f, 'gstack-review-dispatch', [
      'render', '--role', 'targeted', '--classes', 'money', '--base', 'main',
      '--diff-base', f.mergeBase(), '--out', path.join(f.workDir, 'run/pre-rule-targ'),
    ]);
    expect(preRuleRender.status).toBe(EXIT.refused);
    expect(preRuleRender.out + preRuleRender.err).toContain('PR_ROUND_CAP');

    // Owner closes the R2 blocker AND rules edit:src/billing.ts at H7
    ruleFinding(f, blocker, h7, 'billing calculation confirmed intentional');
    ruleFinding(f, 'edit:src/billing.ts', h7, 'post-review fee constant ships as ruled edit');

    // Gate A.1: gstack-review-plan outputs NEXT: targeted
    const planRes = runBin(f, 'gstack-review-plan', [
      '--base', 'main', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', h6,
    ]);
    expect(planRes.status, planRes.out + planRes.err).toBe(EXIT.ok);
    expect(planRes.out).toContain('RULED_EDIT:');
    expect(planRes.out).toContain('NEXT: targeted');

    // Gate A.2: gstack-review-dispatch pass creates genuine targeted manifest without consuming round 3
    const targOut = path.join(f.workDir, 'run/p-targ');
    const passRes = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', targOut, '--pass', 'p-targ',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', h6,
    ]);
    expect(passRes.status, passRes.out + passRes.err).toBe(EXIT.ok);
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(2);

    // Gate A.3: gstack-review-dispatch stage --stage voices succeeds on the targeted manifest
    const targMf = path.join(targOut, 'pass-manifest.json');
    const stageRes = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', targMf, '--stage', 'voices']);
    expect(stageRes.status, stageRes.out + stageRes.err).toBe(EXIT.ok);

    // Gate A.4: gstack-review-dispatch render --role targeted also succeeds
    const renderRes = runBin(f, 'gstack-review-dispatch', [
      'render', '--role', 'targeted', '--classes', 'money', '--base', 'main',
      '--diff-base', f.mergeBase(), '--out', path.join(f.workDir, 'run/direct-targ'),
    ]);
    expect(renderRes.status, renderRes.out + renderRes.err).toBe(EXIT.ok);

    // Complete the targeted reader on H7 and emit targeted-record.json
    const mT = readManifest(targMf);
    const tree7 = checkoutTree(f.dir)!;
    for (const r of mT.readers.filter(x => x.stage === 'voices')) {
      completeReader(f, mT.ledger, mT.merged, r.file!, r.role!, r.name, tree7);
      markCollected(f, targMf, r.reader);
    }
    const targJudged = path.join(targOut, 'judged.jsonl');
    expect(runBin(f, 'gstack-review-dispatch', ['judge', '--ledger', mT.ledger, '--merged', mT.merged, '--judged', targJudged]).status).toBe(EXIT.ok);
    const targRec = path.join(targOut, 'targeted-record.json');
    const verTarg = runBin(f, 'gstack-review-dispatch', [
      'verify', '--ledger', mT.ledger, '--manifest', targMf, '--targeted-out', targRec,
    ]);
    expect(verTarg.status, verTarg.out + verTarg.err).toBe(EXIT.ok);

    // Gate B.0: gstack-review-scope summary --run carries H6 p2 stages across ruled edits and keeps H7 targeted exact
    const p2MfPath = path.join(f.workDir, 'run/p2/pass-manifest.json');
    const mP2 = readManifest(p2MfPath);
    // Mark remaining planned p2 voice stages complete or evaluate run summary with p-targ + p2
    const summaryRes = runBin(f, 'gstack-review-scope', [
      'summary', '--since', '2000-01-01T00:00:00Z', '--base', 'main', '--ledger', mT.ledger, '--json',
    ]);
    expect(summaryRes.status, summaryRes.out + summaryRes.err).toBe(EXIT.ok);
    const targSummary = JSON.parse(summaryRes.out);
    expect(targSummary.review_complete).toBe(true);
    expect(targSummary.stale_stages ?? []).toEqual([]);

    // Verify targeted-only summary carried H6 review binding and combined summary marks zero stale stages
    expect(summaryRes.err).toContain('STAGE_TREE_CARRIED:');
    expect(summaryRes.err).toContain('mode=ruled_edits');
    const stagesCarryCheck = runBin(f, 'gstack-review-scope', [
      'summary', '--since', '2000-01-01T00:00:00Z', '--base', 'main', '--ledger', mP2.ledger, '--ledger', mT.ledger, '--json',
    ]);
    const mergedStages = JSON.parse(stagesCarryCheck.out);
    expect(mergedStages.stale_stages ?? []).toEqual([]);

    // Gate B.1: gstack-ship-receipt write succeeds with exact-head targeted review + carried H6 review stages + verbatim Ruled note lines
    const synthStagesFile = path.join(f.workDir, 'run/carried-stages.json');
    const tree6 = `${f.git('rev-parse', `${h6}^{tree}`)} ${fs.realpathSync(f.dir)}`;
    fs.writeFileSync(synthStagesFile, JSON.stringify({
      tree: tree6, workdir_clean: true, review_complete: true, complete: true,
      bound: [{ reader: 'specialist:batched', stage: 'specialists', role: 'specialist', lane: 'functional', mandatory: true, status: 'bound', tree: tree6 }],
      incomplete: [], stale: [],
      stages: [{ reader: 'specialist:batched', stage: 'specialists', role: 'specialist', lane: 'functional', mandatory: true, status: 'bound', tree: tree6 }],
      unblock: [],
    }));
    const bodyFile = path.join(f.workDir, 'pr-body-pos1.md');
    fs.writeFileSync(bodyFile, ruledBodyText(f));
    const wr = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-pos1',
      '--review-stages', '@' + synthStagesFile,
      '--review-targeted', '@' + targRec,
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', bodyFile,
    ]);
    expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);
    expect(wr.err).toContain('STAGE_TREE_CARRIED:');
    expect(wr.err).toContain('mode=ruled_edits');
    expect(wr.err).toContain('SHIP_RECEIPT:');

    // Gate B.2: gstack-ship-receipt verify passes on the written PR body
    const ver = runBin(f, 'gstack-ship-receipt', ['verify', '--body', bodyFile]);
    expect(ver.status, ver.out + ver.err).toBe(EXIT.ok);

    // Gate B.3: cross-branch check from main checkout (including with an unrelated untracked file on main) clears cleanly
    const bodyText = fs.readFileSync(bodyFile, 'utf8');
    f.git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(f.dir, 'unrelated-scratch.tmp'), 'scratch\n');
    const crossCheck = unresolvedCapStopAt(f.dir, f.env, {
      branch: 'feat/ruled-money-cap',
      head: h7,
      body: bodyText,
      base: 'main',
    });
    expect(crossCheck).toEqual({ blocked: false });
  }, 120_000);

  test('Positive 2: stopped non-targeted PR with ruled H7 code + docs-claim edits clears plan NEXT: done and receipt write/verify with no targeted review required', () => {
    const f = makeFixture({ branch: 'feat/ruled-light-cap', kind: 'light' });
    const { h6 } = reachCappedH7(f, {
      h7Edits: {
        'src/util.ts': 'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\nexport const round2Fix = 1;\nexport const mul = (a: number, b: number) => a * b;\n',
        'docs/guide.md': '# Guide\n\nEnforces a 2-round cap with request limit 10.\n',
      },
    });
    const h7 = f.head();
    ruleFinding(f, 'edit:src/util.ts', h7, 'small utility helper approved as ruled edit');
    ruleFinding(f, 'edit:docs/guide.md', h7, 'docs claim on non-targeted branch approved as ruled edit');

    const planRes = runBin(f, 'gstack-review-plan', [
      '--base', 'main', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', h6,
    ]);
    expect(planRes.status, planRes.out + planRes.err).toBe(EXIT.ok);
    expect(planRes.out).toContain('NEXT: done');

    const bodyFile = path.join(f.workDir, 'pr-body-pos2.md');
    fs.writeFileSync(bodyFile, ruledBodyText(f));
    const wr = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-pos2',
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', bodyFile,
    ]);
    expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);

    const ver = runBin(f, 'gstack-ship-receipt', ['verify', '--body', bodyFile]);
    expect(ver.status, ver.out + ver.err).toBe(EXIT.ok);
  }, 120_000);

  test('Negative 1: unruled R2 blocker keeps Gate A and Gate B fail-closed even when every H7 edit path is ruled (and even with a later stopped record)', () => {
    const f = makeFixture({ branch: 'feat/neg1-unruled-blocker', kind: 'money' });
    const blocker = 'src/billing.ts:2:money';
    const { h6, h7 } = reachCappedH7(f, {
      r2Blocker: blocker,
      h7Edits: {
        'src/billing.ts': 'export const basePriceCents = 100;\nexport function charge(cents: number) { return cents * 100; }\nexport const round2Fix = 1;\nexport const feeCents = 50;\n',
      },
    });

    // Rule ONLY the H7 edit path; leave the R2 blocker open
    ruleFinding(f, 'edit:src/billing.ts', h7, 'edit ruled but R2 blocker still open');

    // Append an orphan status='stopped' record with empty blocking_open to prove it cannot mask R2's open blocker
    const loc = branchRoundsPath(f.dir, f.env, 'feat/neg1-unruled-blocker');
    const ledger = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    ledger.rounds.push({
      id: 'orphan-stopped',
      round_kind: 'full',
      source: 'stop',
      head: h7,
      tree: f.git('rev-parse', 'HEAD^{tree}'),
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      status: 'stopped',
      blocking_open: [],
      evidence_paths: [],
    });
    fs.writeFileSync(loc.file, JSON.stringify(ledger, null, 2));

    // Gate A refuses plan, pass, and render --role targeted
    const planRes = runBin(f, 'gstack-review-plan', [
      '--base', 'main', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', h6,
    ]);
    expect(planRes.status).toBe(EXIT.ok);
    expect(planRes.out).toContain('NEXT: stop');

    const passRes = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'run/neg1-pass'), '--pass', 'p-targ',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', h6,
    ]);
    expect(passRes.status).toBe(EXIT.refused);
    expect(passRes.out + passRes.err).toContain('PR_ROUND_CAP');

    const renderRes = runBin(f, 'gstack-review-dispatch', [
      'render', '--role', 'targeted', '--classes', 'money', '--base', 'main',
      '--diff-base', f.mergeBase(), '--out', path.join(f.workDir, 'run/neg1-render'),
    ]);
    expect(renderRes.status, renderRes.out + renderRes.err).toBe(EXIT.refused);
    expect(renderRes.out + renderRes.err).toContain('PR_ROUND_CAP');

    // Gate B fails closed on unresolvedCapStopAt and receipt write
    const patch7 = f.patchId('HEAD');
    const briefSha = targetedBriefSha();
    const stopCheck = unresolvedCapStopAt(f.dir, f.env, {
      head: h7,
      base: 'main',
      reviewTargeted: { status: 'done', classes: ['money'], rules: TARGETED_RULES, brief_sha: briefSha, findings: 0, raised_by: 'targeted', product_patch_id: patch7 },
      productPatchId: patch7,
    });
    expect(stopCheck.blocked).toBe(true);

    const bodyFile = path.join(f.workDir, 'pr-body-neg1.md');
    fs.writeFileSync(bodyFile, ruledBodyText(f));
    const wr = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-neg1',
      '--review-targeted', JSON.stringify({ classes: ['money'], rules: TARGETED_RULES, brief_sha: briefSha, status: 'done', findings: 0, raised_by: 'targeted', head: h7 }),
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', bodyFile,
    ]);
    expect(wr.status).toBe(EXIT.refused);
    expect(wr.err).toContain('RECEIPT_BLOCKER_OPEN');
  }, 120_000);

  test('Negative 2: unruled edit path keeps Gate A and Gate B fail-closed when only a subset of changed H7 paths is ruled', () => {
    const f = makeFixture({ branch: 'feat/neg2-unruled-path', kind: 'money' });
    const { h6, h7 } = reachCappedH7(f, {
      h7Edits: {
        'src/billing.ts': 'export const basePriceCents = 100;\nexport function charge(cents: number) { return cents * 100; }\nexport const round2Fix = 1;\nexport const feeCents = 75;\n',
        'src/extra.ts': 'export const unruledHelper = 42;\n',
      },
    });

    // Rule ONLY src/billing.ts; leave src/extra.ts unruled
    ruleFinding(f, 'edit:src/billing.ts', h7, 'only billing ruled');

    const renderRes = runBin(f, 'gstack-review-dispatch', [
      'render', '--role', 'targeted', '--classes', 'money', '--base', 'main',
      '--diff-base', f.mergeBase(), '--out', path.join(f.workDir, 'run/neg2-render'),
    ]);
    expect(renderRes.status, renderRes.out + renderRes.err).toBe(EXIT.refused);
    expect(renderRes.out + renderRes.err).toContain('PR_ROUND_CAP');

    const passRes = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'run/neg2-pass'), '--pass', 'p-targ',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--fixed-blocking', '--range-base', h6,
    ]);
    expect(passRes.status).toBe(EXIT.refused);
    expect(passRes.out + passRes.err).toContain('PR_ROUND_CAP');

    const briefSha = targetedBriefSha();
    const bodyFile = path.join(f.workDir, 'pr-body-neg2.md');
    fs.writeFileSync(bodyFile, ruledBodyText(f));
    const wr = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-neg2',
      '--review-targeted', JSON.stringify({ classes: ['money'], rules: TARGETED_RULES, brief_sha: briefSha, status: 'done', findings: 0, raised_by: 'targeted', head: h7 }),
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', bodyFile,
    ]);
    expect(wr.status).toBe(EXIT.refused);
    expect(wr.err).toContain('RECEIPT_BLOCKER_OPEN');
  }, 120_000);

  test('Negative 3: missing, carried, partial, or stale targeted review on money/secret ruled edits fails closed on receipt write and verify', () => {
    const f = makeFixture({ branch: 'feat/neg3-missing-targeted', kind: 'money-secret' });
    const { h6, h7 } = reachCappedH7(f, {
      h7Edits: {
        'src/billing.ts': 'export const basePriceCents = 100;\nexport function charge(cents: number) { return cents * 100; }\nexport const round2Fix = 1;\nexport const feeCents = 99;\n',
        'src/secrets.ts': 'export const tokenHeader = "x-app-token";\nexport function readSecret(name: string) { return process.env[name] ?? "fallback"; }\n',
      },
    });
    const patch6 = f.patchId(h6);
    const patch7 = f.patchId(h7);

    // Rule BOTH money and secret paths cleanly
    ruleFinding(f, 'edit:src/billing.ts', h7, 'billing constant ruled');
    ruleFinding(f, 'edit:src/secrets.ts', h7, 'secret reader change ruled');

    const baseBody = ruledBodyText(f);

    // 3a. write omitting --review-targeted refuses
    const bMissing = path.join(f.workDir, 'pr-body-neg3a.md');
    fs.writeFileSync(bMissing, baseBody);
    const wrMissing = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-neg3a',
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', bMissing,
    ]);
    expect(wrMissing.status).toBe(EXIT.refused);
    expect(wrMissing.err).toContain('RECEIPT_BLOCKER_OPEN');

    const briefSha = targetedBriefSha();

    // 3b. write with carried H6 targeted record fails closed (both parseReviewTargeted and unresolvedCapStopAt reject it)
    const bCarried = path.join(f.workDir, 'pr-body-neg3b.md');
    fs.writeFileSync(bCarried, baseBody);
    const wrCarried = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-neg3b',
      '--review-targeted', JSON.stringify({ classes: ['money', 'secret'], rules: TARGETED_RULES, brief_sha: briefSha, status: 'done', findings: 0, raised_by: 'targeted', head: h6 }),
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', bCarried,
    ]);
    expect(wrCarried.status).not.toBe(EXIT.ok);
    expect(wrCarried.err).toContain('product changed after the read');
    const carriedStop = unresolvedCapStopAt(f.dir, f.env, {
      head: h7,
      base: 'main',
      reviewTargeted: { status: 'done', classes: ['money', 'secret'], rules: TARGETED_RULES, brief_sha: briefSha, findings: 0, raised_by: 'targeted', read: h6, product_patch_id: patch6 },
      productPatchId: patch7,
    });
    expect(carriedStop.blocked).toBe(true);

    // 3c. write with partial classes (missing secrets) refuses
    const bPartial = path.join(f.workDir, 'pr-body-neg3c.md');
    fs.writeFileSync(bPartial, baseBody);
    const wrPartial = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-neg3c',
      '--review-targeted', JSON.stringify({ classes: ['money'], rules: TARGETED_RULES, brief_sha: briefSha, status: 'done', findings: 0, raised_by: 'targeted', head: h7 }),
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', bPartial,
    ]);
    expect(wrPartial.status).toBe(EXIT.refused);
    expect(wrPartial.err).toContain('RECEIPT_BLOCKER_OPEN');

    // 3d. verify on forged PR bodies (missing review_targeted, carried H6 read, or stale H6 product_patch_id) fails closed
    const headTree = f.git('rev-parse', 'HEAD^{tree}');
    const forgedCases: Array<{ name: string; receipt: Record<string, unknown> }> = [
      {
        name: 'missing-rt',
        receipt: {
          schema_version: 1, head: h7, head_tree: headTree, base: 'main',
          product_patch_id: patch7, review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 },
        },
      },
      {
        name: 'carried-rt',
        receipt: {
          schema_version: 1, head: h7, head_tree: headTree, base: 'main',
          product_patch_id: patch7,
          review_targeted: { status: 'done', classes: ['money', 'secret'], rules: TARGETED_RULES, brief_sha: briefSha, findings: 0, raised_by: 'targeted', read: h6, product_patch_id: patch6 },
          review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 },
        },
      },
      {
        name: 'stale-patch-rt',
        receipt: {
          schema_version: 1, head: h7, head_tree: headTree, base: 'main',
          product_patch_id: patch6,
          review_targeted: { status: 'done', classes: ['money', 'secret'], rules: TARGETED_RULES, brief_sha: briefSha, findings: 0, raised_by: 'targeted', product_patch_id: patch6 },
          review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 },
        },
      },
    ];
    for (const fc of forgedCases) {
      const bf = path.join(f.workDir, `forged-${fc.name}.md`);
      const fence = '```';
      fs.writeFileSync(bf, baseBody + '\n' + fence + 'gstack-ship-receipt\n' + JSON.stringify(fc.receipt) + '\n' + fence + '\n');
      const ver = runBin(f, 'gstack-ship-receipt', ['verify', '--body', bf]);
      expect(ver.status, `forged ${fc.name} must fail verify`).toBe(EXIT.fail);
      expect(ver.err).toContain('RECEIPT_BLOCKER_OPEN');
    }
  }, 120_000);

  test('Negative 4: dirty working tree, forged targeted manifest, and a further full/specialist round all fail closed even with complete owner rulings', () => {
    const f = makeFixture({ branch: 'feat/neg4-dirty-and-3rd-round', kind: 'money' });
    const { h6, h7 } = reachCappedH7(f, {
      h7Edits: {
        'src/billing.ts': 'export const basePriceCents = 100;\nexport function charge(cents: number) { return cents * 100; }\nexport const round2Fix = 1;\nexport const feeCents = 15;\n',
      },
    });
    ruleFinding(f, 'edit:src/billing.ts', h7, 'post-review fee constant ruled');

    // Create a legitimate targeted manifest while clean, then test mutations and forbidden dispatches
    const targOut = path.join(f.workDir, 'run/clean-targ');
    expect(runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', targOut, '--pass', 'p-targ',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', h6,
    ]).status).toBe(EXIT.ok);
    const targMf = path.join(targOut, 'pass-manifest.json');

    // 4a. Dirty working tree blocks Gate A (render, stage, pass) and Gate B (unresolvedCapStopAt)
    fs.appendFileSync(path.join(f.dir, 'src/billing.ts'), '// uncommitted edit\n');

    const dirtyRender = runBin(f, 'gstack-review-dispatch', [
      'render', '--role', 'targeted', '--classes', 'money', '--base', 'main',
      '--diff-base', f.mergeBase(), '--out', path.join(f.workDir, 'run/dirty-render'),
    ]);
    expect(dirtyRender.status).toBe(EXIT.refused);
    expect(dirtyRender.out + dirtyRender.err).toContain('PR_ROUND_CAP');

    const dirtyStage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', targMf, '--stage', 'voices']);
    expect(dirtyStage.status).toBe(EXIT.refused);
    expect(dirtyStage.out + dirtyStage.err).toContain('PR_ROUND_CAP');

    const patch7 = f.patchId('HEAD');
    const briefSha = targetedBriefSha();
    const dirtyCapCheck = unresolvedCapStopAt(f.dir, f.env, {
      head: h7,
      base: 'main',
      reviewTargeted: { status: 'done', classes: ['money'], rules: TARGETED_RULES, brief_sha: briefSha, findings: 0, raised_by: 'targeted', product_patch_id: patch7 },
      productPatchId: patch7,
    });
    expect(dirtyCapCheck.blocked).toBe(true);

    // Restore clean working tree
    f.git('checkout', '--', 'src/billing.ts');

    // 4b. Further full/specialist/red-team rounds stay strictly refused at the rejected head
    const thirdFull = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'run/third-full'), '--pass', 'p3-full',
      '--', '--gate-tagged', '0', '--pass', '0', '--last', 'none', '--force', 'all',
    ]);
    expect(thirdFull.status).toBe(EXIT.refused);
    expect(thirdFull.out + thirdFull.err).toContain('PR_ROUND_CAP');

    const thirdPostReview = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'run/third-post'), '--pass', 'p3-post',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--fixed-blocking', '--post-review',
    ]);
    expect(thirdPostReview.status).toBe(EXIT.refused);
    expect(thirdPostReview.out + thirdPostReview.err).toContain('PR_ROUND_CAP');

    const specRender = runBin(f, 'gstack-review-dispatch', [
      'render', '--role', 'specialist', '--name', 'correctness', '--base', 'main',
      '--diff-base', f.mergeBase(), '--out', path.join(f.workDir, 'run/third-spec'),
    ]);
    expect(specRender.status).toBe(EXIT.refused);
    expect(specRender.out + specRender.err).toContain('PR_ROUND_CAP');

    const rtRender = runBin(f, 'gstack-review-dispatch', [
      'render', '--role', 'red-team', '--base', 'main',
      '--diff-base', f.mergeBase(), '--out', path.join(f.workDir, 'run/third-rt'),
    ]);
    expect(rtRender.status).toBe(EXIT.refused);
    expect(rtRender.out + rtRender.err).toContain('PR_ROUND_CAP');

    // 4c. Forged manifest claiming next='targeted' with a non-targeted specialist reader is refused
    const forgedOut = path.join(f.workDir, 'run/forged-targ');
    fs.mkdirSync(forgedOut, { recursive: true });
    const forgedMf = path.join(forgedOut, 'pass-manifest.json');
    const legit = JSON.parse(fs.readFileSync(targMf, 'utf8'));
    legit.out = forgedOut;
    legit.ledger = path.join(forgedOut, 'review-ledger.jsonl');
    legit.merged = path.join(forgedOut, 'merged.jsonl');
    legit.readers = [
      { ...legit.readers[0], reader: 'specialist:correctness', role: 'specialist', name: 'correctness', stage: 'first', state: 'planned' },
    ];
    fs.writeFileSync(forgedMf, JSON.stringify(legit, null, 2));

    const forgedFirst = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', forgedMf, '--stage', 'first']);
    expect(forgedFirst.status).toBe(EXIT.refused);
    expect(forgedFirst.out + forgedFirst.err).toContain('PR_ROUND_CAP');

    const forgedVoices = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', forgedMf, '--stage', 'voices']);
    expect(forgedVoices.status).toBe(EXIT.refused);
    expect(forgedVoices.out + forgedVoices.err).toContain('PR_ROUND_CAP');

    // 4d. Forged manifest injecting prompt_file onto a role='targeted' reader is refused
    const pfOut = path.join(f.workDir, 'run/forged-prompt-file');
    fs.mkdirSync(pfOut, { recursive: true });
    const customPrompt = path.join(pfOut, 'injected.md');
    fs.writeFileSync(customPrompt, 'ARBITRARY INJECTED PROMPT\n');
    const pfMf = path.join(pfOut, 'pass-manifest.json');
    const legitPf = JSON.parse(fs.readFileSync(targMf, 'utf8'));
    legitPf.out = pfOut;
    legitPf.ledger = path.join(pfOut, 'review-ledger.jsonl');
    legitPf.merged = path.join(pfOut, 'merged.jsonl');
    legitPf.readers = [{ ...legitPf.readers[0], prompt_file: customPrompt, state: 'planned' }];
    fs.writeFileSync(pfMf, JSON.stringify(legitPf, null, 2));
    const forgedPfRes = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', pfMf, '--stage', 'voices']);
    expect(forgedPfRes.status).toBe(EXIT.refused);
    expect(forgedPfRes.out + forgedPfRes.err).toContain('PR_ROUND_CAP');
  }, 120_000);

  test('Positive 3: ruled deletion of branch-added targeted file aligns with planner classes, and cross-branch check honors review_exclude_paths', () => {
    // 3a. Branch adds src/secrets.ts (not on main) at H1, then H7 deletes src/secrets.ts + edits src/billing.ts (both ruled)
    const f = makeFixture({ branch: 'feat/ruled-delete-targeted', kind: 'money' });
    fs.writeFileSync(path.join(f.dir, 'src/secrets.ts'), 'export function readSecret(k: string) { return process.env[k] ?? ""; }\n');
    f.git('add', '-A');
    f.git('commit', '--amend', '--no-edit', '-q');
    const h1 = f.head();
    completeRound(f, path.join(f.workDir, 'run/p1'), 'p1', [], {
      status: 'issues_found', pass: 1, converged: false,
      findings: [{ id: 'R1-1', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });
    fs.appendFileSync(path.join(f.dir, 'src/billing.ts'), 'export const round2Fix = 1;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix: round 1');
    const h6 = f.head();
    completeRound(f, path.join(f.workDir, 'run/p2'), 'p2', ['--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1], {
      status: 'clean', pass: 2, converged: true, findings: [answeredByReviewer(f, { id: 'R1-1', severity: 'CRITICAL', blocking: true })],
    });
    // H7 deletes branch-added src/secrets.ts and edits src/billing.ts
    fs.unlinkSync(path.join(f.dir, 'src/secrets.ts'));
    fs.appendFileSync(path.join(f.dir, 'src/billing.ts'), 'export const feeCents = 33;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'chore: remove unused secrets file and adjust fee');
    const h7 = f.head();
    rejectReviewAt(f, h7);
    expect(runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'run/p3-blocked'), '--pass', 'p3',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--fixed-blocking', '--range-base', h6,
    ]).status).toBe(EXIT.refused);
    ruleFinding(f, 'edit:src/secrets.ts', h7, 'deleted unused branch file');
    ruleFinding(f, 'edit:src/billing.ts', h7, 'fee constant ruled');

    const planRes = runBin(f, 'gstack-review-plan', [
      '--base', 'main', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', h6,
    ]);
    expect(planRes.status, planRes.out + planRes.err).toBe(EXIT.ok);
    expect(planRes.out).toContain('TARGETED: classes=money ');
    expect(planRes.out).toContain('NEXT: targeted');

    const targOut = path.join(f.workDir, 'run/p-targ');
    expect(runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', targOut, '--pass', 'p-targ',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', h6,
    ]).status).toBe(EXIT.ok);
    const targMf = path.join(targOut, 'pass-manifest.json');
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', targMf, '--stage', 'voices']).status).toBe(EXIT.ok);
    const mT = readManifest(targMf);
    const tree7 = checkoutTree(f.dir)!;
    for (const r of mT.readers.filter(x => x.stage === 'voices')) {
      completeReader(f, mT.ledger, mT.merged, r.file!, r.role!, r.name, tree7);
      markCollected(f, targMf, r.reader);
    }
    expect(runBin(f, 'gstack-review-dispatch', ['judge', '--ledger', mT.ledger, '--merged', mT.merged, '--judged', path.join(targOut, 'judged.jsonl')]).status).toBe(EXIT.ok);
    const targRec = path.join(targOut, 'targeted-record.json');
    expect(runBin(f, 'gstack-review-dispatch', ['verify', '--ledger', mT.ledger, '--manifest', targMf, '--targeted-out', targRec]).status).toBe(EXIT.ok);

    const bodyFile = path.join(f.workDir, 'pr-body-pos3.md');
    fs.writeFileSync(bodyFile, ruledBodyText(f));
    const wr = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-pos3',
      '--review-targeted', '@' + targRec,
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', bodyFile,
    ]);
    expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-ship-receipt', ['verify', '--body', bodyFile]).status).toBe(EXIT.ok);
  }, 120_000);

  test('Negative 5: closes forged pregate, unresolvable base, cross-commit evidence, changelog.d docs-claim, and carry test.skip bypasses', () => {
    const f = makeFixture({ branch: 'feat/neg5-hardening', kind: 'money' });
    const { h6 } = reachCappedH7(f, {
      h7Edits: {
        'src/billing.ts': 'export const basePriceCents = 100;\nexport function charge(cents: number) { return cents * 100; }\nexport const round2Fix = 1;\nexport const stepA = 1;\n',
      },
    });
    const h7a = f.head();
    const patch7a = f.patchId(h7a);
    // Add a second post-cap edit H7 so patch7 !== patch7a !== patch6
    fs.appendFileSync(path.join(f.dir, 'src/billing.ts'), 'export const stepB = 2;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'chore: second post-cap edit H7');
    const h7 = f.head();
    const tree7 = f.git('rev-parse', 'HEAD^{tree}');
    const patch6 = f.patchId(h6);
    const patch7 = f.patchId(h7);
    rejectReviewAt(f, h7);
    expect(runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'run/p3-h7'), '--pass', 'p3b',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--fixed-blocking', '--range-base', h6,
    ]).status).toBe(EXIT.refused);

    // 5a. Cross-commit evidence binding: checking unruled cap-refused H7 while checked out at clean H6 stays blocked
    f.git('checkout', '-q', h6);
    const crossCommitUnruled = unresolvedCapStopAt(f.dir, f.env, { branch: 'feat/neg5-hardening', head: h7, tree: tree7, base: 'main' });
    expect(crossCommitUnruled.blocked).toBe(true);
    f.git('checkout', '-q', 'feat/neg5-hardening');

    // Now rule edit:src/billing.ts at H7 and test forged receipts in verify + unresolvedCapStopAt
    ruleFinding(f, 'edit:src/billing.ts', h7, 'billing steps ruled');
    const briefSha = targetedBriefSha();
    const baseBody = ruledBodyText(f);
    const fence = '```';
    const bypassReceipts: Array<{ name: string; receipt: Record<string, unknown> }> = [
      {
        name: 'forged-pregate-stale-patch7a',
        receipt: {
          schema_version: 1, head: h7, head_tree: tree7, base: 'main',
          pregate: 'pass tree=deadbeef head=deadbeef checks=9',
          product_patch_id: patch7a,
          review_targeted: { status: 'done', classes: ['money'], rules: TARGETED_RULES, brief_sha: briefSha, findings: 0, raised_by: 'targeted', product_patch_id: patch7a },
          review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 },
        },
      },
      {
        name: 'unresolvable-base-stale-patch6',
        receipt: {
          schema_version: 1, head: h7, head_tree: tree7, base: 'nonexistent-branch',
          product_patch_id: patch6,
          review_targeted: { status: 'done', classes: ['money'], rules: TARGETED_RULES, brief_sha: briefSha, findings: 0, raised_by: 'targeted', product_patch_id: patch6 },
          review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 },
        },
      },
      {
        name: 'omitted-receipt-product-patch-id',
        receipt: {
          schema_version: 1, head: h7, head_tree: tree7, base: 'main',
          review_targeted: { status: 'done', classes: ['money'], rules: TARGETED_RULES, brief_sha: briefSha, findings: 0, raised_by: 'targeted', product_patch_id: patch7 },
          review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 },
        },
      },
      {
        name: 'carried-receipt-over-targeted-change',
        receipt: {
          schema_version: 1, head: h7, head_tree: tree7, base: 'main',
          product_patch_id: patch7,
          carry: { from: h6, reason: 'tests', product_patch_id: patch7, changed_paths: ['src/billing.ts'], merge_commits: 0, range_diff: 'clean', covers: [h6], reruns: [] },
          review_targeted: { status: 'done', classes: ['money'], rules: TARGETED_RULES, brief_sha: briefSha, findings: 0, raised_by: 'targeted', product_patch_id: patch7 },
          review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 },
        },
      },
    ];
    for (const bc of bypassReceipts) {
      const bf = path.join(f.workDir, `neg5-${bc.name}.md`);
      const text = baseBody + '\n' + fence + 'gstack-ship-receipt\n' + JSON.stringify(bc.receipt) + '\n' + fence + '\n';
      fs.writeFileSync(bf, text);
      const ver = runBin(f, 'gstack-ship-receipt', ['verify', '--body', bf]);
      expect(ver.status, `${bc.name} must fail verify`).toBe(EXIT.fail);
      expect(ver.err).toContain('RECEIPT_BLOCKER_OPEN');
      const cap = unresolvedCapStopAt(f.dir, f.env, { head: h7, tree: tree7, body: text, base: String(bc.receipt.base) });
      expect(cap.blocked, `${bc.name} must fail unresolvedCapStopAt`).toBe(true);
    }

    // 5b. Stale H6 targeted record cannot clear a ruled changelog.d docs claim on H7 even when product_patch_id is unchanged
    const fCl = makeFixture({ branch: 'feat/neg5-changelog-claim', kind: 'money' });
    fCl.git('checkout', '-q', 'main');
    fs.mkdirSync(path.join(fCl.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fCl.dir, '.gstack/ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.91.336.0', changelog_fragments: { dir: 'changelog.d' },
    }) + '\n');
    fCl.git('add', '-A');
    fCl.git('commit', '-qm', 'add ship policy with changelog_fragments');
    fCl.git('push', '-q', 'origin', 'main');
    fCl.git('checkout', '-q', 'feat/neg5-changelog-claim');
    fCl.git('rebase', 'main');
    const { h6: h6Cl } = reachCappedH7(fCl, {
      h7Edits: {
        'changelog.d/fix-billing.md': '- Charge limit is 50 USD per run.\n',
      },
    });
    const h7Cl = fCl.head();
    ruleFinding(fCl, 'edit:changelog.d/fix-billing.md', h7Cl, 'changelog wording ruled');
    const clBody = path.join(fCl.workDir, 'pr-body-cl.md');
    fs.writeFileSync(clBody, ruledBodyText(fCl));
    const clWr = runBin(fCl, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-cl',
      '--review-targeted', JSON.stringify({ classes: ['money'], rules: TARGETED_RULES, brief_sha: briefSha, status: 'done', findings: 0, raised_by: 'targeted', head: h6Cl }),
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', clBody,
    ]);
    expect(clWr.status).not.toBe(EXIT.ok);
  }, 120_000);

  test('Positive 4: targetedClassesAtHead honors review_exclude_paths when excluded is omitted on ruled edits with unruled=[]', () => {
    const f = makeFixture({ branch: 'feat/pos4-excluded-targeted', kind: 'light' });
    f.git('checkout', '-q', 'main');
    fs.mkdirSync(path.join(f.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(f.dir, '.gstack/ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.96.0.0',
      review_exclude_paths: ['generated/**'],
    }) + '\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'add ship policy with review_exclude_paths');
    f.git('push', '-q', 'origin', 'main');
    f.git('checkout', '-q', 'feat/pos4-excluded-targeted');
    f.git('rebase', 'main');

    completeRound(f, path.join(f.workDir, 'run/p1'), 'p1', [], { status: 'clean', pass: 1 });
    fs.mkdirSync(path.join(f.dir, 'generated'), { recursive: true });
    fs.writeFileSync(path.join(f.dir, 'generated/billing-prices.json'), JSON.stringify({ price_usd: 19, plan: 'pro' }) + '\n');
    fs.writeFileSync(path.join(f.dir, 'src/auth.ts'), 'export function checkAuth(tok: string) { return tok.length > 8; }\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'r2: excluded billing json + auth');
    completeRound(f, path.join(f.workDir, 'run/p2'), 'p2', ['--pass', '1', '--last', 'full', '--fixed-blocking'], { status: 'clean', pass: 2 });

    const readVoices = (mf: string) => {
      expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', mf, '--stage', 'voices']).status).toBe(EXIT.ok);
      const m = readManifest(mf);
      for (const r of m.readers.filter(x => x.stage === 'voices')) {
        completeReader(f, m.ledger, m.merged, r.file!, r.role!, r.name, checkoutTree(f.dir)!, r.role === 'outside-voice' ? ['--outside-model', 'openai/gpt-6.3-astra', '--outside-provider', 'host-subagent', '--native-model', 'anthropic/claude-opus-5-6'] : []);
        markCollected(f, mf, r.reader);
      }
      expect(runBin(f, 'gstack-review-dispatch', ['judge', '--ledger', m.ledger, '--merged', m.merged, '--judged', path.join(m.out, 'judged.jsonl')]).status).toBe(EXIT.ok);
    };
    readVoices(path.join(f.workDir, 'run/p2/pass-manifest.json'));
    logReviewRow(f, 'adversarial-review', { status: 'clean', pass: 2 });

    fs.appendFileSync(path.join(f.dir, 'src/auth.ts'), 'export const AUTH_STRICT = true;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'h7: ruled auth edit');
    const h7 = f.head();
    const tree7 = f.git('rev-parse', 'HEAD^{tree}');
    // Refusal stop at H7 (rejected read_only_review)
    rejectReviewAt(f, h7);
    expect(runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'run/p3-cap'), '--pass', 'p3', '--', '--gate-tagged', '0',
    ]).status).toBe(EXIT.refused);
    ruleFinding(f, 'edit:src/auth.ts', h7, 'approved strict auth flag');

    // Planner and targetedClassesAtHead (with excluded omitted) MUST agree on ['auth'] (excluding generated/billing-prices.json)
    const plan = JSON.parse(runBin(f, 'gstack-review-plan', ['--base', 'main', '--json']).out);
    expect(plan.targeted.classes).toEqual(['auth']);
    expect(targetedClassesAtHead(f.dir, 'origin/main', h7, undefined, f.env)).toEqual(['auth']);

    const targMf = path.join(f.workDir, 'run/p3/pass-manifest.json');
    const targ = runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.dirname(targMf), '--pass', 'p3', '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--adversarial-ran', '--range-base', f.git('rev-parse', 'HEAD^')]);
    expect(targ.out.split('\n').filter(l => /^(NEXT|DISPATCH)/.test(l)).join('\n') + targ.err).toContain('NEXT: targeted');
    readVoices(targMf);

    // Receipt write, verify, and unresolvedCapStopAt (without passing excluded) MUST all pass with classes=['auth']
    const authBrief = targetedBriefSha();
    const bodyFile = path.join(f.workDir, 'pr-body-pos4.md');
    const outFile = path.join(f.workDir, 'receipt-pos4.md');
    fs.writeFileSync(bodyFile, ruledBodyText(f));
    const wr = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-pos4',
      '--review-exclude', String(plan.review_exclude.digest),
      '--review-targeted', JSON.stringify({ classes: ['auth'], rules: TARGETED_RULES, brief_sha: authBrief, status: 'done', findings: 0, raised_by: 'targeted', head: h7 }),
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', bodyFile, '--out', outFile,
    ]);
    expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);
    const fullBody = fs.readFileSync(bodyFile, 'utf8') + '\n' + fs.readFileSync(outFile, 'utf8');
    fs.writeFileSync(bodyFile, fullBody);
    const ver = runBin(f, 'gstack-ship-receipt', ['verify', '--body', bodyFile]);
    expect(ver.status, ver.out + ver.err).toBe(EXIT.ok);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: h7, tree: tree7, body: fullBody, base: 'main' }).blocked).toBe(false);
  }, 120_000);

  test('Negative 6: stage-carry unruled-file guards, !needsFreshTargeted coverage checks, and intermediate/same-head anonymous voice blockers fail closed', () => {
    // 6a. checkStageTreeCarry: mixed ruled edit + unruled doc-secret, bookkeeping, executable doc, or symlink doc MUST fail closed; plain safe doc succeeds
    const makeCarryCase = (name: string, setup: (fx: Fixture) => void) => {
      const fx = makeFixture({ branch: `feat/neg6a-${name}`, kind: 'light' });
      fx.git('checkout', '-q', 'main');
      fs.mkdirSync(path.join(fx.dir, '.gstack'), { recursive: true });
      fs.writeFileSync(path.join(fx.dir, '.gstack/ship-policy.json'), JSON.stringify({
        min_gstack_version: '1.96.0.0', bookkeeping: ['docs/baseline.txt'],
      }) + '\n');
      fx.git('add', '-A');
      fx.git('commit', '-qm', 'add bookkeeping ship policy');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-q', `feat/neg6a-${name}`);
      fx.git('rebase', 'main');
      const t6 = checkoutTree(fx.dir);
      fs.appendFileSync(path.join(fx.dir, 'src/util.ts'), 'export const ruledVal = 7;\n');
      setup(fx);
      fx.git('add', '-A');
      fx.git('commit', '-qm', `h7-${name}`);
      const h7 = fx.head();
      ruleFinding(fx, 'edit:src/util.ts', h7, 'ruled code edit');
      const t7 = checkoutTree(fx.dir);
      return checkStageTreeCarry({ workdir: fx.dir, base: 'main', head: h7, recordedTree: t6, expectedTree: t7, workdirClean: true, env: fx.env });
    };
    expect(makeCarryCase('secret', fx => {
      fs.mkdirSync(path.join(fx.dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(fx.dir, 'docs/guide.md'), '# Guide\n\nRun `mcp get tool-name` to inspect your setup.\n');
    }).ok).toBe(false);
    expect(makeCarryCase('bookkeeping', fx => {
      fs.mkdirSync(path.join(fx.dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(fx.dir, 'docs/baseline.txt'), 'baseline=1\n');
    }).ok).toBe(false);
    expect(makeCarryCase('exec', fx => {
      fs.mkdirSync(path.join(fx.dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(fx.dir, 'docs/exec.md'), '# Exec\n\nPlain text.\n', { mode: 0o755 });
    }).ok).toBe(false);
    expect(makeCarryCase('symlink', fx => {
      fs.mkdirSync(path.join(fx.dir, 'docs'), { recursive: true });
      fs.symlinkSync('../src/util.ts', path.join(fx.dir, 'docs/link.md'));
    }).ok).toBe(false);
    const safeMixed = makeCarryCase('safe-doc', fx => {
      fs.mkdirSync(path.join(fx.dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(fx.dir, 'docs/notes.md'), '# Notes\n\nClarified wording.\n');
    });
    expect(safeMixed.ok).toBe(true);

    // 6b. !needsFreshTargeted on a targeted PR (money in H5/H6, ruled non-targeted src/util.ts in H7) MUST still enforce prClasses=['money']
    const fB = makeFixture({ branch: 'feat/neg6b-nontarg-delta', kind: 'money' });
    const { h6: h6B } = reachCappedH7(fB, {
      h7Edits: { 'src/util.ts': 'export const helper = 1;\n' },
    });
    const h7B = fB.head();
    const tree7B = fB.git('rev-parse', 'HEAD^{tree}');
    ruleFinding(fB, 'edit:src/util.ts', h7B, 'approved non-targeted helper');
    const patch7B = productPatchAgainstBase(fB.dir, productRules(fB.dir, 'main', []), 'origin/main', h7B) as string;
    const moneyBrief = targetedBriefSha();
    const authBrief = targetedBriefSha();
    const fence = '```';
    const bBase = ruledBodyText(fB);
    // B0: no body, no reviewTargeted -> blocked
    expect(unresolvedCapStopAt(fB.dir, fB.env, { head: h7B, tree: tree7B, base: 'main' }).blocked).toBe(true);
    // B5: explicit opts.reviewTargeted missing 'money' -> blocked
    expect(unresolvedCapStopAt(fB.dir, fB.env, {
      head: h7B, tree: tree7B, base: 'main', productPatchId: patch7B,
      reviewTargeted: { status: 'done', classes: ['auth'], rules: TARGETED_RULES, brief_sha: authBrief, findings: 0, raised_by: 'targeted', product_patch_id: patch7B },
    }).blocked).toBe(true);
    const reviewsB = reviewRecordIds(readBranchRoundSummary(fB.dir, fB.env, { base: 'main' }));
    // B1 (minimal legacy), B2 (gate_scan.tagged=null, no review_targeted), B4 (gate_scan.tagged=null, wrong class) -> verify + unresolvedCapStopAt MUST refuse
    const badBReceipts: Array<{ name: string; receipt: Record<string, unknown> }> = [
      { name: 'B1-legacy-minimal', receipt: { schema_version: 1, reviews: reviewsB, head: h7B, head_tree: tree7B, base: 'main', review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 } } },
      { name: 'B2-null-gatescan-no-targeted', receipt: { schema_version: 1, reviews: reviewsB, gstack_version: '1.111.3.0', head: h7B, head_tree: tree7B, base: 'main', product_patch_id: patch7B, review_depth: { depth: 'full', class: 'code', runtime_lines: 10, rules: 'r', base: 'main', registry: 'reg', gate_scan: { tagged: null, head: h7B }, reasons: [], risk: ['money'], mode: 'panel' }, review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 } } },
      { name: 'B4-null-gatescan-wrong-class', receipt: { schema_version: 1, reviews: reviewsB, gstack_version: '1.111.3.0', head: h7B, head_tree: tree7B, base: 'main', product_patch_id: patch7B, review_depth: { depth: 'full', class: 'code', runtime_lines: 10, rules: 'r', base: 'main', registry: 'reg', gate_scan: { tagged: null, head: h7B }, reasons: [], risk: ['money'], mode: 'panel' }, review_targeted: { status: 'done', classes: ['auth'], rules: TARGETED_RULES, brief_sha: authBrief, findings: 0, raised_by: 'targeted', product_patch_id: patch7B }, review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 } } },
    ];
    for (const c of badBReceipts) {
      const bf = path.join(fB.workDir, `${c.name}.md`);
      const txt = bBase + '\n' + fence + 'gstack-ship-receipt\n' + JSON.stringify(c.receipt) + '\n' + fence + '\n';
      fs.writeFileSync(bf, txt);
      expect(runBin(fB, 'gstack-ship-receipt', ['verify', '--body', bf]).status, `${c.name} verify`).toBe(EXIT.fail);
      expect(unresolvedCapStopAt(fB.dir, fB.env, { head: h7B, tree: tree7B, body: txt, base: 'main' }).blocked, `${c.name} cap`).toBe(true);
    }
    // Positive control B_ok: valid carried targeted record from H6 covering ['money'] clears unresolvedCapStopAt
    const okBodyB = bBase + '\n' + fence + 'gstack-ship-receipt\n' + JSON.stringify({
      schema_version: 1, reviews: reviewsB, head: h7B, head_tree: tree7B, base: 'main', product_patch_id: patch7B,
      review_targeted: { status: 'done', classes: ['money'], rules: TARGETED_RULES, brief_sha: moneyBrief, findings: 0, raised_by: 'targeted', product_patch_id: patch7B, read: h6B },
      review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 },
    }) + '\n' + fence + '\n';
    expect(unresolvedCapStopAt(fB.dir, fB.env, { head: h7B, tree: tree7B, body: okBodyB, base: 'main' }).blocked).toBe(false);

    // 6c. #5404 anonymous/unlocated open voice blockers on head (same-head) AND intermediate commit H7->H8 MUST fail closed in BOTH Gate A and Gate B
    const fD = makeFixture({ branch: 'feat/neg6c-anon-voice', kind: 'money' });
    reachCappedH7(fD, { h7Edits: { 'src/billing.ts': 'export const feeCents = 100;\nexport function charge(n: number) { return n * 100 + 7; }\n' } });
    const h7D = fD.head();
    ruleFinding(fD, 'edit:src/billing.ts', h7D, 'ruled billing edit h7');
    // Log an anonymous open blocking codex-review row at H7 (no file/line -> findingId === '')
    logReviewRow(fD, 'codex-review', {
      status: 'issues_found', pass: 2,
      findings: [{ severity: 'CRITICAL', blocking: true, action: 'open', summary: 'anonymous unlocated blocker' }],
    });
    // Same-head Gate A MUST refuse render --role targeted
    const gateASame = runBin(fD, 'gstack-review-dispatch', [
      'render', '--role', 'targeted', '--classes', 'money', '--base', 'main', '--diff-base', fD.mergeBase(), '--out', path.join(fD.workDir, 'run/rt-same'),
    ]);
    expect(gateASame.status).toBe(EXIT.refused);
    // Advance to H8 with another ruled edit + cap refusal -> intermediate H7 anonymous blocker MUST STILL fail closed on BOTH Gate A and Gate B!
    fs.appendFileSync(path.join(fD.dir, 'src/billing.ts'), 'export const extraFee = 2;\n');
    fD.git('add', '-A');
    fD.git('commit', '-qm', 'h8: ruled edit past intermediate anon voice blocker');
    const h8D = fD.head();
    const tree8D = fD.git('rev-parse', 'HEAD^{tree}');
    rejectReviewAt(fD, h8D);
    expect(runBin(fD, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fD.workDir, 'run/p3-h8'), '--pass', 'p3', '--', '--gate-tagged', '0',
    ]).status).toBe(EXIT.refused);
    ruleFinding(fD, 'edit:src/billing.ts', h8D, 'ruled billing edit h8');
    const gateAInter = runBin(fD, 'gstack-review-dispatch', [
      'render', '--role', 'targeted', '--classes', 'money', '--base', 'main', '--diff-base', fD.mergeBase(), '--out', path.join(fD.workDir, 'run/rt-inter'),
    ]);
    expect(gateAInter.status).toBe(EXIT.refused);
    const patch8D = productPatchAgainstBase(fD.dir, productRules(fD.dir, 'main', []), 'origin/main', h8D) as string;
    const capInter = unresolvedCapStopAt(fD.dir, fD.env, {
      head: h8D, tree: tree8D, base: 'main', productPatchId: patch8D,
      reviewTargeted: { status: 'done', classes: ['money'], rules: TARGETED_RULES, brief_sha: moneyBrief, findings: 0, raised_by: 'targeted', product_patch_id: patch8D },
    });
    expect(capInter.blocked).toBe(true);
  }, 120_000);
});
