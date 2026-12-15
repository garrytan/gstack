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
import { securityFingerprints } from '../lib/security-findings';
import {
  branchRoundsPath,
  evaluateDispatchGate,
  readAuthorizedReadOnlyReview,
  readBranchRoundSummary,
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

  test('7. Post-cap owner-authorized read_only_review on descendant fix commit admits verification despite prior-head open security blockers, clears receipt cleanly, and keeps fail-closed voice/same-tree/unauthorized controls blocked', () => {
    const f = makeFixture({ branch: 'feat/post-cap-readonly-security', kind: 'money' });
    const since = new Date(Date.now() - 2_000).toISOString();
    // Pass 1 on H1 -> fixed -> H2
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/billing.ts:2:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    f.commitFile('src/billing.ts', 'export const basePriceCents = 100;\nexport function charge(cents: number): number { return Math.max(0, cents * 100); }\n', 'fix: round 1');

    // Pass 2 on H2 stops at 2/2 cap with an open ledger-identified :security blocker
    const h2Head = f.head();
    const h2Tree = f.tree();
    const secId = 'p2/red-team#1';
    const secFp = 'src/billing.ts:2:security';
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', {
      pass: 2,
      status: 'issues_found',
      converged: false,
      findings: [{ fingerprint: secFp, category: 'security', specialist: 'red-team', ledger_id: secId, severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'red-team' }],
    });
    // Trigger cap refusal on H2 itself
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p3-on-h2'), '--pass', 'p3', '--', '--gate-tagged', '0']).status).toBe(EXIT.refused);

    // Negative 7a: empty commit on broken H2 (same tree T2) refuses even with read_only_review approval
    f.git('commit', '--allow-empty', '-qm', 'empty commit on broken tree');
    const emptyHead = f.head();
    expect(f.tree()).toBe(h2Tree);
    expect(runBin(f, 'gstack-approvals', [
      'add', '--ask', 'Authorize read-only verification on ' + emptyHead,
      '--scope', 'read_only_review ' + emptyHead,
      '--words', 'Verify empty commit', '--by', 'Captain Reviewer',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // Commit genuine fix on descendant commit H3 (new tree T3 != T2)
    const rev3 = f.commitFile('src/billing.ts', 'export const basePriceCents = 100;\nexport function charge(cents: number): number { return Number.isFinite(cents) ? Math.max(0, Math.round(cents * 100)) : 0; }\n', 'fix: validate finite cents before charge');
    expect(rev3.tree).not.toBe(h2Tree);
    const t3 = checkoutTree(f.dir)!;

    // Negative 7b: WITHOUT matching read_only_review <H3>, plan & pass refuse PR_ROUND_CAP (recording a pre-auth cap-refusal stop at H3)
    const unauthPlan = JSON.parse(runBin(f, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2', '--json']).out);
    expect(unauthPlan.next.step).toBe('stop');
    expect(unauthPlan.branch_round_cap.blocked).toBe(true);
    const unauthPass = runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'unauth-h3'), '--pass', 'p3-unauth', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']);
    expect(unauthPass.status).toBe(EXIT.refused);
    expect(unauthPass.out + unauthPass.err).toContain('PR_ROUND_CAP');

    // Negative 7c: gstack self-actor and wrong-HEAD approvals still refuse
    expect(runBin(f, 'gstack-approvals', [
      'add', '--ask', 'Self-approve read-only on ' + rev3.head,
      '--scope', 'read_only_review ' + rev3.head,
      '--words', 'Self approved', '--by', 'gstack',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);
    expect(runBin(f, 'gstack-approvals', [
      'add', '--ask', 'Wrong head ' + h2Head,
      '--scope', 'read_only_review ' + h2Head,
      '--words', 'Approve old head', '--by', 'Captain Reviewer',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // Positive 7d: Authentic owner-authorized read_only_review <H3> admits plan & pass despite prior-head H2 blocker + pre-auth cap-refusal stop at H3
    expect(runBin(f, 'gstack-approvals', [
      'add', '--ask', 'Authorize read-only verification on ' + rev3.head,
      '--scope', 'read_only_review ' + rev3.head,
      '--words', 'Authorize one read-only final verification review on descendant fix commit',
      '--by', 'Captain Reviewer',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, blockingOpen: true, base: 'main' })?.allowed).toBe(false);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: false, base: 'main' })?.allowed).toBe(false);

    const roPlanRes = runBin(f, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2', '--json']);
    expect(roPlanRes.status, roPlanRes.err).toBe(EXIT.ok);
    const roPlan = JSON.parse(roPlanRes.out);
    expect(roPlan.next.step).toBe('full');
    expect(roPlan.next.readOnly).toBe(true);
    expect(roPlan.branch_round_cap.blocked).toBe(false);
    expect(roPlan.branch_round_cap.mode).toBe('read-only-verify');

    const roOut = path.join(f.workDir, 'ro-h3');
    const roPass = runBin(f, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2',
    ]);
    expect(roPass.status, roPass.out + roPass.err).toBe(EXIT.ok);
    expect(roPass.out).toContain('READ_ONLY_VERIFICATION: authorized');
    const roMfPath = path.join(roOut, 'pass-manifest.json');
    expect(readManifest(roMfPath).read_only).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);

    // While in progress, unresolvedCapStopAt stays fail-closed
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev3.head }).blocked).toBe(true);

    // Complete Step 9 and log clean review BEFORE Step 11 voices -> stage --stage voices must STILL succeed despite pre-auth cap-refusal stop at H3
    completeReadersInStage(f, roMfPath, new Set(['first', 'specialists']), t3);
    expect(runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', roMfPath, '--stage', 'red-team']).status).toBe(EXIT.ok);
    completeReadersInStage(f, roMfPath, new Set(['red-team']), t3);
    logReviewRow(f, 'review', { pass: 3, range_base: null, status: 'clean', findings: [] });
    const stageVoices = runBin(f, 'gstack-review-dispatch', ['stage', '--manifest', roMfPath, '--stage', 'voices']);
    expect(stageVoices.status, stageVoices.out + stageVoices.err).toBe(EXIT.ok);
    completeReadersInStage(f, roMfPath, new Set(['voices']), t3);
    const { stagesOut, targetedOut } = judgeAndVerify(f, roMfPath);
    logReviewRow(f, 'adversarial-review', { pass: 3, status: 'clean', findings: [] });

    // Clean completion certifies H3, clears unresolved_blockers & cap-stop, and writes receipt clearing prior-head :security blocker without leaking fingerprint
    const sumClean = readBranchRoundSummary(f.dir, f.env)!;
    expect(sumClean.rounds).toBe(2);
    expect(sumClean.unresolved_blockers).toEqual([]);
    expect(sumClean.evidence.valid).toBe(true);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev3.head }).blocked).toBe(false);

    const loopFile = path.join(f.workDir, 'loop-h3.json');
    const sumScope = runBin(f, 'gstack-review-scope', ['summary', '--since', since, '--no-ledger', '--out', loopFile]);
    expect(sumScope.status, sumScope.out + sumScope.err).toBe(EXIT.ok);
    expect(JSON.parse(fs.readFileSync(loopFile, 'utf8')).open).toEqual([{ id: secId, fingerprint: secFp }]);

    const bodyFile = path.join(f.workDir, 'h3-body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nVerified read-only descendant fix.\n');
    const wr = runBin(f, 'gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'ro-sec-run',
      '--review-stages', '@' + stagesOut, '--review-ledger', path.join(roOut, 'review-ledger.jsonl'), '--review-manifest', roMfPath,
      '--review-targeted', '@' + targetedOut, '--review-loop', '@' + loopFile, '--body', bodyFile,
    ]);
    expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);
    expect(wr.err).toContain('REVIEW_CLEAR: ' + secId);
    expect(securityFingerprints(fs.readFileSync(bodyFile, 'utf8'))).toEqual([]);

    // Negative 7e: second read-only pass at H3 and any edit to H4 both refuse PR_ROUND_CAP
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'ro-h3-dup'), '--pass', 'p4-ro', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']).status).toBe(EXIT.refused);
    const rev4 = f.commitFile('src/billing.ts', 'export const basePriceCents = 100;\nexport function charge(cents: number): number { return Number.isFinite(cents) ? Math.max(0, Math.round(cents * 100)) + 1 : 0; }\n', 'feat: post-ro edit');
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'ro-h4'), '--pass', 'p5-ro', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']).status).toBe(EXIT.refused);

    // Negative 7f: novel non-prior-head blocker, legacy numeric codex-review (with end_wtree fallback),
    // and derived issues_open voice row on H4 (and empty commit H5 sharing T4) ALL refuse authorized read_only_review fail-closed
    expect(runBin(f, 'gstack-approvals', ['add', '--ask', 'ro-h4', '--words', 'approved read_only_review ' + rev4.head, '--by', 'Captain Fixture (FX-1)', '--scope', 'read_only_review ' + rev4.head]).status).toBe(EXIT.ok);
    const fLoc = readBranchRoundSummary(f.dir, f.env)!;
    const rawL = JSON.parse(fs.readFileSync(fLoc.file, 'utf8'));
    rawL.stops.push({ at: new Date().toISOString(), head: rev4.head, tree: rev4.tree, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/billing.ts:2:novel-h4-blocker'], evidence_paths: [fLoc.review_log], source: 'cap-refusal' });
    fs.writeFileSync(fLoc.file, JSON.stringify(rawL, null, 2) + '\n');
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'ro-h4-novel'), '--pass', 'p5-novel', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']).status).toBe(EXIT.refused);
    rawL.stops.pop();
    fs.writeFileSync(fLoc.file, JSON.stringify(rawL, null, 2) + '\n');

    const savedLog = fs.readFileSync(fLoc.review_log, 'utf8');
    // Legacy numeric codex-review with tree:'' + review_binding.end_wtree fallback blocks read_only_review & unresolvedCapStopAt
    fs.appendFileSync(fLoc.review_log, JSON.stringify({
      skill: 'codex-review', via: 'ship', status: 'completed', commit: rev4.head.slice(0, 7),
      tree: '', review_binding: { end_wtree: rev4.tree }, findings: 2, findings_fixed: 1, timestamp: new Date().toISOString(),
    }) + '\n');
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'ro-h4-num'), '--pass', 'p5-num', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']).status).toBe(EXIT.refused);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev4.head, tree: rev4.tree }).blocked).toBe(true);

    // Derived issues_open voice row on H4 + empty commit H5 sharing failing tree T4 both stay blocked fail-closed
    fs.writeFileSync(fLoc.review_log, savedLog);
    fs.appendFileSync(fLoc.review_log, JSON.stringify({
      skill: 'adversarial-review', via: 'ship', commit_full: rev4.head, tree: '',
      review_binding: { end_wtree: rev4.tree }, status: 'issues_open', findings_open: 1, timestamp: new Date().toISOString(),
    }) + '\n');
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'ro-h4-derived'), '--pass', 'p5-derived', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']).status).toBe(EXIT.refused);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev4.head, tree: rev4.tree }).blocked).toBe(true);
    f.git('commit', '--allow-empty', '-qm', 'empty commit on failing H4 tree');
    const h5 = f.head();
    expect(runBin(f, 'gstack-approvals', ['add', '--ask', 'ro-h5', '--words', 'approved read_only_review ' + h5, '--by', 'Captain Fixture (FX-1)', '--scope', 'read_only_review ' + h5]).status).toBe(EXIT.ok);
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'ro-h5-same-tree'), '--pass', 'p5-same-tree', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']).status).toBe(EXIT.refused);
  }, 120_000);

  test('8. Unified voice blockers, intermediate rangeCommits stop blockers in evaluateRuledEditsAt, and timestamp-less / pre-stop reconcileRounds guards fail closed', () => {
    const f = makeFixture({ branch: 'feat/intermediate-stops-and-reconcile', kind: 'code' });
    // Pass 1 on H1 -> fixed -> Pass 2 clean on H2 (2/2 cap)
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(f, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/app.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const rev2 = f.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 10; }\n', 'fix: round 1');
    expect(runBin(f, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);

    // 8a. Timestamp-less clean review row at (H2, T2) followed by a post-review source:'stop' strictly between
    // clean review started_at and a later --skip-record NEVER clears unresolvedCapStopAt, and NEVER hijacks a later read_only round at same-tree H2b.
    const loc = branchRoundsPath(f.dir, f.env);
    const cleanStartMs = Date.now() - 5_000;
    const stopTs = new Date(cleanStartMs + 2_000).toISOString();
    fs.appendFileSync(loc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'clean',
      completed: true, converged: true, commit_full: rev2.head, tree: rev2.tree, wtree: rev2.tree,
      review_binding: { state: 'verified', start_wtree: rev2.tree, end_wtree: rev2.tree, started_at: new Date(cleanStartMs).toISOString() },
      findings: [],
    }) + '\n');
    const curL = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    curL.stops.push({
      at: stopTs, head: rev2.head, tree: rev2.tree, rounds: 2, cap: 2,
      reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:late-security'],
      evidence_paths: [loc.reviewLog], source: 'stop',
    });
    fs.writeFileSync(loc.file, JSON.stringify(curL, null, 2) + '\n');
    expect(runBin(f, 'gstack-review-log', ['--skip-record', '--skill', 'codex-review', '--reason', 'test-skip']).status).toBe(EXIT.ok);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev2.head, tree: rev2.tree }).blocked).toBe(true);

    // Also verify pre-stop timestamp-less clean review at (H2, T2) NEVER hijacks a newly admitted read_only round at same-tree commit H2_same!
    f.git('commit', '--allow-empty', '-qm', 'empty commit same tree T2');
    const sameTreeHead = f.head();
    expect(f.tree()).toBe(rev2.tree);
    const hijackL = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    hijackL.rounds.push({
      id: 'dispatch:ro-same-tree', round_kind: 'full', source: 'dispatch', read_only: true,
      pass_id: 'p3-ro', head: sameTreeHead, tree: rev2.tree, wtree: rev2.tree,
      started_at: new Date(Date.now() + 1_000).toISOString(), status: 'in_progress',
      blocking_open: [], evidence_paths: [loc.reviewLog],
    });
    hijackL.stops.push({
      at: new Date(Date.now() + 500).toISOString(), head: sameTreeHead, tree: rev2.tree, rounds: 2, cap: 2,
      reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:late-security'],
      evidence_paths: [loc.reviewLog], source: 'stop',
    });
    fs.writeFileSync(loc.file, JSON.stringify(hijackL, null, 2) + '\n');
    const sumAfterHijackAttempt = readBranchRoundSummary(f.dir, f.env)!;
    const roRec = sumAfterHijackAttempt.records.find(r => r.id === 'dispatch:ro-same-tree');
    expect(roRec?.status).toBe('in_progress');
    expect(roRec?.completed_at).toBeUndefined();
    expect(unresolvedCapStopAt(f.dir, f.env, { head: sameTreeHead, tree: rev2.tree }).blocked).toBe(true);

    // 8b. Intermediate rangeCommits stop blockers + unified voice blockers in evaluateRuledEditsAt:
    // Start a clean fixture at 2/2 cap with clean Round 2 at H2, then intermediate commit H2b with a source:'stop' blocker,
    // then ruled edit H3 with edit:src/app.ts and an at-cap cap-refusal stop at H3 -> MUST block until H2b's stop blocker is ruled!
    const fRange = makeFixture({ branch: 'feat/intermediate-stop-range', kind: 'code' });
    expect(runBin(fRange, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fRange.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fRange, 'review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/app.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const h2 = fRange.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 20; }\n', 'fix: r1');
    expect(runBin(fRange, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fRange.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewRow(fRange, 'review', { pass: 2, status: 'clean', findings: [] });
    logReviewRow(fRange, 'adversarial-review', { pass: 2, status: 'clean', findings: [] });

    // Intermediate commit H2b carries an unresolved source:'stop' blocker
    const h2b = fRange.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 21; }\n', 'feat: intermediate commit');
    const rLoc = branchRoundsPath(fRange.dir, fRange.env);
    const rLedger = JSON.parse(fs.readFileSync(rLoc.file, 'utf8'));
    rLedger.stops.push({
      at: new Date().toISOString(), head: h2b.head, tree: h2b.tree, rounds: 2, cap: 2,
      reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:1:intermediate-stop-bug'],
      evidence_paths: [rLoc.reviewLog], source: 'stop',
    });
    fs.writeFileSync(rLoc.file, JSON.stringify(rLedger, null, 2) + '\n');

    // Final commit H3 rules edit:src/app.ts AND records an at-cap cap-refusal stop at H3 (exercising evaluateRuledEditsAt!)
    const h3 = fRange.commitFile('src/app.ts', 'export function compute(x: number): number { return x + 22; }\n', 'fix: ruled final edit');
    expect(runBin(fRange, 'gstack-approvals', [
      'rule', '--finding', 'edit:src/app.ts', '--head', h3.head,
      '--reason', 'ruled small edit', '--words', 'approved edit:src/app.ts', '--by', 'Captain Fixture (FX-1)',
    ]).status).toBe(EXIT.ok);
    recordCapRefusal(fRange.dir, fRange.env, { reason: 'PR_ROUND_CAP: at-cap stop at H3' });

    // Intermediate stop blocker at H2b MUST block BOTH evaluateDispatchGate(targeted) AND unresolvedCapStopAt!
    expect(evaluateDispatchGate(fRange.dir, fRange.env, { kind: 'plan', nextStep: 'targeted', base: 'main' })?.allowed).toBe(false);
    expect(unresolvedCapStopAt(fRange.dir, fRange.env, { head: h3.head, tree: h3.tree, base: 'main' }).blocked).toBe(true);

    // Once owner explicitly rules the intermediate H2b blocker, evaluateRuledEditsAt clears!
    expect(runBin(fRange, 'gstack-approvals', [
      'rule', '--finding', 'src/app.ts:1:intermediate-stop-bug', '--head', h2b.head,
      '--reason', 'ruled intermediate finding', '--words', 'approved intermediate finding as note', '--by', 'Captain Fixture (FX-1)',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fRange.dir, fRange.env, { kind: 'plan', nextStep: 'targeted', base: 'main' })?.allowed).toBe(true);
    expect(unresolvedCapStopAt(fRange.dir, fRange.env, { head: h3.head, tree: h3.tree, base: 'main' }).blocked).toBe(false);

    // 8c. Legacy numeric codex-review on intermediate H2b (short commit, end_wtree fallback) MUST ALSO block evaluateRuledEditsAt!
    fs.appendFileSync(rLoc.reviewLog, JSON.stringify({
      skill: 'codex-review', via: 'ship', status: 'completed', commit: h2b.head.slice(0, 7),
      tree: '', review_binding: { end_wtree: h2b.tree }, findings: 3, findings_fixed: 1, timestamp: new Date().toISOString(),
    }) + '\n');
    expect(evaluateDispatchGate(fRange.dir, fRange.env, { kind: 'plan', nextStep: 'targeted', base: 'main' })?.allowed).toBe(false);
    expect(unresolvedCapStopAt(fRange.dir, fRange.env, { head: h3.head, tree: h3.tree, base: 'main' }).blocked).toBe(true);
    expect(h2.head).toBeTruthy();
  }, 120_000);

  test('9. Pass-1 review security/cross-cutting regressions: unlocated isolation, voice dispositions, bindingStartAt precedence, standalone voices_only, carried-ancestor cap-stops, derived --findings hydration, and escalated voice status', () => {
    // 9a. Unlocated blocker isolation (specialist-batched#3) + escalated voice over noted review finding (red-team#5)
    const fIso = makeFixture({ branch: 'feat-p1-iso' });
    const iso1 = fIso.commitFile('src/app.ts', 'export const iso = 1;\n', 'feat: iso1');
    expect(runBin(fIso, 'gstack-approvals', ['rule', '--finding', 'src/app.ts:1:sib', '--head', iso1.head, '--reason', 'ruled sib', '--words', 'approved sib', '--by', 'Captain Fixture (FX-1)']).status).toBe(EXIT.ok);
    const isoLoc = branchRoundsPath(fIso.dir, fIso.env);
    fs.mkdirSync(path.dirname(isoLoc.reviewLog), { recursive: true });
    const tIso = new Date().toISOString();
    fs.writeFileSync(isoLoc.reviewLog, [
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, completed: true, converged: false, status: 'issues_open',
        findings_open: 1, findings: [], commit_full: iso1.head, tree: iso1.tree, wtree: iso1.tree,
        timestamp: tIso, review_binding: { state: 'verified', started_at: tIso, start_wtree: iso1.tree, end_wtree: iso1.tree },
      }),
      JSON.stringify({
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: iso1.head, tree: iso1.tree,
        timestamp: tIso, findings: [{ fingerprint: 'src/app.ts:1:sib', severity: 'CRITICAL', blocking: true, action: 'open' }],
      }),
    ].join('\n') + '\n');
    const isoSum = readBranchRoundSummary(fIso.dir, fIso.env)!;
    expect(isoSum.records[0]?.unlocated_blocking).toBe(true);
    expect(isoSum.evidence.valid).toBe(false);

    // 9b. Clean review with noted informational finding + blocking sibling voice at same fingerprint records issues_found and persists onto H2 (red-team#5)
    const fEsc = makeFixture({ branch: 'feat-p1-esc' });
    const esc1 = fEsc.commitFile('src/app.ts', 'export const esc = 1;\n', 'feat: esc1');
    const escLoc = branchRoundsPath(fEsc.dir, fEsc.env);
    fs.mkdirSync(path.dirname(escLoc.reviewLog), { recursive: true });
    fs.writeFileSync(escLoc.reviewLog, [
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, completed: true, converged: true, status: 'clean',
        issues_found: 0, critical: 0, findings: [{ fingerprint: 'src/app.ts:1:security', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
        commit_full: esc1.head, tree: esc1.tree, wtree: esc1.tree, timestamp: tIso,
        review_binding: { state: 'verified', started_at: tIso, start_wtree: esc1.tree, end_wtree: esc1.tree },
      }),
      JSON.stringify({
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: esc1.head, tree: esc1.tree, timestamp: tIso,
        findings: [{ fingerprint: 'src/app.ts:1:security', severity: 'CRITICAL', blocking: true, action: 'open' }],
      }),
    ].join('\n') + '\n');
    const escAt1 = readBranchRoundSummary(fEsc.dir, fEsc.env)!;
    expect(escAt1.records[0]?.status).toBe('issues_found');
    expect(escAt1.records[0]?.blocking_open).toContain('src/app.ts:1:security');
    fEsc.commitFile('src/app.ts', 'export const esc = 2;\n', 'feat: esc2');
    expect(readBranchRoundSummary(fEsc.dir, fEsc.env)!.unresolved_blockers).toContain('src/app.ts:1:security');

    // 9c. Voice disposition semantics (specialist-batched#4): unruled deferred CRITICAL blocks; derived disposition:fixed stays clean
    const fDisp = makeFixture({ branch: 'feat-p1-disp' });
    const d1 = fDisp.commitFile('src/app.ts', 'export const d = 1;\n', 'feat: d1');
    const dLoc = branchRoundsPath(fDisp.dir, fDisp.env);
    fs.mkdirSync(path.dirname(dLoc.reviewLog), { recursive: true });
    const cleanRevD1 = JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, completed: true, converged: true, status: 'clean',
      issues_found: 0, critical: 0, findings: [], commit_full: d1.head, tree: d1.tree, wtree: d1.tree,
      timestamp: tIso, review_binding: { state: 'verified', started_at: tIso, start_wtree: d1.tree, end_wtree: d1.tree },
    });
    fs.writeFileSync(dLoc.reviewLog, [
      cleanRevD1,
      JSON.stringify({
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', commit_full: d1.head, tree: d1.tree, timestamp: tIso,
        findings: [{ fingerprint: 'src/app.ts:1:deferred-crit', severity: 'CRITICAL', blocking: true, action: 'deferred' }],
      }),
    ].join('\n') + '\n');
    expect(readBranchRoundSummary(fDisp.dir, fDisp.env)!.evidence.valid).toBe(false);
    fs.writeFileSync(dLoc.reviewLog, [
      cleanRevD1,
      JSON.stringify({
        skill: 'adversarial-review', via: 'ship', status: 'clean', status_source: 'derived', findings_open: 0,
        commit_full: d1.head, tree: d1.tree, timestamp: tIso,
        findings: [{ fingerprint: 'src/app.ts:1:fixed-crit', severity: 'CRITICAL', disposition: 'fixed' }],
      }),
    ].join('\n') + '\n');
    expect(readBranchRoundSummary(fDisp.dir, fDisp.env)!.evidence.valid).toBe(true);

    // 9d. Standalone clean voice row carries voices_only:true and cannot clear stop or certify evidence (red-team#2)
    const fVoice = makeFixture({ branch: 'feat-p1-voice-only' });
    const v1 = fVoice.commitFile('src/app.ts', 'export const v = 1;\n', 'feat: v1');
    const vLoc = branchRoundsPath(fVoice.dir, fVoice.env);
    fs.mkdirSync(path.dirname(vLoc.reviewLog), { recursive: true });
    fs.mkdirSync(path.dirname(vLoc.file), { recursive: true });
    const tV0 = new Date(Date.now() - 20_000).toISOString();
    const tV1 = new Date(Date.now() - 10_000).toISOString();
    const tV2 = new Date(Date.now() - 2_000).toISOString();
    fs.writeFileSync(vLoc.file, JSON.stringify({
      v: 1, branch: 'feat-p1-voice-only', slug: vLoc.slug, updated_at: tV1, rounds: [],
      stops: [{ at: tV1, head: v1.head, tree: v1.tree, rounds: 2, cap: 2, reason: 'stop', unresolved_blockers: ['src/app.ts:1:real-stop'], evidence_paths: [vLoc.reviewLog], source: 'stop' }],
    }, null, 2) + '\n');
    fs.writeFileSync(vLoc.reviewLog, [
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, completed: false, converged: false, status: 'stopped', commit_full: v1.head, tree: v1.tree, wtree: v1.tree, timestamp: tV0, findings: [{ fingerprint: 'src/app.ts:1:real-stop', severity: 'CRITICAL', blocking: true, action: 'open' }] }),
      JSON.stringify({ skill: 'codex-review', via: 'ship', status: 'clean', completed: true, converged: true, commit_full: v1.head, tree: v1.tree, timestamp: tV2, review_binding: { state: 'verified', started_at: tV2, start_wtree: v1.tree, end_wtree: v1.tree }, findings: [] }),
    ].join('\n') + '\n');
    const vSum = readBranchRoundSummary(fVoice.dir, fVoice.env)!;
    expect(vSum.records.some(r => r.pass_id === 'codex-review' && r.voices_only === true)).toBe(true);
    expect(vSum.evidence.valid).toBe(false);
    expect(unresolvedCapStopAt(fVoice.dir, fVoice.env, { head: v1.head, tree: v1.tree, base: 'main' }).blocked).toBe(true);

    // 9e. bindingStartAt precedence (red-team#1): spoofed future caller timestamp cannot hijack read_only dispatch,
    // while genuine post-dispatch bindingStartAt with date-only caller timestamp binds cleanly!
    const fTs = makeFixture({ branch: 'feat-p1-ts-bind' });
    const ts1 = fTs.commitFile('src/app.ts', 'export const ts = 1;\n', 'feat: ts1');
    const tsLoc = branchRoundsPath(fTs.dir, fTs.env);
    fs.mkdirSync(path.dirname(tsLoc.reviewLog), { recursive: true });
    fs.mkdirSync(path.dirname(tsLoc.file), { recursive: true });
    const tPre = new Date(Date.now() - 30_000).toISOString();
    const tStop = new Date(Date.now() - 20_000).toISOString();
    const tDisp = new Date(Date.now() - 10_000).toISOString();
    const tPost = new Date(Date.now() - 5_000).toISOString();
    fs.writeFileSync(tsLoc.file, JSON.stringify({
      v: 1, branch: 'feat-p1-ts-bind', slug: tsLoc.slug, updated_at: tDisp,
      rounds: [{ id: 'ro-1', round_kind: 'full', source: 'dispatch', read_only: true, pass_id: 'p3', head: ts1.head, tree: ts1.tree, wtree: ts1.tree, started_at: tDisp, status: 'in_progress', blocking_open: [], evidence_paths: [] }],
      stops: [{ at: tStop, head: ts1.head, tree: ts1.tree, rounds: 2, cap: 2, reason: 'stop', unresolved_blockers: ['src/app.ts:1:pre'], evidence_paths: [], source: 'stop' }],
    }, null, 2) + '\n');
    // Spoofed caller timestamp 2099-01-01 with pre-stop bindingStartAt MUST NOT match ro-1 or clear stop!
    fs.writeFileSync(tsLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 3, completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, findings: [],
      commit_full: ts1.head, tree: ts1.tree, wtree: ts1.tree, timestamp: '2099-01-01T00:00:00.000Z',
      review_binding: { state: 'verified', started_at: tPre, start_wtree: ts1.tree, end_wtree: ts1.tree },
    }) + '\n');
    const tsSpoof = readBranchRoundSummary(fTs.dir, fTs.env)!;
    expect(tsSpoof.records.find(r => r.id === 'ro-1')?.status).toBe('in_progress');
    expect(unresolvedCapStopAt(fTs.dir, fTs.env, { head: ts1.head, tree: ts1.tree, base: 'main' }).blocked).toBe(true);
    // Genuine post-dispatch bindingStartAt with date-only caller timestamp binds cleanly and clears stop!
    fs.writeFileSync(tsLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 3, completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, findings: [],
      commit_full: ts1.head, tree: ts1.tree, wtree: ts1.tree, timestamp: '2026-12-15',
      review_binding: { state: 'verified', started_at: tPost, start_wtree: ts1.tree, end_wtree: ts1.tree },
    }) + '\n');
    const tsLegit = readBranchRoundSummary(fTs.dir, fTs.env)!;
    expect(tsLegit.records.find(r => r.id === 'ro-1')?.status).toBe('clean');
    expect(unresolvedCapStopAt(fTs.dir, fTs.env, { head: ts1.head, tree: ts1.tree, base: 'main' }).blocked).toBe(false);

    // 9f. Carried-ancestor cap-stop (red-team#3) + '?::' stop in hasUnlocatedOpen + in_progress shadowing
    const fCarry = makeFixture({ branch: 'feat-p1-carry' });
    const c1 = fCarry.commitFile('src/app.ts', 'export const c = 1;\n', 'feat: c1');
    const c2 = fCarry.commitFile('src/app.ts', 'export const c = 2;\n', 'feat: c2');
    const cLoc = branchRoundsPath(fCarry.dir, fCarry.env);
    fs.mkdirSync(path.dirname(cLoc.reviewLog), { recursive: true });
    fs.mkdirSync(path.dirname(cLoc.file), { recursive: true });
    fs.writeFileSync(cLoc.file, JSON.stringify({
      v: 1, branch: 'feat-p1-carry', slug: cLoc.slug, updated_at: tPre,
      rounds: [
        { id: 'c-r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: tPre, completed_at: tPre, status: 'issues_found', blocking_open: ['src/app.ts:1:old'], evidence_paths: [] },
        { id: 'c-r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: tStop, completed_at: tStop, status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [{ at: tDisp, head: c2.head, tree: c2.tree, rounds: 2, cap: 2, reason: 'unlocated', unresolved_blockers: ['?::'], evidence_paths: [], source: 'stop' }],
    }, null, 2) + '\n');
    fs.writeFileSync(cLoc.reviewLog, JSON.stringify({
      skill: 'codex-review', via: 'ship', status: 'completed', commit: c2.head.slice(0, 7),
      tree: '', review_binding: { end_wtree: c2.tree }, findings: 2, findings_fixed: 0, timestamp: tStop,
    }) + '\n');
    // At c2: '?::' stop invalidates evidence and blocks unresolvedCapStopAt
    expect(readBranchRoundSummary(fCarry.dir, fCarry.env)!.evidence.valid).toBe(false);
    expect(unresolvedCapStopAt(fCarry.dir, fCarry.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked).toBe(true);
    // Plain-docs commit c3 on top of capped c2 MUST STILL block unresolvedCapStopAt(c3) via carried-ancestor scan!
    const c3 = fCarry.commitFile('README.md', '# plain docs carry\n', 'docs: plain carry');
    expect(unresolvedCapStopAt(fCarry.dir, fCarry.env, { head: c3.head, tree: c3.tree, base: 'main' }).blocked).toBe(true);

    // 9g. Derived --findings hydration (red-team#4) + claimed edge-case-audit shortfall
    const fHyd = makeFixture({ branch: 'feat-p1-hydrate' });
    const hy1 = fHyd.commitFile('src/app.ts', 'export const hy = 1;\n', 'feat: hy1');
    expect(runBin(fHyd, 'gstack-approvals', ['rule', '--finding', 'src/app.ts:1:derived-bug', '--head', hy1.head, '--reason', 'ruled derived', '--words', 'approved derived', '--by', 'Captain Fixture (FX-1)']).status).toBe(EXIT.ok);
    const hyLoc = branchRoundsPath(fHyd.dir, fHyd.env);
    fs.mkdirSync(path.dirname(hyLoc.reviewLog), { recursive: true });
    const fFile = path.join(path.dirname(hyLoc.reviewLog), 'derived-findings.jsonl');
    fs.writeFileSync(fFile, JSON.stringify({ fingerprint: 'src/app.ts:1:derived-bug', severity: 'CRITICAL', status: 'open', summary: 'real bug' }) + '\n');
    fs.writeFileSync(hyLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, completed: true, converged: false, status: 'issues_open', status_source: 'derived',
      findings_file: fFile, findings_total: 1, findings_open: 1, issues_found: 1, unresolved: 1, critical_gaps: 1,
      commit_full: hy1.head, tree: hy1.tree, wtree: hy1.tree, timestamp: tIso,
      review_binding: { state: 'verified', started_at: tIso, start_wtree: hy1.tree, end_wtree: hy1.tree },
    }) + '\n');
    const hySum = readBranchRoundSummary(fHyd.dir, fHyd.env)!;
    expect(hySum.records[0]?.unlocated_blocking).toBeUndefined();
    expect(hySum.evidence.valid).toBe(true);
    // Claimed edge-case-audit shortfall (issues_found: 2, critical: 2 with 1 informational item) sets unlocated_blocking
    fs.appendFileSync(hyLoc.reviewLog, JSON.stringify({
      skill: 'edge-case-audit', via: 'ship', status: 'issues_found', issues_found: 2, critical: 2,
      commit_full: hy1.head, tree: hy1.tree, timestamp: tIso,
      findings: [{ fingerprint: 'src/app.ts:1:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
    }) + '\n');
    expect(readBranchRoundSummary(fHyd.dir, fHyd.env)!.evidence.valid).toBe(false);
  }, 120_000);
});
