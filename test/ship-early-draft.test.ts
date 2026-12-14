/**
 * End-to-end CLI integration tests for `gstack-ship-release early-draft`:
 * real git repos, bin/gstack-ship-release, gstack-pregate (sealed/secrets/guards),
 * gstack-post (plain-title/redaction/HOST_PUBLISH/insteadOf), gstack-config, and stale-head CI rejection.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { READERS_KEY_VERSION } from '../lib/ship-policy';
import { fakeGhScript, type FakeWorld } from './helpers/fake-gh-runs';
import { lineOf, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(60_000);
const BIN = path.dirname(RELEASE);
const fixtures: ShipFx[] = [];
const fx = (...a: Parameters<typeof shipFixture>) => { const f = shipFixture(...a); fixtures.push(f); return f; };
afterEach(() => { while (fixtures.length) fixtures.pop()!.cleanup(); });

const interactive = { GSTACK_SESSION_KIND: 'interactive' };
const capyUnattended = { GSTACK_SESSION_KIND: 'unattended', GSTACK_CAPY: '1' };
const plainUnattended = { GSTACK_SESSION_KIND: 'unattended' };

function installEarlyGhStub(f: ShipFx, opts: { visibility?: string; openPrs?: string; createdUrl?: string; authFail?: boolean; prListLog?: string } = {}) {
  const vis = opts.visibility ?? 'PRIVATE';
  const openPrs = opts.openPrs ?? '[]';
  const createdUrl = opts.createdUrl ?? 'https://github.com/fx/fx/pull/91';
  const logFile = opts.prListLog ?? path.join(f.root, 'gh-calls.log');
  f.gh(`#!/bin/sh
echo "$*" >> "${logFile}"
case "$1 $2" in
  "auth status") ${opts.authFail ? 'echo "not logged in" >&2; exit 1' : 'echo "Logged in"; exit 0'} ;;
  "pr list") printf '%s\n' '${openPrs}'; exit 0 ;;
  "repo view")
    case "$*" in
      *nameWithOwner*) printf '{"nameWithOwner":"fx/fx","url":"https://github.com/fx/fx"}\n'; exit 0 ;;
      *isPrivate*) printf '{"isPrivate":%s,"visibility":"%s"}\n' "${vis === 'PRIVATE' ? 'true' : 'false'}" "${vis || 'PUBLIC'}"; exit 0 ;;
      *) ${vis ? `echo "${vis}"; exit 0` : 'exit 1'} ;;
    esac ;;
  "pr create") cat >/dev/null; echo "${createdUrl}"; exit 0 ;;
  "api repos/fx/fx") echo '{"visibility":"${(vis || 'private').toLowerCase()}"}'; exit 0 ;;
  *) exit 1 ;;
esac
`);
  return logFile;
}

const remoteHasBranch = (f: ShipFx, branch: string) =>
  f.git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`).stdout.trim().length > 0;

describe('gstack-ship-release early-draft end-to-end CLI', () => {
  test('first-time interactive user on clean state root pushes and opens a draft PR without Step 17 prepush refusal', () => {
    const f = fx();
    const log = installEarlyGhStub(f, { visibility: 'PRIVATE' });
    const r = f.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lineOf(r.stdout, 'REDACT_PREPUSH')).toBe('REDACT_PREPUSH: false prompted=no deferred=early');
    expect(fs.existsSync(path.join(f.state, '.redact-prepush-prompted'))).toBe(false);
    expect(lineOf(r.stdout, 'REPO_VISIBILITY')).toBe('REPO_VISIBILITY: private');
    expect(lineOf(r.stdout, 'EARLY_DRAFT_CONSENT')).toBe('EARLY_DRAFT_CONSENT: not-needed');
    expect(lineOf(r.stdout, 'SEALED')).toBe('SEALED: clear');
    expect(lineOf(r.stdout, 'SECRETS')).toMatch(/^SECRETS: (pass|warn) \(early push\)$/);
    expect(lineOf(r.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=feat head=[0-9a-f]{40}$/);
    expect(lineOf(r.stdout, 'EARLY_DRAFT')).toMatch(/^EARLY_DRAFT: opened pr=91 url=https:\/\/github\.com\/fx\/fx\/pull\/91 /);
    expect(r.stdout).not.toMatch(/^EARLY_PR:/m);
    expect(remoteHasBranch(f, 'feat')).toBe(true);
    expect(fs.readFileSync(log, 'utf8')).toContain('pr create');
    expect(fs.readFileSync(log, 'utf8')).toContain('--draft');
  });

  test('on Capy (GSTACK_CAPY=1) pushes branch and hands off draft PR via HOST_PUBLISH; non-Capy unattended skips without pushing', () => {
    const f = fx();
    const log = installEarlyGhStub(f, { visibility: 'PRIVATE' });
    const nonCapy = f.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], plainUnattended);
    expect(nonCapy.status).toBe(0);
    expect(lineOf(nonCapy.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: skipped reason=opt_out_env');
    expect(remoteHasBranch(f, 'feat')).toBe(false);

    const capy = f.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], capyUnattended);
    expect(capy.status, capy.stdout + capy.stderr).toBe(0);
    expect(lineOf(capy.stdout, 'EARLY_DRAFT')).toMatch(/^EARLY_DRAFT: host_publish head=[0-9a-f]{40} tree=[0-9a-f]{40}$/);
    expect(capy.stdout).toMatch(/^HOST_PUBLISH: pr-create new repo=fx\/fx base=main head=feat draft title-file=.* body-file=.*/m);
    expect(fs.readFileSync(log, 'utf8')).not.toContain('pr create');
  });

  test('public repo with ship_lanes_from proceeds under repo-policy; without ship_lanes_from requires consent', () => {
    const withLanes = fx({
      '.gstack/pregate.json': JSON.stringify({
        run_profiles: { 'ci/free': { workflow: 'free.yml', events: ['pull_request'], jobs: ['suite'], artifact: 'tested-tree', os: 'Linux' } },
        ship_lanes_from: { 'bun run test': { profiles: ['ci/free'], jobs: ['suite'] } },
      }) + '\n',
    });
    installEarlyGhStub(withLanes, { visibility: 'PUBLIC' });
    const okRes = withLanes.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(okRes.status, okRes.stdout + okRes.stderr).toBe(0);
    expect(lineOf(okRes.stdout, 'EARLY_DRAFT_CONSENT')).toBe('EARLY_DRAFT_CONSENT: repo-policy');
    expect(lineOf(okRes.stdout, 'EARLY_DRAFT')).toMatch(/^EARLY_DRAFT: opened pr=91 /);

    const noLanes = fx();
    installEarlyGhStub(noLanes, { visibility: 'PUBLIC' });
    const capySkip = noLanes.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], capyUnattended);
    expect(capySkip.status).toBe(0);
    expect(lineOf(capySkip.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: skipped reason=public_consent_required');
    expect(remoteHasBranch(noLanes, 'feat')).toBe(false);

    const askInt = noLanes.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(askInt.status).toBe(0);
    expect(lineOf(askInt.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: ask reason=public_consent_required');
    expect(remoteHasBranch(noLanes, 'feat')).toBe(false);

    expect(noLanes.run(RELEASE, ['early-draft', '--consent', 'yes'], interactive).status).toBe(0);
    const afterConsent = noLanes.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(afterConsent.status, afterConsent.stdout + afterConsent.stderr).toBe(0);
    expect(lineOf(afterConsent.stdout, 'EARLY_DRAFT_CONSENT')).toBe('EARLY_DRAFT_CONSENT: granted');
    expect(lineOf(afterConsent.stdout, 'EARLY_DRAFT')).toMatch(/^EARLY_DRAFT: opened pr=91 /);
  });

  test('GSTACK_DRY_RUN=1 blocks early-draft and --consent (even combined with --no-early-draft or --check-only) while allowing read-only --check-only without writing .git', () => {
    const f = fx();
    installEarlyGhStub(f, { visibility: 'PRIVATE' });
    const dryPush = f.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], { ...interactive, GSTACK_DRY_RUN: '1' });
    expect(dryPush.status).toBe(78);
    expect(remoteHasBranch(f, 'feat')).toBe(false);

    const dryConsent = f.run(RELEASE, ['early-draft', '--consent', 'yes', '--no-early-draft'], { ...interactive, GSTACK_DRY_RUN: '1' });
    expect(dryConsent.status).toBe(78);

    const dryCheck = f.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat', '--check-only'], { ...interactive, GSTACK_DRY_RUN: '1' });
    expect(dryCheck.status, dryCheck.stdout + dryCheck.stderr).toBe(0);
    expect(lineOf(dryCheck.stdout, 'EARLY_DRAFT')).toMatch(/^EARLY_DRAFT: eligible /);
    expect(fs.existsSync(path.join(f.work, '.git', 'gstack', 'pregate-early-push.json'))).toBe(false);
    expect(remoteHasBranch(f, 'feat')).toBe(false);
  });

  test('negative control (a): refuses secrets, sealed output, failing pre-push guard, dirty worktree, failing pregate record, and local pre-push hook', () => {
    const tok = ['ghp', '_', 'A'.repeat(36)].join('');
    const secretFx = fx({}, { 'src/leak.ts': `export const token = "${tok}";\n` });
    installEarlyGhStub(secretFx, { visibility: 'PRIVATE' });
    const secRes = secretFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(secRes.status).toBe(3);
    expect(lineOf(secRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=secrets_refused');
    expect(remoteHasBranch(secretFx, 'feat')).toBe(false);

    const sealedFx = fx(
      { '.gstack/pregate.json': JSON.stringify({ sealed: { paths: ['sealed/**'], visibility: 'public' } }) + '\n' },
      { 'sealed/answers.json': '{"answer":"secret"}\n' },
    );
    installEarlyGhStub(sealedFx, { visibility: 'PRIVATE' });
    const sealedRes = sealedFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(sealedRes.status).toBe(3);
    expect(lineOf(sealedRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=sealed_refused');
    expect(remoteHasBranch(sealedFx, 'feat')).toBe(false);

    const guardFx = fx({
      '.gstack/pregate.json': JSON.stringify({
        guards: [{ id: 'housekeeping', when: ['src/**'], command: 'echo stale; exit 4', fix: 'regen' }],
      }) + '\n',
    });
    installEarlyGhStub(guardFx, { visibility: 'PRIVATE' });
    const guardRes = guardFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(guardRes.status).toBe(3);
    expect(lineOf(guardRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=guards_refused');
    expect(remoteHasBranch(guardFx, 'feat')).toBe(false);

    const dirtyFx = fx();
    installEarlyGhStub(dirtyFx, { visibility: 'PRIVATE' });
    dirtyFx.write({ 'src/dirty.ts': 'export const dirty = true;\n' });
    const dirtyRes = dirtyFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(dirtyRes.status).toBe(3);
    expect(lineOf(dirtyRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=dirty_worktree');
    expect(remoteHasBranch(dirtyFx, 'feat')).toBe(false);

    const pregateFailFx = fx();
    installEarlyGhStub(pregateFailFx, { visibility: 'PRIVATE' });
    const headTree = pregateFailFx.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    fs.mkdirSync(path.join(pregateFailFx.work, '.gstack', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(pregateFailFx.work, '.gstack', 'tmp', 'pregate.json'), JSON.stringify({ tree: headTree, status: 'fail', verdict: 'fail' }));
    fs.appendFileSync(path.join(pregateFailFx.work, '.git', 'info', 'exclude'), '.gstack/tmp/\n');
    const pfRes = pregateFailFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(pfRes.status).toBe(3);
    expect(lineOf(pfRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=local_checks_failed');
    expect(remoteHasBranch(pregateFailFx, 'feat')).toBe(false);

    // Local pre-push hook refusal must refuse (exit 3), not skip (exit 0)
    const hookFx = fx();
    installEarlyGhStub(hookFx, { visibility: 'PRIVATE' });
    fs.writeFileSync(path.join(hookFx.work, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho "hook blocked push" >&2\nexit 1\n', { mode: 0o755 });
    const hookRes = hookFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(hookRes.status).toBe(3);
    expect(lineOf(hookRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=push_refused');
    expect(remoteHasBranch(hookFx, 'feat')).toBe(false);
  });

  test('negative control (b): readers.forbid_paths blocks non-ASCII paths, renames out of forbidden dirs, and wildcard subtrees', () => {
    const policy = JSON.stringify({ min_gstack_version: READERS_KEY_VERSION, readers: { forbid_paths: ['custody/**', 'sealed/*'] } }) + '\n';

    // 1. Non-ASCII path (git C-quotes without -z)
    const nonAscii = fx({ '.gstack/ship-policy.json': policy }, { 'custody/café.json': '{"held":1}\n' });
    installEarlyGhStub(nonAscii, { visibility: 'PRIVATE' });
    const r1 = nonAscii.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(r1.status).toBe(0);
    expect(lineOf(r1.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: skipped reason=forbid_paths_touched');
    expect(remoteHasBranch(nonAscii, 'feat')).toBe(false);

    // 2. Rename out of forbidden dir (--no-renames catches the deleted custody path)
    const renamed = fx({ '.gstack/ship-policy.json': policy, 'custody/held-out.json': '{"secret":true}\n' });
    installEarlyGhStub(renamed, { visibility: 'PRIVATE' });
    expect(renamed.git('mv', 'custody/held-out.json', 'leaked.json').status).toBe(0);
    renamed.commit('rename held-out');
    const r2 = renamed.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(r2.status).toBe(0);
    expect(lineOf(r2.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: skipped reason=forbid_paths_touched');
    expect(remoteHasBranch(renamed, 'feat')).toBe(false);

    // 3. Wildcard subtree (sealed/* must also match sealed/sub/a.json)
    const wild = fx({ '.gstack/ship-policy.json': policy }, { 'sealed/sub/a.json': '{"x":1}\n' });
    installEarlyGhStub(wild, { visibility: 'PRIVATE' });
    const r3 = wild.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(r3.status).toBe(0);
    expect(lineOf(r3.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: skipped reason=forbid_paths_touched');
    expect(remoteHasBranch(wild, 'feat')).toBe(false);
  });

  test('accepts untracked --title-file under .gstack/tmp/ when .gstack/ is untracked and validates ship_early_draft in gstack-config', () => {
    const f = fx();
    installEarlyGhStub(f, { visibility: 'PRIVATE' });
    fs.mkdirSync(path.join(f.work, '.gstack', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(f.work, '.gstack', 'tmp', 'title.md'), 'Custom early draft title\n');
    const r = f.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat', '--title-file', '.gstack/tmp/title.md'], interactive);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lineOf(r.stdout, 'EARLY_DRAFT')).toMatch(/^EARLY_DRAFT: opened pr=91 /);

    const cfgBin = path.join(BIN, 'gstack-config');
    expect(f.run(cfgBin, ['set', 'ship_early_draft', 'false'], interactive).status).toBe(0);
    expect(f.run(cfgBin, ['get', 'ship_early_draft'], interactive).stdout.trim()).toBe('false');
    expect(f.run(cfgBin, ['set', 'ship_early_draft', 'invalid'], interactive).status).not.toBe(0);
  });

  test('negative control (c): idempotent no-op when PR is already open, refuses on base branch, skips with 0 commits ahead', () => {
    const existsFx = fx();
    const log = installEarlyGhStub(existsFx, {
      visibility: 'PRIVATE',
      openPrs: '[{"number":77,"url":"https://github.com/fx/fx/pull/77","isDraft":true}]',
    });
    const rExists = existsFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], interactive);
    expect(rExists.status, rExists.stdout + rExists.stderr).toBe(0);
    expect(lineOf(rExists.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: exists pr=77 draft=true url=https://github.com/fx/fx/pull/77');
    expect(fs.readFileSync(log, 'utf8')).not.toContain('pr create');
    expect(remoteHasBranch(existsFx, 'feat')).toBe(false);

    const onMain = fx();
    installEarlyGhStub(onMain, { visibility: 'PRIVATE' });
    expect(onMain.git('checkout', '-q', 'main').status).toBe(0);
    const rMain = onMain.run(RELEASE, ['early-draft', '--base', 'main'], interactive);
    expect(rMain.status).toBe(3);
    expect(lineOf(rMain.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=on_base_branch');

    const zeroAhead = fx();
    installEarlyGhStub(zeroAhead, { visibility: 'PRIVATE' });
    expect(zeroAhead.git('checkout', '-qb', 'empty-feat', 'origin/main').status).toBe(0);
    const rZero = zeroAhead.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'empty-feat'], interactive);
    expect(rZero.status).toBe(0);
    expect(lineOf(rZero.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: skipped reason=no_commits_ahead');
  });

  test('negative control (d): stale early-draft CI from an older commit never clears a newer commit in gstack-ci-carry', () => {
    const f = fx({
      '.gstack/pregate.json': JSON.stringify({
        run_profiles: { 'ci/free': { workflow: 'free.yml', events: ['pull_request'], jobs: ['suite'], artifact: 'tested-tree', os: 'Linux' } },
        ship_lanes_from: { 'bun run test': { profiles: ['ci/free'], jobs: ['suite'] } },
      }) + '\n',
    });
    const earlyHead = f.git('rev-parse', 'HEAD').stdout.trim();
    const earlyTree = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    expect(f.run(RELEASE, ['push', '--branch', 'feat', '--early', '--base', 'main'], interactive).status).toBe(0);

    f.write({ 'src/followup.ts': 'export const afterReview = 2;\n' });
    f.commit('post-review fix');
    const finalHead = f.git('rev-parse', 'HEAD').stdout.trim();
    expect(finalHead).not.toBe(earlyHead);

    const world: FakeWorld = {
      runs: [{ id: 501, path: '.github/workflows/free.yml', event: 'pull_request', head_sha: earlyHead, status: 'completed', conclusion: 'success', run_attempt: 1 }],
      jobs: { '501/1': [{ name: 'suite', status: 'completed', conclusion: 'success' }] },
      trees: { '501': { tree: earlyTree } },
    };
    const worldFile = path.join(f.root, 'world.json');
    fs.writeFileSync(worldFile, JSON.stringify(world));
    f.gh(fakeGhScript(worldFile));
    const carry = f.run(path.join(BIN, 'gstack-ci-carry'), ['find', '--base', 'main'], interactive);
    expect(carry.stdout).not.toContain('CI_CARRY: accepted');
    expect(carry.stdout).toMatch(/CI_CARRY: none|no green/i);
  });
});
