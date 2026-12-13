/**
 * Mechanical pre-PR two-round branch review cap, exact-revision evidence retention,
 * structured human escalation, and fail-closed downstream checks.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readBranchRoundSummary } from '../lib/branch-review-rounds';
import { CHECK_IDS } from '../lib/pregate/index';
import { ready, type QueueContext } from '../lib/ship-queue';
import { host, runPass } from './helpers/review-pass-harness';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = (name: string) => path.join(ROOT, 'bin', name);

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  bare: string;
  dir: string;
  state: string;
  env: NodeJS.ProcessEnv;
  git: (...args: string[]) => string;
  run: (binName: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  commitFile: (rel: string, content: string, msg: string) => { head: string; tree: string };
  logReview: (row: Record<string, unknown>, skill?: string) => void;
  head: () => string;
  tree: () => string;
  mergeBase: () => string;
}

function makeFixture(branch = 'feat-cap'): Fixture {
  const bare = mkTmp('br-cap-bare-');
  const dir = mkTmp('br-cap-repo-');
  const state = mkTmp('br-cap-state-');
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
  fs.writeFileSync(path.join(dir, 'README.md'), '# test repo\n');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-qm', 'initial base']);
  runGit(dir, ['push', '-q', '-u', 'origin', 'main']);
  runGit(dir, ['checkout', '-qb', branch]);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export function value(): number {\n  return 1;\n}\n');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-qm', 'feat: initial implementation']);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: path.join(ROOT, 'bin') + path.delimiter + (process.env.PATH ?? ''),
    GSTACK_STATE_ROOT: state,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
  };
  const run = (binName: string, args: string[], extraEnv: Record<string, string> = {}) =>
    spawnSync(BIN(binName), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } });
  const git = (...args: string[]) => runGit(dir, args);
  const head = () => git('rev-parse', 'HEAD').toLowerCase();
  const tree = () => git('rev-parse', 'HEAD^{tree}').toLowerCase();
  const mergeBase = () => git('merge-base', 'main', 'HEAD').toLowerCase();
  const commitFile = (rel: string, content: string, msg: string) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git('add', rel);
    git('commit', '-qm', msg);
    return { head: head(), tree: tree() };
  };
  const logReview = (row: Record<string, unknown>, skill = 'review') => {
    const start = run('gstack-review-log', ['--start', skill]);
    expect(start.status, String(start.stderr)).toBe(0);
    const payload = {
      skill,
      timestamp: new Date().toISOString(),
      via: 'ship',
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
  return { bare, dir, state, env, git, run, commitFile, logReview, head, tree, mergeBase };
}

function countManifests(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) total += countManifests(full);
    else if (ent.name === 'pass-manifest.json') total++;
  }
  return total;
}

describe('pre-PR two-round branch review cap (4a-4d)', () => {
  test('4a: pre-PR restart with fresh --run IDs cannot bypass the 2-round cap before dispatch', async () => {
    const f = makeFixture('feat-prepr-overrun');
    const runsRoot = mkTmp('br-cap-runs-');
    const since = new Date(Date.now() - 5_000).toISOString();

    // Run 1 starts pre-PR, completes Round 1 and Round 2, then stops with an unresolved blocker.
    const pf1 = f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'ship-run-1']);
    expect(pf1.status, String(pf1.stdout) + String(pf1.stderr)).toBe(0);

    const p1Out = path.join(runsRoot, 'run1', 'p1');
    const p1 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(p1.status, String(p1.stdout) + String(p1.stderr)).toBe(0);
    expect(fs.existsSync(path.join(p1Out, 'pass-manifest.json'))).toBe(true);
    f.logReview({
      pass: 1,
      review_scope: 'frozen',
      converged: false,
      status: 'issues_found',
      issues_found: 1,
      critical: 1,
      findings: [{ fingerprint: 'src/a.ts:2:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });

    const rev1Head = f.head();
    f.commitFile('src/a.ts', 'export function value(): number {\n  return 2;\n}\n', 'fix: round 1');

    const p2Out = path.join(runsRoot, 'run1', 'p2');
    const p2 = f.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1Head,
    ]);
    expect(p2.status, String(p2.stdout) + String(p2.stderr)).toBe(0);
    expect(fs.existsSync(path.join(p2Out, 'pass-manifest.json'))).toBe(true);
    f.logReview({
      pass: 2,
      review_scope: 'frozen',
      converged: false,
      status: 'issues_found',
      issues_found: 1,
      critical: 1,
      findings: [{ fingerprint: 'src/a.ts:2:correctness', severity: 'CRITICAL', action: 'open', blocking: true }],
    });

    const stop1 = f.run('gstack-ship-receipt', ['stop', '--run', 'ship-run-1', '--since', since]);
    expect(stop1.status, String(stop1.stdout) + String(stop1.stderr)).toBe(0);
    expect(String(stop1.stdout)).toContain('STOP_RECORD: run=ship-run-1 head=' + f.head());

    // Fresh --run ship-run-2 starts pre-PR (no PR open): preflight sees 2 prior branch rounds.
    const pf2 = f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'ship-run-2']);
    expect(pf2.status, String(pf2.stdout) + String(pf2.stderr)).toBe(0);
    expect(String(pf2.stdout)).toContain('PR_REVIEW_HISTORY: pr=none branch=feat-prepr-overrun rounds=2 cap=2 full=2');
    expect(String(pf2.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');
    expect(String(pf2.stdout)).toMatch(/PR_REVIEW_ROUTE: capped /);

    // gstack-review-plan refuses Round 3 even when caller omits --prior-rounds.
    const plan3 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(plan3.status, String(plan3.stderr)).toBe(0);
    expect(String(plan3.stdout)).toMatch(/^NEXT: stop \(PR_ROUND_CAP:/m);
    expect(String(plan3.stdout)).not.toMatch(/^DISPATCH:/m);
    expect(String(plan3.stdout)).toContain('STOP_RECORD: branch=feat-prepr-overrun head=' + f.head());
    expect(String(plan3.stdout)).toContain('UNRESOLVED_BLOCKERS: src/a.ts:2:correctness');

    const plan3Json = JSON.parse(String(f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(plan3Json.branch_round_cap.blocked).toBe(true);
    expect(plan3Json.dispatches).toEqual([]);

    // gstack-review-dispatch pass refuses BEFORE writing any manifest or prompt file.
    const run2Out = path.join(runsRoot, 'run2', 'p1');
    const disp3 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', run2Out, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(disp3.status).toBe(3);
    expect(String(disp3.stdout)).toContain('PR_ROUND_CAP:');
    expect(String(disp3.stdout)).toContain('STOP_RECORD:');
    expect(fs.existsSync(run2Out)).toBe(false);

    // Capy review pass program for fresh run-3 returns STOP: with ZERO subagents created.
    const run3Out = path.join(runsRoot, 'run3', 'p1');
    const h = host(f.dir, f.env);
    const capyOut = await runPass(h, { base: 'main', out: run3Out, pass: 'p1', planFlags: ['--gate-tagged', '0'] });
    expect(capyOut).toContain('PR_ROUND_CAP:');
    expect(capyOut).toContain('STOP: PR_ROUND_CAP:');
    expect(h.creates).toHaveLength(0);
    expect(fs.existsSync(run3Out)).toBe(false);

    // Direct standalone render bypass is also refused with zero brief written.
    const directOut = path.join(runsRoot, 'run3', 'direct');
    const render3 = f.run('gstack-review-dispatch', [
      'render', '--role', 'specialist', '--name', 'correctness', '--diff-base', f.mergeBase(), '--out', directOut,
    ]);
    expect(render3.status).toBe(3);
    expect(String(render3.stdout)).toContain('PR_ROUND_CAP:');
    expect(fs.existsSync(directOut)).toBe(false);

    // Forged unadmitted manifest on stage is also refused before any reader prompt is rendered.
    const forgedDir = path.join(runsRoot, 'run3', 'forged');
    fs.mkdirSync(forgedDir, { recursive: true });
    const forgedManifest = path.join(forgedDir, 'forged-manifest.json');
    const cloned = JSON.parse(fs.readFileSync(path.join(p2Out, 'pass-manifest.json'), 'utf8'));
    delete cloned.round_id;
    cloned.pass = 'p3';
    cloned.out = forgedDir;
    cloned.ledger = path.join(forgedDir, 'ledger.jsonl');
    fs.writeFileSync(forgedManifest, JSON.stringify(cloned));
    const stage3 = f.run('gstack-review-dispatch', ['stage', '--manifest', forgedManifest, '--stage', 'voices']);
    expect(stage3.status).toBe(3);
    expect(String(stage3.stdout)).toContain('PR_ROUND_CAP:');

    // Prove real invocation counts: exactly 2 manifests and 2 recorded rounds across all fresh --run retries.
    expect(countManifests(runsRoot)).toBe(2);
    const finalSummary = readBranchRoundSummary(f.dir, f.env)!;
    expect(finalSummary.rounds).toBe(2);
    expect(finalSummary.records.length).toBe(2);
    expect(finalSummary.stops.length).toBeGreaterThanOrEqual(2);
  }, 120_000);

  test('4b: exact-revision evidence is preserved on identical HEAD+tree and invalidated on tree edit without resetting rounds', () => {
    const f = makeFixture('feat-evidence-bind');
    const runsRoot = mkTmp('br-cap-ev-');

    const p1Out = path.join(runsRoot, 'p1');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f.logReview({
      pass: 1,
      review_scope: 'frozen',
      converged: false,
      status: 'issues_found',
      issues_found: 1,
      critical: 1,
      findings: [{ fingerprint: 'src/a.ts:2:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });

    const rev1 = f.head();
    const rev2 = f.commitFile('src/a.ts', 'export function value(): number {\n  return 42;\n}\n', 'fix: address round 1');

    const p2Out = path.join(runsRoot, 'p2');
    expect(f.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1,
    ]).status).toBe(0);
    f.logReview({ pass: 2, review_scope: 'frozen', converged: true, status: 'clean', issues_found: 0, findings: [] });

    // On exact identical (rev2.head, rev2.tree), evidence is valid and preserved; no Round 3 is dispatched.
    const sClean = readBranchRoundSummary(f.dir, f.env)!;
    expect(sClean.rounds).toBe(2);
    expect(sClean.evidence.valid).toBe(true);
    expect(sClean.evidence.head).toBe(rev2.head);
    expect(sClean.evidence.tree).toBe(rev2.tree);
    expect(sClean.evidence.invalidated_by_tree_change).toBe(false);
    expect(sClean.preserved_evidence).toContain(path.join(fs.realpathSync(p2Out), 'pass-manifest.json'));

    const donePlan = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--pass', '2', '--last', 'full']);
    expect(donePlan.status).toBe(0);
    expect(String(donePlan.stdout)).toMatch(/^NEXT: done /m);
    expect(String(donePlan.stdout)).toContain(`REVIEW_EVIDENCE: valid head=${rev2.head} tree=${rev2.tree}`);

    // Attempting a 3rd automated review on the same clean tree is refused (preserving evidence instead of re-running).
    const redundant = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(redundant.status).toBe(3);
    expect(String(redundant.stdout)).toContain('REVIEW_EVIDENCE: valid');
    expect(fs.existsSync(path.join(runsRoot, 'p3'))).toBe(false);

    // Uncommitted working-tree edit invalidates clean credit WITHOUT resetting round count.
    fs.writeFileSync(path.join(f.dir, 'src', 'a.ts'), 'export function value(): number {\n  return 99;\n}\n');
    const sDirty = readBranchRoundSummary(f.dir, f.env)!;
    expect(sDirty.rounds).toBe(2);
    expect(sDirty.evidence.valid).toBe(false);
    expect(sDirty.evidence.dirty).toBe(true);
    expect(sDirty.evidence.invalidated_by_tree_change).toBe(true);
    expect(fs.existsSync(path.join(p2Out, 'pass-manifest.json'))).toBe(true);

    // Committing the edit moves HEAD and HEAD^{tree}: clean credit stays invalid, round count stays 2, Round 3 refused.
    const rev3 = f.commitFile('src/a.ts', 'export function value(): number {\n  return 99;\n}\n', 'feat: edit after clean pass');
    const sMoved = readBranchRoundSummary(f.dir, f.env)!;
    expect(sMoved.rounds).toBe(2);
    expect(sMoved.evidence.valid).toBe(false);
    expect(sMoved.evidence.head).toBe(rev3.head);
    expect(sMoved.evidence.tree).toBe(rev3.tree);
    expect(sMoved.evidence.reviewed_head).toBe(rev2.head);
    expect(sMoved.evidence.reviewed_tree).toBe(rev2.tree);
    expect(sMoved.evidence.invalidated_by_tree_change).toBe(true);

    const blockedAfterEdit = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p3b'), '--pass', 'p3b', '--', '--gate-tagged', '0']);
    expect(blockedAfterEdit.status).toBe(3);
    expect(String(blockedAfterEdit.stdout)).toContain('REVIEW_EVIDENCE: invalidated');
    expect(String(blockedAfterEdit.stdout)).toContain('rounds=2/2');
    expect(fs.existsSync(path.join(runsRoot, 'p3b'))).toBe(false);
  }, 120_000);

  test('4c: unresolved blockers at cap emit structured escalation and fail closed across scope, receipt write/verify, and queue ready', () => {
    const f = makeFixture('feat-fail-closed');
    const runsRoot = mkTmp('br-cap-fc-');
    const since1 = new Date(Date.now() - 5_000).toISOString();

    expect(f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'fc-run-1']).status).toBe(0);
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f.logReview({
      pass: 1, review_scope: 'frozen', converged: false, status: 'issues_found', issues_found: 1, critical: 1,
      findings: [{ fingerprint: 'src/a.ts:2:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });
    const rev1 = f.head();
    const rev2 = f.commitFile('src/a.ts', 'export function value(): number {\n  return 3;\n}\n', 'fix: round 1');
    expect(f.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(runsRoot, 'p2'), '--pass', 'p2', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1,
    ]).status).toBe(0);
    f.logReview({
      pass: 2, review_scope: 'frozen', converged: false, status: 'issues_found', issues_found: 1, critical: 1,
      findings: [{ fingerprint: 'src/a.ts:2:correctness', severity: 'CRITICAL', action: 'open', blocking: true }],
    });

    const stop = f.run('gstack-ship-receipt', ['stop', '--run', 'fc-run-1', '--since', since1]);
    expect(stop.status, String(stop.stderr)).toBe(0);
    expect(String(stop.stdout)).toContain(`STOP_RECORD: run=fc-run-1 head=${rev2.head} tree=${rev2.tree} pr=none`);
    expect(String(stop.stdout)).toContain('UNRESOLVED_BLOCKERS: src/a.ts:2:correctness');
    expect(String(stop.stdout)).toContain('PRESERVED_EVIDENCE:');
    expect(String(stop.stdout)).toContain('HUMAN_DISPOSITION_REQUIRED:');

    // 1. gstack-review-scope summary surfaces unresolved cap-stop blocker even with a clean pass attempt.
    const scopeRes = f.run('gstack-review-scope', ['summary', '--since', since1, '--no-ledger', '--json']);
    expect(scopeRes.status, String(scopeRes.stderr)).toBe(0);
    expect(String(scopeRes.stderr)).toContain('REVIEW_CAP_STOP:');
    const scopeJson = JSON.parse(String(scopeRes.stdout));
    expect(scopeJson.open.some((b: any) => (typeof b === 'string' ? b : b.fingerprint) === 'src/a.ts:2:correctness')).toBe(true);

    // 2. gstack-ship-receipt write fails closed even when caller supplies a sanitized --review-loop omitting open.
    const bodyFile = path.join(runsRoot, 'pr-body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nChange.\n');
    const writeBlocked = f.run('gstack-ship-receipt', [
      'write', '--pr', '77', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--run', 'fc-run-2', '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2 }),
      '--body', bodyFile,
    ]);
    expect(writeBlocked.status).toBe(3);
    expect(String(writeBlocked.stderr)).toContain('RECEIPT_BLOCKER_OPEN');
    expect(String(writeBlocked.stderr)).toContain('src/a.ts:2:correctness');

    // 3. gstack-ship-receipt verify fails closed on a forged receipt body at the capped head.
    const forgedBody = path.join(runsRoot, 'forged-body.md');
    const forgedReceipt = {
      schema_version: 1,
      pr: 77,
      head: rev2.head,
      head_tree: rev2.tree,
      base: 'main',
      version: '1.0.0',
      session_kind: 'unattended',
      run: 'fc-run-2',
      review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2 },
    };
    fs.writeFileSync(forgedBody, `## Summary\n\nChange.\n\n<!-- gstack:agent-notes -->\n\n\`\`\`gstack-ship-receipt\n${JSON.stringify(forgedReceipt)}\n\`\`\`\n`);
    const verifyBlocked = f.run('gstack-ship-receipt', ['verify', '--body', forgedBody]);
    expect(verifyBlocked.status).toBe(1);
    expect(String(verifyBlocked.stderr)).toContain('RECEIPT_BLOCKER_OPEN');

    // 4. gstack-ship-queue ready fails closed at the capped head with unresolved blockers.
    const pregateFile = path.join(runsRoot, 'pregate.json');
    fs.writeFileSync(pregateFile, JSON.stringify({
      schema_version: 1,
      verdict: 'pass',
      head: rev2.head,
      tree: rev2.tree,
      checks: CHECK_IDS.map(id => ({ id, status: 'pass' })),
    }));
    const prevState = process.env.GSTACK_STATE_ROOT;
    const prevMirror = process.env.GSTACK_APPROVALS_MIRROR;
    process.env.GSTACK_STATE_ROOT = f.state;
    process.env.GSTACK_APPROVALS_MIRROR = '0';
    try {
      const ctx: QueueContext = {
        repoRoot: f.dir,
        base: 'main',
        remote: 'origin',
        gh: (args: string[]) => {
          if (args[0] === 'pr' && args[1] === 'view') {
            return {
              ok: true,
              out: JSON.stringify({
                headRefOid: rev2.head,
                url: 'https://github.com/example/repo/pull/77',
                body: fs.readFileSync(forgedBody, 'utf8'),
                mergeable: 'MERGEABLE',
                headRefName: 'feat-fail-closed',
                isCrossRepository: false,
                baseRefName: 'main',
              }),
              err: '',
            };
          }
          if (args[0] === 'api' && args.some(a => a.includes('/check-runs'))) {
            return { ok: true, out: JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }), err: '' };
          }
          if (args[0] === 'api' && args.some(a => a.includes('/status'))) {
            return { ok: true, out: JSON.stringify({ total_count: 0, state: 'pending', statuses: [] }), err: '' };
          }
          if (args[0] === 'api' && args.some(a => a.includes('actions/runs'))) {
            return { ok: true, out: JSON.stringify({ total_count: 0, workflow_runs: [] }), err: '' };
          }
          if (args[0] === 'pr' && args[1] === 'list') {
            return { ok: true, out: '[]', err: '' };
          }
          return { ok: true, out: '', err: '' };
        },
      };
      const readyRes = ready(ctx, { pr: '77', pregate: pregateFile });
      expect(readyRes.ok).toBe(false);
      expect(readyRes.lines.join('\n')).toContain('CAP_STOP:');
      expect(readyRes.failure?.code).toBe('QUEUE_NOT_READY');
      expect(readyRes.failure?.message).toContain('src/a.ts:2:correctness');
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevState;
      if (prevMirror === undefined) delete process.env.GSTACK_APPROVALS_MIRROR; else process.env.GSTACK_APPROVALS_MIRROR = prevMirror;
    }

    // 5. After human disposition via gstack-approvals rule and listing the Ruled note line, receipt write & verify unblock.
    const ruled = f.run('gstack-approvals', [
      'rule', '--finding', 'src/a.ts:2:correctness', '--head', rev2.head,
      '--reason', 'accepted as disclosed note', '--words', 'ship with note', '--by', 'Owner',
      '--owner-ref', 'PR-77:issuecomment-1001',
    ]);
    expect(ruled.status, String(ruled.stderr)).toBe(0);
    const rulingLine = String(f.run('gstack-approvals', ['rulings']).stdout).trim();
    expect(rulingLine).toStartWith('Ruled note: ');

    const bodyUnblocked = path.join(runsRoot, 'pr-body-ruled.md');
    fs.writeFileSync(bodyUnblocked, `## Summary\n\nChange.\n\n${rulingLine}\n`);
    const writeOk = f.run('gstack-ship-receipt', [
      'write', '--pr', '77', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--run', 'fc-run-3', '--review-loop', JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, rounds: 2, open: ['src/a.ts:2:correctness'] }),
      '--body', bodyUnblocked,
    ]);
    expect(writeOk.status, String(writeOk.stderr)).toBe(0);
    const verifyOk = f.run('gstack-ship-receipt', ['verify', '--body', bodyUnblocked]);
    expect(verifyOk.status, String(verifyOk.stderr)).toBe(0);
  }, 120_000);

  test('4d: 1- and 2-round pre-PR flows, crash retries, cyber_policy retries, and separate branches work normally', () => {
    const f = makeFixture('feat-legit-a');
    const runsRoot = mkTmp('br-cap-legit-');

    // Legitimate Round 1.
    const p1Out = path.join(runsRoot, 'p1');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    // Resuming the same manifest does not add a round.
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);
    f.logReview({
      pass: 1, review_scope: 'frozen', converged: false, status: 'issues_found', issues_found: 1, critical: 1,
      findings: [{ fingerprint: 'src/a.ts:2:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });

    const rev1 = f.head();
    f.commitFile('src/a.ts', 'export function value(): number {\n  return 10;\n}\n', 'fix: round 1');

    // Legitimate Round 2 starts, then a reader crashes (marked failed).
    const p2Out = path.join(runsRoot, 'p2');
    const p2 = f.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1,
    ]);
    expect(p2.status, String(p2.stderr)).toBe(0);
    const p2Manifest = path.join(p2Out, 'pass-manifest.json');
    const p2Obj = JSON.parse(fs.readFileSync(p2Manifest, 'utf8'));
    const firstSpec = p2Obj.readers.find((r: any) => r.stage === 'specialists');
    expect(firstSpec).toBeDefined();
    expect(f.run('gstack-review-dispatch', ['mark', '--manifest', p2Manifest, '--reader', firstSpec.reader, '--state', 'intent']).status).toBe(0);
    expect(f.run('gstack-review-dispatch', ['mark', '--manifest', p2Manifest, '--reader', firstSpec.reader, '--state', 'created', '--path', '1']).status).toBe(0);
    expect(f.run('gstack-review-dispatch', ['mark', '--manifest', p2Manifest, '--reader', firstSpec.reader, '--state', 'failed', '--error', 'worker crash']).status).toBe(0);

    // Same-round crash recovery on exact same (head, tree) supersedes failed p2 without triggering the 2-round cap.
    const p2RetryOut = path.join(runsRoot, 'p2-retry');
    const p2Retry = f.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2RetryOut, '--pass', 'p2r', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1,
    ]);
    expect(p2Retry.status, String(p2Retry.stdout) + String(p2Retry.stderr)).toBe(0);
    expect(String(p2Retry.stdout)).toContain('ROUND_RETRY:');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);

    // A cyber_policy retry inside Round 2's voices stage succeeds without adding a round.
    const retryManifest = path.join(p2RetryOut, 'pass-manifest.json');
    const rm = JSON.parse(fs.readFileSync(retryManifest, 'utf8'));
    if (rm.readers.some((r: any) => r.role === 'outside-voice')) {
      const errFile = path.join(runsRoot, 'cyber.txt');
      fs.writeFileSync(errFile, 'Your request was rejected due to cyber_policy restrictions.\n');
      const retryRes = f.run('gstack-review-dispatch', ['retry', '--manifest', retryManifest, '--reader', 'outside-voice', '--error-file', errFile]);
      expect(retryRes.status, String(retryRes.stderr)).toBe(0);
      expect(String(retryRes.stdout)).toContain('RETRY: reader=outside-voice/astra-read-only');
      const stageVoices = f.run('gstack-review-dispatch', ['stage', '--manifest', retryManifest, '--stage', 'voices']);
      expect(stageVoices.status, String(stageVoices.stderr)).toBe(0);
      expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    }

    // Complete Round 2 cleanly; branch feat-legit-a is now at 2/2.
    f.logReview({ pass: 2, review_scope: 'frozen', converged: true, status: 'clean', issues_found: 0, findings: [] });
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p3-blocked'), '--pass', 'p3', '--', '--gate-tagged', '0']).status).toBe(3);

    // Prove real invocation count on feat-legit-a: 2 rounds counted (1 superseded crash attempt), 0 round-3 manifests.
    const branchASummary = readBranchRoundSummary(f.dir, f.env)!;
    expect(branchASummary.rounds).toBe(2);
    expect(branchASummary.records[1]?.superseded_attempts?.length).toBe(1);
    expect(fs.existsSync(path.join(runsRoot, 'p3-blocked'))).toBe(false);

    // Branch isolation: separate branch feat-legit-b starts at 0/2 and dispatches Round 1 normally.
    f.git('checkout', '-qb', 'feat-legit-b', 'main');
    f.commitFile('src/b.ts', 'export const b = 1;\n', 'feat: separate branch');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(0);
    const branchBPass = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'b-p1'), '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(branchBPass.status, String(branchBPass.stderr)).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);
  }, 120_000);
});
