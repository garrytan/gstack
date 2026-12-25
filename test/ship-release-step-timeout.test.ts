/**
 * GST-4192: the whole-pregate budget for gstack-ship-release finish, accept and push (the pre-push guards), and the repo
 * default every /ship step shares. Before this, those four calls stopped gstack-pregate after a fixed hour and printed
 * `PREGATE: unreadable (exit 143)` (Vorflux's Ember: gbrain's finish pregate ran past 60 minutes). Now `--step-timeout <s>`,
 * else `step_timeout_s` in the base branch's .gstack/pregate.json, else 3600 s sets the budget, and a stop at it prints
 * `PREGATE: time limit hit` with the way out, as gstack-ship-preflight has since #4429.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { validateConfig } from '../lib/pregate/config';
import { pushBudget, stepBudget } from '../lib/ship-bin-common';
import { fakeGhScript, type FakeWorld } from './helpers/fake-gh-runs';
import { lineOf, PREFLIGHT, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);
const fixtures: ShipFx[] = [];
const fx = (...a: Parameters<typeof shipFixture>) => { const f = shipFixture(...a); fixtures.push(f); return f; };
afterEach(() => { while (fixtures.length) fixtures.pop()!.cleanup(); });

const LANE = 'tests=printf " 3 pass\\n 0 fail\\nRan 3 tests across 1 file. [5.00ms]\\n"';
/** A guard that sleeps only once the test creates `<fixture root>/slow`, so setup steps that run the guards stay fast. */
const SLOW_GUARD = { id: 'slow', when: ['src/**'], command: 'if test -f ../slow; then sleep 6; fi', timeout_s: 600 };
const policyText = (extra: Record<string, unknown> = {}) => JSON.stringify({ dependencies: { '**': [] }, guards: [SLOW_GUARD], ...extra }) + '\n';
const slow = (f: ShipFx) => fs.writeFileSync(path.join(f.root, 'slow'), '');
const ready = (f: ShipFx) => { fs.mkdirSync(f.state, { recursive: true }); fs.writeFileSync(path.join(f.state, '.redact-prepush-prompted'), ''); };
const pushedHead = (f: ShipFx) => f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout.trim();
const FROM_REPO = /step_timeout_s from origin\/main@[0-9a-f]{12}:\.gstack\/pregate\.json/;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hit = (what: string, seconds: number, source: string | RegExp) =>
  new RegExp(`^PREGATE: time limit hit \\(${esc(what)} ran past its ${seconds} s budget, ${typeof source === 'string' ? esc(source) : source.source}, and was stopped with exit \\S+; no verdict\\)$`);

describe('step_timeout_s in .gstack/pregate.json (GST-4192)', () => {
  // Value: protects=the repo default is a typed policy key: whole seconds 1 to 86400 or null pass, anything else is PREGATE_CONFIG_INVALID;
  //   fails_when=the key is unknown (every repo that sets it is refused) or a bad value slips through; why_new=GST-4192; seam=validateConfig
  test('accepts whole seconds from 1 to 86400 or null, and refuses anything else', () => {
    const codes = (c: unknown) => validateConfig(c).map(e => `${e.code}:${e.path}`);
    for (const ok of [1, 7200, 86_400, null]) expect(codes({ step_timeout_s: ok })).toEqual([]);
    for (const bad of [0, -5, 86_401, 1.5, '3600', true]) expect(codes({ step_timeout_s: bad })).toEqual(['PREGATE_CONFIG_INVALID:step_timeout_s']);
  });

  // Value: protects=an invalid repo default refuses cleanly with the key named instead of running under a guessed budget;
  //   fails_when=the release bins read a bad value or pregate accepts it; why_new=GST-4192; seam=gstack-pregate config load
  test('an invalid step_timeout_s on the base refuses the pre-push guards and names the key', () => {
    const f = fx({ '.gstack/pregate.json': policyText({ step_timeout_s: 0 }) });
    ready(f);
    const r = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('PREGATE_CONFIG_INVALID');
    expect(r.stdout).toContain('step_timeout_s');
    expect(pushedHead(f)).toBe('');
    expect(stepBudget(f.work, 'main', undefined)).toEqual({ seconds: 3600, source: "the default, because origin/main's .gstack/pregate.json is unreadable or invalid" });
  });
});

describe('gstack-ship-preflight honors step_timeout_s (GST-4192)', () => {
  // Value: protects=preflight and release read the same repo default, and --step-timeout still wins; fails_when=preflight ignores
  //   step_timeout_s and keeps the fixed hour, or the repo value beats the flag; why_new=GST-4192; seam=gstack-pregate under preflight's spawn limit
  test('the base step_timeout_s bounds Step 5 without the flag; --step-timeout overrides it', () => {
    const f = fx({ '.gstack/pregate.json': policyText({ step_timeout_s: 2 }) });
    slow(f);
    const repo = f.run(PREFLIGHT, ['--tests-only', '--base', 'main', '--lane', LANE]);
    expect(repo.status).toBe(3);
    expect(lineOf(repo.stdout, 'PREGATE')).toMatch(hit("Step 5's whole pregate", 2, FROM_REPO));
    expect(repo.stdout).not.toContain('unreadable');
    const flag = f.run(PREFLIGHT, ['--tests-only', '--base', 'main', '--step-timeout', '120', '--lane', LANE]);
    expect(lineOf(flag.stdout, 'PREGATE'), flag.stdout).toMatch(/^PREGATE: (pass|warn)/);
  });
});

describe('gstack-ship-release --step-timeout (GST-4192)', () => {
  // Value: protects=finish, accept and push take the same flag and refuse a bad value as usage before anything runs;
  //   fails_when=the flag is unknown or a bad value runs under the default; why_new=GST-4192; seam=release() argument checks
  test('finish, accept and push refuse a --step-timeout outside whole seconds 1 to 86400', () => {
    const f = fx();
    const args: Record<string, string[]> = {
      finish: ['finish', '--base', 'main', '--reviewed-tree', 'x', '--docs-post', 'x', '--lane', LANE],
      accept: ['accept', '--base', 'main', '--lane', LANE],
      push: ['push', '--branch', 'feat'],
    };
    for (const cmd of Object.values(args)) for (const bad of ['0', '86401', '1.5', 'x']) {
      const r = f.run(RELEASE, [...cmd, '--step-timeout', bad]);
      expect([r.status, r.stderr], cmd[0]).toEqual([2, expect.stringContaining('--step-timeout needs whole seconds from 1 to 86400')]);
    }
    const help = f.run(RELEASE, ['--help']).stdout;
    expect(help).toContain('--step-timeout <s>');
    expect(help).toContain('push gives the same budget again to git push');
    expect(stepBudget(f.work, 'main', undefined)).toEqual({ seconds: 3600, source: 'the default; set --step-timeout or step_timeout_s' });
    const version = f.run(RELEASE, ['version', '--base', 'main', '--step-timeout', '60']);
    expect([version.status, version.stderr]).toEqual([2, expect.stringContaining('--step-timeout applies to finish, accept and push')]);
  });

  // Value: protects=push's pre-push guards stop at the step budget with a clear line and the way out, and nothing is pushed;
  //   the flag beats the repo default; fails_when=a kill at the limit reads as unreadable (exit 143), the fixed hour stays,
  //   or step_timeout_s beats --step-timeout; why_new=GST-4192; seam=gstack-pregate --stage guards under bin()'s spawn limit
  test('push: the guards stop at --step-timeout or step_timeout_s with PREGATE: time limit hit; the flag overrides the repo', () => {
    const f = fx({ '.gstack/pregate.json': policyText({ step_timeout_s: 2 }) });
    ready(f);
    slow(f);
    const viaFlag = f.run(RELEASE, ['push', '--branch', 'feat', '--step-timeout', '1']);
    expect(viaFlag.status).toBe(3);
    expect(lineOf(viaFlag.stdout, 'PREGATE')).toMatch(hit("the pre-push guards' pregate", 1, '--step-timeout'));
    expect(lineOf(viaFlag.stdout, 'STOP')).toContain('--step-timeout <s> above 1');
    expect(lineOf(viaFlag.stdout, 'STOP')).toContain('step_timeout_s');
    expect(viaFlag.stdout).not.toContain('unreadable');
    const viaRepo = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(viaRepo.status).toBe(3);
    expect(lineOf(viaRepo.stdout, 'PREGATE')).toMatch(hit("the pre-push guards' pregate", 2, FROM_REPO));
    f.git('remote', 'set-head', 'origin', '-d');
    const noHead = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(lineOf(noHead.stdout, 'PREGATE'), noHead.stdout).toMatch(hit("the pre-push guards' pregate", 2, FROM_REPO));
    expect(pushedHead(f)).toBe('');
    const raised = f.run(RELEASE, ['push', '--branch', 'feat', '--step-timeout', '120']);
    expect(raised.status, raised.stdout).toBe(0);
    expect(lineOf(raised.stdout, 'GUARDS')).toMatch(/^GUARDS: pass/);
    expect(lineOf(raised.stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
  });

  // Value: protects=git push, which runs the repo's own pre-push hook, gets --step-timeout instead of a fixed 600 s, and a
  //   stop at it names the budget and its source and stops the hook too; fails_when=the push keeps a fixed limit, a shorter
  //   step_timeout_s stops it, the hook is left running, or the stop reads like an auth or network failure; why_new=a pre-push hook running its suite past 10 minutes killed every push; seam=gitAsync() in pushOnce
  test('push: git push, with the pre-push hook inside it, gets --step-timeout and names it at the limit; a short step_timeout_s does not stop it', () => {
    const f = fx({ '.gstack/pregate.json': policyText({ step_timeout_s: 2 }) });
    ready(f);
    const finished = path.join(f.root, 'hook-finished');
    fs.writeFileSync(path.join(f.work, '.git/hooks/pre-push'), `#!/bin/sh\necho 'waiting for the database' >&2\nsleep 8\ntouch '${finished}'\n`, { mode: 0o755 });
    const stopped = (source: string, seconds: number) => new RegExp(`git push ran past its ${seconds} s budget \\(${esc(source)}\\) and was stopped, with any pre-push hook it started; origin does not show this commit yet: rerun push with --step-timeout <s> above ${seconds}`);
    const viaFlag = f.run(RELEASE, ['push', '--branch', 'feat', '--step-timeout', '4']);
    expect(viaFlag.status, viaFlag.stdout).toBe(3);
    expect(lineOf(viaFlag.stdout, 'STOP')).toMatch(stopped('--step-timeout', 4));
    expect(viaFlag.stdout.trimEnd().split('\n').pop()).toBe('PUSH: failed reason=PUSH_GIT_FAILED');
    expect(pushedHead(f)).toBe('');
    // Past the 8 s the stopped hook would have needed: it did not live on to its last line.
    Bun.sleepSync(9000);
    expect(fs.existsSync(finished)).toBe(false);
    // The guards passed on this tree in the run above, so this run reuses them and the repo's 2 s could reach only the push.
    const viaRepo = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(lineOf(viaRepo.stdout, 'GUARDS')).toMatch(/^GUARDS: pass \(reused /);
    expect(viaRepo.status, viaRepo.stdout).toBe(0);
    expect(lineOf(viaRepo.stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
    expect(fs.existsSync(finished)).toBe(true);
  });

  // Value: protects=a step_timeout_s sized for a fast pregate leaves git push the 600 s it always had, and a larger one raises it;
  //   fails_when=the repo value shortens the push, or the minimum overrides --step-timeout; why_new=review finding; seam=pushBudget
  test('push: step_timeout_s under 600 leaves git push 600 s, a larger one raises it, and --step-timeout is exact', () => {
    const short = fx({ '.gstack/pregate.json': policyText({ step_timeout_s: 40 }) });
    expect(pushBudget(short.work, 'main', undefined)).toEqual({ seconds: 600, source: expect.stringMatching(new RegExp(`^the least a push gets; ${FROM_REPO.source} is 40 s$`)) });
    expect(pushBudget(short.work, 'main', '4')).toEqual({ seconds: 4, source: '--step-timeout' });
    const long = fx({ '.gstack/pregate.json': policyText({ step_timeout_s: 7200 }) });
    expect(pushBudget(long.work, 'main', undefined)).toEqual({ seconds: 7200, source: expect.stringMatching(FROM_REPO) });
  });

  // Value: protects=a push whose hook leaves a background process ends when git exits and reports what git did; fails_when=push waits
  //   for that process to close git's output pipes, or reports a finished push as stopped; why_new=review finding; seam=settleOnExit in runAsync
  test('push: a process the pre-push hook leaves running does not hold the push open', () => {
    const f = fx({ '.gstack/pregate.json': policyText() });
    ready(f);
    fs.writeFileSync(path.join(f.work, '.git/hooks/pre-push'), '#!/bin/sh\nsleep 40 &\nexit 0\n', { mode: 0o755 });
    const started = Date.now();
    const r = f.run(RELEASE, ['push', '--branch', 'feat', '--step-timeout', '60']);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(r.status, r.stdout).toBe(0);
    expect(lineOf(r.stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
  });

  // Value: protects=a push the remote took before the limit is reported as pushed; fails_when=the stop claims a failure while the
  //   remote holds the commit, or the branch gets no upstream; why_new=review finding; seam=ask() after a timed-out push in pushOnce
  test('push: a push the remote took before the limit counts as pushed', () => {
    const f = fx({ '.gstack/pregate.json': policyText() });
    ready(f);
    const remote = f.git('remote', 'get-url', 'origin').stdout.trim();
    fs.mkdirSync(path.join(remote, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(remote, 'hooks/post-receive'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    const r = f.run(RELEASE, ['push', '--branch', 'feat', '--step-timeout', '6']);
    expect(r.status, r.stdout).toBe(0);
    expect(lineOf(r.stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
    const upstream = () => f.git('rev-parse', '--abbrev-ref', 'feat@{upstream}').stdout.trim();
    expect(upstream()).toBe('origin/feat');
    // The remote finished only after push gave up, so the rerun finds the commit there and no upstream.
    f.git('branch', '--unset-upstream', 'feat'); f.git('update-ref', '-d', 'refs/remotes/origin/feat');
    const rerun = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(lineOf(rerun.stdout, 'PUSH')).toMatch(/^PUSH: already_pushed /);
    expect(upstream()).toBe('origin/feat');
    // A link that failed is named and leaves the branch config set, so the next rerun must still notice the missing tracking ref.
    f.git('update-ref', '-d', 'refs/remotes/origin/feat');
    const lock = path.join(f.work, '.git/refs/remotes/origin/feat.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true }); fs.writeFileSync(lock, '');
    const blocked = f.run(RELEASE, ['push', '--branch', 'feat']);
    expect(lineOf(blocked.stdout, 'PUSH')).toMatch(/^PUSH: already_pushed /);
    expect(lineOf(blocked.stdout, 'UPSTREAM')).toContain('feat is not fully linked to origin/feat');
    fs.rmSync(lock);
    const config = path.join(f.work, '.git/config.lock');
    fs.writeFileSync(config, '');
    expect(lineOf(f.run(RELEASE, ['push', '--branch', 'feat']).stdout, 'UPSTREAM')).toContain('feat is not fully linked to origin/feat');
    fs.rmSync(config);
    expect(f.run(RELEASE, ['push', '--branch', 'feat']).stdout).not.toContain('UPSTREAM:');
    expect(upstream()).toBe('origin/feat');
  });

  // Value: protects=a landed push is read at the address it went to; fails_when=push asks the fetch address and reports a commit
  //   the push address holds as failed, or pushes it again; why_new=review finding; seam=ask() in pushOnce
  test('push: with a separate push address, a landed push is read there', () => {
    const f = fx({ '.gstack/pregate.json': policyText() });
    ready(f);
    const mirror = path.join(f.root, 'mirror.git');
    f.git('clone', '--bare', '-q', f.git('remote', 'get-url', 'origin').stdout.trim(), mirror);
    f.git('config', 'remote.origin.pushurl', mirror);
    fs.mkdirSync(path.join(mirror, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(mirror, 'hooks/post-receive'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    const r = f.run(RELEASE, ['push', '--branch', 'feat', '--step-timeout', '6']);
    expect(r.status, r.stdout).toBe(0);
    expect(lineOf(r.stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
    expect(r.stdout).not.toContain('UPSTREAM:');
    expect(lineOf(f.run(RELEASE, ['push', '--branch', 'feat']).stdout, 'PUSH')).toMatch(/^PUSH: already_pushed /);
    // A second push address without the commit still gets it.
    const second = f.git('remote', 'get-url', 'origin').stdout.trim();
    f.git('config', '--add', 'remote.origin.pushurl', second);
    expect(lineOf(f.run(RELEASE, ['push', '--branch', 'feat']).stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
    expect(f.git('--git-dir', second, 'rev-parse', 'refs/heads/feat').stdout.trim()).toBe(f.git('rev-parse', 'HEAD').stdout.trim());
  });

  // Value: protects=only the branch's own state on origin decides; fails_when=an unpushed tag hides a pushed branch, or push reports
  //   pushed when git would send no branch or origin has no address; why_new=review finding; seam=the dry run in pushOnce
  test('push: tags, a submodule-only push and an origin with no address do not pass for the branch', () => {
    const f = fx({ '.gstack/pregate.json': policyText() });
    ready(f);
    const push = () => f.run(RELEASE, ['push', '--branch', 'feat']).stdout;
    f.git('config', 'push.recurseSubmodules', 'only');
    expect(lineOf(push(), 'PUSH')).toBe('PUSH: failed reason=PUSH_GIT_FAILED');
    f.git('config', '--unset', 'push.recurseSubmodules');
    expect(lineOf(push(), 'PUSH')).toMatch(/^PUSH: pushed /);
    f.git('config', 'push.followTags', 'true'); f.git('tag', '-a', 'v9', '-m', 'v9');
    expect(lineOf(push(), 'PUSH')).toMatch(/^PUSH: already_pushed /);
    f.git('clone', '--bare', '-q', f.git('remote', 'get-url', 'origin').stdout.trim(), path.join(f.work, '.git/origin.git'));
    f.git('config', '--remove-section', 'remote.origin'); fs.symlinkSync('.git/origin.git', path.join(f.work, 'origin'));
    const unaddressed = push();
    expect(lineOf(unaddressed, 'PUSH')).toMatch(/^PUSH: failed /);
    expect(lineOf(unaddressed, 'STOP')).toContain('git remote get-url --push --all origin');
  });

  // Value: protects=a commit that only another repository holds never passes for pushed; fails_when=push reads an address already rewritten,
  //   so a second url.*.insteadOf rule sends the read elsewhere and push reports already_pushed; why_new=review finding; seam=ask() in pushOnce
  test('push: a url rewrite that points a read at another repository does not hide an unpushed commit', () => {
    const f = fx({ '.gstack/pregate.json': policyText() });
    ready(f);
    const real = f.git('remote', 'get-url', 'origin').stdout.trim(), other = path.join(f.root, 'other.git');
    f.git('clone', '--bare', '-q', f.work, other); // holds feat; origin does not
    f.git('config', 'remote.origin.pushurl', 'real:repo');
    f.git('config', `url.${real}.insteadOf`, 'real:repo'); f.git('config', `url.${other}.insteadOf`, real);
    const r = f.run(RELEASE, ['push', '--branch', 'feat']);
    // The secrets scan can't ask such an address what it holds, so push stops before it sends anything.
    expect(lineOf(r.stdout, 'PUSH'), r.stdout).toBe('PUSH: failed reason=PUSH_REFUSED');
    expect(lineOf(r.stdout, 'STOP')).toContain("origin couldn't be asked which commits it already has");
    expect(f.git('--git-dir', real, 'for-each-ref', 'refs/heads/feat').stdout.trim()).toBe('');
  });

  /** Steps 12-14.5 of a fixture ship: the reviewed tree, a micro bump and the docs snapshot finish reads. */
  const finishArgs = (f: ShipFx, lane: string) => {
    const reviewed = f.run(path.join(path.dirname(RELEASE), 'gstack-wtree'), []).stdout.trim();
    expect(f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro']).status).toBe(0);
    const post = path.join(f.root, 'post.json');
    expect(f.run(path.join(path.dirname(RELEASE), 'gstack-docs-candidate'), ['snapshot', '--out', post, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'README.md']).status).toBe(0);
    return ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--docs-post', post, '--lane', lane];
  };

  // Value: protects=a push that timed out against a remote it can no longer read tells you the commit may already be there;
  //   fails_when=the STOP line claims the commit is not on the remote, or the run exits 0; why_new=that branch had no test;
  //   seam=a pre-push hook that moves the bare remote away and then hangs past the step budget
  test('push: a timed-out push with an unreadable remote says the commit may be there', () => {
    const f = fx({ '.gstack/pregate.json': policyText() }); ready(f);
    const remote = f.git('remote', 'get-url', 'origin').stdout.trim();
    fs.writeFileSync(path.join(f.work, '.git/hooks/pre-push'), `#!/bin/sh\nmv '${remote}' '${remote}.gone'\nsleep 30\n`, { mode: 0o755 });
    const r = f.run(RELEASE, ['push', '--branch', 'feat', '--step-timeout', '6']);
    expect(r.status, r.stdout).toBe(3);
    expect(lineOf(r.stdout, 'STOP')).toContain('the remote could not be read, so the commit may be on it');
    expect(r.stdout.trimEnd().split('\n').pop()).toBe('PUSH: failed reason=PUSH_GIT_FAILED');
  });

  // Value: protects=finish's rerun on the stamped tree stops at the step budget with a clear line and the CI-carry way out;
  //   fails_when=it prints PREGATE: unreadable (exit 143) or keeps the fixed hour; why_new=Ember's gbrain finish (GST-4192);
  //   seam=gstack-pregate under bin()'s spawn limit
  test('finish: the stamped-tree pregate stops at step_timeout_s with PREGATE: time limit hit and the way out', () => {
    const f = fx({ '.gstack/pregate.json': policyText({ step_timeout_s: 2 }) });
    const args = finishArgs(f, LANE);
    slow(f);
    const r = f.run(RELEASE, args);
    expect(r.status, r.stdout).toBe(3);
    expect(lineOf(r.stdout, 'PREGATE')).toMatch(hit("finish's pregate on the stamped tree", 2, FROM_REPO));
    expect(lineOf(r.stdout, 'STOP')).toContain('ship_lanes_from');
    expect(lineOf(r.stdout, 'STOP')).toContain('gstack-ci-carry wait --base main');
    expect(lineOf(r.stdout, 'STOP')).toContain('rerun finish with --step-timeout <s> above 2');
    expect(r.stdout).not.toContain('unreadable');
  });

  // Value: protects=finish's other pregate, the preflight stage it runs when a CI-mapped lane is deferred to accept, stops at the
  //   step budget the same way; fails_when=that branch loses its time-limit check and prints PREGATE: preflight unreadable (exit 143);
  //   why_new=/gstack-ship pass 1 testing finding on GST-4192; seam=gstack-evidence record-ci with no CI run, gstack-pregate --stage preflight
  test('finish: the deferred-lane preflight stage stops at step_timeout_s with PREGATE: time limit hit', () => {
    const FREE = "printf ' 3 pass\\n 0 fail\\nRan 3 tests across 1 file. [1.00ms]\\n' >&2";
    const PROFILE = { workflow: 'free.yml', events: ['pull_request', 'workflow_dispatch'], jobs: ['suite'], artifact: 'tested-tree', os: 'Linux' };
    const f = fx({
      '.gstack/pregate.json': policyText({ step_timeout_s: 2, run_profiles: { 'ci/free': PROFILE }, ship_lanes_from: { [FREE]: { profiles: ['ci/free'], inventory: "printf 'test/a.test.ts\\n'" } } }),
      '.github/workflows/free.yml': 'name: Free\non: [pull_request, workflow_dispatch]\njobs:\n  suite:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun test\n',
    });
    const world: FakeWorld = { runs: [], jobs: {}, trees: {} };
    fs.writeFileSync(path.join(f.root, 'world.json'), JSON.stringify(world));
    f.gh(fakeGhScript(path.join(f.root, 'world.json')));
    const args = finishArgs(f, `free=${FREE}`);
    slow(f);
    const r = f.run(RELEASE, args);
    expect(r.status, r.stdout).toBe(3);
    expect(lineOf(r.stdout, 'EVIDENCE')).toMatch(/^EVIDENCE: DEFERRED label=free /);
    expect(lineOf(r.stdout, 'PREGATE')).toMatch(hit("finish's pregate preflight on the stamped tree", 2, FROM_REPO));
    expect(lineOf(r.stdout, 'STOP')).toContain('rerun finish with --step-timeout <s> above 2');
    expect(lineOf(r.stdout, 'STOP')).not.toContain('ship_lanes_from');
    expect(r.stdout).not.toContain('unreadable');
  });

  // Value: protects=accept's final-tree pregate stops at --step-timeout with a clear line; fails_when=it prints unreadable
  //   (exit 143) or ignores the flag; why_new=GST-4192; seam=fake gh CI run, gstack-pregate under bin()'s spawn limit
  test('accept: the final-tree pregate stops at --step-timeout with PREGATE: time limit hit', () => {
    const FREE = "printf ' 3 pass\\n 0 fail\\nRan 3 tests across 1 file. [1.00ms]\\n' >&2";
    const PROFILE = { workflow: 'free.yml', events: ['pull_request', 'workflow_dispatch'], jobs: ['suite'], artifact: 'tested-tree', os: 'Linux' };
    const TESTS = ['test/a.test.ts'];
    const passing = "import { expect, test } from 'bun:test';\ntest('ok', () => expect(1).toBe(1));\n";
    const f = fx({
      '.gstack/pregate.json': policyText({ dependencies: { 'src/**': ['test/a.test.ts'], 'test/**': [] }, run_profiles: { 'ci/free': PROFILE }, ship_lanes_from: { [FREE]: { profiles: ['ci/free'], inventory: `printf '${TESTS.join('\\n')}\\n'` } } }),
      '.github/workflows/free.yml': 'name: Free\non: [pull_request, workflow_dispatch]\njobs:\n  suite:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun test\n',
      'test/a.test.ts': passing,
    });
    const head = f.git('rev-parse', 'HEAD').stdout.trim();
    const tree = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    const run = { id: 7, run_attempt: 1, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', head_sha: head, path: '.github/workflows/free.yml', created_at: at(20), run_started_at: at(20), updated_at: at(5), repository: { full_name: 'fx/fx' }, head_repository: { full_name: 'fx/fx' } };
    const w: FakeWorld = { runs: [run] as FakeWorld['runs'], jobs: { 7: [{ name: 'suite', conclusion: 'success', completed_at: at(5) }] }, trees: { 7: { run_id: 7, run_attempt: 1, event: 'workflow_dispatch', sha: head, tree, files: TESTS, tests: 1, os: 'Linux' } } };
    fs.writeFileSync(path.join(f.root, 'world.json'), JSON.stringify(w));
    f.gh(fakeGhScript(path.join(f.root, 'world.json')));
    const early = (f.markPrompted(), f.run(RELEASE, ['push', '--branch', 'feat', '--early', '--base', 'main']));
    expect(early.status, early.stdout).toBe(0);
    slow(f);
    const r = f.run(RELEASE, ['accept', '--base', 'main', '--lane', `free=${FREE}`, '--wait', '0', '--step-timeout', '2']);
    expect(r.status, r.stdout).toBe(3);
    expect(lineOf(r.stdout, 'PREGATE')).toMatch(hit("accept's pregate on the final tree", 2, '--step-timeout'));
    expect(lineOf(r.stdout, 'STOP')).toContain('rerun accept with --step-timeout <s> above 2');
    expect(r.stdout).not.toContain('unreadable');
  });
});
