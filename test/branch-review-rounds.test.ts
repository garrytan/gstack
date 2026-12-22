/**
 * Pre-PR branch review round counting (telemetry, never a stop), recorded-stop enforcement,
 * exact-revision evidence retention, structured human escalation, and fail-closed downstream checks.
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
import { withRecordedReview } from './helpers/recorded-review-fixture';
import { answerClaims, answeredByReviewer, saveReaderAnswers } from './helpers/reviewer-answer';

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
  const run = (binName: string, args: string[], extraEnv: Record<string, string> = {}) => {
    return withRecordedReview({ root: state, env }, binName, args, extraEnv, dir, () => spawnSync(BIN(binName), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } }));
  };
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
    answerClaims({ work: dir, env }, row.findings);
    const start = run('gstack-review-log', ['--start', skill]);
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

const SCOPE_DRIFT = 'material_scope_drift';

/** Records scope drift on the newest /ship review row: a stop that holds at any round count. */
function markScopeDrift(f: Fixture): void {
  const log = readBranchRoundSummary(f.dir, f.env)!.review_log;
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  rows.findLast(r => r.skill === 'review' && r.via === 'ship')!.scope_drift_detected = true;
  fs.writeFileSync(log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

describe('pre-PR branch review rounds: counts are telemetry, recorded stops hold (4a-4k)', () => {
  test('4a: pre-PR restart with fresh --run IDs plans on at two rounds and cannot bypass a scope-drift stop before dispatch', async () => {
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
    expect(String(pf2.stdout)).toContain('PR_REVIEW_HISTORY: pr=none branch=feat-prepr-overrun rounds=2 full=2');
    expect(String(pf2.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');
    expect(String(pf2.stdout)).toMatch(/PR_REVIEW_ROUTE: full /);

    // The reviewed commit still has an open blocker, so only a new commit is reviewed; two spent rounds alone never stop that plan, even when caller omits --prior-rounds.
    f.commitFile('src/a.ts', 'export function value(): number {\n  return 3;\n}\n', 'fix: round 2');
    const planByCount = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(planByCount.status, String(planByCount.stderr)).toBe(0);
    expect(String(planByCount.stdout)).toContain('pr_rounds=2');
    expect(String(planByCount.stdout)).toMatch(/^NEXT: full /m);
    expect(String(planByCount.stdout)).not.toContain('PR_ROUND_CAP:');

    // Recorded scope drift stops the plan for the same fresh run.
    markScopeDrift(f);
    const plan3 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(plan3.status, String(plan3.stderr)).toBe(0);
    expect(String(plan3.stdout)).toMatch(/^NEXT: stop \(convergence stopped \(stop_scope_drift: material_scope_drift\)\)$/m);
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
    expect(String(disp3.stdout)).toContain(SCOPE_DRIFT);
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
    f.logReview({ pass: 2, review_scope: 'frozen', converged: true, status: 'clean', issues_found: 0, findings: [answeredByReviewer(f, { fingerprint: 'src/a.ts:2:correctness', severity: 'CRITICAL', blocking: true })] });

    // On exact identical (rev2.head, rev2.tree), evidence is valid and preserved; the plan is done.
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

    // Explicitly asking for a 3rd review of the same clean tree is admitted and keeps the clean evidence.
    const redundant = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(redundant.status, String(redundant.stdout) + String(redundant.stderr)).toBe(0);
    expect(String(redundant.stdout)).toContain('REVIEW_EVIDENCE: valid');
    expect(fs.existsSync(path.join(runsRoot, 'p3', 'pass-manifest.json'))).toBe(true);

    // Uncommitted working-tree edit invalidates clean credit WITHOUT resetting round count.
    fs.writeFileSync(path.join(f.dir, 'src', 'a.ts'), 'export function value(): number {\n  return 99;\n}\n');
    const sDirty = readBranchRoundSummary(f.dir, f.env)!;
    expect(sDirty.rounds).toBe(3);
    expect(sDirty.evidence.valid).toBe(false);
    expect(sDirty.evidence.dirty).toBe(true);
    expect(sDirty.evidence.invalidated_by_tree_change).toBe(true);
    expect(fs.existsSync(path.join(p2Out, 'pass-manifest.json'))).toBe(true);

    // Committing the edit moves HEAD and HEAD^{tree}: clean credit stays invalid, round count stays 3, the next round is admitted.
    const rev3 = f.commitFile('src/a.ts', 'export function value(): number {\n  return 99;\n}\n', 'feat: edit after clean pass');
    const sMoved = readBranchRoundSummary(f.dir, f.env)!;
    expect(sMoved.rounds).toBe(3);
    expect(sMoved.evidence.valid).toBe(false);
    expect(sMoved.evidence.head).toBe(rev3.head);
    expect(sMoved.evidence.tree).toBe(rev3.tree);
    expect(sMoved.evidence.reviewed_head).toBe(rev2.head);
    expect(sMoved.evidence.reviewed_tree).toBe(rev2.tree);
    expect(sMoved.evidence.invalidated_by_tree_change).toBe(true);

    const admittedAfterEdit = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p3b'), '--pass', 'p3b', '--', '--gate-tagged', '0']);
    expect(admittedAfterEdit.status, String(admittedAfterEdit.stdout) + String(admittedAfterEdit.stderr)).toBe(0);
    expect(String(admittedAfterEdit.stdout)).toContain('REVIEW_EVIDENCE: invalidated');
    expect(String(admittedAfterEdit.stdout)).toContain('rounds=3 (');
    expect(fs.existsSync(path.join(runsRoot, 'p3b', 'pass-manifest.json'))).toBe(true);
  }, 120_000);

  test('4c: unresolved blockers after two rounds emit structured escalation and fail closed across scope, receipt write/verify, and queue ready', () => {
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

    // 1. gstack-review-scope summary surfaces the unresolved stop blocker even with a clean pass attempt.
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

    // 3. gstack-ship-receipt verify fails closed on a forged receipt body at the stopped head.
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
      review_loop: { passes: 2, blocking_found: 0, deferred: 0, rounds: 2, scope: 'frozen', ledgers_read: 2 },
    };
    fs.writeFileSync(forgedBody, `## Summary\n\nChange.\n\n<!-- gstack:agent-notes -->\n\n\`\`\`gstack-ship-receipt\n${JSON.stringify(forgedReceipt)}\n\`\`\`\n`);
    const verifyBlocked = f.run('gstack-ship-receipt', ['verify', '--body', forgedBody]);
    expect(verifyBlocked.status).toBe(1);
    expect(String(verifyBlocked.stderr)).toContain('RECEIPT_BLOCKER_OPEN');

    // 4. gstack-ship-queue ready fails closed at the stopped head with unresolved blockers.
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

  test('4d: 1-, 2- and 3-round pre-PR flows, crash retries, cyber_policy retries, and separate branches work normally', () => {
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

    // Same-round crash recovery on exact same (head, tree) supersedes failed p2 without adding a round.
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
      expect(String(retryRes.stdout)).toContain('RETRY: reader=outside-voice/opus-read-only');
      const stageVoices = f.run('gstack-review-dispatch', ['stage', '--manifest', retryManifest, '--stage', 'voices']);
      expect(stageVoices.status, String(stageVoices.stderr)).toBe(0);
      expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    }

    // Complete Round 2 cleanly, then commit an edit; a third pass on feat-legit-a is admitted.
    f.logReview({ pass: 2, review_scope: 'frozen', converged: true, status: 'clean', issues_found: 0, findings: [] });
    f.commitFile('src/third.ts', 'export const third = 3;\n', 'feat: edit after round 2');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p3-admitted'), '--pass', 'p3', '--', '--gate-tagged', '0']).status).toBe(0);

    // Prove real invocation count on feat-legit-a: 3 rounds counted (1 superseded crash attempt not counted), 1 round-3 manifest.
    const branchASummary = readBranchRoundSummary(f.dir, f.env)!;
    expect(branchASummary.rounds).toBe(3);
    expect(branchASummary.records[1]?.superseded_attempts?.length).toBe(1);
    expect(fs.existsSync(path.join(runsRoot, 'p3-admitted', 'pass-manifest.json'))).toBe(true);

    // Branch isolation: separate branch feat-legit-b starts at 0 and dispatches Round 1 normally.
    f.git('checkout', '-qb', 'feat-legit-b', 'main');
    f.commitFile('src/b.ts', 'export const b = 1;\n', 'feat: separate branch');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(0);
    const branchBPass = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'b-p1'), '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(branchBPass.status, String(branchBPass.stderr)).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);
  }, 120_000);

  test('4e: ambiguous unconsumed starts fail closed without synthetic rounds, allow original matching manifest resume, and reject unrelated manifests', async () => {
    const f = makeFixture('feat-ambig-start');
    const runsRoot = mkTmp('br-cap-ambig-');

    // 1. Pre-dispatch-only (no review start, no log, no ledger): stays strictly 0 and allows dispatch.
    const cleanZero = readBranchRoundSummary(f.dir, f.env)!;
    expect(cleanZero.rounds).toBe(0);
    expect(cleanZero.unconsumed_starts).toEqual([]);
    const planZero = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(planZero.status).toBe(0);
    expect(String(planZero.stdout)).toMatch(/^NEXT: full /m);

    // 2. Simulate pre-upgrade interrupted pass: manifest + ledger (rendered + 4 outputs) + unconsumed start,
    //    with NO branch round ledger and NO finished review-log row.
    const origOut = path.join(runsRoot, 'legacy-p1');
    const initPass = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', origOut, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(initPass.status, String(initPass.stderr)).toBe(0);
    // Remove post-upgrade round ledger file to recreate authentic pre-upgrade state.
    fs.rmSync(readBranchRoundSummary(f.dir, f.env)!.file, { force: true });
    const startRes = f.run('gstack-review-log', ['--start', 'review']);
    expect(startRes.status, String(startRes.stderr)).toBe(0);
    const startToken = String(startRes.stdout).trim();
    const origManifest = path.join(origOut, 'pass-manifest.json');
    expect(f.run('gstack-review-dispatch', ['mark', '--manifest', origManifest, '--log-start', 'pass:review', '--token', startToken]).status).toBe(0);
    const origLedger = path.join(origOut, 'review-ledger.jsonl');
    for (let i = 1; i <= 4; i++) {
      fs.appendFileSync(origLedger, JSON.stringify({ event: 'output', reader: `r${i}`, at: new Date().toISOString() }) + '\n');
    }

    // Verified rounds stays 0 (no synthetic round), unconsumed_starts surfaces the exact token.
    const ambigSummary = readBranchRoundSummary(f.dir, f.env)!;
    expect(ambigSummary.rounds).toBe(0);
    expect(ambigSummary.unconsumed_starts).toHaveLength(1);
    expect(ambigSummary.unconsumed_starts[0]!.token).toBe(startToken);

    // Preflight and plan fail closed (never false-zero / first) with zero manual deletion advice.
    const pfBlocked = f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'ambig-run-1']);
    expect(pfBlocked.status, String(pfBlocked.stderr)).toBe(0);
    expect(String(pfBlocked.stdout)).toContain('AMBIGUOUS_REVIEW_START:');
    expect(String(pfBlocked.stdout)).toContain('PR_REVIEW_ROUTE: blocked');
    expect(String(pfBlocked.stdout)).not.toMatch(/\b(rm|delete|remove)\b/i);

    // Standalone read-only pass-1 plan does not self-block an in-flight single skill=review start on the exact unchanged tree,
    // while surfacing ACTIVE_REVIEW_START; if the tree moved or a 2nd start exists, plan itself immediately stops fail-closed.
    const planActive = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(planActive.status).toBe(0);
    expect(String(planActive.stdout)).toContain(`ACTIVE_REVIEW_START: ${startToken}`);
    expect(String(planActive.stdout)).toMatch(/^NEXT: full /m);
    expect(String(planActive.stdout)).not.toMatch(/\b(rm|delete|remove)\b/i);

    // Moving the working tree makes that unconsumed start stale -> plan fails closed with zero DISPATCH lines.
    const origSrcA = fs.readFileSync(path.join(f.dir, 'src', 'a.ts'), 'utf8');
    fs.writeFileSync(path.join(f.dir, 'src', 'a.ts'), origSrcA + '// drift\n');
    const planDrifted = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    fs.writeFileSync(path.join(f.dir, 'src', 'a.ts'), origSrcA);
    expect(planDrifted.status).toBe(0);
    expect(String(planDrifted.stdout)).toMatch(/^NEXT: stop \(AMBIGUOUS_REVIEW_START:/m);
    expect(String(planDrifted.stdout)).not.toMatch(/^DISPATCH:/m);
    expect(String(planDrifted.stdout)).not.toMatch(/\b(rm|delete|remove)\b/i);

    // Fresh --out pass, standalone render, and Capy pass program all refuse before dispatch.
    const freshOut = path.join(runsRoot, 'fresh-p1');
    const freshPass = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', freshOut, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(freshPass.status).toBe(3);
    expect(String(freshPass.stdout)).toContain('AMBIGUOUS_REVIEW_START:');
    expect(fs.existsSync(freshOut)).toBe(false);

    const directOut = path.join(runsRoot, 'fresh-render');
    const freshRender = f.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'correctness', '--diff-base', f.mergeBase(), '--out', directOut]);
    expect(freshRender.status).toBe(3);
    expect(fs.existsSync(directOut)).toBe(false);

    const h = host(f.dir, f.env);
    const capyBlocked = await runPass(h, { base: 'main', out: path.join(runsRoot, 'capy-fresh'), pass: 'p1', planFlags: ['--gate-tagged', '0'] });
    expect(capyBlocked).toContain('STOP: AMBIGUOUS_REVIEW_START:');
    expect(h.creates).toHaveLength(0);

    // Fresh run attempting to use an UNRELATED manifest (different token / copied dir / empty ledger) is refused.
    const unrelatedDir = path.join(runsRoot, 'unrelated-p1');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    const unrelatedObj = JSON.parse(fs.readFileSync(origManifest, 'utf8'));
    unrelatedObj.out = unrelatedDir;
    unrelatedObj.ledger = path.join(unrelatedDir, 'review-ledger.jsonl');
    unrelatedObj.log_starts = { 'pass:review': '11111111-1111-4111-8111-111111111111' };
    fs.writeFileSync(unrelatedObj.ledger, JSON.stringify({ event: 'rendered', reader: 'specialist/batched' }) + '\n');
    const unrelatedManifest = path.join(unrelatedDir, 'pass-manifest.json');
    fs.writeFileSync(unrelatedManifest, JSON.stringify(unrelatedObj));
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', unrelatedDir, '--pass', 'p1']).status).toBe(3);
    expect(f.run('gstack-review-dispatch', ['stage', '--manifest', unrelatedManifest, '--stage', 'voices']).status).toBe(3);

    // Copied manifest whose out !== dirname is refused even if it copied log_starts.
    const copiedDir = path.join(runsRoot, 'copied-p1');
    fs.mkdirSync(copiedDir, { recursive: true });
    const copiedManifest = path.join(copiedDir, 'pass-manifest.json');
    fs.copyFileSync(origManifest, copiedManifest);
    expect(f.run('gstack-review-dispatch', ['stage', '--manifest', copiedManifest, '--stage', 'voices']).status).toBe(3);

    // Resuming the ORIGINAL matching manifest (matching out, valid diff_base, real rendered ledger, matching token) succeeds.
    const resumeOrig = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', origOut, '--pass', 'p1']);
    expect(resumeOrig.status, String(resumeOrig.stdout) + String(resumeOrig.stderr)).toBe(0);
    expect(String(resumeOrig.stdout)).toContain('resumed');
    const stageOrig = f.run('gstack-review-dispatch', ['stage', '--manifest', origManifest, '--stage', 'voices']);
    expect(stageOrig.status, String(stageOrig.stdout) + String(stageOrig.stderr)).toBe(0);

    // Finishing the original pass consumes the start token and records verified round 1.
    const finOrig = f.run('gstack-review-log', [
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] }),
      '--finish', startToken,
    ]);
    expect(finOrig.status, String(finOrig.stderr)).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);
    expect(readBranchRoundSummary(f.dir, f.env)!.unconsumed_starts).toEqual([]);

    // 3. Newer timestamp or same tree alone NEVER dismisses an unmatched start after a completed round.
    const strayStart = f.run('gstack-review-log', ['--start', 'review']);
    expect(strayStart.status).toBe(0);
    const strayTok = String(strayStart.stdout).trim();
    // Even if its timestamp is backdated before Round 1 AND shares the exact same wtree, it MUST still fail closed.
    const strayFile = readBranchRoundSummary(f.dir, f.env)!.unconsumed_starts[0]!.file;
    const strayJson = JSON.parse(fs.readFileSync(strayFile, 'utf8'));
    strayJson.started_at = '2020-01-01T00:00:00.000Z';
    fs.writeFileSync(strayFile, JSON.stringify(strayJson));
    const afterSameTree = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterSameTree.rounds).toBe(1);
    expect(afterSameTree.unconsumed_starts.map(s => s.token)).toEqual([strayTok]);
    const planAfterRound1 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(planAfterRound1.status).toBe(0);
    expect(String(planAfterRound1.stdout)).toMatch(/^NEXT: stop \(AMBIGUOUS_REVIEW_START:/m);
    expect(String(planAfterRound1.stdout)).not.toMatch(/^DISPATCH:/m);
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p2-blocked'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(3);

    // 4. Post-upgrade legitimate start + resume on a fresh branch is NOT self-blocked.
    f.git('checkout', '-qb', 'feat-legit-start', 'main');
    f.commitFile('src/c.ts', 'export const c = 1;\n', 'feat: legit start');
    const legitOut = path.join(runsRoot, 'legit-p1');
    const legitHost = host(f.dir, f.env);
    const legitRes = await runPass(legitHost, { base: 'main', out: legitOut, pass: 'p1', logStart: ['review'], planFlags: ['--gate-tagged', '0'] });
    expect(legitRes).toContain('REVIEW_LOG_START: review token=');
    expect(legitRes).toContain('NEXT: judge (Phase 4)');
    // The pass's own start token is bound to its recorded round manifest -> NOT in unconsumed_starts, resume allowed.
    expect(readBranchRoundSummary(f.dir, f.env)!.unconsumed_starts).toEqual([]);
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', legitOut, '--pass', 'p1']).status).toBe(0);

    // 5. 2 finished rounds + partial unlogged pass (1 output + unmatched start on same tree) fails closed on the start, never on the count.
    f.git('checkout', '-qb', 'feat-two-plus-partial', 'main');
    f.commitFile('src/d.ts', 'export const d = 1;\n', 'feat: r1');
    f.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/d.ts:1:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    f.commitFile('src/d.ts', 'export const d = 2;\n', 'fix: r2');
    f.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, findings: [] });
    const partialStart = f.run('gstack-review-log', ['--start', 'review']);
    expect(partialStart.status).toBe(0);
    const partialSummary = readBranchRoundSummary(f.dir, f.env)!;
    expect(partialSummary.rounds).toBe(2);
    expect(partialSummary.unconsumed_starts).toHaveLength(1);
    const partialBlocked = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p3-partial'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(partialBlocked.status).toBe(3);
    expect(String(partialBlocked.stdout)).not.toContain('PR_ROUND_CAP:');
    expect(String(partialBlocked.stdout)).toContain('AMBIGUOUS_REVIEW_START:');

    // Non-dispatch audit-only passes (Step 14.5 docs audit) are never blocked by unconsumed review starts.
    const auditPrompt = path.join(runsRoot, 'docs-audit-prompt.md');
    const auditExtras = path.join(runsRoot, 'docs-audit-extras.json');
    fs.writeFileSync(auditPrompt, 'Audit docs freshness only.\n');
    fs.writeFileSync(auditExtras, JSON.stringify([{ name: 'docs', prompt_file: auditPrompt }]));
    const auditPass = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'docs-audit'), '--pass', 'd1', '--audit-only', '--extras', auditExtras]);
    expect(auditPass.status, String(auditPass.stderr)).toBe(0);
    expect(String(auditPass.stdout)).toContain('PASS: audit-only');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
  }, 180_000);

  test('4f: historical finished branch row with same-tree adversarial rows and 4 outputs counts 1 (not 0/3/4) with no fresh-head credit', () => {
    const f = makeFixture('feat-historical-finished');
    const runsRoot = mkTmp('br-cap-hist-');
    const h1 = f.head();
    const t1 = f.tree();

    // Populate historical pre-upgrade finished pass 1 on H1/T1:
    // 1 finished skill=review row (no run ID) + 2 same-tree adversarial-review rows with issues_found + 4 outputs in --out.
    const initial = readBranchRoundSummary(f.dir, f.env)!;
    fs.mkdirSync(path.dirname(initial.review_log), { recursive: true });
    const histRows = [
      {
        skill: 'review', via: 'ship', pass: 1, completed: true, converged: true, status: 'clean',
        issues_found: 0, critical: 0, informational: 0, findings: [],
        review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1 },
        commit: h1.slice(0, 7), commit_full: h1, tree: t1, wtree: t1, timestamp: '2026-12-13T18:00:00.000Z',
      },
      {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', issues_found: 2, critical: 1, informational: 1,
        findings: [{ fingerprint: 'src/a.ts:1:issue-1', severity: 'CRITICAL', action: 'open', blocking: true }],
        commit: h1.slice(0, 7), commit_full: h1, tree: t1, wtree: t1, timestamp: '2026-12-13T18:01:00.000Z',
      },
      {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', issues_found: 2, critical: 1, informational: 1,
        findings: [{ fingerprint: 'src/a.ts:1:issue-2', severity: 'CRITICAL', action: 'open', blocking: true }],
        commit: h1.slice(0, 7), commit_full: h1, tree: t1, wtree: t1, timestamp: '2026-12-13T18:02:00.000Z',
      },
    ];
    fs.writeFileSync(initial.review_log, histRows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const p1Out = path.join(runsRoot, 'p1');
    fs.mkdirSync(p1Out, { recursive: true });
    fs.writeFileSync(path.join(p1Out, 'review-ledger.jsonl'), [1, 2, 3, 4].map(i => JSON.stringify({ event: 'output', reader: `r${i}` })).join('\n') + '\n');

    // At H1 itself: counts 1 (not 0, 3, or 4), zero unconsumed starts, open adversarial blockers prevent false clean credit.
    const atH1 = readBranchRoundSummary(f.dir, f.env)!;
    expect(atH1.rounds).toBe(1);
    expect(atH1.full).toBe(1);
    expect(atH1.unconsumed_starts).toEqual([]);
    expect(atH1.evidence.valid).toBe(false);
    expect(atH1.unresolved_blockers).toEqual(['src/a.ts:1:issue-1', 'src/a.ts:1:issue-2']);

    // Advance to fresh head H2/T2: still counts 1 (not 0/3/4), zero fresh-head credit, plans another full pass.
    const rev2 = f.commitFile('src/a.ts', 'export function value(): number {\n  return 42;\n}\n', 'fix: newer head');
    const atH2 = readBranchRoundSummary(f.dir, f.env)!;
    expect(atH2.rounds).toBe(1);
    expect(atH2.full).toBe(1);
    expect(atH2.unconsumed_starts).toEqual([]);
    expect(atH2.evidence.valid).toBe(false);
    expect(atH2.evidence.invalidated_by_tree_change).toBe(true);
    expect(atH2.evidence.head).toBe(rev2.head);
    expect(atH2.evidence.tree).toBe(rev2.tree);
    expect(atH2.evidence.reviewed_head).toBe(h1);
    expect(atH2.evidence.reviewed_tree).toBe(t1);

    const planH2 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(planH2.status, String(planH2.stderr)).toBe(0);
    expect(String(planH2.stdout)).toContain('pr_rounds=1');
    expect(String(planH2.stdout)).toMatch(/^NEXT: full /m);
    expect(String(planH2.stdout)).not.toContain('full round 2 of 2');
    expect(String(planH2.stdout)).toContain('REVIEW_EVIDENCE: invalidated');

    // Read-only calls on a fresh empty state root write zero slug-cache or repo-identity files into HOME/.gstack or stateRoot.
    const emptyState = mkTmp('br-cap-readonly-');
    const emptyHome = mkTmp('br-cap-ro-home-');
    const roEnv = { ...f.env, GSTACK_STATE_ROOT: emptyState, HOME: emptyHome };
    const roSummary = readBranchRoundSummary(f.dir, roEnv)!;
    expect(roSummary.rounds).toBe(0);
    expect(fs.readdirSync(emptyState)).toEqual([]);
    expect(fs.existsSync(path.join(emptyHome, '.gstack'))).toBe(false);
    const roPlan = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0'], { GSTACK_STATE_ROOT: emptyState, HOME: emptyHome });
    expect(roPlan.status, String(roPlan.stderr)).toBe(0);
    expect(fs.readdirSync(emptyState)).toEqual([]);
    expect(fs.existsSync(path.join(emptyHome, '.gstack'))).toBe(false);

    // A forged voices_only manifest cannot bypass an unconsumed review start token.
    const revStart = f.run('gstack-review-log', ['--start', 'review']);
    expect(revStart.status, String(revStart.stderr)).toBe(0);
    const revTok = String(revStart.stdout).trim();
    const forgedVoicesOut = path.join(runsRoot, 'forged-voices');
    fs.mkdirSync(forgedVoicesOut, { recursive: true });
    const forgedVoicesManifest = path.join(forgedVoicesOut, 'pass-manifest.json');
    fs.writeFileSync(forgedVoicesManifest, JSON.stringify({
      version: 1, pass: 'v1', base: 'main', root: f.dir, out: forgedVoicesOut,
      ledger: path.join(forgedVoicesOut, 'review-ledger.jsonl'),
      diff_base: f.mergeBase(), voices_only: true, log_starts: { 'voices:review': revTok }, readers: [],
    }));
    const forgedVoicesStage = f.run('gstack-review-dispatch', ['stage', '--manifest', forgedVoicesManifest, '--stage', 'voices']);
    expect(forgedVoicesStage.status).toBe(3);
    expect(String(forgedVoicesStage.stdout)).toContain('AMBIGUOUS_REVIEW_START:');
  }, 120_000);

  test('4g: only one incomplete retry on the exact revision is free of a round, edits after a failed pass count it, and post-loop targeted passes stay admitted after two rounds', () => {
    const f = makeFixture('feat-retry-bounds');
    const runsRoot = mkTmp('br-cap-bounds-');

    // Round 1 completes.
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f.logReview({ pass: 1, review_scope: 'frozen', converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/a.ts:1:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const rev1 = f.head();
    f.commitFile('src/a.ts', 'export function value(): number {\n  return 20;\n}\n', 'fix: r1');

    // Round 2 starts, then fails a specialist reader.
    const p2Out = path.join(runsRoot, 'p2');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1]).status).toBe(0);
    const failFirstSpecialist = (outDir: string) => {
      const mf = path.join(outDir, 'pass-manifest.json');
      const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
      const spec = m.readers.find((r: any) => r.stage === 'specialists');
      expect(spec).toBeDefined();
      expect(f.run('gstack-review-dispatch', ['mark', '--manifest', mf, '--reader', spec.reader, '--state', 'intent']).status).toBe(0);
      expect(f.run('gstack-review-dispatch', ['mark', '--manifest', mf, '--reader', spec.reader, '--state', 'created', '--path', '1']).status).toBe(0);
      expect(f.run('gstack-review-dispatch', ['mark', '--manifest', mf, '--reader', spec.reader, '--state', 'failed', '--error', 'crash']).status).toBe(0);
    };
    failFirstSpecialist(p2Out);

    // First retry on the exact same revision is admitted (ROUND_RETRY).
    const p2r1Out = path.join(runsRoot, 'p2-retry-1');
    const r1 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2r1Out, '--pass', 'p2r1', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1]);
    expect(r1.status, String(r1.stdout) + String(r1.stderr)).toBe(0);
    expect(String(r1.stdout)).toContain('ROUND_RETRY:');

    // If that retry ALSO fails, retry budget (MAX_INCOMPLETE_RETRIES=1) is exhausted: Round 2 now counts and a 2nd retry is an ordinary counted round.
    failFirstSpecialist(p2r1Out);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    const p2r2Out = path.join(runsRoot, 'p2-retry-2');
    const r2 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2r2Out, '--pass', 'p2r2', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1]);
    expect(r2.status, String(r2.stdout) + String(r2.stderr)).toBe(0);
    expect(String(r2.stdout)).not.toContain('ROUND_RETRY:');
    expect(fs.existsSync(path.join(p2r2Out, 'pass-manifest.json'))).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(3);

    // Separate branch: failing Round 2 then committing a new edit counts failed Round 2 and admits a fresh normal round.
    f.git('checkout', '-qb', 'feat-fail-then-edit', 'main');
    f.commitFile('src/e.ts', 'export const e = 1;\n', 'feat: e1');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'e-p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f.logReview({ pass: 1, review_scope: 'frozen', converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/e.ts:1:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const eRev1 = f.head();
    f.commitFile('src/e.ts', 'export const e = 2;\n', 'fix: e2');
    const eP2Out = path.join(runsRoot, 'e-p2');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', eP2Out, '--pass', 'p2', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', eRev1]).status).toBe(0);
    failFirstSpecialist(eP2Out);
    // Commit a small edit instead of retrying on the same revision -> failed Round 2 now counts.
    f.commitFile('src/e.ts', 'export const e = 3;\n', 'chore: tweak after fail');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    const eP3Out = path.join(runsRoot, 'e-p3');
    const eP3 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', eP3Out, '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(eP3.status, String(eP3.stdout) + String(eP3.stderr)).toBe(0);
    expect(String(eP3.stdout)).not.toContain('ROUND_RETRY:');
    expect(fs.existsSync(path.join(eP3Out, 'pass-manifest.json'))).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(3);

    // Separate branch after 2 rounds: a post-loop docs-only edit triggering NEXT: targeted dispatches without a refusal or extra rounds.
    f.git('checkout', '-qb', 'feat-targeted-at-cap', 'main');
    f.commitFile('lib/billing.ts', 'export function charge(cents: number) { return cents * 100; }\n', 'feat: billing');
    f.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ fingerprint: 'lib/billing.ts:1:money', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    f.commitFile('lib/billing.ts', 'export function charge(cents: number) { return cents; }\n', 'fix: billing');
    const cleanHead = f.head();
    const cleanPlan = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']);
    expect(cleanPlan.status, String(cleanPlan.stderr)).toBe(0);
    const ranPatch = JSON.parse(String(cleanPlan.stdout)).targeted.targeted_patch_id as string;
    f.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, findings: [] });
    f.commitFile('docs/billing.md', '# Billing\n\ncharge() now caps spend at $30 per run.\n', 'docs: clarify billing cap');
    const planT = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', cleanHead, '--targeted-ran', ranPatch]);
    expect(planT.status, String(planT.stderr)).toBe(0);
    expect(String(planT.stdout)).toMatch(/^NEXT: targeted /m);
    const tOut = path.join(runsRoot, 'targeted-at-cap');
    const passT = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', tOut, '--pass', 't1', '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', cleanHead, '--targeted-ran', ranPatch]);
    expect(passT.status, String(passT.stdout) + String(passT.stderr)).toBe(0);
    expect(String(passT.stdout)).toContain('MANIFEST: file=');
    // Resuming and staging that targeted manifest also succeeds, and rounds/stops remain clean.
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', tOut, '--pass', 't1']).status).toBe(0);
    expect(f.run('gstack-review-dispatch', ['stage', '--manifest', path.join(tOut, 'pass-manifest.json'), '--stage', 'voices']).status).toBe(0);
    const renderT = f.run('gstack-review-dispatch', ['render', '--role', 'targeted', '--classes', 'money', '--base', 'main', '--diff-base', f.mergeBase(), '--out', path.join(runsRoot, 'render-targeted')]);
    expect(renderT.status, String(renderT.stdout) + String(renderT.stderr)).toBe(0);
    const afterT = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterT.rounds).toBe(2);
    expect(afterT.stops).toEqual([]);
  }, 180_000);

  test('4h: incomplete review rows never earn clean credit, ruled dispatch refusals unblock receipt/queue, and multi-head receipt writes do not double-count rounds', () => {
    const f = makeFixture('feat-round1-fixes');
    const runsRoot = mkTmp('br-cap-r1-');

    // 1. Unavailable/incomplete or unverified-binding review-log rows with 0 open findings NEVER earn clean credit.
    f.logReview({ pass: 1, review_scope: 'frozen', completed: false, converged: false, status: 'unavailable', issues_found: 0, critical: 0, findings: [] });
    const afterUnavail = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterUnavail.rounds).toBe(1);
    expect(afterUnavail.records[0]?.status).toBe('stopped');
    expect(afterUnavail.evidence.valid).toBe(false);
    f.git('checkout', '-qb', 'feat-unverified-binding', 'main');
    f.commitFile('src/u.ts', 'export const u = 1;\n', 'feat: u1');
    // Tokenless completed via:ship review write fails closed with REVIEW_FINISH_TOKEN_MISSING (zero uncaptured row written).
    const payloadUnver = JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] });
    const tokenlessLog = f.run('gstack-review-log', [payloadUnver]);
    expect(tokenlessLog.status).toBe(1);
    expect(String(tokenlessLog.stderr)).toContain('REVIEW_FINISH_TOKEN_MISSING');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(0);
    // Defense-in-depth: an unresolvable --finish UUID still writes an uncaptured binding that never earns clean credit.
    const unboundLog = f.run('gstack-review-log', ['--finish', '00000000-0000-4000-8000-000000000000', payloadUnver]);
    expect(unboundLog.status, String(unboundLog.stderr)).toBe(0);
    const afterUnver = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterUnver.records[0]?.status).toBe('stopped');
    expect(afterUnver.evidence.valid).toBe(false);

    // Round 2 finding: a --finish-verified row that omits completed/converged or status fails closed (never clean credit).
    f.git('checkout', '-qb', 'feat-missing-flags', 'main');
    f.commitFile('src/m.ts', 'export const m = 1;\n', 'feat: m1');
    const stMiss = f.run('gstack-review-log', ['--start', 'review']);
    expect(stMiss.status).toBe(0);
    const finMiss = f.run('gstack-review-log', [JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', issues_found: 0, findings: [] }), '--finish', String(stMiss.stdout).trim()]);
    expect(finMiss.status, String(finMiss.stderr)).toBe(0);
    const afterMiss = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterMiss.rounds).toBe(1);
    expect(afterMiss.records[0]?.status).toBe('stopped');
    expect(afterMiss.evidence.valid).toBe(false);

    // 2. Multi-head 1-pass + stamp commit receipt write does not double-count into 2 rounds.
    f.git('checkout', '-qb', 'feat-receipt-count', 'main');
    f.commitFile('src/r.ts', 'export const r = 1;\n', 'feat: r1');
    expect(f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'rc-run-1']).status).toBe(0);
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'rc-p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f.logReview({ pass: 1, review_scope: 'frozen', completed: true, converged: true, status: 'clean', issues_found: 0, findings: [] });
    f.commitFile('docs/note.md', '# Note\n', 'chore: stamp');
    const body1 = path.join(runsRoot, 'body-rc1.md');
    fs.writeFileSync(body1, '## Summary\n\nOne-pass change.\n');
    expect(f.run('gstack-ship-receipt', [
      'write', '--pr', '88', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--run', 'rc-run-1', '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1, open: [] }),
      '--body', body1,
    ]).status).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);

    // 3. Round 2 with open blocker -> attempted dispatch on the unfixed head writes cap-refusal -> owner rules every blocker -> receipt write/verify unblock.
    const f3 = makeFixture('feat-cap-refusal-ruled');
    f3.commitFile('src/k.ts', 'export const k = 1;\n', 'feat: k1');
    expect(f3.run('gstack-ship-preflight', ['--base', 'main', '--run', 'cr-run-1']).status).toBe(0);
    expect(f3.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'cr', 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f3.logReview({ pass: 1, review_scope: 'frozen', completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/k.ts:1:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const kRev1 = f3.head();
    const kRev2 = f3.commitFile('src/k.ts', 'export const k = 2;\n', 'fix: k2');
    expect(f3.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'cr', 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', kRev1]).status).toBe(0);
    f3.logReview({ pass: 2, review_scope: 'frozen', completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/k.ts:1:bug', severity: 'CRITICAL', action: 'open', blocking: true }] });

    // Attempt 3rd dispatch BEFORE recording owner ruling -> persists source='cap-refusal' stop.
    const capRef = f3.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'cr', 'p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(capRef.status).toBe(3);
    expect(String(capRef.stdout)).toContain('open blockers on reviewed HEAD must be fixed in a new commit');
    expect(readBranchRoundSummary(f3.dir, f3.env)!.stops.some(s => s.source === 'cap-refusal')).toBe(true);

    // Owner rules the blocker via gstack-approvals rule -> receipt write & verify unblock cleanly.
    const ruled = f3.run('gstack-approvals', [
      'rule', '--finding', 'src/k.ts:1:bug', '--head', kRev2.head,
      '--reason', 'accepted after cap refusal', '--words', 'ship with ruled note', '--by', 'Owner',
      '--owner-ref', 'PR-89:issuecomment-2001',
    ]);
    expect(ruled.status, String(ruled.stderr)).toBe(0);
    const rulingLine = String(f3.run('gstack-approvals', ['rulings']).stdout).trim();
    const bodyRuled = path.join(runsRoot, 'body-cr-ruled.md');
    fs.writeFileSync(bodyRuled, `## Summary\n\nChange.\n\n${rulingLine}\n`);
    const writeAfterCapRefusal = f3.run('gstack-ship-receipt', [
      'write', '--pr', '89', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--run', 'cr-run-2', '--review-loop', JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, rounds: 2, open: ['src/k.ts:1:bug'] }),
      '--body', bodyRuled,
    ]);
    expect(writeAfterCapRefusal.status, String(writeAfterCapRefusal.stderr)).toBe(0);
    expect(f3.run('gstack-ship-receipt', ['verify', '--body', bodyRuled]).status).toBe(0);
    // Multi-head 2-pass receipt write at H2 does not double-count into 3 rounds.
    expect(readBranchRoundSummary(f3.dir, f3.env)!.rounds).toBe(2);

    // Negative control: scope drift recorded on the last review blocks an unreviewed edit H3 even though H2's blocker was ruled.
    markScopeDrift(f3);
    f3.commitFile('src/k.ts', 'export const k = 3;\n', 'feat: unreviewed k3');
    expect(f3.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'cr', 'p4'), '--pass', 'p4', '--', '--gate-tagged', '0']).status).toBe(3);
    const writeUnreviewed = f3.run('gstack-ship-receipt', [
      'write', '--pr', '89', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--run', 'cr-run-3', '--review-loop', JSON.stringify({ passes: 2, blocking_found: 0, deferred: 0, rounds: 2, open: [] }),
      '--body', bodyRuled,
    ]);
    expect(writeUnreviewed.status).toBe(3);
  }, 180_000);

  test('4i: fresh worker with PR-history-only rounds dispatches on the count and blocks before launch on a recorded PR stop (including omitted planFlags via live callers); 1-prior-round carry/restart preserves same-round completion, targeted-only passes, and exact dispatch count', async () => {
    const runsRoot = mkTmp('br-cap-4i-');

    // A. Fresh worker (absent local state) reading real PR body with 2 prior full rounds via gstack-ship-receipt history.
    const f2 = makeFixture('feat-fresh-pr-2of2');
    const prBody2 = path.join(runsRoot, 'pr-body-2.md');
    const r1 = { head: '1'.repeat(40), run: 'old-run-1', review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 } };
    const r2 = { head: '2'.repeat(40), run: 'old-run-2', review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 } };
    fs.writeFileSync(prBody2, `## Summary\n\nPrior runs.\n\n\`\`\`gstack-ship-receipt\n${JSON.stringify({ schema_version: 1, ...r2 })}\n\`\`\`\n\n\`\`\`gstack-receipt-runs\n${JSON.stringify(r1)}\n\`\`\`\n`);
    const hist2 = f2.run('gstack-ship-receipt', ['history', '--body', prBody2, '--pr', '91']);
    expect(hist2.status).toBe(0);
    expect(String(hist2.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');
    expect(readBranchRoundSummary(f2.dir, f2.env)!.rounds).toBe(0);

    // Two prior rounds from PR history plan another full pass, with no stale clean credit.
    const planFresh2 = f2.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2', '--json']);
    expect(planFresh2.status).toBe(0);
    const pj2 = JSON.parse(String(planFresh2.stdout));
    expect(pj2.next.step).toBe('full');
    expect(pj2.next.reason).not.toContain('PR_ROUND_CAP');
    expect(pj2.dispatches.map((d: { role: string }) => d.role)).toContain('specialist');
    expect(pj2.branch_round_cap.blocked).toBe(false);
    expect(pj2.branch_round_cap.cap).toBeNull();
    expect(pj2.branch_round_cap.rounds).toBe(2);
    expect(pj2.review_evidence.valid).toBe(false);

    // Dispatch pass is admitted and persists the external prior floor, so a later bare call keeps the full count.
    const outFresh2 = path.join(runsRoot, 'fresh2-p1');
    const dispFresh2 = f2.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outFresh2, '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']);
    expect(dispFresh2.status, String(dispFresh2.stdout) + String(dispFresh2.stderr)).toBe(0);
    expect(fs.existsSync(path.join(outFresh2, 'pass-manifest.json'))).toBe(true);
    expect(readBranchRoundSummary(f2.dir, f2.env)!.rounds).toBe(3);
    f2.logReview({ pass: 1 });
    f2.commitFile('src/after-fresh2.ts', 'export const afterFresh2 = true;\n', 'feat: edit after the carried review');
    const bareAfter2 = f2.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'fresh2-bare'), '--pass', 'p2', '--', '--gate-tagged', '0']);
    expect(bareAfter2.status, String(bareAfter2.stdout) + String(bareAfter2.stderr)).toBe(0);
    expect(fs.existsSync(path.join(runsRoot, 'fresh2-bare', 'pass-manifest.json'))).toBe(true);
    expect(readBranchRoundSummary(f2.dir, f2.env)!.rounds).toBe(4);

    // Round 3 regression: an in-flight pass-1 --start review on a fresh checkout stays accepted at any prior round count.
    const fStart = makeFixture('feat-fresh-inflight-prior1');
    const tok1 = fStart.run('gstack-review-log', ['--start', 'review']);
    expect(tok1.status).toBe(0);
    const planInFlight = fStart.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']);
    expect(planInFlight.status, String(planInFlight.stderr)).toBe(0);
    expect(String(planInFlight.stdout)).toContain('ACTIVE_REVIEW_START:');
    expect(String(planInFlight.stdout)).not.toContain('AMBIGUOUS_REVIEW_START:');
    const planTwoPriorStart = fStart.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']);
    expect(planTwoPriorStart.status).toBe(0);
    expect(String(planTwoPriorStart.stdout)).toContain('ACTIVE_REVIEW_START:');
    expect(String(planTwoPriorStart.stdout)).not.toContain('AMBIGUOUS_REVIEW_START:');
    const startDispOut = path.join(runsRoot, 'inflight-prior1-unmatched');
    const dispInFlight = fStart.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', startDispOut, '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']);
    expect(dispInFlight.status).toBe(3);
    expect(String(dispInFlight.stdout)).toContain('AMBIGUOUS_REVIEW_START:');
    expect(fs.existsSync(path.join(startDispOut, 'pass-manifest.json'))).toBe(false);

    // B. Fresh worker with 1 prior full round in PR history: admits round 2 once, allows same-round stage completion, and blocks further dispatch on scope drift across old & fresh run IDs and stale/updated PR flags without double-counting.
    const f1 = makeFixture('feat-fresh-pr-1of2');
    f1.commitFile('src/billing.ts', 'export function charge(cents: number) { return cents * 100; }\n', 'feat: add billing charge');
    expect(f1.run('gstack-ship-preflight', ['--base', 'main', '--run', 'fresh-run-1']).status).toBe(0);
    let actualDispatches = 0;
    const out1 = path.join(runsRoot, 'fresh1-p1');
    const disp1 = f1.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out1, '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']);
    expect(disp1.status, String(disp1.stderr)).toBe(0);
    if (fs.existsSync(path.join(out1, 'pass-manifest.json'))) actualDispatches++;
    expect(actualDispatches).toBe(1);
    expect(readBranchRoundSummary(f1.dir, f1.env)!.rounds).toBe(2);

    // Same-round completion (manifest resume + stage rendering) works cleanly after two rounds.
    expect(f1.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out1, '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    expect(f1.run('gstack-review-dispatch', ['stage', '--manifest', path.join(out1, 'pass-manifest.json'), '--stage', 'voices']).status).toBe(0);
    const rev1 = f1.head();
    f1.logReview({ pass: 1, review_scope: 'frozen', completed: true, converged: true, status: 'clean', issues_found: 0, findings: [] });
    expect(readBranchRoundSummary(f1.dir, f1.env)!.rounds).toBe(2);

    // Valid post-loop targeted-only check stays admitted after two rounds.
    const oldPatch = JSON.parse(String(f1.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout)).targeted.targeted_patch_id;
    f1.commitFile('docs/billing.md', '# Billing\n\ncharge() now caps spend at 50 USD.\n', 'docs: add billing claim');
    const targetedOut = path.join(runsRoot, 'fresh1-targeted');
    const dispT = f1.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', targetedOut, '--pass', 'pt', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1', '--pass', '1', '--last', 'full', '--adversarial-ran', '--range-base', rev1, '--targeted-ran', oldPatch]);
    expect(dispT.status, String(dispT.stderr)).toBe(0);
    expect(String(dispT.stdout)).toMatch(/^NEXT: targeted /m);
    expect(readBranchRoundSummary(f1.dir, f1.env)!.rounds).toBe(2);

    // Restart attempts with old run ID, fresh run ID, stale --prior-rounds 1, updated --prior-rounds 2, and bare call all refuse on recorded scope drift (0 extra full dispatches).
    markScopeDrift(f1);
    for (const [idx, extra] of [
      ['stale-same', ['--prior-rounds', '1', '--prior-full', '1']],
      ['updated-fresh', ['--prior-rounds', '2', '--prior-full', '2']],
      ['bare-fresh', []],
    ] as const) {
      const tryOut = path.join(runsRoot, `fresh1-try-${idx}`);
      const res = f1.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', tryOut, '--pass', `p-${idx}`, '--', '--gate-tagged', '0', ...extra]);
      expect(res.status, `attempt ${idx}`).toBe(3);
      expect(String(res.stdout), `attempt ${idx}`).toContain(SCOPE_DRIFT);
      if (fs.existsSync(path.join(tryOut, 'pass-manifest.json'))) actualDispatches++;
    }
    expect(actualDispatches).toBe(1);
    expect(readBranchRoundSummary(f1.dir, f1.env)!.rounds).toBe(2);

    // C. Live callers with omitted planFlags ([]) on hosted GitHub remote with an open PR whose last run recorded a scope-drift stop:
    //    (C1) gstack-ship-preflight persists PR history so a later bare plan keeps the count, and runPass(planFlags:[]) / bare dispatch refuse when gh later fails;
    //    (C2) direct runPass(planFlags:[]) and direct render WITHOUT prior preflight still discover the stop and persist PR history before launching any subagent or manifest.
    const prStop = (head: string, run: string) => JSON.stringify({ head, run, mark: 'stop', reason: `PR_ROUND_CAP: convergence stopped (stop_captain_rescope: ${SCOPE_DRIFT})` });
    const prBodyJson = path.join(runsRoot, 'pr-body-live.json');
    fs.writeFileSync(prBodyJson, JSON.stringify({ body: fs.readFileSync(prBody2, 'utf8').replace(`${JSON.stringify(r1)}\n`, `${JSON.stringify(r1)}\n${prStop(r2.head, r2.run)}\n`) }));
    const wireHostedPr = (fx: Fixture, prNumber: string) => {
      const ghUrl = 'https://github.com/fx/fx.git';
      fx.git('config', `url.${fx.bare}.insteadOf`, ghUrl);
      fx.git('config', 'remote.origin.url', ghUrl);
      const stubDir = mkTmp('br-cap-gh-stub-');
      fs.writeFileSync(
        path.join(stubDir, 'gh'),
        `#!/bin/sh\ncase "$*" in *"pr view"*) cat '${prBodyJson}';; *"pr list"*) echo ${prNumber};; *) exit 1;; esac\n`,
        { mode: 0o755 },
      );
      return { stubDir, envWithGh: { ...fx.env, PATH: stubDir + path.delimiter + (fx.env.PATH ?? '') } };
    };

    // C1: preflight -> gh starts failing -> live Capy runPass with planFlags:[] + bare dispatch pass refuse (0 subagents, 0 manifests); the bare plan keeps the persisted count.
    const fLive1 = makeFixture('feat-live-preflight-omit-flags');
    const { stubDir: stubLive1, envWithGh: envLive1 } = wireHostedPr(fLive1, '92');
    const pfLive = fLive1.run('gstack-ship-preflight', ['--base', 'main'], { PATH: envLive1.PATH! });
    expect(pfLive.status, String(pfLive.stdout) + String(pfLive.stderr)).toBe(0);
    expect(String(pfLive.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');
    expect(readBranchRoundSummary(fLive1.dir, fLive1.env)!.rounds).toBe(2);
    // Run live Capy pass program with gh failing and WITH omitted planFlags: []!
    fs.writeFileSync(path.join(stubLive1, 'gh'), '#!/bin/sh\necho "gh: lookup failed" >&2\nexit 1\n', { mode: 0o755 });
    const hLive1 = host(fLive1.dir, envLive1);
    const live1Out = path.join(runsRoot, 'live1-capy-omit');
    const capyLive1 = await runPass(hLive1, { base: 'main', out: live1Out, pass: 'p1', planFlags: [] });
    expect(capyLive1).toContain('STOP: PR_HISTORY_UNAVAILABLE:');
    expect(hLive1.creates).toHaveLength(0);
    expect(fs.existsSync(path.join(live1Out, 'pass-manifest.json'))).toBe(false);
    const barePlan1 = String(fLive1.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0'], { PATH: envLive1.PATH! }).stdout);
    expect(barePlan1).toContain('pr_rounds=2');
    const bareDisp1 = fLive1.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'live1-disp-omit'), '--pass', 'p2', '--', '--gate-tagged', '0'], { PATH: envLive1.PATH! });
    expect(bareDisp1.status).toBe(3);
    expect(fs.existsSync(path.join(runsRoot, 'live1-disp-omit', 'pass-manifest.json'))).toBe(false);

    // C2: NO prior preflight -> direct live Capy runPass with planFlags: [] discovers the PR stop, persists PR history, and blocks (0 subagents, 0 manifests).
    const fLive2 = makeFixture('feat-live-direct-omit-flags');
    const { envWithGh: envLive2 } = wireHostedPr(fLive2, '93');
    expect(readBranchRoundSummary(fLive2.dir, fLive2.env)!.rounds).toBe(0);
    const hLive2 = host(fLive2.dir, envLive2);
    const live2Out = path.join(runsRoot, 'live2-capy-direct');
    const capyLive2 = await runPass(hLive2, { base: 'main', out: live2Out, pass: 'p1', planFlags: [] });
    expect(capyLive2).toContain('STOP: PR_ROUND_CAP:');
    expect(hLive2.creates).toHaveLength(0);
    expect(fs.existsSync(path.join(live2Out, 'pass-manifest.json'))).toBe(false);
    expect(readBranchRoundSummary(fLive2.dir, fLive2.env)!.rounds).toBe(2);
    expect(String(fLive2.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']).stdout)).toMatch(/^NEXT: stop \(PR_ROUND_CAP:/m);

    // C3: NO prior preflight -> direct bare gstack-review-dispatch render discovers the PR stop and refuses (exit 3, 0 prompts).
    const fLive3 = makeFixture('feat-live-direct-render');
    const { envWithGh: envLive3 } = wireHostedPr(fLive3, '94');
    const live3Out = path.join(runsRoot, 'live3-render');
    const rendLive3 = fLive3.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'correctness', '--base', 'main', '--diff-base', fLive3.mergeBase(), '--out', live3Out], { PATH: envLive3.PATH! });
    expect(rendLive3.status).toBe(3);
    expect(String(rendLive3.stdout)).toContain('PR_ROUND_CAP:');
    expect(fs.existsSync(live3Out)).toBe(false);
    expect(readBranchRoundSummary(fLive3.dir, fLive3.env)!.rounds).toBe(2);

    // C4 (R4 G3): persist failure on known PR history (both unwritable state path and held gate lock) MUST fail closed across preflight, live runPass(planFlags:[]), and render.
    const fLock = makeFixture('feat-live-persist-fail');
    const { envWithGh: envLock } = wireHostedPr(fLock, '95');
    const badStateFile = path.join(runsRoot, 'not-a-dir-state');
    fs.writeFileSync(badStateFile, 'blocked');
    const pfPersistFail = fLock.run('gstack-ship-preflight', ['--base', 'main'], { PATH: envLock.PATH!, GSTACK_STATE_ROOT: badStateFile });
    expect(pfPersistFail.status).toBe(3);
    expect(String(pfPersistFail.stdout)).toContain('could not persist PR #95 review history');
    const rendPersistFail = fLock.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'correctness', '--base', 'main', '--diff-base', fLock.mergeBase(), '--out', path.join(runsRoot, 'lock-render')], { PATH: envLock.PATH!, GSTACK_STATE_ROOT: badStateFile });
    expect(rendPersistFail.status).toBe(3);
    expect(String(rendPersistFail.stdout)).toContain('STOP_RECORD: reason=PR_HISTORY_PERSIST_FAILED');
    expect(fs.existsSync(path.join(runsRoot, 'lock-render'))).toBe(false);
    // Simulate a held .git/gstack-gate-disposition.lock during live Capy runPass(planFlags:[]): must STILL refuse before launch.
    const gateLockDir = path.join(fLock.dir, '.git', 'gstack-gate-disposition.lock');
    fs.mkdirSync(gateLockDir);
    try {
      const hLock = host(fLock.dir, envLock);
      const lockOut = path.join(runsRoot, 'lock-capy');
      const capyLock = await runPass(hLock, { base: 'main', out: lockOut, pass: 'p1', planFlags: [] });
      expect(capyLock).toContain('STOP: PR_HISTORY_PERSIST_FAILED:');
      expect(hLock.creates).toHaveLength(0);
      expect(fs.existsSync(path.join(lockOut, 'pass-manifest.json'))).toBe(false);
    } finally {
      fs.rmSync(gateLockDir, { recursive: true, force: true });
    }

    // C5 (R4 G4 + passes=0, rounds=2): persisted 1-round PR history followed by a remote cross-worker bump to 2 rounds (passes=0, rounds=2) and a recorded stop, with omitted planFlags:[] MUST block without preflight.
    const fBump = makeFixture('feat-live-cross-worker-bump');
    const prBodyDynamic = path.join(runsRoot, 'pr-body-bump.json');
    const outPass1Body = `## Summary\n\nOne outside-only pass.\n\n\`\`\`gstack-ship-receipt\n${JSON.stringify({ schema_version: 1, head: '1'.repeat(40), run: 'w1', review_loop: { passes: 0, blocking_found: 0, deferred: 0, rounds: 1 } })}\n\`\`\`\n`;
    const outPass2Body = `## Summary\n\nTwo outside-only passes.\n\n\`\`\`gstack-ship-receipt\n${JSON.stringify({ schema_version: 1, head: '2'.repeat(40), run: 'w2', review_loop: { passes: 0, blocking_found: 0, deferred: 0, rounds: 2 } })}\n\`\`\`\n`;
    fs.writeFileSync(prBodyDynamic, JSON.stringify({ body: outPass1Body }));
    const ghUrlBump = 'https://github.com/fx/fx.git';
    fBump.git('config', `url.${fBump.bare}.insteadOf`, ghUrlBump);
    fBump.git('config', 'remote.origin.url', ghUrlBump);
    const bumpStubDir = mkTmp('br-cap-gh-bump-');
    fs.writeFileSync(path.join(bumpStubDir, 'gh'), `#!/bin/sh\ncase "$*" in *"pr view"*) cat '${prBodyDynamic}';; *"pr list"*) echo 96;; *) exit 1;; esac\n`, { mode: 0o755 });
    const envBump = { ...fBump.env, PATH: bumpStubDir + path.delimiter + (fBump.env.PATH ?? '') };
    const pfBump1 = fBump.run('gstack-ship-preflight', ['--base', 'main'], { PATH: envBump.PATH! });
    expect(pfBump1.status, String(pfBump1.stderr)).toBe(0);
    expect(String(pfBump1.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 1 --prior-full 1');
    expect(readBranchRoundSummary(fBump.dir, fBump.env)!.rounds).toBe(1);
    // Remote worker bumps PR body from 1 to 2 rounds (passes=0, rounds=2) and records its stop; this checkout skips preflight and omits planFlags:[].
    fs.writeFileSync(prBodyDynamic, JSON.stringify({ body: `${outPass2Body}\n\`\`\`gstack-receipt-runs\n${prStop('2'.repeat(40), 'w2')}\n\`\`\`\n` }));
    const hBump = host(fBump.dir, envBump);
    const bumpOut = path.join(runsRoot, 'bump-capy');
    const capyBump = await runPass(hBump, { base: 'main', out: bumpOut, pass: 'p1', planFlags: [] });
    expect(capyBump).toContain('STOP: PR_ROUND_CAP:');
    expect(hBump.creates).toHaveLength(0);
    expect(fs.existsSync(path.join(bumpOut, 'pass-manifest.json'))).toBe(false);
    expect(readBranchRoundSummary(fBump.dir, fBump.env)!.rounds).toBe(2);

    // C6: Fresh holder reading PR body with passes=0, rounds=2 preserves cumulative 2 without double-counting and dispatches the third round.
    const fFreshZeroPass = makeFixture('feat-fresh-passes0-rounds2');
    const prBodyZeroPass = path.join(runsRoot, 'pr-body-passes0-rounds2.md');
    fs.writeFileSync(prBodyZeroPass, outPass2Body);
    const histZeroPass = fFreshZeroPass.run('gstack-ship-receipt', ['history', '--body', prBodyZeroPass, '--pr', '97']);
    expect(histZeroPass.status).toBe(0);
    expect(String(histZeroPass.stdout)).toMatch(/^PR_REVIEW_HISTORY: pr=#97 rounds=2 full=2 /m);
    expect(String(histZeroPass.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');
    const dispZeroPass = fFreshZeroPass.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'zero-pass-try'), '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']);
    expect(dispZeroPass.status, String(dispZeroPass.stdout) + String(dispZeroPass.stderr)).toBe(0);
    expect(String(dispZeroPass.stdout)).not.toContain('PR_ROUND_CAP:');
    expect(readBranchRoundSummary(fFreshZeroPass.dir, fFreshZeroPass.env)!.rounds).toBe(3);
  }, 180_000);

  test('4j: Step 11 outside-only prior round (no Step 9 review row) counts as 1 cumulative round, preserves zero local Step 9, binds correction to new revision, and admits a 3rd dispatch', () => {
    const f = makeFixture('feat-step11-only-docs');
    const runsRoot = mkTmp('br-cap-4j-');

    // Replace initial code commit with a pure-docs branch holding 15 numeric timings and a broken citation link.
    f.git('checkout', '-qb', 'docs-step11-only', 'main');
    const timings = Array.from({ length: 15 }, (_, i) => `- Step ${i + 1}: ${(i + 1) * 12}ms`).join('\n');
    const orig = f.commitFile('docs/bench.md', `# Benchmark\n\nSee [source](docs/missing-source.md).\n\n${timings}\n`, 'docs: add benchmark report');

    // Round 1: Step 11 outside-only reply logged (skill=codex-review, via=ship, verified binding), ZERO Step 9 skill=review row.
    f.logReview({
      status: 'issues_found',
      completed: true,
      converged: false,
      issues_found: 2,
      critical: 1,
      informational: 1,
      findings: [
        { fingerprint: 'docs/bench.md:3:citation', severity: 'CRITICAL', blocking: true, action: 'open' },
        { fingerprint: 'docs/bench.md:1:wording', severity: 'LOW', blocking: false, advisory: true, action: 'open' },
      ],
    }, 'codex-review');

    const afterR1 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterR1.rounds).toBe(1);
    expect(afterR1.full).toBe(1);
    expect(afterR1.records).toHaveLength(1);
    expect(afterR1.records[0]?.pass_id).toBe('codex-review');
    expect(afterR1.unresolved_blockers).toEqual(['docs/bench.md:3:citation']);
    expect(afterR1.evidence.valid).toBe(false);

    // Author fixes the broken citation link and adds an evidence Markdown file while keeping the 15 timings unchanged.
    f.commitFile('docs/evidence.md', '# Evidence\n\nMeasured baseline data.\n', 'docs: add evidence doc');
    const fixed = f.commitFile('docs/bench.md', `# Benchmark\n\nSee [source](docs/evidence.md).\n\n${timings}\n`, 'docs: fix citation link\n\nReview-Finding: docs/bench.md:3:citation');

    // Prior finding still requires verified disposition on the new revision (zero fabricated Step 9 row).
    const beforePlan = readBranchRoundSummary(f.dir, f.env)!;
    expect(beforePlan.rounds).toBe(1);
    expect(beforePlan.revision.head).toBe(fixed.head);
    expect(beforePlan.revision.tree).toBe(fixed.tree);
    expect(beforePlan.unresolved_blockers).toEqual(['docs/bench.md:3:citation']);
    expect(beforePlan.evidence.valid).toBe(false);

    // Open a /ship run: --pass 1 is NOT a workaround for 0 local Step 9 completions (refused exit 2).
    expect(f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'docs-run-2']).status).toBe(0);
    const badPass1 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--last', 'full', '--pass', '1', '--pass1-depth', 'light', '--range-base', orig.head, '--adversarial-ran', '--fixed-blocking', '--prior-rounds', '1', '--prior-full', '1']);
    expect(badPass1.status).toBe(2);

    // Subsequent plan distinguishes PASS_COUNT finished=0 (0 local Step 9 rows) from 1 cumulative dispatch spent.
    const planText = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--last', 'full', '--pass', '0', '--pass1-depth', 'light', '--range-base', orig.head, '--adversarial-ran', '--fixed-blocking', '--prior-rounds', '1', '--prior-full', '1']);
    expect(planText.status, String(planText.stderr)).toBe(0);
    expect(String(planText.stdout)).toContain('PASS_COUNT: finished=0 next_pass=1');
    expect(String(planText.stdout)).toMatch(/REVIEW_PLAN: class=docs .* pr_rounds=1 /);
    expect(String(planText.stdout)).toContain(`REVIEW_EVIDENCE: none head=${fixed.head} tree=${fixed.tree}`);
    expect(String(planText.stdout)).toContain('rounds=1 (');
    const planJson = JSON.parse(String(f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--last', 'full', '--pass', '0', '--pass1-depth', 'light', '--range-base', orig.head, '--adversarial-ran', '--fixed-blocking', '--prior-rounds', '1', '--prior-full', '1', '--json']).stdout));
    expect(planJson.branch_round_cap.rounds).toBe(1);
    expect(planJson.branch_round_cap.cap).toBeNull();
    expect(planJson.branch_round_cap.blocked).toBe(false);
    expect(planJson.branch_round_cap.head).toBe(fixed.head);
    expect(planJson.branch_round_cap.tree).toBe(fixed.tree);

    // Round 2 dispatches once on the corrected revision; logging its voice reply reconciles onto Round 2 without double-counting.
    const outR2 = path.join(runsRoot, 'docs-r2');
    const dispR2 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outR2, '--pass', 'p2', '--', '--gate-tagged', '0', '--last', 'full', '--pass', '0', '--pass1-depth', 'light', '--range-base', orig.head, '--adversarial-ran', '--fixed-blocking', '--prior-rounds', '1', '--prior-full', '1']);
    expect(dispR2.status, String(dispR2.stderr)).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    saveReaderAnswers(f, ['docs/bench.md:3:citation']);
    f.logReview({ status: 'clean', completed: true, converged: true, issues_found: 0, findings: [{
      fingerprint: 'docs/bench.md:3:citation', severity: 'CRITICAL', blocking: true, status: 'verified_closed',
      evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'docs/bench.md:3', verification_receipt: 'reviewer: read the fixed code' },
    }] }, 'codex-review');
    const afterR2 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterR2.rounds).toBe(2);
    expect(afterR2.evidence.valid).toBe(true);

    // A 3rd dispatch on a new commit is admitted and counts once on top of the two rounds.
    f.commitFile('docs/bench.md', `# Benchmark\n\nSee [source](docs/evidence.md) (updated).\n\n${timings}\n`, 'docs: follow-up edit');
    const outR3 = path.join(runsRoot, 'docs-r3');
    const dispR3 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outR3, '--pass', 'p3', '--', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']);
    expect(dispR3.status, String(dispR3.stdout) + String(dispR3.stderr)).toBe(0);
    expect(String(dispR3.stdout)).not.toContain('PR_ROUND_CAP:');
    expect(fs.existsSync(path.join(outR3, 'pass-manifest.json'))).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(3);
  }, 180_000);

  test('4k: official voices_only dispatch pass (2->15 docs shape, manifest+ledger, skill=adversarial-review, 0 Step 9) counts 1 round and preserves passes=0/rounds=2; standalone pre-review stays 0; normal multi-row counts once', () => {
    const runsRoot = mkTmp('br-cap-4k-');

    // 1. Actual 2 -> 15 docs shape: guide with 2 numeric claims + broken relative Markdown link; zero runtime lines.
    const f = makeFixture('feat-official-voices-2to15');
    f.git('checkout', '-qb', 'docs-voices-2to15', 'main');
    const c1 = f.commitFile(
      'docs/guide.md',
      '# Build Guide\n\n- Cold build: 12ms\n- Peak memory: 256ms\n\nSee [build evidence](docs/missing-evidence.md).\n',
      'docs: add build guide',
    );
    const plan1 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(plan1.status, String(plan1.stderr)).toBe(0);
    expect(String(plan1.stdout)).toContain('REVIEW_CLASS: docs');
    expect(String(plan1.stdout)).toContain('runtime_lines=0');
    expect(String(plan1.stdout)).toMatch(/numbers=yes\(2\)/);
    expect(String(plan1.stdout)).toContain('DISPATCH: outside-voice ');
    expect(String(plan1.stdout)).toContain('SKIP: specialists, red-team and adversarial-native');
    const fp1 = /fingerprint=([0-9a-f]+)/.exec(String(plan1.stdout))?.[1];
    expect(fp1).toBeTruthy();

    // Launch actual official voices_only dispatch pass WITH manifest and ledger (zero Step 9 specialists).
    const out1 = path.join(runsRoot, 'voices-p1');
    const disp1 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out1, '--pass', 'p1', '--voices', '--', '--gate-tagged', '0']);
    expect(disp1.status, String(disp1.stdout) + String(disp1.stderr)).toBe(0);
    const manifest1Path = path.join(out1, 'pass-manifest.json');
    const manifest1 = JSON.parse(fs.readFileSync(manifest1Path, 'utf8'));
    expect(manifest1.voices_only).toBe(true);
    expect(manifest1.round_id).toBeTruthy();
    expect(f.run('gstack-review-dispatch', ['stage', '--manifest', manifest1Path, '--stage', 'voices']).status).toBe(0);
    expect(fs.existsSync(path.join(out1, 'review-ledger.jsonl'))).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);

    // Log ONE completed Step 11 adversarial-review row (ship/sections/adversarial.md:270 shape, verified tree, qualified ledger_id).
    const since = new Date(Date.now() - 60_000).toISOString();
    f.logReview({
      status: 'issues_found',
      source: 'codex',
      host: 'claude',
      outside_provider: 'codex',
      outside_status: 'completed',
      phase: 'adversarial',
      tier: 'always',
      gate: 'informational',
      completed: true,
      converged: false,
      findings: [
        { fingerprint: 'docs/guide.md:4:citation', ledger_id: 'p1/m1', severity: 'CRITICAL', blocking: true, raised_by: 'outside-voice', action: 'open' },
      ],
    }, 'adversarial-review');
    const afterR1 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterR1.rounds).toBe(1);
    expect(afterR1.records).toHaveLength(1);
    expect(afterR1.records[0]?.status).toBe('issues_found');
    expect(afterR1.unresolved_blockers).toEqual(['docs/guide.md:4:citation']);
    expect(afterR1.evidence.valid).toBe(false);

    // Commit 2: second dated human build-evidence doc bringing numbers from 2 -> 15 (changed fingerprint) + inline relative Markdown link + fix trailer.
    const measurements = Array.from({ length: 13 }, (_, i) => `- Run ${i + 1}: ${(i + 1) * 10}ms`).join('\n');
    f.commitFile('docs/build-evidence.md', `# Build Evidence (2026-12-13)\n\n${measurements}\n`, 'docs: add dated build evidence note');
    const c2 = f.commitFile(
      'docs/guide.md',
      '# Build Guide\n\n- Cold build: 12ms\n- Peak memory: 256ms\n\nSee [build evidence](docs/build-evidence.md).\n',
      'docs: link build evidence note\n\nReview-Finding: p1/m1',
    );
    expect(f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'docs-2to15-r2']).status).toBe(0);
    // --pass 1 is still refused (0 local Step 9 completions), and plan charges 1 spent round independent of changed-numbers eligibility.
    expect(f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--last', 'full', '--pass', '1', '--range-base', c1.head, '--adversarial-ran', '--fixed-blocking']).status).toBe(2);
    const plan2 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--last', 'full', '--pass', '0', '--range-base', c1.head, '--adversarial-ran', '--fixed-blocking']);
    expect(plan2.status, String(plan2.stderr)).toBe(0);
    expect(String(plan2.stdout)).toMatch(/numbers=yes\(15\)/);
    const fp2 = /fingerprint=([0-9a-f]+)/.exec(String(plan2.stdout))?.[1];
    expect(fp2).toBeTruthy();
    expect(fp2).not.toBe(fp1);
    expect(String(plan2.stdout)).toContain('PASS_COUNT: finished=0 next_pass=1');
    expect(String(plan2.stdout)).toContain(`REVIEW_EVIDENCE: none head=${c2.head} tree=${c2.tree}`);
    expect(String(plan2.stdout)).toContain('rounds=1 (');

    // Second official voices_only pass reaches 2 rounds (still 0 Step 9 rows); gstack-ship-receipt stop writes passes=0, rounds=2 with the open blocker and blocks a fresh holder BEFORE manifest creation.
    const out2 = path.join(runsRoot, 'voices-p2');
    const disp2 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out2, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0', '--last', 'full', '--pass', '0', '--range-base', c1.head, '--adversarial-ran', '--fixed-blocking']);
    expect(disp2.status, String(disp2.stderr)).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    f.logReview({
      status: 'issues_found', source: 'codex', host: 'claude', outside_provider: 'codex', outside_status: 'completed',
      phase: 'adversarial', tier: 'always', gate: 'informational', completed: true, converged: false,
      findings: [{ fingerprint: 'docs/build-evidence.md:3:claim', ledger_id: 'p2/m1', severity: 'CRITICAL', blocking: true, raised_by: 'outside-voice', action: 'open' }],
    }, 'adversarial-review');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);

    const stopBody = path.join(runsRoot, 'stop-body-2to15.md');
    fs.writeFileSync(stopBody, '## Summary\n\nBuild guide update.\n');
    const stopped = f.run('gstack-ship-receipt', ['stop', '--body', stopBody, '--run', 'docs-2to15-r2', '--since', since]);
    expect(stopped.status, String(stopped.stderr)).toBe(0);
    // Fresh worker reading stopBody sees rounds=2, full=2 despite passes=0, and the stop names no reason, so a review may run; shipping still needs a clean full review.
    const freshHolder = makeFixture('feat-fresh-holder-2to15');
    const freshHist = freshHolder.run('gstack-ship-receipt', ['history', '--body', stopBody, '--pr', '98']);
    expect(freshHist.status, String(freshHist.stderr)).toBe(0);
    expect(String(freshHist.stdout)).toMatch(/^PR_REVIEW_HISTORY: pr=#98 rounds=2 full=2 /m);
    expect(String(freshHist.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');
    const freshPrJson = path.join(runsRoot, 'fresh-2to15-pr.json');
    fs.writeFileSync(freshPrJson, JSON.stringify({ body: fs.readFileSync(stopBody, 'utf8') }));
    const ghUrlFresh = 'https://github.com/fx/fx.git';
    freshHolder.git('config', `url.${freshHolder.bare}.insteadOf`, ghUrlFresh);
    freshHolder.git('config', 'remote.origin.url', ghUrlFresh);
    const freshStub = mkTmp('br-cap-gh-fresh-2to15-');
    fs.writeFileSync(path.join(freshStub, 'gh'), `#!/bin/sh\ncase "$*" in *"pr view"*) cat '${freshPrJson}';; *"pr list"*) echo 98;; *) exit 1;; esac\n`, { mode: 0o755 });
    const freshVoicesOut = path.join(runsRoot, 'fresh-p3-voices');
    const freshDisp3Voices = freshHolder.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', freshVoicesOut, '--pass', 'p3-voices', '--voices'], { PATH: freshStub + path.delimiter + (freshHolder.env.PATH ?? '') });
    expect(freshDisp3Voices.status, String(freshDisp3Voices.stdout) + String(freshDisp3Voices.stderr)).toBe(0);
    expect(String(freshDisp3Voices.stdout)).not.toContain('PR_ROUND_CAP:');
    expect(fs.existsSync(path.join(freshVoicesOut, 'pass-manifest.json'))).toBe(true);

    // Exact CLI regression: restart via --pass p3-voices --voices WITHOUT flags on the SAME head H2 counts as the 3rd round, never as part of the 2nd.
    const p3SameHeadOut = path.join(runsRoot, 'p3-voices-same-head');
    const disp3VoicesSame = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p3SameHeadOut, '--pass', 'p3-voices', '--voices']);
    expect(disp3VoicesSame.status, String(disp3VoicesSame.stdout) + String(disp3VoicesSame.stderr)).toBe(0);
    expect(String(disp3VoicesSame.stdout)).not.toContain('PR_ROUND_CAP:');
    expect(fs.existsSync(path.join(p3SameHeadOut, 'pass-manifest.json'))).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(3);

    // Sends on a subsequent commit via both plain pass and --pass p3-voices --voices without flags are admitted too.
    f.commitFile('docs/guide.md', '# Build Guide\n\n- Cold build: 12ms\n- Peak memory: 256ms\n\nSee [build evidence](docs/build-evidence.md) (updated).\n', 'docs: follow-up tweak');
    const p3NewHeadVoicesOut = path.join(runsRoot, 'p3-voices-new-head');
    const disp3NewHeadVoices = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p3NewHeadVoicesOut, '--pass', 'p3-voices', '--voices']);
    expect(disp3NewHeadVoices.status, String(disp3NewHeadVoices.stdout) + String(disp3NewHeadVoices.stderr)).toBe(0);
    expect(String(disp3NewHeadVoices.stdout)).not.toContain('PR_ROUND_CAP:');
    expect(fs.existsSync(path.join(p3NewHeadVoicesOut, 'pass-manifest.json'))).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(4);
    const disp3 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'voices-p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(disp3.status, String(disp3.stdout) + String(disp3.stderr)).toBe(0);
    expect(String(disp3.stdout)).not.toContain('PR_ROUND_CAP:');
    expect(fs.existsSync(path.join(runsRoot, 'voices-p3', 'pass-manifest.json'))).toBe(true);

    // 2. Locked pre-review nonexecution/stop negative control: bare standalone adversarial-review with NO official dispatch stays 0 rounds.
    const fBare = makeFixture('feat-bare-prereview-adv');
    fBare.logReview({ status: 'issues_found', completed: true, converged: false, findings: [{ fingerprint: 'src/a.ts:1:adversarial', severity: 'CRITICAL', blocking: true, action: 'open' }] }, 'adversarial-review');
    expect(readBranchRoundSummary(fBare.dir, fBare.env)!.rounds).toBe(0);

    // 3. Normal multi-row control: Step 9 pass + Step 11 pass --voices + review + adversarial-review + codex-review on same (head, tree) counts ONCE.
    const fMulti = makeFixture('feat-normal-multirow');
    const mOut1 = path.join(runsRoot, 'multi-p1');
    const mOutVoices = path.join(runsRoot, 'multi-p1-voices');
    expect(fMulti.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', mOut1, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    expect(fMulti.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', mOutVoices, '--pass', 'p1v', '--voices', '--', '--gate-tagged', '0']).status).toBe(0);
    fMulti.logReview({ pass: 1, review_scope: 'frozen', completed: true, converged: true, status: 'clean', issues_found: 0, findings: [] }, 'review');
    fMulti.logReview({ status: 'clean', source: 'codex', outside_status: 'completed', completed: true, converged: true, findings: [] }, 'adversarial-review');
    fMulti.logReview({ status: 'clean', completed: true, converged: true, findings: [] }, 'codex-review');
    const multiSummary = readBranchRoundSummary(fMulti.dir, fMulti.env)!;
    expect(multiSummary.rounds).toBe(1);
    expect(multiSummary.records).toHaveLength(1);
    expect(multiSummary.evidence.valid).toBe(true);
  }, 180_000);
});
