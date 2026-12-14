/**
 * Cross-platform unit tests for default early draft PR controls (lib/ship-early-draft.ts).
 * Runs in process with fake deps so every OS (Linux, macOS, Windows) verifies the decision tree.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  earlyDraft,
  isEarlyDraftReadOnly,
  validateEarlyDraftArgs,
  type EarlyDraftDeps,
} from '../lib/ship-early-draft';
import { parseRemoteUrl, parseGitHost } from '../lib/git-host';
import { checkBodyShape } from '../lib/pr-body-shape';
import { Report, type Run } from '../lib/ship-bin-common';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const ok = (stdout = ''): Run => ({ status: 0, stdout, stderr: '' });
const fail = (stderr = 'err', status = 1): Run => ({ status, stdout: '', stderr });

interface FakeOpts {
  branch?: string;
  base?: string;
  originHead?: string | null;
  ahead?: number;
  dirtyZ?: string;
  originUrl?: string;
  hosted?: boolean;
  ghAuthOk?: boolean;
  glabAuthOk?: boolean;
  lsRemoteOk?: boolean;
  openPrs?: Array<{ number: number; url: string; isDraft: boolean }>;
  openMrs?: Array<{ iid: number; web_url: string; state?: string; draft?: boolean }>;
  prListOk?: boolean;
  visibility?: 'PRIVATE' | 'PUBLIC' | '';
  visibilityByTarget?: Record<string, 'PRIVATE' | 'PUBLIC' | ''>;
  glabVisibilityByTarget?: Record<string, string>;
  sessionKind?: string;
  configYaml?: string;
  gitConfig?: Record<string, string | { status: number; stdout?: string; stderr?: string }>;
  files?: Record<string, string>;
  headFiles?: string[];
  baseFiles?: string[];
  commitSubject?: string;
  diffZ?: string;
  hasBaseRef?: boolean;
  extraEnv?: Record<string, string>;
  pushResult?: { exit: number; text: string };
  postResult?: Run;
  sealedResult?: Run;
  secretsResult?: Run;
  guardsResult?: Run;
  repoSlugOverride?: string;
  slugOverride?: string;
}

function makeFake(opts: FakeOpts = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'early-draft-unit-')));
  const state = path.join(root, 'state');
  const work = path.join(root, 'work');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.join(work, '.git'), { recursive: true });
  dirs.push(root);
  if (opts.configYaml) fs.writeFileSync(path.join(state, 'config.yaml'), opts.configYaml);
  for (const [rel, body] of Object.entries(opts.files ?? {})) {
    const full = path.join(work, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const head = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const branch = opts.branch ?? 'improve-draft-flow';
  const base = opts.base ?? 'main';
  const calls = {
    push: 0,
    post: 0,
    ghPrList: 0,
    ghCalls: [] as string[][],
    glabCalls: [] as Array<{ args: string[]; stripRepoEnv?: boolean }>,
    lsRemote: 0,
    postArgs: [] as string[][],
    postTitleText: '' as string,
    postBodyText: '' as string,
  };

  const deps: EarlyDraftDeps = {
    env: {
      GSTACK_STATE_ROOT: state,
      ...(opts.extraEnv ?? {}),
    },
    now: () => Date.UTC(2026, 11, 14, 17, 20, 0),
    hostedOrigin: () => opts.hosted ?? true,
    detectGitHost(_cwd, explicitHost) {
      const u = opts.originUrl === undefined ? 'https://github.com/acme/app.git' : opts.originUrl;
      const parsed = parseRemoteUrl(u);
      const forced = parseGitHost(explicitHost);
      const inferred = parsed.hostname?.includes('github') ? 'github' : parsed.hostname?.includes('gitlab') ? 'gitlab' : null;
      return { ...parsed, host: forced ?? inferred };
    },
    git(_cwd, args) {
      const key = args.join(' ');
      if (key === 'rev-parse --show-toplevel') return ok(work + '\n');
      if (key === 'rev-parse --git-dir') return ok(path.join(work, '.git') + '\n');
      if (key === 'branch --show-current') return ok(branch ? branch + '\n' : '');
      if (key === 'rev-parse HEAD') return ok(head + '\n');
      if (key === 'rev-parse HEAD^{tree}') return ok(tree + '\n');
      if (key === 'symbolic-ref --quiet --short refs/remotes/origin/HEAD') {
        if (opts.originHead === null) return fail('no origin/HEAD', 1);
        return ok(`origin/${opts.originHead ?? base}\n`);
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        if (opts.hasBaseRef === false) return fail('no ref', 1);
        const ref = args.at(-1) ?? '';
        return ref === `origin/${base}` || ref === base || ref === `refs/remotes/origin/${base}` || ref === `refs/heads/${base}`
          ? ok(head + '\n')
          : fail('no ref', 1);
      }
      if (args[0] === 'rev-list' && args[1] === '--count') return ok(`${opts.ahead ?? 1}\n`);
      if (args[0] === 'status' && args[1] === '--porcelain') return ok(opts.dirtyZ ?? '');
      if (args[0] === 'diff' && args.includes('-z')) return ok(opts.diffZ ?? '');
      if (args[0] === 'config' && args.at(-1) === 'remote.origin.url') {
        const u = opts.originUrl === undefined ? 'https://github.com/acme/app.git' : opts.originUrl;
        return u ? ok(u + '\n') : fail('', 1);
      }
      if (args[0] === 'config' && args[1] === '--bool') {
        const k = args.at(-1)!;
        const v = opts.gitConfig?.[k];
        if (v === undefined) return fail('', 1);
        if (typeof v === 'string') return ok(v + '\n');
        return { status: v.status, stdout: v.stdout ?? '', stderr: v.stderr ?? 'bad bool' };
      }
      if (args[0] === 'cat-file' && args[1] === '-e') {
        const spec = args[2] ?? '';
        const [ref, p] = spec.split(':');
        if (ref === 'HEAD' && opts.headFiles?.includes(p!)) return ok();
        if (ref === `origin/${base}` && opts.baseFiles?.includes(p!)) return ok();
        return fail('missing');
      }
      if (args[0] === 'ls-remote') {
        calls.lsRemote++;
        return opts.lsRemoteOk === false ? fail('could not resolve host') : ok(`${head}\trefs/heads/${base}\n`);
      }
      if (args[0] === 'log' && args[1] === '-1') return ok((opts.commitSubject ?? 'feat(ship): Open draft PR after local checks') + '\n');
      return fail(`unmocked git: ${key}`);
    },
    gh(_cwd, args) {
      calls.ghCalls.push(args);
      if (args[0] === 'auth' && args[1] === 'status') return opts.ghAuthOk === false ? fail('not logged in') : ok('Logged in\n');
      if (args[0] === 'pr' && args[1] === 'list') {
        calls.ghPrList++;
        if (opts.prListOk === false) return fail('API error');
        return ok(JSON.stringify(opts.openPrs ?? []));
      }
      if (args[0] === 'repo' && args[1] === 'view') {
        const target = args[2] && !args[2].startsWith('--') ? args[2] : '__default__';
        const v = opts.visibilityByTarget?.[target] ?? opts.visibility ?? 'PRIVATE';
        return v ? ok(v + '\n') : fail('offline');
      }
      return fail(`unmocked gh: ${args.join(' ')}`);
    },
    glab(_cwd, args, _timeout, stripRepoEnv) {
      calls.glabCalls.push({ args, stripRepoEnv });
      if (args[0] === 'auth' && args[1] === 'status') return opts.glabAuthOk === false ? fail('not logged in') : ok('Logged in\n');
      if (args[0] === 'mr' && args[1] === 'list') {
        if (opts.prListOk === false) return fail('API error');
        return ok(JSON.stringify(opts.openMrs ?? []));
      }
      if (args[0] === 'repo' && args[1] === 'view') {
        const target = args[2] && !args[2].startsWith('--') ? args[2] : '__default__';
        const v = opts.glabVisibilityByTarget?.[target] ?? (opts.visibility ?? 'PRIVATE').toLowerCase();
        return v ? ok(JSON.stringify({ visibility: v }) + '\n') : fail('offline');
      }
      return fail(`unmocked glab: ${args.join(' ')}`);
    },
    bin(_cwd, name, args) {
      if (name === 'gstack-session-kind') return ok((opts.sessionKind ?? 'interactive') + '\n');
      if (name === 'gstack-slug') {
        if (args[0] === '--get' && args[1] === 'REPO_SLUG') return ok((opts.repoSlugOverride ?? 'acme-app') + '\n');
        return ok(`SLUG=${opts.slugOverride ?? 'acme-app'}\nBRANCH=${branch || 'no-branch'}\n`);
      }
      if (name === 'gstack-pregate' && args[0] === 'sealed') return opts.sealedResult ?? ok('SEALED: clear\n');
      if (name === 'gstack-pregate' && args.includes('secrets')) return opts.secretsResult ?? ok(`PREGATE: pass tree=${tree}\n`);
      if (name === 'gstack-pregate' && args.includes('guards')) return opts.guardsResult ?? ok(JSON.stringify({ status: 'pass', verdict: 'pass', tree }) + '\n');
      if (name === 'gstack-post') {
        calls.post++;
        calls.postArgs.push(args);
        const tf = args[args.indexOf('--title-file') + 1];
        const bf = args[args.indexOf('--body-file') + 1];
        if (tf && fs.existsSync(tf)) calls.postTitleText = fs.readFileSync(tf, 'utf8').trim();
        if (bf && fs.existsSync(bf)) calls.postBodyText = fs.readFileSync(bf, 'utf8');
        return opts.postResult ?? ok('https://github.com/acme/app/pull/42\n');
      }
      return fail(`unmocked bin: ${name}`);
    },
    async push() {
      calls.push++;
      const r = new Report();
      if (opts.pushResult) {
        for (const l of opts.pushResult.text.split('\n').filter(Boolean)) r.add(l);
        r.exit = opts.pushResult.exit;
        return r;
      }
      r.add('SEALED: clear');
      r.add('SECRETS: pass (early push)');
      r.add('GUARDS: pass');
      r.add(`PUSH: pushed remote=origin ref=${branch} head=${head}`);
      return r;
    },
  };
  return { root, state, work, head, tree, branch, base, calls, deps };
}

describe('ship-early-draft unit controls (cross-platform)', () => {
  test('eligible private repo opens draft PR with EARLY_DRAFT_* keys (never Greptile EARLY_PR) and body passing checkBodyShape with Capy badge', async () => {
    const f = makeFake({ visibility: 'PRIVATE', commitSubject: 'feat(ship): Open draft PR after local checks (PROJ-99)' });
    const r = await earlyDraft(['--base', 'main', '--branch', 'improve-draft-flow'], f.work, f.deps);
    const out = r.render();
    expect(r.exit).toBe(0);
    expect(out).toContain('EARLY_DRAFT: opened pr=42 url=https://github.com/acme/app/pull/42');
    expect(out).toContain('EARLY_DRAFT_PR: 42');
    expect(out).toContain('EARLY_DRAFT_OPENED_AT:');
    expect(out).not.toMatch(/^EARLY_PR:/m);
    expect(out).not.toMatch(/^EARLY_PR_OPENED_AT:/m);
    expect(f.calls.push).toBe(1);
    expect(f.calls.post).toBe(1);
    expect(f.calls.postTitleText).toBe('Open draft PR after local checks');
    expect(f.calls.postArgs[0]).toContain('--host');
    expect(f.calls.postArgs[0]).toContain('github');
    expect(f.calls.postArgs[0]).toContain('--head');
    expect(f.calls.postArgs[0]).toContain('improve-draft-flow');

    const withCapyBadge = f.calls.postBodyText +
      '\n<!-- capy-badge:start -->\n<a href="https://capy.ai/thread/jam_123"><img alt="Open in Capy" src="https://capy.ai/badge/accent-light.svg"></a>\n<!-- capy-badge:end -->\n';
    expect(checkBodyShape(withCapyBadge, ['pregate', 'receipt', 'ledger', 'lane'])).toEqual([]);
  });

  test('flag validation rejects unknown, malformed, and conflicting flags with exit 2 before side effects', async () => {
    expect(validateEarlyDraftArgs(['--unknown'])).toContain('unknown option');
    expect(validateEarlyDraftArgs(['--no-early-draft=true'])).toContain('takes no value');
    expect(validateEarlyDraftArgs(['--consent=maybe'])).toContain('yes or no');
    expect(validateEarlyDraftArgs(['--consent', 'yes', '--no-early-draft'])).toContain('cannot be combined');
    expect(validateEarlyDraftArgs(['--consent', 'yes', '--check-only'])).toContain('cannot be combined');
    expect(isEarlyDraftReadOnly(['--check-only'])).toBe(true);
    expect(isEarlyDraftReadOnly(['--no-early-draft'])).toBe(true);
    expect(isEarlyDraftReadOnly(['--no-pr'])).toBe(true);
    expect(isEarlyDraftReadOnly(['--consent', 'yes', '--no-early-draft'])).toBe(false);
    expect(isEarlyDraftReadOnly(['--branch', '--check-only'])).toBe(false);
    expect(isEarlyDraftReadOnly(['--base', 'main'])).toBe(false);

    const f = makeFake({ visibility: 'PRIVATE' });
    const bad = await earlyDraft(['--consent=no', '--check-only'], f.work, f.deps);
    expect(bad.exit).toBe(2);
    expect(f.calls.push).toBe(0);
    expect(f.calls.lsRemote).toBe(0);
  });

  test('negative control: opt-outs (--no-early-draft, --no-pr, env, config, invalid git config exit 128, non-Capy unattended) skip without network calls', async () => {
    const cases: Array<{ name: string; argv?: string[]; opts: FakeOpts; reason: string }> = [
      { name: 'flag', argv: ['--no-early-draft'], opts: {}, reason: 'opt_out_flag' },
      { name: '--no-pr', argv: ['--no-pr'], opts: {}, reason: 'opt_out_flag' },
      { name: 'env', opts: { extraEnv: { GSTACK_NO_EARLY_DRAFT: '1' } }, reason: 'opt_out_env' },
      { name: 'non-Capy unattended', opts: { sessionKind: 'unattended' }, reason: 'opt_out_env' },
      { name: 'config false', opts: { configYaml: 'ship_early_draft: false\n' }, reason: 'opt_out_config' },
      { name: 'config invalid', opts: { configYaml: 'ship_early_draft: maybe\n' }, reason: 'opt_out_config_invalid' },
      { name: 'git config false', opts: { gitConfig: { 'gstack.earlyDraft': 'false' } }, reason: 'opt_out_git_config' },
      { name: 'git config invalid exit 128', opts: { gitConfig: { 'gstack.earlyDraft': { status: 128 } } }, reason: 'opt_out_config_invalid' },
      { name: 'branch git config false', opts: { gitConfig: { 'branch.improve-draft-flow.gstackEarlyDraft': 'false' } }, reason: 'opt_out_branch_config' },
      { name: 'branch git config invalid exit 128', opts: { gitConfig: { 'branch.improve-draft-flow.gstackEarlyDraft': { status: 128 } } }, reason: 'opt_out_config_invalid' },
    ];
    for (const c of cases) {
      const f = makeFake(c.opts);
      const r = await earlyDraft(c.argv ?? ['--base', 'main'], f.work, f.deps);
      expect(r.exit, c.name).toBe(0);
      expect(r.render(), c.name).toContain(`EARLY_DRAFT: skipped reason=${c.reason}`);
      expect(f.calls.push, c.name).toBe(0);
      expect(f.calls.lsRemote, c.name).toBe(0);
      expect(f.calls.ghCalls.length, c.name).toBe(0);
    }
  });

  test('negative control: pre-publication markers, restricted branch names, and non-main default branch refuse/skip with zero network calls', async () => {
    for (const marker of ['.gstack/no-early-draft', '.gstack/pre-publication', '.gstack/local-only', '.gstack/private-research', '.gstack/blinding-firewall']) {
      const fWork = makeFake({ files: { [marker]: '1\n' } });
      const rWork = await earlyDraft(['--base', 'main'], fWork.work, fWork.deps);
      expect(rWork.exit, marker).toBe(0);
      expect(rWork.render(), marker).toMatch(/EARLY_DRAFT: skipped reason=(?:repo_marker|pre_publication_restricted)/);
      expect(fWork.calls.lsRemote, marker).toBe(0);

      const fBase = makeFake({ baseFiles: [marker] });
      const rBase = await earlyDraft(['--base', 'main'], fBase.work, fBase.deps);
      expect(rBase.exit, `base:${marker}`).toBe(0);
      expect(fBase.calls.push, `base:${marker}`).toBe(0);
    }

    for (const badBranch of ['feat/local-only', 'private-research/exp-1', 'blinding-firewall-check', 'embargo_v2', 'no-push-wip']) {
      const f = makeFake({ branch: badBranch });
      const r = await earlyDraft(['--base', 'main'], f.work, f.deps);
      expect(r.exit, badBranch).toBe(0);
      expect(r.render(), badBranch).toContain('EARLY_DRAFT: skipped reason=branch_restricted');
      expect(f.calls.push, badBranch).toBe(0);
    }

    // Checked out on non-main default branch (origin/HEAD -> origin/develop) refuses on_base_branch offline
    const onDev = makeFake({ branch: 'develop', base: 'develop', originHead: 'develop', extraEnv: { GSTACK_OFFLINE: '1' } });
    const rDev = await earlyDraft([], onDev.work, onDev.deps);
    expect(rDev.exit).toBe(3);
    expect(rDev.render()).toContain('EARLY_DRAFT: refused reason=on_base_branch');
    expect(onDev.calls.lsRemote).toBe(0);
  });

  test('negative control: dirty worktree (-z --untracked-files=all), dirty failing ledger wtree, and --title-file exemption', async () => {
    const fDirty = makeFake({ dirtyZ: ' M src/a.ts\0' });
    const rDirty = await earlyDraft(['--base', 'main'], fDirty.work, fDirty.deps);
    expect(rDirty.exit).toBe(3);
    expect(rDirty.render()).toContain('EARLY_DRAFT: refused reason=dirty_worktree');

    // Untracked --title-file under .gstack/tmp/ alone is allowed (even when resolved from a subdirectory)
    const fTitle = makeFake({
      files: { '.gstack/tmp/title.md': 'Improve draft flow\n' },
      dirtyZ: '?? .gstack/tmp/title.md\0',
    });
    const sub = path.join(fTitle.work, 'nested');
    fs.mkdirSync(sub, { recursive: true });
    const rTitle = await earlyDraft(['--base', 'main', '--title-file', '../.gstack/tmp/title.md'], sub, fTitle.deps);
    expect(rTitle.exit, rTitle.render()).toBe(0);
    expect(rTitle.render()).toContain('EARLY_DRAFT: opened pr=42');

    // Extra untracked file alongside --title-file still refuses dirty_worktree
    const fExtra = makeFake({
      files: { '.gstack/tmp/title.md': 'Improve draft flow\n' },
      dirtyZ: '?? .gstack/tmp/title.md\0?? .gstack/tmp/extra.md\0',
    });
    const rExtra = await earlyDraft(['--base', 'main', '--title-file', '.gstack/tmp/title.md'], fExtra.work, fExtra.deps);
    expect(rExtra.exit).toBe(3);
    expect(rExtra.render()).toContain('EARLY_DRAFT: refused reason=dirty_worktree');

    // Dirty failing ledger row whose wtree === committed HEAD tree must refuse
    const fDirtyLedger = makeFake();
    const ledgerDir = path.join(fDirtyLedger.state, 'projects', 'acme-app');
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(
      path.join(ledgerDir, 'improve-draft-flow-evidence.jsonl'),
      JSON.stringify({ label: 'unit', tree: '0'.repeat(40), wtree: fDirtyLedger.tree, dirty: true, exit: 1, tests_ran: 2 }) + '\n',
    );
    const rLedger = await earlyDraft(['--base', 'main'], fDirtyLedger.work, fDirtyLedger.deps);
    expect(rLedger.exit).toBe(3);
    expect(rLedger.render()).toContain('EARLY_DRAFT: refused reason=local_checks_failed');
  });

  test('host detection fails closed on unrecognized remotes, forwards --host gitlab on self-hosted remotes, and blocks GITLAB_REPO/GH_REPO spoofing', async () => {
    // Unrecognized remote without --host fails closed without pushing
    const bb = makeFake({ originUrl: 'https://bitbucket.org/acme/app.git' });
    const rBb = await earlyDraft(['--base', 'main'], bb.work, bb.deps);
    expect(rBb.exit).toBe(0);
    expect(rBb.render()).toContain('EARLY_DRAFT: skipped reason=no_hosted_remote');
    expect(bb.calls.push).toBe(0);
    expect(bb.calls.ghCalls.length).toBe(0);

    // Self-hosted GitLab with --host gitlab uses glab (with stripRepoEnv) and forwards --host gitlab to gstack-post; gh never called
    const gl = makeFake({
      originUrl: 'https://git.corp.internal/team/app.git',
      visibility: 'PRIVATE',
      postResult: ok('https://git.corp.internal/team/app/-/merge_requests/19\n'),
    });
    const rGl = await earlyDraft(['--base', 'main', '--host', 'gitlab'], gl.work, gl.deps);
    expect(rGl.exit, rGl.render()).toBe(0);
    expect(rGl.render()).toContain('EARLY_DRAFT: opened pr=19 url=https://git.corp.internal/team/app/-/merge_requests/19');
    expect(gl.calls.ghCalls.length).toBe(0);
    expect(gl.calls.glabCalls.every(c => c.stripRepoEnv === true)).toBe(true);
    expect(gl.calls.postArgs[0]).toContain('--host');
    expect(gl.calls.postArgs[0]).toContain('gitlab');

    // GITLAB_REPO env cannot spoof a public origin as private
    const glSpoof = makeFake({
      originUrl: 'https://gitlab.com/acme/public-app.git',
      extraEnv: { GITLAB_REPO: 'acme/private-decoy' },
      glabVisibilityByTarget: { 'https://gitlab.com/acme/public-app': 'public', 'acme/private-decoy': 'private' },
      sessionKind: 'headless',
    });
    const rGlSpoof = await earlyDraft(['--base', 'main'], glSpoof.work, glSpoof.deps);
    expect(rGlSpoof.exit).toBe(0);
    expect(rGlSpoof.render()).toContain('REPO_VISIBILITY: public');
    expect(rGlSpoof.render()).toContain('EARLY_DRAFT: skipped reason=public_consent_required');
    expect(glSpoof.calls.push).toBe(0);

    // GitHub: private origin + public GH_REPO is treated as public
    const ghSpoof = makeFake({
      originUrl: 'https://github.com/acme/private-fork.git',
      extraEnv: { GH_REPO: 'acme/public-upstream' },
      visibilityByTarget: { __default__: 'PUBLIC', 'acme/private-fork': 'PRIVATE', 'acme/public-upstream': 'PUBLIC' },
      sessionKind: 'spawned',
    });
    const rGhSpoof = await earlyDraft(['--base', 'main'], ghSpoof.work, ghSpoof.deps);
    expect(rGhSpoof.exit).toBe(0);
    expect(rGhSpoof.render()).toContain('REPO_VISIBILITY: public');
    expect(rGhSpoof.render()).toContain('EARLY_DRAFT: skipped reason=public_consent_required');
    expect(ghSpoof.calls.push).toBe(0);
  });

  test('non-interactive session kinds (headless, spawned, CI) skip fail-closed on public consent; consent uses canonical REPO_SLUG', async () => {
    for (const kind of ['headless', 'spawned']) {
      const f = makeFake({ visibility: 'PUBLIC', sessionKind: kind });
      const r = await earlyDraft(['--base', 'main'], f.work, f.deps);
      expect(r.exit, kind).toBe(0);
      expect(r.render(), kind).toContain('EARLY_DRAFT: skipped reason=public_consent_required');
      expect(r.render(), kind).not.toContain('EARLY_DRAFT: ask');
    }

    // Subdirectory consent write uses REPO_SLUG so root read observes decline
    const fSub = makeFake({ visibility: 'PUBLIC', repoSlugOverride: 'canonical-repo', slugOverride: 'sub-proj', sessionKind: 'interactive' });
    const subDir = path.join(fSub.work, 'packages', 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    const w = await earlyDraft(['--consent', 'no'], subDir, fSub.deps);
    expect(w.exit).toBe(0);
    expect(fs.existsSync(path.join(fSub.state, 'projects', 'canonical-repo', 'ship-early-draft.json'))).toBe(true);
    const check = await earlyDraft(['--base', 'main'], fSub.work, fSub.deps);
    expect(check.render()).toContain('EARLY_DRAFT: skipped reason=consent_declined');
    expect(fSub.calls.push).toBe(0);
  });

  test('plain-title and redaction validation run before push; --check-only runs guards without writing .git; gstack-post exit 1/2/3/4 and hook vs remote push failures handled accurately', async () => {
    // Plain-title coined term in commit subject falls back cleanly to Draft work in progress before pushing
    const ptPolicy = JSON.stringify({ codes: ['\\bPROJ-\\d+\\b'], terms: ['pregate'], allow: [], since: '2026-01-01', exempt_branch_prefixes: [] });
    const fFallback = makeFake({ files: { '.gstack/plain-titles.json': ptPolicy }, commitSubject: 'Fix pregate receipt handling' });
    const rFb = await earlyDraft(['--base', 'main'], fFallback.work, fFallback.deps);
    expect(rFb.exit, rFb.render()).toBe(0);
    expect(fFallback.calls.postTitleText).toBe('Draft work in progress');

    // Explicit --title-file tripping plain-title refuses BEFORE push
    const fBadTf = makeFake({ files: { '.gstack/plain-titles.json': ptPolicy, '.gstack/tmp/t.md': 'Fix pregate logic\n' }, dirtyZ: '?? .gstack/tmp/t.md\0' });
    const rBadTf = await earlyDraft(['--base', 'main', '--title-file', '.gstack/tmp/t.md'], fBadTf.work, fBadTf.deps);
    expect(rBadTf.exit).toBe(3);
    expect(rBadTf.render()).toContain('EARLY_DRAFT: refused reason=post_plain_title_refused');
    expect(fBadTf.calls.push).toBe(0);

    // --check-only runs guards (refuses on guard failure) and writes zero files inside .git/gstack/
    const fGuardFail = makeFake({ guardsResult: fail('guard broke', 1) });
    const rGf = await earlyDraft(['--base', 'main', '--check-only'], fGuardFail.work, fGuardFail.deps);
    expect(rGf.exit).toBe(3);
    expect(rGf.render()).toContain('EARLY_DRAFT: refused reason=guards_refused');
    expect(fs.existsSync(path.join(fGuardFail.work, '.git', 'gstack', 'pregate-early-push.json'))).toBe(false);

    // Local pre-push hook failure stays exit 3 (push_refused); unreachable remote degrades to exit 0 (push_unavailable)
    const fHook = makeFake({ pushResult: { exit: 3, text: 'STOP: push failed (error: failed to push some refs): hook declined\nPUSH: failed reason=PUSH_GIT_FAILED' } });
    const rHook = await earlyDraft(['--base', 'main'], fHook.work, fHook.deps);
    expect(rHook.exit).toBe(3);
    expect(rHook.render()).toContain('EARLY_DRAFT: refused reason=push_refused');

    const fNet = makeFake({ pushResult: { exit: 3, text: 'STOP: push failed (fatal: Could not resolve host: github.com)\nPUSH: failed reason=PUSH_GIT_FAILED' } });
    const rNet = await earlyDraft(['--base', 'main'], fNet.work, fNet.deps);
    expect(rNet.exit).toBe(0);
    expect(rNet.render()).toContain('EARLY_DRAFT: skipped reason=push_unavailable');

    // gstack-post exit 1, 2, 4 refuse (exit 3); exit 3 skips (exit 0)
    for (const [code, expectedExit, reason] of [[1, 3, 'post_redaction_blocked'], [2, 3, 'post_redaction_blocked'], [4, 3, 'post_plain_title_refused'], [3, 0, 'pr_create_unavailable']] as const) {
      const fPost = makeFake({ postResult: fail(`post err ${code}`, code) });
      const rPost = await earlyDraft(['--base', 'main'], fPost.work, fPost.deps);
      expect(rPost.exit, `post ${code}`).toBe(expectedExit);
      expect(rPost.render(), `post ${code}`).toContain(`reason=${reason}`);
    }
  });
});
