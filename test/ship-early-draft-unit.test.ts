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
  provisionalTitle,
  RESTRICTED_BRANCH_RE,
  type EarlyDraftDeps,
} from '../lib/ship-early-draft';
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
  ahead?: number;
  dirty?: string;
  originUrl?: string;
  hosted?: boolean;
  ghAuthOk?: boolean;
  lsRemoteOk?: boolean;
  openPrs?: Array<{ number: number; url: string; isDraft: boolean }>;
  prListOk?: boolean;
  visibility?: 'PRIVATE' | 'PUBLIC' | '';
  sessionKind?: string;
  configYaml?: string;
  gitConfig?: Record<string, string>;
  files?: Record<string, string>;
  headFiles?: string[];
  baseFiles?: string[];
  extraEnv?: Record<string, string>;
  pushResult?: { exit: number; text: string };
  postResult?: Run;
  sealedResult?: Run;
  secretsResult?: Run;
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
  const calls = { push: 0, post: 0, ghPrList: 0 };

  const deps: EarlyDraftDeps = {
    env: {
      GSTACK_STATE_ROOT: state,
      GSTACK_SESSION_KIND: opts.sessionKind ?? 'interactive',
      ...(opts.extraEnv ?? {}),
    },
    now: () => Date.UTC(2026, 11, 14, 17, 20, 0),
    hostedOrigin: () => opts.hosted ?? true,
    git(_cwd, args) {
      const key = args.join(' ');
      if (key === 'rev-parse --show-toplevel') return ok(work + '\n');
      if (key === 'rev-parse --git-dir') return ok(path.join(work, '.git') + '\n');
      if (key === 'branch --show-current') return ok(branch ? branch + '\n' : '');
      if (key === 'rev-parse HEAD') return ok(head + '\n');
      if (key === 'rev-parse HEAD^{tree}') return ok(tree + '\n');
      if (key === 'symbolic-ref refs/remotes/origin/HEAD') return ok(`refs/remotes/origin/${base}\n`);
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        const ref = args.at(-1) ?? '';
        return ref === `origin/${base}` || ref === base ? ok(head + '\n') : fail('no ref');
      }
      if (args[0] === 'rev-list' && args[1] === '--count') return ok(`${opts.ahead ?? 1}\n`);
      if (args[0] === 'status' && args[1] === '--porcelain') return ok(opts.dirty ?? '');
      if (args[0] === 'config' && args.at(-1) === 'remote.origin.url') {
        const u = opts.originUrl === undefined ? 'https://github.com/acme/app.git' : opts.originUrl;
        return u ? ok(u + '\n') : fail('', 1);
      }
      if (args[0] === 'config' && args[1] === '--bool') {
        const k = args.at(-1)!;
        const v = opts.gitConfig?.[k];
        return v !== undefined ? ok(v + '\n') : fail('', 1);
      }
      if (args[0] === 'cat-file' && args[1] === '-e') {
        const spec = args[2] ?? '';
        const [ref, p] = spec.split(':');
        if (ref === 'HEAD' && opts.headFiles?.includes(p!)) return ok();
        if (ref === `origin/${base}` && opts.baseFiles?.includes(p!)) return ok();
        return fail('missing');
      }
      if (args[0] === 'ls-remote') return opts.lsRemoteOk === false ? fail('could not resolve host') : ok(`${head}\trefs/heads/${base}\n`);
      if (args[0] === 'log' && args[1] === '-1') return ok('feat(ship): Open draft PR after local checks\n');
      return fail(`unmocked git: ${key}`);
    },
    gh(_cwd, args) {
      if (args[0] === 'auth' && args[1] === 'status') return opts.ghAuthOk === false ? fail('not logged in') : ok('Logged in\n');
      if (args[0] === 'pr' && args[1] === 'list') {
        calls.ghPrList++;
        if (opts.prListOk === false) return fail('API error');
        return ok(JSON.stringify(opts.openPrs ?? []));
      }
      if (args[0] === 'repo' && args[1] === 'view') {
        const v = opts.visibility ?? 'PRIVATE';
        return v ? ok(v + '\n') : fail('offline');
      }
      return fail(`unmocked gh: ${args.join(' ')}`);
    },
    glab: () => fail('glab unused'),
    bin(_cwd, name, args) {
      if (name === 'gstack-slug') return ok(`SLUG=acme-app\nREPO_SLUG=acme-app\nBRANCH=${branch || 'no-branch'}\n`);
      if (name === 'gstack-pregate' && args[0] === 'sealed') return opts.sealedResult ?? ok('SEALED: clear\n');
      if (name === 'gstack-pregate' && args.includes('secrets')) return opts.secretsResult ?? ok(`PREGATE: pass tree=${tree}\n`);
      if (name === 'gstack-post') {
        calls.post++;
        return opts.postResult ?? ok('https://github.com/acme/app/pull/77\n');
      }
      return fail(`unmocked bin: ${name}`);
    },
    async push() {
      calls.push++;
      const rep = new Report();
      if (opts.pushResult) {
        for (const l of opts.pushResult.text.split('\n')) if (l) rep.add(l);
        if (opts.pushResult.exit !== 0) rep.stop('push stopped');
        return rep;
      }
      rep.add(`PUSH: pushed remote=origin ref=${branch} head=${head}`);
      return rep;
    },
  };

  return { work, state, deps, calls, head, tree };
}

describe('ship-early-draft unit controls (cross-platform)', () => {
  test('eligible private repo opens draft PR and records head/tree metadata without touching ledger', async () => {
    const f = makeFake({ visibility: 'PRIVATE' });
    const rep = await earlyDraft(['--base', 'main'], f.work, f.deps);
    const out = rep.render();
    expect(rep.exit).toBe(0);
    expect(f.calls.push).toBe(1);
    expect(f.calls.post).toBe(1);
    expect(out).toContain('EARLY_DRAFT_CONSENT: not-needed');
    expect(out).toContain(`EARLY_DRAFT: opened pr=77 url=https://github.com/acme/app/pull/77 head=${f.head} tree=${f.tree}`);
    expect(fs.existsSync(path.join(f.state, 'projects', 'acme-app', 'improve-draft-flow-evidence.jsonl'))).toBe(false);
  });

  test('Capy HOST_PUBLISH hands off draft creation cleanly without failing', async () => {
    const f = makeFake({
      visibility: 'PRIVATE',
      postResult: ok('HOST_PUBLISH: pr-create new repo=acme/app base=main head=improve-draft-flow draft title-file=/t.md body-file=/b.md\n'),
    });
    const rep = await earlyDraft(['--base', 'main'], f.work, f.deps);
    const out = rep.render();
    expect(rep.exit).toBe(0);
    expect(out).toContain(`EARLY_DRAFT: host_publish head=${f.head} tree=${f.tree}`);
    expect(out).toContain('HOST_PUBLISH: pr-create new repo=acme/app');
  });

  test('opt-out controls (flag, env, config, invalid config, git config, branch config) skip with zero push or PR', async () => {
    const cases: Array<[string, string[], FakeOpts, string]> = [
      ['flag', ['--base', 'main', '--no-early-draft'], {}, 'opt_out_flag'],
      ['env', ['--base', 'main'], { extraEnv: { GSTACK_NO_EARLY_DRAFT: '1' } }, 'opt_out_env'],
      ['config false', ['--base', 'main'], { configYaml: 'ship_early_draft: false\n' }, 'opt_out_config'],
      ['config invalid', ['--base', 'main'], { configYaml: 'ship_early_draft: maybe\n' }, 'opt_out_config_invalid'],
      ['git repo config', ['--base', 'main'], { gitConfig: { 'gstack.earlyDraft': 'false' } }, 'opt_out_git_config'],
      ['git branch config', ['--base', 'main'], { gitConfig: { 'branch.improve-draft-flow.gstackEarlyDraft': 'false' } }, 'opt_out_branch_config'],
    ];
    for (const [label, args, opts, reason] of cases) {
      const f = makeFake(opts);
      const rep = await earlyDraft(args, f.work, f.deps);
      expect(rep.exit, label).toBe(0);
      expect(rep.render(), label).toContain(`EARLY_DRAFT: skipped reason=${reason}`);
      expect(f.calls.push, label).toBe(0);
      expect(f.calls.post, label).toBe(0);
    }
  });

  test('pre-publication markers (worktree, HEAD, origin/base) and restricted branch names skip fail-closed', async () => {
    for (const marker of ['.gstack/no-early-draft', '.gstack/pre-publication', '.gstack/local-only', '.gstack/private-research', '.gstack/blinding-firewall']) {
      const expectedReason = marker === '.gstack/no-early-draft' ? 'repo_marker' : 'pre_publication_restricted';
      for (const loc of ['disk', 'head', 'base'] as const) {
        const opts: FakeOpts = loc === 'disk' ? { files: { [marker]: 'hold\n' } } : loc === 'head' ? { headFiles: [marker] } : { baseFiles: [marker] };
        const f = makeFake(opts);
        const rep = await earlyDraft(['--base', 'main'], f.work, f.deps);
        expect(rep.exit, `${marker}@${loc}`).toBe(0);
        expect(rep.render(), `${marker}@${loc}`).toContain(`EARLY_DRAFT: skipped reason=${expectedReason}`);
        expect(f.calls.push, `${marker}@${loc}`).toBe(0);
      }
    }
    for (const br of ['private-research/exp-1', 'blinding-firewall-v1', 'local-only/wip', 'embargo/release', 'feat/do-not-push']) {
      expect(RESTRICTED_BRANCH_RE.test(br), br).toBe(true);
      const f = makeFake({ branch: br });
      const rep = await earlyDraft(['--base', 'main'], f.work, f.deps);
      expect(rep.exit, br).toBe(0);
      expect(rep.render(), br).toContain('EARLY_DRAFT: skipped reason=branch_restricted');
      expect(f.calls.push, br).toBe(0);
    }
    expect(RESTRICTED_BRANCH_RE.test('default-early-draft-pr')).toBe(false);
  });

  test('failing local checks, dirty worktree, base branch, and detached HEAD refuse fail-closed', async () => {
    const failedFlag = makeFake();
    const r1 = await earlyDraft(['--base', 'main', '--local-checks-failed'], failedFlag.work, failedFlag.deps);
    expect(r1.exit).toBe(3);
    expect(r1.render()).toContain('EARLY_DRAFT: refused reason=local_checks_failed');

    const dirty = makeFake({ dirty: ' M src/a.ts\n' });
    const r2 = await earlyDraft(['--base', 'main'], dirty.work, dirty.deps);
    expect(r2.exit).toBe(3);
    expect(r2.render()).toContain('EARLY_DRAFT: refused reason=dirty_worktree');

    const onBase = makeFake({ branch: 'main' });
    const r3 = await earlyDraft(['--base', 'main'], onBase.work, onBase.deps);
    expect(r3.exit).toBe(3);
    expect(r3.render()).toContain('EARLY_DRAFT: refused reason=on_base_branch');

    const detached = makeFake({ branch: '' });
    const r4 = await earlyDraft(['--base', 'main'], detached.work, detached.deps);
    expect(r4.exit).toBe(3);
    expect(r4.render()).toContain('EARLY_DRAFT: refused reason=detached_head');

    const ledgerFail = makeFake();
    const ledgerDir = path.join(ledgerFail.state, 'projects', 'acme-app');
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(path.join(ledgerDir, 'improve-draft-flow-evidence.jsonl'), JSON.stringify({ label: 'unit', tree: ledgerFail.tree, exit: 1, tests_ran: 3 }) + '\n');
    const r5 = await earlyDraft(['--base', 'main'], ledgerFail.work, ledgerFail.deps);
    expect(r5.exit).toBe(3);
    expect(r5.render()).toContain('EARLY_DRAFT: refused reason=local_checks_failed');

    const zeroRun = makeFake();
    const zeroDir = path.join(zeroRun.state, 'projects', 'acme-app');
    fs.mkdirSync(zeroDir, { recursive: true });
    fs.writeFileSync(path.join(zeroDir, 'improve-draft-flow-evidence.jsonl'), JSON.stringify({ label: 'unit', tree: zeroRun.tree, exit: 0, tests_ran: 0 }) + '\n');
    const r6 = await earlyDraft(['--base', 'main'], zeroRun.work, zeroRun.deps);
    expect(r6.exit).toBe(3);
    expect(r6.render()).toContain('EARLY_DRAFT: refused reason=local_checks_failed');

    for (const fx of [failedFlag, dirty, onBase, detached, ledgerFail, zeroRun]) {
      expect(fx.calls.push).toBe(0);
      expect(fx.calls.post).toBe(0);
    }
  });

  test('missing remote, local-only remote, unauth gh, unreachable origin, and existing open PR degrade gracefully', async () => {
    const noRemote = makeFake({ originUrl: '' });
    expect((await earlyDraft(['--base', 'main'], noRemote.work, noRemote.deps)).render()).toContain('EARLY_DRAFT: skipped reason=no_remote');

    const localOnly = makeFake({ hosted: false, originUrl: '/tmp/origin.git' });
    expect((await earlyDraft(['--base', 'main'], localOnly.work, localOnly.deps)).render()).toContain('EARLY_DRAFT: skipped reason=no_hosted_remote');

    const noGh = makeFake({ ghAuthOk: false });
    expect((await earlyDraft(['--base', 'main'], noGh.work, noGh.deps)).render()).toContain('EARLY_DRAFT: skipped reason=host_cli_unavailable');

    const offline = makeFake({ lsRemoteOk: false });
    expect((await earlyDraft(['--base', 'main'], offline.work, offline.deps)).render()).toContain('EARLY_DRAFT: skipped reason=remote_unavailable');

    const existing = makeFake({ openPrs: [{ number: 42, url: 'https://github.com/acme/app/pull/42', isDraft: false }] });
    const existingRep = await earlyDraft(['--base', 'main'], existing.work, existing.deps);
    expect(existingRep.exit).toBe(0);
    expect(existingRep.render()).toContain('EARLY_DRAFT: exists pr=42 draft=false');
    expect(existing.calls.push).toBe(0);
    expect(existing.calls.post).toBe(0);
  });

  test('public repo without ship_lanes_from asks interactively, skips unattended, and remembers --consent yes|no', async () => {
    const pubInt = makeFake({ visibility: 'PUBLIC', sessionKind: 'interactive' });
    const ask = await earlyDraft(['--base', 'main'], pubInt.work, pubInt.deps);
    expect(ask.exit).toBe(0);
    expect(ask.render()).toContain('REPO_VISIBILITY: public');
    expect(ask.render()).toContain('EARLY_DRAFT_CONSENT: ask');
    expect(ask.render()).toContain('EARLY_DRAFT: ask reason=public_consent_required');
    expect(pubInt.calls.push).toBe(0);

    const pubAuto = makeFake({ visibility: 'PUBLIC', sessionKind: 'unattended' });
    const skipped = await earlyDraft(['--base', 'main'], pubAuto.work, pubAuto.deps);
    expect(skipped.exit).toBe(0);
    expect(skipped.render()).toContain('EARLY_DRAFT: skipped reason=public_consent_required');
    expect(pubAuto.calls.push).toBe(0);

    const unknownVis = makeFake({ visibility: '', sessionKind: 'unattended' });
    const unk = await earlyDraft(['--base', 'main'], unknownVis.work, unknownVis.deps);
    expect(unk.exit).toBe(0);
    expect(unk.render()).toContain('REPO_VISIBILITY: unknown');
    expect(unk.render()).toContain('EARLY_DRAFT: skipped reason=public_consent_required');

    // Record declined consent
    expect((await earlyDraft(['--consent', 'no'], pubInt.work, pubInt.deps)).render()).toContain('EARLY_DRAFT_CONSENT: declined');
    const dec = await earlyDraft(['--base', 'main'], pubInt.work, pubInt.deps);
    expect(dec.render()).toContain('EARLY_DRAFT: skipped reason=consent_declined');
    expect(pubInt.calls.push).toBe(0);

    // Record granted consent -> now opens draft PR
    expect((await earlyDraft(['--consent', 'yes'], pubInt.work, pubInt.deps)).render()).toContain('EARLY_DRAFT_CONSENT: granted');
    const opened = await earlyDraft(['--base', 'main'], pubInt.work, pubInt.deps);
    expect(opened.exit).toBe(0);
    expect(opened.render()).toContain('EARLY_DRAFT_CONSENT: granted');
    expect(opened.render()).toContain('EARLY_DRAFT: opened pr=77');
    expect(pubInt.calls.push).toBe(1);
  });

  test('provisionalTitle strips conventional prefixes and generic tracker codes', () => {
    const f = makeFake();
    expect(provisionalTitle(f.work, 'improve-draft-flow', f.deps)).toBe('Open draft PR after local checks');
  });
});
