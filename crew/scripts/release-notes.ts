/**
 * Release notes for a cut (crew/scripts/release-cut.ts, crew/docs/release-cut.md#release-notes): every change in the
 * CHANGELOG versions a release ships, one line each, grouped under What's new, Fixes and Changes for
 * maintainers, with a link to the pull request that made it.
 *
 * A change is a top-level bullet of a version's section, or a paragraph when it is not a bullet. Its line is
 * the bullet's bold lead when that lead is a sentence, else its first sentence, with internal issue codes in
 * parentheses dropped. Its pull request is read from git (changeSources), never from its words: the commit that
 * added a version's heading folded the changelog.d fragments it deleted, in path order, so a folded version lists
 * each of those fragments' changes, as the fragment read just before the fold, with the trailing "(#N)" of the
 * squash commit that added that file there (wherever it sits, since a release can fold fragments that landed
 * before the previous one, and never a later commit that reused the file name). Changes the version holds past
 * its fragments' link the heading commit's pull request; a release commit (a "v<version> release" subject)
 * links nothing.
 * Its group comes from the heading it sits under ("### Fixed", "### Added", "### Tests" and the like, read
 * inside its fragment when it has one), else from the files its pull request touched (only tests, CI and
 * gstack's own release tooling: maintainers), else from its words (internal shipping machinery: maintainers;
 * "no longer", "again", "fix": a fix; anything else is new). A release whose own version has no entry, or a version
 * with no change, refuses the notes instead of publishing a stub or an older version's entry. Notes past NOTES_CAP
 * keep the changes that fit and send the rest to the full changelog.
 */
import { extractChangelogEntries, parseFragment, releaseNoteLead, validateReleaseNoteBullet } from '../../lib/changelog-fragments';
import type { Exception, Git } from './release-cut';

export const NOTES_CAP = 60_000;

export interface Change { text: string; heading: string }
export interface ChangelogEntry { version: string; date: string; changes: Change[] }
/** A folded fragment: the pull request whose commit added its file (null when that commit names none), the files that commit touched, its changes, and any read/parse error. */
export interface FragmentSource { pr: number | null; files: string[]; changes: Change[]; file?: string; error?: string }
/** The commit that added a version's heading: its pull request (null for a release commit), its files, and the fragments it folded in path order. */
export interface VersionSource { pr: number | null; files: string[]; fragments: FragmentSource[] }
export interface NotesSources { versions: Record<string, VersionSource>; error?: string }
export interface NotesInput { repo: string; name?: string; version: string; date: string; prevVersion: string | null; prevTag: string | null; entries: ChangelogEntry[]; hotfix: boolean; first?: boolean; exception?: Exception | null; known?: { failing: string[]; removed: string[] }; sources?: NotesSources }

const REPO_NAME_RE = /^[A-Za-z0-9._-]+$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._:-]+$/;

function repoNameFromSlug(slug: string): string | null {
  const trimmed = slug.trim();
  if (!trimmed || trimmed.startsWith('/')) return null;
  const parts = trimmed.replace(/\/+$/, '').split('/');
  if (parts.length < 2 || parts.some(p => !p || p === '.' || p === '..' || !REPO_SEGMENT_RE.test(p))) return null;
  const name = parts.at(-1)!.replace(/\.git$/i, '');
  if (!name || name === '.' || name === '..' || !REPO_NAME_RE.test(name)) return null;
  return name;
}

function repoNameFromRemote(url: string): string | null {
  const trimmed = url.trim().replace(/\/+$/, '');
  const proto = /^(?:https?|ssh|git):\/\/[^/\s]+\/(.+)$/i.exec(trimmed);
  const scp = /^[^/@:\s]+@[^/:@\s]+:\/?(.+)$/.exec(trimmed);
  const slug = proto?.[1] ?? scp?.[1];
  return slug ? repoNameFromSlug(slug) : null;
}

/** Resolve the repository's own name from a repo slug or git origin URL, or null when unresolvable. */
export function resolveRepoName(repo?: string, git?: Git): string | null {
  if (repo) {
    const fromRepo = repoNameFromRemote(repo) ?? repoNameFromSlug(repo);
    if (fromRepo) return fromRepo;
  }
  if (git) {
    const remote = git(['remote', 'get-url', 'origin']);
    const fromRemote = remote.ok ? repoNameFromRemote(remote.out) : null;
    if (fromRemote) return fromRemote;
  }
  return null;
}

/** Display name for release tags, titles, commands and notes: the target repo's own name, defaulting to gstack. */
export function releaseName(repo?: string, git?: Git): string {
  return resolveRepoName(repo, git) ?? 'gstack';
}
export type Notes = { ok: true; body: string; versions: number } | { ok: false; why: string };
type Group = 'new' | 'fix' | 'maintainers';

const GROUPS: Array<[Group, string]> = [['new', "What's new"], ['fix', 'Fixes'], ['maintainers', 'Changes for maintainers']];
export const KIND_LABEL = { security: 'Security', regression: 'Regression' } as const;
const HEADING_GROUP: Array<[RegExp, Group]> = [
  [/^(tests?|testing|ci|for contributors|contributors|internal|maintainers?|chores?|infrastructure)\b/i, 'maintainers'],
  [/^(fixed|fixes|bug ?fixes|security)\b/i, 'fix'],
  [/^(added|new|features?)\b/i, 'new'],
];
const NEUTRAL_PATH = /^(changelog\.d\/|CHANGELOG\.md$|VERSION$|package\.json$|bun\.lock$)/;
const MAINTAINER_PATH = /^(test\/|crew\/|\.github\/|evals?\/|CONTRIBUTING\.md$|TODOS\.md$|docs\/TESTING)/;
const MAINTAINER_WORDS = /\b(test suite|flaky|CI|evals?|receipts?|pregate|ship-queue|merge trains?|carry|lander|release gate|backstop|fix-checks?|stamps?|review plan|review log)\b/i;
const FIX_WORDS = /\b(no longer|again|fix(es|ed)?|broken|regression|crash(es|ed)?|bug)\b|instead of (failing|refusing|crashing|stopping)/i;
const STAMP_SUBJECT = /^v\d+(\.\d+)+ release\b/;

/** Four-part versions compare numerically, part by part. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The changes in a run of CHANGELOG lines: top-level bullets with their continuation lines, and plain paragraphs. */
export function changesIn(lines: string[]): Change[] {
  return extractChangelogEntries(lines);
}

/** Every "## [X.Y.Z.W] - date" section of a CHANGELOG with its changes. */
export function changelogEntries(text: string): ChangelogEntry[] {
  const out: ChangelogEntry[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^## \[(\d+(?:\.\d+)+)\](?: - (\S+))?/.exec(lines[i]!);
    if (!m) continue;
    let j = i + 1;
    while (j < lines.length && !lines[j]!.startsWith('## [')) j++;
    out.push({ version: m[1]!, date: m[2] ?? '', changes: changesIn(lines.slice(i + 1, j)) });
    i = j - 1;
  }
  return out;
}

/** One line for a change: its bold lead when that is a sentence, else its first sentence, markdown bold and internal codes removed. */
export function changeLine(text: string): string {
  return releaseNoteLead(text)
    .replace(/\b([Oo])utside voice/g, (_, o: string) => (o === 'O' ? 'S' : 's') + 'econd-model review');
}

function prOf(subject: string): number | null {
  const squash = /\(#(\d+)\)\s*$/.exec(subject);
  const merge = /^Merge pull request #(\d+)/.exec(subject);
  return squash ? Number(squash[1]) : merge ? Number(merge[1]) : null;
}

/**
 * The pull requests behind the versions whose headings were added in from..to along main's first-parent history: for
 * each, the commit that added its "## [version]" heading and the changelog.d fragments that commit deleted, each read
 * as it stood just before that commit, with the pull request of the commit that added that file. No from (a first
 * release) reads nothing.
 */
export function changeSources(git: Git, from: string | null, to: string): NotesSources {
  const out: NotesSources = { versions: {} };
  if (!from) return out;
  const range = ['--first-parent', '--diff-merges=first-parent', '--no-renames', from + '..' + to];
  const log = git(['log', '--format=%x00%H%x09%s', '--name-status', ...range]);
  if (!log.ok) return { versions: {}, error: 'git log --name-status failed' };
  const commits = new Map<string, { pr: number | null; stamp: boolean; files: string[]; folded: string[] }>();
  for (const block of log.out.split('\0').filter(b => b.trim())) {
    const [head, ...rest] = block.split('\n');
    const [sha, subject = ''] = head!.split('\t');
    const status = rest.filter(l => l.trim()).map(l => l.split('\t'));
    const folded = status.filter(([kind, file]) => kind === 'D' && /^changelog\.d\/[^/]+\.md$/.test(file!) && file !== 'changelog.d/README.md').map(([, file]) => file!).sort();
    commits.set(sha!, { pr: prOf(subject), stamp: STAMP_SUBJECT.test(subject), files: status.map(s => s.at(-1)!), folded });
  }
  const fragment = (fold: string, file: string): FragmentSource => {
    const added = git(['log', '-1', '--no-patch', '--first-parent', '--diff-merges=first-parent', '--diff-filter=A', '--format=%H%x09%s', fold + '^', '--', file]);
    if (!added.ok) {
      return { pr: null, files: [], changes: [], file, error: 'git log --diff-filter=A for ' + file + ' failed' };
    }
    const [sha, subject = ''] = added.out.split('\t');
    const pr = sha ? prOf(subject) : null;
    const filesRes = sha ? git(['show', '--diff-merges=first-parent', '--no-renames', '--format=', '--name-only', sha]) : null;
    if (filesRes && !filesRes.ok) {
      return { pr, files: [], changes: [], file, error: 'git show --name-only ' + sha + ' failed' };
    }
    const files = filesRes ? filesRes.out.split('\n').filter(Boolean) : [];
    const shown = git(['show', fold + '^:' + file]);
    if (!shown.ok) {
      return { pr, files, changes: [], file, error: 'git show ' + fold + '^:' + file + ' failed' };
    }
    const parsed = parseFragment(file, shown.out);
    if (!('body' in parsed)) {
      return { pr, files, changes: [], file, error: parsed.message };
    }
    return { pr, files, changes: changesIn(parsed.body.split('\n')), file };
  };
  const headings = git(['log', '--format=%x00%H', '-p', '--unified=0', ...range, '--', 'CHANGELOG.md']);
  if (!headings.ok) return { versions: {}, error: 'git log -p CHANGELOG.md failed' };
  for (const block of headings.out.split('\0').filter(b => b.trim())) {
    const sha = block.slice(0, 40);
    const c = commits.get(sha);
    if (!c) continue;
    for (const m of block.matchAll(/^\+## \[(\d+(?:\.\d+)+)\]/gm)) {
      out.versions[m[1]!] = { pr: c.stamp ? null : c.pr, files: c.files, fragments: c.folded.map(file => fragment(sha, file)) };
    }
  }
  return out;
}

function groupOf(line: string, heading: string, files: string[]): Group {
  const byHeading = HEADING_GROUP.find(([re]) => re.test(heading));
  if (byHeading) return byHeading[1];
  const own = files.filter(f => !NEUTRAL_PATH.test(f));
  if (own.length && own.every(f => MAINTAINER_PATH.test(f))) return 'maintainers';
  if (MAINTAINER_WORDS.test(line)) return 'maintainers';
  return FIX_WORDS.test(line) ? 'fix' : 'new';
}

export function releaseKind(hotfix: boolean, exception: Exception | null | undefined): 'security' | 'regression' | 'hotfix' | 'regular' {
  return exception ? exception.kind : hotfix ? 'hotfix' : 'regular';
}

/** The release notes for versions in (prevVersion, version], or why there are none to publish. */
export function releaseNotes(n: NotesInput): Notes {
  const span = n.entries.filter(e => compareVersions(e.version, n.version) <= 0 && (!n.prevVersion || compareVersions(e.version, n.prevVersion) > 0))
    .sort((a, b) => compareVersions(b.version, a.version));
  if (!span.length) return { ok: false, why: 'CHANGELOG.md at the release has no entry for v' + n.version + (n.prevVersion ? ' or any version since v' + n.prevVersion : '') };
  if (compareVersions(span[0]!.version, n.version) !== 0) return { ok: false, why: 'CHANGELOG.md at the release has no entry for v' + n.version + ', only for the older v' + span[0]!.version + '; write the entry before cutting the release' };
  if (n.sources?.error) return { ok: false, why: 'cannot read changelog sources: ' + n.sources.error };
  const grouped: Record<Group, string[]> = { new: [], fix: [], maintainers: [] };
  const empty: string[] = [];
  const malformed: string[] = [];
  for (const e of span) {
    const version = n.sources?.versions[e.version];
    const folded = version?.fragments ?? [];
    let fragmentFailed = false;
    for (const f of folded) {
      if (f.error) {
        malformed.push('v' + e.version + ': ' + (f.file ? f.file + ': ' : '') + f.error);
        fragmentFailed = true;
      } else if (!f.changes.length) {
        malformed.push('v' + e.version + ': ' + (f.file ? f.file + ': ' : '') + 'folded changelog fragment produced no release note entries');
        fragmentFailed = true;
      }
    }
    if (fragmentFailed) continue;
    const own = e.changes.slice(folded.reduce((count, f) => count + f.changes.length, 0));
    const items: Array<{ change: Change; from?: { pr: number | null; files: string[] } }> = [...folded.flatMap(f => f.changes.map(change => ({ change, from: f }))), ...own.map(change => ({ change, from: version }))];
    let lines = 0;
    for (const { change, from } of items) {
      const line = changeLine(change.text);
      const pr = from?.pr ? ' ([#' + from.pr + '](https://github.com/' + n.repo + '/pull/' + from.pr + '))' : '';
      const bullet = line ? '- ' + line + pr : '-' + pr;
      const problem = validateReleaseNoteBullet(bullet);
      if (problem) {
        malformed.push('v' + e.version + ': ' + problem + ' (' + JSON.stringify(bullet) + ')');
        continue;
      }
      grouped[groupOf(line, change.heading, from?.files ?? [])].push(bullet);
      lines++;
    }
    if (!lines && !malformed.length) empty.push('v' + e.version);
  }
  if (malformed.length) return { ok: false, why: 'malformed release note bullet(s): ' + malformed.join('; ') };
  if (empty.length) return { ok: false, why: 'no change to list in the CHANGELOG entry of ' + empty.join(', ') + '; write the entry before cutting the release' };
  const kind = releaseKind(n.hotfix, n.exception);
  const changelogUrl = 'https://github.com/' + n.repo + '/blob/v' + n.version + '/CHANGELOG.md';
  const plural = span.length === 1 ? '' : 's';
  const name = n.name || releaseName(n.repo);
  const render = (omitted: number) => [
    '## ' + name + ' v' + n.version + (kind === 'regular' ? '' : ' (' + kind + ' release)'),
    '',
    ...(n.exception ? ['**' + KIND_LABEL[n.exception.kind] + ' release:** `' + n.exception.reason + '` (verified: ' + n.exception.evidence + '). Every version since the previous release ships with it.', ''] : []),
    ...(n.first || !n.prevVersion ? ['First tagged release: the ' + span.length + ' version' + plural + (n.prevVersion ? ' since v' + n.prevVersion : '') + '; the [full changelog](' + changelogUrl + ') has every earlier one.', ''] : []),
    ...GROUPS.filter(([g]) => grouped[g].length).flatMap(([g, title]) => ['### ' + title, '', ...grouped[g], '']),
    ...(n.known ? ['### Known problems', ''] : []),
    ...(n.known?.failing.length ? ['These checks fail in this release. They also failed on the stable release it was compared with.', '', ...n.known.failing.map(id => '- `' + id + '`'), ''] : []),
    ...(n.known?.removed.length ? ['These checks did not pass on an earlier commit and were then removed, so nothing shows the problem is fixed.', '', ...n.known.removed.map(id => '- `' + id + '`'), ''] : []),
    ...(omitted ? [omitted + (omitted === 1 ? ' more change is' : ' more changes are') + ' in the [full changelog](' + changelogUrl + ').', ''] : []),
    (n.prevTag ? '[Compare ' + n.prevTag + '...v' + n.version + '](https://github.com/' + n.repo + '/compare/' + n.prevTag + '...v' + n.version + ') · ' : '') + '[Full changelog](' + changelogUrl + ')',
    '',
  ].join('\n');
  let omitted = 0, body = render(0);
  for (const g of [...GROUPS].reverse().map(([g]) => g)) {
    while (body.length > NOTES_CAP && grouped[g].length) {
      grouped[g].pop();
      body = render(++omitted);
    }
  }
  return { ok: true, body, versions: span.length };
}
