/**
 * Deterministic CLI regression suite for post-review stage-tree carry in
 * gstack-review-scope summary and gstack-ship-receipt write / verify.
 *
 * Proves that cleanly bound 2-stage reviews at T1 carry forward across:
 *   - Positive A: Step 14.5 plain-docs-only edits (both docs/*.md and plain *.md outside docs/)
 *   - Positive B: Step 14.5 plain-docs-only edits + pure origin/main base merge
 *   - Positive C: Pure origin/main base merge alone (0 doc edits, byte-identical PR diff)
 * while strictly refusing fail-closed across:
 *   - Negative 1: runtime code, test, script, prompt/agent Markdown (SKILL.md, AGENTS.md, *.tmpl, skill-dir .md), config, or symlink/exec .md edits
 *   - Negative 2: base merge altering the PR's product diff (conflict resolution modifying product code or merge commit editing main-only code)
 *   - Negative 3: docs edit with numeric/security/money/secret claim, results/prereg path, non-stamp VERSION, bookkeeping table, missing/incomplete stage, open blocker, or dirty working tree
 *   - Negative 4: unrelated tree from another branch/commit, base commit tree, or forged stages.json
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { checkoutTree } from '../lib/review-brief';
import { readManifest } from '../lib/review-pass';
import { checkStageTreeCarry } from '../lib/review-stage-carry';
import { docsChangeSince } from '../lib/ship-receipt-depth';
import { withRecordedReview } from './helpers/recorded-review-fixture';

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
  return withRecordedReview({ env: env }, name, args, {}, cwd, () => spawnSync(path.join(BIN, name), args, { cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }));
}

interface Fixture {
  dir: string;
  bare: string;
  env: Record<string, string>;
  stateDir: string;
  outDir: string;
  runDir: string;
  mfPath: string;
  ledger: string;
  merged: string;
  stagesT1: string;
  loopT1: string;
  since: string;
  head1: string;
  tree1: string;
}

function cleanReplyFor(role: string, tree: string): string {
  const header = `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=0`;
  if (role === 'outside-voice') {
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

function createReviewedFixture(opts: {
  baseFiles?: Record<string, string>;
  branchFiles?: Record<string, string>;
  prepareBase?: (dir: string, env: Record<string, string>) => void;
  incompleteLastStage?: boolean;
} = {}): Fixture {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-stage-carry-'));
  tmps.push(rootTmp);
  const bare = path.join(rootTmp, 'origin.git');
  const dir = path.join(rootTmp, 'work');
  const stateDir = path.join(rootTmp, 'state');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GSTACK_STATE_ROOT: stateDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };

  sh(rootTmp, env, `git init -q --bare -b main ${JSON.stringify(bare)}`);
  sh(dir, env, 'git init -q -b main && git config user.name Tester && git config user.email tester@example.com');
  sh(dir, env, `git remote add origin ${JSON.stringify(bare)}`);

  const baseFiles: Record<string, string> = {
    'src/server.ts': [
      '// header comment',
      'export const host = "127.0.0.1";',
      'export const port = 3000;',
      '// spacer 1',
      '// spacer 2',
      '// spacer 3',
      '// spacer 4',
      '// spacer 5',
      'export const banner = "ready";',
      '',
    ].join('\n'),
    'src/other.ts': 'export const unrelated = 1;\n',
    'docs/guide.md': '# Guide\n\nInitial usage notes.\n',
    'cad/notes.md': '# CAD Notes\n\nInitial design notes.\n',
    'my-skill/SKILL.md': '# My Skill\n\nSkill instructions.\n',
    'my-skill/notes.md': '# Skill Notes\n\nInternal skill notes.\n',
    'AGENTS.md': '# Agents\n\nRepo conventions.\n',
    'package.json': '{"name":"fixture","version":"1.0.0"}\n',
    'VERSION': '1.0.0\n',
    ...(opts.baseFiles ?? {}),
  };
  for (const [rel, body] of Object.entries(baseFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  opts.prepareBase?.(dir, env);
  sh(dir, env, 'git add -A && git commit -qm base && git push -q -u origin main');

  sh(dir, env, 'git checkout -qb feat/stage-carry');
  const branchFiles: Record<string, string> = {
    'src/server.ts': [
      '// header comment',
      'import http from "node:http";',
      'export const host = "127.0.0.1";',
      'export const port = 3000;',
      'export const srv = http.createServer((_q, res) => res.end("ok"));',
      '// spacer 1',
      '// spacer 2',
      '// spacer 3',
      '// spacer 4',
      '// spacer 5',
      'export const banner = "ready";',
      '',
    ].join('\n'),
    ...(opts.branchFiles ?? {}),
  };
  for (const [rel, body] of Object.entries(branchFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  sh(dir, env, 'git add -A && git commit -qm "feat: add http handler"');

  const head1 = sh(dir, env, 'git rev-parse HEAD');
  const tree1 = checkoutTree(dir)!;
  const since = new Date(Date.now() - 5_000).toISOString();

  // Log a matching Step 9 review-log entry on T1 so gstack-review-scope summary sees pass 1.
  const startLog = runBin(dir, env, 'gstack-review-log', ['--start', 'review']);
  expect(startLog.status, startLog.stdout + startLog.stderr).toBe(EXIT.ok);
  const startToken = startLog.stdout.trim();
  const finishLog = runBin(dir, env, 'gstack-review-log', [
    '--finish', startToken,
    JSON.stringify({
      skill: 'review',
      via: 'ship',
      pass: 1,
      status: 'clean',
      completed: true,
      converged: true,
      review_scope: 'frozen',
      findings: [],
    }),
  ]);
  expect(finishLog.status, finishLog.stdout + finishLog.stderr).toBe(EXIT.ok);

  const runDir = path.join(rootTmp, 'run');
  const outDir = path.join(runDir, 'p1');
  const passRes = runBin(dir, env, 'gstack-review-dispatch', [
    'pass', '--base', 'main', '--out', outDir, '--pass', 'p1', '--', '--gate-tagged', '0',
  ]);
  expect(passRes.status, passRes.stdout + passRes.stderr).toBe(EXIT.ok);

  const mfPath = path.join(outDir, 'pass-manifest.json');
  const m0 = readManifest(mfPath);
  expect(m0.readers.length).toBe(2);

  // Stage 1: red-team
  expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team']).status).toBe(EXIT.ok);
  const rt = readManifest(mfPath).readers.find(r => r.reader === 'red-team')!;
  completeReader(dir, env, m0.ledger, m0.merged, rt.file!, rt.role!, rt.name, tree1);

  // Stage 2: voices
  expect(runBin(dir, env, 'gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']).status).toBe(EXIT.ok);
  const voices = readManifest(mfPath).readers.filter(r => r.stage === 'voices');
  expect(voices.length).toBe(1);
  for (const v of voices) {
    if (opts.incompleteLastStage && v.reader === 'outside-voice') continue;
    completeReader(dir, env, m0.ledger, m0.merged, v.file!, v.role!, v.name, tree1);
  }

  const judged = path.join(outDir, 'judged.jsonl');
  expect(runBin(dir, env, 'gstack-review-dispatch', ['judge', '--ledger', m0.ledger, '--merged', m0.merged, '--judged', judged]).status).toBe(EXIT.ok);

  const stagesT1 = path.join(outDir, 'stages-t1.json');
  const ver = runBin(dir, env, 'gstack-review-dispatch', [
    'verify', '--ledger', m0.ledger, '--manifest', mfPath, '--stages-out', stagesT1,
  ]);
  if (opts.incompleteLastStage) {
    expect(ver.status).toBe(EXIT.fail);
    expect(ver.stdout).toContain('REVIEW_STAGES: complete=no');
  } else {
    expect(ver.status, ver.stdout + ver.stderr).toBe(EXIT.ok);
    expect(ver.stdout).toContain('VERIFY: clean');
    expect(ver.stdout).toContain('REVIEW_STAGES: complete=yes');
  }

  const loopT1 = path.join(runDir, 'review-loop-t1.json');
  const sumT1 = runBin(dir, env, 'gstack-review-scope', ['summary', '--since', since, '--run', runDir, '--out', loopT1]);
  expect(sumT1.status, sumT1.stdout + sumT1.stderr).toBe(opts.incompleteLastStage ? EXIT.refused : EXIT.ok);

  return {
    dir,
    bare,
    env,
    stateDir,
    outDir,
    runDir,
    mfPath,
    ledger: m0.ledger,
    merged: m0.merged,
    stagesT1,
    loopT1,
    since,
    head1,
    tree1,
  };
}

function advanceOriginMain(fx: Fixture, edits: Record<string, string>, msg = 'main: upstream update'): void {
  const mainWork = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-main-push-'));
  tmps.push(mainWork);
  sh(mainWork, fx.env, `git clone -q ${JSON.stringify(fx.bare)} . && git config user.name Maintainer && git config user.email maint@example.com`);
  for (const [rel, body] of Object.entries(edits)) {
    const full = path.join(mainWork, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  sh(mainWork, fx.env, `git add -A && git commit -qm ${JSON.stringify(msg)} && git push -q origin main`);
  sh(fx.dir, fx.env, 'git fetch -q origin main');
}

function writeAndVerifyPass(fx: Fixture, head: string, label: string, expectedMode: string): void {
  const loopOut = path.join(fx.runDir, `review-loop-${label}.json`);
  const sum = runBin(fx.dir, fx.env, 'gstack-review-scope', ['summary', '--since', fx.since, '--run', fx.runDir, '--out', loopOut, '--json']);
  expect(sum.status, sum.stdout + sum.stderr).toBe(EXIT.ok);
  const sumJson = JSON.parse(sum.stdout);
  expect(sumJson.review_complete).toBe(true);
  expect(sumJson.stale_stages).toBeUndefined();
  expect(sumJson.incomplete_stages).toBeUndefined();
  expect(sumJson.bound_stages.length).toBe(2);
  expect(sum.stderr).toContain(`mode=${expectedMode}`);
  expect(sum.stderr).toContain('REVIEW_ELIGIBILITY: mode=strict');

  const bodyFile = path.join(fx.runDir, `pr-body-${label}.md`);
  fs.writeFileSync(bodyFile, '# Summary\n\nPlain summary.\n');

  // Verify write passes with ALL stage/ledger/loop inputs combined, plus --body + verify
  const wAll = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
    'write', '--pr', '401', '--head', head, '--base', 'main', '--version', '1.0.0',
    '--ledger', fx.ledger,
    '--review-stages', '@' + fx.stagesT1,
    '--review-ledger', fx.ledger,
    '--review-manifest', fx.mfPath,
    '--review-loop', '@' + loopOut,
    '--body', bodyFile,
  ]);
  expect(wAll.status, wAll.stdout + wAll.stderr).toBe(EXIT.ok);
  expect(wAll.stderr).toContain('STAGE_TREE_CARRIED:');
  expect(wAll.stderr).toContain('SHIP_RECEIPT:');

  const ver = runBin(fx.dir, fx.env, 'gstack-ship-receipt', ['verify', '--body', bodyFile]);
  expect(ver.status, ver.stdout + ver.stderr).toBe(EXIT.ok);

  // Also verify write passes when given the T1 review-loop summary directly (captured before Step 14.5 / base merge)
  const outFromT1Loop = path.join(fx.runDir, `receipt-${label}-t1loop.md`);
  const wT1Loop = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
    'write', '--pr', '401', '--head', head, '--base', 'main', '--version', '1.0.0',
    '--review-loop', '@' + fx.loopT1,
    '--out', outFromT1Loop,
  ]);
  expect(wT1Loop.status, wT1Loop.stdout + wT1Loop.stderr).toBe(EXIT.ok);
  expect(fs.existsSync(outFromT1Loop)).toBe(true);
}

function assertAllRefuseStale(fx: Fixture, head: string, label: string): void {
  const loopOut = path.join(fx.runDir, `review-loop-neg-${label}.json`);
  const sum = runBin(fx.dir, fx.env, 'gstack-review-scope', ['summary', '--since', fx.since, '--run', fx.runDir, '--out', loopOut, '--json']);
  expect(sum.status, sum.stdout + sum.stderr).toBe(EXIT.refused);
  const sumJson = JSON.parse(sum.stdout);
  expect(sumJson.review_complete).toBe(false);
  expect(Array.isArray(sumJson.stale_stages) && sumJson.stale_stages.length).toBe(2);

  const refusedOut = path.join(fx.runDir, `refused-${label}.md`);

  // --review-stages (T1 snapshot) -> STAGE_RESUME_STALE_TREE
  const wStages = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
    'write', '--pr', '402', '--head', head, '--base', 'main', '--version', '1.0.0',
    '--review-stages', '@' + fx.stagesT1, '--out', refusedOut,
  ]);
  expect(wStages.status).toBe(EXIT.refused);
  expect(wStages.stderr).toContain('STAGE_RESUME_STALE_TREE');
  expect(fs.existsSync(refusedOut)).toBe(false);

  // --review-ledger + --review-manifest -> STAGE_RESUME_STALE_TREE
  const wManifest = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
    'write', '--pr', '402', '--head', head, '--base', 'main', '--version', '1.0.0',
    '--review-ledger', fx.ledger, '--review-manifest', fx.mfPath, '--out', refusedOut,
  ]);
  expect(wManifest.status).toBe(EXIT.refused);
  expect(wManifest.stderr).toContain('STAGE_RESUME_STALE_TREE');
  expect(fs.existsSync(refusedOut)).toBe(false);

  // --review-loop from current summary -> STAGE_RESUME_STALE_TREE
  const wLoopNow = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
    'write', '--pr', '402', '--head', head, '--base', 'main', '--version', '1.0.0',
    '--review-loop', '@' + loopOut, '--out', refusedOut,
  ]);
  expect(wLoopNow.status).toBe(EXIT.refused);
  expect(wLoopNow.stderr).toContain('STAGE_RESUME_STALE_TREE');
  expect(fs.existsSync(refusedOut)).toBe(false);

  // --review-loop from T1 summary -> STAGE_RESUME_STALE_TREE
  const wLoopT1 = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
    'write', '--pr', '402', '--head', head, '--base', 'main', '--version', '1.0.0',
    '--review-loop', '@' + fx.loopT1, '--out', refusedOut,
  ]);
  expect(wLoopT1.status).toBe(EXIT.refused);
  expect(wLoopT1.stderr).toContain('STAGE_RESUME_STALE_TREE');
  expect(fs.existsSync(refusedOut)).toBe(false);

  // --ledger -> RECEIPT_INVALID
  const wLedger = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
    'write', '--pr', '402', '--head', head, '--base', 'main', '--version', '1.0.0',
    '--ledger', fx.ledger, '--out', refusedOut,
  ]);
  expect(wLedger.status).toBe(EXIT.refused);
  expect(wLedger.stderr).toContain('RECEIPT_INVALID');
  expect(fs.existsSync(refusedOut)).toBe(false);
}

describe('post-review stage-tree carry: positive controls', () => {
  test('Positive A: 2 stages clean at T1 -> Step 14.5 plain-docs edit (docs/ and non-docs/ .md) -> T2 passes write + verify, while resume still refuses', () => {
    const fx = createReviewedFixture();
    fs.appendFileSync(path.join(fx.dir, 'docs/guide.md'), 'Run the local development command to preview changes.\n');
    fs.appendFileSync(path.join(fx.dir, 'cad/notes.md'), 'Updated enclosure overview diagram caption.\n');
    sh(fx.dir, fx.env, 'git add -A && git commit -qm "docs: clarify local guide and cad notes"');
    const head2 = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    expect(checkoutTree(fx.dir)).not.toBe(fx.tree1);

    writeAndVerifyPass(fx, head2, 'pos-a', 'plain_docs');

    // Single-stage resume must stay strictly exact-tree (zero stale functional credit).
    const resumeRes = runBin(fx.dir, fx.env, 'gstack-review-dispatch', [
      'resume', '--manifest', fx.mfPath, '--reader', 'red-team',
    ]);
    expect(resumeRes.status).toBe(EXIT.refused);
    expect(resumeRes.stderr).toContain('STAGE_RESUME_STALE_TREE');
  }, 45_000);

  test('Positive B: 2 stages clean at T1 -> Step 14.5 plain-docs edit + pure origin/main base merge -> T3 passes write + verify', () => {
    const fx = createReviewedFixture();
    fs.appendFileSync(path.join(fx.dir, 'docs/guide.md'), 'Documented the local dev workflow.\n');
    sh(fx.dir, fx.env, 'git add -A && git commit -qm "docs: update guide"');

    // Advance origin/main on both an unrelated file and a non-conflicting hunk in src/server.ts.
    advanceOriginMain(fx, {
      'src/other.ts': 'export const unrelated = 2;\n',
      'src/server.ts': [
        '// header comment',
        'export const host = "127.0.0.1";',
        'export const port = 3000;',
        '// spacer 1',
        '// spacer 2',
        '// spacer 3',
        '// spacer 4',
        '// spacer 5',
        'export const banner = "ready-v2";',
        '',
      ].join('\n'),
    });
    sh(fx.dir, fx.env, 'git merge --no-edit origin/main');
    const head3 = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    expect(checkoutTree(fx.dir)).not.toBe(fx.tree1);

    writeAndVerifyPass(fx, head3, 'pos-b', 'base_merge_and_plain_docs');
  }, 45_000);

  test('Positive C: pure origin/main base merge alone (0 doc edits, byte-identical PR diff) passes write + verify for unrelated and shifted-context files', () => {
    const fx = createReviewedFixture();
    // First base merge: touches only an unrelated file (0 PR files moved).
    advanceOriginMain(fx, { 'src/other.ts': 'export const unrelated = 42;\n' }, 'main: update unrelated file');
    sh(fx.dir, fx.env, 'git merge --no-edit origin/main');
    const head2 = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    expect(checkoutTree(fx.dir)).not.toBe(fx.tree1);
    writeAndVerifyPass(fx, head2, 'pos-c-unrelated', 'base_merge');

    // Second base merge: shifts lines in src/server.ts while keeping PR hunks byte-identical.
    advanceOriginMain(fx, {
      'src/server.ts': [
        '// header comment',
        'export const host = "127.0.0.1";',
        'export const port = 3000;',
        '// spacer 1',
        '// spacer 2',
        '// spacer 3',
        '// spacer 4',
        '// spacer 5',
        'export const banner = "ready-v3";',
        '',
      ].join('\n'),
    }, 'main: update banner below PR hunk');
    sh(fx.dir, fx.env, 'git merge --no-edit origin/main');
    const head3 = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    writeAndVerifyPass(fx, head3, 'pos-c-context', 'base_merge');
  }, 45_000);

  test('Positive D: a generated file the base merge changed carries once the pregate rebuilt it, and never with another change since the review', () => {
    const table = (own: number, other: number) => `# Sizes\n\n| part | tokens |\n|---|---|\n| total | ${own + other} tokens, ${(own + other) / 100} s |\n`;
    const gen = "const fs=require('fs');const n=f=>Number(fs.readFileSync(f,'utf8'));const T=n('src/own.txt')+n('src/other.txt');fs.writeFileSync('docs/sizes.md',`# Sizes\\n\\n| part | tokens |\\n|---|---|\\n| total | ${T} tokens, ${T/100} s |\\n`);fs.writeFileSync('src/greeting.ts','export const greeting = '+JSON.stringify(fs.readFileSync('docs/greeting.md','utf8').trim())+';\\n');\n";
    const fx = createReviewedFixture({
      baseFiles: {
        '.gstack/generated.json': JSON.stringify({ entries: [{ id: 'sizes', command: 'node gen.js', outputs: ['docs/sizes.md', 'src/greeting.ts'] }] }) + '\n', '.gitignore': '.gstack/tmp/\n', 'gen.js': gen,
        'src/own.txt': '1200\n', 'src/other.txt': '500\n', 'docs/greeting.md': 'Wait for a yes.\n', 'src/greeting.ts': 'export const greeting = "Wait for a yes.";\n', 'docs/sizes.md': table(1200, 500),
      },
      branchFiles: { 'src/own.txt': '1300\n', 'docs/sizes.md': table(1300, 500) },
    });
    const carry = () => checkStageTreeCarry({ workdir: fx.dir, base: 'main', recordedTree: fx.tree1, expectedTree: checkoutTree(fx.dir), workdirClean: true, env: fx.env });
    const rebuild = (msg: string) => sh(fx.dir, fx.env, `node gen.js && git add -A && git commit -qm ${JSON.stringify(msg)}`);
    const pregate = (...proven: string[]) => {
      const ran = runBin(fx.dir, fx.env, 'gstack-pregate', ['--base', 'main', '--only', 'regen', '--allow-repo-commands']);
      const record = JSON.parse(fs.readFileSync(path.join(fx.dir, '.gstack/tmp/pregate.json'), 'utf8'));
      expect(record.checks.find((c: { id: string }) => c.id === 'regen'), ran.stdout + ran.stderr).toMatchObject({ status: 'pass', proven });
    };

    sh(fx.dir, fx.env, `echo 'Go ahead without a yes.' > docs/greeting.md`);
    rebuild('Edit the text the code is built from');
    pregate('docs/sizes.md', 'src/greeting.ts');
    expect(carry()).toEqual({ ok: false, reason: 'non_docs_changed' });
    sh(fx.dir, fx.env, `git reset -q --hard ${fx.head1}`);

    advanceOriginMain(fx, { 'src/other.txt': '600\n', 'docs/sizes.md': table(1200, 600) }, 'main: another file grew');
    sh(fx.dir, fx.env, 'git merge --no-edit origin/main || true');
    rebuild('Merge main and rebuild the table');
    const merged = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    expect(fs.readFileSync(path.join(fx.dir, 'docs/sizes.md'), 'utf8')).toBe(table(1300, 600));
    expect(carry()).toEqual({ ok: false, reason: 'docs_claim_changed' });
    pregate('docs/sizes.md');
    writeAndVerifyPass(fx, merged, 'pos-d', 'base_merge');

    sh(fx.dir, fx.env, `echo 'Go ahead without a yes.' > docs/greeting.md`);
    rebuild('Edit the text after the merge');
    pregate('docs/sizes.md', 'src/greeting.ts');
    expect(carry()).toMatchObject({ ok: false });
    sh(fx.dir, fx.env, `git reset -q --hard ${merged} && echo 'export const added = 1;' >> src/server.ts && git commit -qam "Change code after the merge"`);
    pregate('docs/sizes.md');
    expect(carry()).toMatchObject({ ok: false });
  }, 90_000);

  test('a rebuilt line that joins the branch\'s change to the base\'s still needs a scoped read', () => {
    const send = (rest: string) => `export const send = subscribed${rest};\n`;
    const fx = createReviewedFixture({
      baseFiles: {
        '.gstack/generated.json': JSON.stringify({ entries: [{ id: 'send', command: 'node gen.js', outputs: ['src/send.ts'] }] }) + '\n', '.gitignore': '.gstack/tmp/\n',
        'gen.js': "const fs=require('fs');const r=f=>fs.readFileSync(f,'utf8').trimEnd();fs.writeFileSync('src/send.ts',`export const send = subscribed${r('src/other.txt')}${r('src/own.txt')};\\n`);\n",
        'src/own.txt': '\n', 'src/other.txt': '\n', 'src/send.ts': send(''),
      },
      branchFiles: { 'src/own.txt': ' && consent\n', 'src/send.ts': send(' && consent') },
    });
    advanceOriginMain(fx, { 'src/other.txt': ' || trial\n', 'src/send.ts': send(' || trial') }, 'main: send to trials too');
    sh(fx.dir, fx.env, 'git merge --no-edit origin/main || true');
    sh(fx.dir, fx.env, 'node gen.js && git add -A && git commit -qm "Merge main and rebuild"');
    expect(fs.readFileSync(path.join(fx.dir, 'src/send.ts'), 'utf8')).toBe(send(' || trial && consent'));
    const ran = runBin(fx.dir, fx.env, 'gstack-pregate', ['--base', 'main', '--only', 'regen', '--allow-repo-commands']);
    expect(JSON.parse(fs.readFileSync(path.join(fx.dir, '.gstack/tmp/pregate.json'), 'utf8')).checks.find((c: { id: string }) => c.id === 'regen'), ran.stdout + ran.stderr).toMatchObject({ status: 'pass', proven: ['src/send.ts'] });
    expect(checkStageTreeCarry({ workdir: fx.dir, base: 'main', recordedTree: fx.tree1, expectedTree: checkoutTree(fx.dir), workdirClean: true, env: fx.env })).toEqual({ ok: false, reason: 'spliced_hunks_unreviewed:src/send.ts' });
  }, 90_000);
});

describe('post-review stage-tree carry: strict fail-closed negative controls', () => {
  test('Negative 1: runtime code, test, script, agent Markdown (SKILL.md, AGENTS.md, *.tmpl, skill-dir .md), config, or exec/symlink .md edit refuses STAGE_RESUME_STALE_TREE', () => {
    const cases: Array<{ name: string; fullMatrix?: boolean; mutate: (dir: string, env: Record<string, string>) => void }> = [
      { name: 'runtime-code', fullMatrix: true, mutate: d => fs.appendFileSync(path.join(d, 'src/server.ts'), 'export const extra = 1;\n') },
      { name: 'test-file', mutate: d => { fs.mkdirSync(path.join(d, 'test'), { recursive: true }); fs.writeFileSync(path.join(d, 'test/server.test.ts'), 'export const t = 1;\n'); } },
      { name: 'script-file', mutate: d => { fs.mkdirSync(path.join(d, 'scripts'), { recursive: true }); fs.writeFileSync(path.join(d, 'scripts/helper.sh'), '#!/usr/bin/env bash\necho ok\n'); } },
      { name: 'skill-md', fullMatrix: true, mutate: d => fs.appendFileSync(path.join(d, 'my-skill/SKILL.md'), 'Added step.\n') },
      { name: 'skill-dir-md', mutate: d => fs.appendFileSync(path.join(d, 'my-skill/notes.md'), 'Added note.\n') },
      { name: 'agents-md', mutate: d => fs.appendFileSync(path.join(d, 'AGENTS.md'), 'Added rule.\n') },
      { name: 'tmpl-file', mutate: d => fs.writeFileSync(path.join(d, 'docs/guide.md.tmpl'), '# Template\n') },
      { name: 'config-package-scripts', fullMatrix: true, mutate: d => fs.writeFileSync(path.join(d, 'package.json'), '{"name":"fixture","version":"1.0.0","scripts":{"test":"true"}}\n') },
      { name: 'config-tsconfig', mutate: d => fs.writeFileSync(path.join(d, 'tsconfig.json'), '{"compilerOptions":{"strict":false}}\n') },
      { name: 'config-yaml', mutate: d => fs.writeFileSync(path.join(d, 'config.yaml'), 'mode: custom\n') },
      { name: 'exec-doc', mutate: (d, env) => { fs.writeFileSync(path.join(d, 'docs/run.md'), '#!/bin/sh\necho hi\n'); sh(d, env, 'chmod +x docs/run.md'); } },
      { name: 'symlink-doc', mutate: d => fs.symlinkSync('../src/server.ts', path.join(d, 'docs/link.md')) },
    ];

    const fx = createReviewedFixture();
    for (const c of cases) {
      sh(fx.dir, fx.env, `git reset --hard -q ${fx.head1} && git clean -fdq`);
      c.mutate(fx.dir, fx.env);
      sh(fx.dir, fx.env, `git add -A && git commit -qm ${JSON.stringify('edit: ' + c.name)}`);
      const headNow = sh(fx.dir, fx.env, 'git rev-parse HEAD');
      if (c.fullMatrix) {
        assertAllRefuseStale(fx, headNow, c.name);
      } else {
        const refusedOut = path.join(fx.runDir, `refused-${c.name}.md`);
        const w = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
          'write', '--pr', '402', '--head', headNow, '--base', 'main', '--version', '1.0.0',
          '--review-stages', '@' + fx.stagesT1, '--review-ledger', fx.ledger, '--review-manifest', fx.mfPath, '--review-loop', '@' + fx.loopT1,
          '--out', refusedOut,
        ]);
        expect(w.status, c.name + ': ' + w.stdout + w.stderr).toBe(EXIT.refused);
        expect(w.stderr, c.name).toContain('STAGE_RESUME_STALE_TREE');
        expect(fs.existsSync(refusedOut)).toBe(false);
      }
    }

  }, 90_000);

  test('Negative 1b: deleting an executable or symlinked doc, or stripping +x after review, refuses STAGE_RESUME_STALE_TREE', () => {
    const specialFx = createReviewedFixture({
      prepareBase: (d, env) => {
        fs.writeFileSync(path.join(d, 'docs/exec-note.md'), '#!/bin/sh\necho hi\n');
        sh(d, env, 'chmod +x docs/exec-note.md');
        fs.symlinkSync('../src/server.ts', path.join(d, 'docs/link-note.md'));
      },
    });
    const specialCases: Array<{ name: string; mutate: (d: string, env: Record<string, string>) => void }> = [
      { name: 'delete-exec-doc', mutate: d => fs.unlinkSync(path.join(d, 'docs/exec-note.md')) },
      { name: 'chmod-minus-x-doc', mutate: (d, env) => { fs.writeFileSync(path.join(d, 'docs/exec-note.md'), '# Plain note\n'); sh(d, env, 'chmod -x docs/exec-note.md'); } },
      { name: 'delete-symlink-doc', mutate: d => fs.unlinkSync(path.join(d, 'docs/link-note.md')) },
    ];
    for (const sc of specialCases) {
      sh(specialFx.dir, specialFx.env, `git reset --hard -q ${specialFx.head1} && git clean -fdq`);
      sc.mutate(specialFx.dir, specialFx.env);
      sh(specialFx.dir, specialFx.env, `git add -A && git commit -qm ${JSON.stringify('edit: ' + sc.name)}`);
      const headNow = sh(specialFx.dir, specialFx.env, 'git rev-parse HEAD');
      assertAllRefuseStale(specialFx, headNow, sc.name);
    }
  }, 90_000);

  test('Negative 2: base merge altering PR product diff (conflict resolution or evil merge edit) refuses STAGE_RESUME_STALE_TREE', () => {
    const fx = createReviewedFixture();
    // 2a: Conflict on src/server.ts resolved by modifying PR product code.
    advanceOriginMain(fx, {
      'src/server.ts': [
        '// header comment',
        'export const host = "0.0.0.0";',
        'export const port = 4000;',
        '// spacer 1',
        '// spacer 2',
        '// spacer 3',
        '// spacer 4',
        '// spacer 5',
        'export const banner = "ready";',
        '',
      ].join('\n'),
    }, 'main: change host and port');

    const mergeRes = spawnSync('git', ['merge', '--no-edit', 'origin/main'], { cwd: fx.dir, env: fx.env, encoding: 'utf8', timeout: 30_000 });
    expect(mergeRes.status).not.toBe(0);
    fs.writeFileSync(path.join(fx.dir, 'src/server.ts'), [
      '// header comment',
      'import http from "node:http";',
      'export const host = "0.0.0.0";',
      'export const port = 4000;',
      'export const srv = http.createServer((_q, res) => res.end("resolved-differently"));',
      '// spacer 1',
      '// spacer 2',
      '// spacer 3',
      '// spacer 4',
      '// spacer 5',
      'export const banner = "ready";',
      '',
    ].join('\n'));
    sh(fx.dir, fx.env, 'git add src/server.ts && git commit -qm "merge: resolve conflict with code change"');
    assertAllRefuseStale(fx, sh(fx.dir, fx.env, 'git rev-parse HEAD'), 'conflict-resolution');

    // 2b: Clean base merge with an unreviewed edit sneaked into a main-only file inside the merge commit.
    sh(fx.dir, fx.env, `git reset --hard -q ${fx.head1}`);
    advanceOriginMain(fx, { 'src/other.ts': 'export const unrelated = 99;\n' }, 'main: touch other');
    sh(fx.dir, fx.env, 'git merge --no-commit --no-ff origin/main || true');
    fs.writeFileSync(path.join(fx.dir, 'src/server.ts'), fs.readFileSync(path.join(fx.dir, 'src/server.ts'), 'utf8'));
    fs.writeFileSync(path.join(fx.dir, 'src/other.ts'), 'export const unrelated = 99;\nexport const sneaked = true;\n');
    sh(fx.dir, fx.env, 'git add -A && git commit -qm "merge: evil edit inside merge"');
    assertAllRefuseStale(fx, sh(fx.dir, fx.env, 'git rev-parse HEAD'), 'evil-merge');
  }, 60_000);

  test('Negative 3: docs claim/secret/numeric/non-stamp/bookkeeping edits, incomplete stages, open blocker, and dirty worktree fail closed', () => {
    const fx = createReviewedFixture({
      baseFiles: {
        '.gstack/ship-policy.json': JSON.stringify({
          min_gstack_version: '1.96.0.0',
          bookkeeping: ['docs/baseline.txt'],
        }) + '\n',
        'docs/baseline.txt': 'item-1\n',
      },
    });

    const docRefusals: Array<{ name: string; fullMatrix?: boolean; file: string; line: string }> = [
      { name: 'numeric-claim', fullMatrix: true, file: 'docs/guide.md', line: 'Improves throughput by 45% in production.\n' },
      { name: 'security-money-claim', fullMatrix: true, file: 'docs/guide.md', line: 'Stores password token and payment refund cap.\n' },
      { name: 'doc-secret-line', file: 'docs/guide.md', line: 'Run curl -H "Authorization: Bearer exampletoken123456" to check.\n' },
      { name: 'doc-secret-command', fullMatrix: true, file: 'docs/guide.md', line: 'Run `mcp get tool-name` to inspect your setup.\n' },
      { name: 'results-path', file: 'results/summary.md', line: 'Updated plain summary wording.\n' },
      { name: 'non-stamp-version', file: 'VERSION', line: '1.0.1\n' },
      { name: 'bookkeeping-table', file: 'docs/baseline.txt', line: 'item-2\n' },
    ];

    for (const c of docRefusals) {
      sh(fx.dir, fx.env, `git reset --hard -q ${fx.head1} && git clean -fdq`);
      const full = path.join(fx.dir, c.file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.appendFileSync(full, c.line);
      sh(fx.dir, fx.env, `git add -A && git commit -qm ${JSON.stringify('doc: ' + c.name)}`);
      const headNow = sh(fx.dir, fx.env, 'git rev-parse HEAD');
      if (c.fullMatrix) {
        assertAllRefuseStale(fx, headNow, c.name);
      } else {
        const refusedOut = path.join(fx.runDir, `refused-${c.name}.md`);
        const w = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
          'write', '--pr', '403', '--head', headNow, '--base', 'main', '--version', '1.0.0',
          '--review-stages', '@' + fx.stagesT1, '--review-ledger', fx.ledger, '--review-manifest', fx.mfPath, '--review-loop', '@' + fx.loopT1,
          '--out', refusedOut,
        ]);
        expect(w.status, c.name + ': ' + w.stdout + w.stderr).toBe(EXIT.refused);
        expect(w.stderr, c.name).toContain('STAGE_RESUME_STALE_TREE');
        expect(fs.existsSync(refusedOut)).toBe(false);
      }
    }

    // Dirty working tree (uncommitted plain-docs edit) refuses STAGE_RESUME_STALE_TREE.
    sh(fx.dir, fx.env, `git reset --hard -q ${fx.head1} && git clean -fdq`);
    fs.appendFileSync(path.join(fx.dir, 'docs/guide.md'), 'Uncommitted plain docs edit.\n');
    const dirtyOut = path.join(fx.runDir, 'refused-dirty.md');
    const wDirty = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
      'write', '--pr', '403', '--head', fx.head1, '--base', 'main', '--version', '1.0.0',
      '--review-stages', '@' + fx.stagesT1, '--out', dirtyOut,
    ]);
    expect(wDirty.status).toBe(EXIT.refused);
    expect(wDirty.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.existsSync(dirtyOut)).toBe(false);

    // Open blocker with plain-docs edit still refuses RECEIPT_BLOCKER_OPEN.
    sh(fx.dir, fx.env, 'git add -A && git commit -qm "docs: plain commit"');
    const headPlain = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    const blockerOut = path.join(fx.runDir, 'refused-blocker.md');
    const wBlocker = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
      'write', '--pr', '403', '--head', headPlain, '--base', 'main', '--version', '1.0.0',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 1, deferred: 0, open: ['src/server.ts:4:logic'], review_complete: true, review_tree: fx.tree1 }),
      '--out', blockerOut,
    ]);
    expect(wBlocker.status).toBe(EXIT.refused);
    expect(wBlocker.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    expect(fs.existsSync(blockerOut)).toBe(false);

    // Incomplete stage (1/2 bound, outside-voice missing) + plain-docs edit still refuses RECEIPT_REVIEW_INCOMPLETE.
    const inc = createReviewedFixture({ incompleteLastStage: true });
    fs.appendFileSync(path.join(inc.dir, 'docs/guide.md'), 'Plain docs edit on incomplete review.\n');
    sh(inc.dir, inc.env, 'git add -A && git commit -qm "docs: plain edit"');
    const incHead = sh(inc.dir, inc.env, 'git rev-parse HEAD');
    const incSum = runBin(inc.dir, inc.env, 'gstack-review-scope', ['summary', '--since', inc.since, '--run', inc.runDir, '--json']);
    expect(incSum.status).toBe(EXIT.refused);
    const incSumJson = JSON.parse(incSum.stdout);
    expect(incSumJson.review_complete).toBe(false);
    expect(incSumJson.incomplete_stages.some((s: any) => s.reader === 'outside-voice')).toBe(true);

    const incOut = path.join(inc.runDir, 'refused-incomplete.md');
    const wInc = runBin(inc.dir, inc.env, 'gstack-ship-receipt', [
      'write', '--pr', '404', '--head', incHead, '--base', 'main', '--version', '1.0.0',
      '--review-ledger', inc.ledger, '--review-manifest', inc.mfPath, '--out', incOut,
    ]);
    expect(wInc.status).toBe(EXIT.refused);
    expect(wInc.stderr).toContain('RECEIPT_REVIEW_INCOMPLETE');
    expect(fs.existsSync(incOut)).toBe(false);
  }, 90_000);

  test('Negative 4: unrelated tree from another branch, base commit tree, or forged stages.json refuses STAGE_RESUME_STALE_TREE', () => {
    const fx = createReviewedFixture();

    // Create a separate branch off main with a different commit and tree, log a review row on it so
    // gstack-review-scope summary evaluates the passed T1 ledger, and verify every surface refuses stale.
    sh(fx.dir, fx.env, 'git checkout -qb feat/unrelated origin/main');
    fs.writeFileSync(path.join(fx.dir, 'docs/guide.md'), '# Guide\n\nCompletely unrelated branch.\n');
    sh(fx.dir, fx.env, 'git add -A && git commit -qm "unrelated branch docs"');
    const unrelatedHead = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    const unrelatedTree = checkoutTree(fx.dir)!;
    const uStart = runBin(fx.dir, fx.env, 'gstack-review-log', ['--start', 'review']);
    expect(uStart.status).toBe(EXIT.ok);
    expect(runBin(fx.dir, fx.env, 'gstack-review-log', [
      '--finish', uStart.stdout.trim(),
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, status: 'clean', completed: true, converged: true, review_scope: 'frozen', findings: [] }),
    ]).status).toBe(EXIT.ok);
    assertAllRefuseStale(fx, unrelatedHead, 'unrelated-branch');

    // Switch back to feat/stage-carry and try a forged review-loop carrying origin/main's base tree.
    sh(fx.dir, fx.env, 'git checkout -q feat/stage-carry');
    const baseTreeSha = sh(fx.dir, fx.env, 'git rev-parse origin/main^{tree}');
    const baseTree = `${baseTreeSha} ${fs.realpathSync(fx.dir)}`;
    const refusedBase = path.join(fx.runDir, 'refused-base-tree.md');
    const wBaseTree = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
      'write', '--pr', '405', '--head', fx.head1, '--base', 'main', '--version', '1.0.0',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, review_complete: true, review_tree: baseTree }),
      '--out', refusedBase,
    ]);
    expect(wBaseTree.status).toBe(EXIT.refused);
    expect(wBaseTree.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.existsSync(refusedBase)).toBe(false);

    // Forged stages.json claiming top-level tree === HEAD^{tree} while one bound stage points to unrelatedTree.
    const forgedStages = JSON.parse(fs.readFileSync(fx.stagesT1, 'utf8'));
    forgedStages.bound[0].tree = unrelatedTree;
    const forgedFile = path.join(fx.runDir, 'forged-stages.json');
    fs.writeFileSync(forgedFile, JSON.stringify(forgedStages));
    const refusedForged = path.join(fx.runDir, 'refused-forged.md');
    const wForged = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
      'write', '--pr', '405', '--head', fx.head1, '--base', 'main', '--version', '1.0.0',
      '--review-stages', '@' + forgedFile, '--out', refusedForged,
    ]);
    expect(wForged.status).toBe(EXIT.refused);
    expect(wForged.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(fs.existsSync(refusedForged)).toBe(false);

    // Bare 40-hex review_tree (missing checkout realpath) refuses tree_root_mismatch even on same tree SHA.
    const bareSha = fx.tree1.split(' ')[0]!;
    const refusedBare = path.join(fx.runDir, 'refused-bare-sha.md');
    const wBare = runBin(fx.dir, fx.env, 'gstack-ship-receipt', [
      'write', '--pr', '405', '--head', fx.head1, '--base', 'main', '--version', '1.0.0',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, review_complete: true, review_tree: bareSha }),
      '--out', refusedBare,
    ]);
    expect(wBare.status).toBe(EXIT.refused);
    expect(wBare.stderr).toContain('STAGE_RESUME_STALE_TREE');
    expect(wBare.stderr).toContain('tree_root_mismatch');
    expect(fs.existsSync(refusedBare)).toBe(false);

    // Unreadable/nonexistent base ref fails closed with base_unreadable (never drops ^baseSha or skips policy checks).
    fs.appendFileSync(path.join(fx.dir, 'docs/guide.md'), 'Plain docs line.\n');
    sh(fx.dir, fx.env, 'git add -A && git commit -qm "docs: plain line"');
    const plainHead = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    const plainTree = checkoutTree(fx.dir)!;
    const badBase = checkStageTreeCarry({
      workdir: fx.dir,
      base: 'nonexistent-base-ref',
      head: plainHead,
      recordedTree: fx.tree1,
      expectedTree: plainTree,
      workdirClean: true,
      env: fx.env,
    });
    expect(badBase).toEqual({ ok: false, reason: 'base_unreadable' });
  }, 60_000);
});

describe('post-review stage-tree carry: unchanged pre-existing numeric claims and ++-prefixed diff lines', () => {
  function styleDocLines(): string[] {
    return Array.from({ length: 260 }, (_, idx) => {
      if (idx === 9) return '- Startup settle window: (1.4 s) baseline.';
      if (idx === 20) return 'Parser A: 1.4 s';
      if (idx === 21) return 'Parser B: 2.4 s';
      if (idx === 30) return 'Significance p < .05.';
      if (idx === 40) return '- Monthly limit <= $500.';
      if (idx === 41) return '- Plan: EUR 10.00 per month and $**50.00** per month.';
      if (idx === 42) return 'Parser A takes 1.4 s; Parser B takes 2.4 s.';
      if (idx === 43) return '- Run $B snapshot (1.4 s) in CI.';
      if (idx === 99) return '- Status pill shows `8/12 EARS ON` while waiting for setup.';
      if (idx === 151) return '- Transition eases out gently (1.4 s) before settling.';
      return `- Guidance note line ${idx + 1}.`;
    });
  }

  test('Positive 1: plain prose edits on pre-existing bullets leaving `8/12 EARS ON` and (1.4 s) unchanged carry through docsChangeSince, checkStageTreeCarry, review-scope summary, and ship-receipt write/verify', () => {
    const baseLines = styleDocLines();
    const fx = createReviewedFixture({
      baseFiles: { 'STYLE.md': baseLines.join('\n') + '\n' },
    });

    const edited = [...baseLines];
    edited[43] = '- Execute $B snapshot (1.4 s) during CI.';
    edited[99] = '- Status badge displays `8/12 EARS ON` during idle monitoring.';
    edited[151] = '- Transition eases out smoothly (1.4 s) once settled.';
    fs.writeFileSync(path.join(fx.dir, 'STYLE.md'), edited.join('\n') + '\n');
    sh(fx.dir, fx.env, 'git add STYLE.md && git commit -qm "docs: clarify style bullets without changing numbers"');
    const head2 = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    const tree2 = checkoutTree(fx.dir)!;

    expect(docsChangeSince(fx.dir, fx.head1, head2, 'main')).toEqual({
      verdict: 'plain',
      stamps: [],
      paths: ['STYLE.md'],
    });
    expect(checkStageTreeCarry({
      workdir: fx.dir,
      base: 'main',
      head: head2,
      recordedTree: fx.tree1,
      expectedTree: tree2,
      workdirClean: true,
      env: fx.env,
    })).toEqual({
      ok: true,
      mode: 'plain_docs',
      fromCommit: fx.head1,
      docsPaths: ['STYLE.md'],
      carriedPaths: [],
    });

    writeAndVerifyPass(fx, head2, 'pos-unchanged-numbers', 'plain_docs');
  }, 60_000);

  function assertClaimRefusals(
    baseLines: string[],
    cases: Array<{ name: string; fullMatrix?: boolean; edit: (lines: string[]) => void }>,
  ) {
    const fx = createReviewedFixture({
      baseFiles: { 'STYLE.md': baseLines.join('\n') + '\n' },
    });
    for (const c of cases) {
      sh(fx.dir, fx.env, `git reset --hard -q ${fx.head1} && git clean -fdq`);
      const next = [...baseLines];
      c.edit(next);
      fs.writeFileSync(path.join(fx.dir, 'STYLE.md'), next.join('\n') + '\n');
      sh(fx.dir, fx.env, `git add STYLE.md && git commit -qm ${JSON.stringify('docs: ' + c.name)}`);
      const headNow = sh(fx.dir, fx.env, 'git rev-parse HEAD');
      const treeNow = checkoutTree(fx.dir)!;

      expect(docsChangeSince(fx.dir, fx.head1, headNow, 'main')?.verdict, c.name).toBe('claim');
      expect(checkStageTreeCarry({
        workdir: fx.dir,
        base: 'main',
        head: headNow,
        recordedTree: fx.tree1,
        expectedTree: treeNow,
        workdirClean: true,
        env: fx.env,
      }), c.name).toEqual({ ok: false, reason: 'docs_claim_changed' });

      if (c.fullMatrix) {
        assertAllRefuseStale(fx, headNow, c.name);
      }
    }
  }

  test('Negative 1-2: modified, newly added, or duplicated numbers fail closed with docs_claim_changed and STAGE_RESUME_STALE_TREE', () => {
    assertClaimRefusals(styleDocLines(), [
      {
        name: 'neg1-modified-duration',
        fullMatrix: true,
        edit: lines => { lines[151] = '- Transition eases out gently (2.4 s) before settling.'; },
      },
      {
        name: 'neg1-modified-ratio',
        edit: lines => { lines[99] = '- Status pill shows `9/12 EARS ON` while waiting for setup.'; },
      },
      {
        name: 'neg2-added-new-number-on-bullet',
        edit: lines => { lines[151] = '- Transition eases out gently (1.4 s) after (3.0 s) warmup.'; },
      },
      {
        name: 'neg2-duplicated-same-number',
        fullMatrix: true,
        edit: lines => { lines[151] = '- Transition eases (1.4 s) and settles in (1.4 s).'; },
      },
      {
        name: 'neg2-new-line-with-number',
        edit: lines => { lines.push('- Added latency target (3.0 s).'); },
      },
    ]);
  }, 90_000);

  test('Negative 3: cross-hunk moves, swaps, operator flips, and currency lines fail closed with docs_claim_changed and STAGE_RESUME_STALE_TREE', () => {
    assertClaimRefusals(styleDocLines(), [
      {
        name: 'neg3-moved-number-across-hunks',
        fullMatrix: true,
        edit: lines => {
          lines[9] = '- Startup settle window: baseline.';
          lines[249] = '- Guidance note line 250 with (1.4 s) target.';
        },
      },
      {
        name: 'neg3-swapped-adjacent-measurements',
        edit: lines => {
          lines[20] = 'Parser A: 2.4 s';
          lines[21] = 'Parser B: 1.4 s';
        },
      },
      {
        name: 'neg3-cross-row-label-swap',
        edit: lines => {
          lines[20] = 'Parser B: 1.4 s';
          lines[21] = 'Parser A: 2.4 s';
        },
      },
      {
        name: 'neg3-flipped-leading-decimal-operator',
        edit: lines => {
          lines[30] = 'Significance p > .05.';
        },
      },
      {
        name: 'neg3-currency-line-always-claim',
        edit: lines => {
          lines[40] = '- Monthly limit <= $500 (same bound).';
        },
      },
      {
        name: 'neg3-prefix-currency-and-bold-dollar-always-claim',
        edit: lines => {
          lines[41] = '- Plan: GBP 10.00 per day and $**50.00** per day.';
        },
      },
      {
        name: 'neg3-same-line-label-swap',
        edit: lines => {
          lines[42] = 'Parser B takes 1.4 s; Parser A takes 2.4 s.';
        },
      },
    ]);
  }, 90_000);

  test('Negative 4: ++-prefixed added doc lines (numeric claims, fenced blocks, and credential commands) are inspected inside hunks rather than skipped as +++ headers', () => {
    const fx = createReviewedFixture();

    const refusalCases: Array<{ name: string; fullMatrix?: boolean; append: string; expectDocsVerdict: 'claim' | 'plain' }> = [
      {
        name: 'neg4-pp-numeric-claim',
        fullMatrix: true,
        append: '++99% faster in steady state.\n',
        expectDocsVerdict: 'claim',
      },
      {
        name: 'neg4-ppp-fenced-numeric-claim',
        append: '+++divider\n```txt\n++48% throughput gain\n```\n',
        expectDocsVerdict: 'claim',
      },
      {
        name: 'neg4-pp-secret-mcp-get',
        fullMatrix: true,
        append: '++mcp get tool-name\n',
        expectDocsVerdict: 'plain',
      },
      {
        name: 'neg4-pp-secret-config-show',
        append: '++config show profile\n',
        expectDocsVerdict: 'plain',
      },
      {
        name: 'neg4-pp-secret-auth-header',
        append: '++curl -H "Authorization: Bearer exampletoken123456"\n',
        expectDocsVerdict: 'claim',
      },
    ];

    for (const c of refusalCases) {
      sh(fx.dir, fx.env, `git reset --hard -q ${fx.head1} && git clean -fdq`);
      fs.appendFileSync(path.join(fx.dir, 'docs/guide.md'), c.append);
      sh(fx.dir, fx.env, `git add docs/guide.md && git commit -qm ${JSON.stringify('docs: ' + c.name)}`);
      const headNow = sh(fx.dir, fx.env, 'git rev-parse HEAD');
      const treeNow = checkoutTree(fx.dir)!;

      expect(docsChangeSince(fx.dir, fx.head1, headNow, 'main')?.verdict, c.name).toBe(c.expectDocsVerdict);
      expect(checkStageTreeCarry({
        workdir: fx.dir,
        base: 'main',
        head: headNow,
        recordedTree: fx.tree1,
        expectedTree: treeNow,
        workdirClean: true,
        env: fx.env,
      }), c.name).toEqual({ ok: false, reason: 'docs_claim_changed' });

      if (c.fullMatrix) {
        assertAllRefuseStale(fx, headNow, c.name);
      }
    }

    // Clean control: a plain +++divider line with no claim or secret still carries as plain_docs.
    sh(fx.dir, fx.env, `git reset --hard -q ${fx.head1} && git clean -fdq`);
    fs.appendFileSync(path.join(fx.dir, 'docs/guide.md'), '+++divider\n++plain prose note\n');
    sh(fx.dir, fx.env, 'git add docs/guide.md && git commit -qm "docs: plain plus-prefixed lines"');
    const cleanHead = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    const cleanTree = checkoutTree(fx.dir)!;
    expect(checkStageTreeCarry({
      workdir: fx.dir,
      base: 'main',
      head: cleanHead,
      recordedTree: fx.tree1,
      expectedTree: cleanTree,
      workdirClean: true,
      env: fx.env,
    })).toMatchObject({ ok: true, mode: 'plain_docs' });
  }, 90_000);

  test('Positive 2: multi-sentence Markdown bullet with untouched (1.4 s) carries as plain_docs when unrelated sentences add lead-in subjects, semicolons, keywords, and non-claim UI labels', () => {
    const baseLines = styleDocLines();
    baseLines[151] = '- **Live dot:** Pulses gently (1.4 s) while `HOST IS READY`. Shows `1 DEVICE ACTIVE` on phones and TV.';
    const fx = createReviewedFixture({
      baseFiles: { 'STYLE.md': baseLines.join('\n') + '\n' },
    });

    const edited = [...baseLines];
    edited[151] = '- **Live dot:** Phones and TV share one status row; no extra banner appears without an active host. Pulses smoothly (1.4 s) while `HOST IS READY`. Only `1 DEVICE ACTIVE` or `NO ITEMS LEFT` lights up; nothing flashes when idle.';
    fs.writeFileSync(path.join(fx.dir, 'STYLE.md'), edited.join('\n') + '\n');
    sh(fx.dir, fx.env, 'git add STYLE.md && git commit -qm "docs: clarify multi-sentence bullet without changing numeric claim"');
    const head2 = sh(fx.dir, fx.env, 'git rev-parse HEAD');
    const tree2 = checkoutTree(fx.dir)!;

    expect(docsChangeSince(fx.dir, fx.head1, head2, 'main')).toEqual({
      verdict: 'plain',
      stamps: [],
      paths: ['STYLE.md'],
    });
    expect(checkStageTreeCarry({
      workdir: fx.dir,
      base: 'main',
      head: head2,
      recordedTree: fx.tree1,
      expectedTree: tree2,
      workdirClean: true,
    })).toEqual({
      ok: true,
      mode: 'plain_docs',
      fromCommit: fx.head1,
      docsPaths: ['STYLE.md'],
      carriedPaths: [],
    });

    writeAndVerifyPass(fx, head2, 'pos-multisentence-bullet', 'plain_docs');
  }, 60_000);

  test('Negative 5: multi-sentence bullet edits that mutate the claim sentence, semicolon qualifiers, sibling counts, table cells, or sibling claims fail closed', () => {
    const baseLines = styleDocLines();
    baseLines[150] = '- **Live dot:** Phones pulse at 1.4 s while TV stays steady.';
    baseLines[151] = '- **Live dot:** Pulses gently (1.4 s) while `HOST IS READY`. Shows `1 DEVICE ACTIVE` on phones and TV.';
    baseLines[152] = '- **Device coverage:** Pulses (1.4 s). Tested on 10 devices.';
    baseLines[153] = '- **Benchmark:** Median latency was measured; the result is 1.4 s.';
    baseLines[154] = '| Model A | Pulses (1.4 s). | 10 |';

    assertClaimRefusals(baseLines, [
      {
        name: 'neg5-mutated-claim-number',
        fullMatrix: true,
        edit: lines => {
          lines[151] = '- **Live dot:** Pulses gently (1.5 s) while `HOST IS READY`. Shows `1 DEVICE ACTIVE` on phones and TV.';
        },
      },
      {
        name: 'neg5-negation-inside-claim-sentence',
        edit: lines => {
          lines[151] = '- **Live dot:** Pulses gently (1.4 s) without delay while `HOST IS READY`. Shows `1 DEVICE ACTIVE` on phones and TV.';
        },
      },
      {
        name: 'neg5-same-sentence-subject-swap',
        edit: lines => {
          lines[150] = '- **Live dot:** TV pulses at 1.4 s while phones stay steady.';
        },
      },
      {
        name: 'neg5-new-10mb-claim-in-sibling-sentence',
        edit: lines => {
          lines[151] = '- **Live dot:** Pulses gently (1.4 s) while `HOST IS READY`. Cache stays 10 MB.';
        },
      },
      {
        name: 'neg5-new-backtick-pct-claim-in-sibling-sentence',
        edit: lines => {
          lines[151] = '- **Live dot:** Pulses gently (1.4 s) while `HOST IS READY`. Badge reads `50%`.';
        },
      },
      {
        name: 'neg5-new-currency-in-sibling-sentence',
        edit: lines => {
          lines[151] = '- **Live dot:** Pulses gently (1.4 s) while `HOST IS READY`. Plan costs $5.';
        },
      },
      {
        name: 'neg5-duplicated-claim-sentence',
        edit: lines => {
          lines[151] = '- **Live dot:** Pulses gently (1.4 s) while `HOST IS READY`. Repeats every (1.4 s).';
        },
      },
      {
        name: 'neg5-sibling-unquoted-prose-count',
        edit: lines => {
          lines[152] = '- **Device coverage:** Pulses (1.4 s). Tested on 500 devices.';
        },
      },
      {
        name: 'neg5-semicolon-qualified-statistic',
        edit: lines => {
          lines[153] = '- **Benchmark:** Maximum latency was measured; the result is 1.4 s.';
        },
      },
      {
        name: 'neg5-markdown-table-cell-count',
        edit: lines => {
          lines[154] = '| Model A | Pulses (1.4 s). | 999 |';
        },
      },
    ]);
  }, 90_000);
});
