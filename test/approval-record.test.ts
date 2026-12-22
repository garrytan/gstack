/**
 * The per-thread approval record (lib/approval-record.ts, bin/gstack-approvals):
 * branch-keyed storage, the secret refusal, the escaped ## Approvals table that
 * the ship receipt never reads as a citation, idempotent autoplan import, and
 * the Capy Drive mirror with its "unavailable" state.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseCitations } from '../lib/approval-citations';
import { readActiveRejectedShipHolds } from '../lib/branch-review-rounds';
import { APPROVALS_TABLE_HEADER, branchKey, buildRow, captainApprovalsDir, cell, importAutoplan, locate, pathLabels, readRecord, renderRecord, type ApprovalRow, type StoreLocation } from '../lib/approval-record';

const ROOT = path.resolve(import.meta.dir, '..');
const dirs: string[] = [];
const tmp = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

function repo(branch = 'feature/capy-asks'): string {
  const d = tmp('appr-repo-');
  spawnSync('git', ['init', '-q', '-b', branch], { cwd: d, timeout: 30_000 });
  return d;
}

function bin(args: string[], o: { cwd: string; env?: Record<string, string> }) {
  const r = spawnSync('bun', [path.join(ROOT, 'bin', 'gstack-approvals'), ...args], {
    cwd: o.cwd, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, GSTACK_CAPY: '', GSTACK_EPHEMERAL: '', GSTACK_APPROVALS_DIR: '', GSTACK_PROJECT_SLUG: 'acme-widgets', ...o.env },
  });
  return { status: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

const ADD = ['add', '--ask', 'Approve the plan for the widget fix', '--words', 'rec', '--by', 'Garry (via GStack Minder)', '--scope', 'the reviewed plan, every recommendation'];

describe('branch keys', () => {
  test('one contained segment per exact ref, no collisions between sanitized look-alikes', () => {
    for (const b of ['feature/x', '../../etc', 'a b', '.hidden', 'x'.repeat(300)]) {
      const k = branchKey(b);
      expect(k).not.toContain('/');
      expect(k.startsWith('.')).toBe(false);
      expect(k.length).toBeLessThanOrEqual(71);
    }
    expect(branchKey('feature/x')).not.toBe(branchKey('feature-x'));
  });
});

describe('gstack-approvals add and render', () => {
  test('a row round-trips into an ## Approvals table under the state root', () => {
    const cwd = repo(); const state = tmp('appr-state-');
    const add = bin(ADD, { cwd, env: { GSTACK_STATE_ROOT: state } });
    expect(add.status).toBe(0);
    expect(add.out).toMatch(/^APPROVAL_RECORDED: a-[0-9a-f]{12} .*\/projects\/acme-widgets\/approvals\/feature-capy-asks-[0-9a-f]{10}\.jsonl$/m);
    expect(bin(ADD, { cwd, env: { GSTACK_STATE_ROOT: state } }).out).toContain('(already present)');
    const r = bin(['render', '--full'], { cwd, env: { GSTACK_STATE_ROOT: state } });
    expect(r.status).toBe(0);
    expect(r.out).toContain('## Approvals');
    expect(r.out).toContain('| Date | Asked | Exact words | Outcome | Covers | Still pending |');
    expect(r.out.match(/^\| \d{4}-\d{2}-\d{2} \|/gm)?.length).toBe(1);
    expect(r.out).toContain('“rec” (Garry (via GStack Minder)) | approved |');
  });

  // Value: protects=the owner's "no" is on record and blocks, whatever approval it repeats the words of; fails_when=the row's id leaves
  //   out the outcome or the scope, so the rejection is skipped as already present and exits 0; seam=gstack-approvals add and
  //   readActiveRejectedShipHolds; no_claim=what an owner meant by repeating an approval after a rejection
  describe('a row is already present only when it says the same thing', () => {
    const fx = () => {
      const cwd = repo(), env = { GSTACK_STATE_ROOT: tmp('appr-state-') };
      const add = (outcome: string, scope = 'ship hold') => {
        const r = bin(['add', '--ask', 'Ship it?', '--words', 'as we said', '--by', 'Sam', '--source', 'slack:12:34', '--date', '2026-12-22', '--scope', scope, '--outcome', outcome], { cwd, env });
        expect(r.status, r.err).toBe(0);
        return { id: /^APPROVAL_RECORDED: (a-[0-9a-f]{12})/.exec(r.out)![1]!, present: r.out.includes('(already present)') };
      };
      const file = path.join(env.GSTACK_STATE_ROOT, 'projects/acme-widgets/approvals', `${branchKey('feature/capy-asks')}.jsonl`);
      const listed = () => JSON.parse(bin(['list', '--json'], { cwd, env }).out).rows as ApprovalRow[];
      const rows = () => listed().map(r => [r.outcome, r.scope]);
      const holds = () => readActiveRejectedShipHolds(cwd, { ...process.env, GSTACK_APPROVALS_DIR: '', GSTACK_PROJECT_SLUG: 'acme-widgets', ...env }, 'feature/capy-asks').map(h => h.scope);
      return { file, add, listed, rows, holds };
    };

    test('a rejection that repeats an approval is saved and blocks; the same rejection twice is saved once', () => {
      const f = fx();
      const yes = f.add('approved'), no = f.add('rejected');
      expect([yes.present, no.present, no.id === yes.id]).toEqual([false, false, false]);
      expect(f.holds()).toEqual(['ship hold']);
      expect(f.add('rejected')).toEqual({ id: no.id, present: true });
      expect(f.add('approved')).toEqual({ id: yes.id, present: true });
      expect(f.rows()).toEqual([['approved', 'ship hold'], ['rejected', 'ship hold']]);
      expect(f.holds()).toEqual(['ship hold']);
    });

    test('the other order: the later approval is saved and lifts the hold, and a rejection repeated after it blocks again', () => {
      const f = fx();
      const no = f.add('rejected');
      expect(f.add('approved', 'Ship-Hold').present).toBe(false);
      expect(f.holds()).toEqual([]);
      const again = f.add('rejected');
      expect([again.present, again.id === no.id]).toEqual([false, false]);
      expect(f.holds()).toEqual(['ship hold']);
      expect(f.add('rejected')).toEqual({ id: again.id, present: true });
      expect(f.rows()).toEqual([['rejected', 'ship hold'], ['approved', 'Ship-Hold'], ['rejected', 'ship hold']]);
    });

    test('rows that differ only in scope are both saved, under their own ids', () => {
      const f = fx();
      const ids = [f.add('approved', 'the plan'), f.add('approved', 'the plan and its follow-up'), f.add('rejected', 'merge hold')].map(r => { expect(r.present).toBe(false); return r.id; });
      expect(new Set(ids).size).toBe(3);
      expect(f.rows()).toEqual([['approved', 'the plan'], ['approved', 'the plan and its follow-up'], ['rejected', 'merge hold']]);
      expect(f.holds()).toEqual(['merge hold']);
    });

    test('a record an older gstack wrote keeps its ids, and adding its rows again adds nothing', () => {
      const f = fx();
      const old = (outcome: string, words: string) => ({ ...buildRow({ ask: 'Ship it?', words, by: 'Sam', scope: 'ship hold', source: 'slack:12:34', date: '2026-12-22' }, 'feature/capy-asks', new Date('2026-12-22T08:00:00Z')) as ApprovalRow, outcome });
      const saved = [old('approved', 'yes'), old('rejected', 'as we said')];
      fs.mkdirSync(path.dirname(f.file), { recursive: true });
      fs.writeFileSync(f.file, saved.map(r => JSON.stringify(r) + '\n').join(''));
      expect(saved.map(r => r.id)).toEqual(['a-3c6a215a0046', 'a-f0ea169eed59']);
      expect(f.add('rejected')).toEqual({ id: saved[1]!.id, present: true });
      expect(f.listed().map(r => r.id)).toEqual(saved.map(r => r.id));
    });
  });

  test('an empty record says so, and the branch flag selects another record', () => {
    const cwd = repo(); const state = tmp('appr-state-');
    expect(bin(['render', '--branch', 'other'], { cwd, env: { GSTACK_STATE_ROOT: state } }).out).toContain('No approvals recorded for branch other.');
  });

  test('a secret refuses the row, names field and rule, never echoes the text, and writes nothing', () => {
    const cwd = repo(); const state = tmp('appr-state-');
    const secret = 'AKIA' + 'IOSFODNN7EXAMPLQ';
    const r = bin(['add', '--ask', 'ok', '--words', `use ${secret} for it ghp_${'a'.repeat(36)}`, '--by', 'g', '--scope', 's'], { cwd, env: { GSTACK_STATE_ROOT: state } });
    expect(r.status).toBe(3);
    expect(r.err).toContain('(APPROVAL_RECORD_SECRET)');
    expect(r.err).toContain('field words');
    expect(r.err + r.out).not.toContain(secret);
    expect(fs.existsSync(path.join(state, 'projects'))).toBe(false);
  });

  test('a GitHub Actions run id after a run word is not a phone number, and the record keeps it (GSTA-121)', () => {
    const cwd = repo(); const state = tmp('appr-state-');
    const words = 'Rule-19 grant: re-READY with --no-screen citing screen 40477638211 GREEN at 5619199800a2; gate=40477638210 passed';
    const r = bin(['add', '--ask', 'Third rule 19 grant on the GREEN screen', '--words', words, '--by', 'GStack Minder', '--scope', 'one merge'], { cwd, env: { GSTACK_STATE_ROOT: state } });
    expect(r.status, r.err).toBe(0);
    const file = /^APPROVAL_RECORDED: a-[0-9a-f]{12} (.*\.jsonl)$/m.exec(r.out)![1]!;
    expect(fs.readFileSync(file, 'utf8')).toContain('screen 40477638211 GREEN');
    const control = bin(['add', '--ask', 'ok', '--words', 'call me on 40477638211 or +14155550123', '--by', 'g', '--scope', 's'], { cwd, env: { GSTACK_STATE_ROOT: state } });
    expect(control.status).toBe(3);
    expect(control.err).toContain('pii.phone.e164');
  });


  test('missing fields, bad outcomes and impossible dates are usage errors', () => {
    const cwd = repo(); const state = tmp('appr-state-');
    expect(bin(['add', '--ask', 'x'], { cwd, env: { GSTACK_STATE_ROOT: state } }).err).toContain('APPROVAL_RECORD_INVALID');
    expect(bin([...ADD, '--outcome', 'maybe'], { cwd, env: { GSTACK_STATE_ROOT: state } }).status).toBe(2);
    expect(bin([...ADD, '--date', '2026-02-30'], { cwd, env: { GSTACK_STATE_ROOT: state } }).status).toBe(2);
  });

  test('outside a repository there is no branch to key by', () => {
    const r = bin(['render'], { cwd: tmp('appr-norepo-'), env: { GSTACK_STATE_ROOT: tmp('appr-state-'), GIT_CEILING_DIRECTORIES: os.tmpdir() } });
    expect(r.status).toBe(3);
    expect(r.err).toContain('(APPROVAL_RECORD_NO_BRANCH)');
  });
});

describe('public repositories get no identifying approval text (GST-1160)', () => {
  const fakeGh = (out: string, code = 0) => {
    const d = tmp('appr-gh-');
    fs.writeFileSync(path.join(d, 'gh'), `#!/bin/sh\nprintf '%s\\n' '${out}'\nexit ${code}\n`, { mode: 0o755 });
    return { PATH: `${d}:${process.env.PATH}` };
  };
  const QUOTE = ['add', '--ask', 'Approve the plan "Qm leak fix" (autoplan run 20261102-qm-77, 4 decisions)', '--words', 'do it, ship the leak fix', '--by', 'Garry (via QM Minder)', '--scope', 'the reviewed plan (sha256 9f2c1e0b7a6d5c4b3a29180716f5e4d3c2b1a0f9e8d7c6b5a4938271605f4e3d)'];
  const leaks = (out: string) => ['do it, ship the leak fix', '20261102-qm-77', '9f2c1e0b7a6d', 'Garry', 'Qm leak fix'].filter(s => out.includes(s));

  for (const [label, env] of [['public', () => fakeGh('PUBLIC')], ['unknown (gh fails)', () => fakeGh('', 1)]] as const) {
    test(`a ${label} repository renders only that it was approved and an opaque record id`, () => {
      const cwd = repo(); const state = tmp('appr-state-');
      expect(bin(QUOTE, { cwd, env: { GSTACK_STATE_ROOT: state } }).status).toBe(0);
      const r = bin(['render'], { cwd, env: { GSTACK_STATE_ROOT: state, ...env() } });
      expect(r.status, r.err).toBe(0);
      expect(leaks(r.out)).toEqual([]);
      expect(r.out).toContain('## Approvals');
      expect(r.out).toMatch(/^Approved: yes \(record r-[0-9a-f]{12}\)/m);
      expect(r.out).not.toContain(APPROVALS_TABLE_HEADER);
      expect(r.err).toContain('APPROVALS_RENDER: redacted');
    });
  }

  test('a private repository keeps the full table, and --full is the explicit override when visibility is unknown', () => {
    const cwd = repo(); const state = tmp('appr-state-');
    expect(bin(QUOTE, { cwd, env: { GSTACK_STATE_ROOT: state } }).status).toBe(0);
    const priv = bin(['render'], { cwd, env: { GSTACK_STATE_ROOT: state, ...fakeGh('PRIVATE') } });
    expect(priv.out).toContain(APPROVALS_TABLE_HEADER);
    expect(priv.out).toContain('do it, ship the leak fix');
    const forced = bin(['render', '--full'], { cwd, env: { GSTACK_STATE_ROOT: state, ...fakeGh('', 1) } });
    expect(forced.out).toContain('do it, ship the leak fix');
  });

  test('--full never prints identifying text for a repository GitHub reports as public', () => {
    const cwd = repo(); const state = tmp('appr-state-');
    expect(bin(QUOTE, { cwd, env: { GSTACK_STATE_ROOT: state } }).status).toBe(0);
    const r = bin(['render', '--full'], { cwd, env: { GSTACK_STATE_ROOT: state, ...fakeGh('PUBLIC') } });
    expect(leaks(r.out)).toEqual([]);
    expect(r.err).toContain('public');
  });

  test('a private repository gh picks by default does not unlock the table for a public origin', () => {
    const cwd = repo(); const state = tmp('appr-state-'); const d = tmp('appr-gh-');
    spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/public-widgets.git'], { cwd, timeout: 30_000 });
    fs.writeFileSync(path.join(d, 'gh'), '#!/bin/sh\ncase " $* " in *" acme/public-widgets "*) echo PUBLIC ;; *) echo PRIVATE ;; esac\n', { mode: 0o755 });
    expect(bin(QUOTE, { cwd, env: { GSTACK_STATE_ROOT: state } }).status).toBe(0);
    const r = bin(['render'], { cwd, env: { GSTACK_STATE_ROOT: state, GH_REPO: 'acme/private-upstream', PATH: `${d}:${process.env.PATH}` } });
    expect(leaks(r.out)).toEqual([]);
    expect(r.err).toContain('APPROVALS_RENDER: redacted (repository visibility public');
  });

  test('the redacted record id is stable for the same rows and changes when a row is added', () => {
    const cwd = repo(); const state = tmp('appr-state-');
    const id = () => /record (r-[0-9a-f]{12})/.exec(bin(['render'], { cwd, env: { GSTACK_STATE_ROOT: state, ...fakeGh('PUBLIC') } }).out)![1];
    bin(QUOTE, { cwd, env: { GSTACK_STATE_ROOT: state } });
    const first = id();
    expect(id()).toBe(first);
    bin(ADD, { cwd, env: { GSTACK_STATE_ROOT: state } });
    expect(id()).not.toBe(first);
  });

  describe('full rows never carry a local path in Covers (GST-2048)', () => {
    const LEDGER = '/home/user/.capy/drive/project-user-gstack-garry-tan/ship-budget/ledger.jsonl';
    const SCOPES = [
      `spend cap 25000 credits, counted in ${LEDGER}`,
      'the plan at ~/.gstack/projects/acme-widgets/plans/fix.md, and /Users/dana/work/widgets/notes.txt',
      'the checkout /workspace/gstack/lib/approval-record.ts; C:\\Users\\dana\\gstack\\plan.md',
    ];
    const pathLike = /(?:^|[\s(])(?:~[\\/]|\/[^\s/|]+\/|[A-Za-z]:[\\/])/;
    const addScoped = (cwd: string, state: string) => SCOPES.forEach((scope, i) =>
      expect(bin(['add', '--ask', `Spend cap ${i}`, '--words', 'do it', '--by', 'Garry (via GStack Minder)', '--scope', scope], { cwd, env: { GSTACK_STATE_ROOT: state } }).status).toBe(0));
    const post = (body: string) => {
      const d = tmp('appr-post-'); const stubs = tmp('appr-post-gh-');
      fs.writeFileSync(path.join(stubs, 'gitconfig'), '');
      const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(stubs, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
      spawnSync('git', ['init', '-q'], { cwd: d, timeout: 30_000, env: gitEnv });
      spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/widget.git'], { cwd: d, timeout: 30_000, env: gitEnv });
      fs.writeFileSync(path.join(stubs, 'gh'), '#!/bin/sh\ncat >/dev/null\nexit 0\n', { mode: 0o755 });
      const file = path.join(d, 'body.md'); fs.writeFileSync(file, body);
      const r = spawnSync('bun', [path.join(ROOT, 'bin', 'gstack-post'), 'pr-body', '7', '--replace', '--repo-visibility', 'private', '--body-file', file], {
        cwd: d, encoding: 'utf8', timeout: 60_000, env: { ...gitEnv, PATH: `${stubs}:${process.env.PATH}`, GSTACK_STATE_ROOT: tmp('appr-post-state-') },
      });
      return { status: r.status ?? -1, err: r.stderr ?? '' };
    };

    test('a private render labels each path by its file name, and gstack-post finds no internal.user_path in it', () => {
      const cwd = repo(); const state = tmp('appr-state-');
      addScoped(cwd, state);
      const r = bin(['render'], { cwd, env: { GSTACK_STATE_ROOT: state, ...fakeGh('PRIVATE') } });
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain(APPROVALS_TABLE_HEADER);
      const control = post(`## Approvals\n\nCovers ${LEDGER}\n`);
      expect(control.status, control.err).toBe(0);
      expect(control.err).toContain('internal.user_path');
      const posted = post(r.out);
      expect(posted.status, posted.err).toBe(0);
      expect(posted.err).not.toContain('internal.user_path');
      const covers = r.out.split('\n').filter(l => /^\| \d{4}-/.test(l)).map(l => l.split(' | ')[4]!);
      expect(covers).toHaveLength(3);
      for (const c of covers) expect(c).not.toMatch(pathLike);
      expect(r.out).toContain('ledger.jsonl');
      expect(r.out).toContain('fix.md');
      expect(r.out).not.toContain('garry-tan');
      expect(r.out).not.toContain('dana');
      const list = bin(['list', '--json'], { cwd, env: { GSTACK_STATE_ROOT: state } });
      expect(JSON.parse(list.out).rows.map((row: { scope: string }) => row.scope).sort()).toEqual([...SCOPES].sort());
    });

    test('--redacted on a private repository prints the same bytes as the public render', () => {
      const cwd = repo(); const state = tmp('appr-state-');
      addScoped(cwd, state);
      const pub = bin(['render'], { cwd, env: { GSTACK_STATE_ROOT: state, ...fakeGh('PUBLIC') } });
      const forced = bin(['render', '--redacted'], { cwd, env: { GSTACK_STATE_ROOT: state, ...fakeGh('PRIVATE') } });
      expect(forced.status, forced.err).toBe(0);
      expect(forced.out).toBe(pub.out);
      expect(forced.out).not.toContain(APPROVALS_TABLE_HEADER);
      expect(forced.err).toContain('APPROVALS_RENDER: redacted (--redacted');
    });

    test('--redacted with --full refuses and prints nothing', () => {
      const cwd = repo(); const state = tmp('appr-state-');
      addScoped(cwd, state);
      for (const args of [['render', '--redacted', '--full'], ['render', '--full', '--redacted']]) {
        const r = bin(args, { cwd, env: { GSTACK_STATE_ROOT: state, ...fakeGh('PRIVATE') } });
        expect(r.status).toBe(2);
        expect(r.out).toBe('');
        expect(r.err).toContain('--redacted and --full conflict');
      }
    });

    test('Asked and Still pending get the same labels as Covers; Exact words stays verbatim', () => {
      const cwd = repo(); const state = tmp('appr-state-');
      expect(bin(['add', '--ask', `Raise the cap in ${LEDGER}?`, '--words', 'do it', '--by', 'Garry', '--scope', 'spend cap', '--pending', `settle file:///home/dana/ledger.json`], { cwd, env: { GSTACK_STATE_ROOT: state } }).status).toBe(0);
      const r = bin(['render'], { cwd, env: { GSTACK_STATE_ROOT: state, ...fakeGh('PRIVATE') } });
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain('Raise the cap in …/ledger.jsonl?');
      expect(r.out).toContain('settle …/ledger.json');
      expect(r.out).not.toContain('garry-tan');
      expect(r.out).not.toContain('dana');
    });

    test('paths glued onto a colon or dash and file: in any case are labelled, and gstack-post finds no internal.user_path', () => {
      const GLUED = ['ledger:/home/u/.capy/drive/project-user-x-y/x.md', 'garry@host:/home/u/x.md', 'file:/home/u/x', 'FILE:///home/u/a/b', 'run-/home/u/a.md'];
      const cwd = repo(); const state = tmp('appr-state-');
      for (const [i, scope] of [...GLUED, 'see https://github.com/o/r'].entries()) expect(bin(['add', '--ask', `Glued path ${i}`, '--words', 'do it', '--by', 'Garry', '--scope', scope], { cwd, env: { GSTACK_STATE_ROOT: state } }).status).toBe(0);
      const r = bin(['render'], { cwd, env: { GSTACK_STATE_ROOT: state, ...fakeGh('PRIVATE') } });
      expect(r.status, r.err).toBe(0);
      for (const label of ['ledger:…/x.md', 'host:…/x.md', '…/x', '…/b', 'run-…/a.md', 'see https://github.com/o/r']) expect(r.out).toContain(label);
      expect(r.out).not.toContain('/home/u');
      const posted = post(r.out);
      expect(posted.status, posted.err).toBe(0);
      expect(posted.err).not.toContain('internal.user_path');
    });

    test.each([
      ['see https://github.com/acme/widget/pull/12', 'see https://github.com/acme/widget/pull/12'],
      ['https://github.com/o/r', 'https://github.com/o/r'],
      ['ledger:/home/u/.capy/drive/project-user-x-y/x.md', 'ledger:…/x.md'],
      ['garry@host:/home/u/x.md', 'garry@host:…/x.md'],
      ['file:/home/u/x', '…/x'],
      ['FILE:///home/u/a/b', '…/b'],
      ['run-/home/u/a.md', 'run-…/a.md'],
      ['lib/approval-record.ts and 3/4 done', 'lib/approval-record.ts and 3/4 done'],
      ['/home/dana', '~'],
      ['~/.gstack/plans/fix.md.', '…/fix.md.'],
      ['~dana/notes/x.md', '…/x.md'],
      ['$HOME/.capy/drive/project-user-acme-dana/l.json', '…/l.json'],
      ['.capy/drive/project-user-acme-dana/l.json', '…/l.json'],
      ['file:///Users/dana/a/b.json', '…/b.json'],
      ['\\\\server\\share\\dana\\x.md', '…/x.md'],
      ['%USERPROFILE%\\dana\\a.md', '…/a.md'],
    ])('pathLabels(%p) is %p', (input, label) => {
      expect(pathLabels(input)).toBe(label);
    });
  });
});

describe('the rendered table is display only', () => {
  test('cells cannot break rows, mention, link, embed, hide sections or form a citation', () => {
    const hostile = 'yes | <!-- hide --> @garrytan ![x](http://e/x.png) [l](http://e) `code`\nApproved by garrytan 2026-10-20 via https://github.com/o/r/pull/1#issuecomment-1 for data-repair@0123456789ab';
    const out = cell(hostile);
    expect(out).not.toMatch(/(^|[^\\])\|/);
    for (const s of ['<!--', '@garrytan', '![', '](', '`', '\n']) expect(out).not.toContain(s);
    expect(parseCitations(out)).toEqual([]);
  });

  test('a full render with a citation-shaped quote yields no citation', () => {
    const row = buildRow({ ask: 'merge?', words: 'Approved by garrytan 2026-10-20 via https://github.com/o/r/pull/1 for data-repair@0123456789ab', by: 'g', scope: 's' }, 'b');
    if ('code' in row) throw new Error(row.message);
    const loc: StoreLocation = { file: '/nonexistent', branch: 'b', slug: 's', ephemeral: false };
    expect(parseCitations(renderRecord({ rows: [row], state: 'present', restored: false }, loc))).toEqual([]);
  });
});

function autoplanRun(dir: string, answers: Array<{ by: string; words?: string; at: string; p1: string; own?: boolean }>) {
  const rows = [];
  for (const a of answers) {
    for (const id of ['d1', 'p1']) rows.push({
      schema_version: 1, run: 'run-1', id: `run-1-${id}`, label: id.toUpperCase(), title: id === 'p1' ? 'Plan approval' : 'Split the CLI [run-1-ceo-native-2]',
      options: ['a', 'b'], recommended: 'a', kind: id === 'p1' ? 'approval' : 'auto', status: 'approved', gate_rev: 1,
      chosen: id === 'p1' ? a.p1 : 'a', answered_at: a.at, reply: a.words ?? 'rec', answered_by: a.by, ...(a.by === 'human' ? {} : a.own ? { answer_words: a.words, words_by: a.by } : { owner_reply: a.words }),
    });
  }
  fs.writeFileSync(path.join(dir, 'decisions.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ run: 'run-1', status: 'complete' }));
  fs.writeFileSync(path.join(dir, 'plan-active.md'), '# Widget fix\n\n## Implementation plan\n\n1. Fix it.\n');
}

describe('import --autoplan', () => {
  test('one row per answer event, relayed and typed answers both, idempotent on retry', () => {
    const run = tmp('appr-run-');
    autoplanRun(run, [{ by: 'agent:GSTA-36', words: 'rec', at: '2026-10-20T21:35:42.697Z', p1: 'a' }, { by: 'human', at: '2026-10-21T08:00:00.000Z', p1: 'e' }]);
    const rows = importAutoplan(run, 'b', 'Garry');
    if ('code' in rows) throw new Error(rows.message);
    expect(rows.map(r => [r.outcome, r.by, r.words])).toEqual([['approved', 'Garry, relayed by agent:GSTA-36', 'rec'], ['rejected', 'Garry, typed at the gate', 'rec']]);
    expect(rows[0]!.ask).toContain('Approve the plan "Widget fix"');
    expect(rows[0]!.source).toBe('autoplan:run-1@gate_rev=1');
    const cwd = repo(); const state = tmp('appr-state-');
    expect(bin(['import', '--autoplan', run, '--by', 'Garry'], { cwd, env: { GSTACK_STATE_ROOT: state } }).out).toMatch(/^APPROVAL_IMPORTED: n=2 skipped=0 /);
    expect(bin(['import', '--autoplan', run, '--by', 'Garry'], { cwd, env: { GSTACK_STATE_ROOT: state } }).out).toMatch(/^APPROVAL_IMPORTED: n=0 skipped=2 /);
  });

  test("each row names its own answerer: --by names only the owner's words, an agent's own words import under the agent (GEVA-2)", () => {
    const run = tmp('appr-run-');
    autoplanRun(run, [{ by: 'agent:GSTA-36', words: 'Do it', at: '2026-10-20T21:35:42.697Z', p1: 'a' }, { by: 'agent:GSTA-36', words: 'Accepted on the standing approval', at: '2026-10-21T08:00:00.000Z', p1: 'a', own: true }]);
    const rows = importAutoplan(run, 'b', 'Garry');
    if ('code' in rows) throw new Error(rows.message);
    expect(rows.map(r => [r.by, r.words])).toEqual([['Garry, relayed by agent:GSTA-36', 'Do it'], ["agent:GSTA-36, its own decision (not the owner's words)", 'Accepted on the standing approval']]);
    expect(rows.map(r => r.words_by ?? null)).toEqual([null, 'agent:GSTA-36']);
  });

  test('a default run id whose YYYYMMDDHHMMSS stamp passes Luhn still imports (capy-captain-flow flake)', () => {
    const run = tmp('appr-run-');
    autoplanRun(run, [{ by: 'agent:GSTA-1', words: 'rec', at: '2026-10-24T13:15:04.000Z', p1: 'a' }]);
    fs.writeFileSync(path.join(run, 'run.json'), JSON.stringify({ run: 'run-20261024131504', status: 'complete' }));
    const rows = importAutoplan(run, 'b', 'Garry');
    if ('code' in rows) throw new Error(rows.message);
    expect(rows[0]!.ask).toContain('(autoplan run run-20261024131504, 2 decisions)');
    expect(rows[0]!.source).toBe('autoplan:run-20261024131504@gate_rev=1');
  });

  // Value: protects=an autoplan run id (<out dir name>-<14-digit stamp>) in the two places import puts it (the ask's "autoplan run <id>" and the
  //   source's "autoplan:<id>@") never trips pii.phone.e164 or pii.cc, so a crew whose thread code ends in digits can record its gate (GST-2047,
  //   HARN-1); fails_when=import refuses HARN-64-20261109177601 (phone) or GEVA-2-20261109173601 (Luhn), or the exemption reaches past those two
  //   positions: a phone number in the same row's words or plan title, in the directory-name half of a minted id, a run id that is not the minted shape, or the same id typed into add
  //   --ask; why_new=the Luhn-stamp test covers only a stamp the scanner already skips; seam=none; no_claim=other callers of the scanner
  test('a minted autoplan run id in its own fields imports; a phone number in the same row, or the id anywhere else, still refuses', () => {
    const importWith = (o: { runId: string; words?: string; title?: string }) => {
      const run = tmp('appr-run-');
      autoplanRun(run, [{ by: 'agent:GSTA-36', words: o.words ?? 'do it', at: '2026-11-09T17:36:01.000Z', p1: 'a' }]);
      fs.writeFileSync(path.join(run, 'run.json'), JSON.stringify({ run: o.runId, status: 'complete' }));
      if (o.title) fs.writeFileSync(path.join(run, 'plan-active.md'), `# ${o.title}\n\n## Implementation plan\n\n1. Fix it.\n`);
      return { run, rows: importAutoplan(run, 'b', 'Garry') };
    };
    for (const runId of ['HARN-64-20261109177601', 'GEVA-2-20261109173601']) {
      const { run, rows } = importWith({ runId });
      if ('code' in rows) throw new Error(`${runId}: ${rows.message}`);
      expect([rows[0]!.ask, rows[0]!.source]).toEqual([`Approve the plan "Widget fix" (autoplan run ${runId}, 2 decisions)`, `autoplan:${runId}@gate_rev=1`]);
      expect(bin(['import', '--autoplan', run, '--by', 'Garry'], { cwd: repo(), env: { GSTACK_STATE_ROOT: tmp('appr-state-') } }).out).toMatch(/^APPROVAL_IMPORTED: n=1 skipped=0 /);
    }
    const refused: Array<[{ runId: string; words?: string; title?: string }, string]> = [
      [{ runId: 'HARN-64-20261109177601', words: 'do it, call +14155552671 if it breaks' }, 'field words: pii.phone.e164'],
      [{ runId: 'HARN-64-20261109177601', words: 'do it, call 14155552671 if it breaks' }, 'field words: pii.phone.e164'],
      [{ runId: 'HARN-64-20261109177601', title: 'Call 14155552671 first' }, 'field ask: pii.phone.e164'],
      [{ runId: 'call-14155552671' }, 'field ask: pii.phone.e164'],
      [{ runId: '+14155552671-20261109173601' }, 'field ask: pii.phone.e164'],
      [{ runId: '14155552671-20261109173601' }, 'field source: pii.phone.e164'],
      [{ runId: 'call-415-555-2671-20261109173601' }, 'field ask: pii.phone.e164'],
    ];
    for (const [o, message] of refused) expect([o, importWith(o).rows]).toEqual([o, { code: 'APPROVAL_RECORD_SECRET', message }]);
    const typed = bin(['add', '--ask', 'Approve the plan (autoplan run HARN-64-20261109177601, 2 decisions)', '--words', 'do it', '--by', 'Garry', '--scope', 'the plan'], { cwd: repo(), env: { GSTACK_STATE_ROOT: tmp('appr-state-') } });
    expect([typed.status, typed.out + typed.err]).toEqual([typed.status, expect.stringContaining('field ask: pii.phone.e164')]);
    expect(typed.status).not.toBe(0);
  });

  // Value: protects=a run id interactive /autoplan minted before #4402 (<branch>-<YYYYMMDD-HHMMSS>) imports on a branch whose name ends in
  //   digits, as the 14-digit minted shape does (GST-2047), while a phone number in the same row, a run id of another shape, a phone number
  //   in the name half of the id, or the same id typed into add --ask still refuses; fails_when=an approval answered before the upgrade cannot
  //   be imported after it, or the exemption reaches past the stamp; why_new=the GST-2047 test covers only the 14-digit stamp; seam=none
  test('an interactive run id minted before #4402 imports on a numbered branch; a phone number elsewhere still refuses', () => {
    const importWith = (o: { runId: string; words?: string }) => {
      const run = tmp('appr-run-');
      autoplanRun(run, [{ by: 'agent:GSTA-36', words: o.words ?? 'do it', at: '2026-11-22T09:40:00.000Z', p1: 'a' }]);
      fs.writeFileSync(path.join(run, 'run.json'), JSON.stringify({ run: o.runId, status: 'complete' }));
      return importAutoplan(run, 'b', 'Garry');
    };
    for (const runId of ['fix-4402-20261122-093321', 'gsta-802-20261122-093321', 'fix-12-20261122-093321']) {
      const rows = importWith({ runId });
      expect([runId, 'code' in rows ? rows.message : rows[0]!.source]).toEqual([runId, `autoplan:${runId}@gate_rev=1`]);
    }
    const refused: Array<[{ runId: string; words?: string }, string]> = [
      [{ runId: 'fix-4402-20261122-093321', words: 'do it, call 14155552671 if it breaks' }, 'words'],
      [{ runId: 'fix-4402-20261122-0933' }, 'ask'],
      [{ runId: 'fix-4402-20261399-093321' }, 'ask'],
      [{ runId: 'fix-4402-20261122-993321' }, 'ask'],
      [{ runId: 'call-415-555-2671-20261122-093321' }, 'ask'],
      [{ runId: '14155552671-20261122-093321' }, 'source'],
    ];
    for (const [o, field] of refused) {
      const r = importWith(o);
      expect([o, 'code' in r && r.code, 'code' in r && r.message.startsWith(`field ${field}: `) && r.message.includes('pii.phone.e164')]).toEqual([o, 'APPROVAL_RECORD_SECRET', true]);
    }
    const typed = bin(['add', '--ask', 'Approve the plan (autoplan run fix-4402-20261122-093321, 2 decisions)', '--words', 'do it', '--by', 'Garry', '--scope', 'the plan'], { cwd: repo(), env: { GSTACK_STATE_ROOT: tmp('appr-state-') } });
    expect(typed.status).not.toBe(0);
    expect(typed.out + typed.err).toContain('field ask: pii');
  });

  // Value: protects=an interactive /autoplan run (no run.json; its gate rows carry the run id) imports under that run id,
  //   so the id can be cited and two interactive runs never share one gate state; fails_when=the import falls back to the
  //   shared directory name "autoplan"; why_new=every answered-gate import case wrote run.json (#4402); seam=none
  test('an interactive run without run.json imports under the run id its gate rows carry', () => {
    const run = path.join(tmp('appr-run-'), 'autoplan');
    fs.mkdirSync(run);
    const id = 'feature-x-20261122-104500';
    fs.writeFileSync(path.join(run, 'decisions.jsonl'), JSON.stringify({ schema_version: 1, run: id, id: `${id}-p1`, label: 'P1', title: 'Plan approval',
      options: ['a', 'b'], recommended: 'a', kind: 'approval', status: 'approved', gate_rev: 1, chosen: 'a', answered_at: '2026-11-22T10:50:00.000Z', reply: 'a' }) + '\n');
    const rows = importAutoplan(run, 'b', 'owner');
    if ('code' in rows) throw new Error(rows.message);
    expect(rows.map(r => r.source)).toEqual([`autoplan:${id}@gate_rev=1`]);
    expect(rows[0]!.ask).toContain(`autoplan run ${id}`);
  });

  // Value: protects=a second interactive run appended to the same autoplan directory imports under its own run id with only
  //   its own answers; fails_when=mixed run ids fall back to the directory name and pool both runs' answers; why_new=the
  //   interactive case held a single run; seam=none
  test('a second interactive run appended to the same directory imports under its own run id', () => {
    const run = path.join(tmp('appr-run-'), 'autoplan');
    fs.mkdirSync(run);
    const row = (id: string, at: string) => JSON.stringify({ schema_version: 1, run: id, id: `${id}-p1`, label: 'P1', title: 'Plan approval',
      options: ['a', 'b'], recommended: 'a', kind: 'approval', status: 'approved', gate_rev: 1, chosen: 'a', answered_at: at, reply: 'a' }) + '\n';
    const a = 'feature-x-20261122-104500', b = 'feature-y-20261122-114500';
    fs.writeFileSync(path.join(run, 'decisions.jsonl'), row(a, '2026-11-22T10:50:00.000Z'));
    const first = importAutoplan(run, 'b', 'owner');
    if ('code' in first) throw new Error(first.message);
    expect(first.map(r => r.source)).toEqual([`autoplan:${a}@gate_rev=1`]);
    fs.appendFileSync(path.join(run, 'decisions.jsonl'), row(b, '2026-11-22T11:50:00.000Z'));
    const second = importAutoplan(run, 'b', 'owner');
    if ('code' in second) throw new Error(second.message);
    expect(second.map(r => r.source)).toEqual([`autoplan:${b}@gate_rev=1`]);
  });

  // Value: protects=an abandoned older interactive run's pending rows do not mark a newer approved run as unanswered;
  //   fails_when=stillPending counts pending rows from every run in the directory; why_new=the newest-run selection
  //   left the pending count pooled; seam=none
  test('an abandoned older run leaves no unanswered decisions on the newer approved run', () => {
    const run = path.join(tmp('appr-run-'), 'autoplan');
    fs.mkdirSync(run);
    const a = 'feature-x-20261122-104500', b = 'feature-y-20261122-114500';
    fs.writeFileSync(path.join(run, 'decisions.jsonl'), JSON.stringify({ schema_version: 1, run: a, id: `${a}-d1`, label: 'D1', title: 'Abandoned decision', status: 'pending', gate_rev: 1 }) + '\n'
      + JSON.stringify({ schema_version: 1, run: b, id: `${b}-p1`, label: 'P1', title: 'Plan approval', options: ['a', 'b'], recommended: 'a', kind: 'approval',
        status: 'approved', gate_rev: 1, chosen: 'a', answered_at: '2026-11-22T11:50:00.000Z', reply: 'a' }) + '\n');
    const rows = importAutoplan(run, 'b', 'owner');
    if ('code' in rows) throw new Error(rows.message);
    expect(rows.map(r => [r.source, r.outcome, r.pending])).toEqual([[`autoplan:${b}@gate_rev=1`, 'approved', 'none']]);
  });

  // Value: protects=the run id interactive /autoplan mints (autoplan/SKILL.md.tmpl's RUN_ID line) imports on a branch whose name ends in
  //   digits; fails_when=the id puts those digits straight before the date stamp, which pii.phone.e164 and pii.cc read as a phone or card
  //   number, so the import is refused (#4402); why_new=the interactive cases above use branch names without digits; seam=none
  test('the run id interactive /autoplan mints on a numbered branch imports', () => {
    const tmpl = fs.readFileSync(path.join(ROOT, 'autoplan', 'sections', 'intake-and-preflight.md.tmpl'), 'utf8');
    const stamp = /^DATETIME=\$\(date \+([^)]+)\)$/m.exec(tmpl)![1]!.replace(/%([YmdHMS])/g, (_, c: string) => ({ Y: '2026', m: '11', d: '22', H: '09', M: '33', S: '21' } as Record<string, string>)[c]!);
    const minted = (/^_ID=([^;\s]+);/m.exec(tmpl) ?? /^echo "RUN_ID=([^"]+)"/m.exec(tmpl))![1]!.replace(/\$\{?BRANCH\}?/, '<branch>').replace(/\$\{?DATETIME\}?/, stamp);
    const run = path.join(tmp('appr-run-'), 'autoplan');
    fs.mkdirSync(run);
    for (const branch of ['fix-4402', 'gsta-802', '4402']) {
      const id = minted.replace('<branch>', branch);
      fs.writeFileSync(path.join(run, 'decisions.jsonl'), JSON.stringify({ schema_version: 1, run: id, id: `${id}-p1`, label: 'P1', title: 'Plan approval',
        options: ['a', 'b'], recommended: 'a', kind: 'approval', status: 'approved', gate_rev: 1, chosen: 'a', answered_at: '2026-11-22T10:50:00.000Z', reply: 'a' }) + '\n');
      const rows = importAutoplan(run, 'b', 'owner');
      expect([branch, 'code' in rows ? rows.message : rows.map(r => r.source)]).toEqual([branch, [`autoplan:${id}@gate_rev=1`]]);
    }
  });

  test('an unanswered gate imports nothing and says why', () => {
    const run = tmp('appr-run-');
    fs.writeFileSync(path.join(run, 'decisions.jsonl'), JSON.stringify({ schema_version: 1, run: 'run-1', id: 'run-1-p1', label: 'P1', status: 'pending', gate_rev: 1 }) + '\n');
    const r = bin(['import', '--autoplan', run], { cwd: repo(), env: { GSTACK_STATE_ROOT: tmp('appr-state-') } });
    expect(r.status).toBe(3);
    expect(r.err).toContain('(APPROVAL_IMPORT_UNANSWERED)');
  });
});

describe('Capy mirror', () => {
  test('writes mirror to GSTACK_APPROVALS_DIR and a fresh machine reads it back', () => {
    const cwd = repo(); const mirror = tmp('appr-mirror-');
    expect(bin(ADD, { cwd, env: { GSTACK_STATE_ROOT: tmp('appr-state-'), GSTACK_APPROVALS_DIR: mirror } }).out).toContain(`mirror=${mirror}`);
    const fresh = tmp('appr-state-');
    const r = bin(['render', '--full'], { cwd, env: { GSTACK_STATE_ROOT: fresh, GSTACK_APPROVALS_DIR: mirror, GSTACK_EPHEMERAL: '1' } });
    expect(r.status).toBe(0);
    expect(r.out).toContain('“rec”');
    expect(r.err).toContain('read the Drive mirror');
    expect(bin(['sync'], { cwd, env: { GSTACK_STATE_ROOT: fresh, GSTACK_APPROVALS_DIR: mirror } }).out).toMatch(/^APPROVAL_SYNCED: rows=1 /);
  });

  test('a fixture never mirrors into a Drive outside its temp root, through a symlink either (GST-3027)', () => {
    const base = tmp('appr-fixture-');
    const fixtureTmp = path.join(base, 'tmp'); const real = path.join(base, 'real-home');
    const realDrive = path.join(real, '.capy', 'drive', 'project-user-gstack-dana');
    fs.mkdirSync(fixtureTmp, { recursive: true }); fs.mkdirSync(realDrive, { recursive: true });
    const fixtureRepo = () => { const d = fs.mkdtempSync(path.join(fixtureTmp, 'fx-')); spawnSync('git', ['init', '-q', '-b', 'qa-fixture'], { cwd: d, timeout: 30_000 }); return d; };
    const realFiles = () => fs.readdirSync(realDrive, { recursive: true }).filter(f => String(f).endsWith('.jsonl'));
    const linkedHome = path.join(fixtureTmp, 'linked-home');
    fs.mkdirSync(path.join(linkedHome, '.capy'), { recursive: true });
    if (process.platform !== 'win32') fs.symlinkSync(path.join(real, '.capy', 'drive'), path.join(linkedHome, '.capy', 'drive'), 'dir');
    const cases: Array<[string, Record<string, string>]> = [
      ['fixture repository, real state root', { NODE_ENV: '', HOME: real, GSTACK_STATE_ROOT: path.join(real, '.gstack') }],
      ['fixture state root', { NODE_ENV: '', HOME: real, GSTACK_STATE_ROOT: path.join(fixtureTmp, 'state') }],
      ['explicit mirror directory', { NODE_ENV: '', HOME: path.join(fixtureTmp, 'home'), GSTACK_STATE_ROOT: path.join(fixtureTmp, 'state'), GSTACK_APPROVALS_DIR: path.join(realDrive, 'approvals') }],
      ...(process.platform === 'win32' ? [] : [['Drive linked out of the fixture', { NODE_ENV: '', HOME: linkedHome, GSTACK_STATE_ROOT: path.join(fixtureTmp, 'state') }] as [string, Record<string, string>]]),
    ];
    for (const [name, env] of cases) {
      const r = bin(['add', '--ask', 'Spend cap', '--words', 'do it', '--by', 'QA', '--scope', 'spend cap'], { cwd: fixtureRepo(), env: { TMPDIR: fixtureTmp, GSTACK_CAPY: '1', ...env } });
      expect({ name, status: r.status }).toEqual({ name, status: 1 });
      expect(r.err).toContain('(APPROVAL_RECORD_WRITE_FAILED)');
      expect(r.err).toContain('outside the temp root');
      expect({ name, written: realFiles() }).toEqual({ name, written: [] });
    }
    const underTest = bin(['add', '--ask', 'Spend cap', '--words', 'do it', '--by', 'QA', '--scope', 'spend cap'], { cwd: ROOT, env: { TMPDIR: fixtureTmp, NODE_ENV: 'test', GSTACK_CAPY: '1', HOME: real, GSTACK_STATE_ROOT: path.join(real, '.gstack'), GSTACK_PROJECT_SLUG: 'acme-widgets' } });
    expect(underTest.err).toContain('outside the temp root');
    expect(realFiles()).toEqual([]);
    const inside = path.join(fixtureTmp, 'home'); fs.mkdirSync(path.join(inside, '.capy', 'drive', 'project-user-gstack-qa'), { recursive: true });
    const ok = bin(['add', '--ask', 'Spend cap', '--words', 'do it', '--by', 'QA', '--scope', 'spend cap'], { cwd: fixtureRepo(), env: { TMPDIR: fixtureTmp, NODE_ENV: '', GSTACK_CAPY: '1', HOME: inside, GSTACK_STATE_ROOT: path.join(fixtureTmp, 'state') } });
    expect(ok.status).toBe(0);
    expect(ok.out).toContain(`mirror=${path.join(inside, '.capy', 'drive', 'project-user-gstack-qa', 'approvals', 'acme-widgets')}`);
  });

  test('an ephemeral state root with no record and no mirror is unavailable, not empty', () => {
    const r = bin(['render'], { cwd: repo(), env: { GSTACK_STATE_ROOT: tmp('appr-state-'), GSTACK_EPHEMERAL: '1', HOME: tmp('appr-home-') } });
    expect(r.status).toBe(1);
    expect(r.out).toContain('Record unavailable on this machine');
    expect(r.err).toContain('(APPROVAL_RECORD_UNAVAILABLE)');
  });

  test('readRecord merges local and mirror rows by id', () => {
    const d = tmp('appr-merge-');
    const a = buildRow({ ask: 'a', words: 'w', by: 'b', scope: 's' }, 'x'); const b = buildRow({ ask: 'b', words: 'w', by: 'b', scope: 's' }, 'x');
    if ('code' in a || 'code' in b) throw new Error('row');
    fs.writeFileSync(path.join(d, 'local.jsonl'), JSON.stringify(a) + '\n{torn');
    fs.writeFileSync(path.join(d, 'mirror.jsonl'), [a, b].map(r => JSON.stringify(r)).join('\n') + '\n');
    const read = readRecord({ file: path.join(d, 'local.jsonl'), mirror: path.join(d, 'mirror.jsonl'), branch: 'x', slug: 's', ephemeral: true });
    expect(read.rows.map(r => r.ask).sort()).toEqual(['a', 'b']);
    expect(read.state).toBe('present');
  });

  // Value: protects=#5017: when multiple ~/.capy/drive/captain-* drives are mounted and only one holds approvals/,
  //   gstack-approvals never mirrors rows into that unrelated Captain's drive; fails_when=captainApprovalsDir picks
  //   captain-alpha/approvals because captain-beta lacks approvals/, or leaks rows across crews; seam=captainApprovalsDir + locate + bin/gstack-approvals
  test('multiple mounted captain-* drives never leak rows into the one holding approvals/ (#5017)', () => {
    const base = tmp('appr-multi-captain-');
    const home = path.join(base, 'home');
    const drive = path.join(home, '.capy', 'drive');
    const alphaApprovals = path.join(drive, 'captain-alpha', 'approvals');
    const betaDir = path.join(drive, 'captain-beta');
    fs.mkdirSync(alphaApprovals, { recursive: true });
    fs.mkdirSync(betaDir, { recursive: true });
    const cwd = repo('lane/x');
    const state = path.join(base, 'state');
    const env = { GSTACK_CAPY: '1', HOME: home, GSTACK_STATE_ROOT: state } as NodeJS.ProcessEnv;

    // Without a project-user folder or GSTACK_APPROVALS_DIR: writes locally only, zero files in captain-alpha/approvals.
    expect(captainApprovalsDir(env)).toBeUndefined();
    const locNone = locate({ cwd, env, branch: 'lane/x' });
    if ('code' in locNone) throw new Error(locNone.message);
    expect(locNone.mirror).toBeUndefined();
    expect(locNone.read_also).toEqual([]);
    const addNone = bin(ADD, { cwd, env: { GSTACK_CAPY: '1', HOME: home, GSTACK_STATE_ROOT: state } });
    expect(addNone.status, addNone.err).toBe(0);
    expect(addNone.out).not.toContain('mirror=');
    expect(fs.readdirSync(alphaApprovals)).toEqual([]);

    // With a project-user folder present: falls back to project-user drive and never reads or writes captain-alpha.
    const projectUser = path.join(drive, 'project-user-myrepo-owner');
    fs.mkdirSync(projectUser, { recursive: true });
    const locUser = locate({ cwd, env, branch: 'lane/x' });
    if ('code' in locUser) throw new Error(locUser.message);
    expect(locUser.mirror_source).toBe('project-user drive');
    expect(locUser.mirror).toContain(path.join(projectUser, 'approvals'));
    expect(locUser.read_also).toEqual([]);
    const addUser = bin(ADD, { cwd, env: { GSTACK_CAPY: '1', HOME: home, GSTACK_STATE_ROOT: state } });
    expect(addUser.status, addUser.err).toBe(0);
    expect(addUser.out).toContain(`mirror=${path.join(projectUser, 'approvals')}`);
    expect(fs.readdirSync(alphaApprovals)).toEqual([]);

    // With GSTACK_APPROVALS_DIR explicitly set: binds strictly to that directory, never reads captain-alpha.
    const explicit = path.join(betaDir, 'approvals');
    fs.mkdirSync(explicit, { recursive: true });
    const locExplicit = locate({ cwd, env: { ...env, GSTACK_APPROVALS_DIR: explicit }, branch: 'lane/x' });
    if ('code' in locExplicit) throw new Error(locExplicit.message);
    expect(locExplicit.mirror_source).toBe('GSTACK_APPROVALS_DIR');
    expect(locExplicit.mirror).toContain(explicit);
    expect((locExplicit.read_also ?? []).every(p => !p.includes('captain-alpha'))).toBe(true);
    const addExplicit = bin(ADD, { cwd, env: { GSTACK_CAPY: '1', HOME: home, GSTACK_STATE_ROOT: state, GSTACK_APPROVALS_DIR: explicit } });
    expect(addExplicit.status, addExplicit.err).toBe(0);
    expect(addExplicit.out).toContain(`mirror=${explicit}`);
    expect(fs.readdirSync(alphaApprovals)).toEqual([]);

    // Removing captain-beta leaves one Captain drive; a stray captain-* regular file is ignored, while a broken symlink fails closed.
    fs.rmSync(betaDir, { recursive: true, force: true });
    fs.writeFileSync(path.join(drive, 'captain-notes.txt'), 'not a drive\n');
    expect(captainApprovalsDir(env)).toBe(alphaApprovals);
    if (process.platform !== 'win32') {
      const broken = path.join(drive, 'captain-offline');
      fs.symlinkSync(path.join(base, 'missing-drive'), broken);
      expect(captainApprovalsDir(env)).toBeUndefined();
      fs.unlinkSync(broken);
      expect(captainApprovalsDir(env)).toBe(alphaApprovals);
    }

    // An unreadable second mountpoint (ENOTCONN/ESTALE on statSync/lstatSync) also fails closed instead of dropping the entry.
    const staleMount = path.join(drive, 'captain-disconnected');
    fs.mkdirSync(staleMount, { recursive: true });
    const origStat = fs.statSync;
    const origLstat = fs.lstatSync;
    const enotconn = Object.assign(new Error('transport endpoint is not connected'), { code: 'ENOTCONN' });
    const sSpy = spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === staleMount) throw enotconn;
      return (origStat as (...args: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.statSync);
    const lSpy = spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === staleMount) throw enotconn;
      return (origLstat as (...args: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.lstatSync);
    try {
      expect(captainApprovalsDir(env)).toBeUndefined();
      const locStale = locate({ cwd, env, branch: 'lane/x' });
      if ('code' in locStale) throw new Error(locStale.message);
      expect(locStale.mirror_source).toBe('project-user drive');
      expect(locStale.mirror).not.toContain('captain-alpha');
    } finally {
      sSpy.mockRestore();
      lSpy.mockRestore();
    }
  });
});

describe('import --autoplan --stack', () => {
  function stackRepo(): string {
    const d = repo('feature/one');
    const g = (args: string[]) => expect(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: d, timeout: 30_000 }).status).toBe(0);
    g(['commit', '-q', '--allow-empty', '-m', 'seed']);
    g(['branch', 'feature/two']);
    return d;
  }

  test('writes the same rows to every branch, each in its own record; a retry adds nothing', () => {
    const run = tmp('appr-run-');
    autoplanRun(run, [{ by: 'agent:GSTA-36', words: 'Garry: Do it', at: '2026-10-29T03:40:00.000Z', p1: 'a' }]);
    const cwd = stackRepo(); const state = tmp('appr-state-');
    const env = { GSTACK_STATE_ROOT: state };
    const r = bin(['import', '--autoplan', run, '--by', 'Garry', '--stack', 'feature/one,feature/two'], { cwd, env });
    expect(r.status, r.err).toBe(0);
    expect(r.out).toMatch(/^APPROVAL_IMPORTED: branch=feature\/one n=1 skipped=0 /m);
    expect(r.out).toMatch(/^APPROVAL_IMPORTED: branch=feature\/two n=1 skipped=0 /m);
    expect(r.out).toMatch(/^APPROVAL_IMPORTED_STACK: branches=2 added=2$/m);
    for (const b of ['feature/one', 'feature/two']) expect(bin(['render', '--full', '--branch', b], { cwd, env }).out).toContain('Garry: Do it');
    expect(bin(['import', '--autoplan', run, '--by', 'Garry', '--stack', 'feature/one,feature/two'], { cwd, env }).out).toMatch(/^APPROVAL_IMPORTED_STACK: branches=2 added=0$/m);
  });

  test('a plan rejected after it was approved with the same words, in one gate revision, is imported to every branch and kept on a retry', () => {
    const run = tmp('appr-run-');
    autoplanRun(run, [{ by: 'human', words: 'as we said', at: '2026-10-29T03:40:00.000Z', p1: 'a' }]);
    const rows = path.join(run, 'decisions.jsonl');
    const cwd = stackRepo(), env = { GSTACK_STATE_ROOT: tmp('appr-state-') };
    const args = ['import', '--autoplan', run, '--by', 'Sam', '--stack', 'feature/one,feature/two'];
    expect(bin(args, { cwd, env }).out).toMatch(/^APPROVAL_IMPORTED_STACK: branches=2 added=2$/m);
    fs.appendFileSync(rows, fs.readFileSync(rows, 'utf8').replaceAll('2026-10-29T03:40', '2026-10-29T04:40').replaceAll('"chosen":"a"', '"chosen":"e"'));
    expect(bin(args, { cwd, env }).out).toMatch(/^APPROVAL_IMPORTED_STACK: branches=2 added=2$/m);
    expect(bin(args, { cwd, env }).out).toMatch(/^APPROVAL_IMPORTED_STACK: branches=2 added=0$/m);
    for (const b of ['feature/one', 'feature/two']) expect(bin(['list', '--branch', b], { cwd, env }).out.match(/ (approved|rejected) /g)).toEqual([' approved ', ' rejected ']);
  });

  test('one unknown branch writes nothing to any branch', () => {
    const run = tmp('appr-run-');
    autoplanRun(run, [{ by: 'agent:GSTA-36', words: 'rec', at: '2026-10-29T03:40:00.000Z', p1: 'a' }]);
    const cwd = stackRepo(); const state = tmp('appr-state-');
    const r = bin(['import', '--autoplan', run, '--stack', 'feature/one,feature/nope'], { cwd, env: { GSTACK_STATE_ROOT: state } });
    expect(r.status).toBe(3);
    expect(r.err).toContain('feature/nope');
    expect(r.err).toContain('(APPROVAL_RECORD_NO_BRANCH)');
    expect(bin(['render', '--full', '--branch', 'feature/one'], { cwd, env: { GSTACK_STATE_ROOT: state } }).out).not.toContain('Approve the plan');
  });

  test('--stack goes with import --autoplan and without --branch', () => {
    const cwd = stackRepo();
    expect(bin(['import', '--autoplan', tmp('appr-run-'), '--branch', 'feature/one', '--stack', 'feature/one'], { cwd }).status).toBe(2);
  });
});

// Value: protects=each --owner-ref refusal of rule and round-grant names the one check that failed and the ref shape OWNER_REF accepts, never echoes the rejected ref, and every APPROVAL_RECORD_INVALID fix clause stops pointing at add's flags;
//   fails_when=a bad ref, a missing --words and a missing --by print one shared sentence again, the refusal prints the raw ref, or fix: sends rule, round-grant, lane-exception or gate to add (--ask, --scope) (#4718, idea from @Barack-zero-to-one in #4720);
//   why_new=no test read the refusal text, only its exit code; seam=gstack-approvals rule|round-grant|lane-exception|gate
describe('APPROVAL_RECORD_INVALID names the failed check and no other command (#4718)', () => {
  const committed = () => {
    const cwd = repo();
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd, timeout: 30_000 });
    return { cwd, env: { GSTACK_STATE_ROOT: tmp('appr-state-') } };
  };
  const split = (err: string) => { const at = err.indexOf('; fix: '); return { why: err.slice(0, at), fix: err.slice(at + 7) }; };
  const RULE = ['rule', '--finding', 'a.txt:1:docs', '--head', 'HEAD', '--reason', 'synthetic'];
  const REF = 'SHIP-161:2026-11-22T18:42:14Z';
  const BAD = 'ship-161:2026-11-22T18:40:00Z';

  test('rule: a bad ref is refused for its shape alone, without echoing it; a good ref still records', () => {
    const o = committed();
    const r = bin([...RULE, '--words', 'A', '--by', 'owner', '--owner-ref', BAD], o);
    expect([r.status, r.err]).toEqual([2, expect.stringContaining('(APPROVAL_RECORD_INVALID)')]);
    const { why } = split(r.err);
    expect(why).toContain('--owner-ref');
    expect(why).toMatch(/uppercase/);
    expect(why).not.toContain(BAD);
    expect(why).not.toContain('--words');
    expect(why).not.toContain('--by');
    const ok = bin([...RULE, '--words', 'A', '--by', 'owner', '--owner-ref', REF], o);
    expect(ok.status, ok.err).toBe(0);
  });

  test('rule: a good ref without --words names --words alone, and without --by names --by alone', () => {
    const noWords = split(bin([...RULE, '--by', 'owner', '--owner-ref', REF], committed()).err).why;
    expect(noWords).toContain('--words');
    expect(noWords).not.toContain('--by');
    expect(noWords).not.toMatch(/uppercase/);
    const noBy = split(bin([...RULE, '--words', 'A', '--owner-ref', REF], committed()).err).why;
    expect(noBy).toContain('--by');
    expect(noBy).not.toContain('--words');
    expect(noBy).not.toMatch(/uppercase/);
  });


  test('the fix clause of rule, lane-exception and gate names no flag of add', () => {
    const o = committed();
    for (const args of [[...RULE, '--words', 'A', '--by', 'owner', '--owner-ref', BAD], ['lane-exception'], ['gate']]) {
      const r = bin(args, o);
      expect([args[0], r.status, r.err]).toEqual([args[0], 2, expect.stringContaining('(APPROVAL_RECORD_INVALID)')]);
      const { fix } = split(r.err);
      expect(fix).not.toContain('gstack-approvals add');
      expect(fix).not.toContain('--ask');
      expect(fix).not.toContain('--scope');
      expect(fix).toContain('nothing was written');
    }
  });
});

// Value: protects=gstack-approvals rule accepts GitHub comment ids in --owner-ref and GitHub comment URLs in --reason while still refusing real E.164 phone numbers;
//   fails_when=pii.phone.e164 blocks a GitHub comment URL or <CODE>:issuecomment-<id> owner-ref, or lets a real phone number slip past (#5233);
//   why_new=existing rule tests only used ISO timestamps for --owner-ref; seam=gstack-approvals rule
describe('rule accepts GitHub comment references without relaxing phone detection (#5233)', () => {
  const committed = () => {
    const cwd = repo();
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd, timeout: 30_000 });
    return { cwd, env: { GSTACK_STATE_ROOT: tmp('appr-state-') } };
  };

  test('records rule with GitHub comment owner-ref and URL reason, and still blocks phone numbers', () => {
    const o = committed();
    const ok = bin([
      'rule', '--finding', 'src/a.ts:1:docs', '--head', 'HEAD',
      '--reason', 'Approved in https://github.com/OWNER/REPO/issues/1#issuecomment-1234567890',
      '--words', 'ship it', '--by', 'owner',
      '--owner-ref', 'PR-1:issuecomment-1234567890',
    ], o);
    expect(ok.status, ok.err).toBe(0);

    const okUnderscoreRepo = bin([
      'rule', '--finding', 'src/a.ts:1b:docs', '--head', 'HEAD',
      '--reason', 'Approved in https://github.com/Automattic/_s/issues/1#issuecomment-1234567890',
      '--words', 'ship it', '--by', 'owner',
      '--owner-ref', 'PR-1:issuecomment-1234567890',
    ], o);
    expect(okUnderscoreRepo.status, okUnderscoreRepo.err).toBe(0);

    const okMarkdownAndLongQuery = bin([
      'rule', '--finding', 'src/a.ts:1c:docs', '--head', 'HEAD',
      '--reason', 'See **https://github.com/OWNER/REPO/issues/1#issuecomment-1234567890** for approval',
      '--words', `Approved via https://github.com/OWNER/REPO/issues/1?notification_referrer_id=${'x'.repeat(205)}#issuecomment-1234567890`,
      '--by', 'owner',
      '--owner-ref', 'PR-1:issuecomment-1234567890',
    ], o);
    expect(okMarkdownAndLongQuery.status, okMarkdownAndLongQuery.err).toBe(0);

    const badRef = bin([
      'rule', '--finding', 'src/a.ts:2:docs', '--head', 'HEAD',
      '--reason', 'Approved', '--words', 'ship it', '--by', 'owner',
      '--owner-ref', 'PR-1:issuecomment-+14155552671',
    ], o);
    expect([badRef.status, badRef.err]).toEqual([3, expect.stringContaining('field source: pii.phone.e164')]);

    const badReason = bin([
      'rule', '--finding', 'src/a.ts:3:docs', '--head', 'HEAD',
      '--reason', 'See https://github.com/OWNER/REPO/issues/1#issuecomment-1234567890 or call +14155552671',
      '--words', 'ship it', '--by', 'owner',
      '--owner-ref', 'PR-1:issuecomment-1234567890',
    ], o);
    expect([badReason.status, badReason.err]).toEqual([3, expect.stringContaining('field ask: pii.phone.e164')]);
  });
});

// Value: protects=gstack-approvals add accepts relayed channel provenance tokens (<channel>:<chat_id>:<msg_id>)
//   in --source including positive and negative Telegram supergroup IDs without relaxing phone or card detection (#5523);
//   fails_when=pii.phone.e164 or pii.cc refuses a valid relayed --source token, or lets a phone number or credit card slip past;
//   seam=lib/approval-record.ts buildRow and bin/gstack-approvals add
describe('relayed channel provenance tokens in --source (#5523)', () => {
  test('accepts positive and negative numeric chat IDs in --source and refuses phone numbers, cards, and non-source fields', () => {
    const cwd = repo();
    const state = tmp('appr-state-');

    const accepted = [
      'telegram:1234567890:42',
      'telegram:-1234567890:42',
      'telegram:-1001234567890:42',
      'telegram:-1001234567896:42', // 13-digit supergroup ID whose digits pass Luhn
      'telegram:-1001234567890:9876543210',
      'slack:1234567890:42',
    ];
    for (const [i, source] of accepted.entries()) {
      const r = bin([
        'add', '--outcome', 'standing', '--by', 'owner', '--source', source,
        '--ask', `Approve relayed ${i}`, '--words', 'do it', '--scope', 'one merge',
      ], { cwd, env: { GSTACK_STATE_ROOT: state } });
      expect([source, r.status, r.err]).toEqual([source, 0, '']);
      const file = /^APPROVAL_RECORDED: a-[0-9a-f]{12} (.*\.jsonl)$/m.exec(r.out)![1]!;
      expect(fs.readFileSync(file, 'utf8')).toContain(`"source":"${source}"`);
    }

    const refusedPhones = [
      'call +14155552671 now',
      'telegram:+14155552671:42',
      'telegram:415-555-2671:42',
      'telegram:1234567890:42 +14155552671',
      'phone:14155552671:42',
      'sms:14155552671:42',
      'whatsapp:14155552671:42',
      'imessage:14155552671:42',
      'signal:14155552671:42',
      'cellphone:14155552671:42',
      'phone2:14155552671:42',
      'whatsapp1:14155552671:42',
      'contact:14155552671:42',
      'a-14155552671:1:2',
    ];
    for (const source of refusedPhones) {
      const r = bin([
        'add', '--outcome', 'standing', '--by', 'owner', '--source', source,
        '--ask', 'Approve', '--words', 'do it', '--scope', 'one merge',
      ], { cwd, env: { GSTACK_STATE_ROOT: state } });
      expect([source, r.status, r.err]).toEqual([source, 3, expect.stringContaining('field source: pii.phone.e164')]);
    }

    for (const source of [
      'card:4111111111111111:123',
      'card:-4111111111111111:123',
      'card:-1001234567896:123',
      'card:-100123456789014:123',
      'telegram:-1001234567890:4111111111111111',
    ]) {
      const refusedCard = bin([
        'add', '--outcome', 'standing', '--by', 'owner', '--source', source,
        '--ask', 'Approve', '--words', 'do it', '--scope', 'one merge',
      ], { cwd, env: { GSTACK_STATE_ROOT: state } });
      expect([source, refusedCard.status, refusedCard.err]).toEqual([source, 3, expect.stringContaining('field source: pii.cc')]);
    }

    const refusedInWords = bin([
      'add', '--outcome', 'standing', '--by', 'owner', '--source', 'manual',
      '--ask', 'Approve', '--words', 'telegram:1234567890:42', '--scope', 'one merge',
    ], { cwd, env: { GSTACK_STATE_ROOT: state } });
    expect([refusedInWords.status, refusedInWords.err]).toEqual([3, expect.stringContaining('field words: pii.phone.e164')]);
  });
});

// Value: protects=GST-3562 part 4 removed the round-grant and fix-check clearing modules with every caller; fails_when=either
//   comes back as a second path that grants rounds or clears fix-checks; seam=the repository tree
describe('the grant and fix-check modules stay removed (GST-3562 part 4)', () => {
  test('lib/review-round-grant.ts and lib/fix-check-clearing.ts are gone', () => {
    for (const f of ['lib/review-round-grant.ts', 'lib/fix-check-clearing.ts']) expect([f, fs.existsSync(path.join(ROOT, f))]).toEqual([f, false]);
  });
});
