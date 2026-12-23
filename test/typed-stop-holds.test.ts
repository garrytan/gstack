import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as branchRounds from '../lib/branch-review-rounds';
import { fromRecordedRefusal, isHardPermanentStopLock, isMachineWrittenStopReason, isPermanentStopLock, isStaleCapOnlyStop, isTypedStop } from '../lib/review-stop-policy';
import { LASTING_CODES } from './helpers/lasting-stop-codes';
import { receiptRuns } from '../lib/ship-receipt';
import { spawnSync } from '../lib/spawn-sync';

const BIN = path.join(import.meta.dir, '..', 'bin');
const TMP_ROOTS: string[] = [];

afterAll(() => {
  for (const dir of TMP_ROOTS) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempRepo(branch = 'feat/typed-hold') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-hold-'));
  TMP_ROOTS.push(root);
  const repoDir = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${BIN}${path.delimiter}${process.env.PATH ?? ''}`,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GSTACK_PROJECT_SLUG: 'example-hold-repo',
    GSTACK_CAPY: '',
    GSTACK_REVIEW_CAP_MODE: undefined,
    GSTACK_REVIEW_CONVERGENCE_PILOT: undefined,
    GSTACK_REVIEW_CONVERGENCE_ROLLBACK: undefined,
    GSTACK_CONVERGENCE_DISABLED: undefined,
    GSTACK_OBJECTIVE_MAX_COST_USD: undefined,
    GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: undefined,
    GIT_AUTHOR_NAME: 'Test Maintainer',
    GIT_AUTHOR_EMAIL: 'maintainer@example.com',
    GIT_COMMITTER_NAME: 'Test Maintainer',
    GIT_COMMITTER_EMAIL: 'maintainer@example.com',
  };
  const git = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: repoDir, env, encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git(['init', '-b', 'main']);
  git(['remote', 'add', 'origin', 'https://github.com/example/hold-repo.git']);
  fs.writeFileSync(path.join(repoDir, 'src.ts'), 'export const value = 0;\n');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  git(['checkout', '-b', branch]);

  const commit = (file: string, content: string, msg: string) => {
    fs.writeFileSync(path.join(repoDir, file), content);
    git(['add', '.']);
    git(['commit', '-m', msg]);
    return {
      head: git(['rev-parse', 'HEAD']).toLowerCase(),
      tree: git(['rev-parse', 'HEAD^{tree}']).toLowerCase(),
    };
  };

  const runBin = (name: string, args: string[], extraEnv: Record<string, string | undefined> = {}) =>
    spawnSync(path.join(BIN, name), args, {
      cwd: repoDir,
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
      timeout: 30_000,
    });

  return { root, repoDir, stateRoot, env, branch, git, commit, runBin };
}

/** n completed full rounds on real commits, each closing the finding of the round before and opening one new one, then an unreviewed fix commit. */
function seedRounds(fx: ReturnType<typeof makeTempRepo>, n: number, lastSeverity: 'medium' | 'critical' = 'medium') {
  const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
  const start = Date.now();
  const at = (i: number) => new Date(start - (n - i + 1) * 60_000).toISOString();
  const finding = (i: number, status: 'open' | 'verified_closed', head: string) => ({
    fingerprint: `src.ts:1:rc-${i}`, root_cause_id: `src.ts:1:rc-${i}`, severity: i === n ? lastSeverity : 'medium', blocking: true, action: status === 'open' ? 'open' : 'closed', status, path: 'src.ts', line: 1, summary: `rc-${i}`,
    evidence: { reproducer_type: 'test_case', reference: `test/rc-${i}.ts`, revision_sha: head },
  });
  const rounds: unknown[] = [];
  const rows: unknown[] = [];
  for (let i = 1; i <= n; i += 1) {
    const c = fx.commit('src.ts', `export const seeded = ${i};\n`, `round ${i}`);
    rounds.push({ id: `r${i}`, pass_id: `p${i}`, round_kind: 'full', source: 'dispatch', head: c.head, tree: c.tree, wtree: c.tree, started_at: at(i), completed_at: at(i), status: 'issues_found', blocking_open: [`src.ts:1:rc-${i}`], evidence_paths: [] });
    rows.push({
      skill: 'review', via: 'ship', pass: i, commit_full: c.head, tree: c.tree, status: 'issues_found', completed: true, timestamp: at(i),
      review_binding: { state: 'verified', start_wtree: c.tree, end_wtree: c.tree },
      findings: [...(i > 1 ? [finding(i - 1, 'verified_closed', c.head)] : []), finding(i, 'open', c.head)], 
    });
  }
  fs.mkdirSync(path.dirname(sum.file), { recursive: true });
  fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
  if (n > 0) {
    fs.writeFileSync(sum.file, JSON.stringify({ v: 1, branch: fx.branch, slug: sum.slug, rounds, stops: [] }, null, 2));
    fs.writeFileSync(sum.review_log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  return { ...fx.commit('src.ts', 'export const seeded = "fixed";\n', 'fix after the last round'), slug: sum.slug };
}

describe('a stop with words gstack never writes is a person\'s stop', () => {
  const sha = 'a'.repeat(40);
  const short = sha.slice(0, 12);
  const wrap = (why: string) => `PR_ROUND_CAP: branch=feat/x rounds=3/2 head=${sha} tree=${sha} wtree=${sha} dirty=false (${why})`;
  const RATIO = 'convergence stopped (stop_captain_rescope: closures_not_greater_than_new)';
  const TYPED = [
    'PR_ROUND_CAP: owner hold',
    'PR_ROUND_CAP: TASK_CONTINUITY_HOLD owner hold, do not ship',
    'PR_ROUND_CAP: hosted PR history unavailable, and the owner said do not ship',
    'PR_ROUND_CAP: branch has 1 unconsumed unmatched review start(s), customer data exposed',
    'PR_ROUND_CAP: owner said STOP, do not ship',
    'PR_ROUND_CAP: security incident',
    'PR_ROUND_CAP: owner rejected this ship',
    'PR_ROUND_CAP: branch hold',
    'PR_ROUND_CAP: reached the 2-round review cap (2/2) because the owner paused the launch',
    `${RATIO}; owner hold`,
    'closures_not_greater_than_new); owner hold',
    wrap(`${RATIO}; owner hold`),
    wrap('review_cap_mode=fixed2 (env:fixed2); enforcing hard 2-round review cap; privacy review pending'),
    wrap('convergence stopped (stop_owner_hold: do_not_ship)'),
    wrap('convergence stopped (stop_captain_rescope: closures_not_greater_than_new,owner_rejected_ship)'),
    `${RATIO}; review_cap_mode=fixed2 (do-not-ship)`,
    'convergence stopped (stop_stale_revision: owner_rejected_ship)',
    'convergence fail-closed: owner_said_do_not_ship',
    'PR_ROUND_CAP: hosted PR history unavailable (owner said do not ship)',
    'PR_HISTORY_UNAVAILABLE: hosted PR history check failed (owner said do not ship)',
    'explicit rejected shipping authorization hold active (owner says no)',
    'TASK_CONTINUITY_HOLD: do_not_ship',
    'working_tree_dirty; owner hold',
    'stop_stale_revision: owner rejected this ship',
    'stop_risk_escalation: legal says do not ship',
    'stop_risk_escalation: launch frozen',
    'stop_risk_escalation: customer data exposed',
    'stop_risk_escalation: waiting for the owner',
    'stop_risk_escalation: hazard',
    'stop_stale_revision: the maintainer rejected this ship',
    'stop_hard_two_round_cap: customer data exposed',
    'stop_rollback_active: customer data exposed',
    'PR_ROUND_CAP: hosted PR history unavailable (customer data exposed)',
    wrap('PR_HISTORY_UNAVAILABLE: hosted PR history check failed: the maintainer says wait'),
    wrap('PR_HISTORY_UNAVAILABLE: hosted PR history check failed (HTTP 502: the maintainer says wait)'),
    'stop_evidence_incomplete, owner hold',
  ];
  const COUNT_ONLY = [
    'PR_ROUND_CAP',
    wrap(`branch feat/x reached the 2-round review cap (2/2) at head ${short} tree ${short}; refusing further automated review dispatch until human disposition`),
    wrap(`branch feat/x already spent 2/2 review rounds and holds valid clean evidence on exact HEAD ${short} tree ${short}; refusing a third automated review round`),
    wrap(`branch feat/x stopped at head ${short} tree ${short} and needs a disposition for the blockers below; the round count is telemetry only`),
    wrap(RATIO),
    wrap('convergence stopped (stop_churning: closures_not_greater_than_new)'),
    wrap('review_cap_mode=fixed2 (env:fixed2); enforcing hard 2-round review cap'),
    wrap('review_cap_mode=fixed2 (env:invalid_fail_closed); enforcing hard 2-round review cap'),
    ...['dispatch', 'Step 11 voices dispatch', 'post-review scoped dispatch', 'review render dispatch'].map(what => wrap(`${what} blocked at review cap`)),
    wrap('incomplete review round cannot be retried at review cap'),
    wrap('manifest /tmp/p2/pass-manifest.json is not an active admitted round and branch feat/x has reached the 2-round cap (2/2)'),
    wrap('capped (branch feat/x already spent 2/2 review rounds pre-PR; further automated review dispatch is blocked until human disposition)'),
    ...['with no valid clean review on this exact revision; park for human review', `and targeted classes for ruled edits since ${short} could not be computed; fail closed`].map(end => wrap(`branch feat/x hit the 2-round cap at ${short}/${short} ${end}`)),
    wrap('manifest /tmp/p2/pass-manifest.json already finalized round p2 and branch feat/x is at the 2-round cap (2/2)'),
    wrap(`prior permanent stop lock (${RATIO}) prohibits further review rounds (stop_retroactive_unlock_forbidden)`),
    "PR_ROUND_CAP: this PR already had 2 full review rounds across its heads and /ship runs; a blocker goes to the lane's Captain (ship with it as a ruled note, or park), not an owner ask",
  ];
  const TRANSIENT = [
    wrap('cap reached alongside unconsumed unmatched review start(s)'),
    wrap('PR_HISTORY_UNAVAILABLE: hosted PR history check failed (GSTACK_OFFLINE is set)'),
    wrap('PR_HISTORY_UNAVAILABLE: hosted PR history check failed (gh pr view 12 failed)'),
    wrap('convergence fail-closed: incomplete_or_unlocated_round_record'),
    wrap('convergence stopped (stop_stale_revision: stale_revision_sha)'),
    'PR_ROUND_CAP: working_tree_dirty',
  ];

  const REFUSALS = [
    'manifest /tmp/p2/pass-manifest.json does not match the unconsumed unmatched review start(s) on branch feat/x (verified rounds=1/2); refusing unrelated manifest dispatch',
    'manifest /tmp/p2/pass-manifest.json was cancelled with zero dispatched readers and retired; start a fresh pass with gstack-review-dispatch pass instead of resuming it',
    `an active Step-11 voices pass (/tmp/v1) is already dispatched on ${short}/${short}; refusing duplicate voice manifest /tmp/v2/pass-manifest.json`,
    `an active Step-11 voices stage (/tmp/v1) is already dispatched on ${short}/${short}; refusing duplicate voice fan-out`,
    `working tree changed during read-only final verification (${short}/${short}); refusing mutated read-only dispatch at 1/2`,
    `working tree changed after round p2 finished (${short}/${short}); refusing Step 11 voices on mutated tree at 1/2`,
    'read-only final verification manifest /tmp/p2/pass-manifest.json already finalized round p2 at 1/2',
    `read-only manifest /tmp/p2/pass-manifest.json lacks an admitted read-only verification round and Captain authorization for ${short}`,
    `convergence manifest /tmp/p2/pass-manifest.json lacks an admitted convergence round in ledger for ${short}`,
    `read-only final verification voices already completed on ${short}; no fix round follows a read-only pass`,
    'read-only final verification already ran after the latest fix round; no mutating fix round may follow a read-only pass without explicit Captain authorization',
    'Captain rejected read_only_review for this HEAD',
    'persisted convergence state lock (persisted_rollback_active)',
    'OPEN_BLOCKERS_REMAIN: unresolved blocking findings remain open (src/a.ts:1:bug, src/b.ts:2:bug); cannot emit NEXT: done',
    'OPEN_BLOCKERS_REMAIN: unlocated or unreadable blocking review findings remain open; cannot emit NEXT: done',
    'review_cap_mode=fixed2 (env:fixed2); halting active convergence round',
    'invalid GSTACK_OBJECTIVE_COST_USD; halting active convergence round',
    ...['HTTP 502: Bad gateway (https://api.github.com/graphql)', 'error connecting to api.github.com', 'GraphQL: API rate limit already exceeded for user ID 12', 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com on 127.0.0.53:53: no such host']
      .flatMap(e => [`PR_HISTORY_UNAVAILABLE: hosted PR history check failed (${e})`, `PR_HISTORY_UNAVAILABLE: hosted PR history check failed: ${e}`]),
  ].map(wrap);

  test('typed text beside the count locks; count, ratio and passing refusals alone do not', () => {
    for (const reason of TYPED) {
      expect(isHardPermanentStopLock({ source: 'stop', reason }), reason).toBe(true);
      expect(isHardPermanentStopLock({ source: 'stop', mark: 'stop', reason, review_loop: { passes: 2, blocking_found: 0 } }), reason).toBe(true);
    }
    for (const reason of [...COUNT_ONLY, ...TRANSIENT, ...REFUSALS]) {
      const locksAnyway = !isStaleCapOnlyStop({ source: 'stop', reason }) && /persisted convergence state lock|persisted_rollback_active|stop_captain_rescope|stop_churning|prior permanent stop lock/.test(reason);
      expect(isPermanentStopLock({ source: 'stop', reason }), reason).toBe(locksAnyway);
    }
  });

  test('every reason code the stop writers use today is known text, so a new code never locks a branch', () => {
    const lib = path.join(import.meta.dir, '../lib');
    const codes = fs.readdirSync(lib).filter(f => /^review-(?:convergence.*|task-continuity)\.ts$/.test(f)).flatMap(f =>
      [...fs.readFileSync(path.join(lib, f), 'utf8').matchAll(/(?:reason: |reason = |untrusted \?\?= |untrusted = |gap \?\?= |[rR]easons\.push\(|Fail\.push\()["']([a-z0-9]+(?:_[a-z0-9]+)+)["']/g)].map(m => m[1]!));
    expect(codes.length).toBeGreaterThan(60);
    const holds = new Set(['hard_hold_active']);
    expect([...new Set(codes)].filter(c => !holds.has(c) && !isMachineWrittenStopReason(`convergence fail-closed: ${c}`))).toEqual([]);
  });

  test('a new stop is a machine stop only when gstack wrote every word of it', () => {
    const machine = [
      ...COUNT_ONLY, ...TRANSIENT,
      'AMBIGUOUS_REVIEW_START',
      'AMBIGUOUS_REVIEW_START: unconsumed unmatched review start on branch',
      `AMBIGUOUS_REVIEW_START: branch=x rounds=1 unconsumed_starts=1 head=${sha} tree=${sha} wtree=${sha} dirty=false (branch x has 1 unconsumed unmatched review start(s) not bound to a recorded round (verified rounds=1); refusing to assume zero prior dispatch or launch a new pass)`,
      'PR_HISTORY_UNAVAILABLE: branch=x rounds=1/2 (PR_HISTORY_UNAVAILABLE: hosted PR history check failed: gh pr list exited 1)',
      'TASK_CONTINUITY_HOLD (ship_hold): ship_hold active',
      'TASK_CONTINUITY_HOLD: branch_binding_unreadable: identity_mismatch',
      'TASK_CONTINUITY_HOLD: verified task t-1 changed (3 file(s), dirty=false, base_moved=false): retaining 1 prior round(s) and blockers; full review and fresh approval required',
      'convergence fail-closed: cumulative objective cost ceiling reached ($150.00 >= $150.00)',
      'convergence fail-closed: hosted PR history unavailable (unparseable gh pr list JSON)',
      'convergence rollback is active; halting active convergence round',
      'working_tree_dirty', 'stop_critical_defect', 'persisted_state_corrupt_json',
    ];
    const dirs = ['/home/dev/My App', '/tmp/My App (2)', 'C:\\Users\\Dev One\\app'];
    const spaced = dirs.flatMap(dir => [...REFUSALS, ...COUNT_ONLY].filter(r => /\/tmp\/(?:p2|v[12])/.test(r)).map(r => r.replace(/\/tmp\/(?=p2|v[12])/g, `${dir}/`)));
    expect(spaced.length).toBeGreaterThan(20);
    for (const reason of spaced) {
      expect(isTypedStop({ source: 'stop', reason }), reason).toBe(false);
      expect(isTypedStop({ source: 'stop', reason: `${reason}; owner hold` }), reason).toBe(true);
    }
    for (const reason of [...machine, ...REFUSALS]) expect(isMachineWrittenStopReason(reason), reason).toBe(true);
    for (const reason of [...TYPED, 'AMBIGUOUS_REVIEW_START: owner rejected this ship', 'TASK_CONTINUITY_HOLD: owner hold', 'PR_HISTORY_UNAVAILABLE: do not ship', 'PR_HISTORY_UNAVAILABLE: hosted PR history check failed: owner hold, do not ship', '--blocking-open: owner hold', 'convergence fail-closed: owner says stop']) {
      expect(isMachineWrittenStopReason(reason), reason).toBe(false);
    }
  });

  test('words typed after a code that stops a branch for good are a person\'s, and gstack\'s own sentences with those codes are not', () => {
    const at = `at ${short}/${short}`;
    const unlock = 'stop_retroactive_unlock_forbidden';
    const own = [
      ...LASTING_CODES,
      ...['stop_critical_defect: unresolved_critical_defect', 'stop_critical_defect: unresolved_critical_defect,risk_escalation_detected', 'stop_scope_drift: material_scope_drift', 'stop_churning: severity_not_falling',
        'stop_objective_cost_ceiling: objective_cost_ceiling_reached', 'stop_objective_elapsed_ceiling: objective_elapsed_time_ceiling_reached', 'stop_anti_hindsight_violation: anti_hindsight_violation',
        'stop_severe_regression: severe_regression_detected'].flatMap(c => [c, `convergence stopped (${c})`, `prior permanent stop lock (convergence stopped (${c})) prohibits further review rounds (${unlock})`]),
      ...['', ' on feat/x', ` on feat/x ${at}`].flatMap(on => [`persisted convergence state lock${on} (persisted_state_unreadable)`, `permanent persisted convergence stop lock${on} (prior_r171_stop_locked; ${unlock})`]),
      `permanent PR-body stop lock at ${short} (stop_critical_defect; ${unlock})`, `permanent external PR stop lock on feat/x ${at} (prior PR hard stop; ${unlock})`,
      `permanent stop lock on feat/x ${at} (convergence stopped (stop_critical_defect: unresolved_critical_defect); ${unlock})`, `preserved stop lock on feat/x at ${short} (convergence stopped (stop_churning: severity_not_falling))`,
      `prior PR stop lock prohibits further review rounds (prior_r171_stop_locked; ${unlock})`,
      ...['cumulative objective cost ($1.00) reached ceiling ($1.00)', 'cumulative objective elapsed time (8000s) reached ceiling (2h)', 'invalid persisted convergence state (invalid_persisted_policy)', 'persisted rollback_state.active=true',
        'persisted pilot_config.pilot_enabled=false', 'predecessor persisted pilot_config.review_cap_mode=fixed2', 'persisted convergence rollback/corrupt state (persisted_state_unreadable)'].map(t => `${t}; halting active convergence round`),
      `predecessor persisted lineage.prior_r171_stop_locked=true prohibits continuing active convergence round (${unlock})`, 'convergence fail-closed: predecessor invalid_persisted_rounds',
    ];
    for (const reason of own.flatMap(r => [r, wrap(r)])) {
      expect(isTypedStop({ source: 'stop', reason }), reason).toBe(false);
      for (const words of ['owner hold', 'do_not_ship', 'customer data exposed', 'the owner rejected this ship']) {
        for (const typed of [`${reason}: ${words}`, `${reason}; ${words}`]) {
          expect(isTypedStop({ source: 'stop', reason: typed }), typed).toBe(true);
          expect(isMachineWrittenStopReason(typed), typed).toBe(false);
          expect(isHardPermanentStopLock({ source: 'stop', reason: typed }), typed).toBe(true);
        }
      }
    }
    for (const code of LASTING_CODES) expect(isMachineWrittenStopReason(code), code).toBe(true);
  });

  test('GitHub\'s own error text clears only when it matches a refusal gstack recorded for this branch word for word', () => {
    const refusal = wrap('PR_HISTORY_UNAVAILABLE: hosted PR history check failed (gh: something GitHub has never said before)');
    const edited = refusal.replace('has never said before', 'says: owner hold');
    const recorded = (reason: string, extra: object = {}) => ({ at: '2026-12-22T01:00:00.000Z', head: sha, tree: sha, rounds: 0, cap: 2, reason, unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal', ...extra });
    for (const [text, extra, locks] of [[refusal, {}, false], [edited, {}, true], [refusal, { explicit_human_stop: true }, true]] as const) {
      const stop = { source: 'stop', mark: 'stop', reason: text, ...extra };
      expect(isPermanentStopLock(fromRecordedRefusal(stop, [recorded(refusal)])), text).toBe(locks);
      expect(isPermanentStopLock(fromRecordedRefusal(stop, [])), text).toBe(true);
      const fx = makeTempRepo(`feat/odd-github-error-${String(locks)}-${Object.keys(extra).length}`);
      seedRounds(fx, 1);
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
      const ledger = JSON.parse(fs.readFileSync(sum.file, 'utf8'));
      const rev = { head: ledger.rounds[0].head, tree: ledger.rounds[0].tree };
      const stored = JSON.stringify({ ...ledger, stops: [recorded(refusal, { ...rev, transient_refusal: true }), recorded(text, { ...rev, source: 'stop', ...extra })] });
      fs.writeFileSync(sum.file, stored);
      const body = path.join(fx.root, 'pr.md');
      fs.writeFileSync(body, '## Summary\n\nwork\n');
      const gate = () => branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main', prBody: fs.readFileSync(body, 'utf8') })!;
      expect(gate().allowed, `${text}: ${gate().reason}`).toBe(!locks);
      expect(fs.readFileSync(sum.file, 'utf8')).toBe(stored);
      for (const args of [[], ['--reason', text]]) {
        if (Object.keys(extra).length) continue;
        fs.writeFileSync(sum.file, stored.replace(/,\{[^{}]*"source":"stop"[^{}]*\}/, ''));
        fs.writeFileSync(body, '## Summary\n\nwork\n');
        const stop = fx.runBin('gstack-ship-receipt', ['stop', '--body', body, '--run', 'odd-1', '--since', new Date(Date.now() - 3_600_000).toISOString(), ...args]);
        expect(stop.status, stop.stderr).toBe(0);
        expect(gate().allowed, `${args.join(' ')}: ${gate().reason}`).toBe(args.length === 0 || !locks);
      }
    }
  }, 120_000);

  test('gstack-ship-receipt stop records a typed hold as a person\'s stop, and review and shipping both stay blocked', () => {
    for (const [i, reason] of [...TYPED.slice(0, 10), 'AMBIGUOUS_REVIEW_START: owner rejected this ship', 'TASK_CONTINUITY_HOLD: owner hold'].entries()) {
      const fx = makeTempRepo(`feat/typed-hold-${i}`);
      const fix = seedRounds(fx, 1);
      const body = path.join(fx.root, 'body.md');
      fs.writeFileSync(body, '## Summary\n\nText.\n');
      const stop = fx.runBin('gstack-ship-receipt', ['stop', '--body', body, '--run', 'typed-1', '--since', new Date(Date.now() - 3_600_000).toISOString(), '--reason', reason]);
      expect(stop.status, stop.stderr).toBe(0);
      expect(receiptRuns(fs.readFileSync(body, 'utf8')).at(-1)!.explicit_human_stop, reason).toBe(true);
      const next = fx.commit('src.ts', 'export const later = 1;\n', 'later work');
      for (const rev of [fix, next]) expect(branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: rev.head, tree: rev.tree, base: 'main' }).blocked, reason).toBe(true);
      for (const o of [{ nextStep: 'full' as const }, { nextStep: 'done' as const }]) {
        expect(branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', base: 'main', ...o })!.allowed, reason).toBe(false);
      }
    }
  }, 120_000);

  test('a plan and a review refused under a hold leave nothing behind: once the owner lifts it, the review runs', () => {
    const fx = makeTempRepo('feat/typed-hold-lifted');
    fx.git(['remote', 'remove', 'origin']);
    seedRounds(fx, 1);
    const body = path.join(fx.root, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nText.\n');
    const stop = fx.runBin('gstack-ship-receipt', ['stop', '--body', body, '--run', 'typed-1', '--since', new Date(Date.now() - 3_600_000).toISOString(), '--reason', 'PR_ROUND_CAP: owner hold']);
    expect(stop.status, stop.stderr).toBe(0);
    const plan = () => fx.runBin('gstack-review-plan', ['--base', 'main', '--pass', '1', '--gate-tagged', '0']);
    const review = () => fx.runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', path.join(fx.root, 'run', 'p2'), '--', '--pass', '1', '--gate-tagged', '0']);
    const held = plan().stdout;
    expect(held).toContain('NEXT: stop');
    expect(review().status).toBe(3);
    const id = /ship_hold (hold-[a-p]{12})/.exec(held)?.[1];
    expect(id, held).toBeTruthy();
    const lift = fx.runBin('gstack-approvals', ['add', '--branch', fx.branch, '--ask', `Lift owner hold ${id}?`, '--scope', `ship_hold ${id}`, '--words', 'go ahead', '--by', 'Pat Owner', '--outcome', 'approved']);
    expect(lift.status, lift.stderr).toBe(0);
    expect(plan().stdout).toContain('NEXT: full');
    const runs = review();
    expect(runs.status, runs.stderr).toBe(0);
    expect(runs.stdout).toContain('MANIFEST:');
  }, 120_000);
});
