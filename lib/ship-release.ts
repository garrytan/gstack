/**
 * ship-release — the two steps of /gstack-ship a program does better than prose: picking the version (`version`) and
 * pushing exactly the commit the tests passed on, after a key scan of every commit the remote it goes to doesn't have (`push`).
 * Each prints result lines, and `STOP:` where the agent has to repair or decide something.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBaseBranch } from './ship-policy';
import { isLabSession } from './lab-provenance';
import { redactFindingSpans, scan } from './redact-engine';
import { describeMessages, isCredential, pushUrls, scanPushedMessages } from './commit-message-scan';
import { bumpVersion, cmpVersion, fmtVersion, parseVersion, versionWidth, type Bump } from './version-source';
import { PREPUSH_CHECK_IDS } from './pregate/index';
import { checkBranch, loadPlainTitlePolicy, type PlainFinding } from './plain-title';
import { gitPath } from './git-path';
import { pushDestination } from './push-destination';
import { firstPushSecrets, pushSecrets } from './ship-push-secrets';
import { bin, binAsync, firstLine, flagReader, fragmentPath, git, gitAsync, pregateStepTimeoutArgs, pregateTimeLimit, pushBudget, Report, shipPolicy, STEP_TIMEOUT_USAGE, stepBudget, stepTimeoutValid } from './ship-bin-common';

export const RELEASE_HELP = `gstack-ship-release — the version and the push of /gstack-ship (ship/SKILL.md)

  version --base <base> [--bump micro|patch|minor|major] [--version <v>] [--keep-current] [--accept-incomplete] [--why <text>] [--answer <owner's words>]
      picks the next free version and writes it (with --regen-digest --changelog), or says the project keeps none;
      --keep-current (or --version <current>) keeps VERSION; under bump ask a session no person answers needs --answer before a bump is written
  push --branch <branch> --sha <commit you tested> [--base <base>] [--step-timeout <s>]
      refuses when HEAD isn't that commit or the tree isn't clean, runs the project's pregate guards, scans every commit
      the remote doesn't have for keys, then pushes that commit (never by force) to branch.<branch>.pushRemote, else
      remote.pushDefault, else origin

--step-timeout <s>: the whole gstack-pregate run's budget, 1 to 86400; unset, the base .gstack/pregate.json step_timeout_s
  applies, else 3600 s; at the limit it is stopped and prints PREGATE: time limit hit with the way out. git push, which runs the repository's
  own pre-push hook, gets the same budget again; there step_timeout_s counts as at least 600 s

At most 30 lines each; STOP: names what the agent must decide or repair, and nothing after it ran.
Exit codes: 0 ok · 2 usage · 3 STOP`;

const LEVELS: Bump[] = ['micro', 'patch', 'minor', 'major'];
const KEPT_NEXT = 'changelog entry under ## [Unreleased] or left to the repo\'s release process; no version in the pull request title';

function classify(cwd: string, base: string): { state?: string; json?: any; error?: string } {
  const c = bin(cwd, 'gstack-version-bump', ['classify', '--base', base], 60_000);
  if (c.status !== 0) return { error: firstLine(c.stderr) || `exit ${c.status}` };
  try { const json = JSON.parse(c.stdout); return { state: json.state, json }; } catch { return { error: 'classify printed no JSON' }; }
}

/** The first component that changed from base to current (an absent fourth is zero). */
function derivedLevel(base: string, current: string): Bump | null {
  const a = parseVersion(base), b = parseVersion(current);
  if (!a || !b) return null;
  const order: Bump[] = ['major', 'minor', 'patch', 'micro'];
  const i = a.findIndex((n, k) => n !== b[k]);
  return i < 0 ? null : order[i]!;
}

function queue(cwd: string, base: string, level: Bump, baseVersion: string): { version?: string; json?: any; note: string } {
  const r = bin(cwd, 'gstack-next-version', ['--base', base, '--bump', level, '--current-version', baseVersion], 180_000);
  let json: any;
  try { json = JSON.parse(r.stdout); } catch { return { note: `unverified (gstack-next-version exit ${r.status}, no JSON)` }; }
  const usable = r.status === 0 && typeof json.version === 'string' && parseVersion(json.version) && (json.offline === false || json.fallback === 'git');
  return usable ? { version: json.version, json, note: json.offline ? 'git-fallback' : 'live' } : { json, note: 'unverified (offline without the git fallback, or no valid version)' };
}

export function version(argv: readonly string[], cwd: string): Report {
  const { flag, has } = flagReader(argv);
  const base = flag('--base')!;
  const r = new Report();
  const policy = shipPolicy(cwd, base);
  const fragment = fragmentPath(policy, cwd);
  if (policy?.queue_mode === 'stamp-at-merge' || fragment) return r.add(`VERSION: skipped (policy: ${fragment ? 'changelog_fragments' : 'queue_mode stamp-at-merge'}; the merge stamps it)`).next(fragment ? `write the changelog entry as ${fragment} (entry text only, no heading), never an [Unreleased] section` : 'write the CHANGELOG entry under ## [Unreleased]');
  let c = classify(cwd, base);
  if (c.error) return r.stop(`a configured version file is missing, empty, unreadable or malformed: ${c.error}; fix it or its pin, then rerun (never substitute 0.0.0.0)`);
  const never = policy?.bump === 'never';
  if (never && (c.state === 'ALREADY_BUMPED' || c.state === 'DRIFT_STALE_PKG')) return r.stop(`VERSION moved from ${c.json.baseVersion} to ${c.json.currentVersion} but the policy says bump never: put VERSION and the manifest back to the base version, or change the policy`);
  if (c.state === 'DRIFT_STALE_PKG') {
    const rep = bin(cwd, 'gstack-version-bump', ['repair'], 60_000);
    r.add(`REPAIR: ${rep.status === 0 ? 'package manifest synced to VERSION' : `failed (${firstLine(rep.stderr)})`}`);
    if (rep.status !== 0) return r.stop('gstack-version-bump repair failed; fix the manifest, then rerun');
    c = classify(cwd, base);
    if (c.error || c.state !== 'ALREADY_BUMPED') return r.stop(`after repair the state is ${c.state ?? c.error}; reconcile by hand, then rerun`);
  }
  const j = c.json;
  if (c.state === 'NO_VERSION') return r.add(`VERSION: skipped (no version source: ${j.versionSource?.path ?? '-'}, ${j.versionSource?.reason ?? '-'})`).next('ship without a version: none in the changelog heading or the pull request title');
  if (c.state === 'DRIFT_UNEXPECTED') return r.stop('package.json disagrees with VERSION while VERSION matches base: reconcile the manual edit, then rerun');
  if (c.state !== 'FRESH' && c.state !== 'ALREADY_BUMPED') return r.stop(`unknown classify state ${c.state}`);
  const explicit = flag('--version');
  if (explicit && !parseVersion(explicit)) return r.stop(`--version ${explicit} is not a version`);
  const fresh = c.state === 'FRESH';
  const asked = flag('--bump') as Bump | undefined;
  if (asked && !LEVELS.includes(asked)) return r.stop(`--bump ${asked} is not micro, patch, minor or major`);
  if (never) {
    if (asked || (explicit && cmpVersion(parseVersion(explicit)!, parseVersion(j.baseVersion)!) !== 0)) return r.stop(`policy bump never: unit PRs keep VERSION at ${j.baseVersion}; a release bump belongs to the release process (gstack-version-bump write), never /gstack-ship`);
    return r.add(`VERSION: ${j.baseVersion} kept (policy: bump never; no write)`).next(KEPT_NEXT);
  }
  const atBase = !!explicit && cmpVersion(parseVersion(explicit)!, parseVersion(j.baseVersion)!) === 0;
  const keep = fresh && (has('--keep-current') || atBase);
  const mover = asked ? `--bump ${asked}` : explicit && !atBase ? `--version ${explicit}` : '';
  if (keep && mover) return r.stop(`${mover} moves VERSION and ${has('--keep-current') ? '--keep-current' : `--version ${explicit}`} keeps it: pass one`);
  if (keep) return r.add(`VERSION: ${j.baseVersion} kept (FRESH, ${has('--keep-current') ? '--keep-current' : `--version ${explicit}`}; no write)`).next(KEPT_NEXT);
  const level = fresh ? asked ?? (policy?.bump === 'patch' ? 'patch' : undefined) : asked ?? derivedLevel(j.baseVersion, j.currentVersion) ?? undefined;
  if (!level) {
    const stat = git(cwd, ['diff', `origin/${base}`, '--shortstat']).stdout.trim();
    return r.stop(`BUMP_LEVEL needed (FRESH, ${stat || 'no diff'}): MICRO under 50 lines, PATCH 50+ with no feature signal, MINOR/MAJOR ask first; rerun with --bump <level>, or with --keep-current to leave VERSION at ${j.baseVersion}`);
  }
  const answer = flag('--answer');
  if (explicit && cmpVersion(parseVersion(explicit)!, parseVersion(j.baseVersion)!) <= 0) return r.stop(`${explicit} is not above the base version ${j.baseVersion}`);
  const rewrites = fresh ? !!asked : !!explicit && cmpVersion(parseVersion(explicit)!, parseVersion(j.currentVersion)!) !== 0;
  if (rewrites && policy?.bump !== 'patch' && !answer) {
    const kind = bin(cwd, 'gstack-session-kind', [], 30_000).stdout.trim() || 'unknown';
    const pick = [asked && `--bump ${asked}`, explicit && `--version ${explicit}`].filter(Boolean).join(' ');
    if (kind !== 'interactive') return r.stop(`BUMP_ANSWER_REQUIRED (${kind} session, bump ask): a version bump is the owner's approval, and a brief's "take the recommended option" is not an answer. Ask: ${pick} (recommended), keep ${fresh ? j.baseVersion : j.currentVersion} (--keep-current), or stop; then rerun with ${pick} --answer "<their words>". A repo whose unit PRs never bump sets bump never; one that always takes PATCH sets bump patch`);
  }
  let q = queue(cwd, base, level, j.baseVersion);
  if (q.json?.complete === false) q = queue(cwd, base, level, j.baseVersion);
  if (q.json?.complete === false && !has('--accept-incomplete')) return r.stop(`the queue read is incomplete (unknown_claims=${(q.json.unknown_claims ?? []).join(',')}): ask to use ${q.version ?? 'the pick'} (recommended; Version Gate rereads the queue) and rerun with --accept-incomplete, or stop`);
  for (const w of (q.json?.warnings ?? []).slice(0, 3)) r.add(`QUEUE_WARNING: ${String(w).slice(0, 200)}`);
  let next = explicit ?? (fresh ? q.version ?? fmtVersion(bumpVersion(parseVersion(j.baseVersion)!, level, versionWidth(j.baseVersion)), versionWidth(j.baseVersion)) : j.currentVersion);
  if (!fresh && !explicit && q.version && q.version !== j.currentVersion && !has('--keep-current')) {
    return r.stop(`ALREADY_BUMPED at ${j.currentVersion} but the queue picks ${q.version}: ask to rebump (rerun with --version ${q.version}; refresh the CHANGELOG and PR title) or keep (rerun with --keep-current; CI rejects a collision)`);
  }
  const sibling = (q.json?.active_siblings ?? []).find((s: any) => s.version && parseVersion(s.version) && cmpVersion(parseVersion(s.version)!, parseVersion(next)!) >= 0);
  if (sibling && !explicit) return r.stop(`sibling ${sibling.branch} holds ${sibling.version} >= ${next}: choose to advance past it (rerun with --version <v>) or stop and sync`);
  if (!fresh && explicit === undefined) {
    r.add(`VERSION: ${j.baseVersion} -> ${next} level=${level} state=ALREADY_BUMPED queue=${q.note} (kept, no write)`);
    return r.next(`changelog entry under ${next}, and v${next} at the front of the pull request title`);
  }
  if (cmpVersion(parseVersion(next)!, parseVersion(j.baseVersion)!) <= 0) return r.stop(`${next} is not above the base version ${j.baseVersion}`);
  const changelog = typeof policy?.changelog === 'string' ? policy.changelog : 'CHANGELOG.md';
  let w = bin(cwd, 'gstack-version-bump', ['write', '--version', next, '--regen-digest', '--changelog', changelog], 300_000);
  if (w.status === 3) {
    bin(cwd, 'gstack-version-bump', ['repair'], 60_000);
    w = classify(cwd, base).state === 'ALREADY_BUMPED' ? { ...w, status: 0, stdout: w.stdout || '{}' } : w;
  }
  if (w.status !== 0) return r.stop(`gstack-version-bump write exited ${w.status}: ${firstLine(w.stderr)}${w.status === 2 ? ' (nothing was written)' : ''}`);
  let wrote: any = {};
  try { wrote = JSON.parse(w.stdout); } catch { /* reported below */ }
  r.add(`VERSION: ${j.baseVersion} -> ${next} level=${level} state=${c.state} queue=${q.note} wrote=${wrote.wrote ?? next}`);
  if (wrote.agentsDigest === false) r.next('run bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null scripts/gen-agents-digest.ts and stage the digest with the bump');
  const why = flag('--why') ?? `${level} bump from the diff`;
  bin(cwd, 'gstack-decision-log', [JSON.stringify({ decision: `Ship ${next} (${level})`, rationale: answer ? `${why}; owner: ${answer}` : why, scope: 'repo', source: 'skill', confidence: 9 })], 30_000);
  return r.next(`changelog entry under ${next}, and v${next} at the front of the pull request title`);
}

/**
 * The pre-push housekeeping guards (docs/pregate.md#prepush): `gstack-pregate --stage guards` before every push, so a stale golden, a size ratchet or a type error fails here instead of a CI round. A pass recorded at HEAD's
 * exact tree by an earlier push (under .git, which no commit can carry) is reused, never rerun.
 */
async function prepushGuards(cwd: string, branch: string, base: string | undefined, stepTimeout: string | undefined): Promise<{ line: string; stop?: string; code?: PushFailure; noBase?: true }> {
  const guards = gitPath(cwd, 'gstack/pregate-guards.json');
  if (!guards.ok) return { line: 'GUARDS: not run (no git directory path for their record)', stop: `${guards.error}: rerun push` };
  const tree = git(cwd, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
  const out = guards.path;
  let rec: { tree?: string; checks?: { id: string; status: string; detail?: string }[] } = {};
  try { rec = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* no earlier push recorded one */ }
  const rows = PREPUSH_CHECK_IDS.map(id => rec.checks?.find(c => c.id === id));
  if (tree && rec.tree === tree && rows.every(row => row?.status === 'pass')) return { line: `GUARDS: pass (reused from ${path.basename(out)} at tree ${tree.slice(0, 12)}: ${rows.map(row => `${row!.id} ${row!.detail ?? 'pass'}`).join('; ')})` };
  fs.rmSync(out, { force: true });
  const policyBase = resolveBaseBranch(cwd, base);
  const step = stepBudget(cwd, policyBase, stepTimeout);
  const pg = await binAsync(cwd, 'gstack-pregate', ['--stage', 'guards', '--allow-repo-commands', '--json', '--out', out, ...(base ? ['--base', base] : []), ...pregateStepTimeoutArgs(cwd, policyBase, step, stepTimeout)], step.seconds * 1000, { parentGuard: true, maxBytes: 64 * 1024 * 1024 });
  if (pg.timedOut) { const t = pregateTimeLimit("the pre-push guards' pregate", step, pg, policyBase, 'rerun push', false); return { line: t.line, stop: t.stop }; }
  let res: { status?: string; verdict?: string; tree?: string; code?: string; detail?: string; fix?: string; checks?: { id: string; status: string; detail?: string; fix?: string }[] } = {};
  try { res = JSON.parse(pg.stdout.trim().split('\n').pop() ?? ''); } catch { /* unreadable: stops below */ }
  const heads = res.status === 'refused' && res.code === 'POLICY_SOURCE_UNAVAILABLE' ? git(cwd, ['ls-remote', '--heads', 'origin'], 120_000) : null;
  if (heads && heads.status !== 0) return { line: 'GUARDS: not run (origin unreachable)', stop: `cannot verify the remote branch (${firstLine(heads.stderr)}): restore access before pushing`, code: 'PUSH_GIT_FAILED' };
  if (heads && heads.stdout.split('\n').every(l => !l.trim() || l.trim().endsWith(`\trefs/heads/${branch}`))) return { line: `GUARDS: not run (origin has no branch but ${branch}, so no base to read guards from)`, noBase: true };
  if (res.status === 'refused') return { line: `GUARDS: refused ${res.code}`, stop: `the pre-push guards could not run (${res.detail}; fix: ${res.fix}): repair it, then rerun push` };
  const bad = (res.checks ?? []).filter(c => c.status !== 'pass' && c.status !== 'warn').map(c => `${c.id}: ${c.fix ?? c.detail ?? c.status}`).join('; ');
  if (res.tree && res.tree !== tree) return { line: `GUARDS: not certified (they checked the working tree ${res.tree.slice(0, 12)}, not HEAD's tree ${tree.slice(0, 12)})`, stop: `the working tree differs from HEAD (uncommitted or untracked files): commit or stash them, then rerun push${bad ? `; the guards also reported ${bad}` : ''}` };
  if (git(cwd, ['rev-parse', 'HEAD^{tree}']).stdout.trim() !== tree) return { line: 'GUARDS: not certified (HEAD moved while the guards ran)', stop: 'HEAD changed while the guards ran: rerun push' };
  const verdict = res.verdict ?? `unreadable (exit ${pg.status}: ${firstLine(pg.stderr)})`;
  const line = `GUARDS: ${verdict}${res.checks ? ` (${res.checks.map(c => `${c.id} ${c.detail ?? c.status}`).join('; ')})` : ''}`;
  if (pg.status === 0 && /^(pass|warn)/.test(verdict)) return { line };
  return { line, stop: `the pre-push guards did not pass (${bad || firstLine(pg.stderr || pg.stdout)}): fix it, commit, then rerun push` };
}

/** Every push run's last line (docs/unattended.md#push-line): outside observers match it instead of a git push call. */
export type PushFailure = 'PUSH_REFUSED' | 'PUSH_REJECTED' | 'PUSH_GIT_FAILED';
export const pushFailedLine = (code: PushFailure) => `PUSH: failed reason=${code}`;

/**
 * Secret-scanner rules a branch name breaks: a pushed name is public and no other scan reads it. A credential refuses,
 * other private data warns. `_` is a word character to the rules, so every run of `_`-separated parts is scanned too.
 */
function branchSecrets(branch: string): { credentials: string[]; other: string[] } {
  const parts = branch.split('_');
  const runs = parts.flatMap((_, i) => parts.slice(i).map((_p, n) => parts.slice(i, i + n + 1).join('_')));
  const found = scan(runs.join('\n')).findings.filter(f => f.tier !== 'LOW');
  const ids = (list: typeof found) => [...new Set(list.map(f => f.id))];
  return { credentials: ids(found.filter(isCredential)), other: ids(found.filter(f => !isCredential(f))) };
}

/**
 * With `redact_prepush_hook: true` (asked once by ./setup), every repository gstack pushes from gets the managed pre-push
 * key scan for plain `git push` too. Another tool's hook, core.hooksPath and a linked hooks directory stay untouched.
 */
function prepushHook(cwd: string): string {
  if (bin(cwd, 'gstack-config', ['get', 'redact_prepush_hook'], 30_000).stdout.trim() !== 'true') return '';
  if (git(cwd, ['config', '--get', 'core.hooksPath']).status !== 1) return 'HOOK: not installed (core.hooksPath is set)';
  const dir = path.resolve(cwd, git(cwd, ['rev-parse', '--git-path', 'hooks']).stdout.trim());
  const hook = path.join(dir, 'pre-push');
  const at = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
  if (at(dir)?.isSymbolicLink()) return 'HOOK: not installed (the hooks directory is a link)';
  const there = at(hook);
  if (there && !(there.isFile() && fs.readFileSync(hook, 'utf8').split('\n').includes('# gstack-redact pre-push (managed)'))) return 'HOOK: not installed (this repository has its own pre-push hook)';
  const r = bin(cwd, 'gstack-redact', ['install-prepush-hook'], 60_000);
  return r.status === 0 ? 'HOOK: the pre-push key scan is installed here' : `HOOK: not installed (${firstLine(r.stderr || r.stdout)})`;
}

export async function push(argv: readonly string[], cwd: string): Promise<Report> {
  const r = new Report();
  return r.add(await pushOnce(argv, cwd, r));
}

/** Links the branch to origin, which gh pr create needs. A push stopped at its limit can land without moving the tracking ref, so refresh moves it, as a finished push does. */
function linkUpstream(cwd: string, dest: string, branch: string, head: string, r: Report, refresh: boolean): void {
  const steps = dest === 'origin' ? [['config', `branch.${branch}.remote`, dest], ['config', `branch.${branch}.merge`, `refs/heads/${branch}`]] : [];
  if (refresh) steps.push(['update-ref', `refs/remotes/${dest}/${branch}`, head]);
  const failed = steps.map(args => git(cwd, args)).find(x => x.status !== 0);
  if (failed) r.add(`UPSTREAM: ${branch} is not fully linked to ${dest}/${branch} (${firstLine(failed.stderr)})`);
}

async function pushOnce(argv: readonly string[], cwd: string, r: Report): Promise<string> {
  const { flag } = flagReader(argv);
  const refuse = (what: string, code: PushFailure = 'PUSH_REFUSED') => { r.stop(what); return pushFailedLine(code); };
  if (isLabSession(process.env)) return refuse('LAB_PR_MUTATION_REFUSED: refusing git push from an experimental lab session; roll back to stable gstack before pushing to origin');
  if (process.env.GSTACK_SESSION_KIND === 'unattended') return refuse('UNATTENDED_SHIP: no push and no pull request from a run nobody can answer; hand the branch, the commit and the test results to the session that started this one');
  const branch = git(cwd, ['branch', '--show-current']).stdout.trim();
  if (!branch) return refuse('detached HEAD: push needs the feature branch');
  const to = pushDestination(branch, args => git(cwd, args));
  if ('error' in to) return refuse(`${to.error}, then rerun push`);
  const dest = to.remote;
  const secrets = branchSecrets(branch);
  if (secrets.credentials.length) return refuse(`the branch name holds a secret (${secrets.credentials.join(', ')}), and a pushed name is public: rename it with git branch -m <new name>, then rerun push --branch <new name>; if this name is already on ${dest}, delete it there and replace the credential`);
  if (secrets.other.length) r.add(`BRANCH: warning the name may hold private data (${secrets.other.join(', ')}), and a pushed name is public`);
  if (branch !== flag('--branch')) return refuse(`HEAD is on ${branch}, not ${flag('--branch')}: check out the branch you are shipping, then rerun push`);
  const local = git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout.trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(local)) return refuse('git could not name the commit at HEAD: repair the repository, then rerun push');
  const tested = flag('--sha')!.toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(tested) || !local.startsWith(tested)) return refuse(`HEAD is ${local.slice(0, 12)}, not the tested commit ${tested.slice(0, 12)}: run the tests on HEAD, then rerun push with that commit`);
  const sealed = bin(cwd, 'gstack-pregate', ['sealed', '--remote', dest], 120_000);
  r.add(`SEALED: ${sealed.status === 0 ? 'clear' : sealed.status === 1 ? 'refused' : `not checked (exit ${sealed.status})`}`);
  if (sealed.status === 1) return refuse(`sealed output would be published: ${firstLine(sealed.stderr)}; remove it from the commits, run the tests again, then push`);
  if (sealed.status !== 0) return refuse(`the sealed-output guard did not run (exit ${sealed.status}: ${firstLine(sealed.stderr || sealed.stdout)}); repair it, then rerun push`);
  const guards = await prepushGuards(cwd, branch, flag('--base'), flag('--step-timeout'));
  r.add(guards.line);
  if (guards.stop) return refuse(guards.stop, guards.code);
  const keys = guards.noBase ? firstPushSecrets(cwd, local, branch, dest) : pushSecrets(cwd, local, flag('--base'), dest);
  r.add(keys.line);
  if (keys.stop) return refuse(keys.stop);
  const hook = prepushHook(cwd);
  if (hook) r.add(hook);
  // A dry run asks every push URL, with the remote's own settings, where the branch is: = at HEAD, * new. Exit 1 is a rejected update, which the push below reports.
  const ask = () => {
    const x = git(cwd, ['push', '--dry-run', '--no-verify', '--no-follow-tags', '--porcelain', dest, `${local}:refs/heads/${branch}`], 120_000);
    const states: string[] = x.stdout.match(/^[ =*!+-](?=\t)/gm) ?? [];
    return { read: states.length > 0 && (x.status === 0 || x.status === 1), error: firstLine(x.stderr) || 'git push would send no branch', isNew: states.includes('*'), holds: x.status === 0 && states.every(s => s === '=') };
  };
  const remote = ask();
  if (!remote.read) return refuse(`cannot verify the remote branch (${remote.error}): restore access before pushing`, 'PUSH_GIT_FAILED');
  if (remote.holds) { linkUpstream(cwd, dest, branch, local, r, true); r.next('open or update the pull request'); return `PUSH: already_pushed remote=${dest} ref=${branch} head=${local}`; }
  let plain: PlainFinding[] = [];
  try { if (remote.isNew) plain = checkBranch(branch, loadPlainTitlePolicy(git(cwd, ['rev-parse', '--show-toplevel']).stdout.trim())); }
  catch (e: any) { return refuse(`.gstack/plain-titles.json is invalid (${e.message}): fix it, then rerun push`); }
  if (plain.length) r.add(`BRANCH: warning ${plain.map(f => `"${f.match}"`).join(', ')} not plain words (docs/ship-policy.md#plain-titles); pushing it as named`);
  const messages = scanPushedMessages(cwd, { localSha: local, urls: pushUrls(cwd, dest) });
  if ('error' in messages) return refuse(`the commit messages could not be scanned for secrets (${messages.error}): repair it, then rerun push`);
  if (messages.secrets.length) return refuse(`a commit message holds a secret, and a pushed message is public: ${describeMessages(messages.secrets)}; ${messages.fix}, then rerun push`);
  if (messages.other.length) r.add(`COMMITS: warning a message may hold private data, and a pushed message is public: ${describeMessages(messages.other)}`);
  // git push runs the repository's own pre-push hook; at the limit both are stopped.
  const step = pushBudget(cwd, resolveBaseBranch(cwd, flag('--base')), flag('--step-timeout'));
  const p = await gitAsync(cwd, ['push', dest, `${local}:refs/heads/${branch}`], step.seconds * 1000);
  // The remote can take the update before the limit stops git, so the remote says whether it landed.
  const now = p.timedOut ? ask() : null;
  const landed = now?.holds === true;
  if (p.timedOut && !landed) return refuse(`git push ran past its ${step.seconds} s budget (${step.source}) and was stopped, with any pre-push hook it started; ${now?.read ? `${dest} does not show this commit yet` : 'the remote could not be read, so the commit may be on it'}: rerun push with --step-timeout <s> above ${step.seconds} (a repo sets its default with step_timeout_s; docs/pregate.md#step-timeout)`, 'PUSH_GIT_FAILED');
  if (p.status !== 0 && !landed) {
    if (/^remote: error: GH007:|\[remote rejected\][^\n]*\(push declined due to email privacy restrictions\)/m.test(p.stderr)) return refuse(`GitHub refused the push (GH007): a commit carries the private email address your account blocks from command-line pushes. Set git config user.email to your GitHub noreply address (github.com/settings/emails), rewrite every commit that carries the private one (git rebase origin/${flag('--base') ?? '<base>'} --exec 'git commit --amend --reset-author --no-edit'), run the tests again, then push; a fetch and merge will not fix it`, 'PUSH_REJECTED');
    if (/^ ! \[rejected\][^\n]*\((?:non-fast-forward|fetch first)\)$/m.test(p.stderr)) return refuse('non-fast-forward: fetch and merge the remote branch, run the tests again, then push; never force-push', 'PUSH_REJECTED');
    const declined = (/^remote: error: (GH\d{3}:.+)$/m.exec(p.stderr) ?? /^remote: error: (.+)$/m.exec(p.stderr) ?? /^ ! \[remote rejected\][^(\n]*\(([^)\n]+)\)$/m.exec(p.stderr))?.[1];
    const quoted = declined && redactFindingSpans(declined.replace(/[\x00-\x1f\x7f]/g, ' ').trim());
    if (declined) return refuse(`the remote refused the push (${quoted ? quoted.slice(0, 240) : 'its reason is withheld: the secret scanner could not redact it'}): change what it names, run the tests again, then push; a fetch and merge will not fix it; never force-push or bypass a guard`, 'PUSH_REJECTED');
    return refuse(`push failed (${firstLine(p.stderr)}): repair the auth, hook or network cause, run the tests again, then push; never bypass a guard`, 'PUSH_GIT_FAILED');
  }
  linkUpstream(cwd, dest, branch, local, r, landed);
  r.next('open or update the pull request');
  return `PUSH: pushed remote=${dest} ref=${branch} head=${local}`;
}

export async function release(argv: readonly string[], cwd: string): Promise<{ text: string; exit: number }> {
  const [cmd, ...rest] = argv;
  const { flag, has } = flagReader(rest);
  if (!cmd || cmd === '--help' || cmd === '-h' || has('--help')) return { text: RELEASE_HELP + '\n', exit: cmd ? 0 : 2 };
  const usage = (m: string) => ({ text: `gstack-ship-release: ${m}\n${cmd === 'push' ? `${pushFailedLine('PUSH_REFUSED')}\n` : ''}`, exit: 2 });
  if (cmd === 'version' && !flag('--base')) return usage('version needs --base <base>');
  if (cmd === 'push' && !flag('--branch')) return usage('push needs --branch <the branch you are shipping>');
  if (cmd === 'push' && !flag('--sha')) return usage('push needs --sha <the commit you tested>');
  const answer = flag('--answer');
  if (has('--answer') && (!answer?.trim() || answer.startsWith('--') || /[\r\n]/.test(answer) || answer.length > 200)) return usage('--answer needs the owner\'s words: one non-empty line of at most 200 characters');
  if (has('--step-timeout') && cmd === 'version') return usage('--step-timeout applies to push');
  if (has('--step-timeout') && !stepTimeoutValid(flag('--step-timeout'))) return usage(STEP_TIMEOUT_USAGE);
  const r = cmd === 'version' ? version(rest, cwd) : cmd === 'push' ? await push(rest, cwd) : null;
  if (!r) return usage(`unknown command ${cmd}; run gstack-ship-release --help`);
  return { text: r.render(), exit: r.exit };
}
