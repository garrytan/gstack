/**
 * An unattended /gstack-ship never pushes and never opens a pull request, with and without the pre-push hook, while
 * pull request updates and interactive or parent sessions still work.
 *
 * Value: protects=the UNATTENDED_SHIP contract (docs/unattended.md); fails_when=an unattended push reaches origin,
 *   gstack-post pr-create opens a pull request unattended, or a parent session can no longer push or open one;
 *   seam=git ls-remote against an isolated bare origin, a stub gh
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { lineOf, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const fixtures: ShipFx[] = [];
afterEach(() => { while (fixtures.length) fixtures.pop()!.cleanup(); });

type HookConfig = 'disabled' | 'enabled';

function setupFixture(opts: { hookConfig?: HookConfig; hostedOnly?: boolean } = {}) {
  const f = shipFixture();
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
  const hc = opts.hookConfig ?? 'disabled';
  fs.mkdirSync(f.state, { recursive: true });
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
  test('gstack-ship-release push refuses across both hook configurations with unchanged bare origin', () => {
    for (const hookConfig of ['disabled', 'enabled'] as HookConfig[]) {
      const { f } = setupFixture({ hookConfig });
      const before = remoteHeads(f);
      const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat'], { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1' });
      expect(r.status, `${hookConfig}: ${r.stdout}${r.stderr}`).toBe(3);
      expect(r.stdout).toContain('STOP: UNATTENDED_SHIP: no push and no pull request');
      expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
      expect(remoteHeads(f)).toBe(before);
    }
  });

  test('gstack-post pr-create refuses unattended (direct and Capy host-publish) with zero gh calls while pr-body and pr-title still work', () => {
    for (const extra of [{}, { GSTACK_CAPY: '1' }] as Record<string, string>[]) {
      const { f, ghLog, titleFile, bodyFile } = setupFixture({ hookConfig: 'disabled', hostedOnly: true });
      const args = ['pr-create', '--base', 'main', ...(extra.GSTACK_CAPY ? ['--head', 'feat'] : []), '--title-file', titleFile, '--body-file', bodyFile];
      const r = f.run(path.join(BIN, 'gstack-post'), args, { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1', ...extra });
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toContain('UNATTENDED_SHIP: no push, no new PR');
      expect(r.stdout).not.toContain('HOST_PUBLISH:');
      expect(ghCalls(ghLog)).toEqual([]);
    }

    const { f, ghLog, titleFile, bodyFile } = setupFixture({ hookConfig: 'disabled', hostedOnly: true });
    const bodyRes = f.run(path.join(BIN, 'gstack-post'), ['pr-body', '42', '--body-file', bodyFile], { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1' });
    const titleRes = f.run(path.join(BIN, 'gstack-post'), ['pr-title', '42', '--title-file', titleFile], { GSTACK_SESSION_KIND: 'unattended', GIT_CONFIG_NOSYSTEM: '1' });
    expect(bodyRes.status, bodyRes.stderr).toBe(0);
    expect(titleRes.status, titleRes.stderr).toBe(0);
    expect(ghCalls(ghLog).some(c => c.startsWith('pr edit 42 --body-file='))).toBe(true);
    expect(ghCalls(ghLog).some(c => c.startsWith('pr edit 42 --title='))).toBe(true);
  });

  test('negative controls: interactive and authorized parent/supervisor sessions push to bare origin and open new PRs', () => {
    for (const [label, sessionKind, hookConfig] of [
      ['interactive', 'interactive', 'disabled'],
      ['parent/supervisor', '', 'enabled'],
    ] as const) {
      const { f, ghLog, titleFile, bodyFile } = setupFixture({ hookConfig });
      const before = remoteHeads(f);
      const p = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat'], { GSTACK_SESSION_KIND: sessionKind, GIT_CONFIG_NOSYSTEM: '1' });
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
    const { f, ghLog, titleFile, bodyFile } = setupFixture({ hookConfig: 'disabled' });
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
    const uaPush = runShell(`. "${launchFile}" && "${RELEASE}" push --branch feat --sha ${f.sha()}`);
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
    const parentPush = runShell(`. "${launchFile}" && env -u GSTACK_SESSION_KIND "${RELEASE}" push --branch feat --sha ${f.sha()}`);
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
});

// Value: protects=the grant states merge-never, the pinned-lease push form and the /modernize disposition; fails_when=the grant loses a rule; no_claim=that a run obeys the grant
describe('the unattended grant in docs/unattended.md', () => {
  const docs = fs.readFileSync(path.join(ROOT, 'docs/unattended.md'), 'utf8');
  const grantStart = docs.indexOf('\n## What an unattended session may do\n');
  const grant = docs.slice(grantStart + 1, (i => i === -1 ? docs.length : i)(docs.indexOf('\n## ', grantStart + 1)));

  test('the grant names each rule once: merge never, a pinned-lease force-push on its own branch, named test methods, own-eyes proof', () => {
    const flat = grant.replace(/\s+/g, ' ');
    expect(flat).toContain('- **Merge: never.**');
    expect(flat).toContain('- **Force-push: its own branch only, after a rebase the plan named, with a pinned lease.**');
    expect(flat).toContain('- **Tests: the methods the repository\'s instructions name, without asking first.**');
    expect(flat).toContain('- **Proof is what the run saw itself.**');
    expect(flat).toContain('`git push --force-with-lease=<branch>:<sha observed before the rebase> origin <branch>`');
    expect(flat).toContain('a plain `--force` is never allowed');
    expect(flat).toContain('`git range-diff <old base>..<old head> <new base>..<new head>` runs before the push');
    expect(flat).toContain('a `/modernize` disposition names before it happens');
    expect(flat).toContain('enabling auto-merge, adding the PR to a merge queue, or `gh pr ready` on a PR the run did not open');
    expect(flat).toContain('appended to `decisions.jsonl` with `kind: "approval"` and `status: "pending"`');
  });
});
