/**
 * W2 (field list 2): approval classes. `gstack-approval-classes check` reads
 * the classes only from the committed origin/<base> copy and the migration
 * rule from the base's ship policy; the land check (missingApprovals) keeps
 * the change open unless every declared class with hits has a citation in the
 * description that resolves (a ship-policy maintainer's comment) and binds to
 * the class's current effects, or an explicit `for <class>@<digest>`
 * attestation. Real fixture repositories and a `gh` shim on PATH.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { evaluateApprovals, parseCitations } from '../lib/approval-citations';
import { scopeOf, type ApprovalHit } from '../lib/approval-classes';
import { BASE_POLICY, cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const CLASSES = [
  { name: 'data-repair', description: 'rewrites user data', paths: ['src/commands/repair/**'] },
  { name: 'default-change', patterns: ['DEFAULT_TOKENMAX'], allowed_paths: ['test/**'] },
];
const POLICY = { ...BASE_POLICY, maintainers: ['garrytan'], migrations: { dir: 'db/migrate', id: '^(\\d+)_' } };

function classRepo(classes: unknown[] | null = CLASSES, policy: Record<string, unknown> = POLICY): FixtureRepo {
  const repo = makeFixtureRepo({ prefix: 'approval-classes-', policy });
  repos.push(repo);
  if (classes) {
    fs.writeFileSync(path.join(repo.work, '.gstack', 'approval-classes.json'), JSON.stringify({ classes }, null, 2) + '\n');
    repo.git('add', '-A');
    repo.git('commit', '-qm', 'approval classes');
    repo.git('push', '-q', 'origin', 'main');
  }
  repo.git('checkout', '-q', '-b', 'feature');
  return repo;
}

function commit(repo: FixtureRepo, files: Record<string, string>, message = 'change'): string {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo.work, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo.work, rel), body);
  }
  repo.git('add', '-A');
  repo.git('commit', '-qm', message);
  return repo.git('rev-parse', 'HEAD');
}

const check = (repo: FixtureRepo, args: string[] = []) => runBin(repo, 'gstack-approval-classes', ['check', '--base', 'main', ...args]);
const scopeToken = (out: string, cls: string) => new RegExp(`^APPROVAL_SCOPE: (${cls}@[0-9a-f]{12}) `, 'm').exec(out)?.[1];

/** A `gh api <path>` shim answering from a map of API path → JSON body; anything else fails like an unreachable gh. */
function ghApi(repo: FixtureRepo, responses: Record<string, unknown>): { PATH: string } {
  const dir = path.join(repo.root, 'gh-api-shim');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'responses.json'), JSON.stringify(responses));
  fs.writeFileSync(path.join(dir, 'gh'), [
    '#!/bin/sh',
    `[ "$1" = "api" ] || { echo "gh shim: unsupported $*" >&2; exit 1; }`,
    `node -e "const d=require(process.argv[1]);const r=d[process.argv[2]];if(!r){console.error('HTTP 404: Not Found');process.exit(1)}console.log(JSON.stringify(r))" "${path.join(dir, 'responses.json')}" "$2"`,
    '',
  ].join('\n'), { mode: 0o755 });
  return { PATH: `${dir}:${process.env.PATH ?? ''}` };
}

const LAND = `import { spawnSync } from 'node:child_process';
import { missingApprovals } from ${JSON.stringify(path.join(import.meta.dir, '..', 'lib', 'approval-citations.ts'))};
const git = (...a) => spawnSync('git', a, { encoding: 'utf8' }).stdout.trim();
const gh = a => { const r = spawnSync('gh', a, { encoding: 'utf8' }); return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' }; };
const head = git('rev-parse', 'HEAD');
process.stdout.write(JSON.stringify(missingApprovals({ repoRoot: process.cwd(), base: 'main', head, diffBase: () => git('merge-base', 'origin/main', head), text: process.env.PR_BODY ?? '', gh })));`;

/** What the land check still misses for HEAD with this description: a line per class, or why it can't tell. */
function land(repo: FixtureRepo, body: string, env: Record<string, string> = {}): { missing: string[]; unreadable?: string } {
  const r = spawnSync(process.execPath, [...bunIsolationArgs(), '-e', LAND], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...repo.env, PR_BODY: body, ...env } });
  if (r.status !== 0) throw new Error(r.stderr);
  const got = JSON.parse(r.stdout) as string[] | string;
  return typeof got === 'string' ? { missing: [], unreadable: got } : { missing: got };
}

const REPAIR = { 'src/commands/repair/accepted-takes.ts': 'export function repairAcceptedTakes(preview = true) { return preview; }\n' };
const COMMENT = 'https://github.com/acme/brain/pull/7#issuecomment-101';
const COMMENT_API = 'repos/acme/brain/issues/comments/101';

describe('gstack-approval-classes check', () => {
  test('no committed classes: none, exit 0', () => {
    const repo = classRepo(null);
    commit(repo, REPAIR);
    const r = check(repo);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toMatch(/^APPROVAL_CLASSES: none \(no \.gstack\/approval-classes\.json on the base\) classes=0 report_only=0 source=origin\/main@[0-9a-f]{12}:\.gstack\/approval-classes\.json$/m);
  }, 30_000);

  test('hits by path and literal pattern print class and file:line, one scope token per class, found=<n>; allowed paths are exempt; exit 1', () => {
    const repo = classRepo();
    commit(repo, { ...REPAIR, 'src/config.ts': 'export const A = 1;\nexport const DEFAULT_TOKENMAX = false;\n', 'test/config.test.ts': 'DEFAULT_TOKENMAX\n' });
    const r = check(repo);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toContain('APPROVAL_CLASS: data-repair src/commands/repair/accepted-takes.ts:1 (path) — added\n');
    expect(r.out).toContain('APPROVAL_CLASS: default-change src/config.ts:2 (pattern) — export const DEFAULT_TOKENMAX = false;\n');
    expect(r.out).not.toContain('test/config.test.ts');
    expect(scopeToken(r.out, 'data-repair')).toBeDefined();
    expect(r.out).toMatch(/^APPROVAL_SCOPE: default-change@[0-9a-f]{12} effects=1 files=src\/config\.ts; cite: Approved by <owner> <YYYY-MM-DD> via <plan sha\|comment or review URL\|ref> for default-change@[0-9a-f]{12}$/m);
    expect(r.out).toMatch(/^APPROVAL_CLASSES: found=2 classes=2 report_only=0 source=origin\/main@/m);
    expect(r.err).toMatch(/\(APPROVAL_CLASS_FOUND\)$/m);
  }, 30_000);

  test('classes come only from the base: a branch that deletes its class file is still checked against origin/main', () => {
    const repo = classRepo();
    fs.rmSync(path.join(repo.work, '.gstack', 'approval-classes.json'));
    commit(repo, REPAIR, 'drop classes and add a repair');
    const r = check(repo);
    expect(r.status).toBe(EXIT.fail);
    expect(r.out).toContain('APPROVAL_CLASS: data-repair src/commands/repair/accepted-takes.ts:1');
  }, 30_000);

  test('the scope token changes when an effect is added or edited, and is stable otherwise', () => {
    const repo = classRepo();
    commit(repo, REPAIR);
    const first = scopeToken(check(repo).out, 'data-repair');
    expect(scopeToken(check(repo).out, 'data-repair')).toBe(first);
    commit(repo, { 'src/commands/repair/accepted-takes.ts': 'export function repairAcceptedTakes(preview = false) { return preview; }\n' }, 'edit');
    const edited = scopeToken(check(repo).out, 'data-repair');
    expect(edited).not.toBe(first);
    commit(repo, { 'src/commands/repair/orphans.ts': 'export const x = 1;\n' }, 'add');
    expect(scopeToken(check(repo).out, 'data-repair')).not.toBe(edited);
  }, 30_000);

  test('migrations from the ship policy: report-only when no class claims them, declared with migrations: true', () => {
    const plain = classRepo();
    commit(plain, { 'db/migrate/0249_add_beliefs.sql': 'CREATE TABLE beliefs (id int);\n', 'db/migrate/README.md': 'notes\n' });
    const r = check(plain);
    expect(r.status).toBe(EXIT.ok);
    expect(r.out).toContain('APPROVAL_CLASS: migrations db/migrate/0249_add_beliefs.sql:1 (built-in, report-only) — added\n');
    expect(r.out).not.toContain('README');
    expect(r.out).toMatch(/^APPROVAL_CLASSES: ok classes=2 report_only=1 /m);
    const declared = classRepo([...CLASSES, { name: 'upgrade-data-rewrite', migrations: true }]);
    commit(declared, { 'db/migrate/0249_add_beliefs.sql': 'UPDATE takes SET x = 1;\n' });
    const d = check(declared);
    expect(d.status).toBe(EXIT.fail);
    expect(d.out).toContain('APPROVAL_CLASS: upgrade-data-rewrite db/migrate/0249_add_beliefs.sql:1 (migration) — added\n');
    expect(d.out).toMatch(/report_only=0 /);
  }, 30_000);

  test('init writes an example that validates; an invalid working-tree or base file refuses with APPROVAL_CLASSES_INVALID; no origin refuses with APPROVAL_SOURCE_UNAVAILABLE', () => {
    const repo = classRepo(null);
    const init = runBin(repo, 'gstack-approval-classes', ['init']);
    expect(init.status).toBe(EXIT.ok);
    expect(runBin(repo, 'gstack-approval-classes', ['init']).status).toBe(EXIT.refused);
    const valid = runBin(repo, 'gstack-approval-classes', ['validate']);
    expect(valid.status, valid.err).toBe(EXIT.ok);
    expect(valid.out).toBe('APPROVAL_CLASSES_VALID: .gstack/approval-classes.json classes=3\n');
    fs.writeFileSync(path.join(repo.work, '.gstack', 'approval-classes.json'), JSON.stringify({ classes: [{ name: 'Bad Name', paths: ['../x'] }, { name: 'empty' }], extra: 1 }));
    const bad = runBin(repo, 'gstack-approval-classes', ['validate']);
    expect(bad.status).toBe(EXIT.refused);
    for (const at of ['extra', 'classes[0].name', 'classes[0].paths[0]', 'classes[1]']) expect(bad.err).toMatch(new RegExp(` at ${at.replace(/[[\]]/g, '\\$&')} ?.*\\(APPROVAL_CLASSES_INVALID\\)$`, 'm'));
    const broken = classRepo([{ name: 'x' }]);
    const b = check(broken);
    expect(b.status).toBe(EXIT.refused);
    expect(b.err).toMatch(/matches nothing.*\(origin\/main@[0-9a-f]{12}:\.gstack\/approval-classes\.json\).*\(APPROVAL_CLASSES_INVALID\)$/m);
    broken.git('remote', 'remove', 'origin');
    const gone = check(broken);
    expect(gone.status).toBe(EXIT.refused);
    expect(gone.err).toMatch(/origin\/main is not a resolvable commit.*\(APPROVAL_SOURCE_UNAVAILABLE\)$/m);
  }, 30_000);
});

describe('citation grammar', () => {
  test('owner, date, ref and an optional for-list; a bad calendar date is not a citation; trailing punctuation leaves the ref', () => {
    const [a, b] = parseCitations('Approved by @garrytan 2026-10-16 via https://github.com/a/b/pull/1#issuecomment-2.\nApproved by Garry 2026-10-16 via GBRA-60 for data-repair@0123456789ab,default-change\nApproved by x 2026-02-30 via y');
    expect(a).toMatchObject({ owner: 'garrytan', date: '2026-10-16', ref: 'https://github.com/a/b/pull/1#issuecomment-2', for: [] });
    expect(b).toMatchObject({ owner: 'Garry', ref: 'GBRA-60', for: [{ class: 'data-repair', digest: '0123456789ab' }, { class: 'default-change' }] });
    expect(parseCitations('Approved by x 2026-02-30 via y')).toEqual([]);
  }, 30_000);
});

describe('the land check asks for the approval of every declared class', () => {
  test('no citation: the class is missing', () => {
    const repo = classRepo();
    commit(repo, REPAIR);
    expect(land(repo, '## Summary\n').missing).toEqual([expect.stringMatching(/^data-repair \(data-repair@[0-9a-f]{12}; src\/commands\/repair\/accepted-takes\.ts\): no "Approved by" line/)]);
  }, 30_000);

  test('a maintainer comment naming the scope token verifies; an authentic but unrelated approval, a non-maintainer, an owner mismatch and a changes-requested review do not', () => {
    const repo = classRepo();
    commit(repo, REPAIR);
    const token = scopeToken(check(repo).out, 'data-repair')!;
    const unrelated = land(repo, `Approved by garrytan 2026-10-16 via ${COMMENT}\n`, ghApi(repo, { [COMMENT_API]: { user: { login: 'garrytan' }, body: 'LGTM on the docs change' } }));
    expect(unrelated.missing.join('\n')).toMatch(/comment by garrytan names neither data-repair@[0-9a-f]{12} nor data-repair with every effect path/);
    const stranger = land(repo, `Approved by mallory 2026-10-16 via ${COMMENT}\n`, ghApi(repo, { [COMMENT_API]: { user: { login: 'mallory' }, body: `approved ${token}` } }));
    expect(stranger.missing.join('\n')).toMatch(/is by mallory, not a ship-policy maintainer/);
    const mismatch = land(repo, `Approved by alice 2026-10-16 via ${COMMENT}\n`, ghApi(repo, { [COMMENT_API]: { user: { login: 'garrytan' }, body: `approved ${token}` } }));
    expect(mismatch.missing.join('\n')).toMatch(/the citation names alice but .* is by garrytan/);
    const review = 'https://github.com/acme/brain/pull/7#pullrequestreview-55';
    const changes = land(repo, `Approved by garrytan 2026-10-16 via ${review}\n`, ghApi(repo, { 'repos/acme/brain/pulls/7/reviews/55': { user: { login: 'garrytan' }, state: 'CHANGES_REQUESTED', body: token } }));
    expect(changes.missing.join('\n')).toMatch(/requests changes; it is not an approval/);
    const ok = land(repo, `## Summary\n\nApproved by garrytan 2026-10-16 via ${COMMENT}\n`, ghApi(repo, { [COMMENT_API]: { user: { login: 'garrytan' }, body: `Approved: ${token}. Preview first, never at upgrade.` } }));
    expect(ok).toEqual({ missing: [] });
  }, 30_000);

  test('an effect added after the approval invalidates it: the old token no longer binds', () => {
    const repo = classRepo();
    commit(repo, REPAIR);
    const token = scopeToken(check(repo).out, 'data-repair')!;
    const gh = ghApi(repo, { [COMMENT_API]: { user: { login: 'garrytan' }, body: `approved ${token} (src/commands/repair/accepted-takes.ts)` } });
    expect(land(repo, `Approved by garrytan 2026-10-16 via ${COMMENT}\n`, gh)).toEqual({ missing: [] });
    commit(repo, { 'src/commands/repair/clear-never-installed.ts': 'export const wipe = true;\n' }, 'post-approval addition');
    const after = land(repo, `Approved by garrytan 2026-10-16 via ${COMMENT}\n`, gh);
    expect(after.missing.join('\n')).toMatch(/src\/commands\/repair\/accepted-takes\.ts, src\/commands\/repair\/clear-never-installed\.ts\).*names data-repair@[0-9a-f]{12}, not the current data-repair@[0-9a-f]{12}; a token is authoritative/);
  }, 30_000);

  test('an unresolvable reference counts only as an explicit for <class>@<digest> attestation, and goes stale when the effects change', () => {
    const repo = classRepo();
    commit(repo, REPAIR);
    const token = scopeToken(check(repo).out, 'data-repair')!;
    const bare = land(repo, 'Approved by Garry 2026-10-16 via GBRA-60\n');
    expect(bare.missing.join('\n')).toMatch(/GBRA-60: unresolved \(GBRA-60 is not a GitHub comment or review URL\); an unverified citation must attest "for data-repair@[0-9a-f]{12}"/);
    const attested = land(repo, `Approved by Garry 2026-10-16 via GBRA-60 for ${token}`);
    expect(attested).toEqual({ missing: [] });
    commit(repo, { 'src/commands/repair/orphans.ts': 'export const y = 2;\n' }, 'more repair');
    const stale = land(repo, `Approved by Garry 2026-10-16 via GBRA-60 for ${token}`);
    expect(stale.missing.join('\n')).toMatch(/attested for data-repair@[0-9a-f]{12} but the effects are now data-repair@[0-9a-f]{12} \(changed since the attestation\)/);
  }, 30_000);

  test('every class needs its own citation: an approval for one class does not cover another', () => {
    const repo = classRepo();
    commit(repo, { ...REPAIR, 'src/config.ts': 'export const DEFAULT_TOKENMAX = false;\n' });
    const repair = scopeToken(check(repo).out, 'data-repair')!;
    const w = land(repo, `Approved by Garry 2026-10-16 via GBRA-60 for ${repair}`);
    expect(w.missing.join('\n')).toMatch(/default-change \(default-change@[0-9a-f]{12}; src\/config\.ts\)/);
    expect(w.missing.join('\n')).not.toMatch(/data-repair \(data-repair@/);
  }, 30_000);

  test('without a declared class nothing is asked, report-only migrations included; without an origin the check says it can\'t tell', () => {
    const repo = classRepo(null);
    commit(repo, { 'db/migrate/0250_x.sql': 'CREATE TABLE y (id int);\n' });
    expect(land(repo, '')).toEqual({ missing: [] });
    repo.git('remote', 'remove', 'origin');
    expect(land(repo, '')).toEqual({ missing: [], unreadable: expect.stringContaining('origin/main is not a resolvable commit') });
  }, 30_000);
});

describe('review #3235 regressions: what counts as approval, stale tokens, and native diffs', () => {
  const hit = (blob: string): ApprovalHit => ({ class: 'data-repair', file: 'src/repair.ts', line: 1, via: 'path', text: 'modified', declared: true, effect: `path\0src/repair.ts\0${blob}` });
  const before = scopeOf('data-repair', [hit('preview-true')]);
  const after = scopeOf('data-repair', [hit('preview-false-wipe-all')]);
  const judge = (scope: typeof before, ref: string, response: Record<string, unknown>) => evaluateApprovals([scope], parseCitations(`Approved by garrytan 2026-10-16 via ${ref}`), { maintainers: ['garrytan'], gh: () => ({ ok: true, out: JSON.stringify({ user: { login: 'garrytan' }, ...response }), err: '' }) });
  const REVIEW = 'https://github.com/acme/brain/pull/7#pullrequestreview-55';

  test('P1-2: a maintainer comment naming the token without an approval line approves nothing; an approval line does', () => {
    const rejection = judge(after, COMMENT, { body: `Do NOT approve ${after.token}. This deletes customer data.` });
    expect(rejection.records).toEqual([]);
    expect(rejection.missing[0]!.reasons[0]).toMatch(/names neither data-repair@[0-9a-f]{12} nor data-repair with every effect path \(src\/repair\.ts\) on its first non-blank line, which must start at column 0 with "Approved" or "Approve"/);
    expect(judge(after, COMMENT, { body: `Looks fine.\nNot approving ${after.token} yet.` }).records).toEqual([]);
    expect(judge(after, COMMENT, { body: `\n**Approved** ${after.token}: preview-first.` }).records.map(r => `${r.citation}/${r.binding}`)).toEqual(['verified/token']);
    expect(judge(after, COMMENT, { body: `approve ${after.token}` }).records.map(r => r.citation)).toEqual(['verified']);
  });

  test('P1-2: only the first non-blank line counts: quoted, fenced, nested, listed, indented, commented and later-line approvals approve nothing', () => {
    const FENCE = '```';
    const none = (body: string) => expect(judge(after, COMMENT, { body }).records, body).toEqual([]);
    none(`> Approved ${after.token}`);
    none(`> Approved ${after.token}\n\nI do not approve this change. That quoted approval is only the text you asked me to post.`);
    none(`Do not approve this change. This is only an example of the requested syntax:\n\n${FENCE}text\nApproved ${after.token}\n${FENCE}`);
    none(`~~~~\nApproved ${after.token}\n~~~\nstill inside the fence\n~~~~`);
    none(`Example:\n\n    Approved ${after.token}`);
    none(`<!-- Approved ${after.token} -->\nNot yet.`);
    none(`<!--\nApproved ${after.token}\n-->`);
    none(`- > Approved ${after.token}`);
    none(`Do not approve this change. This list contains an example only:\n\n- ${FENCE}text\n  Approved ${after.token}\n  ${FENCE}`);
    none(`> Example syntax, not approval:\nApproved ${after.token}\n\nI do not approve this change.`);
    none(`${FENCE}text\nexample\n${FENCE}\n\nApproved ${after.token}: preview-first.`);
    none(`Context first.\n**Approved** ${after.token}: preview-first.`);
    none(`Looks right to me.\n\nApproved ${after.token}`);
    none(`- approve ${after.token}`);
    none(`1. Approved ${after.token}`);
    none(` Approved ${after.token}`);
    const ok = (body: string) => expect(judge(after, COMMENT, { body }).records.map(r => `${r.citation}/${r.binding}`), body).toEqual(['verified/token']);
    ok(`Approved ${after.token}`);
    ok(`**Approved** ${after.token}`);
    ok(`\n\nApproved ${after.token}: preview-first.`);
  });

  test('P1-2: only an APPROVED review counts, and it still needs an approval line naming the scope', () => {
    for (const state of ['COMMENTED', 'DISMISSED', 'PENDING']) {
      const r = judge(after, REVIEW, { state, body: `Approved ${after.token}` });
      expect(r.records).toEqual([]);
      expect(r.missing[0]!.reasons[0]).toContain(`is a ${state.toLowerCase()} review; only an APPROVED review counts`);
    }
    expect(judge(after, REVIEW, { state: 'APPROVED', body: `Approved ${after.token}` }).records.map(r => `${r.citation}/${r.binding}/${r.evidence}`)).toEqual(['verified/token/review by garrytan']);
    expect(judge(after, REVIEW, { state: 'APPROVED', body: `LGTM ${after.token}` }).records).toEqual([]);
  });

  test('P1-3: a stale explicit token is not approval and never falls back to the class and paths; untokened class and paths still bind', () => {
    const approval = `Approved ${before.token} (src/repair.ts).`;
    expect(judge(before, COMMENT, { body: approval }).records.map(r => r.binding)).toEqual(['token']);
    const stale = judge(after, COMMENT, { body: approval });
    expect(stale.records).toEqual([]);
    expect(stale.missing[0]!.reasons[0]).toContain(`names ${before.token}, not the current ${after.token}; a token is authoritative`);
    expect(judge(after, COMMENT, { body: `Approved data-repair@${before.digest} and ${after.token}` }).records.map(r => r.binding)).toEqual(['token']);
    expect(judge(after, COMMENT, { body: 'Approved data-repair for src/repair.ts: preview-first.' }).records.map(r => r.binding)).toEqual(['paths']);
  });

  function defaultRepo(): FixtureRepo {
    const repo = classRepo();
    commit(repo, { 'src/config.ts': 'export const DEFAULT_TOKENMAX = true;\n' });
    return repo;
  }
  const refusedWithoutCitation = (repo: FixtureRepo, env: Record<string, string> = {}) => {
    const c = runBin(repo, 'gstack-approval-classes', ['check', '--base', 'main'], env);
    expect(c.status, c.err).toBe(EXIT.fail);
    expect(c.out).toMatch(/^APPROVAL_CLASS: default-change src\/config\.ts:1 \(pattern\)/m);
    const w = land(repo, '', env);
    expect(w.missing.join('\n')).toMatch(/default-change \(default-change@[0-9a-f]{12}; src\/config\.ts\)/);
  };

  test('P1-4: diff.external and a textconv driver cannot hide a declared pattern from check or the land check', () => {
    const repo = defaultRepo();
    repo.git('config', 'diff.external', '/bin/true');
    refusedWithoutCitation(repo);
    repo.git('config', '--unset', 'diff.external');
    fs.writeFileSync(path.join(repo.work, '.git', 'info', 'attributes'), '*.ts diff=blank\n');
    repo.git('config', 'diff.blank.textconv', 'true');
    refusedWithoutCitation(repo);
  }, 30_000);

  test('P1-4: a content diff that is missing or disagrees with git\'s count fails closed with APPROVAL_DIFF_UNREADABLE, never blaming the base ref', () => {
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const shims = [
      { name: 'blank-patch', arm: '*" --numstat "*) ;; *" --unified=0 "*) exit 0 ;;', shows: 0, counts: 1 },
      { name: 'tampered-count', arm: '*" --numstat "*) printf \'2\\t0\\tsrc/config.ts\\0\'; exit 0 ;;', shows: 1, counts: 2 },
    ];
    for (const shim of shims) {
      const repo = defaultRepo();
      const dir = path.join(repo.root, `git-shim-${shim.name}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\ncase " $* " in ${shim.arm} esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
      const env = { PATH: `${dir}:${process.env.PATH ?? ''}` };
      const c = runBin(repo, 'gstack-approval-classes', ['check', '--base', 'main'], env);
      expect(c.status, shim.name).toBe(EXIT.refused);
      expect(c.err).toMatch(new RegExp(`the content diff for src/config\\.ts shows ${shim.shows} added line\\(s\\) but git counts ${shim.counts}; the content diff could not be read, so nothing was checked.*\\(APPROVAL_DIFF_UNREADABLE\\)$`, 'm'));
      expect(c.err).not.toMatch(/is not a resolvable commit/);
      const w = land(repo, '', env);
      expect(w.unreadable, shim.name).toContain('the content diff could not be read');
    }
  }, 60_000);

  const tail = Array.from({ length: 40 }, (_, i) => (i % 2 ? '' : `// tail ${i} `.padEnd(60, 'x')));
  const cache = (mid: string[]) => ['head', ...mid, ...tail].join('\n') + '\n';

  test('GST-4331: an edit whose blank line git aligns differently at -U0 and at its default context is scanned, not refused', () => {
    const repo = classRepo();
    repo.git('checkout', '-q', 'main');
    commit(repo, { 'src/cache.ts': cache(['old1', 'old2', '', 'old3']) }, 'base cache');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    repo.git('merge', '-q', '--ff-only', 'main');
    commit(repo, { 'src/cache.ts': cache(['const DEFAULT_TOKENMAX = 8;', 'new2', 'new3', 'new4', 'new5', 'new6', 'new7', 'new8', '', 'new9']) });
    const stat = (...extra: string[]) => repo.git('diff', '--numstat', ...extra, 'main', 'HEAD', '--', 'src/cache.ts');
    expect(stat()).not.toBe(stat('--unified=0'));
    const c = check(repo);
    expect(c.err).not.toMatch(/APPROVAL_(SOURCE_UNAVAILABLE|DIFF_UNREADABLE)/);
    expect(c.status, c.err).toBe(EXIT.fail);
    expect(c.out).toMatch(/^APPROVAL_CLASS: default-change src\/cache\.ts:2 \(pattern\)/m);
    const w = land(repo, '');
    expect(w.missing.join('\n')).toMatch(/default-change \(default-change@[0-9a-f]{12}; src\/cache\.ts\)/);
  }, 30_000);

  test('GST-4365: tabbed, binary, deleted and realigned files in one diff are scanned, not refused, and no patch text reaches the line counts', () => {
    const repo = classRepo();
    repo.git('checkout', '-q', 'main');
    commit(repo, {
      'scripts/baseline.tsv': 'file\tkind\tcount\nlib/a.ts\tcatch_empty\t3\nlib/b.ts\tcatch_log\t1\n',
      'Makefile': 'build:\n\tbun run build\n',
      'cmd/main.go': 'package main\n\nfunc main() {\n\tprintln("a")\n}\n',
      'assets/logo.png': '\u0000PNG\u0001old',
      'docs/old.md': 'old\n',
      'src/cache.ts': cache(['old1', 'old2', '', 'old3']),
    }, 'base files');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    repo.git('merge', '-q', '--ff-only', 'main');
    fs.rmSync(path.join(repo.work, 'docs', 'old.md'));
    commit(repo, {
      'scripts/baseline.tsv': 'file\tkind\tcount\nlib/a.ts\tcatch_empty\t3\nlib/b.ts\tcatch_log\t2\nlib/c.ts\tcatch_empty\t\t4\n',
      'Makefile': 'build:\n\tbun run build && bun test\n',
      'cmd/main.go': 'package main\n\nfunc main() {\n\tprintln("b")\n}\n',
      'assets/logo.png': '\u0000PNG\u0001new',
      'src/cache.ts': cache(['new1', 'new2', 'new3', 'new4', 'new5', 'new6', 'new7', 'new8', '', 'new9']),
      'src/config.ts': 'export const DEFAULT_TOKENMAX = true;\n',
    });
    expect(repo.git('diff', '--unified=0', 'main', 'HEAD', '--', 'scripts/baseline.tsv')).toMatch(/^@@ [^@]+ @@ lib\/a\.ts\tcatch_empty\t3$/m);
    const c = check(repo);
    expect(c.err).not.toMatch(/APPROVAL_(SOURCE_UNAVAILABLE|DIFF_UNREADABLE)|catch_empty|diff --git/);
    expect(c.status, c.err).toBe(EXIT.fail);
    expect(c.out).toMatch(/^APPROVAL_CLASS: default-change src\/config\.ts:1 \(pattern\)/m);
    const w = land(repo, '');
    expect(w.missing.join('\n')).toMatch(/default-change \(default-change@[0-9a-f]{12}; src\/config\.ts\)/);
  }, 30_000);

  test('GST-4365: a git that prints no numstat beside --unified or --no-patch, as before 2.42, still gets the counts', () => {
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const repo = defaultRepo();
    const dir = path.join(repo.root, 'git-shim-old');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\ncase " $* " in *" --numstat "*" --unified"*|*" --numstat "*" -U"*|*" --numstat "*" --no-patch "*|*" --unified"*" --numstat "*|*" --no-patch "*" --numstat "*) exit 0 ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const c = runBin(repo, 'gstack-approval-classes', ['check', '--base', 'main'], { PATH: `${dir}:${process.env.PATH ?? ''}` });
    expect(c.err).not.toMatch(/APPROVAL_DIFF_UNREADABLE/);
    expect(c.status, c.err).toBe(EXIT.fail);
    expect(c.out).toMatch(/^APPROVAL_CLASS: default-change src\/config\.ts:1 \(pattern\)/m);
  }, 30_000);

  test('GST-4365: line counts that miss a changed file or carry patch text still fail closed with APPROVAL_DIFF_UNREADABLE', () => {
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const shims = [
      { name: 'empty-counts', arm: '*" --numstat "*) exit 0 ;;', reason: /git's line counts and the changed files disagree on src\/(config|other)\.ts/ },
      { name: 'dropped-file', arm: `*" --numstat "*) printf '1\\t0\\tsrc/config.ts\\0'; exit 0 ;;`, reason: /git's line counts and the changed files disagree on src\/other\.ts/ },
      { name: 'patch-text', arm: `*" --numstat "*) "${real}" "$@"; printf 'diff --git a/x b/x\\n+a\\tb\\tc\\n'; exit 0 ;;`, reason: /git's line counts for [0-9a-f]{40}(?: \S+)? hold an entry that is not one file's count/ },
    ];
    for (const shim of shims) {
      const repo = classRepo();
      commit(repo, { 'src/config.ts': 'export const DEFAULT_TOKENMAX = true;\n', 'src/other.ts': 'export const other = 1;\n' });
      const dir = path.join(repo.root, `git-shim-${shim.name}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\ncase " $* " in ${shim.arm} esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
      const env = { PATH: `${dir}:${process.env.PATH ?? ''}` };
      const c = runBin(repo, 'gstack-approval-classes', ['check', '--base', 'main'], env);
      expect(c.status, shim.name).toBe(EXIT.refused);
      expect(c.err, shim.name).toMatch(shim.reason);
      expect(c.err, shim.name).toMatch(/\(APPROVAL_DIFF_UNREADABLE\)$/m);
      expect(c.err, shim.name).not.toMatch(/diff --git/);
      const w = land(repo, '', env);
      expect(w.unreadable, shim.name).toMatch(shim.reason);
    }
  }, 60_000);
});

