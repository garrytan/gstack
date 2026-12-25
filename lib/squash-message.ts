/**
 * squash-message — the commit a PR lands as (R76 as amended 2026-11-15, docs/writing-prs.md#the-commit-on-main). The
 * subject is the PR title with GitHub's ` (#n)` suffix; the body is the PR body's visible opening (at most three lines
 * and 600 characters, the part above the first fold) followed by every distinct `Key: value` trailer the branch's
 * commits carry (Co-authored-by, Removed-test and the rest) plus a Co-authored-by for every commit author other than
 * the first, so main's one-line log reads as a list of changes and credit survives the squash. A MEDIUM redaction
 * finding drops the opening and keeps the trailers; a HIGH one refuses the land. Commits of a stacked parent that already landed are left out (landedStackParent), and the
 * whole message passes the shared redaction scan before gh sees it. Every gstack merge (land --pin, the stamping
 * land --pr, train land) builds its message here and picks its method with landMethod.
 */
import { spawnSync } from './spawn-sync';
import type { ShipPolicy } from './ship-policy';
import { AGENT_NOTES_MARKER } from './agent-notes';
import { foldSections, unfoldSections, visibleOpening, VISIBLE_CHARS, VISIBLE_LINES } from './pr-body-shape';
import { scan, type RepoVisibility } from './redact-engine';

export interface LandMessage { subject: string; body: string; method: 'merge' | 'squash'; why: string; skippedParent: string | null }

const git = (root: string, args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });

/** Text wrapped at 72 columns between words, the width git log and GitHub's commit view expect. */
const wrap = (text: string) => text.split(' ').reduce<string[]>((lines, w) => { const last = lines.at(-1); if (last !== undefined && [...last].length + 1 + [...w].length <= 72) lines[lines.length - 1] = `${last} ${w}`; else lines.push(w); return lines; }, []).join('\n');

/** The body's visible opening, at most VISIBLE_LINES lines and VISIBLE_CHARS characters, cut between lines (a first line that alone is too long is cut short), links reduced to their text and each line wrapped at 72. */
export function openingLines(body: string): string {
  const out: string[] = [];
  for (const line of visibleOpening(foldSections(body), true, { markers: true }).slice(0, VISIBLE_LINES).map(l => l.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean)) {
    if ([...[...out, line].join('\n\n')].length <= VISIBLE_CHARS) { out.push(line); continue; }
    if (!out.length) out.push([...line].slice(0, VISIBLE_CHARS - 1).join('') + '…');
    break;
  }
  return out.map(wrap).join('\n\n');
}

/** Every distinct trailer git's own parser finds on the non-merge commits reachable from `to` and from none of `from`, oldest first (the first spelling wins); null when git cannot read the range. */
export function branchTrailers(root: string, from: string | readonly string[], to: string): string[] | null {
  const range = [...[from].flat().map(f => `^${f}`), to];
  const r = git(root, ['log', '--reverse', '--no-merges', '--format=%(trailers:only,unfold)', ...range]);
  if (r.status !== 0) return null;
  const authors = git(root, ['log', '--reverse', '--no-merges', '--format=%an <%ae>', ...range]);
  if (authors.status !== 0) return null;
  const others = authors.stdout.split('\n').filter(Boolean).filter((a, _, all) => a !== all[0]).map(a => `Co-authored-by: ${a}`);
  const seen = new Map<string, string>();
  for (const line of [...r.stdout.split('\n').map(l => l.trim()), ...others]) if (/^[A-Za-z][A-Za-z0-9-]*: \S/.test(line) && !seen.has(line.toLowerCase())) seen.set(line.toLowerCase(), line);
  return [...seen.values()];
}

/** merge under history: merge-only or when the PR changes a land.merge_commit_paths pathspec (a commit a receipt points to must stay on the base); squash otherwise. */
export function landMethod(root: string, policy: Pick<ShipPolicy, 'history' | 'land'>, mergeBase: string, pin: string): { method: 'merge' | 'squash'; why: string } {
  if (policy.history === 'merge-only') return { method: 'merge', why: 'history: merge-only' };
  const paths = policy.land?.merge_commit_paths ?? [];
  if (!paths.length) return { method: 'squash', why: `history: ${policy.history}` };
  const r = git(root, ['diff', '--name-only', mergeBase, pin, '--', ...paths.map(p => `:(glob)${p}`)]);
  if (r.status !== 0) return { method: 'merge', why: 'git could not read the changed paths, so land.merge_commit_paths may match' };
  const hit = r.stdout.split('\n').find(Boolean);
  return hit ? { method: 'merge', why: `land.merge_commit_paths matches ${hit}` } : { method: 'squash', why: 'no land.merge_commit_paths match' };
}

/** How many base commits since the fork heldBy tries after a conflicted base tip, newest first. */
const HELD_WALK = 200;

/**
 * The base commit that holds `commit`'s own change (GST-1199, GST-1399; finish's landed stack parent and landedStackParent): merging `commit` into it changes no path in
 * `pathspec`. The current base is tried first. When that merge conflicts (the base edited the landed lines afterwards),
 * the commits on its first-parent history since the fork that touched every path of the change are tried newest first,
 * so a squash the base later edited is still found. A change with no path of its own is held by no commit (any base
 * trivially holds it), and a conflict inside `pathspec` is never held (one only in excluded release metadata, like a
 * train's VERSION restamp, is). Null when none within HELD_WALK holds it or git cannot tell.
 */
function heldBy(repoRoot: string, commit: string, currentBase: string, pathspec: readonly string[]): string | null {
  const run = (args: string[]) => spawnSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: repoRoot, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  const fork = run(['merge-base', currentBase, commit]).stdout.trim();
  const own = fork ? run(['diff', '-z', '--name-only', '--no-renames', fork, commit, '--', ...pathspec]) : null;
  const paths = own?.status === 0 ? own.stdout.split('\0').filter(Boolean) : [];
  if (!paths.length) return null;
  const holds = (at: string): 'held' | 'conflict' | 'no' => {
    const merged = run(['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', at, commit]);
    const [tree, ...conflicted] = merged.status === 0 || merged.status === 1 ? merged.stdout.split('\0').filter(Boolean) : [];
    const mb = conflicted.length ? run(['merge-base', at, commit]).stdout.trim() : '';
    const theirs = mb ? run(['diff', '-z', '--name-only', '--no-renames', mb, commit, '--', ...pathspec]) : null;
    const clean = !conflicted.length || (theirs?.status === 0 && !theirs.stdout.split('\0').some(p => conflicted.includes(p)));
    if (tree && clean && run(['diff', '--quiet', at, tree, '--', ...pathspec]).status === 0) return 'held';
    return merged.status === 1 ? 'conflict' : 'no';
  };
  const tip = holds(currentBase);
  if (tip !== 'conflict') return tip === 'held' ? currentBase : null;
  const log = run(['log', '--first-parent', '-z', '--format=%x01%H', '--name-only', '--no-renames', `--max-count=${HELD_WALK}`, `${fork}..${currentBase}`, '--', ...paths.map(p => `:(top,literal)${p}`)]);
  if (log.status !== 0) return null;
  for (const entry of log.stdout.split('\x01').filter(Boolean)) {
    const [at, ...names] = entry.split(/[\n\0]/).filter(Boolean);
    if (at && at !== currentBase && paths.every(p => names.includes(p)) && holds(at) === 'held') return at;
  }
  return null;
}

/** How many commits of the reviewed range landedStackParent tries, newest first. */
const STACK_PARENT_WALK = 100;

/**
 * The newest commit inside the reviewed range (rangeBase..reviewed, the reviewed head itself excluded) whose product
 * change the current base already holds: merging it into currentBase, or into the base commit that landed it when the
 * base edited those lines since (heldBy, GST-1399), changes no product path. That is a stack parent
 * that squash-merged (or merged) into the base after the receipt was written against the base (GST-1199). A commit with no
 * product change of its own (a test-first commit) is no parent, since any base trivially holds it, and neither is a commit
 * rangeBase already held: a parent that landed before the review is part of the reviewed base, so measuring from it drops
 * nothing and compares the wrong range (yc-software/qm#3457, GST-3315). That last skip is for a reviewed range (the receipt check
 * and Step 11.5); `reviewedRange` false drops it, for land's commit message, whose range starts at a merge base the child's merge of
 * the base moved past its parent's squash. Null when no commit within STACK_PARENT_WALK qualifies or git cannot tell; a conflicted
 * product path is never held.
 */
export function landedStackParent(repoRoot: string, s: { rangeBase: string; reviewed: string; currentBase: string }, product: readonly string[], reviewedRange = true): string | null {
  const run = (args: string[]) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  const commits = run(['rev-list', '--topo-order', `--max-count=${STACK_PARENT_WALK + 1}`, `${s.rangeBase}..${s.reviewed}`]);
  if (commits.status !== 0) return null;
  for (const commit of commits.stdout.split('\n').filter(c => c && c !== s.reviewed)) {
    if (run(['diff', '--quiet', s.rangeBase, commit, '--', ...product]).status !== 1) continue;
    if (heldBy(repoRoot, commit, s.currentBase, product) && !(reviewedRange && heldBy(repoRoot, commit, s.rangeBase, product))) return commit;
  }
  return null;
}

/**
 * The subject and body `gh pr merge` gets. `override` (land --body-file) replaces the opening, never the trailers.
 * Refuses (error) when git cannot read the branch's commits or the message holds a HIGH redaction finding.
 */
export function landMessage(root: string, o: { pr: string; title: string; prBody: string; mergeBase: string; pin: string; tip: string; policy: Pick<ShipPolicy, 'history' | 'land'>; override?: string; visibility?: RepoVisibility }): LandMessage | { error: string } {
  const parent = landedStackParent(root, { rangeBase: o.mergeBase, reviewed: o.pin, currentBase: o.tip }, ['.'], false);
  const trailers = branchTrailers(root, parent ? [o.mergeBase, parent] : o.mergeBase, o.pin);
  if (!o.title.trim()) return { error: `#${o.pr} has no title to use as the commit subject` };
  if (!trailers) return { error: `git cannot read #${o.pr}'s commits ${(parent ?? o.mergeBase).slice(0, 12)}..${o.pin.slice(0, 12)}` };
  const subject = `${o.title.trim()} (#${o.pr})`;
  const opening = o.override?.trim() ?? openingLines(o.prBody);
  const findings = (text: string) => scan(text, { repoVisibility: o.visibility ?? 'unknown' }).findings;
  const high = findings([subject, opening, ...trailers].join('\n\n')).filter(f => f.severity === 'HIGH');
  if (high.length) return { error: `the merge commit message holds ${high.map(f => f.id).join(', ')}; nothing merged` };
  const kept = opening && findings(opening).some(f => f.severity === 'MEDIUM') ? '' : opening;
  return { subject, body: [kept, trailers.join('\n')].filter(Boolean).join('\n\n'), ...landMethod(root, o.policy, o.mergeBase, o.pin), skippedParent: parent };
}

/** The text of a body's `## <title>` section, or of its fold with that summary; '' when it has none. A release PR's squash body is its Release notes section. */
export function sectionText(body: string, title: string): string {
  const lines = unfoldSections(body).split('\n');
  const start = lines.findIndex(l => l.trim() === `## ${title}`);
  if (start < 0) return '';
  const end = lines.findIndex((l, i) => i > start && (/^## /.test(l) || l.trim() === AGENT_NOTES_MARKER));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim();
}

/** What land prints before it merges: the method (and why), the subject, each body line, and a skipped stacked parent. */
export const messageLines = (m: LandMessage): string[] => [`METHOD: ${m.method} (${m.why})`, `SUBJECT: ${m.subject}`, ...m.body.split('\n').map(l => `BODY: ${l}`), ...(m.skippedParent ? [`STACK_PARENT: ${m.skippedParent.slice(0, 12)} already landed; its commits' trailers are left out`] : [])];

/** The gh pr merge argv for a message: the method, the exact head, and for a merge or squash the subject and body. */
export const mergeArgs = (pr: string, head: string, m: LandMessage): string[] => ['pr', 'merge', pr, `--${m.method}`, '--match-head-commit', head, '--subject', m.subject, '--body', m.body];
