/**
 * Unattended /gstack-ship no-push and no-new-PR boundary: verifies across all
 * three pre-push hook configurations (disabled unprompted, disabled prompted,
 * enabled) that unattended sessions never push to an isolated bare origin and
 * never open a new PR (via gstack-post pr-create or gstack-greptile-early),
 * while existing-PR updates and interactive/parent pushes and PR creation still
 * succeed.
 *
 * Value: protects=the UNATTENDED_SHIP no-push/no-new-PR contract across runtime
 *   bins, finish NEXT lines, ship/DRIVER.md, ship/sections, and docs/unattended.md;
 *   fails_when=an unattended push reaches origin under any hook config,
 *   gstack-post pr-create or gstack-greptile-early opens a PR unattended, finish
 *   prescribes gstack-ship-release push unattended, or interactive/parent push
 *   or PR creation stops working;
 *   seam=git ls-remote against isolated bare origin.git, fake gh stub (zero real GitHub calls)
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { seedRecordedReview } from './helpers/recorded-review-fixture';
import { lineOf, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const FREE = "printf ' 3 pass\\n 0 fail\\nRan 3 tests across 1 file. [1.00ms]\\n' >&2";
const fixtures: ShipFx[] = [];
afterEach(() => { while (fixtures.length) fixtures.pop()!.cleanup(); });

type HookConfig = 'disabled-unprompted' | 'disabled-prompted' | 'enabled';

function setupFixture(opts: { hookConfig?: HookConfig; greptile?: boolean; deferredCi?: boolean; hostedOnly?: boolean } = {}) {
  const base: Record<string, string> = {};
  if (opts.greptile) base['greptile.json'] = JSON.stringify({ triggerOnDrafts: true });
  if (opts.deferredCi) {
    base['.gstack/pregate.json'] = JSON.stringify({
      run_profiles: { 'ci/free': { workflow: 'free.yml', events: ['pull_request', 'workflow_dispatch'], jobs: ['suite'], artifact: 'tested-tree', os: 'Linux' } },
      ship_lanes_from: { [FREE]: { profiles: ['ci/free'], inventory: "printf 'test/a.test.ts\\ntest/b.test.ts\\n'" } },
    }, null, 2) + '\n';
    base['.github/workflows/free.yml'] = 'name: Free\non: [pull_request, workflow_dispatch]\njobs:\n  suite:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun test\n';
  }
  const f = shipFixture(base);
  fixtures.push(f);
  if (opts.hostedOnly) f.git('config', '--unset-all', `url.${f.origin}.insteadOf`);
  const ghLog = path.join(f.root, 'gh-calls.log');
  f.gh(`echo "$*" >> "${ghLog}"
case "$*" in
  "auth status"*) exit 0 ;;
  "repo view --json url --jq .url"*) echo "https://github.com/fx/fx" ; exit 0 ;;
  "repo view --json isPrivate --jq .isPrivate"*) echo "true" ; exit 0 ;;
  "repo view --json visibility --jq .visibility"*) echo "PRIVATE" ; exit 0 ;;
  "repo view --json nameWithOwner,url"*) echo '{"nameWithOwner":"fx/fx","url":"https://github.com/fx/fx"}' ; exit 0 ;;
  "repo view --json nameWithOwner"*) echo '{"nameWithOwner":"fx/fx"}' ; exit 0 ;;
  "pr list"*) echo "[]" ; exit 0 ;;
  "pr create"*) echo "https://github.com/fx/fx/pull/99" ; exit 0 ;;
  "pr view"*"--json title"*) echo "Fix unattended push guard" ; exit 0 ;;
  "pr view"*"--json body"*) printf 'Existing body\n\n## What changed\nOld\n' ; exit 0 ;;
  "pr edit"*) exit 0 ;;
  *) exit 0 ;;
esac`);
  const hc = opts.hookConfig ?? 'disabled-unprompted';
  fs.mkdirSync(f.state, { recursive: true });
  if (hc === 'disabled-prompted') f.markPrompted();
  if (hc === 'enabled') fs.writeFileSync(path.join(f.state, 'config.yaml'), 'redact_prepush_hook: true\n');
  const titleFile = path.join(f.root, 'title.txt');
  const bodyFile = path.join(f.root, 'body.txt');
  fs.writeFileSync(titleFile, 'Fix unattended push guard\n');
  fs.writeFileSync(bodyFile, 'Stop unattended sessions from pushing or opening new PRs.\n\n## What changed\nEnforce no-push and no-new-PR in unattended sessions.\n');
  return { f, ghLog, titleFile, bodyFile };
}

const ghCalls = (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean) : []);
const remoteHeads = (f: ShipFx) => f.git('ls-remote', '--heads', f.origin).stdout.trim();

describe('unattended /gstack-ship fail-closed no-push and no-new-PR boundary', () => {
  test('gstack-ship-release push (normal and --early) refuses across all three hook configurations with unchanged bare origin', () => {
    for (const hookConfig of ['disabled-unprompted', 'disabled-prompted', 'enabled'] as HookConfig[]) {
      for (const args of [['push', '--branch', 'feat'], ['push', '--branch', 'feat', '--early', '--base', 'main']]) {
        const { f } = setupFixture({ hookConfig });
        const before = remoteHeads(f);
        const r = f.run(RELEASE, args, { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1' });
        expect(r.status, `${hookConfig} ${args.join(' ')}: ${r.stdout}${r.stderr}`).toBe(3);
        expect(r.stdout).toContain('STOP: UNATTENDED_SHIP: no push, no new PR');
        expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
        expect(remoteHeads(f)).toBe(before);
      }
    }
  });

  test('gstack-post pr-create refuses unattended (direct and Capy host-publish) with zero gh calls while pr-body and pr-title still work', () => {
    for (const extra of [{}, { GSTACK_CAPY: '1' }] as Record<string, string>[]) {
      const { f, ghLog, titleFile, bodyFile } = setupFixture({ hookConfig: 'disabled-prompted', hostedOnly: true });
      const args = ['pr-create', '--base', 'main', ...(extra.GSTACK_CAPY ? ['--head', 'feat'] : []), '--title-file', titleFile, '--body-file', bodyFile];
      const r = f.run(path.join(BIN, 'gstack-post'), args, { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1', ...extra });
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toContain('UNATTENDED_SHIP: no push, no new PR');
      expect(r.stdout).not.toContain('HOST_PUBLISH:');
      expect(ghCalls(ghLog)).toEqual([]);
    }

    const { f, ghLog, titleFile, bodyFile } = setupFixture({ hookConfig: 'disabled-prompted', hostedOnly: true });
    const bodyRes = f.run(path.join(BIN, 'gstack-post'), ['pr-body', '42', '--body-file', bodyFile], { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1' });
    const titleRes = f.run(path.join(BIN, 'gstack-post'), ['pr-title', '42', '--title-file', titleFile], { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1' });
    expect(bodyRes.status, bodyRes.stderr).toBe(0);
    expect(titleRes.status, titleRes.stderr).toBe(0);
    expect(ghCalls(ghLog).some(c => c.startsWith('pr edit 42 --body-file='))).toBe(true);
    expect(ghCalls(ghLog).some(c => c.startsWith('pr edit 42 --title='))).toBe(true);
  });

  test('gstack-greptile-early detect stays off and open refuses unattended with zero gh calls', () => {
    const { f, ghLog, titleFile } = setupFixture({ hookConfig: 'disabled-prompted', greptile: true, hostedOnly: true });
    const d = f.run(path.join(BIN, 'gstack-greptile-early'), ['detect'], { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1' });
    const o = f.run(path.join(BIN, 'gstack-greptile-early'), ['open', '--base', 'main', '--title-file', titleFile], { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1' });
    expect(d.status).toBe(0);
    expect(d.stdout).toContain('GREPTILE_EARLY: off');
    expect(d.stdout).toContain('UNATTENDED_SHIP: no push, no new PR');
    expect(o.status).toBe(1);
    expect(o.stderr).toContain('UNATTENDED_SHIP: no push, no new PR');
    expect(ghCalls(ghLog)).toEqual([]);
  });

  test('gstack-ship-release finish NEXT lines (deferred-CI and normal) never prescribe gstack-ship-release push', () => {
    const dFx = setupFixture({ deferredCi: true });
    const dReviewed = dFx.f.run(path.join(BIN, 'gstack-wtree'), []).stdout.trim();
    const dPost = path.join(dFx.f.root, 'post.json');
    expect(dFx.f.run(path.join(BIN, 'gstack-docs-candidate'), ['snapshot', '--out', dPost, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'README.md']).status).toBe(0);
    const finDeferred = dFx.f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', dReviewed, '--docs-post', dPost, '--lane', `free=${FREE}`], { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1' });
    expect(finDeferred.status, finDeferred.stdout + finDeferred.stderr).toBe(0);
    expect(lineOf(finDeferred.stdout, 'NEXT')).not.toContain('gstack-ship-release push');
    expect(lineOf(finDeferred.stdout, 'NEXT')).toContain('gstack-ship-release accept --base main --lane');

    const nFx = setupFixture();
    const nReviewed = nFx.f.run(path.join(BIN, 'gstack-wtree'), []).stdout.trim();
    const nPost = path.join(nFx.f.root, 'post.json');
    expect(nFx.f.run(path.join(BIN, 'gstack-docs-candidate'), ['snapshot', '--out', nPost, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'README.md']).status).toBe(0);
    expect(nFx.f.run(path.join(BIN, 'gstack-evidence'), ['run', '--label', 'unit', '--', 'echo "1 pass"']).status).toBe(0);
    const finNormal = nFx.f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', nReviewed, '--docs-post', nPost, '--lane', 'unit=echo "1 pass"'], { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1' });
    expect(finNormal.status, finNormal.stdout + finNormal.stderr).toBe(0);
    expect(lineOf(finNormal.stdout, 'NEXT')).not.toContain('gstack-ship-release push');
    expect(lineOf(finNormal.stdout, 'NEXT')).toContain('unattended runs skip push and go to Step 18');
  });

  test('negative controls: interactive and authorized parent/supervisor sessions push to bare origin and open new PRs', () => {
    for (const [label, sessionKind, hookConfig] of [
      ['interactive', 'interactive', 'disabled-prompted'],
      ['parent/supervisor', '', 'enabled'],
    ] as const) {
      const { f, ghLog, titleFile, bodyFile } = setupFixture({ hookConfig });
      const before = remoteHeads(f);
      const p = f.run(RELEASE, ['push', '--branch', 'feat'], { GSTACK_SESSION_KIND: sessionKind, GIT_CONFIG_NOSYSTEM: '1' });
      expect(p.status, `${label} push: ${p.stdout}${p.stderr}`).toBe(0);
      expect(lineOf(p.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=feat head=[0-9a-f]{40}$/);
      expect(remoteHeads(f)).not.toBe(before);

      f.git('config', '--unset-all', `url.${f.origin}.insteadOf`);
      const c = f.run(path.join(BIN, 'gstack-post'), ['pr-create', '--base', 'main', '--title-file', titleFile, '--body-file', bodyFile], { GSTACK_SESSION_KIND: sessionKind, GIT_CONFIG_NOSYSTEM: '1' });
      expect(c.status, `${label} pr-create: ${c.stdout}${c.stderr}`).toBe(0);
      expect(c.stdout).toContain('POSTED: pr-create');
      expect(ghCalls(ghLog).some(call => call.startsWith('pr create '))).toBe(true);
    }
  });

  test('Capy launch-file handoff: sourced unattended shell refuses push/pr-create while parent shell clears GSTACK_SESSION_KIND and keeps GSTACK_CAPY=1', () => {
    const { f, ghLog, titleFile, bodyFile } = setupFixture({ hookConfig: 'disabled-prompted' });
    const launchFile = path.join(f.root, 'launch.env');
    fs.writeFileSync(launchFile, [
      'export GSTACK_SESSION_KIND=unattended',
      `export GSTACK_STATE_ROOT=${JSON.stringify(f.state)}`,
      'export GSTACK_EPHEMERAL=1',
      'export GSTACK_CAPY=1',
      '',
    ].join('\n'), { mode: 0o600 });
    const runShell = (script: string) => f.run('bash', ['-c', script], { GIT_CONFIG_NOSYSTEM: '1' });
    const before = remoteHeads(f);

    // 1. Unattended /gstack-ship shell sourcing GSTACK_LAUNCH_FILE stays strictly fail-closed.
    const uaPush = runShell(`. "${launchFile}" && "${RELEASE}" push --branch feat`);
    expect(uaPush.status, uaPush.stdout + uaPush.stderr).toBe(3);
    expect(lineOf(uaPush.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
    expect(remoteHeads(f)).toBe(before);

    f.git('config', '--unset-all', `url.${f.origin}.insteadOf`);
    const uaCreate = runShell(`. "${launchFile}" && "${path.join(BIN, 'gstack-post')}" pr-create --base main --head feat --title-file "${titleFile}" --body-file "${bodyFile}"`);
    expect(uaCreate.status, uaCreate.stdout + uaCreate.stderr).toBe(1);
    expect(uaCreate.stderr).toContain('UNATTENDED_SHIP: no push, no new PR');
    expect(uaCreate.stdout).not.toContain('HOST_PUBLISH:');
    expect(ghCalls(ghLog)).toEqual([]);

    // 2. Capy parent shell pushes and hands off pr-create via HOST_PUBLISH with GSTACK_SESSION_KIND unset and GSTACK_CAPY=1 preserved.
    const originUrl = process.platform === 'win32' ? f.origin.replace(/\\/g, '/') : f.origin;
    f.git('config', `url.${originUrl}.insteadOf`, 'https://github.com/fx/fx.git');
    seedRecordedReview({ work: f.work, env: { GSTACK_STATE_ROOT: f.state, GSTACK_HOME: f.state }, root: f.root });
    const parentPush = runShell(`. "${launchFile}" && env -u GSTACK_SESSION_KIND "${RELEASE}" push --branch feat`);
    expect(parentPush.status, parentPush.stdout + parentPush.stderr).toBe(0);
    expect(lineOf(parentPush.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=feat head=[0-9a-f]{40}$/);
    expect(remoteHeads(f)).not.toBe(before);

    f.git('config', '--unset-all', `url.${f.origin}.insteadOf`);
    const parentCreate = runShell(`. "${launchFile}" && env -u GSTACK_SESSION_KIND "${path.join(BIN, 'gstack-post')}" pr-create --base main --head feat --title-file "${titleFile}" --body-file "${bodyFile}"`);
    expect(parentCreate.status, parentCreate.stdout + parentCreate.stderr).toBe(0);
    expect(parentCreate.stdout).toContain('HOST_PUBLISH: pr-create new repo=fx/fx base=main head=feat ');
    expect(ghCalls(ghLog).some(c => c.startsWith('pr create '))).toBe(false);

    // 3. Back inside the sourced unattended shell, existing-PR pr-body and pr-title still hand off cleanly via HOST_PUBLISH.
    const uaBody = runShell(`. "${launchFile}" && "${path.join(BIN, 'gstack-post')}" pr-body 42 --body-file "${bodyFile}"`);
    const uaTitle = runShell(`. "${launchFile}" && "${path.join(BIN, 'gstack-post')}" pr-title 42 --title-file "${titleFile}"`);
    expect(uaBody.status, uaBody.stdout + uaBody.stderr).toBe(0);
    expect(uaTitle.status, uaTitle.stdout + uaTitle.stderr).toBe(0);
    expect(uaBody.stdout).toContain('HOST_PUBLISH: pr-body 42 repo=fx/fx ');
    expect(uaTitle.stdout).toContain('HOST_PUBLISH: pr-title 42 repo=fx/fx ');
    expect(ghCalls(ghLog).some(c => c.startsWith('pr edit '))).toBe(false);
  });

  test('cross-surface consistency: driver, ship sections, and docs agree with UNATTENDED_SHIP', () => {
    const driver = fs.readFileSync(path.join(ROOT, 'ship/DRIVER.md'), 'utf8');
    const verify = fs.readFileSync(path.join(ROOT, 'ship/sections/verify-and-push.md'), 'utf8');
    const testsSec = fs.readFileSync(path.join(ROOT, 'ship/sections/tests.md'), 'utf8');
    const uaDoc = fs.readFileSync(path.join(ROOT, 'docs/unattended.md'), 'utf8');
    expect(driver).not.toContain('push defers the pre-push offer');
    expect(driver).not.toContain('gstack-ship-release push --branch');
    expect(driver).toContain('skip Step 17 push');
    expect(verify.slice(verify.indexOf('## Step 17: Push'), verify.indexOf('## Step 18:'))).toContain('UNATTENDED_SHIP:');
    expect(testsSec).toContain('unattended runs never push or open a new PR');
    expect(uaDoc).toContain('never inside an unattended');
  });
});
