/**
 * Combined regression suite for decoupled exact-tree stage resume and the durable
 * per-branch two-round review cap.
 *
 * Value: protects=pre-mutation cap/admission gating on `gstack-review-dispatch resume`
 * across admitted in-flight round 2 / Step 11 passes, finalized rounds, cap-stopped heads,
 * unadmitted manifests (local 2/2 and PR-history-only 2/2), tree edits at 2/2, and
 * unconsumed unmatched review starts; fails_when=resume mutates review-ledger.jsonl or
 * pass-manifest.json before cap/admission refusal, blocks lawful same-round completion of
 * an in-flight sent reader without output, allows a third round after a tree edit at 2/2,
 * or accepts an unrelated manifest while an unconsumed start exists;
 * why_new=integration of decoupled stage resume with the pre-PR branch two-round cap;
 * seam=bin/gstack-review-dispatch, lib/branch-review-rounds.ts, lib/review-stages.ts,
 * bin/gstack-ship-receipt; no_claim=provider-specific or citation-specific send caps.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { EXIT } from '../lib/headless-artifacts';
import { checkoutTree } from '../lib/review-brief';
import { readManifest } from '../lib/review-pass';
import { evaluateDispatchGate, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { matchesOriginalInterruptedManifest, readUnconsumedStarts, type ManifestStartMeta, type UnconsumedReviewStart } from '../lib/branch-review-starts';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const tmps: string[] = [];

afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function sh(cwd: string, env: Record<string, string>, cmd: string): string {
  const r = spawnSync('bash', ['-c', cmd], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`sh failed (${r.status}): ${cmd}\n${r.stdout}\n${r.stderr}`);
  return r.stdout.trim();
}

function runBin(cwd: string, env: Record<string, string>, name: string, args: string[]) {
  return spawnSync(path.join(BIN, name), args, {
    cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
  });
}

function makeFixtureRepo(branch = 'feat/stage-resume-cap') {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-stage-cap-'));
  tmps.push(rootTmp);
  const dir = path.join(rootTmp, 'repo');
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GSTACK_STATE_ROOT: stateDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  sh(dir, env, 'git init -q -b main && git config user.name Test && git config user.email test@example.com');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/server.ts'), 'export const port = 3000;\n');
  sh(dir, env, 'git add -A && git commit -qm base');
  sh(dir, env, `git checkout -qb ${branch}`);
  fs.writeFileSync(
    path.join(dir, 'src/server.ts'),
    'import http from "node:http";\nexport const charge_usd = 5;\nexport const srv = http.createServer((_q, res) => res.end("ok"));\n',
  );
  sh(dir, env, 'git add -A && git commit -qm round1-change');
  return { dir, env, stateDir, workDir };
}

function cleanReplyFor(role: string, tree: string): string {
  const header = `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=0`;
  if (role === 'adversarial-native' || role === 'outside-voice') {
    return `${header}\n\nNo issues found after reading the branch diff.\n\nRecommendation: approve`;
  }
  return `${header}\n\nNO FINDINGS`;
}

function completeReader(
  dir: string,
  env: Record<string, string>,
  ledger: string,
  merged: string,
  briefFile: string,
  role: string,
  name: string | undefined,
  tree: string,
): void {
  const sent = runBin(dir, env, 'gstack-review-dispatch', [
    'sent', '--ledger', ledger, '--role', role, ...(name ? ['--name', name] : []), '--sent', briefFile,
  ]);
  expect(sent.status, sent.stdout + sent.stderr).toBe(EXIT.ok);
  const outFile = path.join(path.dirname(ledger), `out-${role}-${name ?? 'default'}.txt`);
  fs.writeFileSync(outFile, cleanReplyFor(role, tree));
  const collect = runBin(dir, env, 'gstack-review-dispatch', [
    'collect', '--ledger', ledger, '--role', role, ...(name ? ['--name', name] : []), '--output', outFile, '--merged', merged,
  ]);
  expect(collect.status, collect.stdout + collect.stderr).toBe(EXIT.ok);
}

function markCollected(dir: string, env: Record<string, string>, mfPath: string, reader: string): void {
  expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', reader, '--state', 'intent']).status).toBe(EXIT.ok);
  expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', reader, '--state', 'created', '--path', '2']).status).toBe(EXIT.ok);
  expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', reader, '--state', 'collected']).status).toBe(EXIT.ok);
}

function logReviewPass(dir: string, env: Record<string, string>, skill: 'review' | 'adversarial-review', status: 'clean' | 'issues_found', findings?: Array<{ id: string; severity: string; action: string }>): void {
  const start = runBin(dir, env, 'gstack-review-log', ['--start', skill]);
  expect(start.status, start.stdout + start.stderr).toBe(EXIT.ok);
  const token = start.stdout.trim();
  const commit = sh(dir, env, 'git rev-parse --short HEAD');
  const payload = JSON.stringify({
    skill,
    via: 'ship',
    ...(skill === 'review' ? { pass: 1, review_scope: 'frozen' } : {}),
    status,
    completed: true,
    converged: true,
    commit,
    timestamp: new Date().toISOString(),
    ...(findings ? { findings } : {}),
  });
  const fin = runBin(dir, env, 'gstack-review-log', ['--finish', token, payload]);
  expect(fin.status, fin.stdout + fin.stderr).toBe(EXIT.ok);
}

function runCompletePass(dir: string, env: Record<string, string>, out: string, passId: string): string {
  const res = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', out, '--pass', passId, '--', '--gate-tagged', '0']);
  expect(res.status, res.stdout + res.stderr).toBe(EXIT.ok);
  const mfPath = path.join(out, 'pass-manifest.json');
  const tree = checkoutTree(dir)!;
  const m0 = readManifest(mfPath);
  for (const r of m0.readers.filter(x => x.stage === 'first' || x.stage === 'specialists')) {
    completeReader(dir, env, m0.ledger, m0.merged, r.file!, r.role!, r.name, tree);
    markCollected(dir, env, mfPath, r.reader);
  }
  expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']).status).toBe(EXIT.ok);
  const m1 = readManifest(mfPath);
  for (const r of m1.readers.filter(x => x.stage === 'red-team')) {
    completeReader(dir, env, m1.ledger, m1.merged, r.file!, r.role!, r.name, tree);
    markCollected(dir, env, mfPath, r.reader);
  }
  expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']).status).toBe(EXIT.ok);
  const m2 = readManifest(mfPath);
  for (const r of m2.readers.filter(x => x.stage === 'voices')) {
    completeReader(dir, env, m2.ledger, m2.merged, r.file!, r.role!, r.name, tree);
    markCollected(dir, env, mfPath, r.reader);
  }
  const judged = path.join(out, 'judged.jsonl');
  expect(runBin(dir, env, 'gstack-review-dispatch', ['judge', '--ledger', m2.ledger, '--merged', m2.merged, '--judged', judged]).status).toBe(EXIT.ok);
  logReviewPass(dir, env, 'review', 'clean');
  return mfPath;
}

describe('combined decoupled stage-resume and two-round branch cap', () => {
  test('1. lawful same-round stage completion at 2/2 preserves bound stages (including sent reader without output) without consuming a 3rd round', () => {
    const { dir, env, workDir } = makeFixtureRepo();
    runCompletePass(dir, env, path.join(workDir, 'run/p1'), 'p1');
    expect(readBranchRoundSummary(dir, env)?.rounds).toBe(1);

    // Fix commit -> round 2/2 starts
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const fee_usd = 2;\n');
    sh(dir, env, 'git add -A && git commit -qm round2-change');
    const head2 = sh(dir, env, 'git rev-parse HEAD');
    const tree2 = checkoutTree(dir)!;

    const p2Out = path.join(workDir, 'run/p2');
    const p2 = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0']);
    expect(p2.status, p2.stdout + p2.stderr).toBe(EXIT.ok);
    expect(readBranchRoundSummary(dir, env)?.rounds).toBe(2);

    const mfPath = path.join(p2Out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);
    const spec = m0.readers.find(r => r.role === 'specialist-batched')!;
    completeReader(dir, env, m0.ledger, m0.merged, spec.file!, spec.role!, spec.name, tree2);
    markCollected(dir, env, mfPath, spec.reader);

    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']).status).toBe(EXIT.ok);
    const rt = readManifest(mfPath).readers.find(r => r.reader === 'red-team')!;
    completeReader(dir, env, m0.ledger, m0.merged, rt.file!, rt.role!, rt.name, tree2);
    markCollected(dir, env, mfPath, rt.reader);

    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']).status).toBe(EXIT.ok);
    const mV = readManifest(mfPath);
    const targeted = mV.readers.find(r => r.reader === 'targeted')!;
    // Targeted was sent but returned no output (NOT_COLLECTED)
    expect(runBin(dir, env, 'gstack-review-dispatch', ['sent', '--ledger', mV.ledger, '--role', 'targeted', '--sent', targeted.file!]).status).toBe(EXIT.ok);

    // Receipt write refuses incomplete mandatory stage
    const badReceipt = path.join(workDir, 'bad-receipt.json');
    const wFail = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '5373', '--head', head2, '--base', 'main', '--version', '1.0.0',
      '--review-manifest', mfPath, '--out', badReceipt,
    ]);
    expect(wFail.status).toBe(EXIT.refused);
    expect(wFail.stderr).toContain('RECEIPT_REVIEW_INCOMPLETE');
    expect(fs.existsSync(badReceipt)).toBe(false);

    // Even after a same-head refused 3rd pass records a cap-refusal stop, the admitted unfinalized round-2 manifest can still resume
    const refusedP3 = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(workDir, 'run/p3-same-head'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(refusedP3.status).toBe(EXIT.refused);
    expect(refusedP3.stdout + refusedP3.stderr).toContain('PR_ROUND_CAP');

    // Single-stage resume on admitted in-flight round 2 succeeds without consuming a 3rd round
    const res1 = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'targeted']);
    expect(res1.status, res1.stdout + res1.stderr).toBe(EXIT.ok);
    expect(res1.stdout).toContain('STAGE_RESUME: reader=targeted');
    expect(res1.stdout).toContain('attempt=1');
    expect(readBranchRoundSummary(dir, env)?.rounds).toBe(2);

    // Functional specialist was NOT re-rendered
    const specRenders = fs.readFileSync(mV.ledger, 'utf8').split('\n').filter(l => l.includes('"event":"rendered"') && l.includes('"reader":"specialist-batched"')).length;
    expect(specRenders).toBe(1);

    // Second resume of the same unbound reader hits STAGE_RESUME_CAP before mutating ledger/manifest
    const ledgerBefore = fs.readFileSync(mV.ledger, 'utf8');
    const manifestBefore = fs.readFileSync(mfPath, 'utf8');
    const res2 = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'targeted']);
    expect(res2.status).toBe(EXIT.refused);
    expect(res2.stderr).toContain('STAGE_RESUME_CAP');
    expect(fs.readFileSync(mV.ledger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(mfPath, 'utf8')).toBe(manifestBefore);
  }, 60_000);

  test('2. in-flight p2-voices allows lawful sent-reader resume (no blanket ban), while post-finalization p2-voices refuses PR_ROUND_CAP before any mutation', () => {
    const { dir, env, workDir } = makeFixtureRepo();
    runCompletePass(dir, env, path.join(workDir, 'run/p1'), 'p1');
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const tax_usd = 1;\n');
    sh(dir, env, 'git add -A && git commit -qm round2-change');
    // Round 2 Step 9 completes with an open blocking finding on a gate-class diff -> Step 11 p2-voices plans NEXT: voices
    const p2Out = path.join(workDir, 'run/p2');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '1']).status).toBe(EXIT.ok);
    logReviewPass(dir, env, 'review', 'issues_found', [{ id: 'src/server.ts:3:money', severity: 'CRITICAL', action: 'open' }]);
    expect(readBranchRoundSummary(dir, env)?.rounds).toBe(2);

    // Step 11 p2-voices admitted as non-round after Step 9 on exact same H2/T2 (gate-class NEXT: voices)
    const vOut = path.join(workDir, 'run/p2-voices');
    const vPass = runBin(dir, env, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', vOut, '--pass', 'p2-voices', '--voices',
      '--', '--pass', '2', '--last', 'full', '--open-blocking', '--gate-tagged', '1',
    ]);
    expect(vPass.status, vPass.stdout + vPass.stderr).toBe(EXIT.ok);
    const vMf = path.join(vOut, 'pass-manifest.json');
    const stV = runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', vMf, '--stage', 'voices']);
    expect(stV.status, stV.stdout + stV.stderr).toBe(EXIT.ok);
    const mV = readManifest(vMf);
    const ov = mV.readers.find(r => r.reader === 'outside-voice')!;
    expect(runBin(dir, env, 'gstack-review-dispatch', ['sent', '--ledger', mV.ledger, '--role', 'outside-voice', '--sent', ov.file!]).status).toBe(EXIT.ok);

    // Snapshot pre-resume p2-voices to test post-finalization refusal cleanly later
    const vCopyOut = path.join(workDir, 'run/p2-voices-post');
    fs.cpSync(vOut, vCopyOut, { recursive: true });
    const vCopyMf = path.join(vCopyOut, 'pass-manifest.json');
    const vCopyLedger = path.join(vCopyOut, 'review-ledger.jsonl');
    const copyManifestObj = JSON.parse(fs.readFileSync(vCopyMf, 'utf8'));
    copyManifestObj.out = vCopyOut;
    copyManifestObj.ledger = vCopyLedger;
    copyManifestObj.merged = path.join(vCopyOut, 'merged.jsonl');
    for (const r of copyManifestObj.readers) {
      if (typeof r.file === 'string') r.file = r.file.replace(vOut, vCopyOut);
    }
    fs.writeFileSync(vCopyMf, JSON.stringify(copyManifestObj, null, 2) + '\n');
    fs.writeFileSync(vCopyLedger, fs.readFileSync(vCopyLedger, 'utf8').replaceAll(vOut, vCopyOut));

    // 2a: Lawful in-flight p2-voices resume of already-sent outside-voice with no output succeeds (no blanket ban on sent readers)
    const okResume = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', vMf, '--reader', 'outside-voice']);
    expect(okResume.status, okResume.stdout + okResume.stderr).toBe(EXIT.ok);
    expect(okResume.stdout).toContain('STAGE_RESUME: reader=outside-voice');
    expect(readBranchRoundSummary(dir, env)?.rounds).toBe(2);

    // 2b: Once Step 11 voice pass logs its finalizing adversarial-review row on H2/T2, resume refuses PR_ROUND_CAP BEFORE ANY MUTATION
    logReviewPass(dir, env, 'adversarial-review', 'clean');
    const ledgerBefore = fs.readFileSync(vCopyLedger, 'utf8');
    const manifestBefore = fs.readFileSync(vCopyMf, 'utf8');
    const blockedResume = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', vCopyMf, '--reader', 'outside-voice']);
    expect(blockedResume.status).toBe(EXIT.refused);
    expect(blockedResume.stdout + blockedResume.stderr).toContain('PR_ROUND_CAP');
    expect(fs.readFileSync(vCopyLedger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(vCopyMf, 'utf8')).toBe(manifestBefore);
  }, 60_000);

  test('3. finalized round 2 manifest refuses resume BEFORE ANY MUTATION with PR_ROUND_CAP', () => {
    const { dir, env, workDir } = makeFixtureRepo();
    runCompletePass(dir, env, path.join(workDir, 'run/p1'), 'p1');
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const rate_usd = 3;\n');
    sh(dir, env, 'git add -A && git commit -qm round2-change');

    const p2Out = path.join(workDir, 'run/p2');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mfPath = path.join(p2Out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);
    const tree2 = checkoutTree(dir)!;
    const spec = m0.readers.find(r => r.role === 'specialist-batched')!;
    completeReader(dir, env, m0.ledger, m0.merged, spec.file!, spec.role!, spec.name, tree2);
    markCollected(dir, env, mfPath, spec.reader);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']).status).toBe(EXIT.ok);
    const rt = readManifest(mfPath).readers.find(r => r.reader === 'red-team')!;
    completeReader(dir, env, m0.ledger, m0.merged, rt.file!, rt.role!, rt.name, tree2);
    markCollected(dir, env, mfPath, rt.reader);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']).status).toBe(EXIT.ok);
    const ov = readManifest(mfPath).readers.find(r => r.reader === 'outside-voice')!;
    expect(runBin(dir, env, 'gstack-review-dispatch', ['sent', '--ledger', m0.ledger, '--role', 'outside-voice', '--sent', ov.file!]).status).toBe(EXIT.ok);

    // Step 9.4 finalizes round 2 with an open blocker
    logReviewPass(dir, env, 'review', 'issues_found', [{ id: 'src/server.ts:2:money', severity: 'CRITICAL', action: 'open' }]);

    const ledgerBefore = fs.readFileSync(m0.ledger, 'utf8');
    const manifestBefore = fs.readFileSync(mfPath, 'utf8');
    const refused = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'outside-voice']);
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.stdout + refused.stderr).toContain('PR_ROUND_CAP');
    expect(fs.readFileSync(m0.ledger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(mfPath, 'utf8')).toBe(manifestBefore);
  }, 60_000);

  test('4. unadmitted manifest at 2/2 (local ledger or PR-history-only fresh checkout) refuses resume BEFORE ANY MUTATION', () => {
    const { dir, env, workDir } = makeFixtureRepo();
    const p1Out = path.join(workDir, 'run/p1');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mfPath = path.join(p1Out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);
    const tree1 = checkoutTree(dir)!;
    const spec = m0.readers.find(r => r.role === 'specialist-batched')!;
    completeReader(dir, env, m0.ledger, m0.merged, spec.file!, spec.role!, spec.name, tree1);
    markCollected(dir, env, mfPath, spec.reader);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']).status).toBe(EXIT.ok);
    const ov = readManifest(mfPath).readers.find(r => r.reader === 'outside-voice')!;
    expect(runBin(dir, env, 'gstack-review-dispatch', ['sent', '--ledger', m0.ledger, '--role', 'outside-voice', '--sent', ov.file!]).status).toBe(EXIT.ok);

    // Move to a fresh GSTACK_STATE_ROOT with zero local rounds, backed by a fake gh reporting 2/2 PR history
    const freshState = path.join(workDir, 'gstack-fresh-state');
    const fakeBin = path.join(workDir, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const headSha = sh(dir, env, 'git rev-parse HEAD');
    const prBody = [
      '<!-- gstack:agent-notes -->',
      '```gstack-receipt-runs',
      JSON.stringify({ run: 'prior-1', head: headSha, review_loop: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen' } }),
      '```',
    ].join('\n');
    const fakeGh = path.join(fakeBin, 'gh');
    fs.writeFileSync(
      fakeGh,
      `#!/usr/bin/env bash
if [[ "$1" == "pr" && "$2" == "list" ]]; then
  if [[ "$*" == *"--jq"* ]]; then
    echo '5373'
  else
    echo '[{"number":5373,"headRefName":"feat/stage-resume-cap"}]'
  fi
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ "$*" == *".body"* ]]; then
    cat <<'BODY'
${prBody}
BODY
  else
    cat <<'BODY'
${JSON.stringify({ body: prBody })}
BODY
  fi
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );
    sh(dir, env, 'git remote add origin https://github.com/example/repo.git');
    const freshEnv: Record<string, string> = {
      ...env,
      GSTACK_STATE_ROOT: freshState,
      PATH: `${fakeBin}:${env.PATH}`,
    };

    const ledgerBefore = fs.readFileSync(m0.ledger, 'utf8');
    const manifestBefore = fs.readFileSync(mfPath, 'utf8');
    const refused = runBin(dir, freshEnv, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'outside-voice']);
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.stdout + refused.stderr).toContain('PR_ROUND_CAP');
    expect(fs.readFileSync(m0.ledger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(mfPath, 'utf8')).toBe(manifestBefore);
  }, 60_000);

  test('5. tree edit after incomplete 2/2 stage refuses resume (STAGE_RESUME_STALE_TREE), fresh pass (PR_ROUND_CAP), and receipt write', () => {
    const { dir, env, workDir } = makeFixtureRepo();
    runCompletePass(dir, env, path.join(workDir, 'run/p1'), 'p1');
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const cost_usd = 4;\n');
    sh(dir, env, 'git add -A && git commit -qm round2-change');
    const tree2 = checkoutTree(dir)!;

    const p2Out = path.join(workDir, 'run/p2');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mfPath = path.join(p2Out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);
    const spec = m0.readers.find(r => r.role === 'specialist-batched')!;
    completeReader(dir, env, m0.ledger, m0.merged, spec.file!, spec.role!, spec.name, tree2);
    markCollected(dir, env, mfPath, spec.reader);

    // Dirty tracked edit refuses resume with STAGE_RESUME_STALE_TREE and zero mutation
    fs.appendFileSync(path.join(dir, 'src/server.ts'), '// dirty\n');
    const ledgerBefore = fs.readFileSync(m0.ledger, 'utf8');
    const manifestBefore = fs.readFileSync(mfPath, 'utf8');
    const dirtyRes = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'red-team']);
    expect(dirtyRes.status).toBe(EXIT.refused);
    expect(dirtyRes.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.readFileSync(m0.ledger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(mfPath, 'utf8')).toBe(manifestBefore);

    // Commit edit (H3/T3): receipt refuses STAGE_RESUME_STALE_TREE before cap stop, resume refuses STAGE_RESUME_STALE_TREE, pass p3 refuses PR_ROUND_CAP, receipt after cap stop refuses RECEIPT_BLOCKER_OPEN
    sh(dir, env, 'git add -A && git commit -qm round3-edit');
    const head3 = sh(dir, env, 'git rev-parse HEAD');

    const staleReceipt1 = path.join(workDir, 'stale-receipt-1.json');
    const wStaleBeforeStop = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '5373', '--head', head3, '--base', 'main', '--version', '1.0.0',
      '--review-manifest', mfPath, '--out', staleReceipt1,
    ]);
    expect(wStaleBeforeStop.status).toBe(EXIT.refused);
    expect(wStaleBeforeStop.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.existsSync(staleReceipt1)).toBe(false);

    const staleRes = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'red-team']);
    expect(staleRes.status).toBe(EXIT.refused);
    expect(staleRes.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.readFileSync(m0.ledger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(mfPath, 'utf8')).toBe(manifestBefore);

    const p3 = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(workDir, 'run/p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(p3.status).toBe(EXIT.refused);
    expect(p3.stdout + p3.stderr).toContain('PR_ROUND_CAP');

    const staleReceipt2 = path.join(workDir, 'stale-receipt-2.json');
    const wStaleAfterStop = runBin(dir, env, 'gstack-ship-receipt', [
      'write', '--pr', '5373', '--head', head3, '--base', 'main', '--version', '1.0.0',
      '--review-manifest', mfPath, '--out', staleReceipt2,
    ]);
    expect(wStaleAfterStop.status).toBe(EXIT.refused);
    expect(wStaleAfterStop.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    expect(fs.existsSync(staleReceipt2)).toBe(false);
  }, 60_000);

  test('6. unconsumed unmatched review start blocks unrelated resume BEFORE ANY MUTATION (AMBIGUOUS_REVIEW_START) while allowing the matching manifest', () => {
    const { dir, env, workDir } = makeFixtureRepo();
    const origOut = path.join(workDir, 'run/p1-orig');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', origOut, '--pass', 'p1-orig', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const origMf = path.join(origOut, 'pass-manifest.json');
    const mOrig = readManifest(origMf);
    const tree1 = checkoutTree(dir)!;
    const specOrig = mOrig.readers.find(r => r.role === 'specialist-batched')!;
    completeReader(dir, env, mOrig.ledger, mOrig.merged, specOrig.file!, specOrig.role!, specOrig.name, tree1);
    markCollected(dir, env, origMf, specOrig.reader);

    // Clone an unrelated manifest before simulating a pre-ledger interrupted start
    const otherOut = path.join(workDir, 'run/p1-other');
    fs.cpSync(origOut, otherOut, { recursive: true });
    const otherMf = path.join(otherOut, 'pass-manifest.json');
    const otherLedger = path.join(otherOut, 'review-ledger.jsonl');
    const otherObj = JSON.parse(fs.readFileSync(otherMf, 'utf8'));
    otherObj.pass = 'p1-other';
    otherObj.out = otherOut;
    otherObj.ledger = otherLedger;
    otherObj.merged = path.join(otherOut, 'merged.jsonl');
    for (const r of otherObj.readers) {
      if (typeof r.file === 'string') r.file = r.file.replace(origOut, otherOut);
    }
    fs.writeFileSync(otherMf, JSON.stringify(otherObj, null, 2) + '\n');
    fs.writeFileSync(otherLedger, fs.readFileSync(otherLedger, 'utf8').replaceAll(origOut, otherOut));

    // Remove the branch round ledger so the unconsumed start is unmatched (interrupted before round ledger entry)
    const summaryBefore = readBranchRoundSummary(dir, env)!;
    fs.rmSync(summaryBefore.file, { force: true });

    // Create an unconsumed start token bound strictly to p1-orig (not in any recorded round out)
    const start = runBin(dir, env, 'gstack-review-log', ['--start', 'review']);
    expect(start.status, start.stdout + start.stderr).toBe(EXIT.ok);
    const token = start.stdout.trim();
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', origMf, '--log-start', 'review', '--token', token]).status).toBe(EXIT.ok);

    // Unrelated manifest refuses AMBIGUOUS_REVIEW_START before any mutation
    const ledgerBefore = fs.readFileSync(otherLedger, 'utf8');
    const manifestBefore = fs.readFileSync(otherMf, 'utf8');
    const blocked = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', otherMf, '--reader', 'red-team']);
    expect(blocked.status).toBe(EXIT.refused);
    expect(blocked.stdout + blocked.stderr).toContain('AMBIGUOUS_REVIEW_START');
    expect(fs.readFileSync(otherLedger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(otherMf, 'utf8')).toBe(manifestBefore);

    // Original matching manifest (holding token in log_starts) succeeds
    const allowed = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', origMf, '--reader', 'red-team']);
    expect(allowed.status, allowed.stdout + allowed.stderr).toBe(EXIT.ok);
    expect(allowed.stdout).toContain('STAGE_RESUME: reader=red-team');
  }, 60_000);

  test('7. no-PR historical completed round (stale tree + abandoned run marker): current-holder auto-preserves 1 once; changed-holder requires explicit bound prior', () => {
    const { dir, env, workDir } = makeFixtureRepo();
    const head1 = sh(dir, env, 'git rev-parse --short HEAD');
    // Seed 1 historical completed via:ship round (4 outputs on old tree, no branch ledger file yet)
    logReviewPass(dir, env, 'review', 'clean');
    // Simulate an abandoned ship-run marker and a newer commit so the historical round's tree is stale
    const runFile = sh(dir, env, 'git rev-parse --git-path gstack-ship-run');
    fs.writeFileSync(path.resolve(dir, runFile), JSON.stringify({ run: 'old-abandoned', state: 'abandoned', at: new Date().toISOString() }) + '\n');
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const retry_usd = 9;\n');
    sh(dir, env, 'git add -A && git commit -qm after-abandoned');

    // 7a. Current-holder path (same GSTACK_STATE_ROOT, no PR/body): auto-preserves the 1 prior exactly once, stale credit
    const curSum = readBranchRoundSummary(dir, env)!;
    expect(curSum.rounds).toBe(1);
    expect(curSum.evidence.valid).toBe(false);
    expect(curSum.evidence.reason).toContain('prior clean credit invalidated');
    const curPlan = runBin(dir, env, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(curPlan.status, curPlan.stdout + curPlan.stderr).toBe(EXIT.ok);
    expect(curPlan.stdout).toContain('pr_rounds=1');
    expect(curPlan.stdout).toContain('REVIEW_EVIDENCE: invalidated');
    expect(curPlan.stdout).toContain('PASS_COUNT: finished=0');

    const p2Cur = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(workDir, 'run/p2-cur'), '--pass', 'p2-cur', '--', '--gate-tagged', '0']);
    expect(p2Cur.status, p2Cur.stdout + p2Cur.stderr).toBe(EXIT.ok);
    expect(readBranchRoundSummary(dir, env)?.rounds).toBe(2);
    const p3Cur = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(workDir, 'run/p3-cur'), '--pass', 'p3-cur', '--', '--gate-tagged', '0']);
    expect(p3Cur.status).toBe(EXIT.refused);
    expect(p3Cur.stdout + p3Cur.stderr).toContain('PR_ROUND_CAP');

    // 7b. Changed-holder path (fresh GSTACK_STATE_ROOT, no PR/body): cannot infer prior without explicit flags; explicit --prior-rounds 1 --prior-full 1 preserves 1 once before manifest
    const freshState = path.join(workDir, 'gstack-changed-holder');
    const freshEnv: Record<string, string> = { ...env, GSTACK_STATE_ROOT: freshState };
    expect(readBranchRoundSummary(dir, freshEnv)?.rounds).toBe(0);
    const barePlan = runBin(dir, freshEnv, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(barePlan.status).toBe(EXIT.ok);
    expect(barePlan.stdout).not.toContain('pr_rounds=1');

    // Explicit bound prior on dispatch pass persists external_prior_rounds=1 before manifest and counts 1+1=2 (never 3)
    const p2Fresh = runBin(dir, freshEnv, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(workDir, 'run/p2-fresh'), '--pass', 'p2-fresh',
      '--', '--prior-rounds', '1', '--prior-full', '1', '--gate-tagged', '0',
    ]);
    expect(p2Fresh.status, p2Fresh.stdout + p2Fresh.stderr).toBe(EXIT.ok);
    const freshAfter = readBranchRoundSummary(dir, freshEnv)!;
    expect(freshAfter.rounds).toBe(2);
    expect(freshAfter.full).toBe(2);
    expect(freshAfter.records.length).toBe(1);
    const p3Fresh = runBin(dir, freshEnv, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(workDir, 'run/p3-fresh'), '--pass', 'p3-fresh', '--', '--gate-tagged', '0']);
    expect(p3Fresh.status).toBe(EXIT.refused);
    expect(p3Fresh.stdout + p3Fresh.stderr).toContain('PR_ROUND_CAP');
    expect(head1.length).toBeGreaterThan(0);
  }, 60_000);

  test('8. Step-11 voices_only caps active fan-outs to 1 per head/tree and binds its start token at 2/2 without self-blocking', () => {
    const { dir, env, workDir } = makeFixtureRepo('feat/voices-slot-cap');
    runCompletePass(dir, env, path.join(workDir, 'run/p1'), 'p1');
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const slot_usd = 4;\n');
    sh(dir, env, 'git add -A && git commit -qm round2-voices-slot');
    const p2Out = path.join(workDir, 'run/p2');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '1']).status).toBe(EXIT.ok);
    logReviewPass(dir, env, 'review', 'issues_found', [{ id: 'src/server.ts:3:money', severity: 'CRITICAL', action: 'open' }]);
    expect(readBranchRoundSummary(dir, env)?.rounds).toBe(2);

    // First Step-11 voices_only dispatch on H2/T2 succeeds without raising rounds
    const vOut1 = path.join(workDir, 'run/p2-voices-1');
    const v1 = runBin(dir, env, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', vOut1, '--pass', 'p2-voices', '--voices',
      '--', '--pass', '2', '--last', 'full', '--open-blocking', '--gate-tagged', '1',
    ]);
    expect(v1.status, v1.stdout + v1.stderr).toBe(EXIT.ok);
    expect(readBranchRoundSummary(dir, env)?.rounds).toBe(2);
    const vMf1 = path.join(vOut1, 'pass-manifest.json');

    // Second different --out BEFORE any voice log finishes MUST refuse duplicate voice fan-out
    const vOut2 = path.join(workDir, 'run/p2-voices-2');
    const v2 = runBin(dir, env, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', vOut2, '--pass', 'p2-voices-2', '--voices',
      '--', '--pass', '2', '--last', 'full', '--open-blocking', '--gate-tagged', '1',
    ]);
    expect(v2.status).toBe(EXIT.refused);
    expect(v2.stdout + v2.stderr).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(path.join(vOut2, 'pass-manifest.json'))).toBe(false);

    // Copied unadmitted voices_only manifest MUST also refuse stage BEFORE voiceDone
    const vCopy = path.join(workDir, 'run/p2-voices-copy');
    fs.cpSync(vOut1, vCopy, { recursive: true });
    const vCopyMf = path.join(vCopy, 'pass-manifest.json');
    const copyObj = JSON.parse(fs.readFileSync(vCopyMf, 'utf8'));
    copyObj.out = vCopy;
    copyObj.ledger = path.join(vCopy, 'review-ledger.jsonl');
    copyObj.merged = path.join(vCopy, 'merged.jsonl');
    fs.writeFileSync(vCopyMf, JSON.stringify(copyObj, null, 2) + '\n');
    const copyStage = runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', vCopyMf, '--stage', 'voices']);
    expect(copyStage.status).toBe(EXIT.refused);
    expect(copyStage.stdout + copyStage.stderr).toContain('PR_ROUND_CAP');

    // capy-review-pass.js takes adversarial-review start token and binds it into vMf1.log_starts -> at 2/2 neither pass resume nor stage self-blocks
    const startRes = runBin(dir, env, 'gstack-review-log', ['--start', 'adversarial-review']);
    expect(startRes.status).toBe(EXIT.ok);
    const tok = startRes.stdout.trim();
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', vMf1, '--log-start', 'voices:adversarial-review', '--token', tok]).status).toBe(EXIT.ok);
    expect(readBranchRoundSummary(dir, env)?.unconsumed_starts).toEqual([]);
    const resumeV1 = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', vOut1, '--pass', 'p2-voices', '--voices']);
    expect(resumeV1.status, resumeV1.stdout + resumeV1.stderr).toBe(EXIT.ok);
    const stageV1 = runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', vMf1, '--stage', 'voices']);
    expect(stageV1.status, stageV1.stdout + stageV1.stderr).toBe(EXIT.ok);
  }, 60_000);

  test('9. pass(), stage(), and pass() resume hydrate 2/2 PR history on --post-review, stale --prior-rounds 1, and fresh checkouts; --audit-only rejected on full manifest', () => {
    const { dir, env, workDir } = makeFixtureRepo('feat/hydrate-all-paths');
    sh(dir, env, 'git remote add origin https://github.com/example/stage-cap.git');
    const p1Out = path.join(workDir, 'run/p1-local');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const p1Mf = path.join(p1Out, 'pass-manifest.json');

    // Fresh state root with fake gh reporting 2/2 PR history
    const freshState = path.join(workDir, 'gstack-hydrate-state');
    const fakeBin = path.join(workDir, 'fake-gh-hydrate');
    fs.mkdirSync(fakeBin, { recursive: true });
    const headSha = sh(dir, env, 'git rev-parse HEAD');
    const prBody = [
      '<!-- gstack:agent-notes -->',
      '```gstack-receipt-runs',
      JSON.stringify({ run: 'prior-1', head: headSha, review_loop: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen' } }),
      '```',
    ].join('\n');
    const fakeGh = path.join(fakeBin, 'gh');
    fs.writeFileSync(fakeGh, `#!/usr/bin/env bash
if [[ "$1" == "pr" && "$2" == "list" ]]; then
  if [[ "$*" == *"--jq"* ]]; then echo '5373'; else echo '[{"number":5373,"headRefName":"feat/hydrate-all-paths"}]'; fi
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ "$*" == *".body"* ]]; then
    cat <<'BODY'
${prBody}
BODY
  else
    cat <<'JSON'
${JSON.stringify({ body: prBody })}
JSON
  fi
  exit 0
fi
exit 1
`, { mode: 0o755 });
    const freshEnv: Record<string, string> = { ...env, GSTACK_STATE_ROOT: freshState, PATH: `${fakeBin}:${env.PATH ?? ''}` };

    // 9a. pass() with --post-review hydrates 2/2 PR and refuses BEFORE manifest creation
    const postOut = path.join(workDir, 'run/p-post-review');
    const postRes = runBin(dir, freshEnv, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', postOut, '--pass', 'p-post', '--', '--post-review', '--gate-tagged', '0']);
    expect(postRes.status).toBe(EXIT.refused);
    expect(postRes.stdout + postRes.stderr).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(path.join(postOut, 'pass-manifest.json'))).toBe(false);

    // 9b. Fresh checkout with stale --prior-rounds 1 --prior-full 1 hydrates 2/2 PR and refuses
    const freshState2 = path.join(workDir, 'gstack-hydrate-stale');
    const staleEnv: Record<string, string> = { ...env, GSTACK_STATE_ROOT: freshState2, PATH: `${fakeBin}:${env.PATH ?? ''}` };
    const staleOut = path.join(workDir, 'run/p-stale');
    const staleRes = runBin(dir, staleEnv, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', staleOut, '--pass', 'p-stale', '--', '--prior-rounds', '1', '--prior-full', '1', '--gate-tagged', '0']);
    expect(staleRes.status).toBe(EXIT.refused);
    expect(staleRes.stdout + staleRes.stderr).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(path.join(staleOut, 'pass-manifest.json'))).toBe(false);

    // 9c. stage() on fresh checkout hydrates 2/2 PR and refuses unadmitted p1 manifest BEFORE rendering
    const freshState3 = path.join(workDir, 'gstack-hydrate-stage');
    const stageEnv: Record<string, string> = { ...env, GSTACK_STATE_ROOT: freshState3, PATH: `${fakeBin}:${env.PATH ?? ''}` };
    const mfBefore = fs.readFileSync(p1Mf, 'utf8');
    const stRes = runBin(dir, stageEnv, 'gstack-review-dispatch', ['stage', '--manifest', p1Mf, '--stage', 'red-team']);
    expect(stRes.status).toBe(EXIT.refused);
    expect(stRes.stdout + stRes.stderr).toContain('PR_ROUND_CAP');
    expect(fs.readFileSync(p1Mf, 'utf8')).toBe(mfBefore);

    // 9d. pass() resume on fresh checkout hydrates 2/2 PR and refuses; --audit-only on full manifest is rejected
    const freshState4 = path.join(workDir, 'gstack-hydrate-pass-resume');
    const prEnv: Record<string, string> = { ...env, GSTACK_STATE_ROOT: freshState4, PATH: `${fakeBin}:${env.PATH ?? ''}` };
    const passResume = runBin(dir, prEnv, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1']);
    expect(passResume.status).toBe(EXIT.refused);
    expect(passResume.stdout + passResume.stderr).toContain('PR_ROUND_CAP');
    const auditBypass = runBin(dir, prEnv, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--audit-only']);
    expect(auditBypass.status).not.toBe(EXIT.ok);
    expect(auditBypass.stdout + auditBypass.stderr).toContain('not an audit-only pass');
  }, 60_000);

  test('10. pass -- --pass 2 --last full refuses 3rd full round at 0 local records (fixed-blocking & post-review), while --pass 1 still admits round 2', () => {
    const { dir, env, workDir } = makeFixtureRepo('feat/run-passes-cap');
    const outFb = path.join(workDir, 'run/p3-fb');
    const rFb = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', outFb, '--pass', 'p3-fb', '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0']);
    expect(rFb.status).toBe(EXIT.refused);
    expect(rFb.stdout + rFb.stderr).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(path.join(outFb, 'pass-manifest.json'))).toBe(false);

    const outPr = path.join(workDir, 'run/p3-pr');
    const rPr = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', outPr, '--pass', 'p3-pr', '--', '--pass', '2', '--last', 'full', '--post-review', '--gate-tagged', '0']);
    expect(rPr.status).toBe(EXIT.refused);
    expect(rPr.stdout + rPr.stderr).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(path.join(outPr, 'pass-manifest.json'))).toBe(false);

    // Negative control: 1 finished pass admits round 2 cleanly on a fresh state root
    const freshEnv: Record<string, string> = { ...env, GSTACK_STATE_ROOT: path.join(workDir, 'state-p1') };
    const outOk = path.join(workDir, 'run/p2-ok');
    const rOk = runBin(dir, freshEnv, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', outOk, '--pass', 'p2-ok', '--', '--pass', '1', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0']);
    expect(rOk.status, rOk.stdout + rOk.stderr).toBe(EXIT.ok);
    expect(fs.existsSync(path.join(outOk, 'pass-manifest.json'))).toBe(true);
  }, 60_000);

  test('11. stopped (unavailable/incomplete) round-2 manifest at 2/2 is finalized and refuses stage/resume before mutation', () => {
    const { dir, env, workDir } = makeFixtureRepo('feat/stopped-finalized');
    runCompletePass(dir, env, path.join(workDir, 'run/p1'), 'p1');
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const stop_usd = 7;\n');
    sh(dir, env, 'git add -A && git commit -qm round2-stopped');
    const p2Out = path.join(workDir, 'run/p2');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const mfPath = path.join(p2Out, 'pass-manifest.json');
    const m0 = readManifest(mfPath);
    const tree2 = checkoutTree(dir)!;
    const spec = m0.readers.find(r => r.role === 'specialist-batched')!;
    completeReader(dir, env, m0.ledger, m0.merged, spec.file!, spec.role!, spec.name, tree2);
    markCollected(dir, env, mfPath, spec.reader);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']).status).toBe(EXIT.ok);
    const ov = readManifest(mfPath).readers.find(r => r.reader === 'outside-voice')!;
    expect(runBin(dir, env, 'gstack-review-dispatch', ['sent', '--ledger', m0.ledger, '--role', 'outside-voice', '--sent', ov.file!]).status).toBe(EXIT.ok);

    // Log an unavailable/stopped review row for round 2 (completed: false, converged: false -> status 'stopped')
    const start = runBin(dir, env, 'gstack-review-log', ['--start', 'review']);
    expect(start.status).toBe(EXIT.ok);
    const commit = sh(dir, env, 'git rev-parse --short HEAD');
    expect(runBin(dir, env, 'gstack-review-log', [
      '--finish', start.stdout.trim(),
      JSON.stringify({ skill: 'review', via: 'ship', status: 'unavailable', completed: false, converged: false, commit, timestamp: new Date().toISOString(), findings: [] }),
    ]).status).toBe(EXIT.ok);
    expect(readBranchRoundSummary(dir, env)?.records.at(-1)?.status).toBe('stopped');

    const ledgerBefore = fs.readFileSync(m0.ledger, 'utf8');
    const manifestBefore = fs.readFileSync(mfPath, 'utf8');
    const rResume = runBin(dir, env, 'gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'outside-voice']);
    expect(rResume.status).toBe(EXIT.refused);
    expect(rResume.stdout + rResume.stderr).toContain('PR_ROUND_CAP');
    const rStage = runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']);
    expect(rStage.status).toBe(EXIT.refused);
    expect(rStage.stdout + rStage.stderr).toContain('PR_ROUND_CAP');
    expect(fs.readFileSync(m0.ledger, 'utf8')).toBe(ledgerBefore);
    expect(fs.readFileSync(mfPath, 'utf8')).toBe(manifestBefore);
  }, 60_000);

  test('12. cmdWrite and cmdStop fail closed when gstack-gate-disposition.lock blocks branch round-ledger persistence', () => {
    const { dir, env, workDir } = makeFixtureRepo('feat/lock-fail-closed');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(workDir, 'run/p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    logReviewPass(dir, env, 'review', 'clean');

    const lockDir = path.join(dir, '.git', 'gstack-gate-disposition.lock');
    fs.mkdirSync(lockDir, { recursive: true });
    try {
      const bodyW = path.join(workDir, 'write-body.md');
      const outW = path.join(workDir, 'write-out.md');
      const wLocked = runBin(dir, env, 'gstack-ship-receipt', [
        'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'lock-w',
        '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
        '--body', bodyW, '--out', outW,
      ]);
      expect(wLocked.status).toBe(EXIT.fail);
      expect(wLocked.stderr).toContain('BRANCH_LEDGER_PERSIST_FAILED');
      expect(fs.existsSync(bodyW)).toBe(false);
      expect(fs.existsSync(outW)).toBe(false);

      const bodyS = path.join(workDir, 'stop-body.md');
      fs.writeFileSync(bodyS, '## Summary\n\nLock stop test.\n');
      const sLocked = runBin(dir, env, 'gstack-ship-receipt', [
        'stop', '--body', bodyS, '--run', 'lock-s', '--since', new Date(Date.now() - 60_000).toISOString(),
      ]);
      expect(sLocked.status).toBe(EXIT.fail);
      expect(sLocked.stderr).toContain('BRANCH_LEDGER_PERSIST_FAILED');
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  }, 120_000);

  test('13. reusing the same --out path after cleanup increments rounds instead of overwriting round 1', () => {
    const { dir, env, workDir } = makeFixtureRepo('feat/reuse-out-path');
    const sharedOut = path.join(workDir, 'run/p1');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', sharedOut, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    expect(readBranchRoundSummary(dir, env)?.rounds).toBe(1);

    // Simulate /tmp cleanup + new commit + reusing the exact same --out path
    fs.rmSync(sharedOut, { recursive: true, force: true });
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const reuse_usd = 2;\n');
    sh(dir, env, 'git add -A && git commit -qm round2-reuse-out');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', sharedOut, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    expect(readBranchRoundSummary(dir, env)?.rounds).toBe(2);

    // 3rd commit + reusing --out again MUST refuse PR_ROUND_CAP
    fs.rmSync(sharedOut, { recursive: true, force: true });
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const reuse3_usd = 3;\n');
    sh(dir, env, 'git add -A && git commit -qm round3-reuse-out');
    const r3 = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', sharedOut, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(r3.status).toBe(EXIT.refused);
    expect(r3.stdout + r3.stderr).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(path.join(sharedOut, 'pass-manifest.json'))).toBe(false);
  }, 60_000);

  test('14. subdirectory --out, copied round_id, and finalized/stale-head render are refused at 2/2; stale missing-manifest voice slot recovers', () => {
    const { dir, env, workDir } = makeFixtureRepo('feat/exact-out-and-render');
    runCompletePass(dir, env, path.join(workDir, 'run/p1'), 'p1');
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const sub_usd = 5;\n');
    sh(dir, env, 'git add -A && git commit -qm round2-exact');
    const p2Out = path.join(workDir, 'run/p2');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '1']).status).toBe(EXIT.ok);
    const p2Mf = path.join(p2Out, 'pass-manifest.json');

    // Copied manifest preserving round_id in a different dir MUST refuse stage/resume
    const copiedDir = path.join(workDir, 'run/p2-copied');
    fs.cpSync(p2Out, copiedDir, { recursive: true });
    const copiedMf = path.join(copiedDir, 'pass-manifest.json');
    const copiedStage = runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', copiedMf, '--stage', 'red-team']);
    expect(copiedStage.status).toBe(EXIT.refused);
    expect(copiedStage.stdout + copiedStage.stderr).toContain('PR_ROUND_CAP');

    // Subdirectory render under p2Out/sub MUST refuse at 2/2 even before finalization
    const mb = sh(dir, env, 'git merge-base main HEAD');
    const subRender = runBin(dir, env, 'gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'correctness', '--base', 'main', '--diff-base', mb, '--out', path.join(p2Out, 'sub')]);
    expect(subRender.status).toBe(EXIT.refused);
    expect(subRender.stdout + subRender.stderr).toContain('PR_ROUND_CAP');

    // Finalize round 2 with review-log row -> render into p2Out itself MUST now also refuse
    logReviewPass(dir, env, 'review', 'issues_found', [{ id: 'src/server.ts:3:money', severity: 'CRITICAL', action: 'open' }]);
    const finRender = runBin(dir, env, 'gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'correctness', '--base', 'main', '--diff-base', mb, '--out', p2Out]);
    expect(finRender.status).toBe(EXIT.refused);
    expect(finRender.stdout + finRender.stderr).toContain('PR_ROUND_CAP');

    expect(fs.existsSync(p2Mf)).toBe(true);

    // Separate clean Step-9 branch at 2/2: admit vOut1, prove subdirectory vOut1/fan2 refuses, and prove stale missing-manifest slot recovers on fresh --out
    const fxV = makeFixtureRepo('feat/voices-sub-and-stale');
    runCompletePass(fxV.dir, fxV.env, path.join(fxV.workDir, 'run/p1'), 'p1');
    fs.appendFileSync(path.join(fxV.dir, 'src/server.ts'), 'export const sub_v_usd = 6;\n');
    sh(fxV.dir, fxV.env, 'git add -A && git commit -qm round2-v');
    expect(runBin(fxV.dir, fxV.env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fxV.workDir, 'run/p2'), '--pass', 'p2', '--', '--gate-tagged', '1']).status).toBe(EXIT.ok);
    logReviewPass(fxV.dir, fxV.env, 'review', 'issues_found', [{ id: 'src/server.ts:3:money', severity: 'CRITICAL', action: 'open' }]);
    const vOut1 = path.join(fxV.workDir, 'run/v1');
    expect(runBin(fxV.dir, fxV.env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', vOut1, '--pass', 'v1', '--voices', '--', '--pass', '2', '--last', 'full', '--open-blocking', '--gate-tagged', '1']).status).toBe(EXIT.ok);
    // Simulate pre-writeManifest crash (manifest missing) -> retry under fresh --out replaces stale slot cleanly
    fs.rmSync(vOut1, { recursive: true, force: true });
    const vOutRecovered = path.join(fxV.workDir, 'run/v1-recovered');
    const vRec = runBin(fxV.dir, fxV.env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', vOutRecovered, '--pass', 'v1r', '--voices', '--', '--pass', '2', '--last', 'full', '--open-blocking', '--gate-tagged', '1']);
    expect(vRec.status, vRec.stdout + vRec.stderr).toBe(EXIT.ok);
    // Now manifest exists -> subdirectory vOutRecovered/fan2 MUST refuse PR_ROUND_CAP
    const fan2 = runBin(fxV.dir, fxV.env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(vOutRecovered, 'fan2'), '--pass', 'v2', '--voices', '--', '--pass', '2', '--last', 'full', '--open-blocking', '--gate-tagged', '1']);
    expect(fan2.status).toBe(EXIT.refused);
    expect(fan2.stdout + fan2.stderr).toContain('PR_ROUND_CAP');
  }, 60_000);

  test('15. logged failed round 2 refuses retry-incomplete at 2/2, and render --role fix-check hydrates 2/2 PR history', () => {
    const { dir, env, workDir } = makeFixtureRepo('feat/retry-and-fixcheck');
    runCompletePass(dir, env, path.join(workDir, 'run/p1'), 'p1');
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const retry_block_usd = 8;\n');
    sh(dir, env, 'git add -A && git commit -qm round2-logged-fail');
    const p2Out = path.join(workDir, 'run/p2');
    expect(runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const p2Mf = path.join(p2Out, 'pass-manifest.json');
    const spec = readManifest(p2Mf).readers.find(r => r.stage === 'specialists')!;
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', p2Mf, '--reader', spec.reader, '--state', 'intent']).status).toBe(EXIT.ok);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', p2Mf, '--reader', spec.reader, '--state', 'created', '--path', '1']).status).toBe(EXIT.ok);
    expect(runBin(dir, env, 'gstack-review-dispatch', ['mark', '--manifest', p2Mf, '--reader', spec.reader, '--state', 'failed', '--error', 'crash']).status).toBe(EXIT.ok);
    // Log a stopped review-log row for round 2 -> total is 2/2 and retry-incomplete MUST NOT admit a 3rd full pass
    const start = runBin(dir, env, 'gstack-review-log', ['--start', 'review']);
    const commit = sh(dir, env, 'git rev-parse --short HEAD');
    expect(runBin(dir, env, 'gstack-review-log', ['--finish', start.stdout.trim(), JSON.stringify({ skill: 'review', via: 'ship', status: 'unavailable', completed: false, converged: false, commit, timestamp: new Date().toISOString(), findings: [] })]).status).toBe(EXIT.ok);
    const p3Out = path.join(workDir, 'run/p3-after-logged-fail');
    const p3 = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p3Out, '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(p3.status).toBe(EXIT.refused);
    expect(p3.stdout + p3.stderr).toContain('PR_ROUND_CAP');
    expect(fs.existsSync(path.join(p3Out, 'pass-manifest.json'))).toBe(false);

    // render --role fix-check on fresh checkout with fake gh reporting 2/2 PR history MUST refuse
    sh(dir, env, 'git remote add origin https://github.com/example/fixcheck-cap.git');
    const fakeBin = path.join(workDir, 'fake-gh-fc');
    fs.mkdirSync(fakeBin, { recursive: true });
    const headSha = sh(dir, env, 'git rev-parse HEAD');
    const prBody = ['<!-- gstack:agent-notes -->', '```gstack-receipt-runs', JSON.stringify({ run: 'prior-1', head: headSha, review_loop: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen' } }), '```'].join('\n');
    fs.writeFileSync(path.join(fakeBin, 'gh'), `#!/usr/bin/env bash
if [[ "$1" == "pr" && "$2" == "list" ]]; then
  if [[ "$*" == *"--jq"* ]]; then echo '5373'; else echo '[{"number":5373,"headRefName":"feat/retry-and-fixcheck"}]'; fi
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  if [[ "$*" == *".body"* ]]; then cat <<'BODY'
${prBody}
BODY
  else cat <<'JSON'
${JSON.stringify({ body: prBody })}
JSON
  fi
  exit 0
fi
exit 1
`, { mode: 0o755 });
    const fcEnv: Record<string, string> = { ...env, GSTACK_STATE_ROOT: path.join(workDir, 'fresh-fc'), PATH: `${fakeBin}:${env.PATH ?? ''}` };
    const fl = path.join(workDir, 'fix.txt'), hu = path.join(workDir, 'hunks.txt'), te = path.join(workDir, 'tests.txt');
    fs.writeFileSync(fl, 'fix1\n'); fs.writeFileSync(hu, 'diff\n'); fs.writeFileSync(te, 'ok\n');
    const fcOut = path.join(workDir, 'run/fc');
    const fcRes = runBin(dir, fcEnv, 'gstack-review-dispatch', ['render', '--role', 'fix-check', '--base', 'main', '--out', fcOut, '--fix-list', fl, '--hunks', hu, '--tests', te]);
    expect(fcRes.status).toBe(EXIT.refused);
    expect(fcRes.stdout + fcRes.stderr).toContain('PR_ROUND_CAP');
  }, 60_000);

  test('16. matchesOriginalInterruptedManifest admits active in-progress Round-2 manifest at rounds===cap while rejecting finished stops, rounds>cap, unadmitted Round-3, and malformed multi-line log_starts', () => {
    const { dir, env, workDir } = makeFixtureRepo('feat/round2-active-manifest-match');
    runCompletePass(dir, env, path.join(workDir, 'run/p1'), 'p1');
    const h1 = sh(dir, env, 'git rev-parse HEAD');
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const r2_active_usd = 11;\n');
    sh(dir, env, 'git add -A && git commit -qm round2-active');
    const h2 = sh(dir, env, 'git rev-parse HEAD');
    const t2 = sh(dir, env, 'git rev-parse HEAD^{tree}');

    // Dispatch Round 2 -> rounds === 2 === cap, status === 'in_progress'
    const p2Out = path.join(workDir, 'run/p2');
    expect(runBin(dir, env, 'gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1,
    ]).status).toBe(EXIT.ok);
    const p2Mf = path.join(p2Out, 'pass-manifest.json');
    const sumBeforeStart = readBranchRoundSummary(dir, env)!;
    expect(sumBeforeStart.rounds).toBe(2);
    expect(sumBeforeStart.cap).toBe(2);

    // Take a real review start token on H2/T2
    const startRes = runBin(dir, env, 'gstack-review-log', ['--start', 'review']);
    expect(startRes.status, startRes.stdout + startRes.stderr).toBe(EXIT.ok);
    const tok2 = startRes.stdout.trim();
    const unconsumedNow = readUnconsumedStarts(dir, env, sumBeforeStart.revision, []);
    expect(unconsumedNow).toHaveLength(1);
    expect(unconsumedNow[0]!.token).toBe(tok2);

    // Collect specialist-batched (matching real mid-Round-2 state right before stage --stage red-team)
    const mP2Init = readManifest(p2Mf);
    const spec2 = mP2Init.readers.find(r => r.role === 'specialist-batched')!;
    completeReader(dir, env, mP2Init.ledger, mP2Init.merged, spec2.file!, spec2.role!, spec2.name, checkoutTree(dir)!);
    markCollected(dir, env, p2Mf, spec2.reader);

    const p2MetaBase = JSON.parse(fs.readFileSync(p2Mf, 'utf8')) as ManifestStartMeta;
    const p2MetaClean: ManifestStartMeta = { ...p2MetaBase, log_starts: { 'pass:review': tok2 } };
    const p2MetaTwoLine: ManifestStartMeta = { ...p2MetaBase, log_starts: { 'pass:review --fix-range': `${tok2}\nFIX_BASE=${h1}` } };

    // Positive 1: active in-progress Round-2 manifest at rounds===cap (2/2) MUST match (clean single-line UUID)
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(true);
    // Positive 2: pre-fix 2-line <uuid>\nFIX_BASE=<sha> manifest also matches at rounds===cap (2/2)
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaTwoLine, 2, 2, unconsumedNow)).toBe(true);
    // Positive 3: pre-fix 2-line log_starts written on disk self-heals stage red-team & pass resume at 2/2 (even after a zero-blocker AMBIGUOUS_REVIEW_START cap-refusal stop)
    fs.writeFileSync(p2Mf, JSON.stringify(p2MetaTwoLine, null, 2) + '\n');
    const rawLedgerPreHeal = JSON.parse(fs.readFileSync(sumBeforeStart.file, 'utf8'));
    rawLedgerPreHeal.stops.push({
      at: new Date().toISOString(),
      head: h2,
      tree: t2,
      rounds: 2,
      cap: 2,
      reason: `manifest ${p2Mf} does not match the unconsumed unmatched review start(s) on branch feat/round2-active-manifest-match (verified rounds=2/2); refusing unrelated manifest dispatch`,
      unresolved_blockers: [],
      evidence_paths: [],
      source: 'cap-refusal',
    });
    fs.writeFileSync(sumBeforeStart.file, JSON.stringify(rawLedgerPreHeal, null, 2) + '\n');
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaTwoLine, 2, 2, unconsumedNow)).toBe(true);
    const stageRedTeam = runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', p2Mf, '--stage', 'red-team']);
    expect(stageRedTeam.status, stageRedTeam.stdout + stageRedTeam.stderr).toBe(EXIT.ok);
    const passResume = runBin(dir, env, 'gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2']);
    expect(passResume.status, passResume.stdout + passResume.stderr).toBe(EXIT.ok);

    // Negative control A: rounds > cap (3 > 2) ALWAYS rejected (both non-voice and admittedVoice)
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 3, 2, unconsumedNow)).toBe(false);
    const voiceMeta: ManifestStartMeta = { ...p2MetaClean, voices_only: true };
    const voiceStarts: UnconsumedReviewStart[] = [{ ...unconsumedNow[0]!, skill: 'adversarial-review' }];
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, voiceMeta, 3, 2, voiceStarts, { admittedVoiceOut: p2Out })).toBe(false);
    // Unadmitted voices_only at rounds===cap STILL rejected
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, voiceMeta, 2, 2, voiceStarts)).toBe(false);

    // Negative control B: malformed multi-line log_starts non-UUID / junk second line REJECTED
    for (const badVal of [
      `not-a-uuid\nFIX_BASE=${h1}`,
      `${tok2}\njunk-line`,
      `${tok2}\n${tok2}`,
      `${tok2}\nFIX_BASE=short`,
      `${tok2}\nFIX_BASE=${h1}\nextra-line`,
      '------------------------------------',
    ]) {
      const badMeta: ManifestStartMeta = { ...p2MetaBase, log_starts: { 'pass:review --fix-range': badVal } };
      expect(matchesOriginalInterruptedManifest(dir, p2Mf, badMeta, 2, 2, unconsumedNow), badVal).toBe(false);
      fs.writeFileSync(p2Mf, JSON.stringify(badMeta, null, 2) + '\n');
      expect(readUnconsumedStarts(dir, env, sumBeforeStart.revision, [p2Out]).map(s => s.token), badVal).toEqual([tok2]);
    }
    fs.writeFileSync(p2Mf, JSON.stringify(p2MetaClean, null, 2) + '\n');

    // Negative control C: unadmitted Round-3 manifest at rounds===cap holding its own start token MUST be rejected
    const p3Out = path.join(workDir, 'run/p3-unadmitted');
    fs.cpSync(p2Out, p3Out, { recursive: true });
    const p3Mf = path.join(p3Out, 'pass-manifest.json');
    const p3Obj = JSON.parse(fs.readFileSync(p3Mf, 'utf8'));
    p3Obj.out = p3Out;
    p3Obj.pass = 'p3';
    p3Obj.ledger = path.join(p3Out, 'review-ledger.jsonl');
    p3Obj.merged = path.join(p3Out, 'merged.jsonl');
    p3Obj.log_starts = { 'pass:review': tok2 };
    fs.writeFileSync(p3Mf, JSON.stringify(p3Obj, null, 2) + '\n');
    expect(matchesOriginalInterruptedManifest(dir, p3Mf, p3Obj, 2, 2, unconsumedNow)).toBe(false);
    // And retired_zero_readers / read_only / wrong start wtree / stray unconsumed start all rejected at rounds===cap
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, { ...p2MetaClean, retired_zero_readers: true }, 2, 2, unconsumedNow)).toBe(false);
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, { ...p2MetaClean, read_only: true }, 2, 2, unconsumedNow)).toBe(false);
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, [{ ...unconsumedNow[0]!, wtree: '0'.repeat(40) }])).toBe(false);

    // Negative control D: finished Round-2 stop at rounds===cap MUST be rejected
    // (d1) source='stop' in ledger.stops
    const savedLedger = fs.readFileSync(sumBeforeStart.file, 'utf8');
    const stoppedLedger = JSON.parse(savedLedger);
    stoppedLedger.stops.push({ at: new Date().toISOString(), head: h2, tree: t2, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/server.ts:1:bug'], evidence_paths: [], source: 'stop' });
    fs.writeFileSync(sumBeforeStart.file, JSON.stringify(stoppedLedger, null, 2) + '\n');
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(false);

    // (d2) blocker-bearing cap-refusal stop in ledger.stops
    const blockerCapLedger = JSON.parse(savedLedger);
    blockerCapLedger.stops = [{ at: new Date().toISOString(), head: h2, tree: t2, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/server.ts:2:sec'], evidence_paths: [], source: 'cap-refusal' }];
    fs.writeFileSync(sumBeforeStart.file, JSON.stringify(blockerCapLedger, null, 2) + '\n');
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(false);

    // (d3) round entry finalized (status='stopped' / completed_at set) in ledger.rounds
    const finRoundLedger = JSON.parse(savedLedger);
    finRoundLedger.rounds[1].status = 'stopped';
    finRoundLedger.rounds[1].completed_at = new Date().toISOString();
    fs.writeFileSync(sumBeforeStart.file, JSON.stringify(finRoundLedger, null, 2) + '\n');
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(false);
    fs.writeFileSync(sumBeforeStart.file, savedLedger);

    // (d4) all non-voice readers already collected in manifest
    const allCollectedMeta: ManifestStartMeta = {
      ...p2MetaClean,
      readers: (p2MetaClean.readers ?? []).map(r => (r.stage === 'voices' ? r : { ...r, state: 'collected' })),
    };
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, allCollectedMeta, 2, 2, unconsumedNow)).toBe(false);

    // (d4b) alternate manifest filename in r.out (e.g. alt.json) with fresh unconsumed start token MUST be rejected even with matching fields (specialist-batched#1)
    const altStart = runBin(dir, env, 'gstack-review-log', ['--start', 'review']);
    expect(altStart.status).toBe(EXIT.ok);
    const altTok = altStart.stdout.trim();
    const altMeta: ManifestStartMeta = { ...p2MetaClean, log_starts: { 'pass:review': altTok } };
    const altMf = path.join(p2Out, 'alt.json');
    fs.writeFileSync(altMf, JSON.stringify(altMeta, null, 2) + '\n');
    const altUnconsumed = readUnconsumedStarts(dir, env, sumBeforeStart.revision, [p2Out]);
    expect(altUnconsumed.map(s => s.token)).toEqual([altTok]);
    expect(matchesOriginalInterruptedManifest(dir, altMf, altMeta, 2, 2, altUnconsumed)).toBe(false);
    expect(evaluateDispatchGate(dir, env, { kind: 'stage', manifestPath: altMf, stage: 'red-team', base: 'main' })?.allowed).toBe(false);
    fs.rmSync(altMf, { force: true });
    fs.rmSync(altUnconsumed[0]!.file, { force: true });

    // (d4c) additional negative-path guards in isAdmittedInProgressRoundManifest (specialist-batched#3):
    // - non-AMBIGUOUS zero-blocker cap-refusal stop at stopMs >= matchedStartMs
    const nonAmbigCapLedger = JSON.parse(savedLedger);
    nonAmbigCapLedger.stops = [{ at: new Date(Date.now() + 5_000).toISOString(), head: h2, tree: t2, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP: cap reached', unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal' }];
    fs.writeFileSync(sumBeforeStart.file, JSON.stringify(nonAmbigCapLedger, null, 2) + '\n');
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(false);
    fs.writeFileSync(sumBeforeStart.file, savedLedger);
    // - active non-voice reader state === 'failed'
    const failedReaderMeta: ManifestStartMeta = {
      ...p2MetaClean,
      readers: (p2MetaClean.readers ?? []).map((r, i) => (r.stage !== 'voices' && i === 0 ? { ...r, state: 'failed' } : r)),
    };
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, failedReaderMeta, 2, 2, unconsumedNow)).toBe(false);
    // - sweep attempt > 1 violation
    const sweepViolMeta: ManifestStartMeta = {
      ...p2MetaClean,
      sweeps: { specialists: { attempt: 2, start: 's', end: { verdict: 'violation' } } },
    };
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, sweepViolMeta, 2, 2, unconsumedNow)).toBe(false);
    // - all rendered readers cancelled in ledger events
    const savedEvents = fs.readFileSync(p2MetaClean.ledger!, 'utf8');
    const renderedNames = [...new Set(savedEvents.trim().split('\n').map(l => JSON.parse(l)).filter(e => e.event === 'rendered' && e.reader).map(e => e.reader as string))];
    expect(renderedNames.length).toBeGreaterThan(0);
    fs.writeFileSync(p2MetaClean.ledger!, savedEvents + renderedNames.map(reader => JSON.stringify({ event: 'cancelled', reader })).join('\n') + '\n');
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(false);
    fs.writeFileSync(p2MetaClean.ledger!, savedEvents);
    // - non-Step-9 skill in unconsumedStarts on non-voice manifest
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, [{ ...unconsumedNow[0]!, skill: 'adversarial-review' }])).toBe(false);

    // (d5) review-log finalization checks (isolated: restore review_log after each subcase so (d6) tests moved HEAD independently)
    const savedReviewLog = fs.existsSync(sumBeforeStart.review_log) ? fs.readFileSync(sumBeforeStart.review_log, 'utf8') : null;
    const restoreReviewLog = () => {
      if (savedReviewLog === null) fs.rmSync(sumBeforeStart.review_log, { force: true });
      else fs.writeFileSync(sumBeforeStart.review_log, savedReviewLog);
    };
    const shortH2 = sh(dir, env, 'git rev-parse --short HEAD');
    const r2StartedMs = Date.parse(JSON.parse(savedLedger).rounds[1].started_at);

    // (d5a) same-second earlier Round-1 row on same (head, tree) with review_binding.started_at < round.started_at MUST NOT falsely finalize active Round 2 (red-team#2)
    const earlierSameSec = new Date(r2StartedMs - 50).toISOString();
    fs.appendFileSync(sumBeforeStart.review_log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, status: 'issues_found', completed: true, converged: false,
      commit: shortH2, commit_full: h2, tree: t2, timestamp: new Date(Math.floor(r2StartedMs / 1000) * 1000).toISOString().replace('.000Z', 'Z'),
      review_binding: { state: 'verified', start_wtree: t2, end_wtree: t2, started_at: earlierSameSec },
      findings: [],
    }) + '\n');
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(true);
    restoreReviewLog();

    // (d5b) finalized Round-2 row whose pass (2) disagrees with round.pass_id ('p1') MUST reject (specialist-batched#1)
    const mismatchedPassLedger = JSON.parse(savedLedger);
    mismatchedPassLedger.rounds[1].pass_id = 'p1';
    fs.writeFileSync(sumBeforeStart.file, JSON.stringify(mismatchedPassLedger, null, 2) + '\n');
    const p2MetaPass1: ManifestStartMeta = { ...p2MetaClean, pass: 'p1' };
    const stopStartMismatch = runBin(dir, env, 'gstack-review-log', ['--start', 'review']);
    expect(stopStartMismatch.status).toBe(EXIT.ok);
    expect(runBin(dir, env, 'gstack-review-log', [
      '--finish', stopStartMismatch.stdout.trim(),
      JSON.stringify({ skill: 'review', via: 'ship', pass: 2, status: 'unavailable', completed: false, converged: false, commit: shortH2, timestamp: new Date().toISOString(), findings: [] }),
    ]).status).toBe(EXIT.ok);
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaPass1, 2, 2, unconsumedNow)).toBe(false);
    fs.writeFileSync(sumBeforeStart.file, savedLedger);
    restoreReviewLog();

    // (d5c) finalized Round-2 row with stale/backdated caller row.timestamp predating round.started_at, while logger-stamped review_binding.started_at >= round.started_at MUST reject (red-team#2)
    const staleTsStart = runBin(dir, env, 'gstack-review-log', ['--start', 'review']);
    expect(staleTsStart.status).toBe(EXIT.ok);
    const staleTs = new Date(r2StartedMs - 60_000).toISOString();
    expect(runBin(dir, env, 'gstack-review-log', [
      '--finish', staleTsStart.stdout.trim(),
      JSON.stringify({ skill: 'review', via: 'ship', pass: 2, status: 'unavailable', completed: false, converged: false, commit: shortH2, timestamp: staleTs, findings: [] }),
    ]).status).toBe(EXIT.ok);
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(false);
    restoreReviewLog();

    // (d5d) finalized --fix-range Round-2 row (review_binding.range_start_wtree + started_at) MUST reject even with stale caller timestamp
    fs.appendFileSync(sumBeforeStart.review_log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, status: 'unavailable', completed: false, converged: false,
      commit: shortH2, commit_full: h2, tree: t2, timestamp: staleTs, scope: 'fix-range', fix_base: h1,
      review_binding: { state: 'fix-range', fix_base: h1, range_start_wtree: t2, range_end_wtree: t2, started_at: new Date(r2StartedMs + 100).toISOString() },
      findings: [],
    }) + '\n');
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(false);
    restoreReviewLog();

    // (d6) moved HEAD after Round 2 started (with clean unfinalized review_log so HEAD/tree checks are tested independently)
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(true);
    fs.appendFileSync(path.join(dir, 'src/server.ts'), 'export const moved_after_r2 = 12;\n');
    sh(dir, env, 'git add -A && git commit -qm moved-after-r2');
    expect(matchesOriginalInterruptedManifest(dir, p2Mf, p2MetaClean, 2, 2, unconsumedNow)).toBe(false);
  }, 60_000);
});
