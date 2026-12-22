/**
 * Deterministic CLI regressions for:
 *  1. Open/draft PR Pass 2 hydration: external PR-body discovery must never feed local
 *     current-run rounds (or the active run's own in-flight started stub up to --pass)
 *     back into gstack-review-plan --pass N as --prior-rounds, while preserving exact
 *     external prior-PR history for fresh checkouts and zero under-counting.
 *  2. Historical zero-blocker cap-refusal stop recovery: a stale source='cap-refusal'
 *     stop recorded only for a round count never blocks, allowing pass, render, stage, targeted, Step 11 --voices,
 *     and receipt write/verify to complete without manual ledger edits while keeping
 *     blocker-bearing and scope-drift cap-refusal stops strictly fail-closed.
 *
 * Value: protects=Pass 2 on open/draft PRs with live PR hydration and automatic recovery
 * from historical zero-blocker cap-refusal stops; fails_when=open-PR Pass 2 self-amplifies
 * its round count, fresh-holder external PR history drops below real rounds, combined
 * external+local rounds under-count, or real cap-refusal stops bypass fail-closed
 * gates; why_new=exercises live gh PR hydration across Pass 1 -> Pass 2 and full stale vs
 * active cap-refusal transitions across every dispatch and receipt command;
 * seam=lib/pr-review-history.ts, lib/branch-review-starts.ts, lib/branch-review-rounds.ts,
 * bin/gstack-ship-receipt, bin/gstack-review-dispatch, bin/gstack-review-plan;
 * no_claim=live GitHub API or LLM providers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { isSupersededCapRefusal } from '../lib/branch-review-starts';
import { prExternalPriorRounds } from '../lib/pr-review-history';
import { checkoutTree } from '../lib/review-brief';
import { readManifest } from '../lib/review-pass';
import { runScriptSync } from '../lib/script-invocation';
import { changeRunRecord } from '../lib/ship-run-record';
import {
  readBranchRoundSummary,
  recordCapRefusal,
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
  wireOpenPr: (prNum: string, initialBody: string) => {
    bodyFile: string;
    setBody: (next: string) => void;
    ghEnv: Record<string, string>;
  };
}

/** Records scope drift on the newest /ship review row: a stop that holds at any round count. */
function markScopeDrift(f: { dir: string; env: Record<string, string> }): void {
  const log = readBranchRoundSummary(f.dir, f.env)!.review_log;
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  rows.findLast(r => r.skill === 'review' && r.via === 'ship')!.scope_drift_detected = true;
  fs.writeFileSync(log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

function makeFixture(opts: { branch?: string; kind?: 'light' | 'money' | 'gate' } = {}): Fixture {
  const branch = opts.branch ?? 'feat/open-pr-pass2';
  const kind = opts.kind ?? 'light';
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-openpr-cap-'));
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
  if (kind === 'light') {
    fs.writeFileSync(path.join(dir, 'src/util.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  } else if (kind === 'gate') {
    fs.mkdirSync(path.join(dir, 'src/auth'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/auth/login.ts'), 'export const sessionTtl = 3600;\n');
  } else {
    fs.writeFileSync(path.join(dir, 'src/billing.ts'), 'export const basePriceCents = 100;\n');
  }
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('push', '-q', '-u', 'origin', 'main');
  git('checkout', '-qb', branch);

  if (kind === 'light') {
    fs.writeFileSync(
      path.join(dir, 'src/util.ts'),
      'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n',
    );
  } else if (kind === 'gate') {
    fs.writeFileSync(
      path.join(dir, 'src/auth/login.ts'),
      'export const sessionTtl = 3600;\nexport function verifySession(tok: string) { return tok.length > 0; }\n',
    );
  } else {
    fs.writeFileSync(
      path.join(dir, 'src/billing.ts'),
      'export const basePriceCents = 100;\nexport function charge(cents: number) { return cents * 100; }\n',
    );
  }
  git('add', '-A');
  git('commit', '-qm', 'round1-change');

  const wireOpenPr = (prNum: string, initialBody: string) => {
    const ghUrl = 'https://github.com/example/open-pr-cap.git';
    git('config', `url.${bare}.insteadOf`, ghUrl);
    git('config', 'remote.origin.url', ghUrl);
    const bodyFile = path.join(workDir, `pr-${prNum}-body.md`);
    const prJson = path.join(workDir, `pr-${prNum}.json`);
    const setBody = (next: string) => {
      fs.writeFileSync(bodyFile, next);
      fs.writeFileSync(prJson, JSON.stringify({ body: next }));
    };
    setBody(initialBody);
    const ghDir = path.join(workDir, `fake-gh-${prNum}`);
    fs.mkdirSync(ghDir, { recursive: true });
    fs.writeFileSync(
      path.join(ghDir, 'gh'),
      `#!/bin/sh
case "$*" in
  *"pr list"*) echo ${prNum} ;;
  *"pr view"*) cat '${prJson}' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    const ghEnv: Record<string, string> = {
      ...env,
      PATH: `${ghDir}${path.delimiter}${env.PATH ?? ''}`,
    };
    return { bodyFile, setBody, ghEnv };
  };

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
    wireOpenPr,
  };
}

function runBin(f: Fixture, name: string, args: string[], customEnv?: Record<string, string>) {
  const r = withRecordedReview({ root: String((customEnv ?? f.env).GSTACK_STATE_ROOT), env: (customEnv ?? f.env) }, name, args, {}, f.dir, () => runScriptSync(path.join(BIN, name), args, {
    cwd: f.dir,
    env: customEnv ?? f.env,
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
  customEnv?: Record<string, string>,
): void {
  const sent = runBin(f, 'gstack-review-dispatch', [
    'sent', '--ledger', ledger, '--role', role, ...(name ? ['--name', name] : []), '--sent', briefFile,
  ], customEnv);
  expect(sent.status, sent.out + sent.err).toBe(EXIT.ok);
  const outFile = path.join(path.dirname(ledger), `out-${role}-${name ?? 'default'}.txt`);
  fs.writeFileSync(outFile, cleanReplyFor(role, tree));
  const collect = runBin(f, 'gstack-review-dispatch', [
    'collect', '--ledger', ledger, '--role', role, ...(name ? ['--name', name] : []),
    '--output', outFile, '--merged', merged, ...extraCollectArgs,
  ], customEnv);
  expect(collect.status, collect.out + collect.err).toBe(EXIT.ok);
}

function markCollected(f: Fixture, mfPath: string, reader: string, customEnv?: Record<string, string>): void {
  expect(runBin(f, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', reader, '--state', 'intent'], customEnv).status).toBe(EXIT.ok);
  expect(runBin(f, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', reader, '--state', 'created', '--path', '2'], customEnv).status).toBe(EXIT.ok);
  expect(runBin(f, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', reader, '--state', 'collected'], customEnv).status).toBe(EXIT.ok);
}

function logReviewRow(
  f: Fixture,
  skill: 'review' | 'adversarial-review',
  opts: {
    status: 'clean' | 'issues_found';
    pass?: number;
    converged?: boolean;
    findings?: Array<{ id?: string; fingerprint?: string; severity: string; action?: string; blocking?: boolean }>;
    token?: string;
    timestamp?: string;
  },
  customEnv?: Record<string, string>,
): void {
  const token = opts.token ?? (() => {
    const start = runBin(f, 'gstack-review-log', ['--start', skill], customEnv);
    expect(start.status, start.out + start.err).toBe(EXIT.ok);
    return start.out.trim();
  })();
  const commit = f.git('rev-parse', '--short', 'HEAD');
  const payload = JSON.stringify({
    skill,
    via: 'ship',
    ...(skill === 'review' ? { pass: opts.pass ?? 1, review_scope: 'frozen' } : {}),
    status: opts.status,
    completed: true,
    converged: opts.converged ?? (opts.status === 'clean'),
    commit,
    timestamp: opts.timestamp ?? new Date().toISOString(),
    ...(opts.findings ? { findings: opts.findings } : {}),
  });
  const fin = runBin(f, 'gstack-review-log', ['--finish', token, payload], customEnv);
  expect(fin.status, fin.out + fin.err).toBe(EXIT.ok);
}

function completeStep9Only(
  f: Fixture,
  out: string,
  passId: string,
  planExtraArgs: string[] = [],
  customEnv?: Record<string, string>,
): string {
  const res = runBin(f, 'gstack-review-dispatch', [
    'pass', '--base', 'main', '--out', out, '--pass', passId, '--', '--gate-tagged', '0', ...planExtraArgs,
  ], customEnv);
  expect(res.status, res.out + res.err).toBe(EXIT.ok);
  const mfPath = path.join(out, 'pass-manifest.json');
  const tree = checkoutTree(f.dir)!;
  const m0 = readManifest(mfPath);
  for (const r of m0.readers.filter(x => x.stage === 'first' || x.stage === 'specialists')) {
    completeReader(f, m0.ledger, m0.merged, r.file!, r.role!, r.name, tree, [], customEnv);
    markCollected(f, mfPath, r.reader, customEnv);
  }
  if (m0.readers.some(x => x.stage === 'red-team')) {
    const rtStage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team'], customEnv);
    expect(rtStage.status, rtStage.out + rtStage.err).toBe(EXIT.ok);
    const m1 = readManifest(mfPath);
    for (const r of m1.readers.filter(x => x.stage === 'red-team')) {
      completeReader(f, m1.ledger, m1.merged, r.file!, r.role!, r.name, tree, [], customEnv);
      markCollected(f, mfPath, r.reader, customEnv);
    }
  }
  const judged = path.join(out, 'judged.jsonl');
  const judge = runBin(f, 'gstack-review-dispatch', ['judge', '--ledger', m0.ledger, '--merged', m0.merged, '--judged', judged], customEnv);
  expect(judge.status, judge.out + judge.err).toBe(EXIT.ok);
  return mfPath;
}

function completeStep11Voices(f: Fixture, mfPath: string, tree: string, customEnv?: Record<string, string>): { stagesOut: string; targetedOut?: string } {
  const mV = readManifest(mfPath);
  const out = path.dirname(mfPath);
  const voiceReaders = mV.readers.filter(x => x.stage === 'voices');
  expect(voiceReaders.length).toBeGreaterThan(0);
  for (const r of voiceReaders) {
    expect(r.file, `voice reader ${r.reader} rendered file`).toBeTruthy();
    const extra = r.role === 'outside-voice'
      ? ['--outside-model', 'anthropic/claude-opus-5-5', '--outside-provider', 'anthropic', '--native-model', 'google/gemini-4-neon']
      : [];
    completeReader(f, mV.ledger, mV.merged, r.file!, r.role!, r.name, tree, extra, customEnv);
    markCollected(f, mfPath, r.reader, customEnv);
  }
  const judged = path.join(out, 'judged.jsonl');
  const judge = runBin(f, 'gstack-review-dispatch', ['judge', '--ledger', mV.ledger, '--merged', mV.merged, '--judged', judged], customEnv);
  expect(judge.status, judge.out + judge.err).toBe(EXIT.ok);
  const stagesOut = path.join(out, 'stages-complete.json');
  const hasTargeted = mV.readers.some(r => r.role === 'targeted');
  const targetedOut = hasTargeted ? path.join(out, 'targeted-record.json') : undefined;
  const verArgs = ['verify', '--ledger', mV.ledger, '--manifest', mfPath, '--stages-out', stagesOut];
  if (targetedOut) verArgs.push('--targeted-out', targetedOut);
  const ver = runBin(f, 'gstack-review-dispatch', verArgs, customEnv);
  expect(ver.status, ver.out + ver.err).toBe(EXIT.ok);
  expect(ver.out).toContain('REVIEW_STAGES: complete=yes');
  expect(ver.out).toContain('VERIFY: clean');
  return { stagesOut, targetedOut };
}

function writeAndVerifyReceipt(
  f: Fixture,
  mfPath: string,
  stagesOut: string,
  tree: string,
  passes: number,
  runId: string,
  customEnv?: Record<string, string>,
  targetedOut?: string,
): string {
  const m = readManifest(mfPath);
  const bodyFile = path.join(f.workDir, `receipt-body-${runId}.md`);
  fs.writeFileSync(bodyFile, '## Summary\n\nAutomated open-PR pass-2 regression fixture.\n');
  const wrArgs = [
    'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', runId,
    '--review-stages', '@' + stagesOut,
    '--review-ledger', m.ledger,
    '--review-manifest', mfPath,
    '--review-loop', JSON.stringify({
      passes,
      blocking_found: 0,
      deferred: 0,
      rounds: passes,
      review_complete: true,
      review_tree: tree,
    }),
    '--body', bodyFile,
  ];
  if (targetedOut) wrArgs.push('--review-targeted', '@' + targetedOut);
  const wr = runBin(f, 'gstack-ship-receipt', wrArgs, customEnv);
  expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);
  expect(wr.err).toContain('SHIP_RECEIPT:');
  const ver = runBin(f, 'gstack-ship-receipt', ['verify', '--body', bodyFile], customEnv);
  expect(ver.status, ver.out + ver.err).toBe(EXIT.ok);
  return bodyFile;
}

const priorReceiptBody = (head: string, run: string, rounds = 1, passes = rounds) =>
  '## Summary\n\nPrior review run.\n\n```gstack-ship-receipt\n'
  + JSON.stringify({ schema_version: 1, head, run, review_loop: { passes, blocking_found: 0, deferred: 0, rounds } })
  + '\n```\n';

describe.skipIf(process.platform === 'win32')('open-PR Pass 2 hydration and stale cap-refusal recovery', () => {
  test('Positive 1: open/draft PR (rawH=0 and active started stub) completes Pass 1 -> fix -> Pass 2 -> Step 11 -> receipt without self-amplification', () => {
    // 1a. Open/draft PR with 0 prior receipts on PR body
    const f = makeFixture({ branch: 'feat/pos1-open-draft', kind: 'light' });
    const pr = f.wireOpenPr('37', '## Summary\n\nDraft PR with no prior receipts.\n');

    // Pass 1 runs with live open-PR hydration, finds a blocking issue, fixes it, and commits H2
    const h1 = f.head();
    completeStep9Only(f, path.join(f.workDir, 'run/p1'), 'run1-p1', [], pr.ghEnv);
    const start1 = runBin(f, 'gstack-review-log', ['--start', 'review'], pr.ghEnv);
    expect(start1.status, start1.out + start1.err).toBe(EXIT.ok);
    fs.appendFileSync(path.join(f.dir, 'src/util.ts'), 'export const mul = (a: number, b: number) => a * b;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix: address pass 1 finding');
    const h2 = f.head();
    const tree2 = checkoutTree(f.dir)!;
    logReviewRow(f, 'review', {
      token: start1.out.trim(),
      status: 'issues_found',
      pass: 1,
      converged: false,
      findings: [{ id: 'F1', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    }, pr.ghEnv);
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(1);

    // Pass 2 dispatches WITH live open-PR gh hydration and --pass 1 --last full --fixed-blocking --range-base H1
    const p2Out = path.join(f.workDir, 'run/p2');
    const p2Mf = completeStep9Only(
      f,
      p2Out,
      'run1-p2',
      ['--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1],
      pr.ghEnv,
    );
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(2);
    logReviewRow(f, 'review', { status: 'clean', pass: 2, findings: [answeredByReviewer(f, { id: 'F1', severity: 'CRITICAL', blocking: true })] }, pr.ghEnv);

    // Step 11 --voices + stage voices + receipt write & verify all succeed cleanly at 2/2
    const s11Pass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'run1-p2', '--voices', '--', '--gate-tagged', '0',
    ], pr.ghEnv);
    expect(s11Pass.status, s11Pass.out + s11Pass.err).toBe(EXIT.ok);
    const s11Stage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices'], pr.ghEnv);
    expect(s11Stage.status, s11Stage.out + s11Stage.err).toBe(EXIT.ok);
    const { stagesOut } = completeStep11Voices(f, p2Mf, tree2, pr.ghEnv);
    logReviewRow(f, 'adversarial-review', { status: 'clean' }, pr.ghEnv);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: h2 }).blocked).toBe(false);
    writeAndVerifyReceipt(f, p2Mf, stagesOut, tree2, 2, 'pos1-open-draft', pr.ghEnv);

    // 1b. Same open PR where active run ALSO wrote its own started stub (rounds=1) after Pass 1
    const fStub = makeFixture({ branch: 'feat/pos1-active-stub', kind: 'light' });
    const prStub = fStub.wireOpenPr('38', '## Summary\n\nOpen PR with active started stub.\n');
    const leaseDir = path.join(fStub.workDir, 'leases');
    const preEnv = { ...prStub.ghEnv, GSTACK_LEASE_DIR: leaseDir };
    expect(runBin(fStub, 'gstack-ship-preflight', ['--base', 'main', '--run', 'active-run-1'], preEnv).status).toBe(EXIT.ok);
    const h1s = fStub.head();
    completeStep9Only(fStub, path.join(fStub.workDir, 'run/p1'), 'p1', [], prStub.ghEnv);
    logReviewRow(fStub, 'review', {
      status: 'issues_found',
      pass: 1,
      converged: false,
      findings: [{ id: 'S1', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    }, prStub.ghEnv);
    // Write active run's started stub to the PR body file and sync gh stub
    const stubRes = runBin(fStub, 'gstack-ship-receipt', [
      'stub', '--body', prStub.bodyFile, '--run', 'active-run-1',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 1, deferred: 0, rounds: 1 }),
    ], prStub.ghEnv);
    expect(stubRes.status, stubRes.out + stubRes.err).toBe(EXIT.ok);
    prStub.setBody(fs.readFileSync(prStub.bodyFile, 'utf8'));

    fs.appendFileSync(path.join(fStub.dir, 'src/util.ts'), 'export const div = (a: number, b: number) => a / b;\n');
    fStub.git('add', '-A');
    fStub.git('commit', '-qm', 'fix: after active stub');
    const p2StubOut = path.join(fStub.workDir, 'run/p2');
    const p2Stub = runBin(fStub, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2StubOut, '--pass', 'p2',
      '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1s,
    ], prStub.ghEnv);
    expect(p2Stub.status, p2Stub.out + p2Stub.err).toBe(EXIT.ok);
    expect(readBranchRoundSummary(fStub.dir, fStub.env)?.rounds).toBe(2);
  }, 120_000);

  test('Positive 2: poisoned ledger with stale PR_ROUND_CAP stop at H2/T2 recovers across pass, render, stage, targeted, Step 11 --voices, and receipt write/verify with zero manual edits', () => {
    const f = makeFixture({ branch: 'feat/pos2-stale-cap', kind: 'money' });
    const h1 = f.head();
    completeStep9Only(f, path.join(f.workDir, 'run/p1'), 'run-p1');
    logReviewRow(f, 'review', {
      status: 'issues_found',
      pass: 1,
      converged: false,
      findings: [{ id: 'M1', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });

    // Fix commit H2/T2
    fs.appendFileSync(path.join(f.dir, 'src/billing.ts'), 'export const feeCents = 25;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix: round 1 billing fix');
    const h2 = f.head();
    const tree2Sha = f.git('rev-parse', 'HEAD^{tree}');
    const tree2 = checkoutTree(f.dir)!;

    // Poison ledger with historical false PR_ROUND_CAP stop at H2/T2 (unresolved_blockers: [])
    recordCapRefusal(f.dir, f.env, { reason: 'PR_ROUND_CAP' });
    const poisonedBefore = readBranchRoundSummary(f.dir, f.env)!;
    expect(poisonedBefore.rounds).toBe(1);
    const staleStop = poisonedBefore.stops.find(s => s.source === 'cap-refusal' && s.head === h2 && s.tree === tree2Sha);
    expect(staleStop).toBeDefined();
    expect(staleStop!.unresolved_blockers).toEqual([]);

    // Pass 2 dispatches cleanly at H2/T2 with started_at >= stop.at, advancing rounds to 2/2
    const p2Out = path.join(f.workDir, 'run/p2');
    const p2Res = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'run-p2',
      '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1,
    ]);
    expect(p2Res.status, p2Res.out + p2Res.err).toBe(EXIT.ok);
    const afterP2Start = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterP2Start.rounds).toBe(2);
    const r2 = afterP2Start.records.find(r => r.head === h2 && r.tree === tree2Sha && r.source === 'dispatch');
    expect(r2).toBeDefined();
    expect(Date.parse(r2!.started_at)).toBeGreaterThan(Date.parse(staleStop!.at));

    // In-progress render (specialist inside admitted p2Out) AND render --role targeted BOTH succeed at 2/2!
    const rendInProg = runBin(f, 'gstack-review-dispatch', [
      'render', '--role', 'specialist', '--name', 'security',
      '--base', 'main', '--diff-base', f.mergeBase(), '--out', p2Out,
      '--ledger', path.join(p2Out, 'standalone-render-ledger.jsonl'),
    ]);
    expect(rendInProg.status, rendInProg.out + rendInProg.err).toBe(EXIT.ok);
    const rendTargeted = runBin(f, 'gstack-review-dispatch', [
      'render', '--role', 'targeted', '--classes', 'money',
      '--base', 'main', '--diff-base', f.mergeBase(), '--out', path.join(f.workDir, 'run/targeted-render'),
    ]);
    expect(rendTargeted.status, rendTargeted.out + rendTargeted.err).toBe(EXIT.ok);

    // Finish Step 9 stages (including stage red-team) and log clean Pass 2
    const p2Mf = path.join(p2Out, 'pass-manifest.json');
    const m0 = readManifest(p2Mf);
    for (const r of m0.readers.filter(x => x.stage === 'first' || x.stage === 'specialists')) {
      completeReader(f, m0.ledger, m0.merged, r.file!, r.role!, r.name, tree2);
      markCollected(f, p2Mf, r.reader);
    }
    if (m0.readers.some(x => x.stage === 'red-team')) {
      const stRt = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'red-team']);
      expect(stRt.status, stRt.out + stRt.err).toBe(EXIT.ok);
      const m1 = readManifest(p2Mf);
      for (const r of m1.readers.filter(x => x.stage === 'red-team')) {
        completeReader(f, m1.ledger, m1.merged, r.file!, r.role!, r.name, tree2);
        markCollected(f, p2Mf, r.reader);
      }
    }
    expect(runBin(f, 'gstack-review-dispatch', ['judge', '--ledger', m0.ledger, '--merged', m0.merged, '--judged', path.join(p2Out, 'judged.jsonl')]).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { status: 'clean', pass: 2, findings: [answeredByReviewer(f, { id: 'M1', severity: 'CRITICAL', blocking: true })] });

    // Step 11 --voices AND stage voices succeed on the shared manifest
    const s11Pass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'run-p2', '--voices', '--', '--gate-tagged', '0',
    ]);
    expect(s11Pass.status, s11Pass.out + s11Pass.err).toBe(EXIT.ok);
    const s11Stage = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']);
    expect(s11Stage.status, s11Stage.out + s11Stage.err).toBe(EXIT.ok);
    const { stagesOut, targetedOut } = completeStep11Voices(f, p2Mf, tree2);
    expect(targetedOut).toBeDefined();
    logReviewRow(f, 'adversarial-review', { status: 'clean' });

    // Receipt write & verify succeed with ZERO manual ledger edits
    expect(unresolvedCapStopAt(f.dir, f.env, { head: h2 }).blocked).toBe(false);
    writeAndVerifyReceipt(f, p2Mf, stagesOut, tree2, 2, 'pos2-stale-cap', undefined, targetedOut);

    // Also verify separate --voices out dir recovery (gate class -> NEXT: voices) when poisoned before Pass 2
    const fSep = makeFixture({ branch: 'feat/pos2-separate-voices', kind: 'gate' });
    const h1s = fSep.head();
    completeStep9Only(fSep, path.join(fSep.workDir, 'run/p1'), 'p1');
    logReviewRow(fSep, 'review', { status: 'issues_found', pass: 1, converged: false, findings: [{ id: 'V1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    fs.appendFileSync(path.join(fSep.dir, 'src/auth/login.ts'), 'export const maxAge = 7200;\n');
    fSep.git('add', '-A');
    fSep.git('commit', '-qm', 'fix: sep voices');
    recordCapRefusal(fSep.dir, fSep.env, { reason: 'PR_ROUND_CAP' });
    completeStep9Only(fSep, path.join(fSep.workDir, 'run/p2'), 'p2', ['--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1s]);
    logReviewRow(fSep, 'review', { status: 'clean', pass: 2 });
    const sepVoicesOut = path.join(fSep.workDir, 'run/p2-voices');
    const sepVoices = runBin(fSep, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', sepVoicesOut, '--pass', 'p2-voices', '--voices',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full',
    ]);
    expect(sepVoices.status, sepVoices.out + sepVoices.err).toBe(EXIT.ok);
    const sepStage = runBin(fSep, 'gstack-review-dispatch', ['stage', '--manifest', path.join(sepVoicesOut, 'pass-manifest.json'), '--stage', 'voices']);
    expect(sepStage.status, 'sepVoices=' + sepVoices.out + '\nsepStage=' + sepStage.out + sepStage.err).toBe(EXIT.ok);
  }, 120_000);

  test('Positive 3: fresh-holder external PR history (rawH: rounds=1, full=1) is preserved and cmdHistory standalone/pr-only contracts hold', () => {
    const f = makeFixture({ branch: 'feat/pos3-fresh-holder', kind: 'light' });
    const pr = f.wireOpenPr('41', priorReceiptBody('a'.repeat(40), 'prior-worker-run-1', 1, 1));
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(0);

    // cmdHistory emits --prior-rounds 1 --prior-full 1 on fresh checkout
    const hist = runBin(f, 'gstack-ship-receipt', ['history', '--pr', '41', '--base', 'main'], pr.ghEnv);
    expect(hist.status, hist.out + hist.err).toBe(EXIT.ok);
    expect(hist.out).toContain('PR_REVIEW_FLAGS: --prior-rounds 1 --prior-full 1');
    expect(hist.out).toContain('PR_REVIEW_ROUTE: full');

    // Pass 1 on fresh checkout hydrates external PR history and runs as Round 2 (even with --prior-rounds omitted)
    const p1Out = path.join(f.workDir, 'run/p1');
    const p1Mf = completeStep9Only(f, p1Out, 'p1', [], pr.ghEnv);
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(2);
    logReviewRow(f, 'review', { status: 'clean', pass: 1 }, pr.ghEnv);

    // Step 11 --voices completes cleanly after two rounds
    const s11 = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--voices', '--', '--gate-tagged', '0',
    ], pr.ghEnv);
    expect(s11.status, s11.out + s11.err).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p1Mf, '--stage', 'voices'], pr.ghEnv).status).toBe(EXIT.ok);
    completeStep11Voices(f, p1Mf, checkoutTree(f.dir)!, pr.ghEnv);
    logReviewRow(f, 'adversarial-review', { status: 'clean' }, pr.ghEnv);

    // A further pass on a new commit dispatches and counts on top of the external and local rounds
    fs.appendFileSync(path.join(f.dir, 'src/util.ts'), 'export const extra = 1;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'extra edit after round 2');
    const p2Admitted = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'run/p2'), '--pass', 'p2', '--', '--gate-tagged', '0',
    ], pr.ghEnv);
    expect(p2Admitted.status, p2Admitted.out + p2Admitted.err).toBe(EXIT.ok);
    expect(p2Admitted.out + p2Admitted.err).not.toContain('PR_ROUND_CAP');
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(3);

    // Standalone cmdHistory without --pr-only preserves local branch ledger rounds (e.g. pre-PR local round on empty PR body),
    // while --pr-only reports pure PR-body counts only.
    const fLocal = makeFixture({ branch: 'feat/pos3-local-history', kind: 'light' });
    const prEmpty = fLocal.wireOpenPr('42', '## Summary\n\nEmpty PR body.\n');
    completeStep9Only(fLocal, path.join(fLocal.workDir, 'run/p1'), 'p1', [], prEmpty.ghEnv);
    logReviewRow(fLocal, 'review', { status: 'clean', pass: 1 }, prEmpty.ghEnv);
    const histDefault = runBin(fLocal, 'gstack-ship-receipt', ['history', '--pr', '42', '--base', 'main'], prEmpty.ghEnv);
    expect(histDefault.status, histDefault.out + histDefault.err).toBe(EXIT.ok);
    expect(histDefault.out).toContain('PR_REVIEW_FLAGS: --prior-rounds 1 --prior-full 1');
    const histPrOnly = runBin(fLocal, 'gstack-ship-receipt', ['history', '--pr', '42', '--base', 'main', '--pr-only'], prEmpty.ghEnv);
    expect(histPrOnly.status, histPrOnly.out + histPrOnly.err).toBe(EXIT.ok);
    expect(histPrOnly.out).toContain('PR_REVIEW_FLAGS: --prior-rounds 0 --prior-full 0');
  }, 120_000);

  test('Negative 1: zero under-counting when open PR has rawH=1 and local run spent passedInRun=1 (including with active stub and excess stub)', () => {
    // 1a. Local Pass 1 ran before PR history existed (records=1, extR=0); then open PR has rawH=1 from prior run
    const f = makeFixture({ branch: 'feat/neg1-no-undercount', kind: 'light' });
    const h1 = f.head();
    completeStep9Only(f, path.join(f.workDir, 'run/p1'), 'p1');
    logReviewRow(f, 'review', {
      status: 'issues_found',
      pass: 1,
      converged: false,
      findings: [{ id: 'N1', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });
    fs.appendFileSync(path.join(f.dir, 'src/util.ts'), 'export const neg1 = 1;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'fix: round 1');

    // Now wire open PR whose body holds 1 prior external round (rawH: rounds=1, full=1)
    const pr = f.wireOpenPr('51', priorReceiptBody('b'.repeat(40), 'other-worker-run', 1, 1));
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(1);

    // Attempting Pass 2 (--pass 1 --last full, omitting --prior-rounds) MUST count both earlier rounds and record itself as the third
    const p2Out = path.join(f.workDir, 'run/p2-third');
    const p2 = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2',
      '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1,
    ], pr.ghEnv);
    expect(p2.status, p2.out + p2.err).toBe(EXIT.ok);
    expect(p2.out + p2.err).not.toContain('PR_ROUND_CAP');
    expect(fs.existsSync(path.join(p2Out, 'pass-manifest.json'))).toBe(true);
    // Durable ledger MUST now reflect 3, and a subsequent bare call whose gh lookup fails stays refused
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(3);
    const failingGh = path.join(f.rootTmp, 'gh-failing');
    fs.mkdirSync(failingGh);
    fs.writeFileSync(path.join(failingGh, 'gh'), '#!/bin/sh\necho "gh: lookup failed" >&2\nexit 1\n', { mode: 0o755 });
    const bareAfter = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'run/p2-bare'), '--pass', 'p2-bare', '--', '--gate-tagged', '0',
    ], { ...f.env, PATH: failingGh + path.delimiter + (f.env.PATH ?? '') });
    expect(bareAfter.status).toBe(EXIT.refused);
    expect(bareAfter.out + bareAfter.err).toContain('PR_HISTORY_UNAVAILABLE');
    expect(readBranchRoundSummary(f.dir, f.env)?.rounds).toBe(3);

    // 1b. Prior receipt (rounds=1) + active run's started stub (rounds=1) + passedInRun=1 MUST count both rounds before this one
    const f2 = makeFixture({ branch: 'feat/neg1-prior-plus-stub', kind: 'light' });
    const leaseDir2 = path.join(f2.workDir, 'leases');
    const pr2 = f2.wireOpenPr('52', '## Summary\n\nInitial.\n');
    expect(runBin(f2, 'gstack-ship-preflight', ['--base', 'main', '--run', 'run-cur'], { ...pr2.ghEnv, GSTACK_LEASE_DIR: leaseDir2 }).status).toBe(EXIT.ok);
    const h1b = f2.head();
    completeStep9Only(f2, path.join(f2.workDir, 'run/p1'), 'p1', [], pr2.ghEnv);
    logReviewRow(f2, 'review', { status: 'issues_found', pass: 1, converged: false, findings: [{ id: 'N2', severity: 'CRITICAL', action: 'fixed', blocking: true }] }, pr2.ghEnv);
    // PR body gains prior run-0 receipt (rounds=1) AND run-cur's started stub (rounds=1)
    pr2.setBody(priorReceiptBody('c'.repeat(40), 'run-0', 1, 1));
    expect(runBin(f2, 'gstack-ship-receipt', [
      'stub', '--body', pr2.bodyFile, '--run', 'run-cur',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 1, deferred: 0, rounds: 1 }),
    ], pr2.ghEnv).status).toBe(EXIT.ok);
    pr2.setBody(fs.readFileSync(pr2.bodyFile, 'utf8'));
    fs.appendFileSync(path.join(f2.dir, 'src/util.ts'), 'export const neg1b = 2;\n');
    f2.git('add', '-A');
    f2.git('commit', '-qm', 'fix: round 1b');
    const p2b = runBin(f2, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f2.workDir, 'run/p2b'), '--pass', 'p2b',
      '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1b,
    ], pr2.ghEnv);
    expect(p2b.status, p2b.out + p2b.err).toBe(EXIT.ok);
    expect(p2b.out + p2b.err).not.toContain('PR_ROUND_CAP');
    expect(readBranchRoundSummary(f2.dir, f2.env)?.rounds).toBe(3);

    // 1c. Excess active started stub (rounds=2) when caller under-reports --pass 1 MUST count both stub rounds before this one
    const f3 = makeFixture({ branch: 'feat/neg1-excess-stub', kind: 'light' });
    const leaseDir3 = path.join(f3.workDir, 'leases');
    const pr3 = f3.wireOpenPr('53', '## Summary\n\nExcess stub.\n');
    expect(runBin(f3, 'gstack-ship-preflight', ['--base', 'main', '--run', 'run-excess'], { ...pr3.ghEnv, GSTACK_LEASE_DIR: leaseDir3 }).status).toBe(EXIT.ok);
    const h1c = f3.head();
    completeStep9Only(f3, path.join(f3.workDir, 'run/p1'), 'p1', [], pr3.ghEnv);
    logReviewRow(f3, 'review', { status: 'issues_found', pass: 1, converged: false, findings: [{ id: 'N3', severity: 'CRITICAL', action: 'fixed', blocking: true }] }, pr3.ghEnv);
    expect(runBin(f3, 'gstack-ship-receipt', [
      'stub', '--body', pr3.bodyFile, '--run', 'run-excess',
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, rounds: 2 }),
    ], pr3.ghEnv).status).toBe(EXIT.ok);
    pr3.setBody(fs.readFileSync(pr3.bodyFile, 'utf8'));
    fs.appendFileSync(path.join(f3.dir, 'src/util.ts'), 'export const neg1c = 3;\n');
    f3.git('add', '-A');
    f3.git('commit', '-qm', 'fix: round 1c');
    const p2c = runBin(f3, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f3.workDir, 'run/p2c'), '--pass', 'p2c',
      '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1c,
    ], pr3.ghEnv);
    expect(p2c.status, p2c.out + p2c.err).toBe(EXIT.ok);
    expect(p2c.out + p2c.err).not.toContain('PR_ROUND_CAP');
    expect(readBranchRoundSummary(f3.dir, f3.env)?.rounds).toBe(3);
  }, 120_000);

  test('Negative 2: real cap-refusal stops (with unresolved_blockers > 0 OR recorded scope drift) stay strictly fail-closed across pass, render, stage, targeted, --voices, and receipt write', () => {
    // 2a. Cap-refusal stop with unresolved_blockers.length > 0 at H2/T2
    const fBlock = makeFixture({ branch: 'feat/neg2-blockers', kind: 'money' });
    completeStep9Only(fBlock, path.join(fBlock.workDir, 'run/p1'), 'p1');
    logReviewRow(fBlock, 'review', { status: 'clean', pass: 1 });

    fs.appendFileSync(path.join(fBlock.dir, 'src/billing.ts'), 'export const surchargeCents = 50;\n');
    fBlock.git('add', '-A');
    fBlock.git('commit', '-qm', 'round2-with-blocker');
    const h2a = fBlock.head();
    const tree2a = fBlock.git('rev-parse', 'HEAD^{tree}');
    const p2aOut = path.join(fBlock.workDir, 'run/p2');
    const p2aMf = completeStep9Only(fBlock, p2aOut, 'p2');
    logReviewRow(fBlock, 'review', {
      status: 'issues_found',
      pass: 2,
      converged: false,
      findings: [{ fingerprint: 'src/billing.ts:3:money', severity: 'CRITICAL', action: 'open', blocking: true }],
    });
    // Trigger real cap refusal -> writes source='cap-refusal' with unresolved_blockers=['src/billing.ts:3:money']
    const refP3a = runBin(fBlock, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fBlock.workDir, 'run/p3'), '--pass', 'p3', '--', '--gate-tagged', '0',
    ]);
    expect(refP3a.status).toBe(EXIT.refused);
    expect(refP3a.out + refP3a.err).toContain('PR_ROUND_CAP');
    const stopA = readBranchRoundSummary(fBlock.dir, fBlock.env)!.stops.at(-1)!;
    expect(stopA.source).toBe('cap-refusal');
    expect(stopA.unresolved_blockers).toContain('src/billing.ts:3:money');

    // Every downstream path MUST refuse:
    // 1. pass
    expect(runBin(fBlock, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fBlock.workDir, 'run/p4'), '--pass', 'p4', '--', '--gate-tagged', '0',
    ]).status).toBe(EXIT.refused);
    // 2. render (specialist)
    expect(runBin(fBlock, 'gstack-review-dispatch', [
      'render', '--role', 'specialist', '--name', 'security', '--base', 'main', '--diff-base', fBlock.mergeBase(), '--out', path.join(fBlock.workDir, 'run/r-spec'),
    ]).status).toBe(EXIT.refused);
    // 3. stage (voices on finalized p2 manifest)
    expect(runBin(fBlock, 'gstack-review-dispatch', ['stage', '--manifest', p2aMf, '--stage', 'voices']).status).toBe(EXIT.refused);
    // 4. targeted (render --role targeted)
    expect(runBin(fBlock, 'gstack-review-dispatch', [
      'render', '--role', 'targeted', '--classes', 'money', '--base', 'main', '--diff-base', fBlock.mergeBase(), '--out', path.join(fBlock.workDir, 'run/r-targ'),
    ]).status).toBe(EXIT.refused);
    // 5. --voices (both on p2Out and fresh voices out dir)
    expect(runBin(fBlock, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2aOut, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]).status).toBe(EXIT.refused);
    expect(runBin(fBlock, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fBlock.workDir, 'run/p2-voices'), '--pass', 'p2-voices', '--voices', '--', '--gate-tagged', '0',
    ]).status).toBe(EXIT.refused);
    // 6. receipt write (RECEIPT_BLOCKER_OPEN)
    expect(unresolvedCapStopAt(fBlock.dir, fBlock.env, { head: h2a, tree: tree2a }).blocked).toBe(true);
    const bodyA = path.join(fBlock.workDir, 'body-a.md');
    fs.writeFileSync(bodyA, '## Summary\n\nBlocked write.\n');
    const wrA = runBin(fBlock, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'neg2a',
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, rounds: 2 }),
      '--body', bodyA,
    ]);
    expect(wrA.status).toBe(EXIT.refused);
    expect(wrA.err).toContain('RECEIPT_BLOCKER_OPEN');

    // 2b. Scope-drift cap-refusal stop with unresolved_blockers=[]
    //     (NOT a pending Step 11 self-deadlock), including AFTER an earlier superseded stale stop at H2/T2!
    const fReal = makeFixture({ branch: 'feat/neg2-real-2of2', kind: 'money' });
    const h1r = fReal.head();
    completeStep9Only(fReal, path.join(fReal.workDir, 'run/p1'), 'p1');
    logReviewRow(fReal, 'review', { status: 'issues_found', pass: 1, converged: false, findings: [{ id: 'R1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    fs.appendFileSync(path.join(fReal.dir, 'src/billing.ts'), 'export const discountCents = 10;\n');
    fReal.git('add', '-A');
    fReal.git('commit', '-qm', 'round2-for-real-cap');
    const h2r = fReal.head();
    const tree2r = fReal.git('rev-parse', 'HEAD^{tree}');

    // Seed an earlier stale stop at H2/T2, supersede it with Round 2, then finish Round 2 as non-clean stopped (0 open blockers)
    recordCapRefusal(fReal.dir, fReal.env, { reason: 'PR_ROUND_CAP' });
    const p2rOut = path.join(fReal.workDir, 'run/p2');
    const p2rMf = completeStep9Only(fReal, p2rOut, 'p2', ['--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1r]);
    logReviewRow(fReal, 'review', {
      status: 'issues_found',
      pass: 2,
      converged: false,
      findings: [{ fingerprint: 'src/billing.ts:3:note', severity: 'INFORMATIONAL', action: 'noted' }],
    });
    expect(readBranchRoundSummary(fReal.dir, fReal.env)?.rounds).toBe(2);

    // Scope drift recorded on Round 2: the 3rd pass refusal at H2/T2 MUST append a NEW active cap-refusal stop (not deduped against earlier superseded stop!)
    markScopeDrift(fReal);
    const refP3r = runBin(fReal, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fReal.workDir, 'run/p3'), '--pass', 'p3', '--', '--gate-tagged', '0',
    ]);
    expect(refP3r.status).toBe(EXIT.refused);
    expect(refP3r.out + refP3r.err).toContain('PR_ROUND_CAP');
    expect(refP3r.out + refP3r.err).toContain('material_scope_drift');
    const stopsAfterReal = readBranchRoundSummary(fReal.dir, fReal.env)!.stops.filter(s => s.head === h2r && s.tree === tree2r && s.source === 'cap-refusal');
    expect(stopsAfterReal.length).toBeGreaterThanOrEqual(2);

    // Every downstream path MUST refuse on this scope-drift cap-refusal:
    // 1. pass
    expect(runBin(fReal, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fReal.workDir, 'run/p4'), '--pass', 'p4', '--', '--gate-tagged', '0',
    ]).status).toBe(EXIT.refused);
    // 2. render (specialist)
    expect(runBin(fReal, 'gstack-review-dispatch', [
      'render', '--role', 'specialist', '--name', 'security', '--base', 'main', '--diff-base', fReal.mergeBase(), '--out', path.join(fReal.workDir, 'run/r-spec'),
    ]).status).toBe(EXIT.refused);
    // 3. stage (voices on finalized p2 manifest)
    expect(runBin(fReal, 'gstack-review-dispatch', ['stage', '--manifest', p2rMf, '--stage', 'voices']).status).toBe(EXIT.refused);
    // 4. targeted (render --role targeted AND pass targeting NEXT: targeted on same H2/T2!)
    expect(runBin(fReal, 'gstack-review-dispatch', [
      'render', '--role', 'targeted', '--classes', 'money', '--base', 'main', '--diff-base', fReal.mergeBase(), '--out', path.join(fReal.workDir, 'run/r-targ'),
    ]).status).toBe(EXIT.refused);
    // 5. --voices (both on p2rOut and fresh voices out dir)
    expect(runBin(fReal, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2rOut, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0',
    ]).status).toBe(EXIT.refused);
    expect(runBin(fReal, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fReal.workDir, 'run/p2-voices'), '--pass', 'p2-voices', '--voices', '--', '--gate-tagged', '0',
    ]).status).toBe(EXIT.refused);
    // 6. receipt write (RECEIPT_BLOCKER_OPEN)
    expect(unresolvedCapStopAt(fReal.dir, fReal.env, { head: h2r, tree: tree2r }).blocked).toBe(true);
    const bodyB = path.join(fReal.workDir, 'body-b.md');
    fs.writeFileSync(bodyB, '## Summary\n\nScope-drift cap refusal write.\n');
    const wrB = runBin(fReal, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'neg2b',
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, fixed: 1, noted: 1, rounds: 2 }),
      '--body', bodyB,
    ]);
    expect(wrB.status).toBe(EXIT.refused);
    expect(wrB.err).toContain('RECEIPT_BLOCKER_OPEN');

    // 2c. Also test a scope-drift cap-refusal on an unreviewed H3/T3 AFTER a clean Round 2 + docs-only NEXT: targeted attempt on H3/T3
    const fH3 = makeFixture({ branch: 'feat/neg2-h3-targeted', kind: 'money' });
    completeStep9Only(fH3, path.join(fH3.workDir, 'run/p1'), 'p1');
    logReviewRow(fH3, 'review', { status: 'clean', pass: 1 });
    fs.appendFileSync(path.join(fH3.dir, 'src/billing.ts'), 'export const taxCents = 15;\n');
    fH3.git('add', '-A');
    fH3.git('commit', '-qm', 'r2-clean');
    const cleanHead = fH3.head();
    completeStep9Only(fH3, path.join(fH3.workDir, 'run/p2'), 'p2');
    logReviewRow(fH3, 'review', { status: 'clean', pass: 2 });
    const oldPatch = JSON.parse(runBin(fH3, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).out).targeted.targeted_patch_id as string;
    fs.mkdirSync(path.join(fH3.dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(fH3.dir, 'docs/billing.md'), '# Billing\n\ncharge() now caps spend at 50 USD.\n');
    fH3.git('add', '-A');
    fH3.git('commit', '-qm', 'docs: add billing claim');
    markScopeDrift(fH3);
    // Refused Pass 3 on H3/T3 writes a scope-drift cap-refusal at H3/T3 with no subsequent round
    expect(runBin(fH3, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fH3.workDir, 'run/p3'), '--pass', 'p3', '--', '--gate-tagged', '0',
    ]).status).toBe(EXIT.refused);
    // Now NEXT: targeted on that same cap-refused H3/T3 MUST also refuse!
    const targRefused = runBin(fH3, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fH3.workDir, 'run/pt'), '--pass', 'pt',
      '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', cleanHead, '--targeted-ran', oldPatch,
    ]);
    expect(targRefused.status).toBe(EXIT.refused);
    expect(targRefused.out + targRefused.err).toContain('PR_ROUND_CAP');
  }, 120_000);

  test('Negative 3: targeted money/gate audit controls (--prior-full only, disjoint bare pass/render/history, ended-run stub, reconciled timestamp monotonicity, strict >, prBody stop check, prExternalPriorRounds edge cases)', () => {
    // 3a. --prior-full 2 without --prior-rounds persists both external_prior_rounds and external_prior_full and a follow-up bare pass keeps the count
    const fPf = makeFixture({ branch: 'feat/neg3-prior-full-only', kind: 'light' });
    const pf1 = runBin(fPf, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fPf.workDir, 'run/p1'), '--pass', 'p1',
      '--', '--gate-tagged', '0', '--prior-full', '2',
    ]);
    expect(pf1.status, pf1.out + pf1.err).toBe(EXIT.ok);
    expect(pf1.out + pf1.err).not.toContain('PR_ROUND_CAP');
    const pfSum = readBranchRoundSummary(fPf.dir, fPf.env)!;
    expect(pfSum.rounds).toBe(3);
    expect(pfSum.full).toBe(3);
    const pfRaw = JSON.parse(fs.readFileSync(pfSum.file, 'utf8'));
    expect(pfRaw.external_prior_rounds).toBe(2);
    expect(pfRaw.external_prior_full).toBe(2);
    const pf2 = runBin(fPf, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fPf.workDir, 'run/p2'), '--pass', 'p2', '--', '--gate-tagged', '0',
    ]);
    expect(pf2.status, pf2.out + pf2.err).toBe(EXIT.ok);
    expect(pf2.out + pf2.err).not.toContain('PR_ROUND_CAP');
    // Even if a pre-fix ledger held external_prior_full=2 with external_prior_rounds=0, readBranchRoundSummary must still report rounds=3
    pfRaw.external_prior_rounds = 0;
    fs.writeFileSync(pfSum.file, JSON.stringify(pfRaw, null, 2) + '\n');
    expect(readBranchRoundSummary(fPf.dir, fPf.env)?.rounds).toBe(3);

    // 3b. Disjoint external PR receipt + local round both count for bare pass, render, and cmdHistory (while overlapping same-run receipt does not double-count)
    const fDisj = makeFixture({ branch: 'feat/neg3-disjoint-bare', kind: 'light' });
    const leaseDirD = path.join(fDisj.workDir, 'leases');
    const prDisj = fDisj.wireOpenPr('61', '## Summary\n\nNo prior receipts yet.\n');
    expect(runBin(fDisj, 'gstack-ship-preflight', ['--base', 'main', '--run', 'local-run-1'], { ...prDisj.ghEnv, GSTACK_LEASE_DIR: leaseDirD }).status).toBe(EXIT.ok);
    completeStep9Only(fDisj, path.join(fDisj.workDir, 'run/p1'), 'p1', [], prDisj.ghEnv);
    logReviewRow(fDisj, 'review', { status: 'clean', pass: 1 }, prDisj.ghEnv);
    expect(readBranchRoundSummary(fDisj.dir, fDisj.env)?.rounds).toBe(1);
    prDisj.setBody(priorReceiptBody('d'.repeat(40), 'other-worker-run', 1, 1));
    // cmdHistory (default) reconciles disjoint PR + local -> rounds=2; --pr-only -> rounds=1
    const hDisjDef = runBin(fDisj, 'gstack-ship-receipt', ['history', '--pr', '61', '--base', 'main', '--json'], prDisj.ghEnv);
    expect(hDisjDef.status, hDisjDef.out + hDisjDef.err).toBe(EXIT.ok);
    expect(JSON.parse(hDisjDef.out).rounds).toBe(2);
    const hDisjPrOnly = runBin(fDisj, 'gstack-ship-receipt', ['history', '--pr', '61', '--base', 'main', '--pr-only', '--json'], prDisj.ghEnv);
    expect(hDisjPrOnly.status, hDisjPrOnly.out + hDisjPrOnly.err).toBe(EXIT.ok);
    expect(JSON.parse(hDisjPrOnly.out).rounds).toBe(1);
    // Bare pass (omitting --pass 1 --last full) AND render both run on the combined count
    const barePass = runBin(fDisj, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fDisj.workDir, 'run/p2-bare'), '--pass', 'p2-bare', '--', '--gate-tagged', '0',
    ], prDisj.ghEnv);
    expect(barePass.status, barePass.out + barePass.err).toBe(EXIT.ok);
    expect(barePass.out + barePass.err).not.toContain('PR_ROUND_CAP');
    expect(readBranchRoundSummary(fDisj.dir, fDisj.env)?.rounds).toBe(3);
    const bareRender = runBin(fDisj, 'gstack-review-dispatch', [
      'render', '--role', 'specialist', '--name', 'security', '--base', 'main', '--diff-base', fDisj.mergeBase(), '--out', path.join(fDisj.workDir, 'run/r-bare'),
    ], prDisj.ghEnv);
    expect(bareRender.status, bareRender.out + bareRender.err).toBe(EXIT.ok);
    expect(bareRender.out + bareRender.err).not.toContain('PR_ROUND_CAP');
    expect(readBranchRoundSummary(fDisj.dir, fDisj.env)?.rounds).toBe(3);
    // Overlapping same-run receipt on a fresh fixture still merges to 1 (no double-count)
    const fSame = makeFixture({ branch: 'feat/neg3-same-run', kind: 'light' });
    const leaseDirS = path.join(fSame.workDir, 'leases');
    expect(runBin(fSame, 'gstack-ship-preflight', ['--base', 'main', '--run', 'same-run-1'], { ...fSame.env, GSTACK_LEASE_DIR: leaseDirS }).status).toBe(EXIT.ok);
    completeStep9Only(fSame, path.join(fSame.workDir, 'run/p1'), 'p1');
    logReviewRow(fSame, 'review', { status: 'clean', pass: 1 });
    const prSame = fSame.wireOpenPr('62', priorReceiptBody(fSame.head(), 'same-run-1', 1, 1));
    const hSame = runBin(fSame, 'gstack-ship-receipt', ['history', '--pr', '62', '--base', 'main', '--json'], prSame.ghEnv);
    expect(hSame.status, hSame.out + hSame.err).toBe(EXIT.ok);
    expect(JSON.parse(hSame.out).rounds).toBe(1);

    // 3c. Abandoned/non-open run started stub + empty local state root MUST NOT be erased by --pass 1 --last full
    const fEnd = makeFixture({ branch: 'feat/neg3-ended-stub', kind: 'light' });
    const leaseDirE = path.join(fEnd.workDir, 'leases');
    const h1e = fEnd.head();
    const prEnd = fEnd.wireOpenPr('63', '## Summary\n\nEnded run stub.\n');
    expect(runBin(fEnd, 'gstack-ship-preflight', ['--base', 'main', '--run', 'run-old'], { ...prEnd.ghEnv, GSTACK_LEASE_DIR: leaseDirE }).status).toBe(EXIT.ok);
    expect(runBin(fEnd, 'gstack-ship-receipt', [
      'stub', '--body', prEnd.bodyFile, '--run', 'run-old',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }),
    ], prEnd.ghEnv).status).toBe(EXIT.ok);
    prEnd.setBody(fs.readFileSync(prEnd.bodyFile, 'utf8'));
    // Even while open, an empty local state root (records=[]) caps passedInRun at 0 -> stub NOT erased -> rounds becomes 2
    const ephState1 = path.join(fEnd.workDir, 'eph-open');
    fs.mkdirSync(ephState1, { recursive: true });
    const ephEnv1 = { ...prEnd.ghEnv, GSTACK_STATE_ROOT: ephState1, GSTACK_HOME: ephState1, GSTACK_STATE_DIR: ephState1, HOME: ephState1 };
    fs.appendFileSync(path.join(fEnd.dir, 'src/util.ts'), 'export const eph = 1;\n');
    fEnd.git('add', '-A');
    fEnd.git('commit', '-qm', 'fix: after old stub');
    const pEphOpen = runBin(fEnd, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fEnd.workDir, 'run/p-eph-open'), '--pass', 'p-eph-open',
      '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1e,
    ], ephEnv1);
    expect(pEphOpen.status).not.toBe(EXIT.ok);
    expect(readBranchRoundSummary(fEnd.dir, ephEnv1)?.rounds).toBe(2);
    // Now abandon run-old and test fresh state root: stub MUST NOT be erased
    const ab = changeRunRecord(fEnd.dir, 'abandon', 'run-old');
    expect(ab.ok).toBe(true);
    const ephState2 = path.join(fEnd.workDir, 'eph-abandoned');
    fs.mkdirSync(ephState2, { recursive: true });
    const ephEnv2 = { ...prEnd.ghEnv, GSTACK_STATE_ROOT: ephState2, GSTACK_HOME: ephState2, GSTACK_STATE_DIR: ephState2, HOME: ephState2 };
    const pEphAb = runBin(fEnd, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fEnd.workDir, 'run/p-eph-ab'), '--pass', 'p-eph-ab',
      '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1e,
    ], ephEnv2);
    expect(pEphAb.status, pEphAb.out + pEphAb.err).toBe(EXIT.ok);
    expect(pEphAb.out + pEphAb.err).not.toContain('PR_ROUND_CAP');
    expect(readBranchRoundSummary(fEnd.dir, ephEnv2)?.rounds).toBe(3);

    // 3d. appendCapRefusalStop monotonic against reconciled review-log completed_at (future clock skew)
    const fClk = makeFixture({ branch: 'feat/neg3-clock-skew', kind: 'light' });
    completeStep9Only(fClk, path.join(fClk.workDir, 'run/p1'), 'p1');
    logReviewRow(fClk, 'review', { status: 'clean', pass: 1 });
    fs.appendFileSync(path.join(fClk.dir, 'src/util.ts'), 'export const clk = 2;\n');
    fClk.git('add', '-A');
    fClk.git('commit', '-qm', 'r2-clk');
    const h2c = fClk.head();
    const t2c = fClk.git('rev-parse', 'HEAD^{tree}');
    completeStep9Only(fClk, path.join(fClk.workDir, 'run/p2'), 'p2');
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    logReviewRow(fClk, 'review', { status: 'clean', pass: 2, timestamp: futureIso });
    logReviewRow(fClk, 'adversarial-review', {
      status: 'issues_found',
      findings: [{ id: 'CLK-1', severity: 'CRITICAL', action: 'open', blocking: true, fingerprint: 'src/util.ts:2:clk' }],
    });
    recordCapRefusal(fClk.dir, fClk.env, { reason: 'PR_ROUND_CAP' });
    const clkSum = readBranchRoundSummary(fClk.dir, fClk.env)!;
    const clkStop = clkSum.stops.at(-1)!;
    expect(Date.parse(clkStop.at)).toBeGreaterThan(Date.parse(futureIso));
    expect(clkStop.unresolved_blockers.length).toBeGreaterThan(0);
    expect(unresolvedCapStopAt(fClk.dir, fClk.env, { head: h2c, tree: t2c }).blocked).toBe(true);

    // 3e. Strict startMs > stopMs in isSupersededCapRefusal AND unresolvedCapStopAt honors a prBody stop, never prBody rounds
    const sameTs = '2026-12-14T12:00:00.000Z';
    expect(isSupersededCapRefusal(
      { source: 'cap-refusal', head: 'a'.repeat(40), tree: 'b'.repeat(40), at: sameTs, unresolved_blockers: [] },
      { head: 'a'.repeat(40), tree: 'b'.repeat(40) },
      { rounds: 2, cap: 2, records: [{ source: 'dispatch', head: 'a'.repeat(40), tree: 'b'.repeat(40), started_at: sameTs }] },
    )).toBe(false);
    const fPrStop = makeFixture({ branch: 'feat/neg3-prbody-stop', kind: 'light' });
    const leaseDirP = path.join(fPrStop.workDir, 'leases');
    expect(runBin(fPrStop, 'gstack-ship-preflight', ['--base', 'main', '--run', 'local-run-p'], { ...fPrStop.env, GSTACK_LEASE_DIR: leaseDirP }).status).toBe(EXIT.ok);
    completeStep9Only(fPrStop, path.join(fPrStop.workDir, 'run/p1'), 'p1');
    logReviewRow(fPrStop, 'review', { status: 'clean', pass: 1 });
    fs.appendFileSync(path.join(fPrStop.dir, 'src/util.ts'), 'export const prb = 1;\n');
    fPrStop.git('add', '-A');
    fPrStop.git('commit', '-qm', 'r2-prb');
    const h2p = fPrStop.head();
    const t2p = fPrStop.git('rev-parse', 'HEAD^{tree}');
    recordCapRefusal(fPrStop.dir, fPrStop.env, { reason: 'PR_ROUND_CAP' });
    const prBodyDisjoint = priorReceiptBody('e'.repeat(40), 'other-pr-worker', 1, 1);
    expect(unresolvedCapStopAt(fPrStop.dir, fPrStop.env, { head: h2p, tree: t2p, body: prBodyDisjoint }).blocked).toBe(false);
    const prBodyStopped = `${prBodyDisjoint}\n\`\`\`gstack-receipt-runs\n`
      + JSON.stringify({ head: 'e'.repeat(40), run: 'other-pr-worker', mark: 'stop', reason: 'PR_ROUND_CAP: convergence stopped (stop_captain_rescope: material_scope_drift)' })
      + '\n```\n';
    expect(unresolvedCapStopAt(fPrStop.dir, fPrStop.env, { head: h2p, tree: t2p, body: prBodyStopped }).blocked).toBe(true);

    // 3f. prExternalPriorRounds edge cases: NaN passedInRun, mark:'prior' with status:'started', and scoped stub
    const scopedStubBody = '## Summary\n\n```gstack-receipt-runs\n'
      + JSON.stringify({ head: 'a'.repeat(40), run: 'run-1', status: 'started', review_loop: { passes: 0, blocking_found: 0, deferred: 0, rounds: 1, scoped: 1 } })
      + '\n```\n';
    expect(prExternalPriorRounds(scopedStubBody, { activeRun: 'run-1', passedInRun: 1 })).toEqual({ rounds: 1, full: 0, unmatchedRounds: 1, unmatchedFull: 0 });
    const priorStartedBody = '## Summary\n\n```gstack-receipt-runs\n'
      + JSON.stringify({ head: 'a'.repeat(40), run: 'run-1', mark: 'prior', status: 'started', review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 } })
      + '\n```\n';
    expect(prExternalPriorRounds(priorStartedBody, { activeRun: 'run-1', passedInRun: 1 })).toEqual({ rounds: 1, full: 1, unmatchedRounds: 1, unmatchedFull: 1 });
    const receiptBody = priorReceiptBody('a'.repeat(40), 'run-1', 1, 1);
    expect(prExternalPriorRounds(receiptBody, { activeRun: 'run-1', passedInRun: Number.NaN })).toEqual({ rounds: 1, full: 1, unmatchedRounds: 1, unmatchedFull: 1 });

    // 3g. Run-less local record MUST NOT be stolen by a disjoint external PR receipt or prior marker (different head / non-ancestor), and covered_runs scoped match preserves full count
    const extReceiptDisj = priorReceiptBody('b'.repeat(40), 'other-worker-run', 1, 1);
    expect(prExternalPriorRounds(extReceiptDisj, { localRecords: [{ head: '1'.repeat(40), round_kind: 'full' }] }))
      .toEqual({ rounds: 1, full: 1, unmatchedRounds: 1, unmatchedFull: 1 });
    const extPriorDisj = '## Summary\n\n```gstack-receipt-runs\n'
      + JSON.stringify({ head: 'b'.repeat(40), run: 'prior-history', mark: 'prior', covered_runs: ['other-worker-run'], review_loop: { passes: 0, blocking_found: 0, deferred: 0, rounds: 1 } })
      + '\n```\n';
    expect(prExternalPriorRounds(extPriorDisj, { localRecords: [{ head: '1'.repeat(40), round_kind: 'full' }] }))
      .toEqual({ rounds: 1, full: 1, unmatchedRounds: 1, unmatchedFull: 1 });
    const scopedCoveredPrior = '## Summary\n\n```gstack-receipt-runs\n'
      + JSON.stringify({ head: 'c'.repeat(40), run: 'prior-history', mark: 'prior', covered_runs: ['run-x'], review_loop: { passes: 0, blocking_found: 0, deferred: 0, rounds: 2, scoped: 1 } })
      + '\n```\n';
    expect(prExternalPriorRounds(scopedCoveredPrior, { localRecords: [{ run: 'run-x', head: 'c'.repeat(40), round_kind: 'scoped' }] }))
      .toEqual({ rounds: 2, full: 1, unmatchedRounds: 1, unmatchedFull: 1 });
    // End-to-end CLI check: run-less local review-log round + disjoint external PR receipt both count on a bare pass & unresolvedCapStopAt stays clear
    const fRunless = makeFixture({ branch: 'feat/neg3-runless-disjoint', kind: 'light' });
    const prRunless = fRunless.wireOpenPr('64', priorReceiptBody('b'.repeat(40), 'other-worker-run', 1, 1));
    logReviewRow(fRunless, 'review', { status: 'clean', pass: 1 });
    const hRunless = runBin(fRunless, 'gstack-ship-receipt', ['history', '--pr', '64', '--base', 'main', '--json'], prRunless.ghEnv);
    expect(hRunless.status, hRunless.out + hRunless.err).toBe(EXIT.ok);
    expect(JSON.parse(hRunless.out).rounds).toBe(2);
    fs.appendFileSync(path.join(fRunless.dir, 'src/util.ts'), 'export const rl = 2;\n');
    fRunless.git('add', '-A');
    fRunless.git('commit', '-qm', 'unreviewed-after-runless');
    const pRunless = runBin(fRunless, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fRunless.workDir, 'run/p2'), '--pass', 'p2', '--', '--gate-tagged', '0',
    ], prRunless.ghEnv);
    expect(pRunless.status, pRunless.out + pRunless.err).toBe(EXIT.ok);
    expect(pRunless.out + pRunless.err).not.toContain('PR_ROUND_CAP');
    expect(readBranchRoundSummary(fRunless.dir, fRunless.env)?.rounds).toBe(3);
    expect(unresolvedCapStopAt(fRunless.dir, fRunless.env, { head: fRunless.head(), body: fs.readFileSync(prRunless.bodyFile, 'utf8') }).blocked).toBe(false);
  }, 120_000);
});
