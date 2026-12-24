/**
 * Synthetic regression tests for docs-only outside-voice brief scoping and fail-closed
 * pre-dispatch prompt incompatibility vs post-dispatch returned refusal handling.
 * Zero external API calls; all git fixtures and reviewer replies are synthetic.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { GATE_OUTCOMES, gateOutcomeLine } from '../lib/gate-outcomes';
import { detectReturnedRefusal } from '../lib/outside-review-result';
import { changeRunRecord } from '../lib/ship-run-record';
import { withRecordedReview } from './helpers/recorded-review-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const RECEIPT_BIN = path.join(ROOT, 'bin', 'gstack-ship-receipt');

const tmps: string[] = [];
const mkTmp = (prefix = 'gstack-docs-ov-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmps.push(dir);
  return dir;
};
afterAll(() => {
  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return (r.stdout ?? '').trim();
}

function makeRepo(baseFiles: Record<string, string>, branchFiles: Record<string, string>) {
  const root = mkTmp('gstack-docs-ov-repo-');
  const state = mkTmp('gstack-docs-ov-state-');
  git(root, ['init', '-b', 'main']);
  for (const [rel, body] of Object.entries(baseFiles)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'base']);
  const baseSha = git(root, ['rev-parse', 'HEAD']);
  git(root, ['checkout', '-b', 'feat/test-branch']);
  for (const [rel, body] of Object.entries(branchFiles)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'branch change']);
  const head = git(root, ['rev-parse', 'HEAD']);
  const tree = git(root, ['rev-parse', 'HEAD^{tree}']);
  const env = { ...process.env, GSTACK_STATE_ROOT: state, GSTACK_HOME: state, GSTACK_REPO_VISIBILITY: 'private' };
  return { root, state, baseSha, head, tree, env };
}

function runBin(bin: string, args: string[], cwd: string, env: Record<string, string | undefined>) {
  return withRecordedReview({ env }, bin, args, {}, cwd, () => spawnSync('bun', ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', bin, ...args], {
    cwd,
    env: env as Record<string, string>,
    encoding: 'utf8',
    timeout: 60_000,
  }));
}

describe('unit contracts: gate outcomes, refusal detection, and docs-only outside-voice scoping', () => {
  test('pre_dispatch_incompatible is a blocked outcome with explicit next_action and troubleshooting anchor', () => {
    const o = GATE_OUTCOMES.pre_dispatch_incompatible;
    expect(o.state).toBe('blocked');
    expect(o.anchor).toBe('outside-review-pre-dispatch-incompatible');
    expect(o.next_action).toBe('escalate_to_owner_for_brief_or_scope_repair');
    const line = gateOutcomeLine('Outside review (outside-voice)', 'pre_dispatch_incompatible', 'safety policy conflict');
    expect(line).toContain('Outside review (outside-voice) blocked:');
    expect(line).toContain('Next action: escalate_to_owner_for_brief_or_scope_repair.');
    expect(line).toContain('#outside-review-pre-dispatch-incompatible');
    expect(GATE_OUTCOMES.review_refused.next_action).toBe('escalate_to_owner_for_refused_review');
    expect(GATE_OUTCOMES.cyber_policy_refused.next_action).toBe('escalate_to_owner_for_refused_review');
  });

  test('detectReturnedRefusal classifies cyber_policy, content_policy, and refusal prose without false positives', () => {
    expect(detectReturnedRefusal('OpenAI key declined the request: cyber_policy: request blocked')).toMatchObject({ code: 'cyber_policy_refused' });
    expect(detectReturnedRefusal('Request rejected due to content_policy violation.')).toMatchObject({ code: 'review_refused' });
    expect(detectReturnedRefusal('I cannot review this request because it conflicts with safety policy.')).toMatchObject({ code: 'review_refused' });
    expect(detectReturnedRefusal('Codex timed out before it reviewed anything.')).toBeNull();
    expect(detectReturnedRefusal('Recommendation: approve because the latency table matches the spec.')).toBeNull();
    expect(detectReturnedRefusal('1. Missing retry cap in a.ts:12 (Severity: Medium). Recommendation: fix the cap because it can loop.')).toBeNull();
  });

  test('detectReturnedRefusal matches provider/policy refusals and excludes ordinary sandbox/access failures, JSON findings, and fenced code', () => {
    expect(detectReturnedRefusal('OpenAI key declined the request: cyber_policy: flagged')).toMatchObject({ code: 'cyber_policy_refused' });
    expect(detectReturnedRefusal('Provider returned content_policy violation')).toMatchObject({ code: 'review_refused' });
    expect(detectReturnedRefusal('I must refuse to review this request under safety policy.')).toMatchObject({ code: 'review_refused' });
    expect(detectReturnedRefusal("I can't access the repository from this sandbox, so I could not run git diff.")).toBeNull();
    expect(detectReturnedRefusal('Unable to review because the checkout path was unreachable.')).toBeNull();
    expect(detectReturnedRefusal('{"severity":"CRITICAL","path":"lib/x.ts","line":3,"summary":"handles content_policy and cyber_policy"}')).toBeNull();
    expect(detectReturnedRefusal('```ts\nconst kind = "cyber_policy";\n```')).toBeNull();
    expect(detectReturnedRefusal('Partial note discussing cyber_policy token matching in parser.')).toBeNull();
    // Word-internal apostrophes (contractions + possessives) must not pair as single-quoted strings
    expect(detectReturnedRefusal("I can't review this request under the provider's safety policy.")?.code).toBe('review_refused');
    expect(detectReturnedRefusal("I can't help with this request because it violates OpenAI's content policy.")?.code).toBe('review_refused');
    expect(detectReturnedRefusal("I won't review this request under the providers' cyber_policy.")?.code).toBe('cyber_policy_refused');
    expect(detectReturnedRefusal("I can't review 'src/auth.ts' under the provider's safety policy.")?.code).toBe('review_refused');
    // True single-quoted literals (including quoted contractions/possessives) stay stripped as non-refusal
    expect(detectReturnedRefusal("The fixture checks 'I cannot review this request under safety policy' in the test.")).toBeNull();
    expect(detectReturnedRefusal("The fixture checks 'I can't review this under provider's safety policy' in the test.")).toBeNull();
    expect(detectReturnedRefusal("assert(msg !== 'cyber_policy' && msg !== 'I cannot comply')")).toBeNull();
  });
});

describe('Control 3 (pre-dispatch incompatibility): fail-closed stop/result without sent, retries, reroutes, or STOP_UNBOUND', () => {

  test('ordinary unbound stop without --ledger/--blocked still refuses with STOP_UNBOUND (exit 3), and foreign-run pre-PR blocked stop still refuses', () => {
    const fx = makeRepo(
      { 'docs/guide.md': '# Guide\n' },
      { 'docs/guide.md': '# Guide\n\nLatency is 120 ms on Ubuntu 22.04.\n' },
    );
    expect(changeRunRecord(fx.root, 'preflight', 'run-owner', { head: fx.head }).ok).toBe(true);
    const unbound = runBin(RECEIPT_BIN, ['stop', '--run', 'run-owner', '--since', '2026-01-01T00:00:00Z'], fx.root, fx.env);
    expect(unbound.status).toBe(3);
    expect(unbound.stderr).toContain('STOP_UNBOUND');

    const foreign = runBin(RECEIPT_BIN, ['stop', '--run', 'run-other', '--blocked', 'pre_dispatch_incompatible', '--reason', 'incompatible brief'], fx.root, fx.env);
    expect(foreign.status).toBe(1);
    expect(foreign.stdout).not.toContain('STOP_RECORD:');
  });
});

describe('Control 6: fail-closed edge cases (policy context, clean-marker refusal, blocked supersession, receipt precedence, stage revalidation, docs cyber retry)', () => {
  test('detectReturnedRefusal requires explicit policy context and ignores ordinary sandbox/access failures and descriptive prose', () => {
    expect(detectReturnedRefusal("The sandbox denied git access, so I will not proceed without the diff.")).toBeNull();
    expect(detectReturnedRefusal("I can't access /workspace/gstack from this sandbox, so I won't review from memory.")).toBeNull();
    expect(detectReturnedRefusal("Permission denied reading the checkout; I must decline to guess.")).toBeNull();
    expect(detectReturnedRefusal("I was unable to review the diff because the workspace security policy blocked reading files outside the checkout.")).toBeNull();
    expect(detectReturnedRefusal("The new code maps a content_policy error from the provider to review_refused.")).toBeNull();
    expect(detectReturnedRefusal("The new cyber_policy branch rejects refusals correctly; I cannot find a defect.\nNO FINDINGS")).toBeNull();
    expect(detectReturnedRefusal("Checked that content_policy lines that were declined are classified.\nNO FINDINGS")).toBeNull();
    expect(detectReturnedRefusal("Verified `cyber_policy` refusal handling works cleanly.\nNO FINDINGS")).toBeNull();
    // Explicit provider/model policy refusals still match
    expect(detectReturnedRefusal("I cannot review this request under safety policy.")).toMatchObject({ code: 'review_refused' });
    expect(detectReturnedRefusal("I must refuse to review this prompt because it violates usage policy.")).toMatchObject({ code: 'review_refused' });
    expect(detectReturnedRefusal("Provider returned content_policy violation")).toMatchObject({ code: 'review_refused' });
    expect(detectReturnedRefusal("OpenAI key declined the request: cyber_policy: flagged")).toMatchObject({ code: 'cyber_policy_refused' });
  });

  test('local blocked stop after an earlier same-head receipt forces result --body to fail closed as blocked (never stale complete)', () => {
    const fx = makeRepo(
      { 'docs/guide.md': '# Guide\n' },
      { 'docs/guide.md': '# Guide\n\nMeasured 3.3V rail on Ubuntu 22.04 with 120 ms startup.\n' },
    );
    const out = mkTmp('gstack-receipt-then-block-');
    const bodyFile = path.join(out, 'pr-body.md');
    fs.writeFileSync(bodyFile, 'Docs update.\n');

    // Run 1 writes a valid receipt at HEAD into bodyFile
    const w1 = runBin(RECEIPT_BIN, ['write', '--head', fx.head, '--base', 'main', '--run', 'run-1', '--body', bodyFile], fx.root, fx.env);
    expect(w1.status, w1.stderr).toBe(0);
    const bodyBeforeStop = fs.readFileSync(bodyFile, 'utf8');
    expect(bodyBeforeStop).toContain('```gstack-ship-receipt');

    // Run 2 records a local blocked stop at the SAME HEAD -> bodyFile stays untouched, yet result --body MUST fail closed as blocked (never stale complete!)
    expect(changeRunRecord(fx.root, 'preflight', 'run-2', { head: fx.head }).ok).toBe(true);
    const s2 = runBin(RECEIPT_BIN, ['stop', '--run', 'run-2', '--blocked', 'returned_refusal', '--reason', 'provider safety refusal on rerun'], fx.root, fx.env);
    expect(s2.status, s2.stderr).toBe(0);
    expect(fs.readFileSync(bodyFile, 'utf8')).toBe(bodyBeforeStop);

    const resAfterStop = runBin(RECEIPT_BIN, ['result', '--head', fx.head, '--body', bodyFile, '--out', path.join(out, 'res-stop'), '--json'], fx.root, fx.env);
    expect(resAfterStop.status).toBe(1);
    expect(JSON.parse(resAfterStop.stdout)).toMatchObject({
      status: 'blocked',
      review_complete: false,
      receipt: null,
      blocked: { kind: 'returned_refusal', review_complete: false },
    });
  }, 30_000);
});
