/**
 * ship-early-draft — default early draft PR after local checks pass so CI overlaps Steps 7-11 review.
 *
 * Runs fail-closed negative controls before pushing through `gstack-ship-release push --early`
 * (sealed, secrets, pre-push guards, plain branch) and opening a draft PR via `gstack-post pr-create --draft`.
 * Never writes passing rows to the evidence ledger or pregate receipt: final checks and receipts still bind exact final HEAD.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { defaultBaseBranch } from './default-base';
import { detectGitHost, parseGitHost, readHostFlag, type GitHost } from './git-host';
import { gitPath } from './git-path';
import { isConfigUnavailable, loadConfigFromBase } from './pregate/config';
import { remoteSlug } from './remote-identity';
import { isUnavailable, loadPolicyFromBase, loadPolicyFromHead, matchesAny, resolveBaseBranch } from './ship-policy';
import { readConfigKey, resolveStateRoot, type StateRootEnv } from './state-root';
import { bin, firstLine, flagReader, gh, git, glab, hostedOrigin, Report, type Run } from './ship-bin-common';

export type EarlyDraftReason =
  | 'opt_out_flag'
  | 'opt_out_env'
  | 'opt_out_config'
  | 'opt_out_config_invalid'
  | 'opt_out_git_config'
  | 'opt_out_branch_config'
  | 'repo_marker'
  | 'pre_publication_restricted'
  | 'branch_restricted'
  | 'forbid_paths_touched'
  | 'detached_head'
  | 'branch_mismatch'
  | 'on_base_branch'
  | 'no_commits_ahead'
  | 'local_checks_failed'
  | 'dirty_worktree'
  | 'no_remote'
  | 'no_hosted_remote'
  | 'host_cli_unavailable'
  | 'remote_unavailable'
  | 'pr_lookup_failed'
  | 'already_open'
  | 'consent_declined'
  | 'public_consent_required'
  | 'sealed_refused'
  | 'secrets_refused'
  | 'guards_refused'
  | 'push_refused'
  | 'push_rejected'
  | 'push_unavailable'
  | 'post_redaction_blocked'
  | 'post_plain_title_refused'
  | 'pr_create_unavailable';

export type EarlyDraftConsent = 'not-needed' | 'repo-policy' | 'granted' | 'declined' | 'ask';
export type RepoVisibility = 'private' | 'public' | 'unknown';

export const RESTRICTION_MARKERS: ReadonlyArray<{ path: string; reason: EarlyDraftReason; label: string }> = [
  { path: '.gstack/no-early-draft', reason: 'repo_marker', label: '.gstack/no-early-draft opt-out marker' },
  { path: '.gstack/pre-publication', reason: 'pre_publication_restricted', label: '.gstack/pre-publication restriction marker' },
  { path: '.gstack/local-only', reason: 'pre_publication_restricted', label: '.gstack/local-only restriction marker' },
  { path: '.gstack/private-research', reason: 'pre_publication_restricted', label: '.gstack/private-research restriction marker' },
  { path: '.gstack/blinding-firewall', reason: 'pre_publication_restricted', label: '.gstack/blinding-firewall restriction marker' },
];

export const RESTRICTED_BRANCH_RE =
  /(?:^|[/_-])(local-only|private-research|blinding-firewall|pre-publication|embargo|embargoed|no-early-draft|no-push|do-not-push)(?:$|[/_-])/i;

export const EARLY_DRAFT_BODY =
  '/gstack-ship opened this draft pull request early after local checks passed so CI runs in parallel with review.\n\n' +
  '/gstack-ship will replace this title and description with final-head evidence and mark it ready only after all checks and reviews pass at the exact final commit.\n';

export type PushRunner = (argv: readonly string[], cwd: string) => Promise<Report>;

export interface EarlyDraftDeps {
  env: StateRootEnv;
  now(): number;
  git(cwd: string, args: string[], timeout?: number): Run;
  gh(cwd: string, args: string[], timeout?: number): Run;
  glab(cwd: string, args: string[], timeout?: number): Run;
  bin(cwd: string, name: string, args: string[], timeout?: number): Run;
  hostedOrigin(cwd: string): boolean;
  push: PushRunner;
}

const isTruthyEnv = (v: string | undefined): boolean => /^(?:1|true|yes|on)$/i.test((v ?? '').trim());

function json<T>(raw: string): T | undefined {
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}

function repoSlug(cwd: string, deps: EarlyDraftDeps): { slug: string; repoSlug: string; branchSlug: string } {
  const r = deps.bin(cwd, 'gstack-slug', [], 30_000);
  const out = r.status === 0 ? r.stdout : '';
  const slug = /^SLUG=(.+)$/m.exec(out)?.[1]?.trim() ?? '';
  const repo = /^REPO_SLUG=(.+)$/m.exec(out)?.[1]?.trim() ?? '';
  const branchSlug = /^BRANCH=(.+)$/m.exec(out)?.[1]?.trim() ?? '';
  if (repo || slug) return { slug: slug || repo, repoSlug: repo || slug, branchSlug };
  const origin = deps.git(cwd, ['config', '--get', 'remote.origin.url'], 30_000);
  const fallback = origin.status === 0 ? remoteSlug(origin.stdout.trim()) : '';
  return { slug: fallback, repoSlug: fallback, branchSlug };
}

function consentFilePath(cwd: string, deps: EarlyDraftDeps): string | null {
  const { repoSlug: id } = repoSlug(cwd, deps);
  if (!id) return null;
  const root = resolveStateRoot(deps.env);
  return root === '.gstack' ? null : path.join(root, 'projects', id, 'ship-early-draft.json');
}

function readStoredConsent(cwd: string, deps: EarlyDraftDeps): 'yes' | 'no' | undefined {
  const file = consentFilePath(cwd, deps);
  if (!file || !fs.existsSync(file)) return undefined;
  const parsed = json<{ consent?: string }>(fs.readFileSync(file, 'utf8'));
  return parsed?.consent === 'yes' || parsed?.consent === 'no' ? parsed.consent : undefined;
}

function writeConsent(cwd: string, answer: string, deps: EarlyDraftDeps): Report {
  const r = new Report();
  const file = consentFilePath(cwd, deps);
  if (!file) return r.stop('cannot resolve this repository state directory to store early-draft consent');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ consent: answer, decided_at: new Date(deps.now()).toISOString() }) + '\n', { mode: 0o600 });
  return r.add(`EARLY_DRAFT_CONSENT: ${answer === 'yes' ? 'granted' : 'declined'}`);
}

function skip(r: Report, reason: EarlyDraftReason, detail: string): Report {
  r.add(`EARLY_DRAFT: skipped reason=${reason}`);
  r.add(`EARLY_DRAFT_DETAIL: ${detail}`);
  return r.next('Step 7 (continue locally without early draft PR)');
}

function refuse(r: Report, reason: EarlyDraftReason, detail: string): Report {
  r.add(`EARLY_DRAFT: refused reason=${reason}`);
  return r.stop(detail);
}

/** Check explicit CLI, env, user config, and git config opt-outs. */
export function checkOptOuts(cwd: string, argv: readonly string[], deps: EarlyDraftDeps): { reason: EarlyDraftReason; detail: string } | null {
  if (argv.includes('--no-early-draft')) return { reason: 'opt_out_flag', detail: 'disabled by --no-early-draft' };
  if (isTruthyEnv(deps.env.GSTACK_NO_EARLY_DRAFT)) return { reason: 'opt_out_env', detail: 'disabled by GSTACK_NO_EARLY_DRAFT' };
  const cfg = readConfigKey('ship_early_draft', deps.env);
  if (cfg === 'false') return { reason: 'opt_out_config', detail: 'ship_early_draft is false (re-enable with: gstack-config set ship_early_draft true)' };
  if (cfg != null && cfg !== '' && cfg !== 'true') return { reason: 'opt_out_config_invalid', detail: `unrecognized ship_early_draft value "${cfg}" (fail closed; set true or false)` };
  const gitCfg = deps.git(cwd, ['config', '--bool', '--get', 'gstack.earlyDraft'], 15_000);
  if (gitCfg.status === 0 && gitCfg.stdout.trim() === 'false') return { reason: 'opt_out_git_config', detail: 'disabled by git config gstack.earlyDraft=false' };
  return null;
}

/** Check repo restriction markers (worktree, HEAD, origin/<base>), restricted branch names, and custody forbid_paths. */
export function checkPrePublication(root: string, branch: string, base: string, deps: EarlyDraftDeps): { reason: EarlyDraftReason; detail: string } | null {
  const branchCfg = deps.git(root, ['config', '--bool', '--get', `branch.${branch}.gstackEarlyDraft`], 15_000);
  if (branchCfg.status === 0 && branchCfg.stdout.trim() === 'false') return { reason: 'opt_out_branch_config', detail: `disabled by git config branch.${branch}.gstackEarlyDraft=false` };
  const baseRef = deps.git(root, ['rev-parse', '--verify', '--quiet', `origin/${base}`], 15_000).status === 0 ? `origin/${base}` : null;
  for (const marker of RESTRICTION_MARKERS) {
    if (fs.existsSync(path.join(root, marker.path))) return { reason: marker.reason, detail: `${marker.label} present in working tree` };
    if (deps.git(root, ['cat-file', '-e', `HEAD:${marker.path}`], 15_000).status === 0) return { reason: marker.reason, detail: `${marker.label} committed in HEAD` };
    if (baseRef && deps.git(root, ['cat-file', '-e', `${baseRef}:${marker.path}`], 15_000).status === 0) return { reason: marker.reason, detail: `${marker.label} committed in ${baseRef}` };
  }
  if (RESTRICTED_BRANCH_RE.test(branch)) return { reason: 'branch_restricted', detail: `branch "${branch}" matches a pre-publication or local-only restriction name` };
  const forbidPatterns = collectForbidPaths(root, base, Boolean(baseRef));
  if ('error' in forbidPatterns) return { reason: 'pre_publication_restricted', detail: forbidPatterns.error };
  if (forbidPatterns.length) {
    const diffRange = baseRef ? `${baseRef}...HEAD` : deps.git(root, ['rev-parse', '--verify', '--quiet', base], 15_000).status === 0 ? `${base}...HEAD` : null;
    const changed = diffRange ? deps.git(root, ['diff', '--name-only', diffRange], 30_000) : deps.git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], 30_000);
    if (changed.status !== 0) return { reason: 'pre_publication_restricted', detail: 'could not inspect changed paths against readers.forbid_paths (fail closed)' };
    const hit = changed.stdout.split('\n').map(s => s.trim()).filter(Boolean).find(p => matchesAny(forbidPatterns, p));
    if (hit) return { reason: 'forbid_paths_touched', detail: `changed file "${hit}" matches readers.forbid_paths custody/blinding restriction` };
  }
  return null;
}

function collectForbidPaths(root: string, base: string, hasOriginBase: boolean): string[] | { error: string } {
  const globs = new Set<string>();
  const addAll = (list: readonly string[]) => {
    for (const raw of list) {
      const clean = raw.replace(/^\/+|\/+$/g, '');
      if (!clean) continue;
      globs.add(clean);
      if (!/[*?[]/.test(clean)) globs.add(`${clean}/**`);
    }
  };
  if (hasOriginBase) {
    const basePolicy = loadPolicyFromBase(root, base);
    if (!isUnavailable(basePolicy)) {
      if (basePolicy.errors.length) return { error: `invalid origin/${base} .gstack/ship-policy.json (fail closed)` };
      addAll(basePolicy.policy.readers.forbid_paths);
    }
  }
  const headPolicy = loadPolicyFromHead(root);
  if (!isUnavailable(headPolicy)) {
    if (headPolicy.errors.length) return { error: 'invalid HEAD .gstack/ship-policy.json (fail closed)' };
    addAll(headPolicy.policy.readers.forbid_paths);
  }
  return [...globs];
}

/** Check local check failures (--local-checks-failed, ledger, pregate record) and clean working tree. */
export function checkLocalChecksAndTree(
  root: string,
  headTree: string,
  hasLocalFailed: boolean,
  titleFile: string | undefined,
  deps: EarlyDraftDeps,
): { reason: EarlyDraftReason; detail: string } | null {
  if (hasLocalFailed) return { reason: 'local_checks_failed', detail: 'local checks failed (--local-checks-failed): fix failures and rerun local checks before pushing early' };
  const status = deps.git(root, ['status', '--porcelain', '--untracked-files=normal'], 30_000);
  if (status.status !== 0) return { reason: 'dirty_worktree', detail: 'could not verify working tree status (fail closed)' };
  const ignoredTitleRel = titleFile ? path.relative(root, path.resolve(root, titleFile)).split(path.sep).join('/') : null;
  const dirtyLines = status.stdout.split('\n').filter(line => {
    if (!line.trim()) return false;
    const rel = line.slice(3).trim();
    if (line.startsWith('?? ') && ignoredTitleRel && ignoredTitleRel.startsWith('.gstack/tmp/') && rel === ignoredTitleRel) return false;
    return true;
  });
  if (dirtyLines.length) return { reason: 'dirty_worktree', detail: `working tree has ${dirtyLines.length} uncommitted or untracked path(s): commit or stash before opening an early draft PR` };
  const pregateRec = path.join(root, '.gstack', 'tmp', 'pregate.json');
  if (fs.existsSync(pregateRec)) {
    const rec = json<{ tree?: string; status?: string; verdict?: string }>(fs.readFileSync(pregateRec, 'utf8'));
    if (rec?.tree === headTree && (rec.status === 'refused' || /^(?:fail|incomplete)\b/i.test(String(rec.verdict ?? '')))) {
      return { reason: 'local_checks_failed', detail: `local pre-gate at this tree recorded ${rec.verdict ?? rec.status}: fix before opening an early draft PR` };
    }
  }
  const ledgerFail = latestLedgerFailure(root, headTree, deps);
  if (ledgerFail) return { reason: 'local_checks_failed', detail: ledgerFail };
  return null;
}

function latestLedgerFailure(root: string, headTree: string, deps: EarlyDraftDeps): string | null {
  const { slug, branchSlug } = repoSlug(root, deps);
  const stateRoot = resolveStateRoot(deps.env);
  if (!slug || !branchSlug || stateRoot === '.gstack') return null;
  const ledger = path.join(stateRoot, 'projects', slug, `${branchSlug}-evidence.jsonl`);
  if (!fs.existsSync(ledger)) return null;
  const latest = new Map<string, { exit?: number; tests_ran?: number | string }>();
  for (const line of fs.readFileSync(ledger, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = json<{ label?: string; tree?: string; wtree?: string; dirty?: boolean; exit?: number; tests_ran?: number | string }>(line);
    if (!row?.label || row.dirty) continue;
    if (row.tree !== headTree && row.wtree !== headTree) continue;
    latest.set(row.label, { exit: row.exit, tests_ran: row.tests_ran });
  }
  for (const [label, row] of latest) {
    if (typeof row.exit === 'number' && row.exit !== 0) return `local lane "${label}" failed (exit ${row.exit}) at this tree: fix failures before pushing early`;
    if (row.tests_ran === 0) return `local lane "${label}" ran zero tests at this tree: fix before pushing early`;
  }
  return null;
}

function detectOpenPr(cwd: string, branch: string, host: GitHost, deps: EarlyDraftDeps): { status: 'none' } | { status: 'exists'; number: string; url: string; draft: boolean } | { status: 'error'; detail: string } {
  if (host === 'gitlab') {
    const r = deps.glab(cwd, ['mr', 'list', '--source-branch', branch, '--output', 'json'], 60_000);
    if (r.status !== 0) return { status: 'error', detail: firstLine(r.stderr) || `glab mr list exit ${r.status}` };
    const rows = json<Array<{ iid?: number | string; web_url?: string; state?: string; draft?: boolean; work_in_progress?: boolean }>>(r.stdout);
    if (!Array.isArray(rows)) return { status: 'error', detail: 'glab mr list returned unexpected JSON' };
    const open = rows.find(m => m && (m.state === undefined || m.state === 'opened') && m.iid != null);
    return open ? { status: 'exists', number: String(open.iid), url: String(open.web_url ?? ''), draft: Boolean(open.draft || open.work_in_progress) } : { status: 'none' };
  }
  const r = deps.gh(cwd, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url,isDraft'], 60_000);
  if (r.status !== 0) return { status: 'error', detail: firstLine(r.stderr) || `gh pr list exit ${r.status}` };
  const rows = json<Array<{ number?: number; url?: string; isDraft?: boolean }>>(r.stdout);
  if (!Array.isArray(rows)) return { status: 'error', detail: 'gh pr list returned unexpected JSON' };
  const open = rows.find(p => typeof p?.number === 'number' && p.number > 0);
  return open ? { status: 'exists', number: String(open.number), url: String(open.url ?? ''), draft: Boolean(open.isDraft) } : { status: 'none' };
}

function repoVisibility(cwd: string, host: GitHost, deps: EarlyDraftDeps): RepoVisibility {
  if (host === 'gitlab') {
    const r = deps.glab(cwd, ['repo', 'view', '--output', 'json'], 30_000);
    const v = r.status === 0 ? String(json<{ visibility?: string }>(r.stdout)?.visibility ?? '').toLowerCase() : '';
    return v === 'private' || v === 'internal' ? 'private' : v === 'public' ? 'public' : 'unknown';
  }
  const r = deps.gh(cwd, ['repo', 'view', '--json', 'visibility', '--jq', '.visibility'], 30_000);
  const v = r.status === 0 ? r.stdout.trim().toLowerCase() : '';
  return v === 'private' || v === 'internal' ? 'private' : v === 'public' ? 'public' : 'unknown';
}

function hasBaseShipLanesFrom(root: string, base: string): boolean {
  const loaded = loadConfigFromBase(root, base);
  if (isConfigUnavailable(loaded) || loaded.errors.length) return false;
  return Object.keys(loaded.config.ship_lanes_from ?? {}).length > 0;
}

/** Derive a plain-English provisional title from HEAD's commit subject or branch name. */
export function provisionalTitle(cwd: string, branch: string, deps: EarlyDraftDeps): string {
  const subject = deps.git(cwd, ['log', '-1', '--format=%s', 'HEAD'], 15_000).stdout.trim();
  const clean = (s: string) => s
    .replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, '')
    .replace(/\b[A-Z]{2,10}-\d+\b/g, '')
    .replace(/\(\s*#?\d*\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const fromSubject = clean(subject);
  if (fromSubject.length >= 4) return fromSubject[0]!.toUpperCase() + fromSubject.slice(1);
  const fromBranch = clean(branch.replace(/[/_-]+/g, ' '));
  return fromBranch ? fromBranch[0]!.toUpperCase() + fromBranch.slice(1) : 'Draft work in progress';
}

function writeTempPrivateFile(cwd: string, stem: string, content: string, deps: EarlyDraftDeps): string {
  const stateRoot = resolveStateRoot(deps.env);
  const dir = stateRoot === '.gstack' ? path.join(cwd, '.gstack', 'tmp') : path.join(stateRoot, 'early-draft');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${stem}-${process.pid}-${Math.random().toString(36).slice(2, 10)}.md`);
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

function saveEarlyDraftMetadata(cwd: string, meta: Record<string, unknown>): void {
  const loc = gitPath(cwd, 'gstack/early-draft.json');
  if (!loc.ok) return;
  try {
    fs.mkdirSync(path.dirname(loc.path), { recursive: true, mode: 0o700 });
    fs.writeFileSync(loc.path, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
  } catch { /* non-authoritative metadata */ }
}

function classifyPushFailure(text: string): EarlyDraftReason {
  if (/^PUSH: failed reason=PUSH_GIT_FAILED/m.test(text)) return 'push_unavailable';
  if (/^PUSH: failed reason=PUSH_REJECTED/m.test(text)) return 'push_rejected';
  if (/^SEALED: (?:refused|not checked)/m.test(text)) return 'sealed_refused';
  if (/^SECRETS: (?!pass|warn)/m.test(text)) return 'secrets_refused';
  if (/^GUARDS: (?!pass|warn|not run \(origin has no branch)/m.test(text)) return 'guards_refused';
  return 'push_refused';
}

export function defaultEarlyDraftDeps(push: PushRunner): EarlyDraftDeps {
  return { env: process.env, now: () => Date.now(), git, gh, glab, bin, hostedOrigin, push };
}

export async function earlyDraft(argv: readonly string[], cwd: string, deps: EarlyDraftDeps): Promise<Report> {
  const { flag, has } = flagReader(argv);
  const r = new Report();
  const consentArg = flag('--consent');
  if (has('--consent')) {
    if (consentArg !== 'yes' && consentArg !== 'no') return r.stop('--consent requires yes or no');
    return writeConsent(cwd, consentArg, deps);
  }
  const optOut = checkOptOuts(cwd, argv, deps);
  if (optOut) return skip(r, optOut.reason, optOut.detail);

  const rootRes = deps.git(cwd, ['rev-parse', '--show-toplevel'], 15_000);
  if (rootRes.status !== 0 || !rootRes.stdout.trim()) return refuse(r, 'detached_head', 'not inside a git repository');
  const root = rootRes.stdout.trim();
  const branch = deps.git(root, ['branch', '--show-current'], 15_000).stdout.trim();
  if (!branch) return refuse(r, 'detached_head', 'detached HEAD: early draft PR requires a feature branch');
  const expectedBranch = flag('--branch');
  if (expectedBranch && branch !== expectedBranch) return refuse(r, 'branch_mismatch', `HEAD is on ${branch}, not --branch ${expectedBranch}`);

  const base = resolveBaseBranch(root, flag('--base'));
  const detectedDefault = defaultBaseBranch(root).branch;
  if (branch === base || (detectedDefault && branch === detectedDefault)) {
    return refuse(r, 'on_base_branch', `on base/default branch "${branch}": ship from a feature branch`);
  }

  const prePub = checkPrePublication(root, branch, base, deps);
  if (prePub) return skip(r, prePub.reason, prePub.detail);

  const head = deps.git(root, ['rev-parse', 'HEAD'], 15_000).stdout.trim();
  const headTree = deps.git(root, ['rev-parse', 'HEAD^{tree}'], 15_000).stdout.trim();
  const titleFileArg = flag('--title-file');
  const localProblem = checkLocalChecksAndTree(root, headTree, has('--local-checks-failed'), titleFileArg, deps);
  if (localProblem) return refuse(r, localProblem.reason, localProblem.detail);

  const baseRef = deps.git(root, ['rev-parse', '--verify', '--quiet', `origin/${base}`], 15_000).status === 0 ? `origin/${base}`
    : deps.git(root, ['rev-parse', '--verify', '--quiet', base], 15_000).status === 0 ? base : null;
  if (baseRef) {
    const ahead = Number(deps.git(root, ['rev-list', '--count', `${baseRef}..HEAD`], 15_000).stdout.trim());
    if (Number.isInteger(ahead) && ahead === 0) return skip(r, 'no_commits_ahead', `branch "${branch}" has 0 commits ahead of ${baseRef}`);
  }

  const originUrl = deps.git(root, ['config', '--get', 'remote.origin.url'], 15_000).stdout.trim();
  if (!originUrl) return skip(r, 'no_remote', 'repository has no origin remote');
  if (!deps.hostedOrigin(root)) return skip(r, 'no_hosted_remote', `origin remote "${originUrl}" is local-only (not a hosted git remote)`);

  const hostFlagVal = readHostFlag(argv).value;
  const host: GitHost = parseGitHost(hostFlagVal) ?? (detectGitHost(root, hostFlagVal).host === 'gitlab' ? 'gitlab' : 'github');
  const authRes = host === 'gitlab' ? deps.glab(root, ['auth', 'status'], 30_000) : deps.gh(root, ['auth', 'status'], 30_000);
  if (authRes.status !== 0) return skip(r, 'host_cli_unavailable', `${host === 'gitlab' ? 'glab' : 'gh'} is unavailable or not authenticated`);

  const lsRemote = deps.git(root, ['ls-remote', '--heads', 'origin'], 60_000);
  if (lsRemote.status !== 0) return skip(r, 'remote_unavailable', `origin unreachable (${firstLine(lsRemote.stderr) || 'ls-remote failed'})`);

  const openPr = detectOpenPr(root, branch, host, deps);
  if (openPr.status === 'error') return skip(r, 'pr_lookup_failed', `could not check existing open PRs (${openPr.detail}); skipping to avoid duplicates`);
  if (openPr.status === 'exists') {
    r.add(`EARLY_PR: ${openPr.number}`);
    if (openPr.url) r.add(`EARLY_PR_URL: ${openPr.url}`);
    r.add(`EARLY_DRAFT: exists pr=${openPr.number} draft=${openPr.draft}${openPr.url ? ` url=${openPr.url}` : ''}`);
    return r.next(`Step 7 (PR #${openPr.number} is already open; idempotent no-op)`);
  }

  const vis = repoVisibility(root, host, deps);
  r.add(`REPO_VISIBILITY: ${vis}`);
  const shipLanes = hasBaseShipLanesFrom(root, base);
  const stored = vis === 'private' || shipLanes ? undefined : readStoredConsent(root, deps);
  const consent: EarlyDraftConsent = vis === 'private' ? 'not-needed' : shipLanes ? 'repo-policy' : stored === 'yes' ? 'granted' : stored === 'no' ? 'declined' : 'ask';
  r.add(`EARLY_DRAFT_CONSENT: ${consent}`);
  if (consent === 'declined') return skip(r, 'consent_declined', 'early draft PR declined for this public repository (re-enable with: gstack-ship-release early-draft --consent yes)');
  if (consent === 'ask') {
    if (deps.env.GSTACK_SESSION_KIND === 'unattended') {
      return skip(r, 'public_consent_required', `public/unknown repository without ship_lanes_from or stored consent; run "gstack-ship-release early-draft --consent yes" to opt in`);
    }
    r.add('EARLY_DRAFT: ask reason=public_consent_required');
    return r.next('AskUserQuestion for one-time per-repo early-draft consent, then run gstack-ship-release early-draft --consent yes|no');
  }

  if (has('--check-only')) {
    const sealed = deps.bin(root, 'gstack-pregate', ['sealed'], 120_000);
    r.add(`SEALED: ${sealed.status === 0 ? 'clear' : sealed.status === 1 ? 'refused' : `not checked (exit ${sealed.status})`}`);
    if (sealed.status !== 0) return refuse(r, 'sealed_refused', `sealed-output guard refused early draft (${firstLine(sealed.stderr || sealed.stdout) || `exit ${sealed.status}`})`);
    const where = gitPath(root, 'gstack/pregate-early-push.json');
    if (!where.ok) return refuse(r, 'secrets_refused', `cannot write early-push secrets record (${where.error})`);
    const scan = deps.bin(root, 'gstack-pregate', ['--stage', 'preflight', '--only', 'secrets', '--out', where.path, '--base', base], 300_000);
    const verdict = /^PREGATE: (.+?) tree=/m.exec(scan.stdout + scan.stderr)?.[1] ?? `unreadable (exit ${scan.status})`;
    r.add(`SECRETS: ${verdict} (early push)`);
    if (scan.status !== 0 || !/^(pass|warn)/.test(verdict)) return refuse(r, 'secrets_refused', `secrets scan did not pass (${firstLine(scan.stderr) || verdict})`);
    r.add(`EARLY_PR_HEAD: ${head}`);
    r.add(`EARLY_PR_TREE: ${headTree}`);
    r.add(`EARLY_DRAFT: eligible head=${head} tree=${headTree}`);
    return r.next('run without --check-only to push and open the early draft PR');
  }

  const pushArgs = ['--branch', branch, '--early', '--base', base, ...(hostFlagVal ? ['--host', hostFlagVal] : []), ...(flag('--step-timeout') ? ['--step-timeout', flag('--step-timeout')!] : [])];
  const pushed = await deps.push(pushArgs, root);
  const pushText = pushed.render();
  for (const line of pushText.split('\n').filter(l => /^(?:REDACT_PREPUSH|SEALED|SECRETS|GUARDS|BRANCH|PUSH): /.test(l))) r.add(line);
  if (pushed.exit !== 0) {
    const reason = classifyPushFailure(pushText);
    const stopLine = /^STOP: (.+)$/m.exec(pushText)?.[1] ?? 'early push failed';
    return reason === 'push_unavailable' ? skip(r, reason, stopLine) : refuse(r, reason, stopLine);
  }

  return openDraftPr(root, base, branch, head, headTree, titleFileArg, flag('--confirm'), r, deps);
}

function openDraftPr(
  root: string,
  base: string,
  branch: string,
  head: string,
  headTree: string,
  titleFileArg: string | undefined,
  confirm: string | undefined,
  r: Report,
  deps: EarlyDraftDeps,
): Report {
  let ownTitle: string | null = null;
  let bodyFile: string | null = null;
  try {
    const titleFile = titleFileArg ? path.resolve(root, titleFileArg) : (ownTitle = writeTempPrivateFile(root, 'title', provisionalTitle(root, branch, deps) + '\n', deps));
    bodyFile = writeTempPrivateFile(root, 'body', EARLY_DRAFT_BODY, deps);
    const postArgs = ['pr-create', '--base', base, '--draft', '--title-file', titleFile, '--body-file', bodyFile, ...(confirm ? ['--confirm', confirm] : [])];
    const posted = deps.bin(root, 'gstack-post', postArgs, 120_000);
    const combined = (posted.stdout + '\n' + posted.stderr).trim();
    if (posted.status === 1 || posted.status === 2) {
      for (const l of combined.split('\n').filter(s => /^(?:RULE|TOKEN): /.test(s))) r.add(l);
      return refuse(r, 'post_redaction_blocked', `gstack-post blocked early draft PR (exit ${posted.status}): ${firstLine(posted.stderr || posted.stdout)}`);
    }
    if (posted.status === 4) {
      for (const l of combined.split('\n').filter(s => /^(?:PLAIN_TITLE|PLAIN_BODY): /.test(s))) r.add(l);
      return refuse(r, 'post_plain_title_refused', 'gstack-post refused provisional title or body: pass --title-file with a plain-English title and rerun');
    }
    if (posted.status !== 0) {
      return skip(r, 'pr_create_unavailable', `branch pushed, but draft PR creation failed (${firstLine(posted.stderr || posted.stdout) || `exit ${posted.status}`}); open PR at Step 19`);
    }
    const openedAt = Math.floor(deps.now() / 1000);
    r.add(`EARLY_PR_HEAD: ${head}`);
    r.add(`EARLY_PR_TREE: ${headTree}`);
    r.add(`EARLY_PR_OPENED_AT: ${openedAt}`);
    const hostLine = /^HOST_PUBLISH: .+$/m.exec(posted.stdout)?.[0];
    if (hostLine) {
      r.add(hostLine);
      r.add(`EARLY_DRAFT: host_publish head=${head} tree=${headTree}`);
      saveEarlyDraftMetadata(root, { head, tree: headTree, branch, base, opened_at: openedAt, host_publish: true });
      return r.next('publish the draft PR with tools.pr.create (draft: true) using the HOST_PUBLISH files, then continue to Step 7 while CI runs in parallel');
    }
    const urlMatch = /^(https?:\/\/\S+\/(?:pull|merge_requests)\/(\d+))\s*$/m.exec(posted.stdout);
    if (!urlMatch) {
      return skip(r, 'pr_create_unavailable', 'branch pushed, but gstack-post did not return a PR URL; open PR at Step 19');
    }
    const [, url, num] = urlMatch;
    r.add(`EARLY_PR: ${num}`);
    r.add(`EARLY_PR_URL: ${url}`);
    r.add(`EARLY_DRAFT: opened pr=${num} url=${url} head=${head} tree=${headTree}`);
    saveEarlyDraftMetadata(root, { head, tree: headTree, branch, base, pr: Number(num), url, opened_at: openedAt, host_publish: false });
    return r.next('Step 7 (CI runs in parallel with Steps 7-11 review; final checks and receipt still bind exact final HEAD)');
  } finally {
    if (ownTitle) fs.rmSync(ownTitle, { force: true });
    if (bodyFile) fs.rmSync(bodyFile, { force: true });
  }
}
