/**
 * commit-additions — the lines each commit adds, for the checks that must read every commit a push publishes and not only the
 * difference between its two ends: a key added in one commit and deleted in the next is in no final file, and is public once
 * both are pushed. Shared by pregate's `secrets` check and bin/gstack-redact-prepush.
 *
 * One `git diff-tree` reads the whole list. A merge gives only the lines no parent has (its conflict resolution, or an edit
 * slipped into it), so what a merge of the base branch brings in is never read as this branch's own. `--cc` prints no lines
 * for a file git calls binary, which a branch can make of any file with a `-diff` attribute, so such a file of a merge is
 * compared with each parent separately. A git call that did not finish throws: a partial read is never a clean one.
 */
import * as os from 'node:os';
import { diffHeaderPath } from './diff-header';
import { gitDiffLines, type DiffRun } from './diff-parts';
import { spawnSync } from './spawn-sync';

/** Lines `commit` adds to `file`: `lines[i]` is the line number, in that version of the file, of the i-th line of `text`; `blob` is that version. With `only`, the text was put together by lib/split-keys.ts and just that rule's findings count. */
export interface CommitAddition { commit: string; file: string; text: string; lines: number[]; blob: string; only?: string }

/** `<commit>`, or `<tree> <tree>` when two trees are compared. */
const SECTION_LINE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})(?: (?:[0-9a-f]{40}|[0-9a-f]{64}))?$/;
const DIFF_TREE = ['diff-tree', '--stdin', '-r', '--root', '-p', '-M', '--full-index', '--text', '--irreversible-delete', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/'];

/** Git without replace refs or grafts: a push sends the real history whatever those say. */
const REAL_HISTORY = '--no-replace-objects';
const realEnv = (env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...(env ?? process.env), GIT_GRAFT_FILE: os.devNull });
/** What git prints, on the real history. A call that did not finish throws. */
export function gitBytes(args: string[], run: DiffRun): Buffer {
  const r = spawnSync('git', [REAL_HISTORY, ...args], { cwd: run.cwd, env: realEnv(run.env), input: run.input, timeout: run.timeout, maxBuffer: 1024 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} did not finish (${String(r.stderr ?? '').trim().split('\n').pop() || r.error?.message || `killed by ${r.signal}`})`);
  return r.stdout as unknown as Buffer;
}
const outLines = (args: string[], run: DiffRun) => gitBytes(args, run).toString('utf8').split('\n').filter(Boolean);

/** The commits reachable from `tip` and from none of `published` (commit ids or `--remotes=<glob>`), newest first. */
export function commitsBeyond(tip: string, published: readonly string[], run: DiffRun): string[] {
  const globs = published.filter(p => p.startsWith('--'));
  const ids = published.filter(p => !p.startsWith('--'));
  return outLines(['rev-list', '--topo-order', tip, '--not', ...globs, '--not', '--stdin'], { ...run, input: ids.map(id => `^${id}\n`).join('') });
}

/** The bytes of a blob. */
export const blobBytes = (oid: string, run: DiffRun): Buffer => gitBytes(['cat-file', 'blob', oid], run);

/** What each of `commits` adds, one entry per commit and file. */
export function commitAdditions(commits: readonly string[], run: DiffRun): CommitAddition[] {
  const out: CommitAddition[] = [];
  const unprinted: Array<{ commit: string; file: string }> = [];
  if (commits.length) readAdded(['--cc'], commits, [], run, a => out.push(a), (commit, file) => unprinted.push({ commit, file }));
  for (const { commit, file } of unprinted) out.push(...mergedBinary(commit, file, run));
  return out;
}

/** The lines the files of `commit` have beyond those of `since`; every line without it. */
export function treeAdditions(commit: string, since: string | undefined, run: DiffRun): CommitAddition[] {
  const out: CommitAddition[] = [];
  const treeOf = (c: string) => outLines(['rev-parse', '--verify', `${c}^{tree}`], run)[0]!;
  const from = since ? treeOf(since) : outLines(['hash-object', '-t', 'tree', '--stdin'], { ...run, input: '' })[0]!;
  const tree = treeOf(commit);
  const sections = readAdded([], [`${from} ${tree}`], [], run, a => out.push({ ...a, commit }), (_, file) => { throw new Error(`git printed no lines for ${file} in commit ${commit.slice(0, 12)}`); });
  if (!sections && tree !== from) throw new Error(`git printed nothing for the files of commit ${commit.slice(0, 12)}`);
  return out;
}

/**
 * A merge's own lines in a file `--cc` prints none for: the lines its diff with every parent adds. Such a file differs from every
 * parent, so a missing diff means git didn't find it by name. A name that isn't UTF-8 can't be passed to git from here at all.
 */
function mergedBinary(commit: string, file: string, run: DiffRun): CommitAddition[] {
  const unread = () => new Error(`git can't give the lines merge ${commit.slice(0, 12)} adds to ${JSON.stringify(file)}; if the name isn't UTF-8, rename the file in that merge`);
  if (file.includes('\ufffd')) throw unread();
  const added: CommitAddition[] = [];
  const parents = readAdded(['-m'], [commit], [`:(top,literal)${file}`], run, a => added.push(a), () => { throw new Error(`git printed no lines for ${file} in merge ${commit.slice(0, 12)}`); });
  if (parents < outLines(['rev-list', '--parents', '-1', commit], run)[0]!.split(' ').length - 1) throw unread();
  const [first, ...rest] = added;
  if (!first || added.length < parents) return [];
  const others = rest.map(a => new Set(a.lines));
  const text = first.text.split('\n');
  const own = first.lines.map((n, i) => ({ n, text: text[i]! })).filter(({ n }) => others.every(lines => lines.has(n)));
  return own.length ? [{ ...first, text: own.map(l => l.text).join('\n'), lines: own.map(l => l.n) }] : [];
}

/** Reads one diff-tree pass; returns how many commit lines it printed (with `-m`, one for each parent the merge differs from). */
function readAdded(flags: string[], commits: readonly string[], paths: string[], run: DiffRun, onAdded: (a: CommitAddition) => void, onUnprinted: (commit: string, file: string) => void): number {
  let sections = 0;
  let commit = '';
  let file = '';
  let blob = '';
  let columns = 0;
  let next = 0;
  let text: string[] = [];
  let lines: number[] = [];
  const flush = () => {
    if (lines.length) onAdded({ commit, file, text: text.join('\n'), lines, blob });
    text = [];
    lines = [];
    columns = 0;
  };
  const read = gitDiffLines([REAL_HISTORY, ...DIFF_TREE, ...flags, '--', ...paths], { ...run, env: realEnv(run.env), input: commits.join('\n') + '\n' }, line => {
    if (line.startsWith('@@')) {
      columns = /^@+/.exec(line)![0].length - 1;
      next = Number(/ \+(\d+)(?:,\d+)? @+/.exec(line)?.[1] ?? 0);
    } else if (columns && /^(?:[ +-]|$)/.test(line)) {
      const marks = line.slice(0, columns);
      if (!/[^+]/.test(marks) && marks) { text.push(line.slice(columns)); lines.push(next); }
      if (!marks.includes('-')) next++;
    } else if (line.startsWith('diff --')) {
      flush();
      const merged = /^diff --(?:cc|combined) (.*)$/.exec(line)?.[1];
      file = merged === undefined ? '' : diffHeaderPath(merged.startsWith('"') ? `+++ "b/${merged.slice(1)}` : `+++ b/${merged}`);
    } else if (SECTION_LINE.test(line)) {
      flush();
      commit = line;
      sections++;
    } else if (line.startsWith('index ')) blob = /\.\.([0-9a-f]+)/.exec(line)?.[1] ?? '';
    else if (line.startsWith('+++ ') && line !== '+++ /dev/null') file = diffHeaderPath(line);
    else if (line.startsWith('Binary files ')) onUnprinted(commit, file);
  });
  if (!read.ok) throw new Error(`git diff-tree of the commits being pushed did not finish (${read.why})`);
  flush();
  return sections;
}

/**
 * How to take a key out of `commits` (newest first, as commitsBeyond lists them), all of them reachable from `tip`. A commit that
 * deletes the key leaves it in the ones before it, so the commits themselves have to be made again. A commit another remote than
 * `remote`, the one pushed to, had at the last fetch is somebody else's to rewrite (a fork that is behind the project it came from).
 */
export function takeOutOfCommits(tip: string, commits: readonly string[], run: DiffRun, remote?: string): string {
  const named = commits.slice(0, 10).map(c => c.slice(0, 12)).join(', ') + (commits.length > 10 ? ` and ${commits.length - 10} more` : '');
  const oldest = commits.at(-1)!;
  const from = oldest.slice(0, 12);
  const parents = outLines(['rev-list', '--parents', '-1', oldest], run)[0]!.split(' ').length - 1;
  const merges = parents > 1 || outLines(['rev-list', '--merges', '-1', `${oldest}..${tip}`], run).length > 0;
  const how = oldest === tip ? 'delete it from the file, then run `git commit -a --amend`'
    : !parents || merges ? `run \`git rebase -i --rebase-merges ${parents ? `${from}^` : '--root'}\`, mark each of those commits "edit" (for a merge, add a "break" line after it), and delete it when git stops there`
      : `delete it from the files and \`git add\` them, run \`git reset --soft ${from}^\`, then commit again (one commit replaces ${from} and those after it); to keep separate commits, run \`git rebase -i ${from}^\` and mark each of those commits "edit"`;
  return `Take the key out of every commit that holds it (${named}). A new commit that deletes it is not enough, because the older commit still gets published. To do that, ${how}.${remote ? alreadyElsewhere(commits, remote, run) : ''}`;
}

function alreadyElsewhere(commits: readonly string[], remote: string, run: DiffRun): string {
  const elsewhere = [commits.at(-1)!, ...commits.slice(0, 10)].find(commit => outLines(['for-each-ref', '--format=%(refname:strip=2)', `--contains=${commit}`, 'refs/remotes/'], run).some(ref => !ref.startsWith(`${remote}/`)));
  return elsewhere ? ` But ${elsewhere.slice(0, 12)} is already on another remote (\`git branch -r --contains ${elsewhere.slice(0, 12)}\` names the branch). If that branch is public, so is the key: replace it if it is yours, don't rewrite the commit, and update the repository you push to on its website first (for a fork, "Sync fork" on GitHub), because a push of that branch from here is refused too.` : '';
}
