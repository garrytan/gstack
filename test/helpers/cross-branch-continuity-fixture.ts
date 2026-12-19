/**
 * Shared fixture harness for cross-branch review continuity regression suites.
 *
 * Isolates each test in fresh temp directories (bare remote, repo checkout, and
 * GSTACK_STATE_ROOT) with a clean GSTACK_* environment so suites can run
 * independently across shards without colliding on state or temp paths.
 */
import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { recordDispatchedRound } from '../../lib/branch-review-rounds';
import { checkReviewedTree, promptHash } from '../../lib/review-brief-check';
import { appendEvent, collect, recordJudgment, recordSent, verify } from '../../lib/review-ledger';

export const ROOT = path.resolve(import.meta.dir, '../..');
export const BIN = (name: string) => path.join(ROOT, 'bin', name);

export interface ContinuityFixture {
  bare: string;
  dir: string;
  state: string;
  env: NodeJS.ProcessEnv;
  git: (...args: string[]) => string;
  run: (binName: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  runViaPath: (cmd: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  commitFile: (rel: string, content: string, msg: string) => { head: string; tree: string };
  logReview: (row: Record<string, unknown>, skill?: string, startArgs?: string[]) => void;
  seedDispatchedRound: (base?: string, passId?: string) => { out: string; mb: string };
  completeDispatchedPass: (outDir: string) => void;
  head: () => string;
  tree: () => string;
}

export function createContinuityHarness() {
  const tmpDirs: string[] = [];

  const cleanup = () => {
    while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  };

  const mkTmp = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  };

  const makeFixture = (branch = 'feat/auth-hardening'): ContinuityFixture => {
    const bare = mkTmp('cbc-bare-');
    const dir = mkTmp('cbc-repo-');
    const state = mkTmp('cbc-state-');

    const runGit = (cwd: string, args: string[]) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
      return (r.stdout ?? '').trim();
    };

    runGit(bare, ['init', '-q', '--bare', '-b', 'main']);
    runGit(dir, ['init', '-q', '-b', 'main']);
    runGit(dir, ['config', 'user.email', 'test@example.com']);
    runGit(dir, ['config', 'user.name', 'Test Author']);
    runGit(dir, ['config', 'commit.gpgsign', 'false']);
    runGit(dir, ['remote', 'add', 'origin', bare]);

    fs.writeFileSync(path.join(dir, 'README.md'), '# continuity test repo\n');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'base.ts'), 'export const VERSION = 1;\n');
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-qm', 'chore: initial base']);
    runGit(dir, ['push', '-q', '-u', 'origin', 'main']);

    runGit(dir, ['checkout', '-qb', branch]);

    const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith('GSTACK_')),
    );
    const env: NodeJS.ProcessEnv = {
      ...cleanEnv,
      PATH: path.join(ROOT, 'bin') + path.delimiter + (process.env.PATH ?? ''),
      GSTACK_STATE_ROOT: state,
      GSTACK_APPROVALS_MIRROR: '0',
      GSTACK_CAPY: '',
    };

    const run = (binName: string, args: string[], extraEnv: Record<string, string> = {}) =>
      spawnSync(BIN(binName), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } });

    const runViaPath = (cmd: string, args: string[], extraEnv: Record<string, string> = {}) =>
      spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } });

    const git = (...args: string[]) => runGit(dir, args);
    const head = () => git('rev-parse', 'HEAD').toLowerCase();
    const tree = () => git('rev-parse', 'HEAD^{tree}').toLowerCase();

    const commitFile = (rel: string, content: string, msg: string) => {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      git('add', rel);
      git('commit', '-qm', msg);
      return { head: head(), tree: tree() };
    };

    const logReview = (row: Record<string, unknown>, skill = 'review', startArgs: string[] = []) => {
      const start = run('gstack-review-log', ['--start', skill, ...startArgs]);
      expect(start.status, String(start.stderr)).toBe(0);
      const payload = {
        skill,
        timestamp: new Date().toISOString(),
        via: 'ship',
        ...(skill === 'review' ? { pass: 1, review_scope: 'frozen' } : {}),
        completed: true,
        converged: true,
        status: 'clean',
        issues_found: 0,
        critical: 0,
        informational: 0,
        findings: [],
        ...row,
      };
      const fin = run('gstack-review-log', [JSON.stringify(payload), '--finish', String(start.stdout).trim()]);
      expect(fin.status, String(fin.stderr)).toBe(0);
    };

    const seedDispatchedRound = (base = 'main', passId = 'p1') => {
      const out = mkTmp('cbc-seed-dispatch-');
      const mb = git('merge-base', base, 'HEAD').toLowerCase();
      const curHead = head();
      const curTree = tree();
      const realWorkdir = fs.realpathSync(dir);
      const treeLine = `${curTree} ${realWorkdir}`;
      const ledgerPath = path.join(out, 'review-ledger.jsonl');
      const mergedPath = path.join(out, 'merged.jsonl');
      const judgedPath = path.join(out, 'judged.jsonl');
      const res = recordDispatchedRound(dir, env, {
        out, passId, ledger: ledgerPath, merged: mergedPath,
        base, diffBase: mb, readerDiffBases: [mb], nextStep: 'full',
      });
      expect(res.ok, res.ok ? '' : String(res.gate.reason)).toBe(true);
      const briefsDir = path.join(out, 'briefs');
      const outFilesDir = path.join(out, 'out');
      fs.mkdirSync(briefsDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(outFilesDir, { recursive: true, mode: 0o700 });
      const briefPath = path.join(briefsDir, 'specialist-batched.prompt.md');
      const briefText = `# Seeded specialist-batched brief\ndiff_base=${mb}\ntree=${treeLine}\n`;
      fs.writeFileSync(briefPath, briefText, { mode: 0o600 });
      const briefSha = promptHash(briefText);
      fs.writeFileSync(mergedPath, '', { mode: 0o600 });
      fs.writeFileSync(judgedPath, '', { mode: 0o600 });
      appendEvent(ledgerPath, {
        event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', name: null,
        file: briefPath, sha256: briefSha, bytes: Buffer.byteLength(briefText),
        pass: passId, stage: 'specialists', workdir: realWorkdir, tree: treeLine, diff_base: mb, verdict: 1,
      });
      const sentRes = recordSent(ledgerPath, 'specialist-batched', briefText);
      expect(sentRes.ok).toBe(true);
      const outputPath = path.join(outFilesDir, 'specialist-batched.txt');
      const outputText = `REVIEWED_TREE: ${treeLine}\nNO FINDINGS\nVERDICT: 0\n`;
      fs.writeFileSync(outputPath, outputText, { mode: 0o600 });
      const col = collect(ledgerPath, 'specialist-batched', outputText, mergedPath, outputPath, undefined, checkReviewedTree(outputText, treeLine));
      expect(col.review).toBe(true);
      const j = recordJudgment(ledgerPath, [], [], judgedPath, mergedPath);
      expect(j.ok).toBe(true);
      expect(verify(ledgerPath).clean).toBe(true);
      fs.writeFileSync(path.join(out, 'pass-manifest.json'), JSON.stringify({
        version: 1, pass: passId, out, ledger: ledgerPath, merged: mergedPath, base, diff_base: mb,
        bound_head: curHead, bound_tree: curTree, next: 'full',
        readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', file: briefPath, sha256: briefSha, tree: treeLine, output: outputPath }],
      }, null, 2) + '\n', { mode: 0o600 });
      return { out, mb };
    };

    const completeDispatchedPass = (outDir: string) => {
      const mfPath = path.join(outDir, 'pass-manifest.json');
      let mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      const allActive = (mf.readers as Array<Record<string, any>>).filter(r => !r.quarantined);
      const hasNonVoice = allActive.some(r => r.stage !== 'voices' && r.role !== 'outside-voice' && r.role !== 'adversarial-native');
      const targetFilter = (r: Record<string, any>) =>
        !r.quarantined && (!hasNonVoice || (r.stage !== 'voices' && r.role !== 'outside-voice' && r.role !== 'adversarial-native'));
      const plannedStages = [...new Set(
        (mf.readers as Array<Record<string, any>>)
          .filter(r => targetFilter(r) && r.state === 'planned')
          .map(r => String(r.stage)),
      )];
      for (const stg of plannedStages) {
        const sr = run('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', stg]);
        expect(sr.status, String(sr.stderr)).toBe(0);
      }
      mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      const outFilesDir = path.join(outDir, 'out');
      fs.mkdirSync(outFilesDir, { recursive: true, mode: 0o700 });
      const mergedPath = String(mf.merged || path.join(outDir, 'merged.jsonl'));
      const judgedPath = path.join(outDir, 'judged.jsonl');
      if (!fs.existsSync(mergedPath)) fs.writeFileSync(mergedPath, '', { mode: 0o600 });
      fs.writeFileSync(judgedPath, '', { mode: 0o600 });
      for (const r of mf.readers as Array<Record<string, any>>) {
        if (!targetFilter(r)) continue;
        if (typeof r.prompt_file === 'string' && r.prompt_file.trim()) {
          const safeName = String(r.reader).replace(/[^a-zA-Z0-9._-]/g, '_');
          const outTxt = path.join(outFilesDir, `${safeName}.txt`);
          fs.writeFileSync(outTxt, `REVIEWED_TREE: ${String(r.tree)}\nNO FINDINGS\nVERDICT: 0\n`, { mode: 0o600 });
          r.state = 'collected';
          r.output = outTxt;
          continue;
        }
        const briefText = fs.readFileSync(String(r.file), 'utf8');
        const sentRes = recordSent(String(mf.ledger), String(r.reader), briefText);
        expect(sentRes.ok).toBe(true);
        const safeName = String(r.reader).replace(/[^a-zA-Z0-9._-]/g, '_');
        const outTxt = path.join(outFilesDir, `${safeName}.txt`);
        const outBody = `REVIEWED_TREE: ${String(r.tree)}\nNO FINDINGS\nVERDICT: 0\n`;
        fs.writeFileSync(outTxt, outBody, { mode: 0o600 });
        const col = collect(String(mf.ledger), String(r.reader), outBody, mergedPath, outTxt, undefined, checkReviewedTree(outBody, String(r.tree)));
        expect(col.review).toBe(true);
        r.state = 'collected';
        r.output = outTxt;
      }
      const j = recordJudgment(String(mf.ledger), [], [], judgedPath, mergedPath);
      expect(j.ok).toBe(true);
      fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2) + '\n', { mode: 0o600 });
      expect(verify(String(mf.ledger)).clean).toBe(true);
    };

    return { bare, dir, state, env, git, run, runViaPath, commitFile, logReview, seedDispatchedRound, completeDispatchedPass, head, tree };
  };

  return { mkTmp, makeFixture, cleanup };
}

export function countManifests(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) total += countManifests(full);
    else if (ent.name === 'pass-manifest.json') total++;
  }
  return total;
}

export function seedThreeCleanRounds(fx: ContinuityFixture, includeOutsideVoice = true) {
  fx.commitFile('src/auth.ts', 'export function verifyToken(tok: string): boolean {\n  return tok.length > 0;\n}\n', 'feat: initial token check');
  fx.logReview({
    pass: 1,
    status: 'issues_found',
    converged: true,
    issues_found: 1,
    critical: 1,
    findings: [
      { id: 'f1', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:missing-expiry-check', severity: 'CRITICAL', summary: 'missing-expiry-check', blocking: true, action: 'open' },
    ],
  });

  fx.commitFile('src/auth.ts', 'export function verifyToken(tok: string, exp: number): boolean {\n  return tok.length > 0 && exp > Date.now();\n}\n', 'fix: check token expiry');
  fx.logReview({
    pass: 2,
    status: 'issues_found',
    converged: true,
    issues_found: 1,
    critical: 0,
    findings: [
      { id: 'f1', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:missing-expiry-check', severity: 'CRITICAL', summary: 'missing-expiry-check', blocking: false, action: 'fixed' },
      { id: 'f2', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:missing-nonce-check', severity: 'HIGH', summary: 'missing-nonce-check', blocking: true, action: 'open' },
    ],
  });

  const finalRev = fx.commitFile(
    'src/auth.ts',
    'export function verifyToken(tok: string, exp: number, nonce: string): boolean {\n  return tok.length > 0 && exp > Date.now() && nonce.length >= 16;\n}\n',
    'fix: require nonce length',
  );
  fx.logReview({
    pass: 3, status: 'clean', converged: true, issues_found: 0, critical: 0,
    findings: [{ id: 'f2', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:missing-nonce-check', severity: 'HIGH', summary: 'missing-nonce-check', blocking: false, action: 'fixed' }],
  });
  fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');
  if (includeOutsideVoice) {
    fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
  }
  return finalRev;
}
