/**
 * Only a listed reason may refuse a review, and each one says what clears it (lib/review-refusals.ts, docs/review-policy.md#what-can-refuse-a-review).
 * Every reason in the source must be in one of the two lists, so a new one cannot lock a branch unnoticed.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchKey } from '../lib/approval-record';
import { convergenceStatePath } from '../lib/review-convergence-approvals';
import { canRefuseReview, clearsRefusal, FRESH_REVIEW_REASONS, REVIEW_REFUSALS } from '../lib/review-refusals';
import { continuityPaths } from '../lib/review-task-continuity';
import { runScriptSync } from '../lib/script-invocation';
import { gitArgvIn } from './helpers/scratch-repo';

const LIB = path.join(import.meta.dir, '..', 'lib');
const read = (file: string): string => fs.readFileSync(path.join(LIB, file), 'utf8');
const refusing = REVIEW_REFUSALS.flatMap(r => [...r.codes]);

/** Codes these files produce that never reach a dispatch decision. */
const NOT_A_GATE_REASON = new Set([
  'review_log_missing', 'serious_regression_detected', 'resolved_defect_recurred', 'unaccounted_prior_blocker', 'severity_not_falling', 'async_audit_list_usd_threshold_crossed',
  'pilot_active', 'temporarily_blocked', 'invalid_rollback_metric', 'r3_plus_post_merge_escape_or_revert', 'r3_r4_post_merge_escape_or_revert', 'merge_with_unresolved_verified_blocker', 'counter_reset_bypass_detected', 'runaway_loop_unstopped',
]);

/** Every reason code a file writes: a `reason:` value, a `failClosed` argument, or a push onto a list of reasons. */
function reasonCodes(file: string): string[] {
  const found: string[] = [];
  const at = /(?:\breason: |\buntrusted \?\?= |\bgap \?\?= |\bgap: string \| undefined = [^;]*?|\.push\(|\bfailClosed\(|\bfailStop\(\[|\bstopReasons: \[|, \[|\? |: )(["'])([a-z0-9]+(?:_[a-z0-9]+)+)\1/g;
  for (const line of read(file).split('\n')) {
    if (!/reason|untrusted|gap\b|failClosed|failStop|Fail\.push|\bmake\(/i.test(line)) continue;
    for (const m of line.matchAll(at)) found.push(m[2]!);
  }
  return [...new Set(found)];
}

/** Text whose reason is one of the codes above, or that is not a refusal. */
const PASSES_ON = /^(?:convergence (?:stopped \(…: …\)|fail-closed: (?:predecessor )?…)|predecessor …(?:; halting active convergence round)?|untrusted earlier pass \(…\)|invalid …; halting active convergence round)$/;

/** The text of every refusal a function writes: a `why`, a `convReason`, the `reason` of a result that is not allowed, or the message a checker returns. */
function refusalTexts(file: string, functions: readonly string[]): string[] {
  const source = read(file);
  return [...new Set(functions.flatMap(name => {
    const start = source.search(new RegExp(`^(?:export )?function ${name}\\(`, 'm'));
    expect(start, `${name} in ${file}`).toBeGreaterThanOrEqual(0);
    const body = source.slice(start, source.indexOf('\n}\n', start));
    const statements = [
      ...body.matchAll(/\b(?:const why|convReason) =\s([\s\S]*?);\n/g),
      ...body.matchAll(/allowed: false,(?:(?!allowed:)[\s\S])*?\breason:([\s\S]*?)(?:,\n|, (?:lines|transientRefusal)|\n? *\};?\n)/g),
      ...(/\): string \| null \{/.test(body) ? body.matchAll(/\breturn ([^;]*[`"'][^;]*(?:;[^\n]*)?);\n/g) : []),
      ...body.matchAll(/\bfail(?:Closed|Stop)\(([\s\S]*?)\);\n/g),
    ].map(m => m[1]!);
    return statements.flatMap(text => [...text.matchAll(/(?<![=!]==? ?|\.test\(|includes\()(["'`])((?:(?!\1)[\s\S])*)\1/g)].map(m => m[2]!.replace(/\$\{[^}]*\}/g, '…')));
  }))].filter(text => /^[\w-][^\n]*[a-z]{3}/.test(text) && !PASSES_ON.test(text));
}

describe('what can refuse a review', () => {
  const produced = ['review-convergence-log.ts', 'review-convergence-voices.ts', 'review-convergence-bridge.ts', 'review-convergence.ts', 'review-convergence-approvals.ts', 'review-finding-state.ts']
    .flatMap(file => reasonCodes(file).map(code => ({ file, code })));

  test('every reason code in the source is in exactly one list', () => {
    expect(refusing.filter(c => FRESH_REVIEW_REASONS.includes(c))).toEqual([]);
    expect(new Set([...refusing, ...FRESH_REVIEW_REASONS]).size).toBe(refusing.length + FRESH_REVIEW_REASONS.length);
    expect(produced.filter(({ code }) => !refusing.includes(code) && !FRESH_REVIEW_REASONS.includes(code) && !NOT_A_GATE_REASON.has(code))).toEqual([]);
  });

  test('neither list names a code the source no longer writes', () => {
    const source = fs.readdirSync(LIB).filter(f => f.endsWith('.ts') && f !== 'review-refusals.ts' && f !== 'review-stop-policy.ts').map(read).join('\n');
    expect([...refusing, ...FRESH_REVIEW_REASONS].filter(c => !new RegExp(`["'\`]${c}["'\`]`).test(source))).toEqual([]);
  });

  test('every refusal the dispatch gate writes says what clears it', () => {
    const texts = [
      ...refusalTexts('branch-review-rounds.ts', ['decideDispatchGate', 'checkManifestGate']),
      ...refusalTexts('review-convergence-bridge.ts', ['checkActiveConvergenceGuard', 'checkActiveConvergenceCeilings', 'evaluateLiveConvergenceGate', 'evaluatePostConvergenceNewHeadAdmission', 'checkExplicitConvergenceCeilings']),
    ];
    expect(texts.length).toBeGreaterThan(30);
    expect(texts.filter(t => clearsRefusal(t) === null)).toEqual([]);
    for (const code of refusing) expect(clearsRefusal(code), code).not.toBeNull();
  });

  test('a code in neither list never refuses', () => {
    for (const code of [...FRESH_REVIEW_REASONS, 'a_reason_nobody_listed', undefined]) expect(canRefuseReview(code), String(code)).toBe(false);
  });
});

(process.platform === 'win32' ? describe.skip : describe)('a damaged file that may hide an owner\'s limit or hold', () => {
  const tmps: string[] = [];
  afterAll(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });

  test('refuses the review, prints the file to repair or delete, and doing that lets the review run', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-')), work = path.join(root, 'w'), state = path.join(root, 's');
    tmps.push(root);
    for (const d of [work, state]) fs.mkdirSync(d);
    const env: Record<string, string | undefined> = { ...process.env, HOME: state, GSTACK_HOME: state, GSTACK_STATE_ROOT: state, GSTACK_STATE_DIR: state, GSTACK_PROJECT_SLUG: 'rr-repo', GSTACK_CAPY: '', GSTACK_APPROVALS_MIRROR: '0', GSTACK_SESSION_KIND: 'unattended' };
    const git = (...args: string[]) => { const r = gitArgvIn(work, ['-c', 'user.name=Test Author', '-c', 'user.email=test@example.com', ...args], 30_000, env); expect(r.status, String(r.stderr)).toBe(0); };
    const bin = (name: string, ...args: string[]) => { const r = runScriptSync(path.join(LIB, '..', 'bin', name), args, { cwd: work, env, encoding: 'utf8', timeout: 60_000 }); return { status: r.status, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') }; };
    const put = (n: number) => { fs.writeFileSync(path.join(work, 'src.ts'), `export const n = ${n};\n`); git('add', '-A'); git('commit', '-qm', `n ${n}`); };
    git('init', '-q', '-b', 'main'); put(0);
    git('checkout', '-qb', 'feat/first'); put(1);
    const token = bin('gstack-review-log', '--start', 'review').out.trim().split('\n')[0]!;
    const logged = bin('gstack-review-log', '--finish', token, JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, findings: [] }));
    expect(logged.status, logged.err).toBe(0);
    git('checkout', '-qb', 'feat/second'); put(2);
    const plan = () => bin('gstack-review-plan', '--base', 'main', '--gate-tagged', '0').out;
    expect(plan()).toContain('NEXT: full');

    const linked = bin('gstack-review-continuity', 'transition', '--task', 'task-one', '--from', 'feat/first', '--base', 'main');
    expect(linked.status, linked.err + linked.out).toBe(0);
    expect(plan()).toContain('NEXT: full');
    const damaged: Array<[string, string, string]> = [
      ['link', continuityPaths(env, 'rr-repo').branchFile('feat/second'), 'TASK_CONTINUITY_HOLD'],
      ['settings', convergenceStatePath(env, 'rr-repo', 'feat/second'), 'persisted_state_corrupt_json'],
      ['approvals', path.join(state, 'projects', 'rr-repo', 'approvals', `${branchKey('feat/second')}.jsonl`), 'APPROVAL_RECORD_UNREADABLE'],
    ];
    for (const [name, file, reason] of damaged) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{ damaged');
      const refused = plan();
      expect(refused, name).toContain('NEXT: stop');
      expect(refused, name).toContain(reason);
      expect(refused.split('\n').find(l => l.startsWith('CLEARED_BY: ')), name).toContain(file);
      fs.rmSync(file);
      expect(plan(), name).toContain('NEXT: full');
    }
  }, 120_000);
});
