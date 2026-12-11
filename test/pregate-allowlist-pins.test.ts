/**
 * GST-4446 (HARN-202): allowlist pin entries accept named findings only in a file whose exact bytes hash to the pinned
 * SHA-256, so a vendored fixture's placeholders pass while one changed byte, the same bytes at another path, or an
 * unlisted finding fail again; shape entries may hold several patterns under the old total regex budget, and a pattern
 * is tested on a bounded window whose cut never acts as a token boundary. gstack-pregate pin prints the entry.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { applyAllowlist, PATTERN_WINDOW, type AllowlistFinding, type PinState } from '../lib/pregate/allowlist';
import { patternRisk, validateConfig, type AllowlistEntry } from '../lib/pregate/config';
import { hashPinnable, maskedPreview } from '../lib/pregate/pins';
import { CHECK_IDS } from '../lib/pregate/index';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const fixture = (pregate: Record<string, unknown> | null) => { const r = makeFixtureRepo({ pregate }); repos.push(r); return r; };
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const secrets = (repo: FixtureRepo, args: string[] = [], env: Record<string, string> = {}) => runBin(repo, 'gstack-pregate', ['--base', 'main', '--only', 'secrets', ...args], env);
const row = (repo: FixtureRepo) => JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8')).checks.find((c: any) => c.id === 'secrets');
const codes = (c: unknown) => validateConfig(c, CHECK_IDS).map(e => `${e.code}:${e.path}`);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

// Built at run time so this file's own text holds no credential-shaped literal.
const TOKEN = ['Fk2pQ9vXz4', 'wL7mN3rT6y', 'B1cD5eG0hJx'].join('');
const KV = `pass${'word'}: ${TOKEN}`;
const TAR = `\0\0\0ustar\0\0\n${KV}\n\0\0\0 padding \0\0\n`;
const AWS = ['AKIA', 'Q3EGRZ7X', 'K4JMNB2W'].join('');
const DIGEST = 'a'.repeat(64);
const pin = (files: Record<string, string>, extra: Partial<AllowlistEntry> = {}) => ({ findings: ['env.kv'], files, source: 'example/upstream@0123abcd built by build.ts --check', reason: 'upstream placeholders', ...extra });

describe('pin entries: policy validation', () => {
  // Value: protects=a pin names finding ids, exact contained paths with 64-hex digests, a one-line source and a reason; each file
  //   once; the 1,024-file cap; the 64 shape-entry cap ignores pins; mixed shapes and an unknown key are refused (the unknown
  //   key alone, so a newer gstack's shape reads as an upgrade); fails_when=a pin with no files, a glob-free escape (../, ./, //),
  //   a short digest, env.value, or a second entry for one file validates; why_new=pin entries are new (GST-4446); seam=none;
  //   no_claim=matching (below)
  test('accepts a well-formed pin and refuses every malformed one', () => {
    expect(codes({ allowlist: [pin({ 'tasks/a/c0.tar': DIGEST })] })).toEqual([]);
    expect(codes({ allowlist: [pin({})] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].files']);
    expect(codes({ allowlist: [pin({ 'x.tar': 'abc' })] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].files["x.tar"]']);
    expect(codes({ allowlist: [pin({ 'x.tar': DIGEST.toUpperCase() })] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].files["x.tar"]']);
    for (const bad of ['../x.tar', './x.tar', 'a//x.tar', '/x.tar', 'dir/', 'a\\x.tar', '']) expect(codes({ allowlist: [pin({ [bad]: DIGEST })] }).length).toBeGreaterThan(0);
    expect(codes({ allowlist: [pin({ 'x.tar': DIGEST }, { findings: [] })] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].findings']);
    expect(codes({ allowlist: [pin({ 'x.tar': DIGEST }, { findings: ['env.value'] })] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].findings[0]']);
    expect(codes({ allowlist: [pin({ 'x.tar': DIGEST }, { findings: ['secret'] })] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].findings[0]']);
    expect(codes({ allowlist: [pin({ 'x.tar': DIGEST }, { findings: ['env.kv', 'env.kv'] })] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].findings']);
    expect(codes({ allowlist: [pin({ 'x.tar': DIGEST }, { source: '' })] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].source']);
    expect(codes({ allowlist: [pin({ 'x.tar': DIGEST }, { source: 'a\nb' })] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].source']);
    expect(codes({ allowlist: [{ ...pin({ 'x.tar': DIGEST }), paths: ['**'] }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].paths']);
    expect(codes({ allowlist: [{ ...pin({ 'x.tar': DIGEST }), finding: 'env.kv' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].finding']);
    expect(codes({ allowlist: [pin({ 'x.tar': DIGEST }), pin({ 'x.tar': DIGEST })] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[1].files["x.tar"]']);
    expect(codes({ allowlist: [{ ...pin({ 'x.tar': DIGEST }), digest: 'sha256' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].digest']);
    const many = (n: number, at = 0) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f/${at + i}.tar`, DIGEST]));
    expect(codes({ allowlist: [pin(many(1000)), pin(many(24, 1000))] })).toEqual([]);
    expect(codes({ allowlist: [pin(many(1000)), pin(many(25, 1000))] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist']);
    const shape = { finding: 'env.kv', paths: ['evals/**'], reason: 'r' };
    expect(codes({ allowlist: [...Array.from({ length: 64 }, () => shape), pin({ 'x.tar': DIGEST })] })).toEqual([]);
    expect(codes({ allowlist: Array.from({ length: 65 }, () => shape) })).toEqual(['PREGATE_CONFIG_INVALID:allowlist']);
  });

  // Value: protects=patterns holds up to 8 regexes, never beside pattern, and the policy's pattern text stays at or under 64 × 256
  //   characters, today's ceiling; validate's backtracking warning never refuses (harness-evals' live env.kv shape nests a
  //   quantifier); fails_when=patterns raises the regex budget, or a heavy pattern is refused and breaks a live policy;
  //   why_new=patterns are new (GST-4446); seam=none; no_claim=runtime cost of a pattern
  test('patterns: per-entry and total budgets; a heavy pattern is warned about, never refused', () => {
    expect(codes({ allowlist: [{ finding: 'env.kv', patterns: ['dummy-[0-9]+', 'fake_[a-z]+'], reason: 'r' }] })).toEqual([]);
    expect(codes({ allowlist: [{ finding: 'env.kv', patterns: [], reason: 'r' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].patterns']);
    expect(codes({ allowlist: [{ finding: 'env.kv', patterns: Array(9).fill('x'), reason: 'r' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].patterns']);
    expect(codes({ allowlist: [{ finding: 'env.kv', pattern: 'x', patterns: ['y'], reason: 'r' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0]']);
    expect(codes({ allowlist: [{ finding: 'env.kv', patterns: ['x', '('], reason: 'r' }] })).toEqual(['PREGATE_CONFIG_INVALID:allowlist[0].patterns[1]']);
    const wide = { finding: 'env.kv', patterns: Array(8).fill('x'.repeat(32)), reason: 'r' };
    expect(codes({ allowlist: Array(64).fill(wide) })).toEqual([]);
    expect(codes({ allowlist: Array(64).fill({ ...wide, patterns: [...wide.patterns.slice(1), 'x'.repeat(33)] }) })).toEqual(['PREGATE_CONFIG_INVALID:allowlist']);
    const nested = '[a-z_]*(?:_?(?:[A-Z][a-z]+)+)*';
    expect(codes({ allowlist: [{ finding: 'env.kv', pattern: nested, reason: 'r' }] })).toEqual([]);
    expect(patternRisk(nested)).toBe('nests an unbounded quantifier inside another');
    expect(patternRisk('\\w*\\w*x')).toBe('puts two unbounded quantifiers side by side');
    expect(patternRisk('(\\w)\\1')).toBe('uses a backreference');
    expect(patternRisk('sk-trial-[0-9a-f-]+')).toBeNull();
    expect(patternRisk('(?:ab+)?c')).toBeNull();
  });
});

describe('pin entries: matching', () => {
  const at = (file: string, id = 'env.kv'): AllowlistFinding => ({ id, category: 'secret', severity: 'MEDIUM', file, line: 1, col: 1, lineText: 'x' });
  const state = (digests: Record<string, string>, inert: Record<string, string> = {}): PinState => ({ digests: new Map(Object.entries(digests)), inert: new Map(Object.entries(inert)) });
  const entry = pin({ 'a.tar': DIGEST }) as AllowlistEntry;

  // Value: protects=a pin covers only the files it names, only at the pinned digest (F1: undefined === undefined allowlisted
  //   every unnamed file), and only the ids it lists; env.value is kept; a kept finding in a pinned file says why the pin did not
  //   apply; fails_when=a pin on a.tar covers the same id in b.tar, a file with no digest, a changed digest, or an unlisted id;
  //   why_new=pin entries are new; seam=none; no_claim=hashing (below)
  test('negative controls: other files, missing or changed digests, unlisted ids and env.value are kept', () => {
    expect(applyAllowlist([at('a.tar')], [entry], state({ 'a.tar': DIGEST })).allowlisted).toHaveLength(1);
    const other = applyAllowlist([at('b.tar')], [entry], state({ 'a.tar': DIGEST }));
    expect([other.kept.length, other.stale.length]).toEqual([1, 0]);
    expect(applyAllowlist([at('')], [entry], state({})).kept).toHaveLength(1);
    expect(applyAllowlist([at('a.tar')], [entry]).kept).toHaveLength(1);
    expect(applyAllowlist([at('a.tar')], [entry], state({})).stale[0]!.why).toBe('the check did not hash it');
    expect(applyAllowlist([at('a.tar')], [entry], state({}, { 'a.tar': 'git does not track it' })).stale[0]!.why).toBe('git does not track it');
    const changed = applyAllowlist([at('a.tar')], [entry], state({ 'a.tar': 'b'.repeat(64) }));
    expect(changed.kept).toHaveLength(1);
    expect(changed.stale[0]!.why).toBe('sha256 bbbbbbbbbbbb… on disk, aaaaaaaaaaaa… pinned');
    expect(applyAllowlist([at('a.tar', 'aws.access_key')], [entry], state({ 'a.tar': DIGEST })).kept).toHaveLength(1);
    expect(applyAllowlist([at('a.tar', 'env.value')], [pin({ 'a.tar': DIGEST }, { findings: ['env.value'] }) as AllowlistEntry], state({ 'a.tar': DIGEST })).kept).toHaveLength(1);
    expect(applyAllowlist([{ ...at('a.tar', 'pii.email'), category: 'pii' }], [pin({ 'a.tar': DIGEST }, { findings: ['pii'] }) as AllowlistEntry], state({ 'a.tar': DIGEST })).allowlisted).toHaveLength(1);
  });

  // Value: protects=a pattern tested on the bounded window never covers what the whole line would not (F2: the cut passed the
  //   (?![\w-]) boundary, so a 4,100-character token starting with an allowlisted shape was covered); a short token on a long line
  //   still matches; any of several patterns covers; fails_when=the window loosens a verdict main keeps; why_new=the window is new
  //   (GST-4446); seam=none; no_claim=regex runtime cost
  test('the window cut is never a token boundary, and any of several patterns covers', () => {
    const shape = { finding: 'env.kv', patterns: ['nomatch', 'sk-trial-[0-9a-f-]+'], reason: 'dummy ids' } as AllowlistEntry;
    const f = (lineText: string): AllowlistFinding => ({ id: 'env.kv', category: 'secret', severity: 'MEDIUM', file: 'r.json', line: 1, col: 8, lineText });
    expect(applyAllowlist([f('"key": sk-trial-0a1b"')], [shape]).allowlisted).toHaveLength(1);
    expect(applyAllowlist([f(`"key": sk-trial-${'a'.repeat(PATTERN_WINDOW + 4)}"`)], [shape]).kept).toHaveLength(1);
    expect(applyAllowlist([f(`"key": sk-trial-${'a'.repeat(PATTERN_WINDOW - 100)}Q`)], [shape]).kept).toHaveLength(1);
    expect(applyAllowlist([f(`"key": sk-trial-0a1b ${'z'.repeat(3 * PATTERN_WINDOW)}`)], [shape]).allowlisted).toHaveLength(1);
    const ahead = { finding: 'env.kv', pattern: 'placeholder(?![^\\n]*MARK)', reason: 'r' } as AllowlistEntry;
    expect(applyAllowlist([f(`"key": placeholder ${'z'.repeat(10)} MARK`)], [ahead]).kept).toHaveLength(1);
    expect(applyAllowlist([f(`"key": placeholder ${'z'.repeat(PATTERN_WINDOW + 1000)} MARK`)], [ahead]).kept).toHaveLength(1);
    expect(applyAllowlist([f(`"key": placeholder ${'z'.repeat(PATTERN_WINDOW + 1000)}`)], [ahead]).allowlisted).toHaveLength(1);
  });
});

describe('pin entries: the secrets check', () => {
  // Value: protects=a committed binary fixture whose bytes the base policy pins passes with a per-pin count line; one changed byte,
  //   or the same bytes at another path, fails PREGATE_SECRETS with a did-not-apply row and a re-pin fix instead of "rotate";
  //   fails_when=the pin is ignored, covers changed bytes or another path, or the stale fix still says rotate; why_new=pins are new;
  //   seam=bin/gstack-pregate --only secrets in a fixture repo; no_claim=CI's checkout (same conditions, fresh clone)
  test('pinned bytes pass; one changed byte or another path fails with a re-pin fix', () => {
    const repo = fixture({ ...BASE_PREGATE, allowlist: [pin({ 'fixtures/c0.tar': sha(TAR) })] });
    commit(repo, { 'fixtures/c0.tar': TAR });
    const ok = secrets(repo);
    expect(ok.status).toBe(EXIT.ok);
    expect(row(repo).lines.join('\n')).toContain('allowlist[0] pin covered env.kv 1 in 1 file (source: example/upstream@0123abcd built by build.ts --check)');
    expect(row(repo).inputs.pins).toMatch(/^[0-9a-f]{64}$/);
    commit(repo, { 'fixtures/c0.tar': TAR.replace('padding', 'paddinG') });
    expect(secrets(repo).status).toBe(EXIT.fail);
    const stale = row(repo);
    expect(stale.lines.join('\n')).toMatch(/allowlist\[0\] pin for fixtures\/c0\.tar did not apply \(sha256 [0-9a-f]{12}… on disk, [0-9a-f]{12}… pinned\); its findings are kept: env\.kv 1/);
    expect(stale.fix).toContain('gstack-pregate pin fixtures/c0.tar');
    expect(stale.fix).toContain('docs/pregate.md#allowlist-pins');
    const moved = fixture({ ...BASE_PREGATE, allowlist: [pin({ 'fixtures/c0.tar': sha(TAR) })] });
    commit(moved, { 'fixtures/c1.tar': TAR });
    expect(secrets(moved).status).toBe(EXIT.fail);
    expect(row(moved).lines.join('\n')).not.toContain('pin covered');
  });

  // Value: protects=a pin is inert when the bytes on disk may not be the bytes git diffed (assume-unchanged hides an edit; an
  //   untracked file is read separately) or the policy is the branch's own bootstrap copy (F5, F6); fails_when=the hash of disk
  //   bytes silences the secret git diffed, or a branch pins its own bytes; why_new=pins are new; seam=bin/gstack-pregate;
  //   no_claim=.gitattributes conversions (same inert path, covered by the unit's attribute read)
  test('assume-unchanged, untracked and bootstrap-policy pins are inert', () => {
    const hidden = fixture({ ...BASE_PREGATE, allowlist: [pin({ 'fixtures/c0.tar': sha(TAR) })] });
    commit(hidden, { 'fixtures/c0.tar': TAR.replace('padding', 'secretly') });
    hidden.git('update-index', '--assume-unchanged', 'fixtures/c0.tar');
    fs.writeFileSync(path.join(hidden.work, 'fixtures/c0.tar'), TAR);
    expect(secrets(hidden).status).toBe(EXIT.fail);
    expect(row(hidden).lines.join('\n')).toContain('git marks it assume-unchanged');
    const loose = fixture({ ...BASE_PREGATE, allowlist: [pin({ 'fixtures/c0.tar': sha(TAR) })] });
    fs.mkdirSync(path.join(loose.work, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(loose.work, 'fixtures/c0.tar'), TAR);
    expect(secrets(loose).status).toBe(EXIT.fail);
    expect(row(loose).lines.join('\n')).toContain('git does not track it');
    const boot = fixture(null);
    commit(boot, { '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, allowlist: [pin({ 'fixtures/c0.tar': sha(TAR) })] }), 'fixtures/c0.tar': TAR });
    expect(secrets(boot, ['--policy-from', 'head', '--allow-repo-commands']).status).toBe(EXIT.fail);
    expect(row(boot).lines.join('\n')).toContain('the branch\'s own unreviewed copy');
  });
});

describe('pin entries: which bytes are trusted', () => {
  // Value: protects=hashPinnable trusts only a tracked plain file whose disk bytes are the staged blob: a symlink, an executable
  //   mode, an ident/filter/working-tree-encoding attribute and uncommitted edits are each inert with a stated reason (F5, F14);
  //   fails_when=any of them yields a digest, so a pin could vouch for bytes the scan did not read; why_new=pins are new;
  //   seam=lib/pregate/pins.ts in a fixture repo; no_claim=merge conflicts and skip-worktree (same branch as assume-unchanged)
  test('symlinks, executable modes, conversion attributes and uncommitted edits are inert', () => {
    const repo = fixture(BASE_PREGATE);
    commit(repo, { 'f/plain.tar': TAR, 'f/exec.tar': TAR, 'f/ident.tar': TAR, 'f/dirty.tar': TAR, '.gitattributes': 'f/ident.tar ident\n' });
    fs.symlinkSync('plain.tar', path.join(repo.work, 'f/link.tar'));
    repo.git('add', 'f/link.tar');
    repo.git('update-index', '--chmod=+x', 'f/exec.tar');
    repo.git('commit', '-q', '-m', 'modes');
    fs.appendFileSync(path.join(repo.work, 'f/dirty.tar'), 'x');
    const s = hashPinnable(repo.work, ['f/plain.tar', 'f/link.tar', 'f/exec.tar', 'f/ident.tar', 'f/dirty.tar']);
    expect([...s.digests]).toEqual([['f/plain.tar', sha(TAR)]]);
    expect(s.inert.get('f/link.tar')).toContain('mode is 120000');
    expect(s.inert.get('f/exec.tar')).toContain('mode is 100755');
    expect(s.inert.get('f/ident.tar')).toContain('.gitattributes sets ident');
    expect(s.inert.get('f/dirty.tar')).toContain('bytes differ from the staged copy');
    expect(hashPinnable(repo.work, ['f/plain.tar'], false).inert.get('f/plain.tar')).toContain('unreviewed copy');
  });

  // Value: protects=two git paths whose names decode to the same text (an invalid UTF-8 byte reads as U+FFFD) never share a pin, so
  //   a credential in one cannot pass on the other's reviewed digest (GST-4446 review, outside voice); fails_when=a pin names a path
  //   holding U+FFFD, or a lossy-decoded path borrows a pin; why_new=pins are new; seam=bin/gstack-pregate --only secrets;
  //   no_claim=core.quotepath=false (it decodes to the same U+FFFD key, which the same refusal covers)
  test('a path whose name is not valid UTF-8 never borrows another file\'s pin', () => {
    const name = 'f/a\uFFFD.tar';
    const repo = fixture({ ...BASE_PREGATE, allowlist: [pin({ [name]: sha(TAR) })] });
    fs.mkdirSync(path.join(repo.work, 'f'), { recursive: true });
    fs.writeFileSync(path.join(repo.work, name), TAR);
    fs.writeFileSync(Buffer.concat([Buffer.from(path.join(repo.work, 'f/a')), Buffer.from([0xff]), Buffer.from('.tar')]), TAR.replace(TOKEN, TOKEN.split('').reverse().join('')));
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'lossy');
    const run = secrets(repo);
    expect(run.status).not.toBe(EXIT.ok);
    expect(run.out + run.err).toContain('PREGATE_CONFIG_INVALID');
    expect(run.out + run.err).not.toContain('pin covered');
    expect(codes({ allowlist: [pin({ [name]: DIGEST })] })).toEqual([`PREGATE_CONFIG_INVALID:allowlist[0].files[${JSON.stringify(name)}]`]);
  });

  // Value: protects=an untracked file over 4 MiB is now scanned (it was skipped without a word), so a credential in it fails;
  //   fails_when=the old silent skip returns; why_new=F17 (GST-4446 review); seam=bin/gstack-pregate --only secrets;
  //   no_claim=the 64 MiB not-scanned path (same branch, size only)
  test('an untracked file over 4 MiB holding a credential fails', () => {
    const repo = fixture(BASE_PREGATE);
    fs.writeFileSync(path.join(repo.work, 'big.txt'), 'filler line\n'.repeat(400_000) + `${KV}\n`);
    expect(secrets(repo).status).toBe(EXIT.fail);
    expect(row(repo).lines.join('\n')).toContain('big.txt');
  });
});

describe('gstack-pregate pin', () => {
  // Value: protects=pin prints evidence and an entry whose digest the check accepts; refuses an untracked file, a path outside the
  //   repo, and a provider-format key without --accept; fails_when=the printed entry does not validate or cover the file, or a
  //   live-key shape is pinned silently; why_new=the verb is new (GST-4446 C1, E1); seam=bin/gstack-pregate pin; no_claim=--into
  //   merging beyond one entry
  test('prints a validating entry with evidence; refuses untracked files and unaccepted provider keys', () => {
    const repo = fixture(BASE_PREGATE);
    commit(repo, { 'fixtures/c0.tar': TAR, 'fixtures/keys.txt': `aws_access_key_id = ${AWS}\n` });
    const run = (args: string[]) => runBin(repo, 'gstack-pregate', ['pin', ...args]);
    const ok = run(['fixtures/c0.tar', '--source', 'example/upstream@0123abcd', '--reason', 'placeholders']);
    expect(ok.status).toBe(EXIT.ok);
    expect(ok.out).toContain('PIN_EVIDENCE: env.kv 1 in 1 file');
    expect(ok.out).not.toContain(TOKEN);
    const entry = JSON.parse(ok.out.split('\n').find(l => l.startsWith('PIN_ENTRY: '))!.slice('PIN_ENTRY: '.length));
    expect(entry).toEqual({ findings: ['env.kv'], files: { 'fixtures/c0.tar': sha(TAR) }, source: 'example/upstream@0123abcd', reason: 'placeholders' });
    expect(codes({ allowlist: [entry] })).toEqual([]);
    const live = run(['fixtures/keys.txt', '--source', 's', '--reason', 'r']);
    expect(live.status).toBe(EXIT.refused);
    expect(live.err).toContain('--accept aws.access_key');
    expect(live.err).toContain('fixtures/keys.txt (aws.access_key)');
    expect(live.err).toMatch(/\(PREGATE_PIN_REFUSED; \S*docs\/troubleshooting\.md#pregate-pin-refused\)/);
    expect(run(['fixtures/keys.txt', '--source', 's', '--reason', 'r', '--accept', 'aws.access_key']).status).toBe(EXIT.ok);
    fs.writeFileSync(path.join(repo.work, 'fixtures/new.tar'), TAR);
    const untracked = run(['fixtures/new.tar', '--source', 's', '--reason', 'r']);
    expect(untracked.status).toBe(EXIT.refused);
    expect(untracked.err).toContain('git does not track it');
    expect(run(['../outside.tar', '--source', 's', '--reason', 'r']).err).toContain('outside the repository');
    expect(run(['fixtures/c0.tar', '--reason', 'r']).status).toBe(EXIT.usage);
  });

  // Value: protects=an evidence line never prints another finding's value: the context before a finding is masked from the
  //   first other finding that starts earlier on the same line (GST-4446 review, outside voice and targeted reader);
  //   fails_when=two previews on one line rebuild a value; why_new=pin evidence is new; seam=lib/pregate/pins.ts maskedPreview;
  //   no_claim=the first four characters of each value (shown by design)
  test('a preview never shows the tail of an earlier finding on the same line', () => {
    const line = `DB_PASS${'WORD'}=${TOKEN} DB_URL=${['postgres:/', '/admin:x', '@h/db'].join('')}`;
    const first = line.indexOf(TOKEN) + 1;
    const second = line.indexOf('postgres') + 1;
    expect(maskedPreview(line, second)).toContain(TOKEN.slice(-8));
    const masked = maskedPreview(line, second, [first, second]);
    expect(masked).not.toContain(TOKEN.slice(4, 8));
    expect(masked).toBe('*'.repeat(16) + 'post****');
    expect(maskedPreview(line, first, [first, second])).toBe(`DB_PASS${'WORD'}=${TOKEN.slice(0, 4)}****`);
  });
});
