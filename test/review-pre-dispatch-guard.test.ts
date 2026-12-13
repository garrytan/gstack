import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runScriptSync } from '../lib/script-invocation';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Fx {
  work: string;
  state: string;
  runDir: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  bin: (name: string, args: string[]) => { status: number; stdout: string; stderr: string };
}

function makeFixture(): Fx {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-predispatch-'));
  dirs.push(base);
  const work = path.join(base, 'repo');
  const state = path.join(base, 'state');
  const runDir = path.join(base, 'run');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    GSTACK_STATE_ROOT: state,
    GSTACK_HOME: state,
    GSTACK_TEST_SESSION_KIND: 'interactive',
  };
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: work, env, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  const bin = (name: string, args: string[]) => {
    const r = runScriptSync(path.join(BIN, name), args, { cwd: work, env, encoding: 'utf8', timeout: 60_000 });
    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Test Dev');
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, 'src', 'service.ts'), 'export function run() { return 1; }\n');
  git('add', '.');
  git('commit', '-m', 'init');
  git('checkout', '-b', 'feat/guard-check');
  fs.writeFileSync(path.join(work, 'src', 'service.ts'), 'export function run() { return 2; }\n');
  git('add', '.');
  git('commit', '-m', 'update service');
  return { work, state, runDir, env, git, bin };
}

function writeReviewLog(f: Fx, rows: Record<string, unknown>[]): string {
  const slug = f.bin('gstack-slug', ['--get', 'REPO_SLUG']).stdout.trim();
  const branch = f.git('symbolic-ref', '--short', 'HEAD').replace(/\//g, '-');
  const logPath = path.join(f.state, 'projects', slug, `${branch}-reviews.jsonl`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return logPath;
}

function writeOpenRun(f: Fx): string {
  const head = f.git('rev-parse', 'HEAD');
  const started = new Date(Date.now() - 10_000).toISOString();
  fs.writeFileSync(path.resolve(f.work, f.git('rev-parse', '--git-path', 'gstack-ship-run')), JSON.stringify({
    v: 1, run: 'ship-guard-test', state: 'open', head, started_at: started, beat_at: started,
  }));
  return started;
}

describe('Fix 2 (Synthetic Control 2): pre-dispatch fail-closed guards before paid readers', () => {
  test('pre-existing unbound finish row (unresolved: 7, missing via/pass) refuses both gstack-review-plan and gstack-review-dispatch pass on --prior-rounds 0 --last none', () => {
    const f = makeFixture();
    const head = f.git('rev-parse', 'HEAD');
    const tree = f.git('rev-parse', 'HEAD^{tree}');
    const ts = new Date().toISOString();
    writeReviewLog(f, [
      { skill: 'ship', status: 'started', commit_full: head, tree, timestamp: ts },
      { skill: 'review', status: 'issues_open', unresolved: 7, completed: true, converged: false, commit_full: head, tree, timestamp: ts },
    ]);

    const plan = f.bin('gstack-review-plan', ['--base', 'main', '--prior-rounds', '0', '--last', 'none', '--gate-tagged', '0']);
    expect(plan.status).toBe(2);
    expect(plan.stderr).toContain('unbound review finish row');
    expect(plan.stderr).toContain('unresolved=7');
    expect(plan.stdout).not.toContain('DISPATCH:');
    expect(plan.stdout).not.toContain('REVIEW_PLAN:');

    const outP3 = path.join(f.runDir, 'p3');
    const dispatch = f.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outP3, '--pass', 'p3', '--', '--prior-rounds', '0', '--last', 'none', '--gate-tagged', '0']);
    expect(dispatch.status).toBe(2);
    expect(dispatch.stderr).toContain('unbound review finish row');
    expect(dispatch.stderr).toContain('unresolved=7');
    // Must stop BEFORE creating the pass directory or staging any paid reader brief.
    expect(fs.existsSync(outP3)).toBe(false);
  });

  test('open ship run with prior logged pass refuses explicit --prior-rounds 0 --last none retry while plain read-only diff classification still works', () => {
    const f = makeFixture();
    writeOpenRun(f);
    const head = f.git('rev-parse', 'HEAD');
    const tree = f.git('rev-parse', 'HEAD^{tree}');
    writeReviewLog(f, [
      { skill: 'review', via: 'ship', pass: 1, status: 'clean', completed: true, converged: true, commit_full: head, tree, timestamp: new Date().toISOString() },
    ]);

    const retryZero = f.bin('gstack-review-plan', ['--base', 'main', '--prior-rounds', '0', '--last', 'none', '--gate-tagged', '0']);
    expect(retryZero.status).toBe(2);
    expect(retryZero.stderr).toContain('contradicts 1 full pass already logged');
    expect(retryZero.stdout).not.toContain('DISPATCH:');

    const honest = f.bin('gstack-review-plan', ['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0']);
    expect(honest.status, honest.stderr).toBe(0);
    expect(honest.stdout).toMatch(/^NEXT: full /m);

    // Read-only classification with no pass/last/prior-rounds flags still succeeds.
    const readonlyPlan = f.bin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(readonlyPlan.status, readonlyPlan.stderr).toBe(0);
  });

  test('prior p1 dispatch ledger refuses gstack-review-dispatch pass --pass p3 -- --prior-rounds 0 --last none before creating p3 or rendering briefs', () => {
    const f = makeFixture();
    const p1 = path.join(f.runDir, 'p1');
    fs.mkdirSync(p1, { recursive: true });
    const diffBase = f.git('merge-base', 'main', 'HEAD');
    const tree = f.git('rev-parse', 'HEAD^{tree}');
    const ren = f.bin('gstack-review-dispatch', ['render', '--role', 'specialist-batched', '--checklists', 'testing,security', '--diff-base', diffBase, '--out', p1]);
    expect(ren.status, ren.stderr).toBe(0);
    const briefPath = /BRIEF: .*?file=(\S+)/.exec(ren.stdout)![1]!;
    const ledger = path.join(p1, 'review-ledger.jsonl');
    const merged = path.join(p1, 'merged.jsonl');
    expect(f.bin('gstack-review-dispatch', ['sent', '--ledger', ledger, '--role', 'specialist-batched', '--sent', briefPath]).status).toBe(0);
    const reply = path.join(p1, 'reply.txt');
    fs.writeFileSync(reply, `REVIEWED_TREE: ${tree} ${fs.realpathSync(f.work)}\nREVIEW_VERDICT: blocking=0\nNO FINDINGS\n`);
    expect(f.bin('gstack-review-dispatch', ['collect', '--ledger', ledger, '--role', 'specialist-batched', '--output', reply, '--merged', merged]).status).toBe(0);

    const outP3 = path.join(f.runDir, 'p3');
    const blocked = f.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outP3, '--pass', 'p3', '--', '--prior-rounds', '0', '--last', 'none', '--gate-tagged', '0']);
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain('prior pass ledger(s) already exist (p1)');
    expect(fs.existsSync(outP3)).toBe(false);

    // Self-contradictory --pass 0 --last full next to p1 still refuses as an explicit reset.
    const badPassZero = f.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outP3, '--pass', 'p3', '--', '--pass', '0', '--last', 'full', '--gate-tagged', '0']);
    expect(badPassZero.status).toBe(2);
    expect(fs.existsSync(outP3)).toBe(false);

    // Honest pass-2 continuation carrying PR_REVIEW_FLAGS (--prior-rounds 0 --prior-full 0) succeeds next to p1.
    const okNext = f.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outP3, '--pass', 'p2', '--', '--pass', '1', '--last', 'full', '--fixed-blocking', '--prior-rounds', '0', '--prior-full', '0', '--gate-tagged', '0']);
    expect(okNext.status, okNext.stdout + okNext.stderr).toBe(0);
    expect(fs.existsSync(path.join(outP3, 'pass-manifest.json'))).toBe(true);
  });

  test('open ship run with a logged pass refuses flagless gstack-review-dispatch pass into a fresh directory', () => {
    const f = makeFixture();
    writeOpenRun(f);
    const head = f.git('rev-parse', 'HEAD');
    const tree = f.git('rev-parse', 'HEAD^{tree}');
    writeReviewLog(f, [
      { skill: 'review', via: 'ship', pass: 1, status: 'clean', completed: true, converged: true, commit_full: head, tree, timestamp: new Date().toISOString() },
    ]);
    const freshOut = path.join(f.runDir, 'fresh-parent', 'p1');
    const dup = f.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', freshOut, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(dup.status).toBe(2);
    expect(dup.stderr).toContain('already has 1 logged pass');
    expect(fs.existsSync(freshOut)).toBe(false);
  });

  test('status:skipped rows from --skip-record never trigger unbound-row refusals (with or without an open run)', () => {
    const f = makeFixture();
    const head = f.git('rev-parse', 'HEAD');
    const tree = f.git('rev-parse', 'HEAD^{tree}');
    const ts = new Date().toISOString();
    writeReviewLog(f, [{ skill: 'ship', status: 'clean', commit_full: head, tree, timestamp: ts }]);
    expect(f.bin('gstack-review-log', ['--skip-record', '--skill', 'review', '--reason', 'time-budget']).status).toBe(0);

    // Without an open run, a skip record beside a ship row at HEAD does not block plan or dispatch.
    const planNoRun = f.bin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(planNoRun.status, planNoRun.stderr).toBe(0);
    const out1 = path.join(f.runDir, 'skip-ok-1');
    const dispNoRun = f.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out1, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(dispNoRun.status, dispNoRun.stderr).toBe(0);

    // Inside an open ship run, a skip record in the window still does not block planning or pass 1 dispatch.
    writeOpenRun(f);
    expect(f.bin('gstack-review-log', ['--skip-record', '--skill', 'review', '--reason', 'time-budget']).status).toBe(0);
    const planOpen = f.bin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(planOpen.status, planOpen.stderr).toBe(0);
    const out2 = path.join(f.runDir, 'skip-ok-2');
    const dispOpen = f.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out2, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(dispOpen.status, dispOpen.stderr).toBe(0);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('unreadable review log fails closed in both gstack-review-plan and gstack-review-dispatch pass', () => {
    const f = makeFixture();
    const logPath = writeReviewLog(f, [{ skill: 'review', via: 'ship', pass: 1, status: 'clean', timestamp: new Date().toISOString() }]);
    fs.chmodSync(logPath, 0o000);
    try {
      const plan = f.bin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
      expect(plan.status).toBe(2);
      expect(plan.stderr).toContain('cannot be read');

      const outP2 = path.join(f.runDir, 'p2');
      const disp = f.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outP2, '--pass', 'p2', '--', '--gate-tagged', '0']);
      expect(disp.status).toBe(2);
      expect(disp.stderr).toContain('cannot be read');
      expect(fs.existsSync(outP2)).toBe(false);
    } finally {
      fs.chmodSync(logPath, 0o600);
    }
  });
});
