/**
 * published-commits — which commits a push would add to a repository, for the checks that read every one of them (pregate's
 * `secrets`, bin/gstack-redact-prepush, `gstack-ship-release push`).
 *
 * Only the destination's own answer counts. A tracking ref can be stale (somebody took a leaked key out of a branch, or deleted
 * it) or describe another repository (`remote.<name>.pushurl`), and a commit skipped on its word is published unread. When a
 * tracking ref says a commit is there and the destination's newer tip of that branch isn't in this clone, that tip is fetched,
 * as objects only: no ref moves. A tip that can't be fetched proves nothing, so its commits are read.
 */
import * as os from 'node:os';
import { commitsBeyond } from './commit-additions';
import { destinationRefs, heldCommits, pushUrls, type DestinationRefs } from './commit-message-scan';
import type { DiffRun } from './diff-parts';
import { spawnSync } from './spawn-sync';

/** Branch tips fetched for one question at most; the commits only other branches hold are read. */
const MAX_FETCHES = 8;
/** Tips this process already asked for, so many refs in one push don't ask again. */
const asked = new Set<string>();

export interface Destination {
  url: string;
  /** The remote whose tracking refs may describe `url`. Without one, every remote's are looked at. */
  remote?: string;
  /** Commits the destination is known to have, such as the remote sha git gives a pre-push hook. */
  known?: readonly string[];
}
/** `commits` newest first; `unfetched` when the destination has a branch at a commit this clone doesn't hold, which may already include some of them. */
export interface Unpublished { commits: string[]; unfetched: boolean }

const git = (args: string[], run: DiffRun, timeout = run.timeout) => spawnSync('git', ['--no-replace-objects', ...args], { cwd: run.cwd, encoding: 'utf8', timeout, maxBuffer: 256 * 1024 * 1024, env: { ...(run.env ?? process.env), GIT_TERMINAL_PROMPT: '0', GIT_GRAFT_FILE: os.devNull } });
const outLines = (args: string[], run: DiffRun): string[] => { const r = git(args, run); return r.status === 0 ? r.stdout.split('\n').filter(Boolean) : []; };

/** The commits a push of `tip` adds to `to`; null when the destination can't be asked. */
export function unpublishedCommits(tip: string, to: Destination, run: DiffRun, ask: DestinationRefs = destinationRefs): Unpublished | null {
  const reported = ask(run.cwd, to.url);
  if (!reported) return null;
  const revs = new Set([...(to.known ?? []), ...heldCommits(run.cwd, [...new Set(reported.map(r => r.sha))])]);
  const missing = new Map(reported.filter(r => r.ref.startsWith('refs/heads/') && !revs.has(r.sha)).map(r => [r.ref.slice('refs/heads/'.length), r.sha]));
  let commits = commitsBeyond(tip, [...revs], run);
  const names = to.remote ? [to.remote] : outLines(['remote'], run);
  const scope = names.map(n => `refs/remotes/${n}/`);
  const branchOf = (ref: string) => ref.slice((scope.find(s => ref.startsWith(s)) ?? ref).length);
  const untried = new Map([...missing].filter(([, sha]) => !asked.has(`${to.url}\0${sha}`)));
  const defaults = [...names.flatMap(n => outLines(['symbolic-ref', '--quiet', `refs/remotes/${n}/HEAD`], run)).map(branchOf), 'main', 'master'];
  for (let fetches = 0; fetches < MAX_FETCHES && commits.length && untried.size && scope.length; fetches++) {
    const tracking = outLines(['for-each-ref', '--format=%(objectname) %(refname)', ...scope], run).map(l => ({ sha: l.slice(0, l.indexOf(' ')), branch: branchOf(l.slice(l.indexOf(' ') + 1)) })).filter(t => untried.has(t.branch));
    const unclaimed = new Set(tracking.length ? commitsBeyond(tip, [...revs, ...tracking.map(t => t.sha)], run) : commits);
    const claimed = commits.find(c => !unclaimed.has(c));
    if (!claimed) break;
    const branches = outLines(['for-each-ref', '--format=%(refname)', `--contains=${claimed}`, ...scope], run).map(branchOf).filter(b => untried.has(b));
    const branch = defaults.find(b => branches.includes(b)) ?? branches[0];
    if (!branch) break;
    const sha = untried.get(branch)!;
    for (const [name, at] of untried) if (at === sha) untried.delete(name);
    asked.add(`${to.url}\0${sha}`);
    git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance', '--', to.url, sha], run, 120_000);
    if (!heldCommits(run.cwd, [sha]).length) continue;
    revs.add(sha);
    commits = commitsBeyond(tip, [...revs], run);
  }
  return { commits, unfetched: [...missing.values()].some(sha => !revs.has(sha)) };
}

/** The commits a push of `head` to `remote` adds to any repository it goes to, newest first; null when one of them can't be asked, or there is none. */
export function unpublishedOnPush(head: string, remote: string, run: DiffRun, ask?: DestinationRefs): string[] | null {
  const added = pushUrls(run.cwd, remote).map(url => unpublishedCommits(head, { url, remote }, run, ask)?.commits);
  if (!added.length || added.includes(undefined)) return null;
  if (added.length === 1) return added[0]!;
  const any = new Set(added.flat());
  return commitsBeyond(head, [], run).filter(c => any.has(c));
}
