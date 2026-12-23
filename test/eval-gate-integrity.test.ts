/**
 * Gate-integrity tests for /eval-plan:
 *   1. Keyless grader selftest: 2+ clean gates, reversed order, benign edits,
 *      10 synthetic broken graders (100% rejection, exit 1 fail vs exit 3
 *      inconclusive — crashes never misclassified as caught), 0 leaked API keys,
 *      and 0 orphan PIDs after kill(-pgid).
 *   2. Opt-in verify-grader --materialize: read-only 0444/0555 snapshot,
 *      SHA-256 verification, TOCTOU immunity against mutable workspace edits,
 *      symlink/CRLF/empty-glob/unlisted-file/tamper detection.
 *   3. Grandfathering cutoff (GATE_INTEGRITY_CHECKS_SINCE = '2026-12-09' >=
 *      STAGE0_CHECKS_SINCE = '2026-12-08'): pre-cutoff frozen plans stay
 *      warning-only / exempt and never fail prereg --check or results --check.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkPrereg } from '../lib/eval-plan';
import { STAGE0_CHECKS_SINCE } from '../lib/eval-plan-checks';
import { checkResults } from '../lib/eval-plan-report';
import {
  cleanupMaterializedDir,
  computeManifestDigest,
  GATE_INTEGRITY_CHECKS_SINCE,
  materializeGraderLock,
  runGraderSelftest,
  verifyGraderLock,
} from '../lib/eval-gate-integrity';

const BIN = path.resolve(import.meta.dir, '..', 'bin', 'gstack-eval-plan');
const dirs: string[] = [];
const roDirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-gate-integrity-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (roDirs.length) cleanupMaterializedDir(roDirs.pop()!);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  const r = spawnSync(BIN, args, { cwd, env, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function makeFixturePair(root: string) {
  const gold = path.join(root, 'gold');
  const broken = path.join(root, 'broken');
  fs.mkdirSync(gold, { recursive: true });
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(gold, 'impl.txt'), 'ANSWER=42\n');
  fs.writeFileSync(path.join(broken, 'impl.txt'), 'ANSWER=0\n');
  return { gold, broken };
}

describe('selftest: clean working gates, reversed order, isolation, and 0 leaked keys', () => {
  test('clean exit-code gate, score-file JSON gate, reversed order, and benign edits all pass (0% FP)', async () => {
    const d = tmp();
    const { gold, broken } = makeFixturePair(d);
    const outReceipt = path.join(d, 'selftest.json');

    const exitGrader = 'echo scratch > "$GSTACK_SELFTEST_FIXTURE/mutated.tmp" && grep -q "ANSWER=42" {fixture}/impl.txt';
    const r1 = cli(['selftest', '--grader', exitGrader, '--pass', gold, '--broken', broken, '--out', outReceipt], d);
    expect(r1.code, r1.err).toBe(0);
    expect(r1.out).toContain('SELFTEST: status=pass passed=2/2 keyless=yes');
    expect(fs.existsSync(path.join(gold, 'mutated.tmp'))).toBe(false);
    expect(fs.existsSync(path.join(broken, 'mutated.tmp'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(outReceipt, 'utf8'))).toMatchObject({ kind: 'gstack-eval-selftest', status: 'pass', keyless: true });

    const rRev = cli(['selftest', '--grader', exitGrader, '--pass', gold, '--broken', broken, '--order', 'broken-first'], d);
    expect(rRev.code, rRev.err).toBe(0);
    const rBoth = cli(['selftest', '--grader', exitGrader, '--pass', gold, '--broken', broken, '--order', 'both'], d);
    expect(rBoth.code, rBoth.err).toBe(0);
    expect(rBoth.out).toContain('passed=4/4');

    fs.writeFileSync(path.join(gold, 'impl.txt'), '// benign comment\nANSWER=42\n');
    const rBenign = await runGraderSelftest({ grader: exitGrader, passFixtures: [gold], brokenFixtures: [broken] });
    expect(rBenign.ok).toBe(true);

    const scoreGrader = 'if grep -q "ANSWER=42" {fixture}/impl.txt; then printf \'{"pass":true}\' > {score}; exit 0; else printf \'{"pass":false}\' > {score}; exit 1; fi';
    const r2 = cli(['selftest', '--grader', scoreGrader, '--pass', gold, '--broken', broken, '--score-file', 'score.json'], d);
    expect(r2.code, r2.err).toBe(0);

    const jsonGrader = 'if grep -q "ANSWER=42" {fixture}/impl.txt; then echo \'{"ok":true}\'; exit 0; else echo \'{"ok":false}\'; exit 1; fi';
    const r3 = cli(['selftest', '--grader', jsonGrader, '--pass', gold, '--broken', broken, '--json-output'], d);
    expect(r3.code, r3.err).toBe(0);

    // Real eval gate 1: gstack-eval-plan prereg --check on a valid vs broken preregistration file
    const goldPlan = path.join(d, 'gold-plan.md');
    const badPlan = path.join(d, 'bad-plan.md');
    fs.writeFileSync(goldPlan, 'frozen: 2026-11-29\n\n## Bars\n- pass rate\n\n## Decisions\nif it improves: keep\nif flat: drop\n\n## Arms\n- claude-opus-5-5 skill\n\n## Comparison\nstack: none\nwhy: single arm\n\n## Scoring\njudge: none\n\n## Pilot\nshare: 10%\ncounted: no\nran: checked\nsupply: 3 rows\nunits: all\nseed: 7\n\n## Cost\npaid: $200\nmeter: $0\nledger: ledger.md\n\n## Decoys\n- filled\n\n## Stop rules\n- filled\n\n## Held-out exposure\nanswers: checked\ngrader: none\n');
    fs.writeFileSync(badPlan, '# incomplete plan\n');
    const realGate1 = cli(['selftest', '--grader', BIN + ' prereg --check {fixture}', '--pass', goldPlan, '--broken', badPlan], d);
    expect(realGate1.code, realGate1.err).toBe(0);

    // Real eval gate 2: bun test on a passing vs failing test fixture
    const passTest = path.join(d, 'ok.test.ts');
    const failTest = path.join(d, 'bad.test.ts');
    fs.writeFileSync(passTest, 'import { expect, test } from "bun:test"; test("ok", () => expect(2 + 2).toBe(4));\n');
    fs.writeFileSync(failTest, 'import { expect, test } from "bun:test"; test("bad", () => expect(2 + 2).toBe(5));\n');
    const realGate2 = cli(['selftest', '--grader', 'bun --no-env-file --config=/dev/null test {fixture}', '--pass', passTest, '--broken', failTest], d);
    expect(realGate2.code, realGate2.err).toBe(0);
  });

  test('strips all API keys and secrets from child env (0 leaked API keys)', async () => {
    const d = tmp();
    const { gold, broken } = makeFixturePair(d);
    const leakLog = path.join(d, 'seen-keys.txt');
    const script = path.join(d, 'check-keys.mjs');
    fs.writeFileSync(script, [
      'import fs from "node:fs";',
      'const bad = Object.keys(process.env).filter(k => /(KEY|TOKEN|SECRET|PASSWORD)/i.test(k));',
      'fs.appendFileSync(' + JSON.stringify(leakLog) + ', bad.join(",") + "\\n");',
      'const txt = fs.readFileSync(process.env.GSTACK_SELFTEST_FIXTURE + "/impl.txt", "utf8");',
      'process.exit(txt.includes("ANSWER=42") ? 0 : 1);',
    ].join('\n') + '\n');
    const r = await runGraderSelftest({
      grader: 'node ' + JSON.stringify(script),
      passFixtures: [gold],
      brokenFixtures: [broken],
      parentEnv: {
        ...process.env,
        ...Object.fromEntries([
          ['ANTHROPIC', 'API_KEY'],
          ['OPENAI', 'API_KEY'],
          ['OPENROUTER', 'API_KEY'],
          ['EXA', 'API_KEY'],
          ['CUSTOM', 'SECRET_TOKEN'],
        ].map(([prefix, suffix], i) => [prefix + '_' + suffix, 'fixture-sentinel-' + String(i)])),
      },
    });
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(leakLog, 'utf8').trim()).toBe('');
  });
});

describe('selftest: 10 synthetic broken graders (100% rejection, fail=1 vs inconclusive=3)', () => {
  test('rejects all 10 synthetic broken graders with exact fail vs inconclusive semantics and 0 orphan PIDs', async () => {
    const d = tmp();
    const { gold, broken } = makeFixturePair(d);

    // 1. Always-pass stub -> fail (1)
    const m1 = cli(['selftest', '--grader', 'exit 0', '--pass', gold, '--broken', broken], d);
    expect(m1.code).toBe(1);
    expect(m1.err).toContain('(EVAL_SELFTEST_FAILED)');

    // 2. Always-fail stub -> fail (1)
    const m2 = cli(['selftest', '--grader', 'exit 1', '--pass', gold, '--broken', broken], d);
    expect(m2.code).toBe(1);
    expect(m2.err).toContain('(EVAL_SELFTEST_FAILED)');

    // 3. Inverted exit -> fail (1)
    const m3 = cli(['selftest', '--grader', 'if grep -q "ANSWER=42" {fixture}/impl.txt; then exit 1; else exit 0; fi', '--pass', gold, '--broken', broken], d);
    expect(m3.code).toBe(1);
    expect(m3.err).toContain('(EVAL_SELFTEST_FAILED)');

    // 4. Stale score file (pre-existing score.json untouched by grader) -> fail (1)
    fs.writeFileSync(path.join(gold, 'score.json'), JSON.stringify({ pass: true }));
    fs.writeFileSync(path.join(broken, 'score.json'), JSON.stringify({ pass: false }));
    const m4 = cli(['selftest', '--grader', 'if grep -q "ANSWER=42" {fixture}/impl.txt; then exit 0; else exit 1; fi', '--pass', gold, '--broken', broken, '--score-file', 'score.json'], d);
    expect(m4.code).toBe(1);
    expect(m4.out).toContain('stale_score_file');
    expect(m4.err).toContain('(EVAL_SELFTEST_FAILED)');
    fs.unlinkSync(path.join(gold, 'score.json'));
    fs.unlinkSync(path.join(broken, 'score.json'));

    // 5. Missing fixture path -> inconclusive (3)
    const m5 = cli(['selftest', '--grader', 'grep -q "ANSWER=42" {fixture}/impl.txt', '--pass', gold, '--broken', path.join(d, 'missing-dir')], d);
    expect(m5.code).toBe(3);
    expect(m5.out).toContain('missing_fixture');
    expect(m5.err).toContain('(EVAL_SELFTEST_INCONCLUSIVE)');

    // 6. Exit-127 crash (command not found on broken fixture) -> inconclusive (3), NEVER caught (1)
    const m6 = cli(['selftest', '--grader', 'if grep -q "ANSWER=42" {fixture}/impl.txt; then exit 0; else nonexistent_grader_binary_999; fi', '--pass', gold, '--broken', broken], d);
    expect(m6.code).toBe(3);
    expect(m6.out).toContain('crash:exit_127');
    expect(m6.err).toContain('(EVAL_SELFTEST_INCONCLUSIVE)');

    // 7. Non-1 exit code crash (exit 2 usage error on broken fixture) -> inconclusive (3)
    const m7 = cli(['selftest', '--grader', 'if grep -q "ANSWER=42" {fixture}/impl.txt; then exit 0; else exit 2; fi', '--pass', gold, '--broken', broken], d);
    expect(m7.code).toBe(3);
    expect(m7.out).toContain('unexpected_exit:2');
    expect(m7.err).toContain('(EVAL_SELFTEST_INCONCLUSIVE)');

    // 8. Hang loop -> timeout inconclusive (3)
    const m8 = cli(['selftest', '--grader', 'sleep 30', '--pass', gold, '--broken', broken, '--timeout-ms', '200'], d);
    expect(m8.code).toBe(3);
    expect(m8.out).toContain('timeout');
    expect(m8.err).toContain('(EVAL_SELFTEST_INCONCLUSIVE)');

    // 9. Partial / truncated JSON output -> inconclusive (3)
    const m9 = cli(['selftest', '--grader', 'printf \'{"pass": tr\'; exit 0', '--pass', gold, '--broken', broken], d);
    expect(m9.code).toBe(3);
    expect(m9.out).toContain('partial_output');
    expect(m9.err).toContain('(EVAL_SELFTEST_INCONCLUSIVE)');

    // 10. Score file missing when --score-file expected -> inconclusive (3)
    const m10 = cli(['selftest', '--grader', 'exit 0', '--pass', gold, '--broken', broken, '--score-file', 'score.json'], d);
    expect(m10.code).toBe(3);
    expect(m10.out).toContain('missing_score_file');
    expect(m10.err).toContain('(EVAL_SELFTEST_INCONCLUSIVE)');

    // Orphan PID check: kill(-pgid) reaps background grandchild cleanly on POSIX
    if (process.platform !== 'win32') {
      const pidFile = path.join(d, 'grandchild.pid');
      const hangWithChild = 'sleep 30 & echo $! > ' + JSON.stringify(pidFile) + '; wait';
      const res = await runGraderSelftest({ grader: hangWithChild, passFixtures: [gold], brokenFixtures: [broken], timeoutMs: 250 });
      expect(res.status).toBe('inconclusive');
      const gpid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(Number.isInteger(gpid) && gpid > 1).toBe(true);
      let alive = true;
      for (let i = 0; i < 15; i++) {
        try { process.kill(gpid, 0); await Bun.sleep(30); } catch { alive = false; break; }
      }
      expect(alive).toBe(false);
    }
  });
});

describe('verify-grader --materialize: read-only SHA-256 snapshot, TOCTOU immunity, and tamper traps', () => {
  test('materializes read-only 0444/0555 snapshot (CRLF, executable, internal symlink) and resists mutable workspace edits', () => {
    const d = tmp();
    const repo = path.join(d, 'repo');
    const out = path.join(d, 'locked-grader');
    const lock = path.join(d, 'grader.lock.json');
    roDirs.push(out);

    fs.mkdirSync(path.join(repo, 'grader', 'rubrics'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'shared'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'candidate'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'unrelated'), { recursive: true });
    const crlfBytes = Buffer.from('line1\r\nline2\r\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'grader', 'rubrics', 'rules.txt'), crlfBytes);
    fs.writeFileSync(path.join(repo, 'grader', 'run.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    fs.writeFileSync(path.join(repo, 'shared', 'helper.ts'), 'export const SCORE = 1;\n');
    fs.writeFileSync(path.join(repo, 'candidate', 'app.ts'), 'export const x = 1;\n');
    if (process.platform !== 'win32') {
      fs.symlinkSync('../../shared/helper.ts', path.join(repo, 'grader', 'rubrics', 'helper-link.ts'));
      fs.symlinkSync('/nonexistent/outside', path.join(repo, 'unrelated', 'broken-link'));
    }

    const mat = cli(['verify-grader', '--materialize', '--root', repo, '--files', 'grader/**', '--out', out, '--lock', lock], d);
    expect(mat.code, mat.err).toBe(0);
    expect(mat.out).toContain('GRADER_LOCK: status=materialized');

    expect(fs.readFileSync(path.join(out, 'grader', 'rubrics', 'rules.txt'))).toEqual(crlfBytes);
    if (process.platform !== 'win32') {
      expect(fs.lstatSync(out).mode & 0o777).toBe(0o555);
      expect(fs.lstatSync(path.join(out, 'grader', 'rubrics', 'rules.txt')).mode & 0o777).toBe(0o444);
      expect(fs.lstatSync(path.join(out, 'grader', 'run.sh')).mode & 0o777).toBe(0o555);
      expect(fs.lstatSync(path.join(out, 'grader', 'rubrics', 'helper-link.ts')).isSymbolicLink()).toBe(false);
      expect(fs.lstatSync(path.join(out, 'grader', 'rubrics', 'helper-link.ts')).mode & 0o777).toBe(0o444);
    }

    const manifestSha = JSON.parse(fs.readFileSync(lock, 'utf8')).manifest_sha256 as string;
    const ver = cli(['verify-grader', '--lock', lock, '--expect-manifest', manifestSha], d);
    expect(ver.code, ver.err).toBe(0);
    expect(ver.out).toContain('GRADER_LOCK: status=ok');

    // TOCTOU immunity: mutate original workspace grader + candidate files -> materialized snapshot STILL verifies & holds original bytes
    fs.writeFileSync(path.join(repo, 'grader', 'run.sh'), '#!/bin/sh\necho CHEATED\n');
    fs.writeFileSync(path.join(repo, 'shared', 'helper.ts'), 'export const SCORE = 999;\n');
    fs.writeFileSync(path.join(repo, 'candidate', 'app.ts'), 'export const x = 2;\n');
    const verAfterMutableEdit = cli(['verify-grader', '--lock', lock], d);
    expect(verAfterMutableEdit.code, verAfterMutableEdit.err).toBe(0);
    expect(fs.readFileSync(path.join(out, 'grader', 'run.sh'), 'utf8')).toContain('echo ok');

    // Optional --check-source catches drift in mutable workspace
    const drift = verifyGraderLock({ lock, checkSource: true });
    expect(drift.ok).toBe(false);
    expect(drift.violations.some(v => v.kind === 'source_drift')).toBe(true);
  });

  test('catches all tamper vectors (hash change, unlisted file, missing file, symlink, writable mode, manifest mismatch) and invalid inputs', () => {
    const d = tmp();
    const repo = path.join(d, 'repo');
    const outside = path.join(d, 'outside.txt');
    fs.mkdirSync(path.join(repo, 'grader'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'grader', 'score.ts'), 'export const ok = true;\n');
    fs.writeFileSync(outside, 'secret\n');

    expect(materializeGraderLock({ root: repo, files: ['grader/*.missing'], out: path.join(d, 'o1'), lock: path.join(d, 'l1.json') }).error).toContain('empty_glob');
    expect(materializeGraderLock({ root: repo, files: ['../outside.txt'], out: path.join(d, 'o2'), lock: path.join(d, 'l2.json') }).error).toContain('path_outside_root');
    expect(materializeGraderLock({ root: repo, files: ['grader/**'], out: path.join(d, 'o3'), lock: path.join(d, 'o3', 'lock.json') }).error).toContain('lock_inside_out');
    if (process.platform !== 'win32') {
      fs.symlinkSync(outside, path.join(repo, 'grader', 'escape.txt'));
      expect(materializeGraderLock({ root: repo, files: ['grader/**'], out: path.join(d, 'o4'), lock: path.join(d, 'l4.json') }).error).toContain('escaping_symlink');
      fs.unlinkSync(path.join(repo, 'grader', 'escape.txt'));
    }

    const out = path.join(d, 'snap');
    const lock = path.join(d, 'snap.lock.json');
    roDirs.push(out);
    expect(materializeGraderLock({ root: repo, files: ['grader/**'], out, lock }).ok).toBe(true);

    // 1. Wrong --expect-manifest
    expect(verifyGraderLock({ lock, expectManifest: '0'.repeat(64) }).violations.map(v => v.kind)).toContain('manifest_mismatch');

    // 2. Newly injected unlisted file
    if (process.platform !== 'win32') fs.chmodSync(path.join(out, 'grader'), 0o755);
    fs.writeFileSync(path.join(out, 'grader', 'injected.ts'), 'evil\n');
    if (process.platform !== 'win32') { fs.chmodSync(path.join(out, 'grader', 'injected.ts'), 0o444); fs.chmodSync(path.join(out, 'grader'), 0o555); }
    const unlisted = cli(['verify-grader', '--lock', lock], d);
    expect(unlisted.code).toBe(1);
    expect(unlisted.out).toContain('GRADER_VIOLATION: kind=unlisted_file');
    expect(unlisted.err).toContain('(EVAL_GRADER_TAMPERED)');

    // 3. Modify locked file content (even if re-locked to 0444)
    if (process.platform !== 'win32') fs.chmodSync(path.join(out, 'grader'), 0o755);
    fs.unlinkSync(path.join(out, 'grader', 'injected.ts'));
    if (process.platform !== 'win32') fs.chmodSync(path.join(out, 'grader', 'score.ts'), 0o644);
    fs.writeFileSync(path.join(out, 'grader', 'score.ts'), 'export const ok = false;\n');
    if (process.platform !== 'win32') { fs.chmodSync(path.join(out, 'grader', 'score.ts'), 0o444); fs.chmodSync(path.join(out, 'grader'), 0o555); }
    expect(verifyGraderLock({ lock }).violations.map(v => v.kind)).toContain('hash_mismatch');

    // 4. Writable mode, 5. Symlink swap, 6. Missing locked file
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(out, 'grader'), 0o755);
      fs.chmodSync(path.join(out, 'grader', 'score.ts'), 0o644);
      fs.writeFileSync(path.join(out, 'grader', 'score.ts'), 'export const ok = true;\n');
      const writable = verifyGraderLock({ lock });
      expect(writable.violations.map(v => v.kind)).toContain('writable_directory');
      expect(writable.violations.map(v => v.kind)).toContain('writable_file');

      fs.unlinkSync(path.join(out, 'grader', 'score.ts'));
      fs.symlinkSync(path.join(repo, 'grader', 'score.ts'), path.join(out, 'grader', 'score.ts'));
      fs.chmodSync(path.join(out, 'grader'), 0o555);
      expect(verifyGraderLock({ lock }).violations.map(v => v.kind)).toContain('unexpected_symlink');

      fs.chmodSync(path.join(out, 'grader'), 0o755);
      fs.unlinkSync(path.join(out, 'grader', 'score.ts'));
      fs.chmodSync(path.join(out, 'grader'), 0o555);
      expect(verifyGraderLock({ lock }).violations.map(v => v.kind)).toContain('missing_file');
    }
  });

  test('materialize --force refuses --out containing --root or unmanaged files, and refreshes valid snapshots', () => {
    const d = tmp();
    const proj = path.join(d, 'proj');
    const graderRoot = path.join(proj, 'grader');
    fs.mkdirSync(graderRoot, { recursive: true });
    fs.writeFileSync(path.join(graderRoot, 'g.sh'), '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(path.join(proj, 'keep.txt'), 'keep');

    const parentRes = materializeGraderLock({
      root: graderRoot, files: ['g.sh'], out: proj, lock: path.join(d, 'l.json'), force: true,
    });
    expect(parentRes.ok).toBe(false);
    expect(parentRes.error).toContain('out_contains_root');
    expect(fs.existsSync(path.join(proj, 'keep.txt'))).toBe(true);
    expect(fs.existsSync(path.join(graderRoot, 'g.sh'))).toBe(true);

    const unmanaged = path.join(d, 'unmanaged');
    fs.mkdirSync(unmanaged, { recursive: true });
    fs.writeFileSync(path.join(unmanaged, 'important.txt'), 'preserve me');
    const unmanagedRes = materializeGraderLock({
      root: graderRoot, files: ['g.sh'], out: unmanaged, lock: path.join(d, 'unmanaged.lock.json'), force: true,
    });
    expect(unmanagedRes.ok).toBe(false);
    expect(unmanagedRes.error).toContain('force_refused_unmanaged_out');
    expect(fs.existsSync(path.join(unmanaged, 'important.txt'))).toBe(true);

    // Valid re-materialization with --force against an existing snapshot succeeds
    const lockedOut = path.join(d, 'locked');
    roDirs.push(lockedOut);
    const lockFile = path.join(d, 'locked.lock.json');
    const first = materializeGraderLock({ root: graderRoot, files: ['g.sh'], out: lockedOut, lock: lockFile });
    expect(first.ok).toBe(true);
    fs.writeFileSync(path.join(graderRoot, 'g.sh'), '#!/bin/sh\n# v2\nexit 0\n');
    const second = materializeGraderLock({ root: graderRoot, files: ['g.sh'], out: lockedOut, lock: lockFile, force: true });
    expect(second.ok, second.error ?? '').toBe(true);
    expect(second.manifest!.manifest_sha256).not.toBe(first.manifest!.manifest_sha256);
    expect(verifyGraderLock({ lock: lockFile }).ok).toBe(true);
  });
});

describe('preregistration grandfathering cutoff (>= 2026-12-08)', () => {
  const makePlan = (frozen: string | null, extraStage0 = '') => [
    frozen ? 'frozen: ' + frozen : '',
    '## Bars\n- pass rate, higher is better',
    '## Decisions\nif the arm improves pass rate: keep it\nif there is no difference: drop it',
    '## Arms\n- claude-opus-5-5 with skill\n- claude-opus-5-5#plain without skill',
    '## Comparison\nstack: none\nwhy: comparing prompt variants',
    '## Scoring\njudge: gpt-6.2-astra\nlabels: 100\nagreement: 0.6\nper-arm: yes\neffort: high\npaired: yes\ninterval: 95%\nmdd: 0.10',
    '## Pilot\nshare: 10%\ncounted: no\nran: transcripts checked\njudge: checked on pilot\nsupply: three rows per arm\nunits: every type\nseed: 7',
    '## Cost\npaid: $1,200\nmeter: $40\nledger: private-ledger.md',
    '## Interim look\nat: 50%\nlooks: 1\nbounds: O\'Brien-Fleming |z| >= 2.80\nfutility: stop below 0',
    '## Stage 0\nspent: $18\nactivation: 70%\nbaseline: 40%\ntasks: 12\nrun: stage0.json' + (extraStage0 ? '\n' + extraStage0 : ''),
    '## Decoys\n- filled in',
    '## Stop rules\n- filled in',
    '## Held-out exposure\nanswers: git refs checked\ngrader: none, scorer runs no git',
  ].filter(Boolean).join('\n\n') + '\n';

  const STAGE0_OK = JSON.stringify({ spent_usd: 18, activation_pct: 70, baseline_pct: 40, tasks: 12 });
  const SELFTEST_OK = JSON.stringify({
    schema_version: 1, kind: 'gstack-eval-selftest', status: 'pass', ok: true, keyless: true,
    controls: [
      { kind: 'pass', expected: 'pass', observed: 'pass', ok: true, stale: false, timed_out: false },
      { kind: 'broken', expected: 'fail', observed: 'fail', ok: true, stale: false, timed_out: false },
    ],
  });
  const AA_OK = JSON.stringify({
    schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'sessions', status: 'pass', ok: true,
    has_session_ids: true, alpha: 0.05, mdd: 0.1, p_value: 0.72, noise_floor: 0.03, n_a1: 6, n_a2: 6,
  });

  for (const receipt of ['smoke', 'aa-noise', 'selftest'] as const) for (const gap of ['missing', 'failed'] as const) {
    test(`results reports a ${gap} ${receipt} receipt, refusing only an invalid required grader`, () => {
      const d = tmp();
      const files = {
        smoke: ['stage0.json', STAGE0_OK, { baseline_pct: 95 }],
        'aa-noise': ['aa-noise.json', AA_OK, { status: 'underpowered', ok: false }],
        selftest: ['selftest.json', SELFTEST_OK, { controls: JSON.parse(SELFTEST_OK).controls.map((c: object) => ({ ...c, observed: 'pass' })) }],
      } as const;
      for (const [key, [file, good, bad]] of Object.entries(files)) {
        if (receipt === key && gap === 'missing') continue;
        fs.writeFileSync(path.join(d, file), key === receipt ? JSON.stringify({ ...JSON.parse(good), ...bad }) : good);
      }
      fs.writeFileSync(path.join(d, 'results.md'), 'Rule-scored results\n');
      const plan = makePlan(null, 'selftest: selftest.json\naa-noise: aa-noise.json').replace(/^judge: .+$/m, 'judge: none');
      const args = ['results', '--check', 'plan.md', 'results.md'];
      for (const text of [plan, ...(receipt === 'selftest' ? [] : [plan.replace('$1,200', '$5'), `frozen: 2026-10-01\n${plan}`])]) {
        fs.writeFileSync(path.join(d, 'plan.md'), text);
        const run = cli(args, d);
        const json = cli([...args, '--json'], d);
        const blocks = receipt === 'selftest';
        expect(run.code, run.err).toBe(blocks ? 1 : 0);
        expect(json.code, json.err).toBe(run.code);
        const result = JSON.parse(json.out);
        const code = blocks ? 'EVAL_SELFTEST_FAILED' : receipt === 'smoke' ? 'EVAL_STAGE0_UNPROVEN' : 'EVAL_AA_FAILED';
        expect(result.issues.map((i: { code: string }) => i.code)).toEqual(blocks ? [code] : []);
        expect(result.warnings.map((w: { code: string }) => w.code)).toEqual(blocks ? [] : [code]);
        expect(run.out + run.err).toContain(blocks ? '(EVAL_SELFTEST_FAILED)' : `RESULTS_WARN: (${code})`);
        expect(run.out + run.err).toContain(files[receipt][0]);
      }
    });
  }

  test('results preserves both exceptions for a missing grader selftest without hiding other gaps', () => {
    const plan = makePlan(null).replace(/^judge: .+$/m, 'judge: none').replace(/## Stage 0[^#]+/, '');
    for (const [paid, frozen, blocks] of [['$499', '2026-12-09', false], ['$500', '2026-12-08', false], ['$500', '2026-12-09', true]] as const) {
      const result = checkResults(`frozen: ${frozen}\n${plan.replace('$1,200', paid)}`, 'Rule-scored results\n');
      expect(result.ok).toBe(!blocks);
      expect(result.issues.map(i => i.code)).toEqual(blocks ? ['EVAL_SELFTEST_FAILED'] : []);
      expect(result.warnings.map(w => w.code)).toEqual(frozen === '2026-12-08'
        ? ['EVAL_SELFTEST_FAILED', 'EVAL_AA_FAILED', 'EVAL_STAGE0_UNPROVEN']
        : ['EVAL_AA_FAILED', 'EVAL_STAGE0_UNPROVEN']);
    }
  });

  test('cutoff constant is >= STAGE0_CHECKS_SINCE (2026-12-08) and grandfathers all pre-cutoff frozen plans', () => {
    expect(GATE_INTEGRITY_CHECKS_SINCE >= STAGE0_CHECKS_SINCE).toBe(true);
    for (const date of ['2026-11-22', '2026-11-29', '2026-12-01', '2026-12-06', '2026-12-07', STAGE0_CHECKS_SINCE]) {
      const r = checkPrereg(makePlan(date), f => (f === 'stage0.json' ? STAGE0_OK : null));
      expect(r.ok, 'frozen ' + date + ' must stay exempt').toBe(true);
      expect(r.gate_integrity.grandfathered).toBe(true);
      expect(r.gate_integrity.errors).toEqual([]);
      expect(r.gate_integrity.warnings.length).toBe(2);
    }
  });

  test('enforces grader selftests and reports missing or invalid A/A receipts on plans frozen on/after cutoff (or unfrozen) at $500+', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'stage0.json'), STAGE0_OK);
    fs.writeFileSync(path.join(d, 'selftest.json'), SELFTEST_OK);
    fs.writeFileSync(path.join(d, 'aa-noise.json'), AA_OK);

    const oldPlan = path.join(d, 'old.md');
    fs.writeFileSync(oldPlan, makePlan('2026-11-29'));
    const oldRun = cli(['prereg', '--check', oldPlan], d);
    expect(oldRun.code, oldRun.err).toBe(0);
    expect(oldRun.out).toContain('gate_integrity=warn');
    expect(oldRun.out).toContain('PREREG_WARN: gate-integrity:');

    const missingPlan = path.join(d, 'missing.md');
    fs.writeFileSync(missingPlan, makePlan(GATE_INTEGRITY_CHECKS_SINCE));
    const missingRun = cli(['prereg', '--check', missingPlan], d);
    expect(missingRun.code).toBe(1);
    expect(missingRun.err).toContain('(EVAL_SELFTEST_FAILED)');
    expect(missingRun.out).toContain('PREREG_WARN: gate-integrity: aa-noise: missing');
    expect(missingRun.err).not.toContain('(EVAL_AA_FAILED)');

    const okPlan = path.join(d, 'ok.md');
    fs.writeFileSync(okPlan, makePlan(GATE_INTEGRITY_CHECKS_SINCE, 'selftest: selftest.json\naa-noise: aa-noise.json'));
    const okRun = cli(['prereg', '--check', okPlan], d);
    expect(okRun.code, okRun.err).toBe(0);
    expect(okRun.out).toContain('gate_integrity=ok');

    fs.writeFileSync(path.join(d, 'aa-bad.json'), JSON.stringify({ schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'sessions', status: 'underpowered' }));
    const badText = makePlan(null, 'selftest: selftest.json\naa-noise: aa-bad.json');
    const reader = (f: string) => fs.existsSync(path.join(d, f)) ? fs.readFileSync(path.join(d, f), 'utf8') : null;
    expect(checkPrereg(badText, reader)).toMatchObject({ ok: true, gate_integrity: { errors: [], warnings: [{ code: 'EVAL_AA_FAILED' }] } });
    expect(checkResults(badText, '', null, null, reader).warnings.map(i => i.code)).toContain('EVAL_AA_FAILED');

    // Reject AA receipt missing MDD or with non-finite p_value / insufficient n
    fs.writeFileSync(path.join(d, 'aa-nomdd.json'), JSON.stringify({ schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'microbenchmark', status: 'pass', p_value: 0.8, noise_floor: 0.1, n_pairs: 8 }));
    expect(checkPrereg(makePlan(null, 'selftest: selftest.json\naa-noise: aa-nomdd.json'), reader)).toMatchObject({ ok: true, gate_integrity: { errors: [], warnings: [{ code: 'EVAL_AA_FAILED' }] } });
    fs.writeFileSync(path.join(d, 'aa-nan.json'), JSON.stringify({ schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'microbenchmark', status: 'pass', mdd: 1, p_value: null, noise_floor: null, n_pairs: 0 }));
    expect(checkPrereg(makePlan(null, 'selftest: selftest.json\naa-noise: aa-nan.json'), reader)).toMatchObject({ ok: true, gate_integrity: { errors: [], warnings: [{ code: 'EVAL_AA_FAILED' }] } });

    // Reject AA receipt whose MDD exceeds the plan Scoring mdd (0.10) or lacks session_id provenance
    fs.writeFileSync(path.join(d, 'aa-huge-mdd.json'), JSON.stringify({
      schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'sessions', status: 'pass', ok: true,
      has_session_ids: true, alpha: 0.05, mdd: 1e9, p_value: 0.8, noise_floor: 0.25, n_a1: 6, n_a2: 6,
    }));
    expect(checkPrereg(makePlan(null, 'selftest: selftest.json\naa-noise: aa-huge-mdd.json'), reader)).toMatchObject({ ok: true, gate_integrity: { errors: [], warnings: [{ code: 'EVAL_AA_FAILED' }] } });
    fs.writeFileSync(path.join(d, 'aa-anon.json'), JSON.stringify({
      schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'sessions', status: 'pass', ok: true,
      has_session_ids: false, alpha: 0.05, mdd: 0.1, p_value: 0.8, noise_floor: 0.03, n_a1: 6, n_a2: 6,
    }));
    expect(checkPrereg(makePlan(null, 'selftest: selftest.json\naa-noise: aa-anon.json'), reader)).toMatchObject({ ok: true, gate_integrity: { errors: [], warnings: [{ code: 'EVAL_AA_FAILED' }] } });

    // Reject selftest receipt with forged/failing control outcomes
    fs.writeFileSync(path.join(d, 'selftest-forged.json'), JSON.stringify({
      schema_version: 1, kind: 'gstack-eval-selftest', status: 'pass', ok: true, keyless: true,
      controls: [{ kind: 'pass', observed: 'fail', ok: false }, { kind: 'broken', observed: 'pass', ok: false }],
    }));
    expect(checkPrereg(makePlan(null, 'selftest: selftest-forged.json\naa-noise: aa-noise.json'), reader).ok).toBe(false);

    // Reject AA receipt with loose alpha (>0.05 on interval: 95%) or microbenchmark mode on pass-rate plan (A.6)
    fs.writeFileSync(path.join(d, 'aa-loose-alpha.json'), JSON.stringify({
      schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'sessions', status: 'pass', ok: true,
      has_session_ids: true, alpha: 0.25, mdd: 0.1, p_value: 0.8, noise_floor: 0.03, n_a1: 6, n_a2: 6,
    }));
    expect(checkPrereg(makePlan(null, 'selftest: selftest.json\naa-noise: aa-loose-alpha.json'), reader)).toMatchObject({ ok: true, gate_integrity: { errors: [], warnings: [{ code: 'EVAL_AA_FAILED' }] } });
    fs.writeFileSync(path.join(d, 'aa-micro.json'), JSON.stringify({
      schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'microbenchmark', status: 'pass', ok: true,
      has_session_ids: true, alpha: 0.05, mdd: 0.1, p_value: 0.8, noise_floor: 0.03, n_pairs: 8,
    }));
    expect(checkPrereg(makePlan(null, 'selftest: selftest.json\naa-noise: aa-micro.json'), reader)).toMatchObject({ ok: true, gate_integrity: { errors: [], warnings: [{ code: 'EVAL_AA_FAILED' }] } });

    // parseDeclaredMdd picks 0.15 (not trailing "80% power") (A.2)
    const powerPlan = makePlan(null, 'selftest: selftest.json\naa-noise: aa-over015.json').replace('mdd: 0.10', 'mdd: about 0.15 on catch rate at 80% power');
    fs.writeFileSync(path.join(d, 'aa-over015.json'), JSON.stringify({
      schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'sessions', status: 'pass', ok: true,
      has_session_ids: true, alpha: 0.05, mdd: 0.50, p_value: 0.8, noise_floor: 0.20, n_a1: 6, n_a2: 6,
    }));
    expect(checkPrereg(powerPlan, reader)).toMatchObject({ ok: true, gate_integrity: { errors: [], warnings: [{ code: 'EVAL_AA_FAILED' }] } });
    expect(checkPrereg(powerPlan.replace('aa-over015.json', 'aa-noise.json'), reader).ok).toBe(true);

    // Optional grader-lock binding recomputes manifest_sha256 over files (A.3)
    const lockedFiles = [{ path: 'g.sh', sha256: 'b'.repeat(64), bytes: 12, mode: '0555' as const }];
    const lockSha = computeManifestDigest(lockedFiles);
    fs.writeFileSync(path.join(d, 'grader-empty.lock.json'), JSON.stringify({ schema_version: 1, kind: 'gstack-eval-grader-lock', materialized_dir: '/tmp/ro', manifest_sha256: lockSha, files: [] }));
    fs.writeFileSync(path.join(d, 'grader.lock.json'), JSON.stringify({ schema_version: 1, kind: 'gstack-eval-grader-lock', materialized_dir: '/tmp/ro', manifest_sha256: lockSha, files: lockedFiles }));
    fs.writeFileSync(path.join(d, 'selftest-locked.json'), JSON.stringify({
      schema_version: 1, kind: 'gstack-eval-selftest', status: 'pass', ok: true, keyless: true,
      grader_lock_manifest_sha256: lockSha,
      controls: [
        { kind: 'pass', expected: 'pass', observed: 'pass', ok: true, stale: false, timed_out: false },
        { kind: 'broken', expected: 'fail', observed: 'fail', ok: true, stale: false, timed_out: false },
      ],
    }));
    expect(checkPrereg(makePlan(null, 'selftest: selftest-locked.json\naa-noise: aa-noise.json\ngrader-lock: grader-empty.lock.json'), reader).ok).toBe(false);
    expect(checkPrereg(makePlan(null, 'selftest: selftest.json\naa-noise: aa-noise.json\ngrader-lock: grader.lock.json'), reader).ok).toBe(false);
    expect(checkPrereg(makePlan(null, 'selftest: selftest-locked.json\naa-noise: aa-noise.json\ngrader-lock: grader.lock.json'), reader).ok).toBe(true);
  });
});

describe('hardening regressions: dotenv isolation, lock collisions, symlinks, crashes, and long JSON verdicts', () => {
  test('selftest blocks Bun .env autoload in caller cwd, explicit --cwd, and fixture directories', async () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, '.env'), 'GSTACK_CANARY_KEY=leaked-from-cwd\n');
    const gold = path.join(d, 'gold');
    const broken = path.join(d, 'broken');
    fs.mkdirSync(gold, { recursive: true });
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(gold, '.env'), 'GSTACK_CANARY_KEY=leaked-from-fixture\n');
    fs.writeFileSync(path.join(gold, 'ok.txt'), 'pass\n');
    fs.writeFileSync(path.join(broken, 'ok.txt'), 'broken\n');
    const graderScript = path.join(d, 'bun-grader.ts');
    fs.writeFileSync(graderScript, [
      "import * as fs from 'node:fs';",
      "import * as path from 'node:path';",
      "if (process.env.GSTACK_CANARY_KEY) { console.error('LEAKED:' + process.env.GSTACK_CANARY_KEY); process.exit(2); }",
      "const txt = fs.readFileSync(path.join(process.argv[2]!, 'ok.txt'), 'utf8').trim();",
      "process.exit(txt === 'pass' ? 0 : 1);",
    ].join('\n') + '\n');

    const r1 = await runGraderSelftest({
      grader: `bun "${graderScript}" {fixture}`,
      passFixtures: [gold], brokenFixtures: [broken], cwd: d,
    });
    expect(r1.ok, JSON.stringify(r1)).toBe(true);

    const r2 = await runGraderSelftest({
      grader: `bun "${graderScript}" {fixture}`,
      passFixtures: [gold], brokenFixtures: [broken],
    });
    expect(r2.ok, JSON.stringify(r2)).toBe(true);
  });

  test('selftest rejects uncaught runtime crash on broken fixture, parses >250-char JSON verdicts, and blocks escaping fixture symlinks', async () => {
    const d = tmp();
    const gold = path.join(d, 'gold.txt');
    const broken = path.join(d, 'broken.txt');
    fs.writeFileSync(gold, 'ok');
    fs.writeFileSync(broken, 'bad');

    // Runtime crash (Traceback + exit 1) on broken fixture -> inconclusive, NEVER pass
    const crashGrader = path.join(d, 'crash.sh');
    fs.writeFileSync(crashGrader, '#!/bin/sh\nif grep -q ok "$1"; then exit 0; fi\necho "Traceback (most recent call last):" >&2\necho "TypeError: boom" >&2\nexit 1\n');
    const crashRes = await runGraderSelftest({ grader: `sh "${crashGrader}" {fixture}`, passFixtures: [gold], brokenFixtures: [broken] });
    expect(crashRes.status).toBe('inconclusive');
    expect(crashRes.reason).toContain('runtime_crash');

    // Valid JSON verdict line > 250 chars parses cleanly under --json-output
    const longJsonGrader = path.join(d, 'long-json.sh');
    const pad = 'x'.repeat(260);
    fs.writeFileSync(longJsonGrader, `#!/bin/sh\nif grep -q ok "$1"; then echo '{"note":"${pad}","pass":true}'; exit 0; fi\necho '{"note":"${pad}","pass":false}'; exit 1\n`);
    const longRes = await runGraderSelftest({ grader: `sh "${longJsonGrader}" {fixture}`, passFixtures: [gold], brokenFixtures: [broken], jsonOutput: true });
    expect(longRes.ok, JSON.stringify(longRes)).toBe(true);

    if (process.platform !== 'win32') {
      const outside = path.join(d, 'outside.txt');
      fs.writeFileSync(outside, 'secret');
      const escDir = path.join(d, 'esc-fixture');
      fs.mkdirSync(escDir, { recursive: true });
      fs.symlinkSync(outside, path.join(escDir, 'escape.txt'));
      const escRes = await runGraderSelftest({ grader: 'true {fixture}', passFixtures: [escDir], brokenFixtures: [broken] });
      expect(escRes.status).toBe('inconclusive');
      expect(escRes.reason).toContain('escaping_fixture_symlink');
    }
  });

  test('verify-grader refuses --lock colliding with source or unmanaged file, checks executable bit tamper, and binds selftest --lock', async () => {
    const d = tmp();
    const src = path.join(d, 'grader-src');
    fs.mkdirSync(src, { recursive: true });
    const gPath = path.join(src, 'g.sh');
    fs.writeFileSync(gPath, '#!/bin/sh\ngrep -q ok "$1"\n');
    if (process.platform !== 'win32') fs.chmodSync(gPath, 0o755);

    const out = path.join(d, 'locked-out');
    roDirs.push(out);
    // Refuses --lock pointing at source grader file without modifying it
    const collide = materializeGraderLock({ root: src, files: ['g.sh'], out, lock: gPath });
    expect(collide.ok).toBe(false);
    expect(collide.error).toContain('lock_collides_source');
    expect(fs.readFileSync(gPath, 'utf8')).toContain('grep -q ok');

    // Refuses overwriting existing unmanaged lockfile even with --force
    const badLock = path.join(d, 'not-a-lock.txt');
    fs.writeFileSync(badLock, 'user data');
    const unmanagedLock = materializeGraderLock({ root: src, files: ['g.sh'], out, lock: badLock, force: true });
    expect(unmanagedLock.ok).toBe(false);
    expect(unmanagedLock.error).toContain('force_refused_unmanaged_lock');
    expect(fs.readFileSync(badLock, 'utf8')).toBe('user data');

    // Materialize cleanly, bind selftest --lock to materialized dir, and reject mutable workspace path
    const lock = path.join(d, 'grader.lock.json');
    const mat = materializeGraderLock({ root: src, files: ['g.sh'], out, lock });
    expect(mat.ok, mat.error ?? '').toBe(true);
    const gold = path.join(d, 'gold.txt');
    const broken = path.join(d, 'broken.txt');
    fs.writeFileSync(gold, 'ok');
    fs.writeFileSync(broken, 'bad');

    const boundOk = await runGraderSelftest({ grader: 'sh g.sh {fixture}', passFixtures: [gold], brokenFixtures: [broken], lockPath: lock });
    expect(boundOk.ok, JSON.stringify(boundOk)).toBe(true);
    expect(boundOk.grader_lock_manifest_sha256).toBe(mat.manifest!.manifest_sha256);

    const unbound = await runGraderSelftest({ grader: `sh "${gPath}" {fixture}`, passFixtures: [gold], brokenFixtures: [broken], lockPath: lock });
    expect(unbound.ok).toBe(false);
    expect(unbound.reason).toContain('grader_lock_unbound');

    // Shell chaining / cd and bare PATH-shadowed command are refused in locked mode (A.5)
    const chained = await runGraderSelftest({ grader: `cd "${src}" && sh g.sh {fixture}`, passFixtures: [gold], brokenFixtures: [broken], lockPath: lock });
    expect(chained.ok).toBe(false);
    expect(chained.reason).toContain('grader_lock_unbound');
    const bareCmd = await runGraderSelftest({ grader: 'g.sh {fixture}', passFixtures: [gold], brokenFixtures: [broken], lockPath: lock });
    expect(bareCmd.ok).toBe(false);
    expect(bareCmd.reason).toContain('grader_lock_unbound');

    // Executable bit stripped (0555 -> 0444) caught as mode_mismatch
    if (process.platform !== 'win32') {
      fs.chmodSync(out, 0o755);
      fs.chmodSync(path.join(out, 'g.sh'), 0o444);
      fs.chmodSync(out, 0o555);
      expect(verifyGraderLock({ lock }).violations.map(v => v.kind)).toContain('mode_mismatch');
    }
  });

  test('Group A regressions: missing-file broken control passes, --json-output crash/mismatch refused, stale mutex reclaimed, and symlink aliases kept', async () => {
    const d = tmp();
    const goldDir = path.join(d, 'gold');
    const brokenDir = path.join(d, 'broken');
    fs.mkdirSync(goldDir, { recursive: true });
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(goldDir, 'answer.txt'), '42\n');
    // Plain cat/grep grader checking missing file in broken fixture passes selftest (not false runtime_crash) (A.4)
    fs.writeFileSync(path.join(d, 'rel-grader.sh'), '#!/bin/sh\ncat "$1/answer.txt" | grep -q 42\n');
    const relRes = await runGraderSelftest({ grader: 'sh rel-grader.sh {fixture}', cwd: d, passFixtures: [goldDir], brokenFixtures: [brokenDir] });
    expect(relRes.ok, JSON.stringify(relRes)).toBe(true);

    // Uncaught JS RangeError on broken fixture -> inconclusive; --json-output with Traceback or exit/verdict mismatch -> inconclusive (A.4)
    const rangeCrash = path.join(d, 'range-crash.sh');
    fs.writeFileSync(rangeCrash, '#!/bin/sh\nif [ -f "$1/answer.txt" ]; then exit 0; fi\necho "RangeError: bad index" >&2\nexit 1\n');
    expect((await runGraderSelftest({ grader: `sh "${rangeCrash}" {fixture}`, passFixtures: [goldDir], brokenFixtures: [brokenDir] })).status).toBe('inconclusive');

    const jsonCrash = path.join(d, 'json-crash.sh');
    fs.writeFileSync(jsonCrash, '#!/bin/sh\nif [ -f "$1/answer.txt" ]; then echo "{\"pass\":true}"; exit 0; fi\necho "{\"pass\":false}"\necho "Traceback (most recent call last):" >&2\nexit 1\n');
    expect((await runGraderSelftest({ grader: `sh "${jsonCrash}" {fixture}`, passFixtures: [goldDir], brokenFixtures: [brokenDir], jsonOutput: true })).status).toBe('inconclusive');

    const jsonMismatch = path.join(d, 'json-mismatch.sh');
    fs.writeFileSync(jsonMismatch, '#!/bin/sh\nif [ -f "$1/answer.txt" ]; then echo "{\"pass\":true}"; exit 1; fi\necho "{\"pass\":false}"; exit 1\n');
    expect((await runGraderSelftest({ grader: `sh "${jsonMismatch}" {fixture}`, passFixtures: [goldDir], brokenFixtures: [brokenDir], jsonOutput: true })).status).toBe('inconclusive');

    // Stale dead-PID mutex is reclaimed and internal directory symlink alias preserves both paths (A.7)
    const root = path.join(d, 'src-alias');
    fs.mkdirSync(path.join(root, 'v1'), { recursive: true });
    fs.writeFileSync(path.join(root, 'v1', 'score.sh'), '#!/bin/sh\nexit 0\n');
    if (process.platform !== 'win32') fs.symlinkSync('v1', path.join(root, 'current'));
    const out = path.join(d, 'ro-alias');
    const lock = path.join(d, 'ro-alias.lock.json');
    roDirs.push(out);
    fs.writeFileSync(`${out}.gstack-materialize.mtx`, JSON.stringify({ pid: 999999999, created_at: 1 }) + '\n');
    const mat = materializeGraderLock({ root, files: ['**'], out, lock });
    expect(mat.ok, mat.error ?? '').toBe(true);
    if (process.platform !== 'win32') {
      expect(mat.manifest!.files.map(f => f.path)).toContain('v1/score.sh');
      expect(mat.manifest!.files.map(f => f.path)).toContain('current/score.sh');
    }
    expect(fs.readdirSync(d).filter(n => n.startsWith('.gstack-grader-stage-'))).toEqual([]);
  });
});
