/**
 * release-stamp — versions at release under merge: direct (docs/ship-policy.md#release-stamp). PRs land unstamped,
 * carrying only a changelog.d fragment; a release PR on a `release/<version>` branch then moves VERSION, the
 * package.json version, the CHANGELOG (every fragment folded under the new heading), the release outputs and the
 * tentative stamp_paths mentions in one commit on the base (`gstack-restamp --release`). openRelease makes that PR
 * (bin/gstack-release-stamp); classifyRelease is the one test of "this head is the release stamp of its merge base"
 * that land --pin and the Version Gate both apply.
 */
import { spawnSync } from './spawn-sync';
import { isLabSession } from './lab-provenance';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseChangelog } from './changelog-check';
import { effectiveBump, extractChangelogEntries, readFragments, releaseNoteLead, validateReleaseNoteBullets } from './changelog-fragments';
import { restamp, versionAtRef, type RestampResult } from './restamp';
import { withAgentNotes } from './agent-notes';
import { handOff, hostPublishes } from './host-publish';
import { foldSections } from './pr-body-shape';
import { isUnavailable, loadPolicyFromBase, matchesAny, type ShipPolicy } from './ship-policy';
import { buildReceipt } from './tree-receipt';
import { regeneratedAtBase } from '../crew/lib/version-gate-train';
import { bumpVersion, cmpVersion, fmtVersion, parseVersion, versionWidth } from './version-source';

export const RELEASE_BRANCH = /^release\/(\d+(?:\.\d+){2,3})$/;

/**
 * The release notes (R76): one plain line per change the release folds, from each changelog fragment's entries (a
 * fragment may hold several `- ` entries): the bold lead sentence, or else the first sentence, with the pull request
 * whose squash commit added the fragment (`(#n)` at the end of its subject) when git finds one. A heading such as
 * `### For contributors` groups entries and is never a change of its own (#4785).
 */
function fragmentEntries(body: string): string[] {
  const lines = body.replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n?/, '').split('\n');
  return extractChangelogEntries(lines).map(entry => entry.text);
}

function fragmentNoteLines(root: string, ref: string, file: string): { ok: true; lines: string[] } | { ok: false; reason: string } {
  const shown = git(root, ['show', `${ref}:${file}`]);
  if (!shown.ok) return { ok: false, reason: `cannot read ${file} at ${ref.slice(0, 12)}: ${shown.err.split('\n')[0] || 'git show failed'}` };
  const added = git(root, ['log', '-1', '--no-patch', '--first-parent', '--diff-merges=first-parent', '--diff-filter=A', '--format=%s', ref, '--', file]);
  if (!added.ok) return { ok: false, reason: `cannot inspect history for ${file} at ${ref.slice(0, 12)}: ${added.err.split('\n')[0] || 'git log failed'}` };
  const pr = /\(#(\d+)\)\s*$/.exec(added.out)?.[1];
  const lines = fragmentEntries(shown.out).map(entry => {
    const lead = releaseNoteLead(entry);
    return lead ? `- ${lead}${pr ? ` (#${pr})` : ''}` : `-${pr ? ` (#${pr})` : ''}`;
  });
  return { ok: true, lines };
}

export function releaseNoteLines(root: string, ref: string, fragments: readonly string[]): string[] {
  return fragments.flatMap(file => {
    const r = fragmentNoteLines(root, ref, file);
    return r.ok ? r.lines : [];
  });
}

function validateFoldedReleaseNotes(root: string, ref: string, fragments: readonly string[]): { ok: true; notes: string[] } | { ok: false; message: string } {
  const notes: string[] = [];
  const emptyFiles: string[] = [];
  for (const file of fragments) {
    const r = fragmentNoteLines(root, ref, file);
    if (!r.ok) return { ok: false, message: r.reason };
    if (!r.lines.length) emptyFiles.push(file);
    notes.push(...r.lines);
  }
  const badNotes = validateReleaseNoteBullets(notes);
  if (badNotes.length) {
    return { ok: false, message: `generated release notes contain malformed bullet(s): ${badNotes.map(b => `${b.reason} (${JSON.stringify(b.bullet)})`).join('; ')}` };
  }
  if (emptyFiles.length) {
    return { ok: false, message: `folded changelog fragment(s) produced no release-note entries: ${emptyFiles.join(', ')}` };
  }
  return { ok: true, notes };
}

export type ReleaseVerdict = { ok: true; version: string; fragments: string[] } | { ok: false; reason: string };

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? '').replace(/\n$/, ''), err: (r.stderr ?? '').trim() };
}

/**
 * head is the release stamp of mergeBase: it deletes every fragment the merge base holds and adds none, its version
 * is the merge base's plus the effective bump of those fragments (what gstack-restamp --release allocates), and every
 * other change is a stamp by the tree receipt's rules (the CHANGELOG exactly the fragments folded under the new heading,
 * stamp_paths only version rewrites). A changed release output passes only when release_tool regenerates the same bytes
 * at the new version (GST-1176's rule, the Version Gate's regeneratedAtBase).
 */
export function classifyRelease(o: { repoRoot: string; policy: ShipPolicy; mergeBase: string; head: string; wasVersion?: { rel: string; version: string }; nowVersion?: { rel: string; version: string } }): ReleaseVerdict {
  const no = (reason: string): ReleaseVerdict => ({ ok: false, reason });
  const dir = o.policy.changelog_fragments?.dir.replace(/\/+$/, '');
  if (!dir) return no('the base policy has no changelog_fragments, so there is no release stamp to check');
  const [was, now] = [o.wasVersion ?? versionAtRef(o.repoRoot, o.mergeBase), o.nowVersion ?? versionAtRef(o.repoRoot, o.head)];
  if ('error' in was || 'error' in now) return no('error' in was ? was.error : (now as { error: string }).error);
  const status = git(o.repoRoot, ['diff', '--name-status', '--no-renames', o.mergeBase, o.head, '--', dir + '/']);
  if (!status.ok) return no(`cannot list the fragments ${o.head.slice(0, 12)} changes: ${status.err.split('\n')[0]}`);
  const rows = status.out.split('\n').filter(Boolean).map(l => l.split('\t') as [string, string]);
  const touched = rows.filter(([s]) => s !== 'D').map(([, p]) => p);
  if (touched.length) return no(`a release adds or edits no fragment, but this head changes ${touched.join(', ')}`);
  const atBase = readFragments(o.repoRoot, o.mergeBase, dir, null, o.policy.changelog);
  if (atBase.errors.length) return no(`${atBase.errors[0]!.path}: ${atBase.errors[0]!.message}`);
  if (!atBase.fragments.length) return no('the merge base holds no fragment, so there is nothing to release');
  const deleted = new Set(rows.map(([, p]) => p));
  const kept = atBase.fragments.filter(f => !deleted.has(f.path)).map(f => f.path);
  if (kept.length) return no(`a release folds every fragment on its merge base, but ${kept.join(', ')} stay`);
  const base = parseVersion(was.version)!;
  const w = versionWidth(was.version);
  const expected = fmtVersion(bumpVersion(base, effectiveBump(o.policy.bump === 'patch' ? 'patch' : 'micro', atBase.fragments), w), w);
  if (now.version !== expected || cmpVersion(parseVersion(now.version)!, base) <= 0) return no(`the head carries ${now.version}; the release of ${was.version} with these fragments is ${expected}`);
  const receipt = buildReceipt({ repoRoot: o.repoRoot, gated: o.mergeBase, current: o.head, policy: o.policy, policyLabel: 'base', versionRel: now.rel, oldVersion: was.version, newVersion: now.version });
  if ('error' in receipt) return no(receipt.error);
  const residual = receipt.files.filter(f => f.verdict === 'changed');
  const outside = residual.filter(f => !matchesAny(o.policy.release_outputs, f.path));
  if (outside.length) return no(`more than the stamp changed: ${outside.map(f => `${f.path} (${f.residual ?? f.rule})`).join(', ')}`);
  const gone = git(o.repoRoot, ['diff', '--name-only', '--no-renames', '--diff-filter=D', o.mergeBase, o.head]).out.split('\n').filter(f => f && matchesAny(o.policy.release_outputs, f));
  if (gone.length) return no(`a release regenerates its outputs and never deletes one, but it deletes ${gone.join(', ')}`);
  const manifest = (rev: string) => { const r = git(o.repoRoot, ['show', `${rev}:package.json`]); try { return r.ok ? (JSON.parse(r.out).version as string | undefined) ?? null : null; } catch { return null; } };
  const npmWas = manifest(o.mergeBase);
  const npmWant = npmWas === null ? null : expected.split('.').slice(0, npmWas.split('.').length).join('.');
  if (now.rel !== 'package.json' && manifest(o.head) !== npmWant) return no(`package.json carries version ${manifest(o.head)}; the release sets ${npmWant}`);
  const lock = git(o.repoRoot, ['show', `${o.head}:package-lock.json`]);
  if (lock.ok) { try { const l = JSON.parse(lock.out); if (l.version !== npmWant || (l.packages?.[''] && l.packages[''].version !== npmWant)) return no(`package-lock.json's root version is not ${npmWant}`); } catch { return no('package-lock.json at the head is not JSON'); } }
  if (o.policy.changelog) {
    const sections = (rev: string) => { const r = git(o.repoRoot, ['show', `${rev}:${o.policy.changelog}`]); return r.ok ? parseChangelog(r.out).sections : []; };
    const [was, is] = [sections(o.mergeBase).filter(s => !s.unreleased), sections(o.head)];
    const [before, after] = [was.map(s => s.version), is.map(s => s.unreleased ? 'Unreleased' : s.version)];
    const rewritten = was.filter((s, i) => is[i + 1]?.lines.join('\n').trimEnd() !== s.lines.join('\n').trimEnd()).map(s => s.version);
    if (rewritten.length) return no(`${o.policy.changelog} rewrites the released section(s) ${rewritten.slice(0, 3).join(', ')}; a release only adds its own section on top`);
    if (after[0] !== now.version || after.slice(1).join(' ') !== before.join(' ')) return no(`${o.policy.changelog} must add one [${now.version}] heading on top of the released headings it had (${after.slice(0, 3).join(', ')} …)`);
  }
  const outputs = !o.policy.release_tool ? residual.map(f => f.path) : [...new Set([...residual.map(f => f.path), ...git(o.repoRoot, ['ls-tree', '-r', '--name-only', o.head]).out.split('\n').filter(f => f && matchesAny(o.policy.release_outputs, f))])];
  if (outputs.length) {
    if (!o.policy.release_tool) return no(`${outputs.join(', ')} changed and the policy names no release_tool to regenerate them`);
    const regen = regeneratedAtBase({ repoRoot: o.repoRoot, head: o.head, baseVersion: now.version, tool: o.policy.release_tool, outputs });
    if (regen.kind === 'error') return no(regen.reason);
    if (regen.kind === 'differs') return no(`${regen.files.join(', ')} is not what release_tool generates at ${now.version}`);
  }
  return { ok: true, version: now.version, fragments: atBase.fragments.map(f => f.path) };
}

export interface OpenOptions {
  repoRoot: string; base: string; dryRun?: boolean; now?: Date;
  gh?: (args: string[], cwd: string) => { ok: boolean; out: string; err: string };
  env?: Record<string, string | undefined>;
}
export type OpenResult =
  | { ok: true; version: string; branch: string; head?: string; pr?: string; url?: string; lines: string[] }
  | { ok: false; code: NonNullable<RestampResult['code']>; message: string; lines: string[] };

const defaultGh = (args: string[], cwd: string) => {
  const r = spawnSync('gh', args, { cwd, encoding: 'utf8', timeout: 120_000 });
  return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
};

/**
 * Stamp a fresh worktree of origin/<base> with gstack-restamp --release, commit only the stamped files (detached, so no
 * local branch is left behind), force-push the commit to release/<version> (a reopen after RELEASE_STAMP_INVALID
 * replaces the old release branch) and open the release PR, or on a reopen rewrite the open PR's body to the new stamp's. The Captain lands it with gstack-ship-queue land --pr <n> --pin <head> once its
 * checks are green; the stable cut then tags the new version. --dry-run stamps and prints the diff, and creates nothing.
 */
export function openRelease(o: OpenOptions): OpenResult {
  const gh = o.gh ?? defaultGh;
  const lines: string[] = [];
  const fail = (code: NonNullable<RestampResult['code']>, message: string): OpenResult => ({ ok: false, code, message, lines });
  if (!o.dryRun && isLabSession(o.env ?? process.env)) {
    return fail('RELEASE_STAMP_INVALID', 'LAB_PR_MUTATION_REFUSED: refusing release branch push and PR creation from an experimental lab session; roll back to stable gstack first');
  }
  const fetch = git(o.repoRoot, ['fetch', '-q', 'origin', o.base]);
  if (!fetch.ok) return fail('RELEASE_STAMP_INVALID', `git fetch origin ${o.base} failed: ${fetch.err.split('\n')[0]}`);
  const baseSha = git(o.repoRoot, ['rev-parse', `origin/${o.base}`]).out;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-release-stamp-'));
  const dir = path.join(tmp, 'worktree');
  try {
    const add = git(o.repoRoot, ['worktree', 'add', '--detach', '-q', dir, baseSha]);
    if (!add.ok) return fail('RELEASE_STAMP_INVALID', `cannot create the release worktree: ${add.err}`);
    const nm = path.join(o.repoRoot, 'node_modules');
    if (fs.existsSync(nm)) fs.symlinkSync(nm, path.join(dir, 'node_modules'), 'dir');
    const stamp = restamp({ repoRoot: dir, base: o.base, release: true, policyFrom: 'base', allowRepoCommands: true, dryRun: !!o.dryRun, now: o.now });
    for (const s of stamp.stages) lines.push(`STAGE: ${s.name} ${s.status}${s.detail ? ` (${s.detail})` : ''}`);
    if (stamp.status === 'refused' || stamp.status === 'failed') return fail(stamp.code ?? 'RESTAMP_CONFLICT', stamp.message ?? 'the release stamp did not complete');
    const version = stamp.newVersion!;
    const branch = `release/${version}`;
    lines.push(`RELEASE: ${stamp.oldVersion} -> ${version} at origin/${o.base} ${baseSha.slice(0, 12)}`);
    const loaded = loadPolicyFromBase(dir, o.base);
    if (isUnavailable(loaded)) {
      return fail('RELEASE_STAMP_INVALID', `cannot resolve base policy: ${loaded.detail}`);
    }
    const fragDir = loaded.policy.changelog_fragments?.dir.replace(/\/+$/, '');
    if (!fragDir) {
      return fail('RELEASE_STAMP_INVALID', 'cannot resolve changelog_fragments directory from base policy');
    }
    const atBase = readFragments(dir, baseSha, fragDir, null, loaded.policy.changelog);
    if (atBase.errors.length) {
      return fail('RELEASE_STAMP_INVALID', `${atBase.errors[0]!.path}: ${atBase.errors[0]!.message}`);
    }
    const baseFragmentPaths = atBase.fragments.map(f => f.path);
    if (o.dryRun) {
      const checked = validateFoldedReleaseNotes(dir, baseSha, baseFragmentPaths);
      if (!checked.ok) return fail('RELEASE_STAMP_INVALID', checked.message);
      return { ok: true, version, branch, lines: [...lines, stamp.diff ?? ''] };
    }
    const folded = /folded (.+?)(;|$)/.exec(stamp.stages.find(s => s.name === 'changelog')?.detail ?? '')?.[1] ?? 'see the CHANGELOG diff';
    for (const step of [['add', '-A', '--', ...(stamp.files ?? [])], ['commit', '-q', '-m', `Release v${version}`]]) {
      const r = git(dir, step);
      if (!r.ok) return fail('RELEASE_STAMP_INVALID', `git ${step[0]} failed in the release worktree: ${r.err.split('\n')[0]}`);
    }
    const head = git(dir, ['rev-parse', 'HEAD']).out;
    const diffDel = git(dir, ['diff', '--name-only', '--no-renames', '--diff-filter=D', baseSha, head, '--', fragDir + '/']);
    if (!diffDel.ok) return fail('RELEASE_STAMP_INVALID', `cannot list folded changelog fragments: ${diffDel.err.split('\n')[0]}`);
    const deletedFragments = diffDel.out.split('\n').filter(f => f.endsWith('.md') && f !== `${fragDir}/README.md`);
    const deletedSet = new Set(deletedFragments);
    const missing = baseFragmentPaths.filter(p => !deletedSet.has(p));
    if (missing.length) {
      return fail('RELEASE_STAMP_INVALID', `release commit did not fold base fragment(s): ${missing.join(', ')}`);
    }
    const checked = validateFoldedReleaseNotes(dir, baseSha, deletedFragments);
    if (!checked.ok) return fail('RELEASE_STAMP_INVALID', checked.message);
    const notes = checked.notes;
    const push = git(dir, ['push', '-q', '--force', 'origin', `HEAD:refs/heads/${branch}`]);
    if (!push.ok) return fail('RELEASE_STAMP_INVALID', `git push origin ${branch} failed: ${push.err.split('\n')[0]}`);
    lines.push(`PUSHED: ${branch} ${head}`);
    const body = withAgentNotes([
      `v${version} ships ${notes.length} user-visible change${notes.length === 1 ? '' : 's'}, listed one per line under Release notes with the pull request that made each.`,
      '', 'It changes only the version, the CHANGELOG and the files generated from them, so it needs no review: merge it once its checks are green.',
      '', '## Release notes', '', ...(notes.length ? notes : ['- No user-visible changes.']), '',
    ].join('\n'), [
      `Release stamp for v${version}, made by \`gstack-release-stamp open\` (\`gstack-restamp --release\`) on origin/${o.base} ${baseSha.slice(0, 12)}: VERSION, the package.json version, the CHANGELOG and the release outputs.`,
      '', `Folds: ${folded}`, '',
      `Land it with \`gstack-ship-queue land --pr <this PR> --pin ${head}\` once its checks are green. land checks that this head is exactly the release stamp of its merge base (RELEASE_STAMP_INVALID otherwise), so a release PR needs no /ship receipt.`,
    ].join('\n'));
    const posted = foldSections(body);
    const open = gh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'url,isCrossRepository', '--jq', '[.[] | select(.isCrossRepository | not)][0].url // ""'], dir);
    const reopened = open.ok && !!open.out.trim();
    if (!reopened && hostPublishes(o.env)) {
      const view = gh(['repo', 'view', '--json', 'nameWithOwner,url'], dir);
      let dest: { repo: string; host: string } | undefined;
      try { const v = JSON.parse(view.out); dest = { repo: String(v.nameWithOwner ?? ''), host: new URL(String(v.url)).host }; } catch { dest = undefined; }
      if (!view.ok || !dest?.repo) return fail('RELEASE_STAMP_INVALID', `cannot resolve the repository the release PR belongs to (gh repo view --json nameWithOwner,url: ${view.err.trim().split('\n')[0] || 'no repository'}); ${branch} is pushed, so open its PR with the host's PR tool`);
      lines.push(handOff({ op: 'pr-create', ...dest, base: o.base, head: branch, parts: [['title', `v${version} release`], ['body', posted]], env: o.env }).trimEnd(), `NEXT: gstack-ship-queue land --pr <n> --pin ${head} once the PR the host opens has green checks`);
      return { ok: true, version, branch, head, lines };
    }
    const pr = reopened ? open : gh(['pr', 'create', '--base', o.base, '--head', branch, '--title', `v${version} release`, '--body', posted], dir);
    if (!pr.ok) return fail('RELEASE_STAMP_INVALID', `gh pr create failed (${pr.err.trim().split('\n')[0]}); ${branch} is pushed, so open its PR by hand`);
    if (reopened && hostPublishes(o.env)) {
      const view = gh(['repo', 'view', '--json', 'nameWithOwner,url'], dir);
      let dest: { repo: string; host: string } | undefined;
      try { const v = JSON.parse(view.out); dest = { repo: String(v.nameWithOwner ?? ''), host: new URL(String(v.url)).host }; } catch { dest = undefined; }
      if (!view.ok || !dest?.repo) return fail('RELEASE_STAMP_INVALID', `cannot resolve the repository the release PR belongs to (gh repo view --json nameWithOwner,url: ${view.err.trim().split('\n')[0] || 'no repository'}); ${branch} is pushed with the new stamp, but its PR still has the old body, so replace the body with the host's PR tool`);
      const target = /\/pull\/(\d+)/.exec(pr.out.trim().split('\n').pop() ?? '')?.[1];
      lines.push(handOff({ op: 'pr-body', target, ...dest, parts: [['body', posted]], env: o.env }).trimEnd());
    } else if (reopened) {
      const edit = gh(['pr', 'edit', pr.out.trim().split('\n').pop() ?? '', '--body', posted], dir);
      if (!edit.ok) return fail('RELEASE_STAMP_INVALID', `gh pr edit failed (${edit.err.trim().split('\n')[0]}); ${branch} is pushed with the new stamp, but its PR still has the old body, so replace the body by hand`);
    }
    const url = pr.out.trim().split('\n').pop() ?? '';
    const n = /\/pull\/(\d+)/.exec(url)?.[1];
    lines.push(`RELEASE_PR: ${n ? `#${n} ` : ''}${url}`, `NEXT: gstack-ship-queue land --pr ${n ?? '<n>'} --pin ${head} once its checks are green`);
    return { ok: true, version, branch, head, pr: n, url, lines };
  } finally {
    git(o.repoRoot, ['worktree', 'remove', '--force', dir]);
    fs.rmSync(tmp, { recursive: true, force: true });
    git(o.repoRoot, ['worktree', 'prune']);
  }
}
