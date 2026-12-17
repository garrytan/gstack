/**
 * Versions at release (docs/ship-policy.md#release-stamp): gstack-restamp --release folds every fragment on the base
 * under base + their bump, classifyRelease accepts exactly that stamp, gstack-release-stamp open pushes it as
 * release/<version> and opens its PR, the Version Gate passes it, and land --pin merges it without a receipt.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyRelease, openRelease, releaseNoteLines } from '../lib/release-stamp';
import { extractChangelogEntries, foldIntoUnreleased, parseFragment, releaseNoteLead, stripInternalIssueCodes, validateReleaseNoteBullet, validateReleaseNoteBullets } from '../lib/changelog-fragments';
import { checkBodyShape, visibleOpening } from '../lib/pr-body-shape';
import { DEFAULT_TERMS } from '../lib/plain-title';
import { sectionText } from '../lib/squash-message';
import { loadPolicyFromBase, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { classifyTrainHead } from '../crew/lib/version-gate-train';
import { BASE_POLICY, cleanup, makeFixtureRepo, readFile, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const POLICY = { ...BASE_POLICY, changelog_fragments: { dir: 'changelog.d', required_checks: ['free-tests'] }, merge: 'direct', min_gstack_version: MERGE_KEY_VERSION };
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

/** A fixture whose main carries two landed fragments (one bump: minor) and a tentative stamp_paths mention, like PRs landed unstamped under merge: direct. */
function landed(fragments: Record<string, string> = { 'a.md': '- a change\n', 'b.md': '---\nbump: minor\n---\n- b feature\n' }, opts: { policy?: Record<string, unknown>; version?: string } = {}): FixtureRepo {
  const repo = makeFixtureRepo({ policy: opts.policy ?? POLICY, version: opts.version, prefix: 'gstack-release-stamp-fx-' });
  repos.push(repo);
  fs.mkdirSync(path.join(repo.work, 'changelog.d'), { recursive: true });
  for (const [name, body] of Object.entries(fragments)) fs.writeFileSync(path.join(repo.work, 'changelog.d', name), body);
  fs.writeFileSync(path.join(repo.work, 'docs', 'feature.md'), 'since: 1.2.9.0\n');
  fs.writeFileSync(path.join(repo.work, 'feature.txt'), 'product\n');
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'land unstamped PRs');
  repo.git('push', '-q', 'origin', 'main');
  repo.git('checkout', '-q', '--detach', 'origin/main');
  return repo;
}
/** Real changelog.d fragments, byte for byte: v1.103.2.0's five (#4785) and gbrain d7278e4c's one that quotes its own VERSION (GBRA-784). */
const realFragments = (dir: string): Record<string, string> => Object.fromEntries(fs.readdirSync(path.join(import.meta.dir, 'fixtures', 'release-stamp', dir)).sort().map(f => [f, fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'release-stamp', dir, f), 'utf8')]));
const sectionOf = (cl: string, version: string) => cl.slice(cl.indexOf(`## [${version}]`), cl.indexOf('\n## [', cl.indexOf(`## [${version}]`) + 1));
const policyOf = (repo: FixtureRepo) => { const l = loadPolicyFromBase(repo.work, 'main'); if ('detail' in l && !('policy' in l)) throw new Error('no policy'); return (l as any).policy; };
function stampRelease(repo: FixtureRepo): string {
  const r = runBin(repo, 'gstack-restamp', ['--release', '--base', 'main', '--allow-repo-commands']);
  expect(r.status).toBe(0);
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'release');
  return repo.git('rev-parse', 'HEAD');
}

describe('gstack-restamp --release', () => {
  test('folds every fragment on the base under base + their bump, regenerates outputs and moves the tentative mention', () => {
    const repo = landed();
    const r = runBin(repo, 'gstack-restamp', ['--release', '--base', 'main', '--allow-repo-commands']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('STAMP_VERSION: 1.3.0.0');
    expect(readFile(repo, 'VERSION').trim()).toBe('1.3.0.0');
    expect(JSON.parse(readFile(repo, 'package.json')).version).toBe('1.3.0');
    const cl = readFile(repo, 'CHANGELOG.md');
    expect(cl).toMatch(/## \[1\.3\.0\.0\] - \d{4}-\d{2}-\d{2}\n\n- a change\n\n- b feature\n/);
    expect(cl).toContain('## [1.2.3.0] - 2026-10-01\n\n- base release');
    expect(fs.existsSync(path.join(repo.work, 'changelog.d', 'a.md'))).toBe(false);
    expect(fs.existsSync(path.join(repo.work, 'changelog.d', 'b.md'))).toBe(false);
    expect(readFile(repo, 'generated/digest.md')).toBe('# digest v1.3.0.0\nbody\n');
    expect(readFile(repo, 'docs/feature.md')).toBe('since: 1.3.0.0\n');
    expect(readFile(repo, 'docs/notes.md')).toContain('Previous release v1.2.3.0.');
  });

  // Value: protects=fragment prose that quotes the version being released from is copied byte for byte, even where the
  //   CHANGELOG is a stamp file; fails_when=the stamp_paths stage moves "v0.60.769.0" in the folded prose to the new
  //   version (GBRA-784, gbrain d7278e4c); seam=gstack-restamp --release on a gbrain-shaped policy
  test('a fragment quoting the current version keeps its prose byte for byte when the CHANGELOG is a stamp file', () => {
    const fragments = realFragments('gbrain-d7278e4c');
    const repo = landed(fragments, { version: '0.60.769.0', policy: { ...POLICY, stamp_files: ['VERSION', 'package.json', 'package-lock.json', 'CHANGELOG.md'] } });
    const base = repo.git('rev-parse', 'origin/main');
    const head = stampRelease(repo);
    expect(readFile(repo, 'VERSION').trim()).toBe('0.60.770.0');
    const section = sectionOf(readFile(repo, 'CHANGELOG.md'), '0.60.770.0');
    expect(section).toContain('- Correction to the v0.60.769.0 note on `file_drift` holds:');
    expect(section).not.toContain('v0.60.770.0');
    const body = fragments['capy-ghost-pages-move-evidence.md']!.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
    expect(section).toContain(body);
    expect(classifyRelease({ repoRoot: repo.work, policy: policyOf(repo), mergeBase: base, head })).toMatchObject({ ok: true });
  });

  // Value: protects=a release section names each subsection once; fails_when=two fragments that each carry
  //   "### For contributors" leave the heading twice in the new section (#4785); seam=gstack-restamp --release
  test('fragments that share a subsection heading fold under one copy of it, after the unheaded entries', () => {
    const repo = landed(realFragments('v1.103.2.0'));
    const base = repo.git('rev-parse', 'origin/main');
    const head = stampRelease(repo);
    const section = sectionOf(readFile(repo, 'CHANGELOG.md'), '1.2.4.0');
    expect(section.match(/^### For contributors$/gm)).toHaveLength(1);
    const at = (text: string) => section.indexOf(text);
    expect(at('**/ship\'s instructions now match how it reviews code.**')).toBeLessThan(at('### For contributors'));
    expect(at('### For contributors')).toBeLessThan(at('- **A weekly benchmark record can no longer slip text'));
    expect(at('### For contributors')).toBeLessThan(at('- **Every stable release plan now prints'));
    expect(classifyRelease({ repoRoot: repo.work, policy: policyOf(repo), mergeBase: base, head }).ok).toBe(true);
  });

  test('takes its bump from the fragments: --bump with --release is a usage error', () => {
    const repo = landed();
    const r = runBin(repo, 'gstack-restamp', ['--release', '--bump', 'major', '--base', 'main', '--allow-repo-commands']);
    expect(r.status).not.toBe(0);
    expect(r.err).toContain('drop --bump');
    expect(readFile(repo, 'VERSION').trim()).toBe('1.2.3.0');
  });

  test('refuses off a clean checkout of origin/<base>, and with no fragment to release', () => {
    const repo = landed();
    repo.git('checkout', '-q', '-b', 'side');
    fs.writeFileSync(path.join(repo.work, 'side.txt'), 'x\n');
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'side');
    const off = runBin(repo, 'gstack-restamp', ['--release', '--base', 'main', '--allow-repo-commands']);
    expect(off.status).not.toBe(0);
    expect(off.err).toContain('RELEASE_STAMP_INVALID');
    expect(readFile(repo, 'VERSION').trim()).toBe('1.2.3.0');
    const empty = landed({});
    const none = runBin(empty, 'gstack-restamp', ['--release', '--base', 'main', '--allow-repo-commands']);
    expect(none.status).not.toBe(0);
    expect(none.err).toContain('RELEASE_STAMP_EMPTY');
  });
});

describe('classifyRelease and the Version Gate', () => {
  test('accept exactly the release stamp of the merge base', () => {
    const repo = landed();
    const base = repo.git('rev-parse', 'origin/main');
    const head = stampRelease(repo);
    expect(classifyRelease({ repoRoot: repo.work, policy: policyOf(repo), mergeBase: base, head })).toEqual({ ok: true, version: '1.3.0.0', fragments: ['changelog.d/a.md', 'changelog.d/b.md'] });
    expect(classifyTrainHead({ repoRoot: repo.work, baseRef: 'main', head })).toEqual({ kind: 'release', version: '1.3.0.0', fragments: 2 });
  });

  test.each([
    ['a product change rides along', (w: string) => fs.writeFileSync(path.join(w, 'feature.txt'), 'sneaked\n'), 'feature.txt'],
    ['a fragment stays unfolded', (w: string) => fs.writeFileSync(path.join(w, 'changelog.d', 'a.md'), '- a change\n'), 'changelog.d/a.md'],
    ['the CHANGELOG entry is edited', (w: string) => fs.writeFileSync(path.join(w, 'CHANGELOG.md'), fs.readFileSync(path.join(w, 'CHANGELOG.md'), 'utf8').replace('- a change', '- a rewritten change')), 'CHANGELOG.md'],
    ['the release output is hand-edited', (w: string) => fs.writeFileSync(path.join(w, 'generated', 'digest.md'), '# digest v1.3.0.0\nedited\n'), 'generated/digest.md'],
    ['package.json keeps the old version', (w: string) => fs.writeFileSync(path.join(w, 'package.json'), fs.readFileSync(path.join(w, 'package.json'), 'utf8').replace('"version": "1.3.0"', '"version": "1.2.3"')), 'package.json'],
    ['the CHANGELOG heading names another version', (w: string) => fs.writeFileSync(path.join(w, 'CHANGELOG.md'), fs.readFileSync(path.join(w, 'CHANGELOG.md'), 'utf8').replace('## [1.3.0.0]', '## [9.0.0.0]')), 'CHANGELOG.md'],
    ['two released sections swap their entries', (w: string) => fs.writeFileSync(path.join(w, 'CHANGELOG.md'), fs.readFileSync(path.join(w, 'CHANGELOG.md'), 'utf8').replace('- base release\n', '\0').replace('- older\n', '- base release\n').replace('\0', '- older\n')), 'rewrites the released section(s) 1.2.3.0'],
    ['the release output is deleted', (w: string) => fs.rmSync(path.join(w, 'generated', 'digest.md')), 'generated/digest.md'],
    ['the release output keeps the old version', (w: string) => fs.writeFileSync(path.join(w, 'generated', 'digest.md'), '# digest v1.2.3.0\nbody\n'), 'generated/digest.md'],
    ['the version is not base + the fragments\' bump', (w: string) => fs.writeFileSync(path.join(w, 'VERSION'), '1.4.0.0\n'), 'is 1.3.0.0'],
  ])('refuse a release head where %s', (_name, tamper, named) => {
    const repo = landed();
    const base = repo.git('rev-parse', 'origin/main');
    runBin(repo, 'gstack-restamp', ['--release', '--base', 'main', '--allow-repo-commands']);
    tamper(repo.work);
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'release');
    const head = repo.git('rev-parse', 'HEAD');
    const v = classifyRelease({ repoRoot: repo.work, policy: policyOf(repo), mergeBase: base, head });
    expect(v.ok).toBe(false);
    expect((v as { reason: string }).reason).toContain(named);
    const gate = classifyTrainHead({ repoRoot: repo.work, baseRef: 'main', head });
    expect(gate.kind).toBe('invalid');
    expect((gate as { reason: string }).reason).toContain('RELEASE_STAMP_INVALID');
  });

});

describe('gstack-release-stamp open', () => {
  test('pushes release/<version> stamped from origin/main and opens its PR', () => {
    const repo = landed();
    repo.git('checkout', '-q', '-b', 'elsewhere');
    const calls: string[][] = [];
    const r = openRelease({ repoRoot: repo.work, base: 'main', gh: (args) => { calls.push(args); return { ok: true, out: args[1] === 'list' ? '' : 'https://github.com/o/r/pull/42\n', err: '' }; } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.branch).toBe('release/1.3.0.0');
    expect(r.pr).toBe('42');
    expect(repo.git('--git-dir', repo.origin, 'rev-parse', 'refs/heads/release/1.3.0.0')).toBe(r.head!);
    expect(repo.git('--git-dir', repo.origin, 'rev-parse', 'refs/heads/main')).toBe(repo.git('rev-parse', 'origin/main'));
    expect(calls.map(a => a[1])).toEqual(['list', 'create']);
    expect(calls[1]!.slice(0, 7)).toEqual(['pr', 'create', '--base', 'main', '--head', 'release/1.3.0.0', '--title']);
    const body = calls[1]![calls[1]!.indexOf('--body') + 1]!;
    expect(checkBodyShape(body, DEFAULT_TERMS)).toEqual([]);
    expect(visibleOpening(body)[0]).toBe('v1.3.0.0 ships 2 user-visible changes, listed one per line under Release notes with the pull request that made each.');
    expect(sectionText(body, 'Release notes')).toBe('- a change\n- b feature');
    expect(r.lines.join('\n')).toContain('NEXT: gstack-ship-queue land --pr 42 --pin ' + r.head);
    expect(classifyRelease({ repoRoot: repo.work, policy: policyOf(repo), mergeBase: repo.git('rev-parse', 'origin/main'), head: r.head! }).ok).toBe(true);
    expect(repo.git('branch', '--show-current')).toBe('elsewhere');
    expect(repo.git('worktree', 'list').split('\n')).toHaveLength(1);
  });

  // GSTA-643 list: on Capy gh signs in as the owner, so open hands the release PR to the host's PR tool instead of gh pr create.
  // Value: protects=the release PR counts and lists changes, never subsection headings; fails_when=v1.103.2.0's two
  //   "### For contributors" headings count as changes and the body says 7 instead of 5 (#4785); seam=openRelease with a gh stub
  test('the release notes count changes, not the subsection headings fragments carry', () => {
    const repo = landed(realFragments('v1.103.2.0'));
    const calls: string[][] = [];
    const r = openRelease({ repoRoot: repo.work, base: 'main', gh: (args) => { calls.push(args); return { ok: true, out: args[1] === 'list' ? '' : 'https://github.com/o/r/pull/45\n', err: '' }; } });
    expect(r.ok).toBe(true);
    const body = calls[1]![calls[1]!.indexOf('--body') + 1]!;
    expect(visibleOpening(body)[0]).toBe('v1.2.4.0 ships 5 user-visible changes, listed one per line under Release notes with the pull request that made each.');
    expect(sectionText(body, 'Release notes').split('\n')).toEqual([
      '- make-pdf no longer lets a NUL character hide an `onerror` handler, a `javascript:` link or a `<script>` tag from its sanitizer.',
      '- After a blocking fix, /ship\'s second review round is always a full review whose every reader is recorded with the pass, instead of a narrower re-check whose result could go missing.',
      '- /ship\'s instructions now match how it reviews code.',
      '- A weekly benchmark record can no longer slip text into the release job\'s log through its error messages, or lose a model row to an odd model name.',
      '- Every stable release plan now prints the weekly benchmark\'s result, so you can see whether this week\'s gstack measurably fixes more or fewer bugs than the current stable release.',
    ]);
  });

  test('an empty heading line drops only itself from the release notes', () => {
    const repo = landed({ 'a.md': '###\n- **The only change.** More words.\n' });
    const calls: string[][] = [];
    expect(openRelease({ repoRoot: repo.work, base: 'main', gh: (args) => { calls.push(args); return { ok: true, out: args[1] === 'list' ? '' : 'https://github.com/o/r/pull/46\n', err: '' }; } }).ok).toBe(true);
    expect(sectionText(calls[1]![calls[1]!.indexOf('--body') + 1]!, 'Release notes')).toBe('- The only change.');
  });

  test('on Capy, open pushes the release branch and hands the PR to the host tool without gh pr create', () => {
    const repo = landed();
    const state = fs.mkdtempSync(path.join(repo.work, '..', 'state-'));
    const calls: string[][] = [];
    const r = openRelease({ repoRoot: repo.work, base: 'main', env: { GSTACK_CAPY: '1', GSTACK_STATE_ROOT: state }, gh: (args) => {
      calls.push(args);
      if (args[0] === 'repo') return { ok: true, out: JSON.stringify({ nameWithOwner: 'o/r', url: 'https://github.com/o/r' }), err: '' };
      return { ok: true, out: '', err: '' };
    } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(calls.map(a => a.slice(0, 2).join(' '))).toEqual(['pr list', 'repo view']);
    expect(repo.git('--git-dir', repo.origin, 'rev-parse', 'refs/heads/release/1.3.0.0')).toBe(r.head!);
    const handed = r.lines.find(l => l.startsWith('HOST_PUBLISH: '))!;
    expect(handed).toStartWith('HOST_PUBLISH: pr-create new repo=o/r base=main head=release/1.3.0.0 title-file=');
    const file = (part: string) => fs.readFileSync(new RegExp(` ${part}-file=(\\S+)`).exec(handed)![1]!, 'utf8');
    expect(file('title')).toBe('v1.3.0.0 release');
    expect(sectionText(file('body'), 'Release notes')).toBe('- a change\n- b feature');
    expect(r.lines.at(-1)).toBe('NEXT: gstack-ship-queue land --pr <n> --pin ' + r.head + ' once the PR the host opens has green checks');
  });

  test('a fork PR on release/<version> is never reused: open lists same-repo heads only and opens its own PR', () => {
    const repo = landed();
    const calls: string[][] = [];
    const fork = [{ url: 'https://github.com/fork/r/pull/9', isCrossRepository: true }];
    const r = openRelease({ repoRoot: repo.work, base: 'main', gh: (args) => {
      calls.push(args);
      if (args[1] !== 'list') return { ok: true, out: 'https://github.com/o/r/pull/43\n', err: '' };
      const jq = args[args.indexOf('--jq') + 1] ?? '';
      return { ok: true, out: jq.includes('select(.isCrossRepository | not)') ? '' : fork[0]!.url + '\n', err: '' };
    } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pr).toBe('43');
    expect(calls.map(a => a[1])).toEqual(['list', 'create']);
  });

  test('a checkout with node_modules commits only the stamp, and opening again at the same base replaces the release branch', () => {
    const repo = landed();
    fs.writeFileSync(path.join(repo.work, '.gitignore'), 'node_modules/\n');
    repo.git('add', '.gitignore');
    repo.git('commit', '-q', '-m', 'ignore node_modules');
    repo.git('push', '-q', 'origin', 'HEAD:refs/heads/main');
    fs.mkdirSync(path.join(repo.work, 'node_modules'));
    const gh = () => ({ ok: true, out: 'https://github.com/o/r/pull/43\n', err: '' });
    const first = openRelease({ repoRoot: repo.work, base: 'main', gh });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(repo.git('show', '--name-only', '--format=', first.head!).split('\n')).not.toContain('node_modules');
    expect(classifyRelease({ repoRoot: repo.work, policy: policyOf(repo), mergeBase: repo.git('rev-parse', 'origin/main'), head: first.head! }).ok).toBe(true);
    const again = openRelease({ repoRoot: repo.work, base: 'main', gh, now: new Date('2030-01-02T00:00:00Z') });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(repo.git('--git-dir', repo.origin, 'rev-parse', 'refs/heads/' + again.branch)).toBe(again.head!);
    expect(repo.git('branch', '--list', 'release/*')).toBe('');
  });

  // Value: protects=a reopen that force-pushes a new stamp also rewrites the open release PR's body, so its change count, notes, base and
  //   land pin match the pushed head; fails_when=the open PR keeps the old body (GSTA-677 on #4573); seam=openRelease with a gh stub
  test('reopening at a moved base rewrites the open release PR\'s body to the new stamp', () => {
    const repo = landed();
    const calls: string[][] = [];
    const r = openRelease({ repoRoot: repo.work, base: 'main', gh: (args) => { calls.push(args); return { ok: true, out: 'https://github.com/o/r/pull/44\n', err: '' }; } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(calls.map(a => a.slice(0, 3))).toEqual([['pr', 'list', '--head'], ['pr', 'edit', 'https://github.com/o/r/pull/44']]);
    const body = calls[1]![calls[1]!.indexOf('--body') + 1]!;
    expect(body).toContain(`--pin ${r.head}`);
    expect(sectionText(body, 'Release notes')).toBe('- a change\n- b feature');
    const refused = openRelease({ repoRoot: repo.work, base: 'main', now: new Date('2030-01-02T00:00:00Z'), gh: (args) => (args[1] === 'edit' ? { ok: false, out: '', err: 'HTTP 502' } : { ok: true, out: 'https://github.com/o/r/pull/44\n', err: '' }) });
    expect(refused).toMatchObject({ ok: false, code: 'RELEASE_STAMP_INVALID' });
  });

  test('on Capy, a reopen hands the new body to the host tool without gh pr edit', () => {
    const repo = landed();
    const state = fs.mkdtempSync(path.join(repo.work, '..', 'state-'));
    const calls: string[][] = [];
    const r = openRelease({ repoRoot: repo.work, base: 'main', env: { GSTACK_CAPY: '1', GSTACK_STATE_ROOT: state }, gh: (args) => {
      calls.push(args);
      if (args[0] === 'repo') return { ok: true, out: JSON.stringify({ nameWithOwner: 'o/r', url: 'https://github.com/o/r' }), err: '' };
      return { ok: true, out: 'https://github.com/o/r/pull/44\n', err: '' };
    } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(calls.map(a => a.slice(0, 2).join(' '))).toEqual(['pr list', 'repo view']);
    const handed = r.lines.find(l => l.startsWith('HOST_PUBLISH: '))!;
    expect(handed).toStartWith('HOST_PUBLISH: pr-body 44 repo=o/r');
    const body = fs.readFileSync(/ body-file=(\S+)/.exec(handed)![1]!, 'utf8');
    expect(body).toContain(`--pin ${r.head}`);
    expect(r.lines).toContain('RELEASE_PR: #44 https://github.com/o/r/pull/44');
  });

  test('--dry-run creates nothing; an empty base is refused', () => {
    const repo = landed();
    const dry = openRelease({ repoRoot: repo.work, base: 'main', dryRun: true, gh: () => { throw new Error('no gh in a dry run'); } });
    expect(dry.ok).toBe(true);
    expect(repo.git('--git-dir', repo.origin, 'branch', '--list', 'release/*')).toBe('');
    const empty = landed({});
    const none = openRelease({ repoRoot: empty.work, base: 'main', gh: () => { throw new Error('no gh when empty'); } });
    expect(none.ok).toBe(false);
    expect((none as { code: string }).code).toBe('RELEASE_STAMP_EMPTY');
  });

  test('validateReleaseNoteBullet accepts valid bullets including escaped and double-backtick code spans and rejects empty or half-formed bullets', () => {
    expect(validateReleaseNoteBullet('- Fix zsh status abort in egress helper. (#5484)')).toBeNull();
    expect(validateReleaseNoteBullet('- /autoplan under restrictive `umask 0077`: Accept owner-readable files. (#5476)')).toBeNull();
    expect(validateReleaseNoteBullet('- Fix rendering of \\` in docs. (#5491)')).toBeNull();
    expect(validateReleaseNoteBullet('- Preserve literal `` ` `` inside double-backtick code spans. (#5492)')).toBeNull();
    expect(validateReleaseNoteBullet('- Support `**` globs in `src/**/*.ts`. (#5493)')).toBeNull();
    expect(validateReleaseNoteBullet('- ' + releaseNoteLead('**Support `foo.**` glob.** More.'))).toBeNull();
    expect(releaseNoteLead('**Support `foo.**` glob.** More.')).toBe('Support `foo.**` glob.');
    expect(validateReleaseNoteBullet('- ' + releaseNoteLead('**Unclosed bold title'))).toContain('"**"');
    expect(validateReleaseNoteBullet('- ' + releaseNoteLead('Fixed **broken bold in prose.'))).toContain('"**"');
    for (const bad of [
      '- ',
      '- (#42)',
      '- ([#42](https://github.com/o/r/pull/42))',
      '- :',
      '- —',
      '- Scoped CI path filters: (#5533)',
      '- /autoplan under restrictive `umask 0077`: (#5476)',
      '- : missing title before colon',
      '- Dangling separator —',
      '- Unclosed `backtick here',
      '- Unclosed ``double` backtick span',
      '- Escaped slash before unclosed \\\\`backtick',
      '- Stray **bold marker',
      '- 10.',
      '- 1.',
    ]) {
      expect(validateReleaseNoteBullet(bad), `expected rejection for ${JSON.stringify(bad)}`).not.toBeNull();
    }
    expect(validateReleaseNoteBullets(['- Valid release note line. (#1)', '- Half-formed title: (#2)'])).toHaveLength(1);
  });

  test('releaseNoteLines extracts full first sentences for bold-colon labels and drops colon-ended intro lead-ins', () => {
    const repo = landed({
      'a-umask.md': '- **/autoplan under restrictive `umask 0077`:** Accept owner-readable read-only files instead of requiring 0444. Extra detail.\n',
      'b-aside.md': '### Fixed\n- **Aside private-CDP compatibility**: Stop calling private Aside CDP methods on newer releases. More context.\n',
      'c-multi.md': 'Fix three reliability issues across CLI and inline review:\n\n- **Shell compatibility:** Remove process substitutions from preludes.\n- **Checklist routing:** Route inline mode through Step 2.\n',
      'd-backticks.md': '- Fix rendering of \\` and preserve `` ` `` inside double-backtick spans. Extra detail.\n',
      'e-rich.md': [
        '- Support `**` globs in `src/**/*.ts`. Extra detail.',
        'Measured before and after:',
        '',
        '| Metric | Value |',
        '|---|---|',
        '| Latency | 10ms |',
        '',
        '---',
        '',
        '1. **Artifact order.** Fixed sort.',
        '10. Fixed timeout during retry.',
        '',
        '```foo``` now parses cleanly.',
        '',
        '~~~~md',
        '```sh',
        'echo broken:',
        '```',
        '~~~~',
        '',
        '###',
        '- Fixed bare heading handling.',
        '- Fix when',
        '  <repo>/.gstack exists and <https://example.com> links work.',
        '<!--',
        'internal maintainer comment',
        '-->',
        '<details>',
        '<summary>Raw logs</summary>',
        '```html',
        '<details>',
        '```',
        'Mentions `<details>` inline.',
        '<!--',
        '### Heading inside comment',
        '-->',
        '### Technical details inside details',
        'hidden detail line',
        '</details>',
        '- Renamed package scripts before removal:',
        '',
        '| Old | New |',
        '|---|---|',
        '| a | b |',
        '',
        '<details>',
        '<!-- note with ` unpaired backtick -->',
        '</details>',
        '<details><summary>Fix `tick</summary>body</details>',
        '<!-- one --> <!-- two',
        'still hidden inside chained comment',
        '-->',
        '- Added support for **these options: **',
        '',
        '```sh',
        'foo --bar',
        '```',
        '',
        '- Fixed crash (**TRACK-1234**).',
        '- Fixed leak *(TRACK-5678)*.',
        '- Fixed race _(TRACK-9012)_.',
        '- Preserve `*(TRACK-1111)*` and `Helper (TRACK-2222)` in code spans.',
        '',
      ].join('\n'),
    });
    const base = repo.git('rev-parse', 'origin/main');
    const lines = releaseNoteLines(repo.work, base, [
      'changelog.d/a-umask.md',
      'changelog.d/b-aside.md',
      'changelog.d/c-multi.md',
      'changelog.d/d-backticks.md',
      'changelog.d/e-rich.md',
    ]);
    expect(validateReleaseNoteBullets(lines)).toEqual([]);
    expect(lines).toEqual([
      '- /autoplan under restrictive `umask 0077`: Accept owner-readable read-only files instead of requiring 0444.',
      '- Aside private-CDP compatibility: Stop calling private Aside CDP methods on newer releases.',
      '- Shell compatibility: Remove process substitutions from preludes.',
      '- Checklist routing: Route inline mode through Step 2.',
      '- Fix rendering of \\` and preserve `` ` `` inside double-backtick spans.',
      '- Support `**` globs in `src/**/*.ts`.',
      '- Artifact order.',
      '- Fixed timeout during retry.',
      '- ```foo``` now parses cleanly.',
      '- Fixed bare heading handling.',
      '- Fix when <repo>/.gstack exists and <https://example.com> links work.',
      '- Renamed package scripts before removal',
      '- Added support for these options',
      '- Fixed crash.',
      '- Fixed leak.',
      '- Fixed race.',
      '- Preserve `*(TRACK-1111)*` and `Helper (TRACK-2222)` in code spans.',
    ]);
  }, 15_000);

  test('changelog parser, stripInternalIssueCodes, and bullet validator handle edge cases deterministically', () => {
    // Direct stripInternalIssueCodes coverage across emphasis wrappers, code spans, escapes, and large whitespace.
    for (const [input, expected] of [
      ['Fixed bug **(TRACK-123)**.', 'Fixed bug.'],
      ['Fixed bug ***(TRACK-123)***.', 'Fixed bug.'],
      ['Fixed bug ___(TRACK-123)___.', 'Fixed bug.'],
      ['Fixed bug **_(TRACK-123)_**.', 'Fixed bug.'],
      ['Fixed bug _**(TRACK-123)**_.', 'Fixed bug.'],
      ['Fixed bug *__(TRACK-123)__*.', 'Fixed bug.'],
      ['Fixed bug __*(TRACK-123)*__.', 'Fixed bug.'],
      ['Fixed bug _(TRACK-123)_.', 'Fixed bug.'],
      ['Fixed bug __(TRACK-123)__.', 'Fixed bug.'],
      ['Fixed bug *(TRACK-123)*.', 'Fixed bug.'],
      ['Fixed bug (TRACK-123).', 'Fixed bug.'],
      ['Keep `(TRACK-123)` and `*(TRACK-456)*` in code (TRACK-789).', 'Keep `(TRACK-123)` and `*(TRACK-456)*` in code.'],
      ['Keep (CVE-2026-1234) and (GHSA-1234).', 'Keep (CVE-2026-1234) and (GHSA-1234).'],
      ['Unpaired ` tick before (TRACK-999).', 'Unpaired ` tick before.'],
      ['Escaped \` tick before (TRACK-999).', 'Escaped \` tick before.'],
    ] as const) {
      expect(stripInternalIssueCodes(input), input).toBe(expected);
    }
    const t0 = Date.now();
    expect(stripInternalIssueCodes(' '.repeat(64 * 1024) + 'ok (TRACK-1)').trim()).toBe('ok');
    expect(Date.now() - t0).toBeLessThan(1_000);

    // CommonMark empty comments (<!--> / <!--->), Windows path inside <details>, ATX heading C# preservation,
    // 4-space indented continuations, and code-span punctuation/spacing preservation.
    expect(extractChangelogEntries([
      '<!-->',
      '- After empty comment.',
      '<!--->',
      '- After triple-dash comment.',
      '<details>C:\\</details>',
      '- After Windows-path details.',
      '### Support C#',
      '- Build C# targets.',
      '    # indented comment stays continuation',
      '    > indented chevron stays continuation',
    ])).toEqual([
      { text: 'After empty comment.', heading: '' },
      { text: 'After triple-dash comment.', heading: '' },
      { text: 'After Windows-path details.', heading: '' },
      { text: 'Build C# targets. # indented comment stays continuation > indented chevron stays continuation', heading: 'Support C#' },
    ]);

    expect(releaseNoteLead('**`wave build --prs <n>@<sha>,...`** makes wave builds atomic.')).toBe(
      '`wave build --prs <n>@<sha>,...` makes wave builds atomic.',
    );
    expect(releaseNoteLead('Run `git status .` before pushing.')).toBe('Run `git status .` before pushing.');

    // All malformed bullet shapes fail validateReleaseNoteBullets deterministically.
    for (const [label, body] of [
      ['empty bullet', '- \n'],
      ['colon-only stub', '- **Scoped CI path filters:**\n'],
      ['punctuation-only bullet', '- :\n'],
      ['cross-heading colon intro', 'Highlights:\n\n### Fixed\n- Fix crash.\n'],
      ['internal-code-stripped colon stub', '- **Fix crash:** (TRACK-123)\n'],
      ['mixed-char bullet not HR', '- **\n'],
      ['unclosed bold in bullet', '- **Unclosed bold title\n'],
      ['bolded internal-code-only bullet', '- (**TRACK-1234**)\n'],
      ['bare bold label with code-span asterisk', '- **Run `foo * bar`:**\n\n```sh\necho 1\n```\n'],
      ['bare bold label colon outside ** before fence', '- **Scoped CI path filters**:\n\n```sh\necho 1\n```\n'],
    ] as const) {
      const bullets = extractChangelogEntries(body.split('\n')).map(e => {
        const lead = releaseNoteLead(e.text);
        return lead ? `- ${lead}` : '-';
      });
      expect(validateReleaseNoteBullets(bullets).length, label).toBeGreaterThan(0);
    }

    // parseFragment rejects mid-line unclosed HTML comments and <details> while allowing code-span literals.
    const okLiteral = parseFragment('changelog.d/ok-literal.md', '- Handle `<!--` and `<details>` safely.\n');
    expect('body' in okLiteral).toBe(true);
    for (const [label, text, needle] of [
      ['mid-line unclosed comment', '- Fixed parser <!-- forgotten close\n', 'unclosed HTML comment'],
      ['mid-line unclosed details', '- Added note <details> forgotten close\n', 'unclosed <details>'],
    ] as const) {
      const parsed = parseFragment('changelog.d/midline-unclosed.md', text);
      expect('code' in parsed, label).toBe(true);
      if ('code' in parsed) expect(parsed.message, label).toContain(needle);
    }

    // Mid-line multiline HTML comments and 4-space-indented <details> blocks stay synchronized across
    // parseFragment, foldIntoUnreleased (subsections), and extractChangelogEntries.
    const midA = parseFragment('changelog.d/a-mid.md', [
      '### Fixed',
      '',
      '- **Fixed auth timeout.** <!-- note:',
      '### Internal notes',
      '  details',
      '-->',
      '',
    ].join('\n'));
    const midB = parseFragment('changelog.d/b-mid.md', '### Fixed\n\n- **Fixed data corruption bug.**\n');
    expect('body' in midA && 'body' in midB).toBe(true);
    if ('body' in midA && 'body' in midB) {
      const foldedMid = foldIntoUnreleased('# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- Old.\n', [midA, midB]);
      expect(foldedMid.indexOf('-->')).toBeLessThan(foldedMid.indexOf('Fixed data corruption bug.'));
      expect(extractChangelogEntries(midA.body.split('\n'))).toEqual([
        { text: '**Fixed auth timeout.**', heading: 'Fixed' },
      ]);
    }
    const indA = parseFragment('changelog.d/a-ind.md', [
      '### Fixed',
      '',
      '- **Fixed auth timeout.**',
      '    <details>',
      '    ### Internal notes',
      '    Not a real change entry',
      '    </details>',
      '',
    ].join('\n'));
    expect('body' in indA && 'body' in midB).toBe(true);
    if ('body' in indA && 'body' in midB) {
      const foldedInd = foldIntoUnreleased('# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- Old.\n', [indA, midB]);
      expect(foldedInd.indexOf('</details>')).toBeLessThan(foldedInd.indexOf('Fixed data corruption bug.'));
      expect(extractChangelogEntries(indA.body.split('\n'))).toEqual([
        { text: '**Fixed auth timeout.**', heading: 'Fixed' },
      ]);
    }
  });

  test('openRelease fails closed before pushing when a fragment yields an empty or half-formed bullet', () => {
    const badRepo = landed({
      'bad.md': '- **Scoped CI path filters**:\n\n```sh\necho 1\n```\n',
    });
    badRepo.git('config', 'diff.noprefix', 'true');
    const dry = openRelease({ repoRoot: badRepo.work, base: 'main', dryRun: true, gh: () => { throw new Error('must fail before gh'); } });
    expect(dry.ok).toBe(false);
    if (!dry.ok) expect(dry.code).toBe('RELEASE_STAMP_INVALID');
    const res = openRelease({ repoRoot: badRepo.work, base: 'main', gh: () => { throw new Error('must fail before gh'); } });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('RELEASE_STAMP_INVALID');
      expect(res.message).toContain('malformed bullet');
    }
    expect(badRepo.git('--git-dir', badRepo.origin, 'branch', '--list', 'release/*')).toBe('');

    // Single heading-only zero-entry fragment fails closed with no release-note entries on dryRun and live openRelease.
    const emptyRepo = landed({ 'heading-only.md': '### Fixed\n' });
    const emptyDry = openRelease({ repoRoot: emptyRepo.work, base: 'main', dryRun: true, gh: () => { throw new Error('must fail before gh'); } });
    expect(emptyDry.ok).toBe(false);
    if (!emptyDry.ok) {
      expect(emptyDry.code).toBe('RELEASE_STAMP_INVALID');
      expect(emptyDry.message).toContain('no release-note entries');
    }
    const emptyLive = openRelease({ repoRoot: emptyRepo.work, base: 'main', gh: () => { throw new Error('must fail before gh'); } });
    expect(emptyLive.ok).toBe(false);
    if (!emptyLive.ok) {
      expect(emptyLive.code).toBe('RELEASE_STAMP_INVALID');
      expect(emptyLive.message).toContain('no release-note entries');
    }

    // Multi-fragment: one valid fragment + one zero-entry fragment must still fail closed on dryRun and live openRelease.
    const mixedRepo = landed({
      'good.md': '- Fixed real user issue.\n',
      'empty-heading.md': '### Fixed\n',
    });
    const mixedDry = openRelease({ repoRoot: mixedRepo.work, base: 'main', dryRun: true, gh: () => { throw new Error('must fail before gh'); } });
    expect(mixedDry.ok).toBe(false);
    if (!mixedDry.ok) expect(mixedDry.code).toBe('RELEASE_STAMP_INVALID');
    const mixedLive = openRelease({ repoRoot: mixedRepo.work, base: 'main', gh: () => { throw new Error('must fail before gh'); } });
    expect(mixedLive.ok).toBe(false);
    if (!mixedLive.ok) expect(mixedLive.code).toBe('RELEASE_STAMP_INVALID');

    // Folding a fragment with a '### ' heading inside <details> alongside another fragment keeps both entries intact.
    const fragA = parseFragment('changelog.d/a-details.md', [
      '- First real fix.',
      '<details>',
      '### Technical details',
      'internal note',
      '</details>',
      '',
    ].join('\n'));
    const fragB = parseFragment('changelog.d/b-second.md', '- Second real fix.\n');
    expect('body' in fragA && 'body' in fragB).toBe(true);
    if ('body' in fragA && 'body' in fragB) {
      const folded = foldIntoUnreleased('# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- Old.\n', [fragA, fragB]);
      const detailsEnd = folded.indexOf('</details>');
      const secondAt = folded.indexOf('- Second real fix.');
      expect(detailsEnd).toBeGreaterThan(-1);
      expect(secondAt).toBeGreaterThan(detailsEnd);
      const unreleased = folded.slice(folded.indexOf('## [Unreleased]'), folded.indexOf('## [1.0.0]'));
      expect(extractChangelogEntries(unreleased.split('\n')).map(e => e.text)).toEqual([
        'First real fix.',
        'Second real fix.',
      ]);
    }

    // parseFragment rejects unclosed code fences, HTML comments, and <details> blocks at EOF.
    for (const [label, text, needle] of [
      ['unclosed fence', '- Valid bullet.\n```sh\necho 1\n', 'unclosed code fence'],
      ['unclosed comment', '- Valid bullet.\n<!-- hidden\n', 'unclosed HTML comment'],
      ['unclosed details', '- Valid bullet.\n<details>\nhidden\n', 'unclosed <details>'],
    ] as const) {
      const parsed = parseFragment('changelog.d/unclosed.md', text);
      expect('code' in parsed, label).toBe(true);
      if ('code' in parsed) expect(parsed.message, label).toContain(needle);
    }
  }, 60_000);
});
