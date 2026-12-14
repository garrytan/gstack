/**
 * End-to-end CLI integration tests for `gstack-ship-release early-draft`:
 * real git repos, bin/gstack-ship-release, gstack-pregate (sealed/secrets/guards),
 * gstack-post (plain-title/redaction/HOST_PUBLISH), and stale-head CI rejection.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fakeGhScript, type FakeWorld } from './helpers/fake-gh-runs';
import { lineOf, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(60_000);
const BIN = path.dirname(RELEASE);
const fixtures: ShipFx[] = [];
const fx = (...a: Parameters<typeof shipFixture>) => { const f = shipFixture(...a); fixtures.push(f); return f; };
afterEach(() => { while (fixtures.length) fixtures.pop()!.cleanup(); });

const unattended = { GSTACK_SESSION_KIND: 'unattended' };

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
  // Value: protects=eligible private branch without ship_lanes_from or Greptile pushes through push --early and opens a draft PR via gstack-post;
  //   fails_when=early-draft requires ship_lanes_from, fails on clean private repo, or forgets --draft;
  test('eligible private repo without ship_lanes_from pushes and opens a draft PR', () => {
    const f = fx();
    const log = installEarlyGhStub(f, { visibility: 'PRIVATE' });
    const r = f.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lineOf(r.stdout, 'REPO_VISIBILITY')).toBe('REPO_VISIBILITY: private');
    expect(lineOf(r.stdout, 'EARLY_DRAFT_CONSENT')).toBe('EARLY_DRAFT_CONSENT: not-needed');
    expect(lineOf(r.stdout, 'SEALED')).toBe('SEALED: clear');
    expect(lineOf(r.stdout, 'SECRETS')).toMatch(/^SECRETS: (pass|warn) \(early push\)$/);
    expect(lineOf(r.stdout, 'PUSH')).toMatch(/^PUSH: pushed remote=origin ref=feat head=[0-9a-f]{40}$/);
    expect(lineOf(r.stdout, 'EARLY_DRAFT')).toMatch(/^EARLY_DRAFT: opened pr=91 url=https:\/\/github\.com\/fx\/fx\/pull\/91 /);
    expect(remoteHasBranch(f, 'feat')).toBe(true);
    expect(fs.readFileSync(log, 'utf8')).toContain('pr create');
    expect(fs.readFileSync(log, 'utf8')).toContain('--draft');
  });

  // Value: protects=Capy host routes early draft creation through HOST_PUBLISH without invoking gh pr create;
  //   fails_when=early-draft calls gh pr create under GSTACK_CAPY=1 or exits non-zero on HOST_PUBLISH;
  test('on Capy (GSTACK_CAPY=1) pushes branch and hands off draft PR via HOST_PUBLISH without gh pr create', () => {
    const f = fx();
    const log = installEarlyGhStub(f, { visibility: 'PRIVATE' });
    const r = f.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], { ...unattended, GSTACK_CAPY: '1' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lineOf(r.stdout, 'EARLY_DRAFT')).toMatch(/^EARLY_DRAFT: host_publish head=[0-9a-f]{40} tree=[0-9a-f]{40}$/);
    expect(r.stdout).toMatch(/^HOST_PUBLISH: pr-create new repo=fx\/fx base=main head=feat draft title-file=.* body-file=.*/m);
    expect(fs.readFileSync(log, 'utf8')).not.toContain('pr create');
  });

  // Value: protects=public repo with ship_lanes_from on origin/main proceeds under repo-policy consent while public repo without ship_lanes_from fails closed;
  //   fails_when=public repo without ship_lanes_from pushes unconsented or repo-policy repo prompts unnecessarily;
  test('public repo with ship_lanes_from proceeds under repo-policy; without ship_lanes_from requires consent', () => {
    const withLanes = fx({
      '.gstack/pregate.json': JSON.stringify({
        run_profiles: { 'ci/free': { workflow: 'free.yml', events: ['pull_request'], jobs: ['suite'], artifact: 'tested-tree', os: 'Linux' } },
        ship_lanes_from: { 'bun run test': { profiles: ['ci/free'], jobs: ['suite'] } },
      }) + '\n',
    });
    installEarlyGhStub(withLanes, { visibility: 'PUBLIC' });
    const ok = withLanes.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(lineOf(ok.stdout, 'EARLY_DRAFT_CONSENT')).toBe('EARLY_DRAFT_CONSENT: repo-policy');
    expect(lineOf(ok.stdout, 'EARLY_DRAFT')).toMatch(/^EARLY_DRAFT: opened pr=91 /);

    const noLanes = fx();
    installEarlyGhStub(noLanes, { visibility: 'PUBLIC' });
    const autoSkip = noLanes.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(autoSkip.status).toBe(0);
    expect(lineOf(autoSkip.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: skipped reason=public_consent_required');
    expect(remoteHasBranch(noLanes, 'feat')).toBe(false);

    const askInt = noLanes.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], { GSTACK_SESSION_KIND: 'interactive' });
    expect(askInt.status).toBe(0);
    expect(lineOf(askInt.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: ask reason=public_consent_required');
    expect(remoteHasBranch(noLanes, 'feat')).toBe(false);

    expect(noLanes.run(RELEASE, ['early-draft', '--consent', 'yes'], unattended).status).toBe(0);
    const afterConsent = noLanes.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(afterConsent.status, afterConsent.stdout + afterConsent.stderr).toBe(0);
    expect(lineOf(afterConsent.stdout, 'EARLY_DRAFT_CONSENT')).toBe('EARLY_DRAFT_CONSENT: granted');
    expect(lineOf(afterConsent.stdout, 'EARLY_DRAFT')).toMatch(/^EARLY_DRAFT: opened pr=91 /);
  });

  // Value: protects=negative controls (a) refuse secrets, sealed output, failing guards, dirty tree, and failing local checks before push;
  //   fails_when=any unpushed secret, sealed file, failing guard, dirty file, or failing check reaches origin;
  test('negative control (a): refuses secrets, sealed output, failing pre-push guard, dirty worktree, and failing pregate record', () => {
    // 1. Live-format secret in unpushed commit (assembled dynamically)
    const tok = ['ghp', '_', 'A'.repeat(36)].join('');
    const secretFx = fx({}, { 'src/leak.ts': `export const token = "${tok}";\n` });
    installEarlyGhStub(secretFx, { visibility: 'PRIVATE' });
    const secRes = secretFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(secRes.status).toBe(3);
    expect(lineOf(secRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=secrets_refused');
    expect(remoteHasBranch(secretFx, 'feat')).toBe(false);

    // 2. Sealed output hit
    const sealedFx = fx(
      { '.gstack/pregate.json': JSON.stringify({ sealed: { paths: ['sealed/**'], visibility: 'public' } }) + '\n' },
      { 'sealed/answers.json': '{"answer":"secret"}\n' },
    );
    installEarlyGhStub(sealedFx, { visibility: 'PRIVATE' });
    const sealedRes = sealedFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(sealedRes.status).toBe(3);
    expect(lineOf(sealedRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=sealed_refused');
    expect(remoteHasBranch(sealedFx, 'feat')).toBe(false);

    // 3. Failing pre-push guard
    const guardFx = fx({
      '.gstack/pregate.json': JSON.stringify({
        guards: [{ id: 'typecheck', when: ['src/**'], command: 'exit 1', fix: 'fix typecheck' }],
      }) + '\n',
    });
    installEarlyGhStub(guardFx, { visibility: 'PRIVATE' });
    const guardRes = guardFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(guardRes.status).toBe(3);
    expect(lineOf(guardRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=guards_refused');
    expect(remoteHasBranch(guardFx, 'feat')).toBe(false);

    // 4. Dirty worktree
    const dirtyFx = fx();
    installEarlyGhStub(dirtyFx, { visibility: 'PRIVATE' });
    dirtyFx.write({ 'src/uncommitted.ts': 'export const u = 1;\n' });
    const dirtyRes = dirtyFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(dirtyRes.status).toBe(3);
    expect(lineOf(dirtyRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=dirty_worktree');
    expect(remoteHasBranch(dirtyFx, 'feat')).toBe(false);

    // 5. Failing local pregate record at current tree
    const failPgFx = fx();
    installEarlyGhStub(failPgFx, { visibility: 'PRIVATE' });
    const tree = failPgFx.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    fs.mkdirSync(path.join(failPgFx.work, '.gstack', 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(failPgFx.work, '.gstack', 'tmp', 'pregate.json'), JSON.stringify({ tree, verdict: 'fail' }));
    fs.writeFileSync(path.join(failPgFx.work, '.gitignore'), '.gstack/tmp/\n');
    failPgFx.commit('ignore tmp');
    const newTree = failPgFx.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    fs.writeFileSync(path.join(failPgFx.work, '.gstack', 'tmp', 'pregate.json'), JSON.stringify({ tree: newTree, verdict: 'fail' }));
    const failPgRes = failPgFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(failPgRes.status).toBe(3);
    expect(lineOf(failPgRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=local_checks_failed');
    expect(remoteHasBranch(failPgFx, 'feat')).toBe(false);
  });

  // Value: protects=negative controls (b)-(d) skip cleanly on opt-outs, custody forbid_paths, base marker deleted on branch, existing PR, and missing remote;
  //   fails_when=any restricted or opted-out branch pushes, or missing remote fails /ship;
  test('negative controls (b, c, d): base restriction cannot be removed on branch, readers.forbid_paths blocks, existing PR is idempotent, no-remote continues locally', () => {
    // Base has .gstack/pre-publication; branch deletes it -> base restriction STILL blocks
    const baseMarker = fx({ '.gstack/pre-publication': 'embargoed\n' });
    installEarlyGhStub(baseMarker, { visibility: 'PRIVATE' });
    fs.rmSync(path.join(baseMarker.work, '.gstack', 'pre-publication'));
    baseMarker.commit('try removing marker');
    const bmRes = baseMarker.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(bmRes.status).toBe(0);
    expect(lineOf(bmRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: skipped reason=pre_publication_restricted');
    expect(remoteHasBranch(baseMarker, 'feat')).toBe(false);

    // readers.forbid_paths custody path touched by diff
    const forbidFx = fx(
      { '.gstack/ship-policy.json': JSON.stringify({ readers: { forbid_paths: ['custody/**'] }, min_gstack_version: '1.109.1.0' }) + '\n' },
      { 'custody/held-out.json': '{"x":1}\n' },
    );
    installEarlyGhStub(forbidFx, { visibility: 'PRIVATE' });
    const fbRes = forbidFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(fbRes.status).toBe(0);
    expect(lineOf(fbRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: skipped reason=forbid_paths_touched');
    expect(remoteHasBranch(forbidFx, 'feat')).toBe(false);

    // Existing open PR -> idempotent no-op
    const existFx = fx();
    const existLog = installEarlyGhStub(existFx, {
      visibility: 'PRIVATE',
      openPrs: JSON.stringify([{ number: 55, url: 'https://github.com/fx/fx/pull/55', isDraft: true }]),
    });
    const exRes = existFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(exRes.status).toBe(0);
    expect(lineOf(exRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: exists pr=55 draft=true url=https://github.com/fx/fx/pull/55');
    expect(remoteHasBranch(existFx, 'feat')).toBe(false);
    expect(fs.readFileSync(existLog, 'utf8')).not.toContain('pr create');

    // No origin remote -> graceful structured skip
    const noRemFx = fx();
    noRemFx.git('remote', 'remove', 'origin');
    const nrRes = noRemFx.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(nrRes.status).toBe(0);
    expect(lineOf(nrRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: skipped reason=no_remote');

    // On base branch -> refused (exit 3)
    const onMainFx = fx();
    onMainFx.git('checkout', 'main');
    const mainRes = onMainFx.run(RELEASE, ['early-draft', '--base', 'main'], unattended);
    expect(mainRes.status).toBe(3);
    expect(lineOf(mainRes.stdout, 'EARLY_DRAFT')).toBe('EARLY_DRAFT: refused reason=on_base_branch');
  });

  // Value: protects=exact-head evidence binding after early-draft push: stale green CI at the early draft SHA never satisfies final accept/ci-carry after a post-review fix commit;
  //   fails_when=stale early-draft CI at an older SHA carries or clears the newer final commit;
  test('exact-head binding: stale early-draft CI at older SHA is rejected after a post-review fix commit', () => {
    const FREE = 'bun run test';
    const f = fx({
      '.gstack/pregate.json': JSON.stringify({
        run_profiles: { 'ci/free': { workflow: 'free.yml', events: ['pull_request'], jobs: ['suite'], artifact: 'tested-tree', os: 'Linux' } },
        ship_lanes_from: { [FREE]: { profiles: ['ci/free'], jobs: ['suite'] } },
      }) + '\n',
    });
    installEarlyGhStub(f, { visibility: 'PUBLIC' });

    // 1. Open early draft at commit A (treeA)
    const early = f.run(RELEASE, ['early-draft', '--base', 'main', '--branch', 'feat'], unattended);
    expect(early.status, early.stdout + early.stderr).toBe(0);
    const shaA = f.git('rev-parse', 'HEAD').stdout.trim();
    const treeA = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    expect(lineOf(early.stdout, 'EARLY_PR_HEAD')).toBe(`EARLY_PR_HEAD: ${shaA}`);
    expect(lineOf(early.stdout, 'EARLY_PR_TREE')).toBe(`EARLY_PR_TREE: ${treeA}`);

    // 2. Post-review fix commit B moves HEAD and tree; push B
    f.write({ 'src/b.ts': 'export const b = 3;\n' });
    f.commit('apply review fix');
    const shaB = f.git('rev-parse', 'HEAD').stdout.trim();
    const treeB = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    expect(treeB).not.toBe(treeA);
    expect(f.run(RELEASE, ['push', '--branch', 'feat', '--early', '--base', 'main'], unattended).status).toBe(0);

    // 3. Mock GitHub Actions world holding ONLY the stale green CI run from early-draft shaA / treeA
    const at = (minsAgo: number) => new Date(Date.now() - minsAgo * 60_000).toISOString();
    const setWorld = (runSha: string, runTree: string, runId: number) => {
      const w: FakeWorld = {
        runs: [{
          id: runId, run_attempt: 1, status: 'completed', conclusion: 'success',
          event: 'pull_request', head_sha: runSha, path: '.github/workflows/free.yml',
          created_at: at(10), run_started_at: at(10), updated_at: at(2),
          repository: { full_name: 'fx/fx' }, head_repository: { full_name: 'fx/fx' },
        }],
        jobs: { [runId]: [{ name: 'suite', conclusion: 'success', completed_at: at(2) }] },
        trees: { [runId]: { run_id: runId, run_attempt: 1, event: 'pull_request', sha: runSha, head_sha: runSha, tree: runTree, files: ['src/b.ts'], tests: 4, os: 'Linux' } },
      };
      const wf = path.join(f.root, `world-${runId}.json`);
      fs.writeFileSync(wf, JSON.stringify(w));
      f.gh(fakeGhScript(wf));
    };

    setWorld(shaA, treeA, 101);
    const staleCarry = f.run(path.join(BIN, 'gstack-ci-carry'), ['find', '--base', 'main', '--command', FREE, '--allow-repo-commands']);
    expect(staleCarry.status).toBe(1);
    expect(staleCarry.stdout).toContain('CI_CARRY: none');

    const staleAccept = f.run(RELEASE, ['accept', '--base', 'main', '--lane', `free=${FREE}`, '--wait', '0']);
    expect(staleAccept.status).toBe(3);
    expect(staleAccept.stdout).not.toContain('EVIDENCE: FRESH');

    // 4. Fresh green CI run at exact final shaB / treeB IS accepted
    setWorld(shaB, treeB, 102);
    const freshCarry = f.run(path.join(BIN, 'gstack-ci-carry'), ['find', '--base', 'main', '--command', FREE, '--allow-repo-commands']);
    expect(freshCarry.status, freshCarry.stdout + freshCarry.stderr).toBe(0);
    expect(freshCarry.stdout).toContain(`CI_CARRY: accepted ci-carry tree=${treeB.slice(0, 12)}`);
    const freshAccept = f.run(RELEASE, ['accept', '--base', 'main', '--lane', `free=${FREE}`, '--wait', '0']);
    expect(freshAccept.status, freshAccept.stdout + freshAccept.stderr).toBe(0);
    expect(freshAccept.stdout).toContain('EVIDENCE: FRESH');
  });
});
