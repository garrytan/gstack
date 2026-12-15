/**
 * Deterministic CLI and library regressions for six branch-review-rounds & receipt-guard invariants:
 *  1. Verified ruled-dispositioned Round 2 (issues_found with all concrete blockers closed via
 *     gstack-approvals rule/gate, unresolved=0) certifies exact-revision evidence, advances to
 *     Step 11 voices (stage --stage voices, resume, pass --voices), self-heals empty-blocker
 *     cap-refusal stops, and writes/verifies a ship receipt; unruled, partial, dirty, and
 *     unnormalized zero-finding rows stay fail-closed.
 *  2. Non-canonical --pass IDs (e.g. pass-1, pass_2) normalize to p<N>, extractPassNumber
 *     parses legacy pass-1 ledgers, and reconcileRounds deduplicates identical (head, tree, pass)
 *     rows without collapsing distinct pass numbers or distinct dispatch rounds.
 *  3. gstack-ship-receipt stub defaults omitted --run to the open ship run and refuses mismatched
 *     run IDs; prExternalPriorRounds + hydrateExternalPrHistory deduplicate and self-heal a sole
 *     mismatched started stub against a sole local Pass 1 while keeping distinct completed runs,
 *     abandoned stubs, unrelated heads, and offline/empty bodies strictly fail-closed.
 *  4. 0-reader pre-dispatch aborts (shared-machine cwd/reach guard before pass, pre-dispatch
 *     manifest failure, and gstack-review-dispatch cancel before any reader dispatch followed by
 *     HEAD advancing) burn 0 rounds; uncancelled passes and cancelled >=1-reader rounds stay counted.
 *  5. Captain-authorized planned readOnly: true final verification passes at rounds=2/2 admit one
 *     non-mutating full verification pass and bind a real ship receipt without incrementing fix-round
 *     churn; unauthorized calls, gstack self-actors, wrong-HEAD approvals, dirty trees, second
 *     read-only passes, forged manifests, code edits, and open blockers all fail closed.
 *  6. Orphaned start tokens closed as stopped/completed=false/movedCommit=true at a later HEAD do
 *     not steal historical voice blockers onto that HEAD, and early --review-ledger tree carry
 *     passes targetedAtHead; active or unaddressed current-head voice blockers still block fail-closed.
 *
 * Value: protects=branch two-round review cap precision, ruled-dispositioned Round-2 advancement,
 * 0-reader abort hygiene, Captain-authorized read-only final verification, stub run-ID integrity,
 * and voice-blocker ownership across stopped/moved commits;
 * fails_when=any of the six false PR_ROUND_CAP deadlocks recurs or any fail-closed negative control
 * bypasses enforcement;
 * why_new=exercises all six fixes and negative controls end-to-end across real CLI binaries;
 * seam=lib/branch-review-rounds.ts, lib/branch-review-starts.ts, lib/pr-review-history.ts,
 * lib/capy-review-pass.js, bin/gstack-review-plan, bin/gstack-review-dispatch, bin/gstack-ship-receipt;
 * no_claim=live GitHub API or LLM providers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { extractPassNumber, normalizePassId } from '../lib/branch-review-starts';
import { prExternalPriorRounds } from '../lib/pr-review-history';
import { checkStageTreeCarry } from '../lib/review-stage-carry';
import { checkoutTree } from '../lib/review-brief';
import { readManifest } from '../lib/review-pass';
import { TARGETED_RULES, targetedBriefSha } from '../lib/review-targeted';
import { runScriptSync } from '../lib/script-invocation';
import { productPatchAgainstBase, productRules } from '../lib/ship-receipt-patch';
import {
  branchRoundsPath,
  evaluateDispatchGate,
  readAuthorizedReadOnlyReview,
  readBranchRoundSummary,
  recordBranchStop,
  recordCapRefusal,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { gitArgvIn } from './helpers/scratch-repo';
import { host, runPass } from './helpers/review-pass-harness';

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
  tree: () => string;
  mergeBase: () => string;
  patchId: (rev?: string) => string;
  commitFile: (relPath: string, content: string, msg: string) => { head: string; tree: string };
  wireOpenPr: (prNum: string, initialBody: string) => {
    bodyFile: string;
    setBody: (next: string) => void;
    ghEnv: Record<string, string>;
  };
}

function makeFixture(opts: { branch: string; kind?: 'code' | 'light' | 'money' }): Fixture {
  const kind = opts.kind ?? 'code';
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rr-guards-'));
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
  if (kind === 'money') {
    fs.writeFileSync(path.join(dir, 'src/billing.ts'), 'export const basePriceCents = 100;\n');
  } else {
    fs.writeFileSync(path.join(dir, 'src/app.ts'), 'export function compute(x: number): number { return x + 1; }\n');
  }
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('push', '-q', '-u', 'origin', 'main');
  git('checkout', '-qb', opts.branch);

  if (kind === 'money') {
    fs.writeFileSync(
      path.join(dir, 'src/billing.ts'),
      'export const basePriceCents = 100;\nexport function charge(cents: number): number { return cents * 100; }\n',
    );
  } else if (kind === 'code') {
    const lines = [
      'export function compute(x: number): number { return x + 1; }',
      'export function transform(items: number[]): number[] {',
      ...Array.from({ length: 30 }, (_, i) => `  const step${i} = items.map(v => v + ${i});`),
      '  return step29;',
      '}',
      '',
    ];
    fs.writeFileSync(path.join(dir, 'src/app.ts'), lines.join('\n'));
  } else {
    fs.writeFileSync(
      path.join(dir, 'src/app.ts'),
      'export function compute(x: number): number { return x + 2; }\n',
    );
  }
  git('add', '-A');
  git('commit', '-qm', 'feat: initial');
  git('push', '-q', '-u', 'origin', opts.branch);

  const head = () => git('rev-parse', 'HEAD').toLowerCase();
  const tree = () => git('rev-parse', 'HEAD^{tree}').toLowerCase();
  const mergeBase = () => git('merge-base', 'origin/main', 'HEAD').toLowerCase();
  const patchId = (rev = 'HEAD') => {
    const p = productPatchAgainstBase(dir, productRules(dir, 'main', []), 'origin/main', rev);
    if (typeof p !== 'string') throw new Error('productPatchAgainstBase failed');
    return p || 'none';
  };
  const commitFile = (relPath: string, content: string, msg: string) => {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git('add', '-A');
    git('commit', '-qm', msg);
    return { head: head(), tree: tree() };
  };
  const wireOpenPr = (prNum: string, initialBody: string) => {
    const bodyFile = path.join(workDir, `pr-${prNum}-body.md`);
    fs.writeFileSync(bodyFile, initialBody);
    const fakeBin = path.join(workDir, `fake-bin-${prNum}`);
    fs.mkdirSync(fakeBin, { recursive: true });
    const ghScript = path.join(fakeBin, 'gh');
    fs.writeFileSync(
      ghScript,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'if [ "$1" = "pr" ] && [ "$2" = "list" ]; then',
        `  echo "${prNum}"`,
        '  exit 0',
        'fi',
        'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
        `  BODY_FILE=${JSON.stringify(bodyFile)} bun --no-env-file --config=/dev/null -e 'console.log(JSON.stringify({ body: require("fs").readFileSync(process.env.BODY_FILE, "utf8") }))'`,
        '  exit 0',
        'fi',
        'if [ "$1" = "pr" ] && [ "$2" = "edit" ]; then',
        '  while [ "$#" -gt 0 ]; do',
        '    if [ "$1" = "--body-file" ]; then cp "$2" ' + JSON.stringify(bodyFile) + '; exit 0; fi',
        '    shift',
        '  done',
        '  exit 0',
        'fi',
        'exit 1',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    git('remote', 'set-url', 'origin', 'https://github.com/example/guards-repo.git');
    const ghEnv: Record<string, string> = { ...env, PATH: `${fakeBin}:${env.PATH ?? ''}` };
    return {
      bodyFile,
      setBody: (next: string) => fs.writeFileSync(bodyFile, next),
      ghEnv,
    };
  };
  return { rootTmp, bare, dir, stateDir, workDir, env, git, head, tree, mergeBase, patchId, commitFile, wireOpenPr };
}

function runBin(f: Fixture, name: string, args: string[], envOverride?: Record<string, string>) {
  const r = runScriptSync(path.join(BIN, name), args, {
    cwd: f.dir,
    env: envOverride ?? f.env,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: r.status, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
}

function readerRoleArgs(r: { role?: string; name?: string; slice?: { index: number; total: number } }): string[] {
  const out = ['--role', r.role ?? 'specialist'];
  if (r.name) out.push('--name', r.name);
  if (r.slice) out.push('--slice', `${r.slice.index}/${r.slice.total}`);
  return out;
}

function completeReadersInStage(
  f: Fixture,
  mfPath: string,
  stages: ReadonlySet<string>,
  treeLine: string,
  envOverride?: Record<string, string>,
) {
  const m = readManifest(mfPath);
  for (const r of m.readers.filter(x => stages.has(x.stage) && !x.quarantined && !x.superseded_by)) {
    if (r.state === 'collected') continue;
    expect(r.file && fs.existsSync(r.file), `missing brief for ${r.reader}`).toBe(true);
    expect(runBin(f, 'gstack-review-dispatch', [
      'sent', '--ledger', m.ledger, ...readerRoleArgs(r), '--sent', r.file!,
    ], envOverride).status).toBe(EXIT.ok);
    const outFile = path.join(m.out, `out-${r.reader.replace(/[^a-z0-9._-]/gi, '_')}.txt`);
    fs.writeFileSync(outFile, r.role === 'outside-voice'
      ? `REVIEWED_TREE: ${treeLine}\n\nNO FINDINGS\nRecommendation: ship\n`
      : `REVIEWED_TREE: ${treeLine}\n\nNO FINDINGS\n`);
    const extra = r.role === 'outside-voice'
      ? ['--outside-model', 'openai/gpt-6.2-sol', '--outside-provider', 'host-subagent', '--native-model', 'anthropic/claude-opus-5-5']
      : [];
    const col = runBin(f, 'gstack-review-dispatch', [
      'collect', '--ledger', m.ledger, ...readerRoleArgs(r), '--output', outFile, '--merged', m.merged, '--manifest', mfPath, ...extra,
    ], envOverride);
    expect(col.status, col.out + col.err).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-review-dispatch', [
      'mark', '--manifest', mfPath, '--reader', r.reader, '--state', 'intent',
    ], envOverride).status).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-review-dispatch', [
      'mark', '--manifest', mfPath, '--reader', r.reader, '--state', 'created', '--path', '1',
    ], envOverride).status).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-review-dispatch', [
      'mark', '--manifest', mfPath, '--reader', r.reader, '--state', 'collected', '--output', outFile,
    ], envOverride).status).toBe(EXIT.ok);
  }
}

function judgeAndVerify(f: Fixture, mfPath: string, envOverride?: Record<string, string>) {
  const m = readManifest(mfPath);
  const judgedFile = path.join(m.out, 'judged.jsonl');
  fs.writeFileSync(judgedFile, '');
  if (!fs.existsSync(m.merged)) fs.writeFileSync(m.merged, '');
  const j = runBin(f, 'gstack-review-dispatch', [
    'judge', '--ledger', m.ledger, '--merged', m.merged, '--judged', judgedFile,
  ], envOverride);
  expect(j.status, j.out + j.err).toBe(EXIT.ok);
  const stagesOut = path.join(m.out, 'stages.json');
  const targetedOut = path.join(m.out, 'targeted.json');
  const v = runBin(f, 'gstack-review-dispatch', [
    'verify', '--ledger', m.ledger, '--manifest', mfPath, '--stages-out', stagesOut, '--targeted-out', targetedOut,
  ], envOverride);
  expect(v.status, v.out + v.err).toBe(EXIT.ok);
  return { stagesOut, targetedOut };
}

function logReviewRow(
  f: Fixture,
  skill: 'review' | 'adversarial-review' | 'codex-review',
  payload: Record<string, unknown>,
  envOverride?: Record<string, string>,
) {
  const env = envOverride ?? f.env;
  const start = runBin(f, 'gstack-review-log', ['--start', skill], env);
  expect(start.status, start.out + start.err).toBe(EXIT.ok);
  const tok = start.out.trim();
  const baseRow = {
    skill,
    via: 'ship',
    review_scope: 'frozen',
    completed: true,
    converged: payload.status === 'clean',
    ...payload,
  };
  const fin = runBin(f, 'gstack-review-log', ['--finish', tok, JSON.stringify(baseRow)], env);
  expect(fin.status, fin.out + fin.err).toBe(EXIT.ok);
}

describe.skipIf(process.platform === 'win32')('branch-review-rounds ruled Round-2, readOnly verification, 0-reader aborts, stub/pass normalization, and stopped/movedCommit voice guards', () => {
  test('1. Ruled-dispositioned Round 2 (issues_found, unresolved=0) certifies evidence, advances Step 11 voices & receipt, self-heals empty-blocker cap-refusal, and keeps partial/unnormalized/dirty fail-closed', () => {
    const f = makeFixture({ branch: 'feat/ruled-r2-voices', kind: 'code' });
    const since = new Date(Date.now() - 5_000).toISOString();

    // Round 1 -> fix -> commit H2
    const p1Out = path.join(f.workDir, 'p1');
    const p1 = runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0', '--depth-floor', 'full']);
    expect(p1.status, p1.out + p1.err).toBe(EXIT.ok);
    const p1Mf = path.join(p1Out, 'pass-manifest.json');
    const t1 = checkoutTree(f.dir)!;
    completeReadersInStage(f, p1Mf, new Set(['first', 'specialists']), t1);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p1Mf, '--stage', 'red-team']).status).toBe(EXIT.ok);
    completeReadersInStage(f, p1Mf, new Set(['red-team']), t1);
    logReviewRow(f, 'review', {
      pass: 1,
      status: 'issues_found',
      issues_found: 1,
      critical: 1,
      findings: [{ fingerprint: 'src/app.ts:1:r1-bug', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });

    const rev1Head = f.head();
    const rev2 = f.commitFile('src/app.ts', fs.readFileSync(path.join(f.dir, 'src/app.ts'), 'utf8') + 'export const fixedR1 = true;\n', 'fix: round 1');
    const t2 = checkoutTree(f.dir)!;

    // Round 2 (non-gate code PR) Step 9 logs 2 non-security red-team blockers
    const p2Out = path.join(f.workDir, 'p2');
    const p2 = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--',
      '--gate-tagged', '0', '--depth-floor', 'full', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1Head,
    ]);
    expect(p2.status, p2.out + p2.err).toBe(EXIT.ok);
    const p2Mf = path.join(p2Out, 'pass-manifest.json');
    completeReadersInStage(f, p2Mf, new Set(['first', 'specialists']), t2);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'red-team']).status).toBe(EXIT.ok);
    completeReadersInStage(f, p2Mf, new Set(['red-team']), t2);
    logReviewRow(f, 'review', {
      pass: 2,
      status: 'issues_found',
      issues_found: 2,
      critical: 2,
      findings: [
        { fingerprint: 'src/app.ts:2:red-team', severity: 'CRITICAL', action: 'open', blocking: true },
        { fingerprint: 'src/app.ts:3:red-team', severity: 'CRITICAL', action: 'open', blocking: true },
      ],
    });

    // Negative control: unruled Round 2 -> evidence invalid, stage voices refuses PR_ROUND_CAP
    expect(readBranchRoundSummary(f.dir, f.env)!.evidence.valid).toBe(false);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']).status).toBe(EXIT.refused);

    // Negative control: partial ruling (only 1 of 2 ruled) STILL refuses stage voices & resume
    expect(runBin(f, 'gstack-approvals', [
      'rule', '--finding', 'src/app.ts:2:red-team', '--head', rev2.head, '--not-security',
      '--reason', 'non-security false positive on internal helper',
      '--words', 'Rule src/app.ts:2:red-team non-security note',
      '--by', 'Captain Reviewer',
    ]).status).toBe(EXIT.ok);
    expect(readBranchRoundSummary(f.dir, f.env)!.evidence.valid).toBe(false);
    expect(readBranchRoundSummary(f.dir, f.env)!.unresolved_blockers).toEqual(['src/app.ts:3:red-team']);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']).status).toBe(EXIT.refused);

    // Rule the 2nd finding -> unresolved=0, AND inject a pre-fix empty-blocker cap-refusal stop to prove self-healing
    expect(runBin(f, 'gstack-approvals', [
      'rule', '--finding', 'src/app.ts:3:red-team', '--head', rev2.head, '--not-security',
      '--reason', 'non-security false positive on loop bound',
      '--words', 'Rule src/app.ts:3:red-team non-security note',
      '--by', 'Captain Reviewer',
    ]).status).toBe(EXIT.ok);
    recordCapRefusal(f.dir, f.env, {
      reason: `manifest ${p2Mf} already finalized round p2 and branch feat/ruled-r2-voices is at the 2-round cap (2/2)`,
    });

    const sumRuled = readBranchRoundSummary(f.dir, f.env)!;
    expect(sumRuled.rounds).toBe(2);
    expect(sumRuled.unresolved_blockers).toEqual([]);
    expect(sumRuled.evidence.valid).toBe(true);
    expect(sumRuled.evidence.head).toBe(rev2.head);

    // Negative control: dirty working tree invalidates ruled-dispositioned evidence and blocks stage voices
    const appPath = path.join(f.dir, 'src/app.ts');
    const savedApp = fs.readFileSync(appPath, 'utf8');
    fs.writeFileSync(appPath, savedApp + '// dirty\n');
    expect(readBranchRoundSummary(f.dir, f.env)!.evidence.valid).toBe(false);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']).status).toBe(EXIT.refused);
    fs.writeFileSync(appPath, savedApp);

    // Positive: stage --stage voices and resume --reader adversarial-native succeed on clean ruled-dispositioned H2
    const stVoices = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']);
    expect(stVoices.status, stVoices.out + stVoices.err).toBe(EXIT.ok);
    const resVoice = runBin(f, 'gstack-review-dispatch', ['resume', '--manifest', p2Mf, '--reader', 'adversarial-native']);
    expect(resVoice.status, resVoice.out + resVoice.err).toBe(EXIT.ok);
    completeReadersInStage(f, p2Mf, new Set(['voices']), t2);
    const { stagesOut } = judgeAndVerify(f, p2Mf);
    logReviewRow(f, 'adversarial-review', { status: 'clean', pass: 2, findings: [] });

    // Self-healed empty-blocker cap-refusal clears across unresolvedCapStopAt, review-scope summary, and ship-receipt write
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev2.head }).blocked).toBe(false);
    const scopeSum = runBin(f, 'gstack-review-scope', ['summary', '--no-ledger', '--since', since]);
    expect(scopeSum.status, scopeSum.err).toBe(EXIT.ok);
    expect(scopeSum.err).not.toContain('REVIEW_CAP_STOP:');

    const rulingsOut = runBin(f, 'gstack-approvals', ['rulings', '--branch', 'feat/ruled-r2-voices']);
    expect(rulingsOut.status, rulingsOut.err).toBe(EXIT.ok);
    const bodyFile = path.join(f.workDir, 'body.md');
    fs.writeFileSync(bodyFile, `## Summary\n\nRuled Round 2.\n\n${rulingsOut.out}\n`);
    const wr = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'ruled-r2-run',
      '--review-stages', '@' + stagesOut, '--review-ledger', path.join(p2Out, 'review-ledger.jsonl'), '--review-manifest', p2Mf,
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 3, deferred: 0, fixed: 1, noted: 2, rounds: 2 }),
      '--body', bodyFile,
    ]);
    expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);

    // Negative control: unnormalized issues_found with blocking_open=[] and zero rulings stays evidence.valid === false
    const fUnnorm = makeFixture({ branch: 'feat/unnorm-zero-blockers', kind: 'light' });
    expect(runBin(fUnnorm, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fUnnorm.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fUnnorm, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/app.ts:1:f', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    fUnnorm.commitFile('src/app.ts', 'export const v = 2;\n', 'fix: r1');
    expect(runBin(fUnnorm, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fUnnorm.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fUnnorm, 'review', { pass: 2, status: 'issues_found', issues_found: 0, critical: 0, informational: 1, findings: [{ fingerprint: 'src/app.ts:1:n', severity: 'INFORMATIONAL', action: 'noted' }] });
    expect(readBranchRoundSummary(fUnnorm.dir, fUnnorm.env)!.evidence.valid).toBe(false);

    // Negative control: unfinished review (completed: false) with a ruled open finding MUST NOT certify evidence or admit Step 11 voices
    const fInc = makeFixture({ branch: 'feat/incomplete-ruled-block', kind: 'money' });
    expect(runBin(fInc, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fInc.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fInc, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/billing.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    fInc.commitFile('src/billing.ts', 'export const v = 2;\n', 'fix: r1');
    const incP2Out = path.join(fInc.workDir, 'p2');
    expect(runBin(fInc, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', incP2Out, '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const incP2Mf = path.join(incP2Out, 'pass-manifest.json');
    logReviewRow(fInc, 'review', {
      pass: 2,
      status: 'issues_found',
      completed: false,
      converged: false,
      findings: [{ fingerprint: 'src/billing.ts:1:inc-open', severity: 'CRITICAL', action: 'open', blocking: true }],
    });
    const incRule = runBin(fInc, 'gstack-approvals', [
      'rule', '--finding', 'src/billing.ts:1:inc-open', '--head', fInc.head(),
      '--reason', 'ruled on incomplete pass',
      '--words', 'Rule src/billing.ts:1:inc-open note',
      '--by', 'Captain Reviewer',
    ]);
    expect(incRule.status, incRule.out + incRule.err).toBe(EXIT.ok);
    expect(readBranchRoundSummary(fInc.dir, fInc.env)!.evidence.valid).toBe(false);
    expect(runBin(fInc, 'gstack-review-dispatch', ['stage', '--manifest', incP2Mf, '--stage', 'voices']).status).toBe(EXIT.refused);
  }, 120_000);

  test('2. Non-canonical --pass pass-1 & bare --pass 1 normalization, extractPassNumber/isChangedStart backward compatibility, and (head, tree, pass) dedup without collapsing distinct passes', () => {
    expect(normalizePassId('1')).toBe('p1');
    expect(normalizePassId('2')).toBe('p2');
    expect(normalizePassId('0')).toBe('0');
    expect(normalizePassId('pass-1')).toBe('p1');
    expect(normalizePassId('PASS_2')).toBe('p2');
    expect(normalizePassId('pass3')).toBe('p3');
    expect(normalizePassId('run-pass-1')).toBe('run-p1');
    expect(normalizePassId('pass-2-voices')).toBe('p2-voices');
    expect(normalizePassId('bypass-1')).toBe('bypass-1');
    expect(normalizePassId('pass-0')).toBe('pass-0');
    expect(extractPassNumber('1')).toBe(1);
    expect(extractPassNumber('2')).toBe(2);
    expect(extractPassNumber('0')).toBeNull();
    expect(extractPassNumber('pass-1')).toBe(1);
    expect(extractPassNumber('pass_2')).toBe(2);
    expect(extractPassNumber('run-pass-3')).toBe(3);
    expect(extractPassNumber('bypass-1')).toBeNull();

    // Live CLI normalization: --pass pass-1 writes canonical p1 and reconciles to 1/2
    const f = makeFixture({ branch: 'feat/pass-id-norm', kind: 'light' });
    const p1Out = path.join(f.workDir, 'p1');
    const p1 = runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'pass-1', '--', '--gate-tagged', '0']);
    expect(p1.status, p1.out + p1.err).toBe(EXIT.ok);
    const mf = readManifest(path.join(p1Out, 'pass-manifest.json'));
    expect(mf.pass).toBe('p1');
    // Resuming with either --pass pass-1 or --pass p1 succeeds
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'pass-1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/app.ts:1:x', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);

    // Pre-fix backward compatibility: mutate stored pass_id to 'pass-1' AND append a second identical (head, tree, pass=1) row -> still 1/2
    const loc = branchRoundsPath(f.dir, f.env);
    const rawLedger = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    rawLedger.rounds[0].pass_id = 'pass-1';
    fs.writeFileSync(loc.file, JSON.stringify(rawLedger, null, 2) + '\n');
    logReviewRow(f, 'review', { pass: 1, status: 'clean', findings: [] });
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);

    // Negative control: distinct pass=2 on same (head, tree) stays separate -> rounds === 2 (no false collapse)
    logReviewRow(f, 'review', { pass: 2, status: 'clean', findings: [] });
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);

    // Live bare numeric --pass 1 CLI normalization + pre-fix pass_id="1" with isChangedStart (review_binding.state="changed") self-heals to 1/2 with zero duplicate r2
    const fBare = makeFixture({ branch: 'feat/bare-pass-1-changed', kind: 'light' });
    const hStart = fBare.head();
    const tStart = fBare.tree();
    const bareOut = path.join(fBare.workDir, 'bare-p1');
    const bareDispatch = runBin(fBare, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', bareOut, '--pass', '1', '--', '--gate-tagged', '0']);
    expect(bareDispatch.status, bareDispatch.out + bareDispatch.err).toBe(EXIT.ok);
    expect(readManifest(path.join(bareOut, 'pass-manifest.json')).pass).toBe('p1');
    // Resuming with --pass 1 or --pass p1 succeeds
    expect(runBin(fBare, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', bareOut, '--pass', '1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    // Simulate pre-fix ledger holding bare pass_id: "1" in_progress at (hStart, tStart), then a real gstack-review-log --start before fix commit + --finish after commit (review_binding.state="changed")
    const bareStart = runBin(fBare, 'gstack-review-log', ['--start', 'review']);
    expect(bareStart.status, bareStart.out + bareStart.err).toBe(EXIT.ok);
    const bareTok = bareStart.out.trim();
    const bareLoc = branchRoundsPath(fBare.dir, fBare.env);
    const bareLedger = JSON.parse(fs.readFileSync(bareLoc.file, 'utf8'));
    bareLedger.rounds[0].pass_id = '1';
    bareLedger.rounds[0].status = 'in_progress';
    fs.writeFileSync(bareLoc.file, JSON.stringify(bareLedger, null, 2) + '\n');
    const revAfter = fBare.commitFile('src/app.ts', 'export const bareFixed = 2;\n', 'fix: after pass 1 start');
    const bareFin = runBin(fBare, 'gstack-review-log', ['--finish', bareTok, JSON.stringify({
      skill: 'review',
      via: 'ship',
      review_scope: 'frozen',
      pass: 1,
      status: 'issues_found',
      completed: true,
      converged: false,
      findings: [{ fingerprint: 'src/app.ts:1:bare', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    })]);
    expect(bareFin.status, bareFin.out + bareFin.err).toBe(EXIT.ok);
    expect(tStart).not.toBe(revAfter.tree);
    const bareSum = readBranchRoundSummary(fBare.dir, fBare.env)!;
    expect(bareSum.rounds).toBe(1);
    expect(bareSum.records.length).toBe(1);
    expect(bareSum.records[0]!.head).toBe(hStart);
    expect(bareSum.records[0]!.wtree).toBe(revAfter.tree);
    expect(bareSum.records[0]!.status).toBe('stopped');
  }, 60_000);

  test('3. gstack-ship-receipt stub validates/defaults --run, deduplicates sole mismatched started stub, self-heals poisoned external_prior_rounds, and keeps distinct runs fail-closed', () => {
    const f = makeFixture({ branch: 'feat/stub-self-dedup', kind: 'light' });
    const leaseDir = path.join(f.workDir, 'leases');
    const h1 = f.head();
    // Open ship run 'ship-pr-71' while origin points to local bare repo
    const pf = runBin(f, 'gstack-ship-preflight', ['--base', 'main', '--run', 'ship-pr-71'], { ...f.env, GSTACK_LEASE_DIR: leaseDir });
    expect(pf.status, pf.out + pf.err).toBe(EXIT.ok);
    const pr = f.wireOpenPr('71', '## Summary\n\nOpen PR.\n');

    // Omitting --run defaults to the open ship run
    const defStub = runBin(f, 'gstack-ship-receipt', ['stub', '--body', pr.bodyFile], pr.ghEnv);
    expect(defStub.status, defStub.out + defStub.err).toBe(EXIT.ok);
    expect(defStub.out).toContain('RUN_STUB: run=ship-pr-71 status=started');

    // Passing a mismatched budget run ID while ship-pr-71 is open is REFUSED (exit 3)
    const badStub = runBin(f, 'gstack-ship-receipt', [
      'stub', '--body', pr.bodyFile, '--run', 'ship-20261214T142753-da852d',
    ], pr.ghEnv);
    expect(badStub.status).toBe(EXIT.refused);
    expect(badStub.err).toContain('does not match the checkout\'s open /ship run ship-pr-71');

    // Simulate pre-fix poisoned state: 1 local Pass 1 + mismatched budget started stub on PR body + sticky external_prior_rounds=1 + cap-refusal stop
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0'], pr.ghEnv).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/app.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] }, pr.ghEnv);
    const rev2 = f.commitFile('src/app.ts', 'export const fixed = 2;\n', 'fix: after pass 1');

    const mismatchedStubBody = [
      '## Summary',
      '',
      '<!-- gstack:agent-notes -->',
      '<details><summary>Agent notes</summary>',
      '',
      '```gstack-receipt-runs',
      JSON.stringify({ run: 'ship-20261214T142753-da852d', head: rev2.head, status: 'started', at: new Date().toISOString(), review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 } }),
      '```',
      '',
      '</details>',
    ].join('\n') + '\n';
    pr.setBody(mismatchedStubBody);

    const loc = branchRoundsPath(f.dir, f.env);
    const poisoned = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    poisoned.external_prior_rounds = 1;
    poisoned.external_prior_full = 1;
    poisoned.stops.push({
      at: new Date().toISOString(),
      run: 'ship-pr-71',
      head: rev2.head,
      tree: rev2.tree,
      rounds: 2,
      cap: 2,
      reason: 'PR_ROUND_CAP: stale self-double-count from budget stub',
      unresolved_blockers: [],
      evidence_paths: [],
      source: 'cap-refusal',
    });
    fs.writeFileSync(loc.file, JSON.stringify(poisoned, null, 2) + '\n');

    // history reports rounds=1 (final, NOT read-only)
    const hist = runBin(f, 'gstack-ship-receipt', ['history', '--pr', '71', '--base', 'main'], pr.ghEnv);
    expect(hist.status, hist.out + hist.err).toBe(EXIT.ok);
    expect(hist.out).toContain('rounds=1');
    expect(hist.out).toContain('PR_REVIEW_ROUTE: final');

    // Pass 2 self-heals external_prior_rounds from 1 -> 0, supersedes the stale cap-refusal, and dispatches cleanly
    const p2 = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'p2'), '--pass', 'p2', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1,
    ], pr.ghEnv);
    expect(p2.status, p2.out + p2.err).toBe(EXIT.ok);
    const healedLedger = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    expect(healedLedger.external_prior_rounds ?? 0).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);

    // Negative controls for prExternalPriorRounds:
    // (a) distinct completed receipt from another run is NOT deduplicated
    const completedOther = [
      '## Summary',
      '```gstack-receipt-runs',
      JSON.stringify({ run: 'other-run', head: h1, at: new Date().toISOString(), review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 } }),
      '```',
    ].join('\n');
    const extOther = prExternalPriorRounds(completedOther, {
      activeRun: 'ship-pr-71', passedInRun: 1, localRecords: [{ run: 'ship-pr-71', head: h1, round_kind: 'full' }],
    });
    expect(extOther.unmatchedRounds).toBe(1);
    expect(extOther.rounds).toBe(1);

    // (b) abandoned started stub is NOT deduplicated
    const abandonedBody = [
      '## Summary',
      '```gstack-receipt-runs',
      JSON.stringify({ run: 'old-budget-run', head: h1, status: 'started', at: new Date().toISOString(), review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 } }),
      JSON.stringify({ run: 'old-budget-run', head: h1, mark: 'abandoned', by: 'Captain', reason: 'abandoned', at: new Date().toISOString() }),
      '```',
    ].join('\n');
    const extAb = prExternalPriorRounds(abandonedBody, {
      activeRun: 'ship-pr-71', passedInRun: 1, localRecords: [{ run: 'ship-pr-71', head: h1, round_kind: 'full' }],
    });
    expect(extAb.unmatchedRounds).toBe(1);

    // (c) started stub at unrelated head is NOT deduplicated
    const unrelatedHeadBody = [
      '## Summary',
      '```gstack-receipt-runs',
      JSON.stringify({ run: 'other-stub', head: 'd'.repeat(40), status: 'started', at: new Date().toISOString(), review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 } }),
      '```',
    ].join('\n');
    const extUnrel = prExternalPriorRounds(unrelatedHeadBody, {
      activeRun: 'ship-pr-71', passedInRun: 1, localRecords: [{ run: 'ship-pr-71', head: h1, round_kind: 'full' }],
    });
    expect(extUnrel.unmatchedRounds).toBe(1);

    // (d) stub --body <local-draft> MUST NOT lower unrelated external_prior_rounds=2 down to 1 on a 0-local-round checkout
    const fPrior = makeFixture({ branch: 'feat/stub-keeps-prior-2', kind: 'light' });
    const pf2 = runBin(fPrior, 'gstack-ship-preflight', ['--base', 'main', '--run', 'ship-prior-2'], { ...fPrior.env, GSTACK_LEASE_DIR: path.join(fPrior.workDir, 'leases') });
    expect(pf2.status, pf2.out + pf2.err).toBe(EXIT.ok);
    const priorLoc = branchRoundsPath(fPrior.dir, fPrior.env);
    fs.mkdirSync(path.dirname(priorLoc.file), { recursive: true });
    fs.writeFileSync(priorLoc.file, JSON.stringify({
      v: 1, branch: 'feat/stub-keeps-prior-2', slug: priorLoc.slug, updated_at: new Date().toISOString(),
      rounds: [], stops: [], external_prior_rounds: 2, external_prior_full: 2,
    }, null, 2) + '\n');
    const freshDraft = path.join(fPrior.workDir, 'fresh-draft.md');
    fs.writeFileSync(freshDraft, '## Summary\n\nFresh draft body.\n');
    const stubOnDraft = runBin(fPrior, 'gstack-ship-receipt', ['stub', '--body', freshDraft]);
    expect(stubOnDraft.status, stubOnDraft.out + stubOnDraft.err).toBe(EXIT.ok);
    const priorAfterStub = readBranchRoundSummary(fPrior.dir, fPrior.env)!;
    expect(priorAfterStub.rounds).toBe(2);
    expect(JSON.parse(fs.readFileSync(priorLoc.file, 'utf8')).external_prior_rounds).toBe(2);
    const blockedOrdinary = runBin(fPrior, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fPrior.workDir, 'ord-p1'), '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(blockedOrdinary.status).toBe(EXIT.refused);
    expect(blockedOrdinary.out + blockedOrdinary.err).toContain('PR_ROUND_CAP');
  }, 90_000);

  test('4. 0-reader pre-dispatch aborts (cwd/reach guard and cancel + HEAD advance) burn 0 rounds; uncancelled and >=1-reader cancelled rounds stay counted fail-closed', async () => {
    // 4a. Shared-machine worktree/cwd guard aborts BEFORE pass records any round
    const fWt = makeFixture({ branch: 'feat/cwd-guard-zero', kind: 'light' });
    const wtDir = path.join(fWt.workDir, 'wt-sibling');
    fWt.git('worktree', 'add', '-q', '-b', 'feat/cwd-guard-wt', wtDir, 'feat/cwd-guard-zero');
    const wtReal = fs.realpathSync(wtDir);
    const abortOut = path.join(fWt.workDir, 'aborted-p1');
    const h = host(fWt.dir, fWt.env);
    const abortRes = await runPass(h, {
      base: 'main', out: abortOut, pass: 'p1', cwd: wtReal, planFlags: ['--gate-tagged', '0'], logStart: ['review'],
    });
    expect(abortRes).toContain('STOP: readers on the shared machine start in');
    expect(h.creates).toHaveLength(0);
    expect(fs.existsSync(path.join(abortOut, 'pass-manifest.json'))).toBe(false);
    expect(readBranchRoundSummary(wtReal, fWt.env)!.rounds).toBe(0);

    // 4b. gstack-review-dispatch cancel on 0-reader pre-dispatch abort + HEAD advancing burns 0 rounds
    const fCan = makeFixture({ branch: 'feat/cancel-zero-readers', kind: 'light' });
    const p1Out = path.join(fCan.workDir, 'r1-abort');
    expect(runBin(fCan, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mf1 = readManifest(path.join(p1Out, 'pass-manifest.json'));
    // Uncancelled pass with 0 sent STILL counts as 1 round (negative control)
    expect(readBranchRoundSummary(fCan.dir, fCan.env)!.rounds).toBe(1);

    // Cancel all rendered briefs with 0 readers ever dispatched -> retires round cleanly
    for (const r of mf1.readers.filter(x => x.state === 'rendered')) {
      const c = runBin(fCan, 'gstack-review-dispatch', [
        'cancel', '--ledger', mf1.ledger, ...readerRoleArgs(r), '--reason', 'pre-dispatch reach check aborted with 0 readers',
      ]);
      expect(c.status, c.out + c.err).toBe(EXIT.ok);
    }
    // Negative control: retired 0-reader cancelled manifest MUST refuse resume/stage/pass-reuse even below cap on the SAME tree (no uncounted reservation bypass)
    const canMfPath = path.join(p1Out, 'pass-manifest.json');
    const firstCanReader = mf1.readers.find(x => x.file)!;
    const ledgerBeforeResume = fs.readFileSync(mf1.ledger, 'utf8');
    expect(readManifest(canMfPath).retired_zero_readers).toBe(true);
    expect(runBin(fCan, 'gstack-review-dispatch', ['resume', '--manifest', canMfPath, '--reader', firstCanReader.reader]).status).toBe(EXIT.refused);
    expect(runBin(fCan, 'gstack-review-dispatch', ['stage', '--manifest', canMfPath, '--stage', firstCanReader.stage]).status).toBe(EXIT.refused);
    expect(runBin(fCan, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.refused);
    expect(runBin(fCan, 'gstack-review-dispatch', ['render', ...readerRoleArgs(firstCanReader), '--out', path.join(fCan.workDir, 'alt-render'), '--ledger', mf1.ledger, '--base', 'main']).status).toBe(EXIT.refused);
    expect(fs.readFileSync(mf1.ledger, 'utf8')).toBe(ledgerBeforeResume);
    // Even if a rendered event is manually appended to the ledger after retirement, durable retired_zero_readers still blocks reuse/resume
    fs.appendFileSync(mf1.ledger, JSON.stringify({ event: 'rendered', reader: firstCanReader.reader, role: firstCanReader.role, at: new Date().toISOString() }) + '\n');
    expect(runBin(fCan, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.refused);
    expect(runBin(fCan, 'gstack-review-dispatch', ['resume', '--manifest', canMfPath, '--reader', firstCanReader.reader]).status).toBe(EXIT.refused);
    fs.writeFileSync(mf1.ledger, ledgerBeforeResume);

    // Advance HEAD and verify 0 rounds burned
    fCan.commitFile('src/app.ts', 'export const afterAbort = 1;\n', 'feat: advance head after 0-reader cancel');
    expect(readBranchRoundSummary(fCan.dir, fCan.env)!.rounds).toBe(0);

    // Retroactive pre-fix ledger test: re-inject the cancelled 0-reader round into review-rounds/*.json -> reconcileRounds STILL skips it after HEAD advance
    const locCan = branchRoundsPath(fCan.dir, fCan.env);
    const rawCan = JSON.parse(fs.readFileSync(locCan.file, 'utf8'));
    rawCan.rounds.push({
      id: 'dispatch:retro-zero:1',
      round_kind: 'full',
      source: 'dispatch',
      pass_id: 'p1',
      out: fs.realpathSync(p1Out),
      ledger: fs.realpathSync(mf1.ledger),
      merged: path.join(fs.realpathSync(p1Out), 'merged.jsonl'),
      head: mf1.bound_head ?? fCan.head(),
      tree: mf1.bound_tree ?? fCan.tree(),
      started_at: new Date(Date.now() - 10_000).toISOString(),
      status: 'in_progress',
      blocking_open: [],
      evidence_paths: [path.join(fs.realpathSync(p1Out), 'pass-manifest.json')],
    });
    fs.writeFileSync(locCan.file, JSON.stringify(rawCan, null, 2) + '\n');
    expect(readBranchRoundSummary(fCan.dir, fCan.env)!.rounds).toBe(0);

    // Subsequent real Round 1 + fix + Round 2 both succeed cleanly
    const real1Out = path.join(fCan.workDir, 'real-p1');
    expect(runBin(fCan, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', real1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fCan, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/app.ts:1:real', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    fCan.commitFile('src/app.ts', 'export const afterReal1 = 2;\n', 'fix: real round 1');
    const real2Out = path.join(fCan.workDir, 'real-p2');
    expect(runBin(fCan, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', real2Out, '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    expect(readBranchRoundSummary(fCan.dir, fCan.env)!.rounds).toBe(2);

    // 4c. Fail-closed negative control: cancelled round with >=1 dispatched reader MUST stay counted after HEAD advances
    const fDisp = makeFixture({ branch: 'feat/cancel-dispatched-counts', kind: 'light' });
    // Real round 1
    expect(runBin(fDisp, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fDisp.workDir, 'r1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fDisp, 'review', { pass: 1, status: 'clean', findings: [] });
    fDisp.commitFile('src/app.ts', 'export const r2 = 2;\n', 'feat: r2');
    // Round 2 dispatches >=1 reader (sent + marked created) then cancels
    const r2Out = path.join(fDisp.workDir, 'r2');
    expect(runBin(fDisp, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', r2Out, '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mf2 = readManifest(path.join(r2Out, 'pass-manifest.json'));
    const firstRendered = mf2.readers.find(x => x.state === 'rendered')!;
    expect(runBin(fDisp, 'gstack-review-dispatch', ['sent', '--ledger', mf2.ledger, ...readerRoleArgs(firstRendered), '--sent', firstRendered.file!]).status).toBe(EXIT.ok);
    expect(runBin(fDisp, 'gstack-review-dispatch', ['mark', '--manifest', path.join(r2Out, 'pass-manifest.json'), '--reader', firstRendered.reader, '--state', 'intent']).status).toBe(EXIT.ok);
    expect(runBin(fDisp, 'gstack-review-dispatch', ['mark', '--manifest', path.join(r2Out, 'pass-manifest.json'), '--reader', firstRendered.reader, '--state', 'created', '--path', '2']).status).toBe(EXIT.ok);
    for (const r of mf2.readers.filter(x => x.file)) {
      expect(runBin(fDisp, 'gstack-review-dispatch', ['cancel', '--ledger', mf2.ledger, ...readerRoleArgs(r), '--reason', 'aborted after dispatch']).status).toBe(EXIT.ok);
    }
    // Advance HEAD -> cancelled >=1-reader round stays counted -> 2/2 cap refuses Pass 3
    fDisp.commitFile('src/app.ts', 'export const r3 = 3;\n', 'feat: r3');
    expect(readBranchRoundSummary(fDisp.dir, fDisp.env)!.rounds).toBe(2);
    const p3Blocked = runBin(fDisp, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fDisp.workDir, 'r3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(p3Blocked.status).toBe(EXIT.refused);
    expect(p3Blocked.out + p3Blocked.err).toContain('PR_ROUND_CAP');
  }, 120_000);

  test('5. Captain-authorized planned readOnly: true final verification pass at rounds=2/2 binds ship receipt without fix-round churn; all unauthorized/mutated/non-read-only controls fail closed', () => {
    const f = makeFixture({ branch: 'feat/readonly-verify-cap', kind: 'money' });
    // Round 1 fixed -> H2
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/billing.ts:2:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    f.commitFile('src/billing.ts', 'export const basePriceCents = 100;\nexport function charge(cents: number): number { return Math.max(0, cents * 100); }\n', 'fix: round 1');
    // Round 2 fixed -> H3 (rounds=2/2, unreviewed H3)
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 2, status: 'issues_found', findings: [{ fingerprint: 'src/billing.ts:2:r2', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const h2Head = f.head();
    const rev3 = f.commitFile('src/billing.ts', 'export const basePriceCents = 100;\nexport function charge(cents: number): number { return Math.max(0, Math.round(cents * 100)); }\n', 'fix: round 2');
    const t3 = checkoutTree(f.dir)!;

    // Negative 5a: WITHOUT Captain authorization, plan and pass refuse PR_ROUND_CAP (writing prior cap-refusal stop at H3)
    const unauthPlan = JSON.parse(runBin(f, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2', '--json']).out);
    expect(unauthPlan.next.step).toBe('stop');
    expect(unauthPlan.branch_round_cap.blocked).toBe(true);
    expect(unauthPlan.dispatches).toEqual([]);
    const unauthPass = runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'unauth-p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(unauthPass.status).toBe(EXIT.refused);
    expect(unauthPass.out + unauthPass.err).toContain('PR_ROUND_CAP');

    // Negative 5b: gstack self-actor and wrong-HEAD approval rows are rejected
    expect(runBin(f, 'gstack-approvals', [
      'add', '--ask', `Authorize read-only final verification review at ${rev3.head}`,
      '--scope', `read_only_review ${rev3.head}`,
      '--words', 'Self-approved read-only', '--by', 'gstack',
    ]).status).toBe(EXIT.ok);
    expect(readAuthorizedReadOnlyReview(f.dir, f.env, 'feat/readonly-verify-cap', rev3.head)).toBeNull();
    expect(runBin(f, 'gstack-approvals', [
      'add', '--ask', `Authorize read-only final verification review at ${h2Head}`,
      '--scope', `read_only_review ${h2Head}`,
      '--words', 'Wrong head authorization', '--by', 'Captain Reviewer',
    ]).status).toBe(EXIT.ok);
    expect(readAuthorizedReadOnlyReview(f.dir, f.env, 'feat/readonly-verify-cap', rev3.head)).toBeNull();

    // Positive 5c: Captain explicitly authorizes read-only final verification at exact H3
    expect(runBin(f, 'gstack-approvals', [
      'add', '--ask', `Authorize read-only final verification review at ${rev3.head}`,
      '--scope', `read_only_review ${rev3.head}`,
      '--words', 'Authorize one read-only final verification pass on exact H3',
      '--by', 'Captain Reviewer',
    ]).status).toBe(EXIT.ok);
    expect(readAuthorizedReadOnlyReview(f.dir, f.env, 'feat/readonly-verify-cap', rev3.head)).not.toBeNull();

    // Negative control: dirty working tree refuses even with Captain authorization
    const billingFile = path.join(f.dir, 'src/billing.ts');
    const savedBilling = fs.readFileSync(billingFile, 'utf8');
    fs.writeFileSync(billingFile, savedBilling + '// dirty\n');
    const dirtyGate = evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' });
    expect(dirtyGate?.allowed).toBe(false);
    // Negative control: non-readOnly dispatch refuses even with Captain authorization
    fs.writeFileSync(billingFile, savedBilling);
    const nonRoGate = evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: false, base: 'main' });
    expect(nonRoGate?.allowed).toBe(false);

    // Plan honors verified planned readOnly: true final verification
    const roPlanRes = runBin(f, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2', '--json']);
    expect(roPlanRes.status, roPlanRes.err).toBe(EXIT.ok);
    const roPlan = JSON.parse(roPlanRes.out);
    expect(roPlan.next.step).toBe('full');
    expect(roPlan.next.readOnly).toBe(true);
    expect(roPlan.branch_round_cap.blocked).toBe(false);
    expect(roPlan.branch_round_cap.mode).toBe('read-only-verify');
    expect(roPlan.dispatches.length).toBeGreaterThan(0);

    // Dispatch pass admits read-only manifest without incrementing fix-round count (stays 2/2)
    const roOut = path.join(f.workDir, 'ro-verify');
    const roPass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2',
    ]);
    expect(roPass.status, roPass.out + roPass.err).toBe(EXIT.ok);
    expect(roPass.out).toContain('READ_ONLY_VERIFICATION: authorized');
    expect(roPass.out).toContain('READ_ONLY:');
    const roMfPath = path.join(roOut, 'pass-manifest.json');
    expect(readManifest(roMfPath).read_only).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);

    // While read-only pass is still in progress, prior cap-refusal stop is NOT yet cleared (fail-closed)
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev3.head }).blocked).toBe(true);

    // Negative control: forged read_only manifest at another out refuses PR_ROUND_CAP
    const forgedOut = path.join(f.workDir, 'forged-ro');
    fs.mkdirSync(forgedOut, { recursive: true });
    const forgedMf = path.join(forgedOut, 'pass-manifest.json');
    const cloned = JSON.parse(fs.readFileSync(roMfPath, 'utf8'));
    cloned.out = forgedOut;
    cloned.ledger = path.join(forgedOut, 'review-ledger.jsonl');
    fs.writeFileSync(forgedMf, JSON.stringify(cloned));
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', forgedMf, '--stage', 'voices']).status).toBe(EXIT.refused);

    // Complete all stages of the admitted read-only verification pass (including targeted)
    completeReadersInStage(f, roMfPath, new Set(['first', 'specialists']), t3);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', roMfPath, '--stage', 'red-team']).status).toBe(EXIT.ok);
    completeReadersInStage(f, roMfPath, new Set(['red-team']), t3);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', roMfPath, '--stage', 'voices']).status).toBe(EXIT.ok);
    completeReadersInStage(f, roMfPath, new Set(['voices']), t3);
    const { stagesOut, targetedOut } = judgeAndVerify(f, roMfPath);
    logReviewRow(f, 'review', { pass: 3, status: 'clean', findings: [] });
    logReviewRow(f, 'adversarial-review', { pass: 3, status: 'clean', findings: [] });

    // Clean completion certifies H3 evidence without incrementing fix-round churn (rounds === 2) and unblocks receipt write
    const sumAfterRo = readBranchRoundSummary(f.dir, f.env)!;
    expect(sumAfterRo.rounds).toBe(2);
    expect(sumAfterRo.evidence.valid).toBe(true);
    expect(sumAfterRo.evidence.head).toBe(rev3.head);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev3.head }).blocked).toBe(false);

    const bodyFile = path.join(f.workDir, 'ro-body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nVerified read-only final head.\n');
    const wr = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'ro-verify-run',
      '--review-stages', '@' + stagesOut, '--review-ledger', path.join(roOut, 'review-ledger.jsonl'), '--review-manifest', roMfPath,
      '--review-targeted', '@' + targetedOut,
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 2, deferred: 0, fixed: 2, noted: 0, rounds: 2 }),
      '--body', bodyFile,
    ]);
    expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);
    expect(wr.out).toContain('```gstack-ship-receipt');

    // Negative 5d: second read-only pass on H3 refuses, and code edit to H4 invalidates evidence & refuses PR_ROUND_CAP
    const secondRo = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'ro-verify-2'), '--pass', 'p4-ro', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2',
    ]);
    expect(secondRo.status).toBe(EXIT.refused);
    f.commitFile('src/billing.ts', savedBilling + 'export const afterRoEdit = 1;\n', 'feat: edit after read-only pass');
    expect(readBranchRoundSummary(f.dir, f.env)!.evidence.valid).toBe(false);
    const afterEditPass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.workDir, 'ro-after-edit'), '--pass', 'p5-ro', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2',
    ]);
    expect(afterEditPass.status).toBe(EXIT.refused);
    expect(afterEditPass.out + afterEditPass.err).toContain('PR_ROUND_CAP');
  }, 120_000);

  test('6. Orphaned start closed as stopped/completed=false/movedCommit=true at H7 does not steal H5 voice blockers; early --review-ledger passes targetedAtHead; active H7 voice blocker still blocks fail-closed', () => {
    const f = makeFixture({ branch: 'feat/stopped-moved-voice', kind: 'money' });
    // H5: Round 1 completed review + sibling codex-review voice blocker (fixed in H6)
    const h5 = f.head();
    const t5 = f.tree();
    const p1Dir = path.join(f.workDir, 'p1');
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Dir, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const orphanStart = runBin(f, 'gstack-review-log', ['--start', 'review']);
    expect(orphanStart.status).toBe(EXIT.ok);
    const orphanToken = orphanStart.out.trim();
    expect(runBin(f, 'gstack-review-dispatch', ['mark', '--manifest', path.join(p1Dir, 'pass-manifest.json'), '--log-start', 'pass:review#orphan', '--token', orphanToken]).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', {
      pass: 1,
      status: 'issues_found',
      findings: [{ fingerprint: 'src/billing.ts:2:h5-core', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });
    logReviewRow(f, 'codex-review', {
      pass: 1,
      status: 'issues_found',
      findings: [{ fingerprint: 'src/billing.ts:2:h5-voice-blocker', severity: 'CRITICAL', action: 'open', blocking: true }],
    });

    // H6: fix H5 blockers, complete Round 2 clean (with full ledger)
    const rev6 = f.commitFile('src/billing.ts', 'export const basePriceCents = 100;\nexport function charge(cents: number): number { return Math.max(0, cents * 100); }\n', 'fix: resolve h5 blockers');
    const t6Line = checkoutTree(f.dir)!;
    const p2Out = path.join(f.workDir, 'p2');
    expect(runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h5,
    ]).status).toBe(EXIT.ok);
    const p2Mf = path.join(p2Out, 'pass-manifest.json');
    completeReadersInStage(f, p2Mf, new Set(['first', 'specialists']), t6Line);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'red-team']).status).toBe(EXIT.ok);
    completeReadersInStage(f, p2Mf, new Set(['red-team']), t6Line);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'voices']).status).toBe(EXIT.ok);
    completeReadersInStage(f, p2Mf, new Set(['voices']), t6Line);
    judgeAndVerify(f, p2Mf);
    logReviewRow(f, 'review', { pass: 2, status: 'clean', findings: [] });
    logReviewRow(f, 'adversarial-review', { pass: 2, status: 'clean', findings: [] });

    // H7: small post-review edit ruled by owner + close the orphaned H5 start token at H7 as stopped/completed=false/movedCommit=true + prior cap-refusal
    const rev7 = f.commitFile('src/billing.ts', 'export const basePriceCents = 100;\nexport function charge(cents: number): number { return Math.max(0, Math.floor(cents * 100)); }\n', 'fix: ruled h7 tweak');
    const t7Line = checkoutTree(f.dir)!;
    expect(runBin(f, 'gstack-review-log', ['--finish', orphanToken, JSON.stringify({
      skill: 'review', via: 'ship', review_scope: 'frozen', status: 'stopped', completed: false, converged: false, findings: [],
    })]).status).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-approvals', [
      'rule', '--finding', 'edit:src/billing.ts', '--head', rev7.head,
      '--reason', 'integer cents floor ruled safe',
      '--words', 'Ship edit:src/billing.ts as ruled edit with fresh targeted read',
      '--by', 'Captain Reviewer',
    ]).status).toBe(EXIT.ok);
    recordCapRefusal(f.dir, f.env, { reason: 'PR_ROUND_CAP: prior stop before ruled edit' });

    // Positive: H5 voice blocker stays on H5 (NOT stolen onto H7), so unresolved_blockers is empty and NEXT: targeted is allowed
    const sumH7 = readBranchRoundSummary(f.dir, f.env)!;
    expect(sumH7.unresolved_blockers).toEqual([]);
    const gateTarg = evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'targeted', base: 'main' });
    expect(gateTarg?.allowed).toBe(true);
    expect(gateTarg?.mode).toBe('non-round');

    // Positive: checkStageTreeCarry(H6 -> H7, targetedAtHead: true) returns ok: true, mode: 'ruled_edits'
    const carried = checkStageTreeCarry({
      workdir: f.dir, base: 'main', head: rev7.head,
      recordedTree: `${rev6.tree} ${fs.realpathSync(f.dir)}`,
      expectedTree: t7Line,
      workdirClean: true,
      readerRole: 'targeted',
      targetedAtHead: true,
      env: f.env,
    });
    expect(carried.ok).toBe(true);
    if (carried.ok) expect(carried.mode).toBe('ruled_edits');

    // Positive: early --review-ledger carry on gstack-ship-receipt write passes targetedAtHead and writes receipt cleanly
    const freshTargetedCli = {
      classes: ['money'],
      rules: TARGETED_RULES,
      brief_sha: targetedBriefSha(),
      status: 'done' as const,
      findings: 0,
      raised_by: 'targeted',
      head: rev7.head,
    };
    const freshTargeted = {
      ...freshTargetedCli,
      product_patch_id: f.patchId('HEAD'),
    };
    const rulingsH7 = runBin(f, 'gstack-approvals', ['rulings', '--branch', 'feat/stopped-moved-voice']);
    expect(rulingsH7.status, rulingsH7.err).toBe(EXIT.ok);
    const bodyH7 = path.join(f.workDir, 'h7-body.md');
    fs.writeFileSync(bodyH7, `## Summary\n\nRuled H7 edit with fresh targeted review.\n\n${rulingsH7.out}\n`);
    const wrH7 = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'h7-ruled-run',
      '--ledger', path.join(p2Out, 'review-ledger.jsonl'),
      '--review-ledger', path.join(p2Out, 'review-ledger.jsonl'), '--review-manifest', p2Mf,
      '--review-targeted', JSON.stringify(freshTargetedCli),
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, fixed: 1, noted: 0, rounds: 2 }),
      '--body', bodyH7,
    ]);
    expect(wrH7.status, wrH7.out + wrH7.err).toBe(EXIT.ok);

    // Negative control: genuine active voice blocker on H7 MUST still block fail-closed
    logReviewRow(f, 'codex-review', {
      pass: 2,
      status: 'issues_found',
      findings: [{ fingerprint: 'src/billing.ts:2:h7-live-blocker', severity: 'CRITICAL', action: 'open', blocking: true }],
    });
    const sumBlocked = readBranchRoundSummary(f.dir, f.env)!;
    expect(sumBlocked.unresolved_blockers).toContain('src/billing.ts:2:h7-live-blocker');
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'targeted', base: 'main' })?.allowed).toBe(false);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev7.head, base: 'main', reviewTargeted: freshTargeted }).blocked).toBe(true);
    expect(t5).toBeTruthy();
  }, 120_000);

  test('7. Post-cap owner-authorized read_only_review admits descendant modified-file (4 stale blockers) and deleted-file fixes while keeping same-tree, unapproved, and current-head blockers fail-closed', () => {
    // 7A: Modified-file counterfactual (4 stale prior-head blockers carried from H2 onto repaired H3)
    const f = makeFixture({ branch: 'feat/post-cap-readonly-modified', kind: 'money' });
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/billing.ts:2:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    f.commitFile('src/billing.ts', 'export const basePriceCents = 100;\nexport function charge(cents: number): number { return Math.max(0, cents * 100); }\n', 'fix: round 1');

    const h2Head = f.head();
    const h2Tree = f.tree();
    const staleBlockers = [
      { fingerprint: 'src/billing.ts:2:security', category: 'security', specialist: 'red-team', ledger_id: 'p2/red-team#1', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'red-team' },
      { fingerprint: 'src/billing.ts:2:bounds', category: 'correctness', specialist: 'correctness', ledger_id: 'p2/correctness#1', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'correctness' },
      { fingerprint: 'src/billing.ts:1:rounding', category: 'correctness', specialist: 'correctness', ledger_id: 'p2/correctness#2', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'correctness' },
      { fingerprint: 'src/billing.ts:2:nan-guard', category: 'correctness', specialist: 'adversarial', ledger_id: 'p2/adversarial#1', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'adversarial' },
    ];
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 2, status: 'issues_found', converged: false, findings: staleBlockers });
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p3-on-h2'), '--pass', 'p3', '--', '--gate-tagged', '0']).status).toBe(EXIT.refused);

    // Negative 7a: empty commit sharing broken H2 tree refuses even with exact-HEAD read_only_review approval
    f.git('commit', '--allow-empty', '-qm', 'empty commit on broken tree');
    const emptyHead = f.head();
    expect(f.tree()).toBe(h2Tree);
    expect(runBin(f, 'gstack-approvals', [
      'add', '--ask', 'Authorize read-only verification on ' + emptyHead,
      '--scope', 'read_only_review ' + emptyHead,
      '--words', 'Verify empty commit', '--by', 'Captain Reviewer',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // Commit genuine fix on descendant commit H3 (new tree T3 !== T2)
    const rev3 = f.commitFile('src/billing.ts', 'export const basePriceCents = 100;\nexport function charge(cents: number): number { return Number.isFinite(cents) ? Math.max(0, Math.round(cents * 100)) : 0; }\n', 'fix: validate finite cents before charge');
    expect(rev3.tree).not.toBe(h2Tree);
    const t3 = checkoutTree(f.dir)!;

    // Counterfactual: WITHOUT approval, plan & pass refuse PR_ROUND_CAP (recording a pre-auth cap-refusal stop at H3 carrying the 4 stale H2 blockers)
    const unauthPlan = JSON.parse(runBin(f, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2', '--json']).out);
    expect(unauthPlan.next.step).toBe('stop');
    expect(unauthPlan.branch_round_cap.blocked).toBe(true);
    const unauthPass = runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'unauth-h3'), '--pass', 'p3-unauth', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']);
    expect(unauthPass.status).toBe(EXIT.refused);
    expect(unauthPass.out + unauthPass.err).toContain('PR_ROUND_CAP');

    // Negative 7b: gstack self-actor and wrong-HEAD approvals still refuse
    expect(runBin(f, 'gstack-approvals', ['add', '--ask', 'Self-approve ' + rev3.head, '--scope', 'read_only_review ' + rev3.head, '--words', 'Self approved', '--by', 'gstack']).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);
    expect(runBin(f, 'gstack-approvals', ['add', '--ask', 'Wrong head ' + h2Head, '--scope', 'read_only_review ' + h2Head, '--words', 'Approve old head', '--by', 'Captain Reviewer']).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // Positive 7c: authentic owner read_only_review <H3> admits plan & pass despite 4 stale prior-head blockers + pre-auth cap-refusal stop at H3
    expect(runBin(f, 'gstack-approvals', [
      'add', '--ask', 'Authorize read-only verification on ' + rev3.head,
      '--scope', 'read_only_review ' + rev3.head,
      '--words', 'Authorize one read-only final verification review on repaired head',
      '--by', 'Captain Reviewer',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, blockingOpen: true, base: 'main' })?.allowed).toBe(false);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: false, base: 'main' })?.allowed).toBe(false);

    const roGate = evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' });
    expect(roGate?.allowed).toBe(true);
    expect(roGate?.mode).toBe('read-only-verify');

    const roPlanRes = runBin(f, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2', '--json']);
    expect(roPlanRes.status, roPlanRes.err).toBe(EXIT.ok);
    const roPlan = JSON.parse(roPlanRes.out);
    expect(roPlan.next.step).toBe('full');
    expect(roPlan.next.readOnly).toBe(true);
    expect(roPlan.branch_round_cap.blocked).toBe(false);
    expect(roPlan.branch_round_cap.mode).toBe('read-only-verify');
    expect(roPlan.dispatches.length).toBeGreaterThan(0);

    const roOut = path.join(f.workDir, 'ro-h3');
    const roPass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2',
    ]);
    expect(roPass.status, roPass.out + roPass.err).toBe(EXIT.ok);
    expect(roPass.out).toContain('READ_ONLY_VERIFICATION: authorized');
    const roMfPath = path.join(roOut, 'pass-manifest.json');
    expect(readManifest(roMfPath).read_only).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev3.head }).blocked).toBe(true);

    // Complete Step 9 clean BEFORE Step 11 voices -> stage --stage voices succeeds despite pre-auth cap-refusal stop at H3
    completeReadersInStage(f, roMfPath, new Set(['first', 'specialists']), t3);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', roMfPath, '--stage', 'red-team']).status).toBe(EXIT.ok);
    completeReadersInStage(f, roMfPath, new Set(['red-team']), t3);
    logReviewRow(f, 'review', { pass: 3, range_base: null, status: 'clean', findings: [] });
    const stageVoices = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', roMfPath, '--stage', 'voices']);
    expect(stageVoices.status, stageVoices.out + stageVoices.err).toBe(EXIT.ok);
    completeReadersInStage(f, roMfPath, new Set(['voices']), t3);
    const { stagesOut, targetedOut } = judgeAndVerify(f, roMfPath);
    logReviewRow(f, 'adversarial-review', { pass: 3, status: 'clean', findings: [] });

    const sumClean = readBranchRoundSummary(f.dir, f.env)!;
    expect(sumClean.rounds).toBe(2);
    expect(sumClean.unresolved_blockers).toEqual([]);
    expect(sumClean.evidence.valid).toBe(true);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev3.head }).blocked).toBe(false);

    const bodyFile = path.join(f.workDir, 'h3-body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nVerified read-only descendant fix.\n');
    const wr = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'ro-mod-run',
      '--review-stages', '@' + stagesOut, '--review-ledger', path.join(roOut, 'review-ledger.jsonl'), '--review-manifest', roMfPath,
      '--review-targeted', '@' + targetedOut,
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 4, deferred: 0, fixed: 4, noted: 0, rounds: 2 }),
      '--body', bodyFile,
    ]);
    expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);

    // Negative 7d: second read-only pass at H3 refuses; post-RO edit H4 with novel cap-refusal blocker, derived issues_open voice row, same-tree H5, or source=stop all fail closed
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'ro-h3-dup'), '--pass', 'p4-ro', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']).status).toBe(EXIT.refused);
    const rev4 = f.commitFile('src/billing.ts', 'export const basePriceCents = 100;\nexport function charge(cents: number): number { return Number.isFinite(cents) ? Math.max(0, Math.round(cents * 100)) + 1 : 0; }\n', 'feat: post-ro edit');
    expect(runBin(f, 'gstack-approvals', ['add', '--ask', 'ro-h4', '--words', 'approved read_only_review ' + rev4.head, '--by', 'Captain Fixture (FX-1)', '--scope', 'read_only_review ' + rev4.head]).status).toBe(EXIT.ok);

    const fLoc = readBranchRoundSummary(f.dir, f.env)!;
    const rawL = JSON.parse(fs.readFileSync(fLoc.file, 'utf8'));
    rawL.stops.push({ at: new Date().toISOString(), head: rev4.head, tree: rev4.tree, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/billing.ts:2:novel-h4-blocker'], evidence_paths: [fLoc.review_log], source: 'cap-refusal' });
    fs.writeFileSync(fLoc.file, JSON.stringify(rawL, null, 2) + '\n');
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // Replace with real source='stop' at H4 carrying prior-head blocker -> still fails closed (only pre-auth cap-refusal skips copied prior blockers)
    rawL.stops[rawL.stops.length - 1] = { at: new Date().toISOString(), head: rev4.head, tree: rev4.tree, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/billing.ts:2:bounds'], evidence_paths: [fLoc.review_log], source: 'stop' };
    fs.writeFileSync(fLoc.file, JSON.stringify(rawL, null, 2) + '\n');
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // Remove H4 stop and log a derived issues_open voice row on H4 -> still fails closed on H4 AND empty same-tree H5
    rawL.stops.pop();
    fs.writeFileSync(fLoc.file, JSON.stringify(rawL, null, 2) + '\n');
    fs.appendFileSync(fLoc.review_log, JSON.stringify({ skill: 'adversarial-review', via: 'ship', commit_full: rev4.head, tree: rev4.tree, status: 'issues_open', findings_open: 1, timestamp: new Date().toISOString() }) + '\n');
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);
    f.git('commit', '--allow-empty', '-qm', 'empty commit on failing H4 tree');
    const h5 = f.head();
    expect(runBin(f, 'gstack-approvals', ['add', '--ask', 'ro-h5', '--words', 'approved read_only_review ' + h5, '--by', 'Captain Fixture (FX-1)', '--scope', 'read_only_review ' + h5]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 7B: Deleted-file prior-head blocker (Pass 2 flags a file that H3 deletes completely)
    const fd = makeFixture({ branch: 'feat/post-cap-readonly-deleted', kind: 'code' });
    fd.commitFile('src/deprecated.ts', 'export const unsafe = true;\n', 'feat: add deprecated file');
    expect(runBin(fd, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fd.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fd, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/deprecated.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    fd.commitFile('src/deprecated.ts', 'export const unsafe = false;\n', 'fix: round 1');

    expect(runBin(fd, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fd.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fd, 'review', {
      pass: 2, status: 'issues_found', converged: false,
      findings: [{ fingerprint: 'src/deprecated.ts:1:security', category: 'security', severity: 'CRITICAL', action: 'open', blocking: true }],
    });
    // Descendant fix deletes src/deprecated.ts completely
    fd.git('rm', '-q', 'src/deprecated.ts');
    fd.git('commit', '-qm', 'fix: delete deprecated unsafe file');
    const delHead = fd.head();
    const delTree = fd.tree();

    // Pre-auth pass records cap-refusal carrying deleted-file blocker
    expect(runBin(fd, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fd.workDir, 'pre-del'), '--pass', 'p3-pre', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']).status).toBe(EXIT.refused);
    expect(readBranchRoundSummary(fd.dir, fd.env)!.unresolved_blockers).toContain('src/deprecated.ts:1:security');

    // Owner authorizes read_only_review <delHead> -> admits verification despite deleted-file prior-head blocker
    expect(runBin(fd, 'gstack-approvals', ['add', '--ask', 'ro-del', '--words', 'Approve read-only verification after file deletion', '--by', 'Captain Reviewer', '--scope', 'read_only_review ' + delHead]).status).toBe(EXIT.ok);
    const delGate = evaluateDispatchGate(fd.dir, fd.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' });
    expect(delGate?.allowed).toBe(true);
    expect(delGate?.mode).toBe('read-only-verify');

    const delOut = path.join(fd.workDir, 'ro-del');
    const delPass = runBin(fd, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', delOut, '--pass', 'p3-del', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']);
    expect(delPass.status, delPass.out + delPass.err).toBe(EXIT.ok);
    logReviewRow(fd, 'review', { pass: 3, range_base: null, status: 'clean', findings: [] });
    logReviewRow(fd, 'adversarial-review', { pass: 3, status: 'clean', findings: [] });
    const delClean = readBranchRoundSummary(fd.dir, fd.env)!;
    expect(delClean.rounds).toBe(2);
    expect(delClean.unresolved_blockers).toEqual([]);
    expect(delClean.evidence.valid).toBe(true);
    expect(delClean.evidence.tree).toBe(delTree);
    expect(unresolvedCapStopAt(fd.dir, fd.env, { head: delHead }).blocked).toBe(false);

    // 7C: Unrelated-file descendant commit (leaving blocking file untouched) AND non-descendant commit stay fail-closed for post-cap read_only_review
    const fu = makeFixture({ branch: 'feat/post-cap-untouched-file', kind: 'code' });
    const uh1 = fu.head();
    const ut1 = fu.tree();
    const unrelatedRev = fu.commitFile('docs/NOTE.md', 'unrelated doc change\n', 'docs: unrelated');
    expect(runBin(fu, 'gstack-approvals', ['add', '--ask', 'ro-unrel', '--words', 'approve ro unrelated', '--by', 'Captain Reviewer', '--scope', 'read_only_review ' + unrelatedRev.head]).status).toBe(EXIT.ok);
    const uLoc = branchRoundsPath(fu.dir, fu.env);
    fs.mkdirSync(path.dirname(uLoc.file), { recursive: true });
    const uNow = Date.now() - 10_000;
    fs.writeFileSync(uLoc.file, JSON.stringify({
      v: 1, branch: 'feat/post-cap-untouched-file', slug: uLoc.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'u1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: uh1, tree: ut1, wtree: ut1, started_at: new Date(uNow).toISOString(), completed_at: new Date(uNow + 1000).toISOString(), status: 'issues_found', blocking_open: ['src/app.ts:1:r1'], evidence_paths: [] },
        { id: 'u2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: uh1, tree: ut1, wtree: ut1, started_at: new Date(uNow + 2000).toISOString(), completed_at: new Date(uNow + 3000).toISOString(), status: 'issues_found', blocking_open: ['src/app.ts:1:untouched-blocker'], evidence_paths: [] },
      ],
      stops: [
        { at: new Date(uNow + 4000).toISOString(), head: uh1, tree: ut1, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:untouched-blocker'], evidence_paths: [], source: 'cap-refusal' },
      ],
    }, null, 2) + '\n');
    expect(readBranchRoundSummary(fu.dir, fu.env)!.rounds).toBe(2);
    expect(evaluateDispatchGate(fu.dir, fu.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);
    // Fixing src/app.ts on descendant commit admits read_only_review
    const fixedRev = fu.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 99; }\n', 'fix: touch blocking file');
    expect(runBin(fu, 'gstack-approvals', ['add', '--ask', 'ro-fixed', '--words', 'approve ro fixed', '--by', 'Captain Reviewer', '--scope', 'read_only_review ' + fixedRev.head]).status).toBe(EXIT.ok);
    const fixedGate = evaluateDispatchGate(fu.dir, fu.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' });
    expect(fixedGate?.allowed).toBe(true);
    expect(fixedGate?.mode).toBe('read-only-verify');
    // Non-descendant reset (abandoning uh1) fails closed even if src/app.ts differs
    fu.git('reset', '--hard', 'origin/main');
    const divergedRev = fu.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 123; }\n', 'feat: rewritten history');
    expect(runBin(fu, 'gstack-approvals', ['add', '--ask', 'ro-div', '--words', 'approve ro diverged', '--by', 'Captain Reviewer', '--scope', 'read_only_review ' + divergedRev.head]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fu.dir, fu.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 7D: Post-cap read_only dispatch finding B_new after stale pre-auth cap-refusal carrying B_old clears cleanly once owner rules B_new
    const fRuledRo = makeFixture({ branch: 'feat/post-cap-ro-ruled-new', kind: 'code' });
    const rrH2 = fRuledRo.head();
    const rrT2 = fRuledRo.tree();
    const rrH3 = fRuledRo.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 55; }\n', 'fix: resolve B_old');
    expect(runBin(fRuledRo, 'gstack-approvals', ['rule', '--finding', 'src/app.ts:1:b-new', '--head', rrH3.head, '--reason', 'ruled new finding', '--words', 'approved b-new', '--by', 'Captain Reviewer']).status).toBe(EXIT.ok);
    const rrLoc = branchRoundsPath(fRuledRo.dir, fRuledRo.env);
    fs.mkdirSync(path.dirname(rrLoc.file), { recursive: true });
    const rrMs = Date.now() - 10_000;
    fs.writeFileSync(rrLoc.file, JSON.stringify({
      v: 1, branch: 'feat/post-cap-ro-ruled-new', slug: rrLoc.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: rrH2, tree: rrT2, wtree: rrT2, started_at: new Date(rrMs).toISOString(), completed_at: new Date(rrMs + 1000).toISOString(), status: 'issues_found', blocking_open: ['src/app.ts:1:b-old'], evidence_paths: [] },
        { id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: rrH2, tree: rrT2, wtree: rrT2, started_at: new Date(rrMs + 2000).toISOString(), completed_at: new Date(rrMs + 3000).toISOString(), status: 'issues_found', blocking_open: ['src/app.ts:1:b-old'], evidence_paths: [] },
        { id: 'r3-ro', round_kind: 'full', source: 'dispatch', read_only: true, read_only_approval: 'ro-1', pass_id: 'p3', head: rrH3.head, tree: rrH3.tree, wtree: rrH3.tree, started_at: new Date(rrMs + 6000).toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [] },
      ],
      stops: [
        { at: new Date(rrMs + 5000).toISOString(), head: rrH3.head, tree: rrH3.tree, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:b-old'], evidence_paths: [], source: 'cap-refusal' },
      ],
    }, null, 2) + '\n');
    fs.writeFileSync(rrLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 3, review_scope: 'frozen',
      status: 'issues_found', completed: true, converged: false,
      commit_full: rrH3.head, tree: rrH3.tree, wtree: rrH3.tree,
      review_binding: { state: 'verified', start_wtree: rrH3.tree, end_wtree: rrH3.tree, started_at: new Date(rrMs + 6100).toISOString() },
      timestamp: new Date(rrMs + 6500).toISOString(),
      findings: [{ fingerprint: 'src/app.ts:1:b-new', severity: 'CRITICAL', action: 'open', blocking: true }],
    }) + '\n');
    const rrSum = readBranchRoundSummary(fRuledRo.dir, fRuledRo.env)!;
    expect(rrSum.rounds).toBe(2);
    expect(rrSum.unresolved_blockers).toEqual([]);
    expect(rrSum.evidence.valid).toBe(true);
    expect(unresolvedCapStopAt(fRuledRo.dir, fRuledRo.env, { head: rrH3.head }).blocked).toBe(false);
  }, 120_000);

  test('8. reconcileRounds enforces timestamp ordering with safe whole-second truncation, blocks cross-head/cross-pass tree hijacking, blocks role confusion, and prevents dupPass clean overwrite', () => {
    // 8a: stopTs strictly between timestamp-less clean review started_at and --skip-record NEVER clears unresolvedCapStopAt
    const f = makeFixture({ branch: 'feat/reconcile-ts-guards', kind: 'code' });
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/app.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const rev2 = f.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 10; }\n', 'fix: r1');
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);

    const loc = branchRoundsPath(f.dir, f.env);
    const t0 = Date.now() - 10_000;
    const revStartedIso = new Date(t0).toISOString();
    const stopBetweenIso = new Date(t0 + 4_000).toISOString();
    // Backdate round 2 dispatch start and write a timestamp-less clean review row (missing timestamp)
    const l8a = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    l8a.rounds[1].started_at = revStartedIso;
    l8a.stops.push({ at: stopBetweenIso, head: rev2.head, tree: rev2.tree, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:late-security'], evidence_paths: [loc.reviewLog], source: 'stop' });
    fs.writeFileSync(loc.file, JSON.stringify(l8a, null, 2) + '\n');
    fs.appendFileSync(loc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen',
      status: 'clean', completed: true, converged: true,
      commit: rev2.head.slice(0, 7), commit_full: rev2.head, tree: rev2.tree, wtree: rev2.tree,
      review_binding: { state: 'verified', start_wtree: rev2.tree, end_wtree: rev2.tree, started_at: revStartedIso },
      findings: [],
    }) + '\n');
    // --skip-record runs at Date.now() > stopBetweenIso > revStartedIso
    expect(runBin(f, 'gstack-review-log', ['--skip-record', '--skill', 'codex-review', '--reason', 'test-skip']).status).toBe(EXIT.ok);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev2.head }).blocked).toBe(true);

    // 8b: Pre-stop timestamp-less clean review at (H2, T2) CANNOT hijack a newly admitted 0-reader read_only dispatch at same-tree H3
    const fHijack = makeFixture({ branch: 'feat/reconcile-no-hijack', kind: 'code' });
    const h2 = fHijack.head();
    const t2 = fHijack.tree();
    fHijack.git('commit', '--allow-empty', '-qm', 'empty commit H3 sharing tree T2');
    const h3 = fHijack.head();
    expect(fHijack.tree()).toBe(t2);
    const hLoc = branchRoundsPath(fHijack.dir, fHijack.env);
    fs.mkdirSync(path.dirname(hLoc.file), { recursive: true });
    const baseMs = Date.now() - 20_000;
    fs.writeFileSync(hLoc.file, JSON.stringify({
      v: 1, branch: 'feat/reconcile-no-hijack', slug: hLoc.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'd1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: h2, tree: t2, wtree: t2, started_at: new Date(baseMs).toISOString(), completed_at: new Date(baseMs + 1000).toISOString(), status: 'issues_found', blocking_open: ['src/app.ts:1:x'], evidence_paths: [] },
        { id: 'd2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: h2, tree: t2, wtree: t2, started_at: new Date(baseMs + 2000).toISOString(), completed_at: new Date(baseMs + 3000).toISOString(), status: 'issues_found', blocking_open: ['src/app.ts:1:x'], evidence_paths: [] },
        { id: 'd3-ro', round_kind: 'full', source: 'dispatch', read_only: true, read_only_approval: 'a-1', pass_id: 'p3-ro', head: h3, tree: t2, wtree: t2, started_at: new Date(baseMs + 10_000).toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [] },
      ],
      stops: [
        { at: new Date(baseMs + 5000).toISOString(), head: h3, tree: t2, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:x'], evidence_paths: [], source: 'stop' },
      ],
    }, null, 2) + '\n');
    // Append pre-stop timestamp-less clean review at (H2, T2) (and a cross-pass row with timestamp before d3-ro)
    fs.writeFileSync(hLoc.reviewLog, [
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, status: 'clean', completed: true, converged: true, commit_full: h2, tree: t2, wtree: t2, review_binding: { state: 'verified', start_wtree: t2, end_wtree: t2 }, findings: [] }),
      JSON.stringify({ skill: 'review', via: 'ship', pass: 2, timestamp: new Date(baseMs + 4000).toISOString(), status: 'clean', completed: true, converged: true, commit_full: h2, tree: t2, wtree: t2, review_binding: { state: 'verified', start_wtree: t2, end_wtree: t2, started_at: new Date(baseMs + 3500).toISOString() }, findings: [] }),
    ].join('\n') + '\n');
    const hSum = readBranchRoundSummary(fHijack.dir, fHijack.env)!;
    const roRec = hSum.records.find(r => r.id === 'd3-ro')!;
    expect(roRec.status).toBe('in_progress');
    expect(roRec.completed_at).toBeUndefined();
    expect(unresolvedCapStopAt(fHijack.dir, fHijack.env, { head: h3 }).blocked).toBe(true);

    // 8c: Whole-second truncated timestamp in the same second as ms-precision dispatch started_at & stop.at reconciles cleanly
    const fSec = makeFixture({ branch: 'feat/reconcile-whole-second', kind: 'code' });
    const sh1 = fSec.head();
    const st1 = fSec.tree();
    const sLoc = branchRoundsPath(fSec.dir, fSec.env);
    fs.mkdirSync(path.dirname(sLoc.file), { recursive: true });
    fs.writeFileSync(sLoc.file, JSON.stringify({
      v: 1, branch: 'feat/reconcile-whole-second', slug: sLoc.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'd-sec', round_kind: 'full', source: 'dispatch', read_only: true, pass_id: 'p3', head: sh1, tree: st1, wtree: st1, started_at: '2026-12-15T18:00:00.750Z', status: 'in_progress', blocking_open: [], evidence_paths: [] },
      ],
      stops: [
        { at: '2026-12-15T18:00:00.500Z', head: sh1, tree: st1, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:old'], evidence_paths: [], source: 'cap-refusal' },
      ],
    }, null, 2) + '\n');
    fs.writeFileSync(sLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 3, timestamp: '2026-12-15T18:00:00Z',
      status: 'clean', completed: true, converged: true, commit_full: sh1, tree: st1, wtree: st1,
      review_binding: { state: 'verified', start_wtree: st1, end_wtree: st1, started_at: '2026-12-15T18:00:00.800Z' },
      findings: [],
    }) + '\n');
    const secSum = readBranchRoundSummary(fSec.dir, fSec.env)!;
    const secRec = secSum.records.find(r => r.id === 'd-sec')!;
    expect(secRec.status).toBe('clean');
    expect(secSum.unresolved_blockers).toEqual([]);
    expect(secSum.evidence.valid).toBe(true);
    expect(unresolvedCapStopAt(fSec.dir, fSec.env, { head: sh1 }).blocked).toBe(false);

    // 8d: Non-voice skill=review NEVER hijacks voices_only=true dispatch, AND duplicate pass=2 clean row NEVER overwrites finalized issues_found pre-stop dispatch into clean
    const fRole = makeFixture({ branch: 'feat/reconcile-role-and-dup', kind: 'code' });
    const rh1 = fRole.head();
    const rt1 = fRole.tree();
    const rLoc = branchRoundsPath(fRole.dir, fRole.env);
    fs.mkdirSync(path.dirname(rLoc.file), { recursive: true });
    const rBase = Date.now() - 10_000;
    fs.writeFileSync(rLoc.file, JSON.stringify({
      v: 1, branch: 'feat/reconcile-role-and-dup', slug: rLoc.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'v1', round_kind: 'full', source: 'dispatch', voices_only: true, pass_id: 'p1', head: rh1, tree: rt1, wtree: rt1, started_at: new Date(rBase).toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [] },
        { id: 'd2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: rh1, tree: rt1, wtree: rt1, started_at: new Date(rBase + 1000).toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [] },
      ],
      stops: [
        { at: new Date(rBase + 4000).toISOString(), head: rh1, tree: rt1, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:open-p2'], evidence_paths: [], source: 'cap-refusal' },
      ],
    }, null, 2) + '\n');
    fs.writeFileSync(rLoc.reviewLog, [
      // skill=review pass 1 must NOT hijack voices_only=true dispatch v1
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, timestamp: new Date(rBase + 500).toISOString(), status: 'clean', completed: true, converged: true, commit_full: rh1, tree: rt1, wtree: rt1, review_binding: { state: 'verified', start_wtree: rt1, end_wtree: rt1, started_at: new Date(rBase + 200).toISOString() }, findings: [] }),
      // pass 2 real issues_found row binds to d2
      JSON.stringify({ skill: 'review', via: 'ship', pass: 2, timestamp: new Date(rBase + 2000).toISOString(), status: 'issues_found', completed: true, converged: false, commit_full: rh1, tree: rt1, wtree: rt1, review_binding: { state: 'verified', start_wtree: rt1, end_wtree: rt1, started_at: new Date(rBase + 1500).toISOString() }, findings: [{ fingerprint: 'src/app.ts:1:open-p2', severity: 'CRITICAL', action: 'open', blocking: true }] }),
      // duplicate pass 2 clean row after stop must NOT overwrite d2 into clean
      JSON.stringify({ skill: 'review', via: 'ship', pass: 2, timestamp: new Date(rBase + 6000).toISOString(), status: 'clean', completed: true, converged: true, commit_full: rh1, tree: rt1, wtree: rt1, review_binding: { state: 'verified', start_wtree: rt1, end_wtree: rt1, started_at: new Date(rBase + 5000).toISOString() }, findings: [] }),
    ].join('\n') + '\n');
    const roleSum = readBranchRoundSummary(fRole.dir, fRole.env)!;
    expect(roleSum.records.find(r => r.id === 'v1')?.status).toBe('in_progress');
    const d2Rec = roleSum.records.find(r => r.id === 'd2')!;
    expect(d2Rec.status).toBe('issues_found');
    expect(d2Rec.blocking_open).toContain('src/app.ts:1:open-p2');
    expect(unresolvedCapStopAt(fRole.dir, fRole.env, { head: rh1 }).blocked).toBe(true);

    // 8e: Whole-second review_binding.started_at (18:00:00Z) before stop.at (18:00:00.500Z) / post-stop dispatch (18:00:00.750Z) MUST NOT bind
    const fPreSec = makeFixture({ branch: 'feat/reconcile-prestop-sec', kind: 'code' });
    const psh = fPreSec.head();
    const pst = fPreSec.tree();
    const psLoc = branchRoundsPath(fPreSec.dir, fPreSec.env);
    fs.mkdirSync(path.dirname(psLoc.file), { recursive: true });
    fs.writeFileSync(psLoc.file, JSON.stringify({
      v: 1, branch: 'feat/reconcile-prestop-sec', slug: psLoc.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'd-ro-sec', round_kind: 'full', source: 'dispatch', read_only: true, pass_id: 'p3', head: psh, tree: pst, wtree: pst, started_at: '2026-12-15T18:00:00.750Z', status: 'in_progress', blocking_open: [], evidence_paths: [] },
      ],
      stops: [
        { at: '2026-12-15T18:00:00.500Z', head: psh, tree: pst, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:pre-sec'], evidence_paths: [], source: 'stop' },
      ],
    }, null, 2) + '\n');
    fs.writeFileSync(psLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 3, timestamp: '2026-12-15T18:00:00.900Z',
      status: 'clean', completed: true, converged: true, commit_full: psh, tree: pst, wtree: pst,
      review_binding: { state: 'verified', start_wtree: pst, end_wtree: pst, started_at: '2026-12-15T18:00:00Z' },
      findings: [],
    }) + '\n');
    const preSecSum = readBranchRoundSummary(fPreSec.dir, fPreSec.env)!;
    expect(preSecSum.records.find(r => r.id === 'd-ro-sec')?.status).toBe('in_progress');
    expect(unresolvedCapStopAt(fPreSec.dir, fPreSec.env, { head: psh }).blocked).toBe(true);

    // 8f: Unadmitted clean review-log row NEVER hides anonymous/unlocated blocking dispatch row, and duplicate pass row NEVER overwrites aborted/stopped row
    const fAnon = makeFixture({ branch: 'feat/reconcile-unadmitted-clean', kind: 'code' });
    const ah = fAnon.head();
    const at = fAnon.tree();
    const aLoc = branchRoundsPath(fAnon.dir, fAnon.env);
    fs.mkdirSync(path.dirname(aLoc.file), { recursive: true });
    const aMs = Date.now() - 10_000;
    fs.writeFileSync(aLoc.file, JSON.stringify({
      v: 1, branch: 'feat/reconcile-unadmitted-clean', slug: aLoc.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'd1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: ah, tree: at, wtree: at, started_at: new Date(aMs).toISOString(), completed_at: new Date(aMs + 500).toISOString(), status: 'clean', blocking_open: [], evidence_paths: [] },
        { id: 'd2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: ah, tree: at, wtree: at, started_at: new Date(aMs + 1000).toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + '\n');
    fs.writeFileSync(aLoc.reviewLog, [
      JSON.stringify({ skill: 'review', via: 'ship', pass: 2, status: 'issues_found', completed: true, converged: false, commit_full: ah, tree: at, wtree: at, review_binding: { state: 'verified', start_wtree: at, end_wtree: at, started_at: new Date(aMs + 1200).toISOString() }, timestamp: new Date(aMs + 1500).toISOString(), findings: [{ severity: 'CRITICAL', blocking: true, action: 'open', summary: 'anonymous blocker' }] }),
      JSON.stringify({ skill: 'review', via: 'ship', pass: 3, status: 'clean', completed: true, converged: true, commit_full: ah, tree: at, wtree: at, review_binding: { state: 'verified', start_wtree: at, end_wtree: at, started_at: new Date(aMs + 2000).toISOString() }, timestamp: new Date(aMs + 2500).toISOString(), findings: [] }),
    ].join('\n') + '\n');
    const anonSum = readBranchRoundSummary(fAnon.dir, fAnon.env)!;
    expect(anonSum.evidence.valid).toBe(false);
    expect(unresolvedCapStopAt(fAnon.dir, fAnon.env, { head: ah }).blocked).toBe(true);

    // Aborted/stopped row (completed=false) cannot be overwritten by a duplicate same-pass clean row
    const fStopDup = makeFixture({ branch: 'feat/reconcile-aborted-dup', kind: 'code' });
    const sdh = fStopDup.head();
    const sdt = fStopDup.tree();
    const sdLoc = branchRoundsPath(fStopDup.dir, fStopDup.env);
    fs.mkdirSync(path.dirname(sdLoc.reviewLog), { recursive: true });
    fs.writeFileSync(sdLoc.reviewLog, [
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, status: 'stopped', completed: false, converged: false, commit_full: sdh, tree: sdt, wtree: sdt, review_binding: { state: 'verified', start_wtree: sdt, end_wtree: sdt, started_at: new Date(aMs).toISOString() }, timestamp: new Date(aMs + 100).toISOString(), findings: [] }),
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, status: 'clean', completed: true, converged: true, commit_full: sdh, tree: sdt, wtree: sdt, review_binding: { state: 'verified', start_wtree: sdt, end_wtree: sdt, started_at: new Date(aMs + 500).toISOString() }, timestamp: new Date(aMs + 600).toISOString(), findings: [] }),
    ].join('\n') + '\n');
    expect(readBranchRoundSummary(fStopDup.dir, fStopDup.env)!.records.filter(r => r.status === 'stopped').length).toBe(1);

    // 8g: dispatchPassMatchesRow accounts for external_prior_rounds + priorLocal (p3 matching row.pass=1 when extPrior=1 and 1 local round precedes it)
    const fExt = makeFixture({ branch: 'feat/reconcile-ext-prior-pass', kind: 'code' });
    const eh = fExt.head();
    const et = fExt.tree();
    const eLoc = branchRoundsPath(fExt.dir, fExt.env);
    fs.mkdirSync(path.dirname(eLoc.file), { recursive: true });
    fs.writeFileSync(eLoc.file, JSON.stringify({
      v: 1, branch: 'feat/reconcile-ext-prior-pass', slug: eLoc.slug, updated_at: new Date().toISOString(),
      external_prior_rounds: 1, external_prior_full: 1,
      rounds: [
        { id: 'e-local-1', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: eh, tree: et, wtree: et, started_at: new Date(aMs).toISOString(), completed_at: new Date(aMs + 500).toISOString(), status: 'issues_found', blocking_open: [], evidence_paths: [] },
        { id: 'e-local-2', round_kind: 'full', source: 'dispatch', pass_id: 'p3', head: eh, tree: et, wtree: et, started_at: new Date(aMs + 1000).toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + '\n');
    fs.writeFileSync(eLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, status: 'clean', completed: true, converged: true,
      commit_full: eh, tree: et, wtree: et,
      review_binding: { state: 'verified', start_wtree: et, end_wtree: et, started_at: new Date(aMs + 1200).toISOString() },
      timestamp: new Date(aMs + 1500).toISOString(), findings: [],
    }) + '\n');
    const extSum = readBranchRoundSummary(fExt.dir, fExt.env)!;
    expect(extSum.records.length).toBe(2);
    expect(extSum.records.find(r => r.id === 'e-local-2')?.status).toBe('clean');
  }, 120_000);

  test('9. Unified voice-blocker scanning enforces legacy numeric/end_wtree, derived clean/standalone findings, severity-less/High findings, verified outside-deferred, and stop-blocker retention', () => {
    // 9a: Legacy numeric codex-review (findings: 2 > findings_fixed: 1) with ONLY end_wtree (no tree field) blocks across all gates
    const fNum = makeFixture({ branch: 'feat/voice-numeric-endwtree', kind: 'code' });
    expect(runBin(fNum, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fNum.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fNum, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/app.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const n2 = fNum.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 20; }\n', 'fix: r1');
    expect(runBin(fNum, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fNum.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fNum, 'review', { pass: 2, status: 'clean', findings: [] });
    const nLoc = branchRoundsPath(fNum.dir, fNum.env);
    // Append legacy numeric codex-review row with NO tree field and NO commit_full (only review_binding.end_wtree)
    fs.appendFileSync(nLoc.reviewLog, JSON.stringify({
      skill: 'codex-review', via: 'ship', status: 'clean', findings: 2, findings_fixed: 1,
      review_binding: { state: 'verified', end_wtree: n2.tree },
      timestamp: new Date().toISOString(),
    }) + '\n');
    expect(readBranchRoundSummary(fNum.dir, fNum.env)!.evidence.valid).toBe(false);
    expect(unresolvedCapStopAt(fNum.dir, fNum.env, { head: n2.head }).blocked).toBe(true);
    // Authorized read_only_review on empty commit sharing n2.tree MUST also stay blocked
    fNum.git('commit', '--allow-empty', '-qm', 'empty commit on numeric-blocked tree');
    const n3Head = fNum.head();
    expect(runBin(fNum, 'gstack-approvals', ['add', '--ask', 'ro-n3', '--words', 'approve ro', '--by', 'Captain Reviewer', '--scope', 'read_only_review ' + n3Head]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fNum.dir, fNum.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 9b: Clean derived --findings row smuggling an unfixed CRITICAL with disposition='deferred' on modified file fails closed
    const fDer = makeFixture({ branch: 'feat/derived-clean-smuggle', kind: 'code' });
    expect(runBin(fDer, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fDer.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const derHead = fDer.head();
    const derTree = fDer.tree();
    const derFindingsFile = path.join(fDer.workDir, 'smuggled.jsonl');
    fs.writeFileSync(derFindingsFile, JSON.stringify({
      fingerprint: 'src/app.ts:1:smuggled', path: 'src/app.ts', severity: 'CRITICAL', blocking: true, disposition: 'deferred',
    }) + '\n');
    const derLoc = branchRoundsPath(fDer.dir, fDer.env);
    fs.appendFileSync(derLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      status: 'clean', status_source: 'derived', completed: true, converged: true,
      issues_found: 1, unresolved: 0, critical_gaps: 0, findings_total: 1, findings_open: 0,
      findings_file: derFindingsFile, commit_full: derHead, tree: derTree, wtree: derTree,
      review_binding: { state: 'verified', start_wtree: derTree, end_wtree: derTree, started_at: new Date().toISOString() },
      timestamp: new Date().toISOString(),
    }) + '\n');
    const derSum = readBranchRoundSummary(fDer.dir, fDer.env)!;
    expect(derSum.evidence.valid).toBe(false);
    expect(derSum.unresolved_blockers).toContain('src/app.ts:1:smuggled');

    // 9c: Standalone derived issues_open voice row hydrates cleanly (no false findings_unread deadlock) and clears when ruled
    const fStand = makeFixture({ branch: 'feat/standalone-derived-voice', kind: 'code' });
    const sh = fStand.head();
    const st = fStand.tree();
    const standFile = path.join(fStand.workDir, 'stand-voice.jsonl');
    fs.writeFileSync(standFile, JSON.stringify({
      fingerprint: 'src/app.ts:1:high-derived', path: 'src/app.ts', severity: 'High', disposition: 'open',
    }) + '\n');
    const stLoc = branchRoundsPath(fStand.dir, fStand.env);
    fs.mkdirSync(path.dirname(stLoc.reviewLog), { recursive: true });
    fs.writeFileSync(stLoc.reviewLog, JSON.stringify({
      skill: 'adversarial-review', via: 'ship', source: 'codex', outside_status: 'completed', phase: 'adversarial',
      status: 'issues_open', status_source: 'derived', completed: true, converged: false,
      issues_found: 1, unresolved: 1, critical_gaps: 0, findings_total: 1, findings_open: 1,
      findings_file: standFile, commit_full: sh, tree: st, wtree: st,
      review_binding: { state: 'verified', start_wtree: st, end_wtree: st, started_at: new Date().toISOString() },
      timestamp: new Date().toISOString(),
    }) + '\n');
    const standSum = readBranchRoundSummary(fStand.dir, fStand.env)!;
    expect(standSum.unresolved_blockers).toEqual(['src/app.ts:1:high-derived']);
    expect(standSum.records[0]?.unlocated_blocking).toBeUndefined();
    expect(runBin(fStand, 'gstack-approvals', ['rule', '--finding', 'src/app.ts:1:high-derived', '--head', sh, '--reason', 'ruled note', '--words', 'approved note', '--by', 'Captain Reviewer']).status).toBe(EXIT.ok);
    expect(readBranchRoundSummary(fStand.dir, fStand.env)!.unresolved_blockers).toEqual([]);

    // 9d: Severity-less open finding fails closed; diff-verified locus=outside deferred CRITICAL under frozen scope clears while spoofed in-diff outside fails closed
    const fOut = makeFixture({ branch: 'feat/verified-outside-defer', kind: 'code' });
    // Add an untouched base file on main first
    fOut.git('checkout', '-q', 'main');
    fOut.commitFile('src/untouched.ts', 'export const baseOnly = 1;\n', 'chore: add untouched base file');
    fOut.git('push', '-q', 'origin', 'main');
    fOut.git('checkout', '-qb', 'feat/outside-frozen-check');
    fOut.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 77; }\n', 'feat: touch app only');
    expect(runBin(fOut, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fOut.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fOut, 'review', {
      pass: 1, review_scope: 'frozen', status: 'issues_found', completed: true, converged: true,
      findings: [{ fingerprint: 'src/untouched.ts:1:preexisting', path: 'src/untouched.ts', severity: 'CRITICAL', blocking: true, locus: 'outside', scope: 'defer', action: 'deferred' }],
    });
    const outSumOk = readBranchRoundSummary(fOut.dir, fOut.env, { base: 'main' })!;
    expect(outSumOk.unresolved_blockers).toEqual([]);
    expect(outSumOk.evidence.valid).toBe(true);

    // Spoofed locus=outside on modified src/app.ts MUST fail closed; severity-less finding MUST fail closed
    const spoofRev = fOut.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 78; }\n', 'feat: touch app again');
    expect(runBin(fOut, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fOut.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fOut, 'review', {
      pass: 2, review_scope: 'frozen', status: 'issues_found', completed: true, converged: true,
      findings: [
        { fingerprint: 'src/app.ts:1:spoofed-outside', path: 'src/app.ts', severity: 'CRITICAL', blocking: true, locus: 'outside', scope: 'defer', action: 'deferred' },
        { fingerprint: 'src/app.ts:1:no-severity', summary: 'missing severity field' },
      ],
    });
    const outSumBad = readBranchRoundSummary(fOut.dir, fOut.env, { base: 'main' })!;
    expect(outSumBad.unresolved_blockers).toContain('src/app.ts:1:spoofed-outside');
    expect(outSumBad.unresolved_blockers).toContain('src/app.ts:1:no-severity');
    expect(outSumBad.evidence.valid).toBe(false);
    expect(spoofRev.head).toBeTruthy();

    // 9e: Standalone clean codex-review on H2 NEVER clears recordBranchStop open blockers on H1
    const fStopKeep = makeFixture({ branch: 'feat/voice-no-clear-stop', kind: 'code' });
    const sk1 = fStopKeep.head();
    const skt1 = fStopKeep.tree();
    const recStop = recordBranchStop(fStopKeep.dir, fStopKeep.env, {
      run: 'stop-r1', head: sk1, tree: skt1, passes: 2, unresolvedBlockers: ['src/app.ts:1:h1-stop-blocker'],
    });
    expect(recStop.ok).toBe(true);
    fStopKeep.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 33; }\n', 'docs: follow-up');
    logReviewRow(fStopKeep, 'codex-review', { status: 'clean', findings: [] });
    expect(readBranchRoundSummary(fStopKeep.dir, fStopKeep.env)!.unresolved_blockers).toContain('src/app.ts:1:h1-stop-blocker');

    // 9f: Decoy inline findings: [] never overrides findings_file; resolved non-gate dispositions (accepted/partially_accepted/rejected) stay closed; CRITICAL blocking:false and unattended gate kept/restored stay open; interactive string gate kept clears
    const fArt = makeFixture({ branch: 'feat/findings-artifact-dispositions', kind: 'code' });
    const ah = fArt.head();
    const at = fArt.tree();
    const artLoc = branchRoundsPath(fArt.dir, fArt.env);
    fs.mkdirSync(path.dirname(artLoc.reviewLog), { recursive: true });
    const decoyFile = path.join(fArt.workDir, 'decoy.jsonl');
    fs.writeFileSync(decoyFile, JSON.stringify({ fingerprint: 'src/app.ts:1:hidden-in-file', path: 'src/app.ts', severity: 'CRITICAL', disposition: 'open' }) + '\n');
    // Tampered derived status='clean' with open CRITICAL in findings_file fails closed with findings_unread / unlocated_blocking
    fs.writeFileSync(artLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      status: 'clean', status_source: 'derived', completed: true, converged: true,
      issues_found: 1, unresolved: 1, critical_gaps: 0, findings_total: 1, findings_open: 1,
      findings: [], findings_file: decoyFile,
      commit_full: ah, tree: at, wtree: at,
      review_binding: { state: 'verified', start_wtree: at, end_wtree: at, started_at: new Date().toISOString() },
      timestamp: new Date().toISOString(),
    }) + '\n');
    const tamperedSum = readBranchRoundSummary(fArt.dir, fArt.env)!;
    expect(tamperedSum.evidence.valid).toBe(false);
    expect(tamperedSum.records[0]?.unlocated_blocking).toBe(true);

    // Matching derived status with decoy inline findings: [] hydrates findings_file authoritatively and surfaces the blocker
    fs.writeFileSync(artLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      status: 'issues_open', status_source: 'derived', completed: true, converged: false,
      issues_found: 1, unresolved: 1, critical_gaps: 1, findings_total: 1, findings_open: 1,
      findings: [], findings_file: decoyFile,
      commit_full: ah, tree: at, wtree: at,
      review_binding: { state: 'verified', start_wtree: at, end_wtree: at, started_at: new Date().toISOString() },
      timestamp: new Date().toISOString(),
    }) + '\n');
    expect(readBranchRoundSummary(fArt.dir, fArt.env)!.unresolved_blockers).toContain('src/app.ts:1:hidden-in-file');

    const resFile = path.join(fArt.workDir, 'resolved.jsonl');
    fs.writeFileSync(resFile, [
      JSON.stringify({ fingerprint: 'src/app.ts:1:d-acc', path: 'src/app.ts', severity: 'High', disposition: 'accepted' }),
      JSON.stringify({ fingerprint: 'src/app.ts:2:d-part', path: 'src/app.ts', severity: 'CRITICAL', disposition: 'partially_accepted' }),
      JSON.stringify({ fingerprint: 'src/app.ts:3:d-rej', path: 'src/app.ts', severity: 'CRITICAL', disposition: 'rejected' }),
    ].join('\n') + '\n');
    fs.writeFileSync(artLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      status: 'clean', status_source: 'derived', completed: true, converged: true,
      issues_found: 3, unresolved: 0, critical_gaps: 0, findings_total: 3, findings_open: 0,
      findings_file: resFile,
      commit_full: ah, tree: at, wtree: at,
      review_binding: { state: 'verified', start_wtree: at, end_wtree: at, started_at: new Date().toISOString() },
      timestamp: new Date().toISOString(),
    }) + '\n');
    const resSum = readBranchRoundSummary(fArt.dir, fArt.env)!;
    expect(resSum.unresolved_blockers).toEqual([]);
    expect(resSum.evidence.valid).toBe(true);

    fs.writeFileSync(artLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      status: 'issues_found', completed: true, converged: false,
      commit_full: ah, tree: at, wtree: at,
      review_binding: { state: 'verified', start_wtree: at, end_wtree: at, started_at: new Date().toISOString() },
      timestamp: new Date().toISOString(),
      findings: [
        { fingerprint: 'src/app.ts:1:crit-floor', severity: 'CRITICAL', blocking: false, action: 'open' },
        { fingerprint: 'src/app.ts:2:unattended-gate', severity: 'MEDIUM', gate: true, action: 'kept' },
        { fingerprint: 'src/app.ts:3:interactive-gate', severity: 'MEDIUM', gate: 'human', actor: 'interactive', action: 'kept' },
      ],
    }) + '\n');
    const floorSum = readBranchRoundSummary(fArt.dir, fArt.env)!;
    expect(floorSum.unresolved_blockers).toContain('src/app.ts:1:crit-floor');
    expect(floorSum.unresolved_blockers).toContain('src/app.ts:2:unattended-gate');
    expect(floorSum.unresolved_blockers).not.toContain('src/app.ts:3:interactive-gate');
  }, 120_000);

  test('10. evaluateRuledEditsAt enforces intermediate rangeCommits stops (exercised via edit:<path> + at-cap cap-refusal), and unresolvedCapStopAt never lets cap-refusal shadow earlier source=stop ?::', () => {
    const f = makeFixture({ branch: 'feat/intermediate-range-stop', kind: 'code' });
    // Pass 1 on H1
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/app.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    // Pass 2 clean on H2 (reviewed.head)
    const rev2 = f.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 50; }\n', 'fix: r1');
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 2, status: 'clean', findings: [] });

    // Intermediate commit H_mid between reviewed.head (H2) and HEAD (H3) gets a real source='stop' blocker
    const revMid = f.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 51; }\n', 'fix: mid commit');
    const midStopTs = new Date(Date.now() + 100).toISOString();
    const loc = branchRoundsPath(f.dir, f.env);
    const rawL = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    rawL.stops.push({
      at: midStopTs, head: revMid.head, tree: revMid.tree, rounds: 2, cap: 2,
      reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:mid-stop-blocker'], evidence_paths: [loc.reviewLog], source: 'stop',
    });
    fs.writeFileSync(loc.file, JSON.stringify(rawL, null, 2) + '\n');

    // Final commit H3 with owner ruling on edit:src/app.ts + at-cap cap-refusal stop at H3 so evaluateRuledEditsAt is actually invoked
    const rev3 = f.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 52; }\n', 'fix: final ruled edit');
    expect(runBin(f, 'gstack-approvals', ['rule', '--finding', 'edit:src/app.ts', '--head', rev3.head, '--reason', 'ruled edit', '--words', 'approved ruled edit', '--by', 'Captain Fixture (FX-1)']).status).toBe(EXIT.ok);
    recordCapRefusal(f.dir, f.env, { reason: 'PR_ROUND_CAP: at-cap before ruled edit check' });

    // Intermediate stop blocker at H_mid MUST block targeted ruled-edit dispatch AND unresolvedCapStopAt at H3
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'targeted', base: 'main' })?.allowed).toBe(false);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev3.head, base: 'main' }).blocked).toBe(true);

    // A voice-only clean review on H_mid after stopTs MUST NOT clear the intermediate source='stop'
    const afterStopMs = Date.parse(midStopTs) + 500;
    fs.appendFileSync(loc.reviewLog, JSON.stringify({
      skill: 'codex-review', via: 'ship', status: 'clean', completed: true, converged: true,
      commit_full: revMid.head, tree: revMid.tree, wtree: revMid.tree,
      review_binding: { state: 'verified', start_wtree: revMid.tree, end_wtree: revMid.tree, started_at: new Date(afterStopMs).toISOString() },
      timestamp: new Date(afterStopMs + 100).toISOString(), findings: [],
    }) + '\n');
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'targeted', base: 'main' })?.allowed).toBe(false);

    // An undispatched clean review-log row on a branch with dispatched rounds MUST NOT clear the intermediate source='stop'
    fs.appendFileSync(loc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 3, review_scope: 'frozen', status: 'clean', completed: true, converged: true,
      commit_full: revMid.head, tree: revMid.tree, wtree: revMid.tree,
      review_binding: { state: 'verified', start_wtree: revMid.tree, end_wtree: revMid.tree, started_at: new Date(afterStopMs + 200).toISOString() },
      timestamp: new Date(afterStopMs + 300).toISOString(), findings: [],
    }) + '\n');
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'targeted', base: 'main' })?.allowed).toBe(false);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev3.head, base: 'main' }).blocked).toBe(true);

    // A genuine post-stop dispatched clean round at H_mid DOES clear the intermediate stop -> evaluateRuledEditsAt allows targeted!
    const rawWithDisp = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    rawWithDisp.rounds.push({
      id: 'd-mid-clear', round_kind: 'full', source: 'dispatch', read_only: true, pass_id: 'p3',
      head: revMid.head, tree: revMid.tree, wtree: revMid.tree,
      started_at: new Date(afterStopMs + 150).toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [],
    });
    fs.writeFileSync(loc.file, JSON.stringify(rawWithDisp, null, 2) + '\n');
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'targeted', base: 'main' })?.allowed).toBe(true);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev3.head, base: 'main' }).blocked).toBe(false);

    // 10b: Earlier uncleared source='stop' with '?::' at (head, tree) is NEVER shadowed by a later cap-refusal stop
    const fShad = makeFixture({ branch: 'feat/stop-placeholder-shadow', kind: 'code' });
    const sh = fShad.head();
    const st = fShad.tree();
    expect(runBin(fShad, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fShad.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fShad, 'review', { pass: 1, status: 'issues_found', converged: false, findings: [{ fingerprint: 'src/app.ts:1:concrete', severity: 'CRITICAL', action: 'open', blocking: true }] });
    const shLoc = branchRoundsPath(fShad.dir, fShad.env);
    const shRaw = JSON.parse(fs.readFileSync(shLoc.file, 'utf8'));
    shRaw.rounds.push({ id: 'r2-stub', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: sh, tree: st, wtree: st, started_at: new Date().toISOString(), completed_at: new Date().toISOString(), status: 'issues_found', blocking_open: ['src/app.ts:1:concrete'], evidence_paths: [] });
    shRaw.stops.push({
      at: new Date(Date.now() + 100).toISOString(), head: sh, tree: st, rounds: 2, cap: 2,
      reason: 'PR_ROUND_CAP', unresolved_blockers: ['?::', 'src/app.ts:1:concrete'], evidence_paths: [shLoc.reviewLog], source: 'stop',
    });
    // Later cap-refusal strips '?::'
    shRaw.stops.push({
      at: new Date(Date.now() + 200).toISOString(), head: sh, tree: st, rounds: 2, cap: 2,
      reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:concrete'], evidence_paths: [shLoc.reviewLog], source: 'cap-refusal',
    });
    fs.writeFileSync(shLoc.file, JSON.stringify(shRaw, null, 2) + '\n');
    // Ruling only the concrete blocker MUST NOT clear the earlier source='stop' '?::'
    expect(runBin(fShad, 'gstack-approvals', ['rule', '--finding', 'src/app.ts:1:concrete', '--head', sh, '--reason', 'ruled concrete', '--words', 'approved concrete', '--by', 'Captain Reviewer']).status).toBe(EXIT.ok);
    expect(unresolvedCapStopAt(fShad.dir, fShad.env, { head: sh, tree: st }).blocked).toBe(true);

    // 10c: Second-parent merge commit carrying an open blocker between reviewed.head and HEAD blocks evaluateRuledEditsAt, and rewritten-history SHIP_RECEIPT carry.from open blocker blocks unresolvedCapStopAt
    const fMrg = makeFixture({ branch: 'feat/merge-parent-blocker', kind: 'code' });
    const mh1 = fMrg.head();
    const mt1 = fMrg.tree();
    fMrg.git('checkout', '-qb', 'feat/merge-side');
    const sideRev = fMrg.commitFile('src/side.ts', 'export const side = 1;\n', 'feat: side commit');
    fMrg.git('checkout', '-q', 'feat/merge-parent-blocker');
    fMrg.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 60; }\n', 'feat: main line commit');
    fMrg.git('merge', '--no-ff', '-qm', 'merge side branch', 'feat/merge-side');
    const mergedHead = fMrg.head();
    expect(runBin(fMrg, 'gstack-approvals', ['rule', '--finding', 'edit:src/app.ts', '--head', mergedHead, '--reason', 'ruled app edit', '--words', 'approved app', '--by', 'Captain Reviewer']).status).toBe(EXIT.ok);
    expect(runBin(fMrg, 'gstack-approvals', ['rule', '--finding', 'edit:src/side.ts', '--head', mergedHead, '--reason', 'ruled side edit', '--words', 'approved side', '--by', 'Captain Reviewer']).status).toBe(EXIT.ok);
    const mLoc = branchRoundsPath(fMrg.dir, fMrg.env);
    fs.mkdirSync(path.dirname(mLoc.file), { recursive: true });
    const mMs = Date.now() - 10_000;
    fs.writeFileSync(mLoc.file, JSON.stringify({
      v: 1, branch: 'feat/merge-parent-blocker', slug: mLoc.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'm1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: mh1, tree: mt1, wtree: mt1, started_at: new Date(mMs).toISOString(), completed_at: new Date(mMs + 500).toISOString(), status: 'clean', blocking_open: [], evidence_paths: [] },
        { id: 'm2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: mh1, tree: mt1, wtree: mt1, started_at: new Date(mMs + 1000).toISOString(), completed_at: new Date(mMs + 1500).toISOString(), status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [
        { at: new Date(mMs + 3000).toISOString(), head: mergedHead, tree: fMrg.tree(), rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal' },
      ],
    }, null, 2) + '\n');
    fs.writeFileSync(mLoc.reviewLog, JSON.stringify({
      skill: 'adversarial-review', via: 'ship', status: 'issues_found', completed: true, converged: false,
      commit_full: sideRev.head, tree: sideRev.tree, wtree: sideRev.tree,
      review_binding: { state: 'verified', start_wtree: sideRev.tree, end_wtree: sideRev.tree, started_at: new Date(mMs + 2000).toISOString() },
      timestamp: new Date(mMs + 2100).toISOString(),
      findings: [{ fingerprint: 'src/side.ts:1:second-parent-blocker', severity: 'CRITICAL', action: 'open', blocking: true }],
    }) + '\n');
    expect(readBranchRoundSummary(fMrg.dir, fMrg.env)!.rounds).toBeGreaterThanOrEqual(2);
    expect(evaluateDispatchGate(fMrg.dir, fMrg.env, { kind: 'plan', nextStep: 'targeted', base: 'main' })?.allowed).toBe(false);

    const fRew = makeFixture({ branch: 'feat/rewritten-carry-blocker', kind: 'code' });
    const oldRev = fRew.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 70; }\n', 'feat: pre-rewrite');
    fRew.git('reset', '--hard', 'HEAD~1');
    const newRev = fRew.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 71; }\n', 'feat: rewritten commit');
    const rwLoc = branchRoundsPath(fRew.dir, fRew.env);
    fs.mkdirSync(path.dirname(rwLoc.file), { recursive: true });
    fs.writeFileSync(rwLoc.file, JSON.stringify({
      v: 1, branch: 'feat/rewritten-carry-blocker', slug: rwLoc.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'rw1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: oldRev.head, tree: oldRev.tree, wtree: oldRev.tree, started_at: new Date(mMs).toISOString(), completed_at: new Date(mMs + 500).toISOString(), status: 'issues_found', blocking_open: ['src/app.ts:1:rewritten-blocker'], evidence_paths: [] },
        { id: 'rw2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: oldRev.head, tree: oldRev.tree, wtree: oldRev.tree, started_at: new Date(mMs + 1000).toISOString(), completed_at: new Date(mMs + 1500).toISOString(), status: 'issues_found', blocking_open: ['src/app.ts:1:rewritten-blocker'], evidence_paths: [] },
      ],
      stops: [],
    }, null, 2) + '\n');
    const fakeBody = '\`\`\`gstack-ship-receipt\n' + JSON.stringify({
      v: 1, head: newRev.head, tree: newRev.tree, base: 'main',
      carry: { from: oldRev.head, ancestry: 'rewritten', trees: [oldRev.tree], reason: 'rebase rewrite' },
    }) + '\n\`\`\`\n';
    const rewCheck = unresolvedCapStopAt(fRew.dir, fRew.env, { head: newRev.head, tree: newRev.tree, body: fakeBody });
    expect(rewCheck.blocked).toBe(true);
    if (rewCheck.blocked) expect(rewCheck.blockers).toContain('src/app.ts:1:rewritten-blocker');
    expect(rev2.head).toBeTruthy();
  }, 120_000);
});
