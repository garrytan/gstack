/**
 * GST-4192: the whole-pregate budget for gstack-ship-release finish, accept and push (the pre-push guards), and the repo
 * default every /ship step shares. Before this, those four calls stopped gstack-pregate after a fixed hour and printed
 * `PREGATE: unreadable (exit 143)` (Vorflux's Ember: gbrain's finish pregate ran past 60 minutes). Now `--step-timeout <s>`,
 * else `step_timeout_s` in the base branch's .gstack/pregate.json, else 3600 s sets the budget, and a stop at it prints
 * `PREGATE: time limit hit` with the way out.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { validateConfig } from '../lib/pregate/config';
import { pushBudget, stepBudget } from '../lib/ship-bin-common';
import { fakeGhScript, type FakeWorld } from './helpers/fake-gh-runs';
import { lineOf, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);
const fixtures: ShipFx[] = [];
const fx = (...a: Parameters<typeof shipFixture>) => { const f = shipFixture(...a); fixtures.push(f); return f; };
afterEach(() => { while (fixtures.length) fixtures.pop()!.cleanup(); });

const LANE = 'tests=printf " 3 pass\\n 0 fail\\nRan 3 tests across 1 file. [5.00ms]\\n"';
/** A guard that sleeps only once the test creates `<fixture root>/slow`, so setup steps that run the guards stay fast. */
const SLOW_GUARD = { id: 'slow', when: ['src/**'], command: 'if test -f ../slow; then sleep 6; fi', timeout_s: 600 };
const policyText = (extra: Record<string, unknown> = {}) => JSON.stringify({ dependencies: { '**': [] }, guards: [SLOW_GUARD], ...extra }) + '\n';
const slow = (f: ShipFx) => fs.writeFileSync(path.join(f.root, 'slow'), '');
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
    const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('PREGATE_CONFIG_INVALID');
    expect(r.stdout).toContain('step_timeout_s');
    expect(pushedHead(f)).toBe('');
    expect(stepBudget(f.work, 'main', undefined)).toEqual({ seconds: 3600, source: "the default, because origin/main's .gstack/pregate.json is unreadable or invalid" });
  });
});

describe('gstack-ship-release --step-timeout (GST-4192)', () => {
  // Value: protects=push takes the flag and refuses a bad value as usage before anything runs;
  //   fails_when=the flag is unknown or a bad value runs under the default; why_new=GST-4192; seam=release() argument checks
  test('push refuses a --step-timeout outside whole seconds 1 to 86400', () => {
    const f = fx();
    const args: Record<string, string[]> = {
      push: ['push', '--branch', 'feat', '--sha', f.sha()],
    };
    for (const cmd of Object.values(args)) for (const bad of ['0', '86401', '1.5', 'x']) {
      const r = f.run(RELEASE, [...cmd, '--step-timeout', bad]);
      expect([r.status, r.stderr], cmd[0]).toEqual([2, expect.stringContaining('--step-timeout needs whole seconds from 1 to 86400')]);
    }
    expect(f.run(RELEASE, ['--help']).stdout).toContain('--step-timeout <s>');
    const version = f.run(RELEASE, ['version', '--base', 'main', '--step-timeout', '60']);
    expect([version.status, version.stderr]).toEqual([2, expect.stringContaining('--step-timeout applies to push')]);
  });

  // Value: protects=push's pre-push guards stop at the step budget with a clear line and the way out, and nothing is pushed;
  //   the flag beats the repo default; fails_when=a kill at the limit reads as unreadable (exit 143), the fixed hour stays,
  //   or step_timeout_s beats --step-timeout; why_new=GST-4192; seam=gstack-pregate --stage guards under bin()'s spawn limit
  test('push: the guards stop at --step-timeout or step_timeout_s with PREGATE: time limit hit; the flag overrides the repo', () => {
    const f = fx({ '.gstack/pregate.json': policyText({ step_timeout_s: 2 }) });
    slow(f);
    const viaFlag = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat', '--step-timeout', '1']);
    expect(viaFlag.status).toBe(3);
    expect(lineOf(viaFlag.stdout, 'PREGATE')).toMatch(hit("the pre-push guards' pregate", 1, '--step-timeout'));
    expect(lineOf(viaFlag.stdout, 'STOP')).toContain('--step-timeout <s> above 1');
    expect(lineOf(viaFlag.stdout, 'STOP')).toContain('step_timeout_s');
    expect(viaFlag.stdout).not.toContain('unreadable');
    const viaRepo = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(viaRepo.status).toBe(3);
    expect(lineOf(viaRepo.stdout, 'PREGATE')).toMatch(hit("the pre-push guards' pregate", 2, FROM_REPO));
    f.git('remote', 'set-head', 'origin', '-d');
    const noHead = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(lineOf(noHead.stdout, 'PREGATE'), noHead.stdout).toMatch(hit("the pre-push guards' pregate", 2, FROM_REPO));
    expect(pushedHead(f)).toBe('');
    const raised = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat', '--step-timeout', '120']);
    expect(raised.status, raised.stdout).toBe(0);
    expect(lineOf(raised.stdout, 'GUARDS')).toMatch(/^GUARDS: pass/);
    expect(lineOf(raised.stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
  });
});

/** A hook in the clone (pre-push) or in the bare origin (post-receive). */
const hook = (dir: string, name: string, body: string) => fs.writeFileSync(path.join(dir, 'hooks', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const push = (f: ShipFx, ...extra: string[]) => f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat', ...extra]);

// Reported by @woodsonl (gstack#5818): git push had a fixed 600 s, and a repository whose pre-push hook runs its tests could not get past it.
describe('the time limit of git push itself', () => {
  test('is the step budget, with at least 600 s unless --step-timeout says otherwise', () => {
    const at = (extra: Record<string, unknown>, flag?: string) => { const f = fx({ '.gstack/pregate.json': policyText(extra) }); return pushBudget(f.work, 'main', flag); };
    expect(at({}).seconds).toBe(3600);
    expect(at({ step_timeout_s: 7200 })).toEqual({ seconds: 7200, source: expect.stringMatching(FROM_REPO) });
    expect(at({ step_timeout_s: 60 }).seconds).toBe(600);
    expect(at({ step_timeout_s: 7200 }, '90')).toEqual({ seconds: 90, source: '--step-timeout' });
  });

  test.skipIf(process.platform === 'win32')('a pre-push hook past the limit is stopped with what it started, and the way out is named', () => {
    const f = fx();
    const pids = path.join(f.root, 'pids');
    hook(path.join(f.work, '.git'), 'pre-push', `sleep 60 &\necho "$$ $!" > '${pids}'\nwait`);
    const r = push(f, '--step-timeout', '10');
    expect([r.status, r.stdout.trimEnd().split('\n').at(-1)], r.stdout).toEqual([3, 'PUSH: failed reason=PUSH_GIT_FAILED']);
    expect(lineOf(r.stdout, 'STOP')).toContain('ran past its 10 s budget (--step-timeout)');
    expect(lineOf(r.stdout, 'STOP')).toContain('--step-timeout <s> above 10');
    expect(pushedHead(f)).toBe('');
    const started = fs.readFileSync(pids, 'utf8').trim().split(' ').map(Number);
    expect(started).toHaveLength(2);
    expect(started.filter(alive)).toEqual([]);
  });

  test.skipIf(process.platform === 'win32')('counts as done when the remote took the commit before the limit', () => {
    const f = fx();
    hook(f.origin, 'post-receive', 'exec sleep 60');
    const r = push(f, '--step-timeout', '10');
    expect([r.status, lineOf(r.stdout, 'PUSH')], r.stdout).toEqual([0, `PUSH: pushed remote=origin ref=feat head=${f.sha()}`]);
    expect(pushedHead(f)).toContain(f.sha());
  });

  test.skipIf(process.platform === 'win32')('a hook that leaves something running in the background does not hold up a finished push', () => {
    const f = fx();
    hook(path.join(f.work, '.git'), 'pre-push', 'sleep 45 &\nexit 0');
    const began = performance.now();
    const r = push(f);
    expect([r.status, lineOf(r.stdout, 'PUSH')], r.stdout).toEqual([0, `PUSH: pushed remote=origin ref=feat head=${f.sha()}`]);
    expect(performance.now() - began).toBeLessThan(40_000);
  });
});
