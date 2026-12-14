/**
 * ship-early-draft — default early draft PR after local checks pass so CI overlaps Steps 7-11 review.
 *
 * Runs fail-closed negative controls locally before any network call, validates provisional title/body
 * before pushing through `gstack-ship-release push --early` (sealed, secrets, pre-push guards, plain branch),
 * and opens a draft PR via `gstack-post pr-create --draft`.
 * Never writes passing rows to the evidence ledger or pregate receipt: final checks and receipts still bind exact final HEAD.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultBaseBranch } from './default-base';
import { detectGitHost, parseGitHost, type DetectedGitHost, type GitHost } from './git-host';
import { gitPath } from './git-path';
import { checkTitle, loadPlainTitlePolicy } from './plain-title';
import { isConfigUnavailable, loadConfigFromBase } from './pregate/config';
import { scan } from './redact-engine';
import { remoteSlug } from './remote-identity';
import { isUnavailable, loadPolicyFromBase, loadPolicyFromHead, matchesAny } from './ship-policy';
import { readConfigKey, resolveStateRoot, type StateRootEnv } from './state-root';
import { bin, firstLine, gh, git, glab, glabOriginTarget, hostedOrigin, Report, type Run } from './ship-bin-common';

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
export type PushRunner = (argv: readonly string[], cwd: string) => Promise<Report>;

export interface EarlyDraftDeps {
  env: StateRootEnv;
  now(): number;
  git(cwd: string, args: string[], timeout?: number): Run;
  gh(cwd: string, args: string[], timeout?: number): Run;
  glab(cwd: string, args: string[], timeout?: number, stripRepoEnv?: boolean): Run;
  bin(cwd: string, name: string, args: string[], timeout?: number): Run;
  hostedOrigin(cwd: string): boolean;
  detectGitHost(cwd: string, explicitHost?: string): DetectedGitHost;
  push: PushRunner;
}

interface ParsedEarlyDraftArgs {
  base?: string;
  branch?: string;
  titleFile?: string;
  consent?: string;
  confirm?: string;
  host?: string;
  stepTimeout?: string;
  noEarlyDraft: boolean;
  noPr: boolean;
  checkOnly: boolean;
  localChecksFailed: boolean;
}

const RESTRICTION_MARKERS: ReadonlyArray<{ path: string; reason: EarlyDraftReason; label: string }> = [
  { path: '.gstack/no-early-draft', reason: 'repo_marker', label: '.gstack/no-early-draft opt-out marker' },
  { path: '.gstack/pre-publication', reason: 'pre_publication_restricted', label: '.gstack/pre-publication restriction marker' },
  { path: '.gstack/local-only', reason: 'pre_publication_restricted', label: '.gstack/local-only restriction marker' },
  { path: '.gstack/private-research', reason: 'pre_publication_restricted', label: '.gstack/private-research restriction marker' },
  { path: '.gstack/blinding-firewall', reason: 'pre_publication_restricted', label: '.gstack/blinding-firewall restriction marker' },
];

const RESTRICTED_BRANCH_RE =
  /(?:^|[/_-])(local-only|private-research|blinding-firewall|pre-publication|embargo|embargoed|no-early-draft|no-push|do-not-push)(?:$|[/_-])/i;

const EARLY_DRAFT_BODY =
  'Draft pull request opened early after local checks passed so CI runs alongside review.\n\n' +
  '<!-- gstack:agent-notes -->\n' +
  '<details>\n<summary>Agent notes</summary>\n\n' +
  'Early draft opened before review finished; final checks, reviews, and receipt still bind the final commit before marking ready.\n' +
  '</details>\n';

const FALLBACK_TITLE = 'Draft work in progress';
const VALUE_FLAGS = new Set(['--base', '--branch', '--title-file', '--consent', '--confirm', '--host', '--step-timeout']);
const BOOL_FLAGS = new Set(['--no-early-draft', '--no-pr', '--check-only', '--local-checks-failed']);
const REMOTE_PUSH_FAILURE_RE =
  /STOP: cannot verify the remote branch|Could not resolve host|Connection refused|Connection timed out|Network is unreachable|Authentication failed|Permission denied|could not read Username|unable to access|Repository not found|Temporary failure in name resolution|Operation timed out|The requested URL returned error: 5\d\d/i;

const isTruthyEnv = (v: string | undefined): boolean => /^(?:1|true|yes|on)$/i.test((v ?? '').trim());

function json<T>(raw: string): T | undefined {
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}

function parseEarlyDraftArgs(argv: readonly string[]): { ok: true; args: ParsedEarlyDraftArgs } | { ok: false; error: string } {
  const out: ParsedEarlyDraftArgs = { noEarlyDraft: false, noPr: false, checkOnly: false, localChecksFailed: false };
  const setVal = (name: string, val: string) => {
    if (name === '--base') out.base = val;
    else if (name === '--branch') out.branch = val;
    else if (name === '--title-file') out.titleFile = val;
    else if (name === '--consent') out.consent = val;
    else if (name === '--confirm') out.confirm = val;
    else if (name === '--host') out.host = val;
    else if (name === '--step-timeout') out.stepTimeout = val;
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    const eq = raw.indexOf('=');
    const name = raw.startsWith('--') && eq > 0 ? raw.slice(0, eq) : raw;
    if (BOOL_FLAGS.has(name)) {
      if (eq > 0) return { ok: false, error: `${name} takes no value` };
      if (name === '--no-early-draft') out.noEarlyDraft = true;
      else if (name === '--no-pr') out.noPr = true;
      else if (name === '--check-only') out.checkOnly = true;
      else if (name === '--local-checks-failed') out.localChecksFailed = true;
      continue;
    }
    if (VALUE_FLAGS.has(name)) {
      const val = eq > 0 ? raw.slice(eq + 1) : argv[++i];
      if (!val || (eq < 0 && val.startsWith('--'))) return { ok: false, error: `${name} requires a value` };
      setVal(name, val);
      continue;
    }
    return { ok: false, error: `unknown option "${raw}" for early-draft` };
  }
  if (out.consent !== undefined) {
    if (out.consent !== 'yes' && out.consent !== 'no') return { ok: false, error: '--consent requires yes or no' };
    if (out.noEarlyDraft || out.noPr || out.checkOnly) return { ok: false, error: '--consent cannot be combined with --no-early-draft, --no-pr, or --check-only' };
  }
  if (out.host !== undefined && !parseGitHost(out.host)) return { ok: false, error: '--host must be github or gitlab' };
  return { ok: true, args: out };
}

/** Usage validation shared with lib/ship-release.ts so invalid flags exit 2 before side effects. */
export function validateEarlyDraftArgs(argv: readonly string[]): string | null {
  const parsed = parseEarlyDraftArgs(argv);
  return parsed.ok ? null : parsed.error;
}

/** True only when early-draft argv is strictly read-only (--check-only, --no-early-draft, or --no-pr) with valid flags and no --consent write. */
export function isEarlyDraftReadOnly(argv: readonly string[]): boolean {
  const parsed = parseEarlyDraftArgs(argv);
  if (!parsed.ok) return false;
  return parsed.args.consent === undefined && (parsed.args.checkOnly || parsed.args.noEarlyDraft || parsed.args.noPr);
}

function resolveGitRoot(cwd: string, deps: EarlyDraftDeps): string | null {
  const r = deps.git(cwd, ['rev-parse', '--show-toplevel'], 15_000);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

function consentRepoSlug(root: string, deps: EarlyDraftDeps): string {
  const r = deps.bin(root, 'gstack-slug', ['--get', 'REPO_SLUG'], 30_000);
  const line = r.status === 0 ? r.stdout.trim().split('\n')[0]?.trim() ?? '' : '';
  const direct = /^REPO_SLUG=(.+)$/.exec(line)?.[1]?.trim() ?? (line && !line.includes('=') ? line : '');
  if (direct) return direct;
  const origin = deps.git(root, ['config', '--get', 'remote.origin.url'], 15_000);
  return origin.status === 0 ? remoteSlug(origin.stdout.trim()) : '';
}

function ledgerSlugs(root: string, deps: EarlyDraftDeps): { slug: string; branchSlug: string } {
  const r = deps.bin(root, 'gstack-slug', [], 30_000);
  const out = r.status === 0 ? r.stdout : '';
  const slug = /^SLUG=(.+)$/m.exec(out)?.[1]?.trim() ?? '';
  const branchSlug = /^BRANCH=(.+)$/m.exec(out)?.[1]?.trim() ?? '';
  if (slug) return { slug, branchSlug };
  return { slug: consentRepoSlug(root, deps), branchSlug };
}

function consentFilePath(root: string, deps: EarlyDraftDeps): string | null {
  const id = consentRepoSlug(root, deps);
  if (!id) return null;
  const stateRoot = resolveStateRoot(deps.env);
  return stateRoot === '.gstack' ? null : path.join(stateRoot, 'projects', id, 'ship-early-draft.json');
}

function readStoredConsent(root: string, deps: EarlyDraftDeps): 'yes' | 'no' | undefined {
  const file = consentFilePath(root, deps);
  if (!file || !fs.existsSync(file)) return undefined;
  const parsed = json<{ consent?: string }>(fs.readFileSync(file, 'utf8'));
  return parsed?.consent === 'yes' || parsed?.consent === 'no' ? parsed.consent : undefined;
}

function writeConsent(cwd: string, answer: string, deps: EarlyDraftDeps): Report {
  const r = new Report();
  const root = resolveGitRoot(cwd, deps) ?? cwd;
  const file = consentFilePath(root, deps);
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

function readGitBoolConfig(cwd: string, key: string, deps: EarlyDraftDeps): 'unset' | 'true' | 'false' | 'invalid' {
  const res = deps.git(cwd, ['config', '--bool', '--get', key], 15_000);
  if (res.status === 1) return 'unset';
  if (res.status === 0) {
    const val = res.stdout.trim().toLowerCase();
    if (val === 'true') return 'true';
    if (val === 'false') return 'false';
  }
  return 'invalid';
}

function resolveSessionKind(cwd: string, deps: EarlyDraftDeps): 'interactive' | 'headless' | 'spawned' | 'unattended' | 'unknown' {
  const res = deps.bin(cwd, 'gstack-session-kind', [], 30_000);
  const raw = res.status === 0 ? res.stdout.trim() : '';
  if (raw === 'interactive' || raw === 'headless' || raw === 'spawned' || raw === 'unattended') return raw;
  if (isTruthyEnv(deps.env.GSTACK_HEADLESS) || isTruthyEnv(deps.env.CI)) return 'headless';
  return 'unknown';
}

function checkOptOuts(cwd: string, args: ParsedEarlyDraftArgs, sessionKind: string, deps: EarlyDraftDeps): { reason: EarlyDraftReason; detail: string } | null {
  if (args.noEarlyDraft) return { reason: 'opt_out_flag', detail: 'disabled by --no-early-draft' };
  if (args.noPr) return { reason: 'opt_out_flag', detail: 'disabled by --no-pr' };
  if (isTruthyEnv(deps.env.GSTACK_NO_EARLY_DRAFT)) return { reason: 'opt_out_env', detail: 'disabled by GSTACK_NO_EARLY_DRAFT' };
  if (sessionKind === 'unattended' && deps.env.GSTACK_CAPY !== '1') {
    return { reason: 'opt_out_env', detail: 'non-Capy unattended /gstack-ship session never pushes or opens a new PR (UNATTENDED_SHIP)' };
  }
  const cfg = readConfigKey('ship_early_draft', deps.env);
  if (cfg === 'false') return { reason: 'opt_out_config', detail: 'ship_early_draft is false (re-enable with: gstack-config set ship_early_draft true)' };
  if (cfg != null && cfg !== '' && cfg !== 'true') return { reason: 'opt_out_config_invalid', detail: `unrecognized ship_early_draft value "${cfg}" (fail closed; set true or false)` };
  const gitCfg = readGitBoolConfig(cwd, 'gstack.earlyDraft', deps);
  if (gitCfg === 'false') return { reason: 'opt_out_git_config', detail: 'disabled by git config gstack.earlyDraft=false' };
  if (gitCfg === 'invalid') return { reason: 'opt_out_config_invalid', detail: 'invalid git config gstack.earlyDraft value (fail closed; set true or false)' };
  return null;
}

function resolveLocalBase(root: string, explicitBase: string | undefined, deps: EarlyDraftDeps): { base: string; localOriginHead: string | null; needsRemoteDefault: boolean } {
  const sym = deps.git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], 15_000);
  const localOriginHead = sym.status === 0 ? sym.stdout.trim().replace(/^origin\//, '') || null : null;
  if (explicitBase) return { base: explicitBase, localOriginHead, needsRemoteDefault: false };
  if (localOriginHead) return { base: localOriginHead, localOriginHead, needsRemoteDefault: false };
  const hasRef = (ref: string) => deps.git(root, ['rev-parse', '--verify', '--quiet', ref], 15_000).status === 0;
  if (hasRef('refs/remotes/origin/main') || hasRef('refs/heads/main')) return { base: 'main', localOriginHead: null, needsRemoteDefault: true };
  if (hasRef('refs/remotes/origin/master') || hasRef('refs/heads/master')) return { base: 'master', localOriginHead: null, needsRemoteDefault: true };
  return { base: 'main', localOriginHead: null, needsRemoteDefault: true };
}

function collectForbidPaths(root: string, base: string, hasOriginBase: boolean): string[] | { error: string } {
  const globs = new Set<string>();
  const addAll = (list: readonly string[]) => {
    for (const raw of list) {
      const clean = raw.replace(/^\/+|\/+$/g, '');
      if (!clean) continue;
      globs.add(clean);
      if (!clean.endsWith('/**')) globs.add(`${clean}/**`);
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

function checkPrePublication(root: string, branch: string, base: string, deps: EarlyDraftDeps): { reason: EarlyDraftReason; detail: string } | null {
  const branchCfg = readGitBoolConfig(root, `branch.${branch}.gstackEarlyDraft`, deps);
  if (branchCfg === 'false') return { reason: 'opt_out_branch_config', detail: `disabled by git config branch.${branch}.gstackEarlyDraft=false` };
  if (branchCfg === 'invalid') return { reason: 'opt_out_config_invalid', detail: `invalid git config branch.${branch}.gstackEarlyDraft value (fail closed; set true or false)` };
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
    if (!diffRange) return { reason: 'pre_publication_restricted', detail: 'could not resolve base diff range to verify readers.forbid_paths (fail closed)' };
    const changed = deps.git(root, ['diff', '-z', '--name-only', '--no-renames', diffRange], 30_000);
    if (changed.status !== 0) return { reason: 'pre_publication_restricted', detail: 'could not inspect changed paths against readers.forbid_paths (fail closed)' };
    const hit = changed.stdout.split('\0').filter(Boolean).find(p => matchesAny(forbidPatterns, p));
    if (hit) return { reason: 'forbid_paths_touched', detail: `changed file "${hit}" matches readers.forbid_paths custody/blinding restriction` };
  }
  return null;
}

function parseDirtyPorcelainZ(stdout: string, ignoredTitleRel: string | null): string[] {
  const parts = stdout.split('\0');
  const dirty: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const rel = entry.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') i++;
    if (xy === '??' && ignoredTitleRel && ignoredTitleRel.startsWith('.gstack/tmp/') && !ignoredTitleRel.startsWith('..') && rel === ignoredTitleRel) continue;
    dirty.push(rel);
  }
  return dirty;
}

function latestLedgerFailure(root: string, headTree: string, deps: EarlyDraftDeps): string | null {
  const { slug, branchSlug } = ledgerSlugs(root, deps);
  const stateRoot = resolveStateRoot(deps.env);
  if (!slug || !branchSlug || stateRoot === '.gstack') return null;
  const ledger = path.join(stateRoot, 'projects', slug, `${branchSlug}-evidence.jsonl`);
  if (!fs.existsSync(ledger)) return null;
  const latest = new Map<string, { exit?: number; tests_ran?: number | string }>();
  for (const line of fs.readFileSync(ledger, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = json<{ label?: string; tree?: string; wtree?: string; dirty?: boolean; exit?: number; tests_ran?: number | string }>(line);
    if (!row?.label) continue;
    const matchesTree = (!row.dirty && row.tree === headTree) || row.wtree === headTree;
    if (!matchesTree) continue;
    latest.set(row.label, { exit: row.exit, tests_ran: row.tests_ran });
  }
  for (const [label, row] of latest) {
    if (typeof row.exit === 'number' && row.exit !== 0) return `local lane "${label}" failed (exit ${row.exit}) at this tree: fix failures before pushing early`;
    if (row.tests_ran === 0) return `local lane "${label}" ran zero tests at this tree: fix before pushing early`;
  }
  return null;
}

function checkLocalChecksAndTree(
  root: string,
  cwd: string,
  headTree: string,
  hasLocalFailed: boolean,
  titleFile: string | undefined,
  deps: EarlyDraftDeps,
): { problem: { reason: EarlyDraftReason; detail: string } | null; untrackedTitleAbs: string | null } {
  if (hasLocalFailed) return { problem: { reason: 'local_checks_failed', detail: 'local checks failed (--local-checks-failed): fix failures and rerun local checks before pushing early' }, untrackedTitleAbs: null };
  const status = deps.git(root, ['status', '--porcelain', '-z', '--untracked-files=all'], 30_000);
  if (status.status !== 0) return { problem: { reason: 'dirty_worktree', detail: 'could not verify working tree status (fail closed)' }, untrackedTitleAbs: null };
  const resolvedTitle = titleFile ? path.resolve(cwd, titleFile) : null;
  const ignoredTitleRel = resolvedTitle ? path.relative(root, resolvedTitle).split(path.sep).join('/') : null;
  const allDirty = parseDirtyPorcelainZ(status.stdout, null);
  const dirtyPaths = parseDirtyPorcelainZ(status.stdout, ignoredTitleRel);
  const untrackedTitleAbs = resolvedTitle && allDirty.length > dirtyPaths.length ? resolvedTitle : null;
  if (dirtyPaths.length) return { problem: { reason: 'dirty_worktree', detail: `working tree has ${dirtyPaths.length} uncommitted or untracked path(s): commit or stash before opening an early draft PR` }, untrackedTitleAbs: null };
  const pregateRec = path.join(root, '.gstack', 'tmp', 'pregate.json');
  if (fs.existsSync(pregateRec)) {
    const rec = json<{ tree?: string; status?: string; verdict?: string }>(fs.readFileSync(pregateRec, 'utf8'));
    if (rec?.tree === headTree && (rec.status === 'refused' || /^(?:fail|incomplete)\b/i.test(String(rec.verdict ?? '')))) {
      return { problem: { reason: 'local_checks_failed', detail: `local pre-gate at this tree recorded ${rec.verdict ?? rec.status}: fix before opening an early draft PR` }, untrackedTitleAbs: null };
    }
  }
  const ledgerFail = latestLedgerFailure(root, headTree, deps);
  if (ledgerFail) return { problem: { reason: 'local_checks_failed', detail: ledgerFail }, untrackedTitleAbs: null };
  return { problem: null, untrackedTitleAbs };
}

async function withStashedUntrackedTitle<T>(root: string, untrackedTitleAbs: string | null, fn: () => Promise<T>): Promise<T> {
  if (!untrackedTitleAbs || !fs.existsSync(untrackedTitleAbs)) return fn();
  const saved = fs.readFileSync(untrackedTitleAbs);
  const removedDirs: string[] = [];
  fs.rmSync(untrackedTitleAbs, { force: true });
  for (const dir of [path.join(root, '.gstack', 'tmp'), path.join(root, '.gstack')]) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
        removedDirs.push(dir);
      }
    } catch { /* ignore */ }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.mkdirSync(path.dirname(untrackedTitleAbs), { recursive: true });
      fs.writeFileSync(untrackedTitleAbs, saved, { mode: 0o600 });
    } catch { /* best-effort restore */ }
  }
}

function detectOpenPr(
  cwd: string,
  branch: string,
  host: GitHost,
  detected: DetectedGitHost,
  deps: EarlyDraftDeps,
): { status: 'none' } | { status: 'exists'; number: string; url: string; draft: boolean } | { status: 'error'; detail: string } {
  if (host === 'gitlab') {
    const originTarget = glabOriginTarget(detected);
    const args = ['mr', 'list', ...(originTarget ? ['--repo', originTarget] : []), '--source-branch', branch, '--output', 'json'];
    const r = deps.glab(cwd, args, 60_000, true);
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

function parseVis(raw: string): RepoVisibility {
  const v = raw.trim().toLowerCase();
  return v === 'private' || v === 'internal' ? 'private' : v === 'public' ? 'public' : 'unknown';
}

function repoVisibility(cwd: string, host: GitHost, originUrl: string, detected: DetectedGitHost, deps: EarlyDraftDeps): RepoVisibility {
  if (host === 'gitlab') {
    const ask = (target?: string): RepoVisibility => {
      const args = ['repo', 'view', ...(target ? [target] : []), '--output', 'json'];
      const r = deps.glab(cwd, args, 30_000, true);
      if (r.status !== 0) return 'unknown';
      return parseVis(String(json<{ visibility?: string }>(r.stdout)?.visibility ?? ''));
    };
    const originTarget = glabOriginTarget(detected);
    const targets: Array<string | undefined> = [originTarget];
    const envRepo = deps.env.GITLAB_REPO?.trim();
    if (envRepo && envRepo !== originTarget) targets.push(envRepo);
    const seen = targets.map(ask);
    return seen.includes('public') ? 'public' : seen.every(v => v === 'private') ? 'private' : 'unknown';
  }
  const askGh = (target?: string): RepoVisibility => {
    const args = ['repo', 'view', ...(target ? [target] : []), '--json', 'visibility', '--jq', '.visibility'];
    const r = deps.gh(cwd, args, 30_000);
    return r.status === 0 ? parseVis(r.stdout) : 'unknown';
  };
  const originSlug = /([^/:]+\/[^/]+?)(?:\.git)?\/*$/.exec(originUrl.trim())?.[1];
  const ghRepo = deps.env.GH_REPO?.trim();
  const seen: RepoVisibility[] = [askGh(undefined)];
  if (originSlug) seen.push(askGh(originSlug));
  if (ghRepo && ghRepo !== originSlug) seen.push(askGh(ghRepo));
  return seen.includes('public') ? 'public' : seen.every(v => v === 'private') ? 'private' : 'unknown';
}

function hasBaseShipLanesFrom(root: string, base: string): boolean {
  const loaded = loadConfigFromBase(root, base);
  if (isConfigUnavailable(loaded) || loaded.errors.length) return false;
  return Object.keys(loaded.config.ship_lanes_from ?? {}).length > 0;
}

function provisionalTitle(cwd: string, branch: string, deps: EarlyDraftDeps): string {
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
  return fromBranch ? fromBranch[0]!.toUpperCase() + fromBranch.slice(1) : FALLBACK_TITLE;
}

function prepareProvisionalTitle(
  root: string,
  cwd: string,
  branch: string,
  titleFileArg: string | undefined,
  confirm: string | undefined,
  vis: RepoVisibility,
  deps: EarlyDraftDeps,
): { ok: true; titleFile?: string; titleText?: string } | { ok: false; reason: EarlyDraftReason; detail: string } {
  let policy: ReturnType<typeof loadPlainTitlePolicy> = null;
  try { policy = loadPlainTitlePolicy(root); }
  catch (e: any) { return { ok: false, reason: 'post_plain_title_refused', detail: `.gstack/plain-titles.json is invalid (${e?.message ?? 'parse error'}): fix it before pushing early` }; }

  const scanBlocked = (text: string, allowMedium: boolean) => {
    const hits = scan(text, { repoVisibility: vis }).findings;
    return hits.some(h => h.severity === 'HIGH' || !allowMedium);
  };

  if (titleFileArg) {
    const abs = path.resolve(cwd, titleFileArg);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { ok: false, reason: 'post_plain_title_refused', detail: `--title-file "${titleFileArg}" does not exist or is not a file` };
    }
    const raw = fs.readFileSync(abs, 'utf8').replace(/\r\n?/g, '\n').trim();
    if (!raw || raw.includes('\n')) {
      return { ok: false, reason: 'post_plain_title_refused', detail: `--title-file "${titleFileArg}" must contain one non-empty line` };
    }
    if (policy && checkTitle(raw, policy).length) {
      return { ok: false, reason: 'post_plain_title_refused', detail: 'provisional title in --title-file tripped .gstack/plain-titles.json: rewrite in plain words before pushing' };
    }
    if (scanBlocked(raw, Boolean(confirm))) {
      return { ok: false, reason: 'post_redaction_blocked', detail: 'provisional title in --title-file triggered redaction scan: clean it before pushing' };
    }
    return { ok: true, titleText: raw };
  }

  let candidate = provisionalTitle(root, branch, deps);
  const candidateBad = (policy && checkTitle(candidate, policy).length > 0) || scanBlocked(candidate, false);
  if (candidateBad) candidate = FALLBACK_TITLE;
  if (policy && checkTitle(candidate, policy).length) {
    return { ok: false, reason: 'post_plain_title_refused', detail: 'provisional title and fallback tripped .gstack/plain-titles.json: pass --title-file with a plain-English title' };
  }
  return { ok: true, titleText: candidate };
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
  if (/^PUSH: failed reason=PUSH_GIT_FAILED/m.test(text)) {
    return REMOTE_PUSH_FAILURE_RE.test(text) ? 'push_unavailable' : 'push_refused';
  }
  if (/^PUSH: failed reason=PUSH_REJECTED/m.test(text)) return 'push_rejected';
  if (/^SEALED: (?:refused|not checked)/m.test(text)) return 'sealed_refused';
  if (/^SECRETS: (?!pass|warn)/m.test(text)) return 'secrets_refused';
  if (/^GUARDS: (?!pass|warn|not run \(origin has no branch)/m.test(text)) return 'guards_refused';
  return 'push_refused';
}

function runCheckOnlyPreflight(root: string, base: string, head: string, headTree: string, r: Report, deps: EarlyDraftDeps): Report {
  const sealed = deps.bin(root, 'gstack-pregate', ['sealed'], 120_000);
  r.add(`SEALED: ${sealed.status === 0 ? 'clear' : sealed.status === 1 ? 'refused' : `not checked (exit ${sealed.status})`}`);
  if (sealed.status !== 0) return refuse(r, 'sealed_refused', `sealed-output guard refused early draft (${firstLine(sealed.stderr || sealed.stdout) || `exit ${sealed.status}`})`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-early-check-'));
  try {
    const secretsOut = path.join(tmpDir, 'secrets.json');
    const scanRes = deps.bin(root, 'gstack-pregate', ['--stage', 'preflight', '--only', 'secrets', '--out', secretsOut, '--base', base], 300_000);
    const verdict = /^PREGATE: (.+?) tree=/m.exec(scanRes.stdout + scanRes.stderr)?.[1] ?? `unreadable (exit ${scanRes.status})`;
    r.add(`SECRETS: ${verdict} (early push)`);
    if (scanRes.status !== 0 || !/^(pass|warn)/.test(verdict)) {
      return refuse(r, 'secrets_refused', `secrets scan did not pass (${firstLine(scanRes.stderr) || verdict})`);
    }
    const guardsOut = path.join(tmpDir, 'guards.json');
    const guardsRes = deps.bin(root, 'gstack-pregate', ['--stage', 'guards', '--allow-repo-commands', '--json', '--out', guardsOut, '--base', base], 300_000);
    const parsed = json<{ status?: string; verdict?: string; code?: string; detail?: string }>(guardsRes.stdout.trim().split('\n').pop() ?? '');
    const gVerdict = parsed?.verdict ?? (guardsRes.status === 0 ? 'pass' : `unreadable (exit ${guardsRes.status})`);
    r.add(`GUARDS: ${gVerdict}`);
    const noBasePolicy = parsed?.status === 'refused' && parsed.code === 'POLICY_SOURCE_UNAVAILABLE';
    if (!noBasePolicy && (guardsRes.status !== 0 || !/^(pass|warn)/.test(gVerdict))) {
      return refuse(r, 'guards_refused', `pre-push guards did not pass (${parsed?.detail || firstLine(guardsRes.stderr || guardsRes.stdout) || gVerdict})`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  r.add(`EARLY_DRAFT_HEAD: ${head}`);
  r.add(`EARLY_DRAFT_TREE: ${headTree}`);
  r.add(`EARLY_DRAFT: eligible head=${head} tree=${headTree}`);
  return r.next('run without --check-only to push and open the early draft PR');
}

function openDraftPr(
  root: string,
  base: string,
  branch: string,
  host: GitHost,
  head: string,
  headTree: string,
  preparedTitle: { titleFile?: string; titleText?: string },
  confirm: string | undefined,
  r: Report,
  deps: EarlyDraftDeps,
): Report {
  let ownTitle: string | null = null;
  let bodyFile: string | null = null;
  try {
    const titleFile = preparedTitle.titleFile ?? (ownTitle = writeTempPrivateFile(root, 'title', `${preparedTitle.titleText ?? FALLBACK_TITLE}\n`, deps));
    bodyFile = writeTempPrivateFile(root, 'body', EARLY_DRAFT_BODY, deps);
    const postArgs = ['pr-create', '--base', base, '--head', branch, '--host', host, '--draft', '--title-file', titleFile, '--body-file', bodyFile, ...(confirm ? ['--confirm', confirm] : [])];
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
    r.add(`EARLY_DRAFT_HEAD: ${head}`);
    r.add(`EARLY_DRAFT_TREE: ${headTree}`);
    r.add(`EARLY_DRAFT_OPENED_AT: ${openedAt}`);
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
    r.add(`EARLY_DRAFT_PR: ${num}`);
    r.add(`EARLY_DRAFT_URL: ${url}`);
    r.add(`EARLY_DRAFT: opened pr=${num} url=${url} head=${head} tree=${headTree}`);
    saveEarlyDraftMetadata(root, { head, tree: headTree, branch, base, pr: Number(num), url, opened_at: openedAt, host_publish: false });
    return r.next('Step 7 (CI runs in parallel with Steps 7-11 review; final checks and receipt still bind exact final HEAD)');
  } finally {
    if (ownTitle) fs.rmSync(ownTitle, { force: true });
    if (bodyFile) fs.rmSync(bodyFile, { force: true });
  }
}

export function defaultEarlyDraftDeps(push: PushRunner): EarlyDraftDeps {
  return { env: process.env, now: () => Date.now(), git, gh, glab, bin, hostedOrigin, detectGitHost, push };
}

export async function earlyDraft(argv: readonly string[], cwd: string, deps: EarlyDraftDeps): Promise<Report> {
  const r = new Report();
  const parsed = parseEarlyDraftArgs(argv);
  if (!parsed.ok) {
    r.stop(parsed.error);
    r.exit = 2;
    return r;
  }
  const args = parsed.args;
  if (args.consent !== undefined) return writeConsent(cwd, args.consent, deps);

  const sessionKind = resolveSessionKind(cwd, deps);
  const optOut = checkOptOuts(cwd, args, sessionKind, deps);
  if (optOut) return skip(r, optOut.reason, optOut.detail);

  const root = resolveGitRoot(cwd, deps);
  if (!root) return refuse(r, 'detached_head', 'not inside a git repository');
  const branch = deps.git(root, ['branch', '--show-current'], 15_000).stdout.trim();
  if (!branch) return refuse(r, 'detached_head', 'detached HEAD: early draft PR requires a feature branch');
  if (args.branch && branch !== args.branch) return refuse(r, 'branch_mismatch', `HEAD is on ${branch}, not --branch ${args.branch}`);

  const localBase = resolveLocalBase(root, args.base, deps);
  let base = localBase.base;
  if (branch === base || (localBase.localOriginHead && branch === localBase.localOriginHead)) {
    return refuse(r, 'on_base_branch', `on base/default branch "${branch}": ship from a feature branch`);
  }

  const prePub = checkPrePublication(root, branch, base, deps);
  if (prePub) return skip(r, prePub.reason, prePub.detail);

  const head = deps.git(root, ['rev-parse', 'HEAD'], 15_000).stdout.trim();
  const headTree = deps.git(root, ['rev-parse', 'HEAD^{tree}'], 15_000).stdout.trim();
  const { problem: localProblem, untrackedTitleAbs } = checkLocalChecksAndTree(root, cwd, headTree, args.localChecksFailed, args.titleFile, deps);
  if (localProblem) return refuse(r, localProblem.reason, localProblem.detail);

  const checkAhead = (targetBase: string): boolean => {
    const ref = deps.git(root, ['rev-parse', '--verify', '--quiet', `origin/${targetBase}`], 15_000).status === 0 ? `origin/${targetBase}`
      : deps.git(root, ['rev-parse', '--verify', '--quiet', targetBase], 15_000).status === 0 ? targetBase : null;
    if (!ref) return true;
    const ahead = Number(deps.git(root, ['rev-list', '--count', `${ref}..HEAD`], 15_000).stdout.trim());
    return !Number.isInteger(ahead) || ahead > 0;
  };
  if (!checkAhead(base)) return skip(r, 'no_commits_ahead', `branch "${branch}" has 0 commits ahead of ${base}`);

  const originUrl = deps.git(root, ['config', '--get', 'remote.origin.url'], 15_000).stdout.trim();
  if (!originUrl) return skip(r, 'no_remote', 'repository has no origin remote');
  if (!deps.hostedOrigin(root)) return skip(r, 'no_hosted_remote', `origin remote "${originUrl}" is local-only (not a hosted git remote)`);

  const detected = deps.detectGitHost(root, args.host);
  const host: GitHost | null = parseGitHost(args.host) ?? detected.host;
  if (!host) return skip(r, 'no_hosted_remote', `cannot determine whether origin "${originUrl}" is GitHub or GitLab; pass --host github|gitlab`);

  if (localBase.needsRemoteDefault) {
    const remoteDefault = defaultBaseBranch(root, undefined, deps.env);
    const defaultName = remoteDefault.branch ?? remoteDefault.skipped?.branch ?? null;
    if (defaultName && branch === defaultName) {
      return refuse(r, 'on_base_branch', `on base/default branch "${branch}": ship from a feature branch`);
    }
    if (remoteDefault.branch && remoteDefault.branch !== base) {
      base = remoteDefault.branch;
      const recheck = checkPrePublication(root, branch, base, deps);
      if (recheck) return skip(r, recheck.reason, recheck.detail);
      if (!checkAhead(base)) return skip(r, 'no_commits_ahead', `branch "${branch}" has 0 commits ahead of ${base}`);
    }
  }

  const authRes = host === 'gitlab' ? deps.glab(root, ['auth', 'status'], 30_000, true) : deps.gh(root, ['auth', 'status'], 30_000);
  if (authRes.status !== 0) return skip(r, 'host_cli_unavailable', `${host === 'gitlab' ? 'glab' : 'gh'} is unavailable or not authenticated`);

  const lsRemote = deps.git(root, ['ls-remote', '--heads', 'origin'], 60_000);
  if (lsRemote.status !== 0) return skip(r, 'remote_unavailable', `origin unreachable (${firstLine(lsRemote.stderr) || 'ls-remote failed'})`);

  const openPr = detectOpenPr(root, branch, host, detected, deps);
  if (openPr.status === 'error') return skip(r, 'pr_lookup_failed', `could not check existing open PRs (${openPr.detail}); skipping to avoid duplicates`);
  if (openPr.status === 'exists') {
    r.add(`EARLY_DRAFT_PR: ${openPr.number}`);
    if (openPr.url) r.add(`EARLY_DRAFT_URL: ${openPr.url}`);
    r.add(`EARLY_DRAFT: exists pr=${openPr.number} draft=${openPr.draft}${openPr.url ? ` url=${openPr.url}` : ''}`);
    return r.next(`Step 7 (PR #${openPr.number} is already open; idempotent no-op)`);
  }

  const vis = repoVisibility(root, host, originUrl, detected, deps);
  r.add(`REPO_VISIBILITY: ${vis}`);
  const shipLanes = hasBaseShipLanesFrom(root, base);
  const stored = vis === 'private' || shipLanes ? undefined : readStoredConsent(root, deps);
  const consent: EarlyDraftConsent = vis === 'private' ? 'not-needed' : shipLanes ? 'repo-policy' : stored === 'yes' ? 'granted' : stored === 'no' ? 'declined' : 'ask';
  r.add(`EARLY_DRAFT_CONSENT: ${consent}`);
  if (consent === 'declined') return skip(r, 'consent_declined', 'early draft PR declined for this public repository (re-enable with: gstack-ship-release early-draft --consent yes)');
  if (consent === 'ask') {
    if (sessionKind !== 'interactive') {
      return skip(r, 'public_consent_required', 'public/unknown repository without ship_lanes_from or stored consent; run "gstack-ship-release early-draft --consent yes" to opt in');
    }
    r.add('EARLY_DRAFT: ask reason=public_consent_required');
    return r.next('AskUserQuestion for one-time per-repo early-draft consent, then run gstack-ship-release early-draft --consent yes|no');
  }

  const preparedTitle = prepareProvisionalTitle(root, cwd, branch, args.titleFile, args.confirm, vis, deps);
  if (!preparedTitle.ok) return refuse(r, preparedTitle.reason, preparedTitle.detail);

  if (args.checkOnly) return withStashedUntrackedTitle(root, untrackedTitleAbs, async () => runCheckOnlyPreflight(root, base, head, headTree, r, deps));

  const pushArgs = ['--branch', branch, '--early', '--base', base, '--host', host, ...(args.stepTimeout ? ['--step-timeout', args.stepTimeout] : [])];
  const pushed = await withStashedUntrackedTitle(root, untrackedTitleAbs, () => deps.push(pushArgs, root));
  const pushText = pushed.render();
  for (const line of pushText.split('\n').filter(l => /^(?:REDACT_PREPUSH|SEALED|SECRETS|GUARDS|BRANCH|PUSH): /.test(l))) r.add(line);
  if (pushed.exit !== 0) {
    const reason = classifyPushFailure(pushText);
    const stopLine = /^STOP: (.+)$/m.exec(pushText)?.[1] ?? 'early push failed';
    return reason === 'push_unavailable' ? skip(r, reason, stopLine) : refuse(r, reason, stopLine);
  }

  return openDraftPr(root, base, branch, host, head, headTree, preparedTitle, args.confirm, r, deps);
}
