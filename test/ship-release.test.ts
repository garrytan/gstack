/**
 * gstack-ship-release (GSTA-167 PR 4): /ship Step 12 (version), Steps 15-16 (finish) and
 * Step 17 (push). These are the checks those steps used to spell out as shell blocks,
 * moved into the bin; each STOP is a place the prose leaves the decision to the agent.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RESULT_CODES } from '../lib/result-codes';
import { BUMP_NEVER_KEY_VERSION } from '../lib/ship-policy';
import { lineOf, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(60_000);
const fixtures: ShipFx[] = [];
const fx = (...a: Parameters<typeof shipFixture>) => { const f = shipFixture(...a); fixtures.push(f); return f; };
afterEach(() => { while (fixtures.length) fixtures.pop()!.cleanup(); });
const read = (f: ShipFx, p: string) => fs.readFileSync(path.join(f.work, p), 'utf8');

describe('version', () => {
  // Value: protects=FRESH never picks a level itself (unless the policy pins patch), and a chosen level writes VERSION, the manifest and the CHANGELOG heading through gstack-version-bump; fails_when=the bin guesses a level, or hand-writes versions;
  //   why_new=moved from Step 12 items 1-5; seam=gstack-version-bump, gstack-next-version; no_claim=the queue's live host read
  test('FRESH stops for BUMP_LEVEL; --bump micro writes VERSION, package.json and moves [Unreleased]', () => {
    const f = fx();
    const ask = f.run(RELEASE, ['version', '--base', 'main']);
    expect(ask.status).toBe(3);
    expect(ask.stdout).toMatch(/^STOP: BUMP_LEVEL needed \(FRESH, /m);
    expect(read(f, 'VERSION')).toBe('1.0.0.0\n');
    const w = f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--why', 'one line']);
    expect(w.status).toBe(0);
    expect(lineOf(w.stdout, 'VERSION')).toMatch(/^VERSION: 1\.0\.0\.0 -> 1\.0\.0\.1 level=micro state=FRESH /);
    expect(read(f, 'VERSION')).toBe('1.0.0.1\n');
    expect(JSON.parse(read(f, 'package.json')).version).toBe('1.0.0');
    expect(read(f, 'CHANGELOG.md')).toContain('1.0.0.1');
    expect(w.stdout).toContain('NEXT: ');
  });

  // Value: protects=ALREADY_BUMPED keeps its version without a write, DRIFT_UNEXPECTED stops, stamp-at-merge skips, and an explicit version must be above base; fails_when=a re-run double-bumps, a manual manifest edit is overwritten, or a stamp-at-merge repo gets a version;
  //   why_new=moved from Step 12's state dispatch; seam=gstack-version-bump classify, gstack-ship-policy; no_claim=the rebump question's answer
  test('ALREADY_BUMPED keeps, DRIFT_UNEXPECTED stops, stamp-at-merge skips, a version at or below base stops', () => {
    const bumped = fx({}, { VERSION: '1.0.1.0\n', 'package.json': '{"name":"fx","version":"1.0.1"}\n' });
    const kept = bumped.run(RELEASE, ['version', '--base', 'main']);
    expect(lineOf(kept.stdout, 'VERSION')).toMatch(/^VERSION: 1\.0\.0\.0 -> 1\.0\.1\.0 level=patch state=ALREADY_BUMPED .*\(kept, no write\)$/);
    expect(read(bumped, 'VERSION')).toBe('1.0.1.0\n');
    const drift = fx({}, { 'package.json': '{"name":"fx","version":"9.0.0"}\n' });
    const d = drift.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro']);
    expect(d.status).toBe(3);
    expect(d.stdout).toContain('STOP: package.json disagrees with VERSION');
    const stamp = fx({ '.gstack/ship-policy.json': '{"queue_mode":"stamp-at-merge"}\n' });
    const s = stamp.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro']);
    expect(s.status).toBe(0);
    expect(lineOf(s.stdout, 'VERSION')).toContain('skipped (policy: queue_mode stamp-at-merge');
    expect(read(stamp, 'VERSION')).toBe('1.0.0.0\n');
    const low = fx();
    expect(low.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--version', '0.9.0.0']).stdout).toContain('STOP: 0.9.0.0 is not above the base version 1.0.0.0');
  });
});

describe('version: keeping VERSION and waiting for the bump answer (GST-380)', () => {
  const UNATTENDED = { GSTACK_SESSION_KIND: 'unattended' };
  const untouched = (f: ShipFx) => {
    expect(read(f, 'VERSION')).toBe('1.0.0.0\n');
    expect(JSON.parse(read(f, 'package.json')).version).toBe('1.0.0');
    expect(read(f, 'CHANGELOG.md')).toContain('## [Unreleased]');
    expect(f.git('status', '--porcelain').stdout).toBe('');
  };

  // Value: protects=a repo whose unit PRs never change VERSION can pass Step 12 with --keep-current or --version <current> on a FRESH branch, and nothing is written or claimed; fails_when=FRESH demands a level before it reads those flags (gstack-evals#85: BUMP_LEVEL needed for all three flags);
  //   why_new=GST-380; seam=gstack-version-bump classify; no_claim=the queue's live host read
  test('FRESH under bump ask: --keep-current and --version <current> keep VERSION with no write', () => {
    for (const args of [['--keep-current'], ['--version', '1.0.0.0']]) {
      const f = fx();
      const r = f.run(RELEASE, ['version', '--base', 'main', ...args]);
      expect([r.status, lineOf(r.stdout, 'VERSION')]).toEqual([0, expect.stringMatching(/^VERSION: 1\.0\.0\.0 kept \(FRESH, /)]);
      expect(r.stdout).toContain('NEXT: ');
      untouched(f);
    }
    const g = fx();
    const incomplete = g.run(RELEASE, ['version', '--base', 'main', '--accept-incomplete']);
    expect([incomplete.status, incomplete.stdout.includes('--keep-current')]).toEqual([3, true]);
    untouched(g);
  });

  // Value: protects=in a session no person answers (unattended, spawned, OpenClaw, headless) a bump under bump ask waits for the owner's words before anything is written; fails_when=the bin writes VERSION on a --bump the agent took as the recommended option (gstack-evals#89 wrote 0.0.2 before anyone was asked);
  //   why_new=GST-380; seam=gstack-session-kind's classification, gstack-version-bump write; no_claim=that the words came from the owner
  test('an unattended --bump under bump ask stops with BUMP_ANSWER_REQUIRED and writes nothing until --answer', () => {
    const sessions: Record<string, string>[] = [UNATTENDED, { GSTACK_SESSION_KIND: 'spawned' }, { OPENCLAW_SESSION: '1' }, { GSTACK_HEADLESS: '1' }];
    for (const env of sessions) {
      const f = fx();
      const r = f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--why', 'small'], env);
      expect([r.status, /^STOP: BUMP_ANSWER_REQUIRED/m.test(r.stdout), r.stdout.includes('--keep-current')]).toEqual([3, true, true]);
      untouched(f);
    }
    const f = fx();
    expect(f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--answer', '--why', 'x'], UNATTENDED).status).toBe(2);
    for (const bad of [' ', 'a\nb', 'x'.repeat(201)]) expect(f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--answer', bad], UNATTENDED).status).toBe(2);
    untouched(f);
    const ok = f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--answer', 'micro is fine'], UNATTENDED);
    expect([ok.status, read(f, 'VERSION')]).toEqual([0, '1.0.0.1\n']);
    const rebump = f.run(RELEASE, ['version', '--base', 'main', '--version', '2.0.0.0'], UNATTENDED);
    expect([rebump.status, rebump.stdout.includes('BUMP_ANSWER_REQUIRED'), rebump.stdout.includes('Ask: --version 2.0.0.0 (recommended), keep 1.0.0.1'), read(f, 'VERSION')]).toEqual([3, true, true, '1.0.0.1\n']);
    expect(f.run(RELEASE, ['version', '--base', 'main', '--version', '1.0.0.0'], UNATTENDED).stdout).toContain('STOP: 1.0.0.0 is not above the base version 1.0.0.0');
    const rewritten = f.run(RELEASE, ['version', '--base', 'main', '--version', '2.0.0.0', '--answer', 'go to 2.0.0.0'], UNATTENDED);
    expect([rewritten.status, read(f, 'VERSION')]).toEqual([0, '2.0.0.0\n']);
    const both = fx().run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', '--version', '1.0.0.5'], UNATTENDED);
    expect([both.status, both.stdout.includes('Ask: --bump micro --version 1.0.0.5 (recommended)')]).toEqual([3, true]);
    const patch = fx({ '.gstack/ship-policy.json': '{"bump":"patch"}\n' });
    expect([patch.run(RELEASE, ['version', '--base', 'main'], UNATTENDED).status, read(patch, 'VERSION')]).toEqual([0, '1.0.1.0\n']);
  });

  // Value: protects=bump never keeps VERSION with no flag and no question, refuses a bump or a different --version, and stops on a branch that moved VERSION; fails_when=a never repo gets a write, a question, or a silently kept bump;
  //   why_new=GST-380 added bump never; seam=gstack-ship-policy show-effective, gstack-version-bump classify; no_claim=the release process's own bump
  test('bump never keeps VERSION with no flag, refuses a bump, and stops on a bumped branch', () => {
    const policy = { '.gstack/ship-policy.json': JSON.stringify({ bump: 'never', min_gstack_version: BUMP_NEVER_KEY_VERSION }) + '\n' };
    const f = fx(policy);
    const kept = f.run(RELEASE, ['version', '--base', 'main'], UNATTENDED);
    expect([kept.status, lineOf(kept.stdout, 'VERSION')]).toEqual([0, 'VERSION: 1.0.0.0 kept (policy: bump never; no write)']);
    for (const args of [['--bump', 'micro', '--answer', 'yes'], ['--version', '1.0.0.1']]) {
      const r = f.run(RELEASE, ['version', '--base', 'main', ...args]);
      expect([r.status, r.stdout.includes('STOP: policy bump never: unit PRs keep VERSION at 1.0.0.0')]).toEqual([3, true]);
    }
    untouched(f);
    const bumped = fx(policy, { VERSION: '1.0.0.1\n' });
    const moved = bumped.run(RELEASE, ['version', '--base', 'main']);
    expect([moved.status, moved.stdout.includes('STOP: VERSION moved from 1.0.0.0 to 1.0.0.1 but the policy says bump never')]).toEqual([3, true]);
    const stale = fx(policy, { VERSION: '1.0.0.1\n', 'package.json': '{"name":"fx","version":"0.9.0"}\n' });
    const drift = stale.run(RELEASE, ['version', '--base', 'main']);
    expect([drift.status, drift.stdout.includes('but the policy says bump never'), drift.stdout.includes('REPAIR:')]).toEqual([3, true, false]);
  });

  // Value: protects=a --bump beside --keep-current or --version <current> is a contradiction the bin names instead of picking one; fails_when=it silently keeps or silently bumps;
  //   why_new=GST-380 review F8 (flag precedence); seam=none; no_claim=-
  test('--bump or --version <other> with --keep-current or --version <current> stops and writes nothing', () => {
    const f = fx();
    for (const args of [['--keep-current'], ['--version', '1.0.0.0']]) {
      const r = f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro', ...args]);
      expect([r.status, r.stdout.includes('STOP: --bump micro moves VERSION and')]).toEqual([3, true]);
    }
    const keepAndMove = f.run(RELEASE, ['version', '--base', 'main', '--keep-current', '--version', '1.0.0.5']);
    expect([keepAndMove.status, keepAndMove.stdout.includes('STOP: --version 1.0.0.5 moves VERSION and --keep-current keeps it')]).toEqual([3, true]);
    untouched(f);
  });
});

describe('push', () => {
  // Value: protects=only the commit that was tested leaves the machine, and a first push asks nothing; fails_when=a commit made after the tests is pushed, or a one-time offer stops the push;
  //   why_new=the one-page ship; seam=git ls-remote, gstack-pregate sealed; no_claim=that the tests ran
  test('another branch, no commit named or a commit after the tests stops; then it pushes once, with no setup question', () => {
    const f = fx();
    expect(f.run(RELEASE, ['push']).status).toBe(2);
    expect(f.run(RELEASE, ['push', '--branch', 'feat']).stderr).toContain('push needs --sha <the commit you tested>');
    const moved = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'other']);
    expect(moved.status).toBe(3);
    expect(moved.stdout).toContain('STOP: HEAD is on feat, not other');
    const tested = f.sha();
    f.write({ 'src/late.ts': 'export const late = 1;\n' }); f.commit('a commit after the tests');
    const untested = f.run(RELEASE, ['push', '--sha', tested, '--branch', 'feat']);
    expect([untested.status, untested.stdout.includes(`not the tested commit ${tested.slice(0, 12)}`)]).toEqual([3, true]);
    expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout).toBe('');
    const pushed = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(pushed.status).toBe(0);
    expect(lineOf(pushed.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=feat head=[0-9a-f]{40}$/);
    expect(lineOf(f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']).stdout, 'PUSH')).toMatch(/^PUSH: already_pushed remote=origin ref=feat head=[0-9a-f]{40}$/);
  });

  // Value: protects=unattended sessions fail closed on gstack-ship-release push across all three pre-push hook states (disabled unprompted, disabled prompted, enabled) with unchanged bare origin; fails_when=an unattended push reaches origin or defers the interactive pre-push offer;
  //   why_new=reconciles gstack-ship-release push with UNATTENDED_SHIP no-push contract; seam=git ls-remote against isolated bare origin; no_claim=hosted GitHub remotes
  test('unattended, push refuses across both pre-push hook configurations with unchanged bare origin', () => {
    for (const cfg of ['disabled', 'enabled'] as const) {
      const f = fx();
      if (cfg === 'enabled') { fs.mkdirSync(f.state, { recursive: true }); fs.writeFileSync(path.join(f.state, 'config.yaml'), 'redact_prepush_hook: true\n'); }
      const before = f.git('ls-remote', '--heads', f.origin).stdout.trim();
      const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat'], { GSTACK_SESSION_KIND: 'unattended' });
      expect(r.status, `${cfg}: ${r.stdout}${r.stderr}`).toBe(3);
      expect(r.stdout).toContain('STOP: UNATTENDED_SHIP: no push and no pull request');
      expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
      expect(f.git('ls-remote', '--heads', f.origin).stdout.trim()).toBe(before);
      expect(fs.existsSync(path.join(f.work, '.git', 'hooks', 'pre-push'))).toBe(false);
    }
  });

  // Value: protects=the pre-push key scan ./setup asked consent for reaches each repository, and another tool's hook survives; fails_when=redact_prepush_hook true installs nothing, or a foreign hook,
  //   core.hooksPath or a declined setup is overwritten; why_new=the ship page's own hook step is gone; seam=gstack-config, .git/hooks; no_claim=what the hook scans
  test('redact_prepush_hook true installs the key scan hook; off, a foreign hook and core.hooksPath stay as they are', () => {
    const consent = (f: ShipFx) => { fs.mkdirSync(f.state, { recursive: true }); fs.writeFileSync(path.join(f.state, 'config.yaml'), 'redact_prepush_hook: true\n'); };
    const hook = (f: ShipFx) => path.join(f.work, '.git', 'hooks', 'pre-push');
    const push = (f: ShipFx) => { const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']); expect(r.status, r.stdout + r.stderr).toBe(0); return lineOf(r.stdout, 'HOOK'); };
    const on = fx(); consent(on);
    expect(push(on)).toBe('HOOK: the pre-push key scan is installed here');
    expect(fs.readFileSync(hook(on), 'utf8')).toContain('# gstack-redact pre-push (managed)');
    const off = fx();
    expect([push(off), fs.existsSync(hook(off))]).toEqual(['', false]);
    const foreign = fx(); consent(foreign); fs.writeFileSync(hook(foreign), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(push(foreign)).toContain('its own pre-push hook');
    expect(fs.readFileSync(hook(foreign), 'utf8')).toBe('#!/bin/sh\nexit 0\n');
    const shared = fx(); consent(shared); shared.git('config', 'core.hooksPath', '.githooks');
    expect(push(shared)).toContain('core.hooksPath is set');
    expect(fs.existsSync(path.join(shared.work, '.githooks'))).toBe(false);
  });

  // Value: protects=a rejected push stops with the merge-and-reverify route and never force-pushes; fails_when=the bin retries with force or reports success;
  //   why_new=moved from Step 17's failure rules; seam=git push; no_claim=the merge
  test('a non-fast-forward push stops with the merge route', () => {
    const f = fx();
    expect(f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']).status).toBe(0);
    f.git('reset', '-q', '--hard', 'HEAD~1');
    f.write({ 'src/z.ts': 'export const z = 1;\n' }); f.commit('diverge');
    const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('STOP: non-fast-forward');
    expect(r.stdout).toContain('never force-push');
  });

  // Value: protects=a push the remote refuses (GitHub's GH007 email privacy block, a protected branch) stops with the remote's own reason and what to change, never the fetch-and-merge route, and keeps PUSH_REJECTED;
  //   fails_when=any output holding "rejected" is read as a non-fast-forward and sends the user into a merge and a rerun of Steps 5-16 (#4738); seam=git push against a bare origin whose pre-receive hook declines; no_claim=GitHub's exact wording beyond the GH007 code
  test('a remote refusal stops with its reason, and GH007 says to use the no-reply email, not to merge (#4738)', () => {
    const f = fx();
    const hook = path.join(f.origin, 'hooks', 'pre-receive');
    const decline = (lines: string[]) => fs.writeFileSync(hook, `#!/bin/sh\n${lines.map(l => `echo '${l}' >&2`).join('\n')}\nexit 1\n`, { mode: 0o755 });
    decline(['error: GH007: Your push would publish a private email address.', 'You can make your email public or disable this protection by visiting:', 'https://github.com/settings/emails']);
    const gh007 = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(gh007.status, gh007.stdout + gh007.stderr).toBe(3);
    expect(gh007.stdout).toContain('GH007');
    expect(gh007.stdout).toContain('user.email');
    expect(gh007.stdout).toContain('noreply');
    expect(gh007.stdout).not.toContain('non-fast-forward');
    expect(gh007.stdout).not.toContain('merge the remote');
    expect(lineOf(gh007.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REJECTED');
    f.git('branch', '-m', 'fix-non-fast-forward-GH007');
    decline(['Trace: 0123abcd', 'error: GH006: Protected branch update failed for refs/heads/fix-non-fast-forward-GH007.']);
    const protectedBranch = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'fix-non-fast-forward-GH007']);
    expect(protectedBranch.status).toBe(3);
    expect(protectedBranch.stdout).toContain('the remote refused the push (GH006: Protected branch update failed');
    expect(protectedBranch.stdout).not.toContain('merge the remote');
    expect(protectedBranch.stdout).not.toContain('noreply');
    expect(lineOf(protectedBranch.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REJECTED');
    const token = `ghp_${'a'.repeat(36)}`;
    decline([`error: GH013: Push cannot contain secrets: ${token}`]);
    const secret = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'fix-non-fast-forward-GH007']);
    expect(secret.stdout).toContain('the remote refused the push (GH013: Push cannot contain secrets');
    expect(secret.stdout).not.toContain(token);
    decline(['nope']);
    const plain = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'fix-non-fast-forward-GH007']);
    expect(plain.stdout).toContain('the remote refused the push (pre-receive hook declined)');
    expect(lineOf(plain.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REJECTED');
    expect(f.git('ls-remote', '--heads', 'origin').stdout.trim()).not.toContain('fix-non-fast-forward');
  });

  // Value: protects=a never-pushed branch whose name breaks the repo's plain-words policy warns and still pushes, and a plain name pushes with no warning; fails_when=wording stops the push or the warning is lost;
  //   why_new=plain public record (docs/ship-policy.md#plain-titles); seam=.gstack/plain-titles.json, git ls-remote; no_claim=branches already on origin
  test('a never-pushed branch name with a tracker code or coined term in its front warns and pushes; a plain name pushes without one', () => {
    const f = fx();
    f.write({ '.gstack/plain-titles.json': JSON.stringify({ codes: ['\\bGST-\\d+\\b'], terms: ['pregate'], allow: [], since: '2026-11-08', exempt_branch_prefixes: ['release/'] }) });
    f.commit('policy');
    f.git('branch', '-m', 'gst-1825-pregate-fix');
    const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'gst-1825-pregate-fix']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lineOf(r.stdout, 'BRANCH')).toContain('BRANCH: warning "gst-1825", "pregate" not plain words');
    expect(lineOf(r.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=gst-1825-pregate-fix head=[0-9a-f]{40}$/);
    f.git('branch', '-m', 'faster-checks-gst-1825');
    const ok = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'faster-checks-gst-1825']);
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(ok.stdout).not.toContain('BRANCH: warning');
    expect(lineOf(ok.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=faster-checks-gst-1825 head=[0-9a-f]{40}$/);
  });

  // Value: protects=a credential in a branch name never reaches origin or the terminal, whether or not the wording policy flags the name; fails_when=the name is pushed or its value is printed, or an issue list that looks like a phone number stops the push;
  //   why_new=a pushed ref is public and no other scan reads its name; seam=git push against the fixture's bare origin; no_claim=a plain git push outside gstack
  test('a branch name holding a token is refused, beside flagged wording and alone, without printing it', () => {
    const f = fx();
    f.write({ '.gstack/plain-titles.json': JSON.stringify({ codes: [], terms: ['pregate'], allow: [], since: '2026-11-08', exempt_branch_prefixes: ['release/'] }) });
    f.commit('policy');
    const aws = 'AKIA' + '1234567890ABCDEF';
    const gh = 'ghp_' + 'a1B2c3D4e5'.repeat(4).slice(0, 36);
    const google = 'AIza' + 'Sy1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'.slice(0, 35);
    const jwt = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiI0MiJ9', 'dBjftJeZ4CVPmB92K27u'].join('.');
    for (const [name, value, rule] of [[`fix/pregate-${aws}`, aws, 'aws.access_key'], [`pregate_${aws}_fix`, aws, 'aws.access_key'], [`fix/faster-${gh}`, gh, 'github.pat'], [`fix/maps-${google}`, google, 'google.api_key'], [`pregate-${jwt}`, jwt, 'jwt']] as const) {
      f.git('branch', '-m', name);
      for (const saved of [name, 'another-branch']) {
        const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', saved]);
        expect(r.status, r.stdout.replaceAll(value, '<token>')).toBe(3);
        expect(r.stdout.includes(value) || r.stderr.includes(value)).toBe(false);
        expect(r.stdout).toContain(`the branch name holds a secret (${rule})`);
        expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
      }
      expect(f.git('ls-remote', '--heads', 'origin').stdout.includes(value)).toBe(false);
    }
    f.git('branch', '-m', 'rebuild-5272-5273-5274');
    const listed = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'rebuild-5272-5273-5274']);
    expect(listed.status, listed.stdout + listed.stderr).toBe(0);
    expect(lineOf(listed.stdout, 'BRANCH')).toContain('may hold private data (pii.phone.e164)');
  });

  // Value: protects=a credential in a commit subject or body never reaches origin or the terminal, and the refusal names the commit and how to reword it; fails_when=the commit is pushed, its value is printed, or a tool's own trailer stops or warns on a normal push;
  //   why_new=no diff scan reads commit messages; seam=git push against the fixture's bare origin; no_claim=annotated tag messages
  test('a commit message holding a secret is refused until reworded; trailers push quietly and a phone-like number warns', () => {
    const f = fx();
    const aws = 'AKIA' + '1234567890ABCDEF';
    const google = 'AIza' + 'Sy1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'.slice(0, 35);
    const branch = f.git('branch', '--show-current').stdout.trim();
    const start = f.git('rev-parse', 'HEAD').stdout.trim();
    const add = (file: string, message: string) => { f.write({ [file]: 'x\n' }); f.commit(message); return f.git('rev-parse', 'HEAD').stdout.trim(); };
    const refused = (value: string, where: string, how: string) => {
      const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', branch]);
      expect(r.status, r.stdout.replaceAll(value, '<secret>')).toBe(3);
      expect(r.stdout.includes(value) || r.stderr.includes(value)).toBe(false);
      expect(r.stdout).toContain(`a commit message holds a secret, and a pushed message is public: ${where}; ${how}`);
      expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
      expect(f.git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).stdout).toBe('');
    };
    const subject = add('one.txt', `Use ${aws} for uploads`);
    refused(aws, `${subject.slice(0, 12)} line 1 (aws.access_key)`, 'reword it with git commit --amend');
    add('two.txt', 'A plain later commit');
    refused(aws, `${subject.slice(0, 12)} line 1 (aws.access_key)`, `reword it with git rebase -i --rebase-merges ${subject.slice(0, 12)}^`);
    f.git('reset', '-q', '--hard', start);
    const body = add('three.txt', `Load the map\n\nThe key is ${google}`);
    refused(google, `${body.slice(0, 12)} line 3 (google.api_key)`, 'reword it with git commit --amend');
    f.git('reset', '-q', '--hard', start);
    add('four.txt', ['Fix the upload', '', 'Review-Finding: bin/gstack-capy-session:208:cross-cutting', 'Claude-Session: https://claude.ai/code/session_01Wb6Wntntmwau19fSuSbuaL', 'Co-authored-by: Jane Roe <jane.roe@' + 'acmewidgets.io>'].join('\n'));
    const quiet = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', branch]);
    expect(quiet.status, quiet.stdout + quiet.stderr).toBe(0);
    expect(quiet.stdout).not.toContain('COMMITS:');
    expect(f.git('rev-parse', '--abbrev-ref', '@{upstream}').stdout.trim()).toBe(`origin/${branch}`);
    const numbered = add('five.txt', 'Rebuild 5272-5273-5274');
    const warned = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', branch]);
    expect(warned.status, warned.stdout + warned.stderr).toBe(0);
    expect(lineOf(warned.stdout, 'COMMITS')).toContain(`may hold private data, and a pushed message is public: ${numbered.slice(0, 12)} line 1 (pii.phone.e164)`);
  });

  // Value: protects=the push sends exactly the commit whose message was scanned; fails_when=git is given the branch name, so a commit or amend made meanwhile goes out unread;
  //   why_new=the scan and the push are separate git calls; seam=a commit made by a git shim during ls-remote; no_claim=a tree change before the guards run
  test.skipIf(process.platform === 'win32')('a commit made while the messages are scanned is not pushed', () => {
    const f = fx();
    const scanned = f.git('rev-parse', 'HEAD').stdout.trim();
    const real = Bun.which('git')!;
    fs.writeFileSync(path.join(f.stubDir, 'git'), `#!/bin/sh\ncase "$*" in *"ls-remote --heads --tags"*) "${real}" commit -q --allow-empty -m "Slipped in" ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(f.git('log', '-1', '--format=%s').stdout.trim()).toBe('Slipped in');
    expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout.split(/\s/)[0]).toBe(scanned);
    expect(lineOf(r.stdout, 'PUSH')).toBe(`PUSH: pushed remote=origin ref=feat head=${scanned}`);
  });

  // Value: protects=a push never deletes the branch it was asked to push; fails_when=an unreadable HEAD leaves the hash empty, which git reads as a request to delete;
  //   why_new=the push names a hash, and ":refs/heads/x" means delete; seam=a git shim whose rev-parse fails after the guards; no_claim=other corrupt repositories
  test.skipIf(process.platform === 'win32')('an unreadable HEAD refuses the push and the remote branch survives', () => {
    const f = fx();
    f.git('push', '-q', 'origin', 'feat');
    const before = f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout;
    f.write({ 'more.txt': 'x\n' });
    f.commit('More');
    const real = Bun.which('git')!;
    fs.writeFileSync(path.join(f.stubDir, 'git'), `#!/bin/sh\ncase "$*" in "rev-parse HEAD"|"rev-parse --verify HEAD^{commit}") exit 128 ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    fs.rmSync(path.join(f.stubDir, 'git'));
    expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout).toBe(before);
    expect(r.status, r.stdout + r.stderr).toBe(3);
    expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
    expect(r.stdout).toContain('git could not name the commit at HEAD');
  });
});

describe('push: one stable PUSH line outside tools can match (GST-3053)', () => {
  // Value: protects=every push run ends with exactly one PUSH: line, pushed or already_pushed with remote, branch and full head, or failed with a registered reason code, so a probe or report can tell that /ship pushed without seeing a git push call;
  //   fails_when=a push prints no line, two lines, a short sha, or a reason code with no troubleshooting row; why_new=harness-evals#487 graded 48 real /ship pushes as no push; seam=git push and ls-remote against the fixture's bare origin; no_claim=hosted remotes
  const pushLines = (out: string) => out.split('\n').filter(l => l.startsWith('PUSH: '));
  const last = (out: string) => out.trimEnd().split('\n').pop();
  const remoteHead = (f: ShipFx) => f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout.split(/\s/)[0];
  const failed = (out: string, code: string) => {
    expect(Object.keys(RESULT_CODES)).toContain(code);
    expect(pushLines(out)).toEqual([`PUSH: failed reason=${code}`]);
    expect(last(out)).toBe(`PUSH: failed reason=${code}`);
  };

  test('a push ends with PUSH: pushed naming the remote, the branch and the full head', () => {
    const f = fx();
    const head = f.git('rev-parse', 'HEAD').stdout.trim();
    const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(pushLines(r.stdout)).toEqual([`PUSH: pushed remote=origin ref=feat head=${head}`]);
    expect(last(r.stdout)).toBe(`PUSH: pushed remote=origin ref=feat head=${head}`);
    expect(remoteHead(f)).toBe(head);
  });

  test('a rerun at the pushed head ends with PUSH: already_pushed and pushes nothing new', () => {
    const f = fx();
    const head = f.git('rev-parse', 'HEAD').stdout.trim();
    expect(f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']).status).toBe(0);
    const again = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(pushLines(again.stdout)).toEqual([`PUSH: already_pushed remote=origin ref=feat head=${head}`]);
    expect(last(again.stdout)).toBe(`PUSH: already_pushed remote=origin ref=feat head=${head}`);
    expect(remoteHead(f)).toBe(head);
  });

  test('a refused, rejected or failed push ends with PUSH: failed and its reason code, with the exit status unchanged', () => {
    const f = fx();
    const usage = f.run(RELEASE, ['push']);
    expect(usage.status).toBe(2);
    failed(usage.stderr, 'PUSH_REFUSED');
    const moved = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'other']);
    expect(moved.status).toBe(3);
    failed(moved.stdout, 'PUSH_REFUSED');
    expect(remoteHead(f)).toBe('');
    fs.writeFileSync(path.join(f.work, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const hooked = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(hooked.status).toBe(3);
    expect(hooked.stdout).toContain('STOP: push failed');
    failed(hooked.stdout, 'PUSH_GIT_FAILED');
    expect(remoteHead(f)).toBe('');
    fs.rmSync(path.join(f.work, '.git', 'hooks', 'pre-push'));
    expect(f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']).status).toBe(0);
    f.git('reset', '-q', '--hard', 'HEAD~1');
    f.write({ 'src/z.ts': 'export const z = 1;\n' }); f.commit('diverge');
    const rejected = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(rejected.status).toBe(3);
    expect(rejected.stdout).toContain('STOP: non-fast-forward');
    failed(rejected.stdout, 'PUSH_REJECTED');
  });
});

describe('push: the pre-push housekeeping guards (GST-1138)', () => {
  // Value: protects=push runs gstack-pregate --stage guards before every push and stops on a failing guard with its fix, pushing nothing;
  //   a pass recorded at HEAD's exact tree is reused instead of rerun; fails_when=a housekeeping red reaches CI, a failed guard still pushes,
  //   or a guard reruns on a tree it already passed; why_new=gbrain 64 of 93 red heads were housekeeping (FOUN-64), #3908's context-budget red;
  //   seam=gstack-pregate --stage guards; no_claim=CI's own verdict
  const policy = (command: string) => JSON.stringify({ guards: [{ id: 'housekeeping', when: ['src/**'], command, fix: 'regenerate the golden' }] }) + '\n';
  const ready = (f: ShipFx) => { fs.mkdirSync(f.state, { recursive: true }); fs.writeFileSync(path.join(f.state, '.redact-prepush-prompted'), ''); };
  const pushedHead = (f: ShipFx) => f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout.trim();

  test('a failing guard stops the push with its fix and nothing is pushed', () => {
    const f = fx({ '.gstack/pregate.json': policy('echo golden is stale; exit 4') });
    ready(f);
    const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(r.status).toBe(3);
    expect(lineOf(r.stdout, 'GUARDS')).toMatch(/^GUARDS: fail .*housekeeping/);
    expect(r.stdout).toContain('STOP: the pre-push guards did not pass');
    expect(r.stdout).toContain('regenerate the golden');
    expect(pushedHead(f)).toBe('');
  });

  test('a passing guard pushes; the next push at the same tree reuses the pass instead of rerunning it', () => {
    const f = fx({ '.gstack/pregate.json': policy('echo ran >> ../guard-runs') });
    ready(f);
    const first = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(lineOf(first.stdout, 'GUARDS')).toMatch(/^GUARDS: pass .*1 guard\(s\) passed: housekeeping/);
    expect(lineOf(first.stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
    const again = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(lineOf(again.stdout, 'GUARDS')).toMatch(/^GUARDS: pass \(reused from pregate-guards\.json at tree [0-9a-f]{12}: /);
    expect(fs.readFileSync(path.join(f.root, 'guard-runs'), 'utf8')).toBe('ran\n');
    f.write({ 'src/c.ts': 'export const c = 3;\n' }); f.commit('more');
    expect(lineOf(f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']).stdout, 'GUARDS')).not.toContain('reused');
    expect(fs.readFileSync(path.join(f.root, 'guard-runs'), 'utf8')).toBe('ran\nran\n');
  });

  test('an uncommitted or untracked file the guards saw stops the push: the verdict must describe the pushed tree', () => {
    const f = fx({ '.gstack/pregate.json': policy('test -f src/needed.ts') });
    ready(f);
    f.write({ 'src/needed.ts': 'export const n = 1;\n' });
    const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(r.status).toBe(3);
    expect(lineOf(r.stdout, 'GUARDS')).toContain('not certified');
    expect(r.stdout).toContain('STOP: the working tree differs from HEAD');
    expect(pushedHead(f)).toBe('');
  });

  test('a base that exists on origin but is not fetched, a mistyped --base, a dangling origin/HEAD and an unreadable policy stop the push', () => {
    const f = fx({ '.gstack/pregate.json': policy('exit 4') });
    ready(f);
    f.git('update-ref', '-d', 'refs/remotes/origin/main');
    const unfetched = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(unfetched.status).toBe(3);
    expect(lineOf(unfetched.stdout, 'GUARDS')).toMatch(/^GUARDS: refused POLICY_SOURCE_UNAVAILABLE/);
    expect(unfetched.stdout).toContain('STOP: the pre-push guards could not run');
    f.git('fetch', '-q', 'origin', 'main:refs/remotes/origin/main');
    const typo = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat', '--base', 'mian']);
    expect(typo.status).toBe(3);
    expect(lineOf(typo.stdout, 'GUARDS')).toMatch(/^GUARDS: refused /);
    f.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/retired-default');
    const dangling = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
    expect(dangling.status).toBe(3);
    expect(lineOf(dangling.stdout, 'GUARDS')).toMatch(/^GUARDS: refused /);
    expect(pushedHead(f)).toBe('');
    const broken = fx({ '.gstack/pregate.json': '{not json\n' });
    ready(broken);
    const refused = broken.run(RELEASE, ['push', '--sha', broken.sha(), '--branch', 'feat']);
    expect(refused.status).toBe(3);
    expect(lineOf(refused.stdout, 'GUARDS')).toMatch(/^GUARDS: refused /);
  });
});

// A fork contributor cannot push to origin: the push goes to the branch's push remote.
test('push publishes to branch.<name>.pushRemote and leaves origin alone', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-push-fork-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-push-fork-root-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GSTACK_STATE_ROOT: state, GSTACK_HOME: state,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(r.stderr || String(r.error));
    return r.stdout.trim();
  };
  try {
    git('init', '-b', 'feature');
    fs.writeFileSync(path.join(cwd, 'app'), 'base\n');
    git('add', 'app'); git('commit', '-m', 'base');
    const origin = path.join(cwd, '.git/origin.git');
    const fork = path.join(cwd, '.git/fork.git');
    git('init', '--bare', origin); git('remote', 'add', 'origin', origin);
    git('init', '--bare', fork); git('remote', 'add', 'fork', fork);
    git('config', 'branch.feature.pushRemote', 'fork');
    const run = (...args: string[]) => spawnSync(RELEASE, args, { cwd, env, encoding: 'utf8', timeout: 60_000 });
    const push = () => run('push', '--branch', 'feature', '--sha', git('rev-parse', 'HEAD'));
    expect(push().stdout).toMatch(/PUSH: pushed remote=fork ref=feature head=[0-9a-f]{40}/);
    expect(git('ls-remote', '--heads', 'fork', 'refs/heads/feature').split(/\s/)[0]).toBe(git('rev-parse', 'HEAD'));
    expect(git('ls-remote', '--heads', 'origin')).toBe('');
    expect(push().stdout).toContain('PUSH: already_pushed remote=fork ref=feature head=');
    // branch.<name>.pushRemote outranks remote.pushDefault, which outranks origin.
    const third = path.join(cwd, '.git/third.git');
    git('init', '--bare', third); git('remote', 'add', 'third', third);
    git('config', 'remote.pushDefault', 'third');
    expect(push().stdout).toContain('PUSH: already_pushed remote=fork ref=feature head=');
    git('config', '--unset', 'branch.feature.pushRemote');
    expect(push().stdout).toMatch(/PUSH: pushed remote=third ref=feature head=[0-9a-f]{40}/);
    // push.default=upstream on a branch that tracks main must not move main.
    git('push', 'third', 'feature:main'); git('fetch', 'third');
    git('branch', '--set-upstream-to', 'third/main'); git('config', 'push.default', 'upstream');
    git('commit', '--allow-empty', '-m', 'tracked');
    const main = git('ls-remote', '--heads', 'third', 'refs/heads/main');
    expect(push().stdout).toContain('PUSH: pushed remote=third ref=feature head=');
    expect(git('ls-remote', '--heads', 'third', 'refs/heads/main')).toBe(main);
    expect(git('ls-remote', '--heads', 'third', 'refs/heads/feature').split(/\s/)[0]).toBe(git('rev-parse', 'HEAD'));
    // A branch that pulls from another remote keeps doing so.
    expect(git('config', 'branch.feature.remote')).toBe('third');
    git('config', 'branch.feature.remote', 'origin'); git('config', 'branch.feature.merge', 'refs/heads/main');
    git('commit', '--allow-empty', '-m', 'triangle');
    expect(push().stdout).toContain('PUSH: pushed remote=third ref=feature head=');
    expect([git('config', 'branch.feature.remote'), git('config', 'branch.feature.merge')]).toEqual(['origin', 'refs/heads/main']);
    // A name git would read as an option, `.`, or a bare URL never reaches git as a remote.
    git('remote', 'add', '--', '-x', fork);
    for (const name of ['.', '--upload-pack=touch pwned', '-x', fork]) {
      git('config', 'branch.feature.pushRemote', name);
      const refused = push();
      expect(refused.stdout).toContain("STOP: the branch's push remote is not a configured remote name");
      expect(refused.stdout.trimEnd().split('\n').pop()).toBe('PUSH: failed reason=PUSH_GIT_FAILED');
    }
    expect(fs.existsSync(path.join(cwd, 'pwned'))).toBe(false);
    git('config', 'branch.feature.pushRemote', 'third');
    // A push URL that differs from the fetch URL is where the branch is read.
    git('remote', 'set-url', '--push', 'third', origin);
    expect(push().stdout).toContain('PUSH: pushed remote=third ref=feature head=');
    expect(git('ls-remote', '--heads', origin, 'refs/heads/feature').split(/\s/)[0]).toBe(git('rev-parse', 'HEAD'));
    // A remote with several push URLs, such as a primary and a mirror, is pushed to all of them, and again when only one is behind.
    git('remote', 'set-url', '--add', '--push', 'third', third);
    git('commit', '--allow-empty', '-m', 'next');
    expect(push().stdout).toContain('PUSH: pushed remote=third ref=feature head=');
    const atHead = () => { for (const url of [origin, third]) expect(git('ls-remote', '--heads', url, 'refs/heads/feature').split(/\s/)[0]).toBe(git('rev-parse', 'HEAD')); };
    atHead();
    git('-C', origin, 'update-ref', 'refs/heads/feature', git('rev-parse', 'HEAD~1'));
    expect(push().stdout).toContain('PUSH: pushed remote=third ref=feature head=');
    atHead();
    expect(push().stdout).toContain('PUSH: already_pushed remote=third ref=feature head=');
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); }
}, 120_000);

// The key scan reads what the destination lacks, not what origin lacks: a private origin can hold a commit its public fork must not get.
test('a key that origin already has is refused on the way to a fork that lacks it', () => {
  const f = shipFixture();
  try {
    const key = ['ghp', 'Zq8Lm2Xv7Nc4Rt9Wy1Kp6Hd3Fs5Gb0Jx8Ue2'].join('_');
    f.git('init', '-q', '--bare', path.join(f.root, 'fork.git'));
    f.git('remote', 'add', 'fork', path.join(f.root, 'fork.git'));
    f.write({ 'k.env': `T=${key}\n` }); f.commit('add');
    f.git('rm', '-q', 'k.env'); f.git('commit', '-qm', 'drop');
    f.git('push', '-q', 'origin', 'feat');
    const push = () => f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat'], { GSTACK_REDACT_PREPUSH: 'skip' });
    expect(lineOf(push().stdout, 'PUSH')).toStartWith('PUSH: already_pushed remote=origin ');
    f.git('config', 'branch.feat.pushRemote', 'fork');
    const refused = push();
    expect(lineOf(refused.stdout, 'STOP')).toContain('k.env');
    expect(refused.stdout).not.toContain(key);
    expect(lineOf(refused.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
    expect(f.git('ls-remote', '--heads', 'fork').stdout).toBe('');
  } finally { f.cleanup(); }
}, 60_000);
