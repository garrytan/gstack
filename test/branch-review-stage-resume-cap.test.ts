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
import { readBranchRoundSummary } from '../lib/branch-review-rounds';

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
});
