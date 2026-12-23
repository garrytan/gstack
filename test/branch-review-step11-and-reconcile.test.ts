/**
 * Regression suite for:
 *  A. Shared Step 9 + Step 11 manifest continuation at round 2 (light-reliability,
 *     code/full with outside-voice, and prior PR history), ensuring Step 11 voices
 *     never self-deadlock on PR_ROUND_CAP after Step 9 finishes cleanly on the exact
 *     same unchanged tree while preserving fail-closed refusal on completed voices,
 *     duplicate voice fan-out, finalized manifests, or tree edits.
 *  B. Post-fix Pass 1 reconciliation via review_binding.start_wtree and pass-id match
 *     so fixing findings before gstack-review-log --finish counts as 1 round (not 2),
 *     without under-counting genuine second fix rounds or unmatched rows.
 *  C. Self-healing replay for already-poisoned ledgers carrying the exact false
 *     cap-refusal stop from Step 11 or post-fix Pass 1 double-counting, with negative
 *     controls proving real recorded refusals stay blocked.
 *
 * Value: protects=lawful round-2 Step 11 completion on shared manifests and exact
 * 1-round attribution when Pass 1 commits fixes before --finish; fails_when=Step 11
 * voices hit PR_ROUND_CAP on a clean round-2 shared manifest, Pass 1 post-fix
 * logging double-counts to 2, completed voices or mutated trees bypass refusal,
 * a round count alone stops a pass, or two real fix rounds collapse below 2; why_new=covers the shared-manifest Step 11
 * boundary and start_wtree post-fix reconciliation seam; seam=lib/branch-review-rounds.ts,
 * lib/branch-review-starts.ts, bin/gstack-review-dispatch, bin/gstack-review-log,
 * bin/gstack-review-plan, bin/gstack-ship-receipt; no_claim=live LLM providers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { checkoutTree } from '../lib/review-brief';
import { readManifest } from '../lib/review-pass';
import { runScriptSync } from '../lib/script-invocation';
import {
  readBranchRoundSummary,
  recordCapRefusal,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { gitArgvIn } from './helpers/scratch-repo';
import { withRecordedReview } from './helpers/recorded-review-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const tmps: string[] = [];

afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Fixture {
  rootTmp: string;
  dir: string;
  stateDir: string;
  workDir: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
}

function makeFixture(opts: { branch?: string; kind?: 'light' | 'full' } = {}): Fixture {
  const branch = opts.branch ?? 'feat/step11-reconcile';
  const kind = opts.kind ?? 'light';
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-s11-rec-'));
  tmps.push(rootTmp);
  const dir = path.join(rootTmp, 'repo');
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const gitConfig = path.join(rootTmp, 'gitconfig');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    gitConfig,
    '[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n',
  );
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GSTACK_STATE_ROOT: stateDir,
    GSTACK_HOME: stateDir,
    GSTACK_STATE_DIR: stateDir,
    HOME: stateDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfig,
  };
  const git = (...args: string[]): string => {
    const r = gitArgvIn(dir, args, 30_000, env);
    if (r.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stdout}\n${r.stderr}`);
    }
    return (r.stdout ?? '').toString().trim();
  };

  git('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  if (kind === 'light') {
    fs.writeFileSync(path.join(dir, 'src/util.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  } else {
    fs.writeFileSync(path.join(dir, 'src/server.ts'), 'export const port = 3000;\n');
  }
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', branch);

  if (kind === 'light') {
    fs.writeFileSync(
      path.join(dir, 'src/util.ts'),
      'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n',
    );
  } else {
    fs.writeFileSync(
      path.join(dir, 'src/server.ts'),
      'import http from "node:http";\nexport const charge_usd = 5;\nexport const srv = http.createServer((_q, res) => res.end("ok"));\n',
    );
  }
  git('add', '-A');
  git('commit', '-qm', 'round1-change');
  return { rootTmp, dir, stateDir, workDir, env, git };
}

function runBin(f: Fixture, name: string, args: string[]) {
  const r = withRecordedReview({ root: String(f.env.GSTACK_STATE_ROOT), env: f.env }, name, args, {}, f.dir, () => runScriptSync(path.join(BIN, name), args, {
    cwd: f.dir,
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
  skill: 'review' | 'adversarial-review',
  opts: {
    status: 'clean' | 'issues_found';
    pass?: number;
    converged?: boolean;
    findings?: Array<{ id: string; severity: string; action: string }>;
    token?: string;
  },
): void {
  const token = opts.token ?? (() => {
    const start = runBin(f, 'gstack-review-log', ['--start', skill]);
    expect(start.status, start.out + start.err).toBe(EXIT.ok);
    return start.out.trim();
  })();
  const commit = f.git('rev-parse', '--short', 'HEAD');
  const payload = JSON.stringify({
    skill,
    via: 'ship',
    ...(skill === 'review' ? { pass: opts.pass ?? 1, review_scope: 'frozen' } : { source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed' }),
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

function completeStep9Only(f: Fixture, out: string, passId: string, planExtraArgs: string[] = []): string {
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
  const judge = runBin(f, 'gstack-review-dispatch', ['judge', '--ledger', m0.ledger, '--merged', m0.merged, '--judged', judged]);
  expect(judge.status, judge.out + judge.err).toBe(EXIT.ok);
  return mfPath;
}

function completeStep11Voices(f: Fixture, mfPath: string, tree: string): { stagesOut: string } {
  const mV = readManifest(mfPath);
  const out = path.dirname(mfPath);
  const voiceReaders = mV.readers.filter(x => x.stage === 'voices');
  expect(voiceReaders.length).toBeGreaterThan(0);
  for (const r of voiceReaders) {
    expect(r.file, `voice reader ${r.reader} rendered file`).toBeTruthy();
    const extra = r.role === 'outside-voice'
      ? ['--model', 'anthropic/claude-opus-5-5', '--native-family', 'google']
      : [];
    completeReader(f, mV.ledger, mV.merged, r.file!, r.role!, r.name, tree, extra);
    markCollected(f, mfPath, r.reader);
  }
  const judged = path.join(out, 'judged.jsonl');
  const judge = runBin(f, 'gstack-review-dispatch', ['judge', '--ledger', mV.ledger, '--merged', mV.merged, '--judged', judged]);
  expect(judge.status, judge.out + judge.err).toBe(EXIT.ok);
  const stagesOut = path.join(out, 'stages-complete.json');
  const ver = runBin(f, 'gstack-review-dispatch', ['verify', '--ledger', mV.ledger, '--manifest', mfPath, '--stages-out', stagesOut]);
  expect(ver.status, ver.out + ver.err).toBe(EXIT.ok);
  expect(ver.out).toContain('REVIEW_STAGES: complete=yes');
  expect(ver.out).toContain('VERIFY: clean');
  return { stagesOut };
}

function writeAndVerifyReceipt(f: Fixture, mfPath: string, stagesOut: string, tree: string, rounds: number, runId: string): void {
  const m = readManifest(mfPath);
  const bodyFile = path.join(f.workDir, `pr-body-${runId}.md`);
  fs.writeFileSync(bodyFile, '## Summary\n\nAutomated regression fixture.\n');
  const wr = runBin(f, 'gstack-ship-receipt', [
    'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', runId,
    '--review-stages', '@' + stagesOut,
    '--review-ledger', m.ledger,
    '--review-manifest', mfPath,
    '--review-loop', JSON.stringify({
      passes: rounds,
      blocking_found: 0,
      deferred: 0,
      rounds,
      review_complete: true,
      review_tree: tree,
    }),
    '--body', bodyFile,
  ]);
  expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);
  expect(wr.err).toContain('SHIP_RECEIPT:');
  const ver = runBin(f, 'gstack-ship-receipt', ['verify', '--body', bodyFile]);
  expect(ver.status, ver.out + ver.err).toBe(EXIT.ok);
}

describe('Step 11 shared-manifest continuation at Round 2/2 & post-fix Pass 1 reconciliation', () => {
  test('Positive A: light-reliability Round 2/2 Step 9 clean -> Step 11 --voices & stage voices succeed on shared manifest and pass receipt write + verify', () => {
    const f = makeFixture({ branch: 'feat/pos-a-light', kind: 'light' });

    // Round 1 completes cleanly (1/2)
    completeStep9Only(f, path.join(f.workDir, 'run/p1'), 'p1');
    logReviewRow(f, 'review', { status: 'clean', pass: 1 });
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(1);

    // Fix commit -> Round 2 (2/2)
    fs.appendFileSync(path.join(f.dir, 'src/util.ts'), 'export const mul = (a: number, b: number) => a * b;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'round2-fix');
    const tree2 = checkoutTree(f.dir)!;

    const p2Out = path.join(f.workDir, 'run/p2');
    const p2Mf = completeStep9Only(f, p2Out, 'p2');
    const mStep9 = readManifest(p2Mf);
    expect(mStep9.readers.some(r => r.reader === 'red-team')).toBe(true);
    expect(mStep9.readers.find(r => r.reader === 'outside-voice')?.state).toBe('planned');
    logReviewRow(f, 'review', { status: 'clean', pass: 2 });
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(2);

    // Step 11 resumes the SAME shared p2 manifest with --voices and renders voices stage
    const s11Pass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(s11Pass.status, s11Pass.out + s11Pass.err).toBe(EXIT.ok);
    expect(s11Pass.out).toContain('resumed');

    const s11Stage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']);
    expect(s11Stage.status, s11Stage.out + s11Stage.err).toBe(EXIT.ok);

    // Mid-flight poll with pass --voices on the same manifest while voices are active also succeeds
    const s11Poll = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(s11Poll.status, s11Poll.out + s11Poll.err).toBe(EXIT.ok);

    const { stagesOut } = completeStep11Voices(f, p2Mf, tree2);
    logReviewRow(f, 'adversarial-review', { status: 'clean' });

    const summary = readBranchRoundSummary(f.dir, f.env)!;
    expect(summary.rounds).toBe(2);
    expect(summary.stops).toEqual([]);
    expect(summary.evidence.valid).toBe(true);
    writeAndVerifyReceipt(f, p2Mf, stagesOut, tree2, 2, 'pos-a');
  }, 90_000);

  test('Positive B: code/full Round 2/2 with red-team and outside-voice completes Step 11 on shared manifest and passes receipt write + verify', () => {
    const f = makeFixture({ branch: 'feat/pos-b-full', kind: 'full' });

    completeStep9Only(f, path.join(f.workDir, 'run/p1'), 'p1');
    logReviewRow(f, 'review', { status: 'clean', pass: 1 });
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(1);

    fs.appendFileSync(path.join(f.dir, 'src/server.ts'), 'export const fee_usd = 2;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'round2-full-fix');
    const tree2 = checkoutTree(f.dir)!;

    const p2Out = path.join(f.workDir, 'run/p2');
    const p2Mf = completeStep9Only(f, p2Out, 'p2');
    const mStep9 = readManifest(p2Mf);
    expect(mStep9.readers.some(r => r.reader === 'red-team')).toBe(true);
    expect(mStep9.readers.some(r => r.reader === 'outside-voice')).toBe(true);
    logReviewRow(f, 'review', { status: 'clean', pass: 2 });
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(2);

    const s11Pass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(s11Pass.status, s11Pass.out + s11Pass.err).toBe(EXIT.ok);

    const s11Stage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']);
    expect(s11Stage.status, s11Stage.out + s11Stage.err).toBe(EXIT.ok);

    const { stagesOut } = completeStep11Voices(f, p2Mf, tree2);
    logReviewRow(f, 'adversarial-review', { status: 'clean' });

    const summary = readBranchRoundSummary(f.dir, f.env)!;
    expect(summary.rounds).toBe(2);
    expect(summary.stops).toEqual([]);
    expect(summary.evidence.valid).toBe(true);
    writeAndVerifyReceipt(f, p2Mf, stagesOut, tree2, 2, 'pos-b');
  }, 90_000);

  test('Positive C: Round 2/2 reached via --prior-rounds 1 --prior-full 1 allows Step 11 on the shared p1 manifest and passes receipt write + verify', () => {
    const f = makeFixture({ branch: 'feat/pos-c-prior', kind: 'light' });
    const tree1 = checkoutTree(f.dir)!;

    const p1Out = path.join(f.workDir, 'run/p1');
    const p1Mf = completeStep9Only(f, p1Out, 'p1', ['--prior-rounds', '1', '--prior-full', '1']);
    logReviewRow(f, 'review', { status: 'clean', pass: 1 });
    const mid = readBranchRoundSummary(f.dir, f.env)!;
    expect(mid.records).toHaveLength(1);
    expect(mid.rounds).toBe(2);

    const s11Pass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--voices', '--',
      '--prior-rounds', '1', '--prior-full', '1', '--gate-tagged', '0',
    ]);
    expect(s11Pass.status, s11Pass.out + s11Pass.err).toBe(EXIT.ok);

    const s11Stage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p1Mf, '--stage', 'voices']);
    expect(s11Stage.status, s11Stage.out + s11Stage.err).toBe(EXIT.ok);

    const { stagesOut } = completeStep11Voices(f, p1Mf, tree1);
    logReviewRow(f, 'adversarial-review', { status: 'clean' });

    const final = readBranchRoundSummary(f.dir, f.env)!;
    expect(final.rounds).toBe(2);
    expect(final.stops).toEqual([]);
    writeAndVerifyReceipt(f, p1Mf, stagesOut, tree1, 2, 'pos-c');
  }, 90_000);

  test('Combined Golden Path (Bug B + Bug A): Pass 1 fixes commit before --finish -> rounds=1/2 -> Round 2 Step 9 clean -> Step 11 succeeds -> receipt write + verify pass', () => {
    const f = makeFixture({ branch: 'feat/golden-combined', kind: 'light' });
    const head1 = f.git('rev-parse', 'HEAD');
    const tree1 = checkoutTree(f.dir)!;

    // Pass 1 dispatches with run-prefixed pass ID on T_start, then captures --start token on T_start
    const p1Out = path.join(f.workDir, 'run/p1');
    completeStep9Only(f, p1Out, 'ship-run-p1');
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(1);
    const start1 = runBin(f, 'gstack-review-log', ['--start', 'review']);
    expect(start1.status, start1.out + start1.err).toBe(EXIT.ok);
    const token1 = start1.out.trim();

    // Fix commit lands BEFORE gstack-review-log --finish (moving HEAD/tree T_start -> T_end)
    fs.appendFileSync(path.join(f.dir, 'src/util.ts'), 'export const div = (a: number, b: number) => b === 0 ? 0 : a / b;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'pass1-fix-before-finish');
    const tree2 = checkoutTree(f.dir)!;
    expect(tree2).not.toBe(tree1);

    logReviewRow(f, 'review', {
      token: token1,
      status: 'issues_found',
      pass: 1,
      converged: false,
      findings: [{ id: 'F1', severity: 'blocking', action: 'fixed' }],
    });

    // Bug B invariant: still 1/2 (NOT double-counted as 2/2) and ZERO clean credit on T_end
    const afterP1 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterP1.rounds).toBe(1);
    expect(afterP1.records).toHaveLength(1);
    expect(afterP1.evidence.valid).toBe(false);

    // gstack-review-plan plans Pass 2 instead of refusing PR_ROUND_CAP
    const plan2 = runBin(f, 'gstack-review-plan', [
      '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', head1, '--gate-tagged', '0',
    ]);
    expect(plan2.status, plan2.out + plan2.err).toBe(EXIT.ok);
    expect(plan2.out).not.toContain('PR_ROUND_CAP');
    expect(plan2.out).toContain('NEXT: full');

    // Pass 2 dispatches with run-prefixed pass ID on T_end -> rounds=2/2
    const p2Out = path.join(f.workDir, 'run/p2');
    const p2Mf = completeStep9Only(f, p2Out, 'ship-run-p2');
    logReviewRow(f, 'review', { status: 'clean', pass: 2 });

    const afterP2Step9 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterP2Step9.rounds).toBe(2);
    expect(afterP2Step9.records).toHaveLength(2);

    // Bug A invariant: Step 11 continues cleanly on shared p2 manifest at 2/2
    const s11Pass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'ship-run-p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(s11Pass.status, s11Pass.out + s11Pass.err).toBe(EXIT.ok);

    const s11Stage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']);
    expect(s11Stage.status, s11Stage.out + s11Stage.err).toBe(EXIT.ok);

    const { stagesOut } = completeStep11Voices(f, p2Mf, tree2);
    logReviewRow(f, 'adversarial-review', { status: 'clean' });

    const final = readBranchRoundSummary(f.dir, f.env)!;
    expect(final.rounds).toBe(2);
    expect(final.stops).toEqual([]);
    expect(final.evidence.valid).toBe(true);
    writeAndVerifyReceipt(f, p2Mf, stagesOut, tree2, 2, 'golden');
  }, 90_000);

  test('Negative 1: once Step 11 starts on p2, duplicate voice fan-out and re-running finished p2 voices refuse (exit 3) before mutation, and a fresh voices pass after completion dispatches nothing', () => {
    const f = makeFixture({ branch: 'feat/neg1-voices-done', kind: 'light' });

    completeStep9Only(f, path.join(f.workDir, 'run/p1'), 'p1');
    logReviewRow(f, 'review', { status: 'clean', pass: 1 });

    fs.appendFileSync(path.join(f.dir, 'src/util.ts'), 'export const sq = (x: number) => x * x;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'round2-neg1');
    const tree2 = checkoutTree(f.dir)!;

    const p2Out = path.join(f.workDir, 'run/p2');
    const p2Mf = completeStep9Only(f, p2Out, 'p2');
    logReviewRow(f, 'review', { status: 'clean', pass: 2 });

    // Start Step 11 voices on p2
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']).status).toBe(EXIT.ok);

    // Duplicate voice fan-out in a different --out while p2 already started voices MUST refuse PR_ROUND_CAP
    const dupOut = path.join(f.workDir, 'run/p2-voices-dup');
    const dup = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', dupOut, '--pass', 'p2v-dup', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(dup.status).toBe(EXIT.refused);
    expect(dup.out + dup.err).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(dupOut)).toBe(false);

    // Complete Step 11 voices (collected + verified) BEFORE logging adversarial-review
    completeStep11Voices(f, p2Mf, tree2);

    // Even before adversarial-review is logged, all manifest voices are collected -> no pending voices -> refuses PR_ROUND_CAP
    const afterCollected = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(afterCollected.status).toBe(EXIT.refused);
    expect(afterCollected.out + afterCollected.err).toContain('PR_ROUND_CAP');

    // Log adversarial-review clean -> both pass --voices and stage --stage voices refuse PR_ROUND_CAP before mutating manifest/ledger
    logReviewRow(f, 'adversarial-review', { status: 'clean' });
    const m = readManifest(p2Mf);
    const ledgerBefore = fs.readFileSync(m.ledger, 'utf8');
    const mfBefore = fs.readFileSync(p2Mf, 'utf8');

    const postPass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(postPass.status).toBe(EXIT.refused);
    expect(postPass.out + postPass.err).toContain('PR_ROUND_CAP');

    const postStage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']);
    expect(postStage.status).toBe(EXIT.refused);
    expect(postStage.out + postStage.err).toContain('PR_ROUND_CAP');

    const freshVoicesOut = path.join(f.workDir, 'run/p2-voices-fresh');
    const postFresh = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', freshVoicesOut, '--pass', 'p2v2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(postFresh.status, postFresh.out + postFresh.err).toBe(EXIT.ok);
    expect(postFresh.out + postFresh.err).not.toContain('PR_ROUND_CAP');
    expect(postFresh.out).toContain('next=done dispatches=0');
    expect(fs.existsSync(freshVoicesOut)).toBe(false);

    expect(fs.readFileSync(m.ledger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(p2Mf, 'utf8')).toBe(mfBefore);
  }, 90_000);

  test('Negative 2: Pass 3 on an already reviewed head, non-voices pass on finalized p2, and non-voices stage on finalized p2 refuse (exit 3)', () => {
    const f = makeFixture({ branch: 'feat/neg2-pass3', kind: 'full' });

    completeStep9Only(f, path.join(f.workDir, 'run/p1'), 'p1');
    logReviewRow(f, 'review', { status: 'clean', pass: 1 });

    fs.appendFileSync(path.join(f.dir, 'src/server.ts'), 'export const tax_usd = 1;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'round2-neg2');

    const p2Out = path.join(f.workDir, 'run/p2');
    const p2Mf = completeStep9Only(f, p2Out, 'p2');
    logReviewRow(f, 'review', { status: 'clean', pass: 2 });
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(2);

    // Pass 3 -> refused
    const p3Out = path.join(f.workDir, 'run/p3');
    const p3 = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p3Out, '--pass', 'p3', '--', '--gate-tagged', '0',
    ]);
    expect(p3.status).toBe(EXIT.refused);
    expect(p3.out + p3.err).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(p3Out)).toBe(false);

    // Re-invoking pass on p2 WITHOUT --voices -> refused
    const p2NoVoices = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0',
    ]);
    expect(p2NoVoices.status).toBe(EXIT.refused);
    expect(p2NoVoices.out + p2NoVoices.err).toContain('PR_ROUND_CAP');

    // Re-invoking non-voices stage (red-team) on finalized p2 -> refused
    const rtAgain = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'red-team']);
    expect(rtAgain.status).toBe(EXIT.refused);
    expect(rtAgain.out + rtAgain.err).toContain('PR_ROUND_CAP');
  }, 90_000);

  test('Negative 4: dirty tree or committed code edit after Step 9 refuses Step 11 fail-closed (exit 3), while a copied manifest on the reviewed tree continues', () => {
    const f = makeFixture({ branch: 'feat/neg4-stale', kind: 'light' });

    completeStep9Only(f, path.join(f.workDir, 'run/p1'), 'p1');
    logReviewRow(f, 'review', { status: 'clean', pass: 1 });

    fs.appendFileSync(path.join(f.dir, 'src/util.ts'), 'export const inc = (x: number) => x + 1;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'round2-neg4');

    const p2Out = path.join(f.workDir, 'run/p2');
    const p2Mf = completeStep9Only(f, p2Out, 'p2');
    logReviewRow(f, 'review', { status: 'clean', pass: 2 });

    // 4a. Copied manifest on the exact reviewed head and tree -> admitted on BOTH pass --voices and stage --stage voices
    const copyOut = path.join(f.workDir, 'run/p2-copy');
    fs.cpSync(p2Out, copyOut, { recursive: true });
    const copyMf = path.join(copyOut, 'pass-manifest.json');
    const copyObj = JSON.parse(fs.readFileSync(copyMf, 'utf8'));
    copyObj.out = copyOut;
    copyObj.ledger = path.join(copyOut, 'review-ledger.jsonl');
    copyObj.merged = path.join(copyOut, 'merged.jsonl');
    for (const r of copyObj.readers) {
      if (typeof r.file === 'string') r.file = r.file.replace(p2Out, copyOut);
    }
    fs.writeFileSync(copyMf, JSON.stringify(copyObj, null, 2) + '\n');
    fs.writeFileSync(copyObj.ledger, fs.readFileSync(copyObj.ledger, 'utf8').replaceAll(p2Out, copyOut));

    const copyPass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', copyOut, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(copyPass.status, copyPass.out + copyPass.err).toBe(EXIT.ok);

    const copyStage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', copyMf, '--stage', 'voices']);
    expect(copyStage.status, copyStage.out + copyStage.err).toBe(EXIT.ok);
    expect(copyStage.out).toContain('STAGE: voices rendered=1');
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(2);

    // 4b. Uncommitted tracked edit (dirty tree) -> refused with zero mutation
    const m2 = readManifest(p2Mf);
    const ledgerBefore = fs.readFileSync(m2.ledger, 'utf8');
    const mfBefore = fs.readFileSync(p2Mf, 'utf8');
    fs.appendFileSync(path.join(f.dir, 'src/util.ts'), 'export const dirty = true;\n');

    const dirtyPass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(dirtyPass.status).toBe(EXIT.refused);
    expect(dirtyPass.out + dirtyPass.err).toContain('PR_ROUND_CAP');

    const dirtyStage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']);
    expect(dirtyStage.status).toBe(EXIT.refused);
    expect(dirtyStage.out + dirtyStage.err).toContain('PR_ROUND_CAP');
    expect(fs.readFileSync(m2.ledger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(p2Mf, 'utf8')).toBe(mfBefore);

    // 4c. Committed code edit (H3/T3) -> refused with zero mutation
    f.git('add', '-A');
    f.git('commit', '-qm', 'round3-mutated-tree');

    const stalePass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(stalePass.status).toBe(EXIT.refused);
    expect(stalePass.out + stalePass.err).toContain('PR_ROUND_CAP');

    const staleStage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']);
    expect(staleStage.status).toBe(EXIT.refused);
    expect(staleStage.out + staleStage.err).toContain('PR_ROUND_CAP');
    expect(fs.readFileSync(m2.ledger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(p2Mf, 'utf8')).toBe(mfBefore);
  }, 90_000);

  test('Bug B negative controls: two genuine fix rounds stay counted as 2 and unmatched start_wtree, wrong pass number, or standalone rows never collapse', () => {
    // 1. Two genuine fix rounds -> rounds MUST be 2, and Pass 3 dispatches as round 3
    const f1 = makeFixture({ branch: 'feat/bugb-two-fixes', kind: 'light' });
    completeStep9Only(f1, path.join(f1.workDir, 'run/p1'), 'run-a-p1');
    const start1 = runBin(f1, 'gstack-review-log', ['--start', 'review']);
    expect(start1.status).toBe(EXIT.ok);
    fs.appendFileSync(path.join(f1.dir, 'src/util.ts'), 'export const f1 = 1;\n');
    f1.git('add', '-A');
    f1.git('commit', '-qm', 'fix-1');
    logReviewRow(f1, 'review', {
      token: start1.out.trim(),
      status: 'issues_found',
      pass: 1,
      converged: false,
      findings: [{ id: 'B1', severity: 'blocking', action: 'fixed' }],
    });
    expect(readBranchRoundSummary(f1.dir, f1.env)?.rounds).toBe(1);

    completeStep9Only(f1, path.join(f1.workDir, 'run/p2'), 'run-a-p2');
    const start2 = runBin(f1, 'gstack-review-log', ['--start', 'review']);
    expect(start2.status).toBe(EXIT.ok);
    fs.appendFileSync(path.join(f1.dir, 'src/util.ts'), 'export const f2 = 2;\n');
    f1.git('add', '-A');
    f1.git('commit', '-qm', 'fix-2');
    logReviewRow(f1, 'review', {
      token: start2.out.trim(),
      status: 'issues_found',
      pass: 2,
      converged: false,
      findings: [{ id: 'B2', severity: 'blocking', action: 'fixed' }],
    });

    expect(readBranchRoundSummary(f1.dir, f1.env)?.rounds).toBe(2);
    const p3 = runBin(f1, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f1.workDir, 'run/p3'), '--pass', 'run-a-p3', '--', '--gate-tagged', '0',
    ]);
    expect(p3.status, p3.out + p3.err).toBe(EXIT.ok);
    expect(p3.out + p3.err).not.toContain('PR_ROUND_CAP');
    expect(readBranchRoundSummary(f1.dir, f1.env)?.rounds).toBe(3);

    // 2. Unmatched start_wtree -> counts as its own round (rounds === 2)
    const f2 = makeFixture({ branch: 'feat/bugb-bad-start', kind: 'light' });
    completeStep9Only(f2, path.join(f2.workDir, 'run/p1'), 'p1');
    fs.appendFileSync(path.join(f2.dir, 'src/util.ts'), 'export const x1 = 1;\n');
    f2.git('add', '-A');
    f2.git('commit', '-qm', 'after-p1');
    // Start token captured on T2 (NOT T1!), then commit T3 before --finish
    const sWrong = runBin(f2, 'gstack-review-log', ['--start', 'review']);
    expect(sWrong.status).toBe(EXIT.ok);
    fs.appendFileSync(path.join(f2.dir, 'src/util.ts'), 'export const x2 = 2;\n');
    f2.git('add', '-A');
    f2.git('commit', '-qm', 'after-wrong-start');
    logReviewRow(f2, 'review', {
      token: sWrong.out.trim(),
      status: 'issues_found',
      pass: 1,
      converged: false,
      findings: [{ id: 'W1', severity: 'blocking', action: 'fixed' }],
    });
    expect(readBranchRoundSummary(f2.dir, f2.env)?.rounds).toBe(2);

    // 3. Matching start_wtree but WRONG pass number (dispatched p1, logged pass: 2) -> stays separate (rounds === 2)
    const f3 = makeFixture({ branch: 'feat/bugb-wrong-pass', kind: 'light' });
    completeStep9Only(f3, path.join(f3.workDir, 'run/p1'), 'p1');
    const s3 = runBin(f3, 'gstack-review-log', ['--start', 'review']);
    expect(s3.status).toBe(EXIT.ok);
    fs.appendFileSync(path.join(f3.dir, 'src/util.ts'), 'export const y1 = 1;\n');
    f3.git('add', '-A');
    f3.git('commit', '-qm', 'after-p1-wrong-pass');
    logReviewRow(f3, 'review', {
      token: s3.out.trim(),
      status: 'issues_found',
      pass: 2,
      converged: false,
      findings: [{ id: 'P2', severity: 'blocking', action: 'fixed' }],
    });
    expect(readBranchRoundSummary(f3.dir, f3.env)?.rounds).toBe(2);

    // 4. Standalone review-log row with no dispatch -> counts 1 round (never erased)
    const f4 = makeFixture({ branch: 'feat/bugb-standalone', kind: 'light' });
    logReviewRow(f4, 'review', { status: 'clean', pass: 1 });
    expect(readBranchRoundSummary(f4.dir, f4.env)?.rounds).toBe(1);
  }, 120_000);

  test('Poisoned ledger self-healing: both Step 11 false cap-refusal and Pass 1 double-count false cap-refusal recover cleanly while a real recorded refusal stays blocked', () => {
    // Case 1: Poisoned Step 11 ledger (clean Step 9 on p2, voices never started, false cap-refusal with empty blockers)
    const f1 = makeFixture({ branch: 'feat/poison-step11', kind: 'light' });
    completeStep9Only(f1, path.join(f1.workDir, 'run/p1'), 'p1');
    logReviewRow(f1, 'review', { status: 'clean', pass: 1 });

    fs.appendFileSync(path.join(f1.dir, 'src/util.ts'), 'export const heal1 = 1;\n');
    f1.git('add', '-A');
    f1.git('commit', '-qm', 'r2-poison1');
    const head2 = f1.git('rev-parse', 'HEAD');
    const tree2 = checkoutTree(f1.dir)!;

    const p2Out = path.join(f1.workDir, 'run/p2');
    const p2Mf = completeStep9Only(f1, p2Out, 'p2');
    logReviewRow(f1, 'review', { status: 'clean', pass: 2 });

    // Inject the exact pre-fix false cap-refusal record into the durable branch ledger
    recordCapRefusal(f1.dir, f1.env, {
      reason: `manifest ${p2Mf} already finalized round p2 and branch feat/poison-step11 is at the 2-round cap (2/2)`,
    });
    const rawLedger1 = JSON.parse(fs.readFileSync(readBranchRoundSummary(f1.dir, f1.env)!.file, 'utf8'));
    expect(rawLedger1.stops.some((s: any) => s.source === 'cap-refusal' && s.head === head2)).toBe(true);

    // Self-heals: Step 11 pass --voices + stage voices + completion + receipt write & verify ALL succeed without manual ledger edits
    const s11Pass = runBin(f1, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(s11Pass.status, s11Pass.out + s11Pass.err).toBe(EXIT.ok);
    expect(runBin(f1, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']).status).toBe(EXIT.ok);
    const { stagesOut: stages1 } = completeStep11Voices(f1, p2Mf, tree2);
    logReviewRow(f1, 'adversarial-review', { status: 'clean' });
    expect(unresolvedCapStopAt(f1.dir, f1.env, { head: head2 }).blocked).toBe(false);
    writeAndVerifyReceipt(f1, p2Mf, stages1, tree2, 2, 'heal-step11');

    // After healing & completing Step 11, the reviewed head needs no Pass 3, so nothing dispatches
    const p3Done = runBin(f1, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f1.workDir, 'run/p3'), '--pass', 'p3', '--', '--gate-tagged', '0',
    ]);
    expect(p3Done.status, p3Done.out + p3Done.err).toBe(EXIT.ok);
    expect(p3Done.out).toContain('next=done dispatches=0');
    expect(readBranchRoundSummary(f1.dir, f1.env)?.rounds).toBe(2);

    // Case 2: Poisoned Pass 1 double-count ledger (Pass 1 post-fix row + false cap-refusal at H2/T_end)
    const f2 = makeFixture({ branch: 'feat/poison-pass1', kind: 'light' });
    completeStep9Only(f2, path.join(f2.workDir, 'run/p1'), 'run-p1');
    const start1 = runBin(f2, 'gstack-review-log', ['--start', 'review']);
    expect(start1.status).toBe(EXIT.ok);
    fs.appendFileSync(path.join(f2.dir, 'src/util.ts'), 'export const heal2 = 2;\n');
    f2.git('add', '-A');
    f2.git('commit', '-qm', 'r1-fix-poison2');
    const head2b = f2.git('rev-parse', 'HEAD');
    const tree2b = checkoutTree(f2.dir)!;
    logReviewRow(f2, 'review', {
      token: start1.out.trim(),
      status: 'issues_found',
      pass: 1,
      converged: false,
      findings: [{ id: 'H1', severity: 'blocking', action: 'fixed' }],
    });
    // Inject the exact false cap-refusal record written when Pass 1 double-counted to 2/2
    recordCapRefusal(f2.dir, f2.env, {
      reason: 'branch feat/poison-pass1 reached the 2-round review cap (2/2)',
    });

    // Self-heals: reconciled count is 1/2 (< 2), Pass 2 dispatches cleanly on H2/T_end, Step 11 succeeds, receipt passes!
    expect(readBranchRoundSummary(f2.dir, f2.env)?.rounds).toBe(1);
    const p2bOut = path.join(f2.workDir, 'run/p2');
    const p2bMf = completeStep9Only(f2, p2bOut, 'run-p2');
    logReviewRow(f2, 'review', { status: 'clean', pass: 2 });
    expect(runBin(f2, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2bOut, '--pass', 'run-p2', '--voices', '--', '--gate-tagged', '0',
    ]).status).toBe(EXIT.ok);
    expect(runBin(f2, 'gstack-review-dispatch', ['stage', '--manifest', p2bMf, '--stage', 'voices']).status).toBe(EXIT.ok);
    const { stagesOut: stages2 } = completeStep11Voices(f2, p2bMf, tree2b);
    logReviewRow(f2, 'adversarial-review', { status: 'clean' });
    expect(unresolvedCapStopAt(f2.dir, f2.env, { head: head2b }).blocked).toBe(false);
    writeAndVerifyReceipt(f2, p2bMf, stages2, tree2b, 2, 'heal-pass1');

    // Negative control: a real refusal (rejected review) on an unreviewed H3/T3 MUST stay blocked (zero bypass!)
    fs.appendFileSync(path.join(f2.dir, 'src/util.ts'), 'export const unreviewed = 3;\n');
    f2.git('add', '-A');
    f2.git('commit', '-qm', 'unreviewed-h3');
    const head3 = f2.git('rev-parse', 'HEAD');
    expect(runBin(f2, 'gstack-approvals', [
      'add', '--ask', `Review ${head3} again`, '--scope', `read_only_review ${head3}`,
      '--words', 'No further review of this head', '--by', 'Project Captain', '--outcome', 'rejected',
    ]).status).toBe(EXIT.ok);
    const realRefusal = runBin(f2, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f2.workDir, 'run/p3-real'), '--pass', 'p3', '--', '--gate-tagged', '0',
    ]);
    expect(realRefusal.status).toBe(EXIT.refused);
    expect(realRefusal.out + realRefusal.err).toContain('PR_ROUND_CAP');
    expect(realRefusal.out + realRefusal.err).toContain('Captain rejected read_only_review');
    expect(unresolvedCapStopAt(f2.dir, f2.env, { head: head3 }).blocked).toBe(true);
  }, 120_000);

  test('Negative 5 (money/fan-out bounds): quarantined shared voices and same-head sibling manifests refuse duplicate Step 11 fan-out with PR_ROUND_CAP', () => {
    // 5a. Attempt-1 quarantined voices (with #2 still planned) and attempt-2 FETCH_RERUN_SPENT (all quarantined)
    // must block any fresh --voices pass in a new --out directory at 2/2.
    const f1 = makeFixture({ branch: 'feat/neg5-quarantined-voices', kind: 'light' });
    completeStep9Only(f1, path.join(f1.workDir, 'run/p1'), 'p1');
    logReviewRow(f1, 'review', { status: 'clean', pass: 1 });

    fs.appendFileSync(path.join(f1.dir, 'src/util.ts'), 'export const qv = 1;\n');
    f1.git('add', '-A');
    f1.git('commit', '-qm', 'r2-quarantine');

    const p2Out = path.join(f1.workDir, 'run/p2');
    const p2Mf = completeStep9Only(f1, p2Out, 'p2');
    logReviewRow(f1, 'review', { status: 'clean', pass: 2 });
    expect(runBin(f1, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']).status).toBe(EXIT.ok);

    // Simulate attempt-1 quarantine (reader #1 quarantined, reader #2 appended as planned, sweeps.voices populated)
    const mfAttempt1 = JSON.parse(fs.readFileSync(p2Mf, 'utf8'));
    const v1 = mfAttempt1.readers.find((r: any) => r.stage === 'voices');
    v1.quarantined = { at: new Date().toISOString(), reason: 'FETCH_VIOLATION', attempt: 1 };
    mfAttempt1.readers.push({
      reader: `${v1.reader}#2`,
      role: v1.role,
      stage: 'voices',
      state: 'planned',
      brief_profile: v1.brief_profile,
    });
    mfAttempt1.sweeps = {
      ...(mfAttempt1.sweeps ?? {}),
      voices: { start: { at: new Date().toISOString() }, end: { at: new Date().toISOString() }, history: [{ attempt: 1, quarantined: true }] },
    };
    fs.writeFileSync(p2Mf, JSON.stringify(mfAttempt1, null, 2) + '\n');

    const freshOut1 = path.join(f1.workDir, 'run/p2-voices-bypass-1');
    const bypass1 = runBin(f1, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', freshOut1, '--pass', 'p2v-bypass1', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(bypass1.status).toBe(EXIT.refused);
    expect(bypass1.out + bypass1.err).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(freshOut1)).toBe(false);

    // Simulate attempt-2 FETCH_RERUN_SPENT (all voice readers quarantined)
    const mfSpent = JSON.parse(fs.readFileSync(p2Mf, 'utf8'));
    for (const r of mfSpent.readers) {
      if (r.stage === 'voices') r.quarantined = { at: new Date().toISOString(), reason: 'FETCH_RERUN_SPENT', attempt: 2 };
    }
    fs.writeFileSync(p2Mf, JSON.stringify(mfSpent, null, 2) + '\n');

    const freshOut2 = path.join(f1.workDir, 'run/p2-voices-bypass-2');
    const bypass2 = runBin(f1, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', freshOut2, '--pass', 'p2v-bypass2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(bypass2.status).toBe(EXIT.refused);
    expect(bypass2.out + bypass2.err).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(freshOut2)).toBe(false);

    // Original p2 manifest itself also refuses once all voice readers are quarantined
    const p2Spent = runBin(f1, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']);
    expect(p2Spent.status).toBe(EXIT.refused);
    expect(p2Spent.out + p2Spent.err).toContain('PR_ROUND_CAP');

    // 5b. Two finalized shared Step 9 manifests on the SAME unchanged (head, tree):
    // once p2 starts Step 11 voices, p1 must refuse stage voices & pass --voices with PR_ROUND_CAP.
    const f2 = makeFixture({ branch: 'feat/neg5-same-tree-siblings', kind: 'light' });
    const p1Out = path.join(f2.workDir, 'run/p1');
    const p1Mf = completeStep9Only(f2, p1Out, 'p1');
    logReviewRow(f2, 'review', { status: 'clean', pass: 1 });

    const p2bOut = path.join(f2.workDir, 'run/p2');
    const p2bMf = completeStep9Only(f2, p2bOut, 'p2');
    logReviewRow(f2, 'review', { status: 'clean', pass: 2 });
    expect(readBranchRoundSummary(f2.dir, f2.env)?.rounds).toBe(2);

    // p2 starts Step 11 voices on this (head, tree)
    expect(runBin(f2, 'gstack-review-dispatch', ['stage', '--manifest', p2bMf, '--stage', 'voices']).status).toBe(EXIT.ok);

    // Sibling p1 manifest on the exact same (head, tree) must refuse duplicate Step 11 voice fan-out
    const sibStage = runBin(f2, 'gstack-review-dispatch', ['stage', '--manifest', p1Mf, '--stage', 'voices']);
    expect(sibStage.status).toBe(EXIT.refused);
    expect(sibStage.out + sibStage.err).toContain('PR_ROUND_CAP');

    const sibPass = runBin(f2, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(sibPass.status).toBe(EXIT.refused);
    expect(sibPass.out + sibPass.err).toContain('PR_ROUND_CAP');
  }, 90_000);
});
