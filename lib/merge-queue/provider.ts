import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { BIN_DIR, runScriptSync } from '../script-invocation';
import { spawnSync } from '../spawn-sync';
import { MIN_GH_VERSION, type GhRunner } from '../ci-gate';
import { finish, isUnavailable, SHIP_POLICY_PATH } from '../ship-policy';
import { loadPolicyAt } from '../ship-policy-at';
import { CHECK_SUITES_SELECTION, type CheckSuitesConnection } from './check-suites';
import {
  classifyCollaboratorPermission, classifyRestPermissions, Failure, graphArgs,
  isAllFalseRestPermissions, isAuthFailure, isQueryComplexityFailure, isRateLimitedBody, isRateLimitFailure,
  mapConcurrent, requireData, runConcurrentPair, runGateWithAudit, type AuditedGateResult, type Authority,
} from './provider-helpers';
export type { AuditedGateResult };
export { Failure, graphArgs, isAuthFailure, isRateLimitedBody, isRateLimitFailure, mapConcurrent, requireData, runConcurrentPair, type Authority };

export const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' });
export function gitRaw(...args: string[]) {
  const r = spawnSync('git', args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env: gitEnv() });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message };
}
export function git(...args: string[]) {
  const r = gitRaw(...args);
  return r.status === 0 ? r.stdout.trim() : null;
}
export function gitInputBytes(args: string[], input: string) {
  const r = spawnSync('git', args, { input, timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env: gitEnv() });
  const stdout = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout ?? '');
  const stderr = Buffer.isBuffer(r.stderr) ? r.stderr.toString('utf8') : String(r.stderr ?? '');
  return { status: r.status, stdout, stderr, error: r.error?.message };
}
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'ssh.github.com', 'git.capy.ai']);
export function slug(remote: string | null) {
  const match = /^(?:(?:https|ssh):\/\/(?:[^@/\s]+@)?|git@)([^/:@\s]+)(?::(?:443|22))?[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/*$/i.exec((remote ?? '').trim());
  if (!match || !GITHUB_HOSTS.has(match[1].toLowerCase()) || match[2].split('/').some(s => ['.', '..'].includes(s)))
    throw new Failure('MQ_HOST_UNSUPPORTED', 'GitHub.com only. Use provider rules and local evidence to plan by hand; no writes.');
  return match[2].toLowerCase();
}
const ghEnv = () => ({ ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });
export const runGh: GhRunner = args => {
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024, env: ghEnv() });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message };
};
async function runGhAsync(args: string[], signal?: AbortSignal) {
  if (signal?.aborted) return { status: null, stdout: '', stderr: '', error: 'aborted' };
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  const onAbort = () => { try { proc?.kill(); } catch {} };
  try {
    proc = Bun.spawn(['gh', ...args], { stdout: 'pipe', stderr: 'pipe', timeout: 60_000, env: ghEnv() });
    signal?.addEventListener('abort', onAbort, { once: true });
    const [stdout, stderr, status] = await Promise.all([
      proc.stdout && typeof proc.stdout !== 'number' ? new Response(proc.stdout).text() : Promise.resolve(''),
      proc.stderr && typeof proc.stderr !== 'number' ? new Response(proc.stderr).text() : Promise.resolve(''),
      proc.exited,
    ]);
    return { status, stdout, stderr, error: signal?.aborted ? 'aborted' : undefined as string | undefined };
  } catch (err) {
    return { status: null, stdout: '', stderr: '', error: err instanceof Error ? err.message : String(err) };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}


type Page<T> = { totalCount: number; nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null }; stop?: boolean };
export function pages<T>(read: (after: string | null) => Page<T>, output: T[] = [], remaining = false) {
  const seen = new Set<string>();
  let cursor: string | null = null, count: number | undefined, collected = 0, early = false;
  do {
    const page = read(cursor);
    requireData(page && Number.isSafeInteger(page.totalCount) && page.totalCount >= 0 && Array.isArray(page.nodes) &&
      page.nodes.every(Boolean) && typeof page.pageInfo?.hasNextPage === 'boolean');
    const before = collected;
    count ??= page.totalCount;
    output.push(...page.nodes);
    collected += page.nodes.length;
    requireData((remaining ? before + page.totalCount : page.totalCount) === count && collected <= count);
    if (page.stop) { early = true; break; }
    if (!page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
    requireData(cursor && !seen.has(cursor) && page.nodes.length > 0);
    seen.add(cursor);
  } while (cursor);
  requireData(early || collected === count);
  return output;
}

const pageFields = 'totalCount pageInfo { hasNextPage endCursor }';
const events = 'timelineItems(itemTypes:[LABELED_EVENT,CLOSED_EVENT,REOPENED_EVENT,REVIEW_REQUESTED_EVENT,REVIEW_REQUEST_REMOVED_EVENT,PULL_REQUEST_REVIEW],';
const nested = {
  timelineItems: `... on LabeledEvent { id createdAt label { name } } ... on ClosedEvent { id createdAt } ... on ReopenedEvent { id createdAt }
    ... on ReviewRequestedEvent { id createdAt requestedReviewer { ... on User { login } } }
    ... on ReviewRequestRemovedEvent { id createdAt requestedReviewer { ... on User { login } } }
    ... on PullRequestReview { id submittedAt author { login } }`,
  assignees: 'id login',
  labels: 'id name',
  reviewRequests: 'requestedReviewer { __typename ... on User { login } ... on Team { slug } }',
  latestOpinionatedReviews: 'id state commit { oid } author { login }',
};
const fields = (name: keyof typeof nested, next = false) =>
  `${name === 'timelineItems' ? events : name + '('}first:${next ? '100,after:$cursor' : '10'}) { ${name === 'timelineItems' ? 'totalCount: filteredCount pageInfo { hasNextPage endCursor }' : pageFields} nodes { __typename ${nested[name]} } }`;
const pins = 'number id headRefOid headRefName headRepository { nameWithOwner } baseRefName state updatedAt mergedAt mergeCommit { oid }';
const current = `isDraft isCrossRepository mergeable mergeStateStatus reviewDecision
  isInMergeQueue isMergeQueueEnabled autoMergeRequest(includeStack:true) { enabledAt }
  mergeQueueEntry { id position state baseCommit { oid } headCommit { oid tree { oid } parents(first:2) { totalCount nodes { oid } } } }
  stackEntry { position stack { id } }`;
export interface Timeline {
  __typename: string; id: string; createdAt: string; label?: { name: string };
  requestedReviewer?: { login?: string }; author?: { login?: string }; submittedAt?: string;
}
export interface Pull {
  headRefName: string; headRepository: { nameWithOwner: string } | null;
  number: number; id: string; headRefOid: string; baseRefName: string; state: string; updatedAt?: string; mergedAt: string | null;
  mergeCommit: { oid: string } | null; url: string; author: { login: string } | null; body: string; createdAt: string;
  isDraft: boolean; isCrossRepository: boolean; mergeable: string; mergeStateStatus: string; reviewDecision: string | null;
  isInMergeQueue: boolean; isMergeQueueEnabled: boolean; autoMergeRequest: object | null;
  mergeQueueEntry: { id: string; position: number; state: string; baseCommit?: { oid: string };
    headCommit?: { oid: string; tree: { oid: string }; parents: { totalCount: number; nodes: { oid: string }[] } } } | null;
  stackEntry: { position: number; stack: { id: string } } | null;
  timelineItems: Timeline[]; labels: { name: string }[]; assignees: { login: string }[];
  reviewRequests: { requestedReviewer?: { login?: string; slug?: string } }[];
  latestOpinionatedReviews: { state: string; commit?: { oid: string } }[];
}
export interface Check {
  id: string; name: string; isRequired: boolean; status?: string; conclusion?: string; state?: string; link: string;
  startedAt?: string; completedAt?: string;
  databaseId?: number | null;
  createdAt?: string; updatedAt?: string;
  provider?: string;
  checkSuite?: {
    id?: string | null;
    app?: { slug?: string | null; id?: string | null } | null;
    workflowRun?: { event?: string | null; file?: { path?: string | null } | null; workflow?: { id?: string | null; name?: string | null } | null } | null;
  } | null;
  creator?: { login?: string | null } | null;
}
const CHECK_CONTEXT_NODES = `... on CheckRun { id databaseId name status conclusion startedAt completedAt link:detailsUrl isRequired(pullRequestNumber:$pr) checkSuite { id app { slug id } workflowRun { event file { path } workflow { id name } } } }
          ... on StatusContext { id name:context state createdAt updatedAt link:targetUrl isRequired(pullRequestNumber:$pr) creator { login } }`;

export interface Identity {
  actor: string;
  permission: string | null;
  authority: Authority;
  authoritySource: string;
  authenticatedUser?: string;
  defaultBase: string;
}
interface Rule {
  type: string; parameters?: { required_approving_review_count?: number; dismiss_stale_reviews_on_push?: boolean;
    require_last_push_approval?: boolean; required_status_checks?: { context: string }[] };
}
export type Target = ReturnType<GitHub['target']>;

export interface ApiCallStats { total: number; graphql: number; rest: number; cli: number }

export class GitHub {
  private calls: ApiCallStats = { total: 0, graphql: 0, rest: 0, cli: 0 };
  private fanoutCache = new Map<string, number[]>();
  private treeCache = new Map<string, Map<string, string> | null>();
  constructor(
    readonly repo: string,
    private gh: GhRunner = runGh,
    private ghAsync?: (args: string[], signal?: AbortSignal) => Promise<ReturnType<GhRunner>>,
  ) {}
  private hasAsyncRunner() { return Boolean(this.ghAsync || this.gh === runGh); }
  apiStats(): ApiCallStats { return { ...this.calls }; }
  private callGh(args: string[], kind: 'graphql' | 'rest' | 'cli') {
    this.calls.total++;
    this.calls[kind]++;
    return this.gh(args);
  }
  preflight() {
    const v = this.gh(['--version']);
    if (v.error || v.status !== 0) throw new Failure('MQ_GH_MISSING', 'Install GitHub CLI (gh).');
    const m = /gh version (\d+)\.(\d+)\.(\d+)/.exec(v.stdout);
    if (!m || +m[1] < 2 || (+m[1] === 2 && +m[2] < 50)) throw new Failure('MQ_GH_VERSION', `Upgrade gh to ${MIN_GH_VERSION} or newer.`);
  }
  throwRateLimit(bucket: 'core' | 'graphql'): never {
    const reset = this.gh(['api', 'rate_limit', '--jq', `.resources.${bucket}.reset`]);
    const at = /^\d{10}$/.test(reset.stdout.trim()) ? new Date(Number(reset.stdout) * 1000).toISOString() : 'unknown';
    throw new Failure('MQ_RATE_LIMIT', `Rate limited; reset ${at}. No automatic retries; refresh once after reset.`, { reset: at, retries: 0 });
  }
  private checkFailure(r: ReturnType<GhRunner>, bucket: 'core' | 'graphql') {
    if (r.status === 0 && !r.error) return;
    if (isRateLimitFailure(r.stderr, r.stdout)) {
      this.throwRateLimit(bucket);
    }
    if (isAuthFailure(r.stderr)) {
      throw new Failure('MQ_GH_AUTH', 'Check gh auth status for github.com.');
    }
  }
  private request(args: string[], optional = false) {
    const r = this.callGh(['api', ...args], args[0] === 'graphql' ? 'graphql' : 'rest');
    this.checkFailure(r, args[0] === 'graphql' ? 'graphql' : 'core');
    if (r.status !== 0 || r.error) {
      if (optional && /\bHTTP (?:403|404)\b/.test(r.stderr)) return undefined;
      const splittable = args[0] === 'graphql' && isQueryComplexityFailure(r.stderr, r.stdout);
      throw new Failure('MQ_INCOMPLETE', `Cannot read ${args[0].split('?')[0]}; check access and refresh.`, splittable ? { splittable: true } : {});
    }
    try { return JSON.parse(r.stdout); } catch { throw new Failure('MQ_INCOMPLETE', 'Invalid provider JSON; refresh.'); }
  }
  query(operation: string, variables: Record<string, unknown> = {}) {
    const args = graphArgs(operation, variables);
    const result = this.request(args);
    if (Array.isArray(result?.errors) && result.errors.some((e: { type?: string; message?: string }) =>
      e?.type === 'RATE_LIMITED' || /\brate limit\b/i.test(String(e?.message ?? '')))) {
      this.throwRateLimit('graphql');
    }
    if (Array.isArray(result?.errors) && result.errors.some((e: { type?: string; message?: string }) =>
      e?.type === 'RESOURCE_LIMITS_EXCEEDED' || /resource limits for this query exceeded/i.test(String(e?.message ?? '')))) {
      throw new Failure('MQ_INCOMPLETE', 'Cannot read graphql; check access and refresh.', { splittable: true });
    }
    requireData(result?.data && !result.errors?.length);
    return result.data;
  }
  private async requestAsync(args: string[], optional = false, signal?: AbortSignal) {
    if (signal?.aborted) throw new Failure('MQ_INCOMPLETE', 'Aborted concurrent provider request.');
    if (!this.hasAsyncRunner()) return this.request(args, optional);
    this.calls.total++;
    this.calls[args[0] === 'graphql' ? 'graphql' : 'rest']++;
    const r = await (this.ghAsync ?? runGhAsync)(['api', ...args], signal);
    if (signal?.aborted) throw new Failure('MQ_INCOMPLETE', 'Aborted concurrent provider request.');
    this.checkFailure(r, args[0] === 'graphql' ? 'graphql' : 'core');
    if (r.status !== 0 || r.error) {
      if (optional && /\bHTTP (?:403|404)\b/.test(r.stderr)) return undefined;
      const splittable = args[0] === 'graphql' && isQueryComplexityFailure(r.stderr, r.stdout);
      throw new Failure('MQ_INCOMPLETE', `Cannot read ${args[0].split('?')[0]}; check access and refresh.`, splittable ? { splittable: true } : {});
    }
    try { return JSON.parse(r.stdout); } catch { throw new Failure('MQ_INCOMPLETE', 'Invalid provider JSON; refresh.'); }
  }
  private async queryAsync(operation: string, variables: Record<string, unknown> = {}, signal?: AbortSignal) {
    const result = await this.requestAsync(graphArgs(operation, variables), false, signal);
    if (Array.isArray(result?.errors) && result.errors.some((e: { type?: string; message?: string }) =>
      e?.type === 'RATE_LIMITED' || /\brate limit\b/i.test(String(e?.message ?? '')))) {
      this.throwRateLimit('graphql');
    }
    if (Array.isArray(result?.errors) && result.errors.some((e: { type?: string; message?: string }) =>
      e?.type === 'RESOURCE_LIMITS_EXCEEDED' || /resource limits for this query exceeded/i.test(String(e?.message ?? '')))) {
      throw new Failure('MQ_INCOMPLETE', 'Cannot read graphql; check access and refresh.', { splittable: true });
    }
    requireData(result?.data && !result.errors?.length);
    return result.data;
  }
  private async repositoryAsync(selection: string, vars: Record<string, unknown> = {}, types = '', signal?: AbortSignal) {
    const [owner, name] = this.repo.split('/');
    const data = await this.queryAsync(`query($owner:String!,$name:String!${types}) {
      repository(owner:$owner,name:$name) { ${selection} } }`, { owner, name, ...vars }, signal);
    requireData(data.repository);
    return data.repository;
  }
  private repository(selection: string, vars: Record<string, unknown> = {}, types = '') {
    const [owner, name] = this.repo.split('/');
    const data = this.query(`query($owner:String!,$name:String!${types}) {
      repository(owner:$owner,name:$name) { ${selection} } }`, { owner, name, ...vars });
    requireData(data.repository);
    return data.repository;
  }
  identity(): Identity {
    const data = this.query(`query($owner:String!,$name:String!) { viewer { login }
      repository(owner:$owner,name:$name) { nameWithOwner viewerPermission defaultBranchRef { name } } }`,
    { owner: this.repo.split('/')[0], name: this.repo.split('/')[1] });
    requireData(data.repository?.nameWithOwner?.toLowerCase() === this.repo && data.viewer?.login);
    const actor = String(data.viewer.login);
    const defaultBase = data.repository.defaultBranchRef?.name as string;
    const raw = typeof data.repository.viewerPermission === 'string' ? data.repository.viewerPermission.toUpperCase() : null;
    if (raw === 'ADMIN' || raw === 'MAINTAIN' || raw === 'WRITE') {
      return { actor, permission: raw, authority: 'verified', authoritySource: 'graphql.viewerPermission', defaultBase };
    }
    if (raw === 'TRIAGE' || raw === 'READ' || raw === 'NONE') {
      return { actor, permission: raw, authority: 'insufficient', authoritySource: 'graphql.viewerPermission', defaultBase };
    }
    const isBot = actor.endsWith('[bot]');
    const repoRest = this.request([`repos/${this.repo}`], true);
    const validRepo = repoRest?.full_name?.toLowerCase() === this.repo;
    const perms = validRepo ? repoRest.permissions : null;
    const restPerm = classifyRestPermissions(perms, isBot);
    if (restPerm) return { actor, ...restPerm, authoritySource: 'rest.repository.permissions', defaultBase };
    if (isBot && validRepo && isAllFalseRestPermissions(perms)) {
      const user = this.request(['user'], true);
      const login = user?.type === 'User' && typeof user.login === 'string' &&
        /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(user.login) ? user.login : null;
      if (login) {
        const collab = this.request([`repos/${this.repo}/collaborators/${encodeURIComponent(login)}/permission`], true);
        const collabPerm = classifyCollaboratorPermission(collab, login);
        if (collabPerm) {
          return { actor, ...collabPerm, authoritySource: 'rest.collaborator.permission', authenticatedUser: login, defaultBase };
        }
      }
    }
    return { actor, permission: null, authority: 'unknown', authoritySource: 'none', defaultBase };
  }
  target(base: string) {
    requireData(base && !/[\s:?*\\[\x00-\x1f]/.test(base) && !base.includes('..'));
    const ref = this.repository(`ref(qualifiedName:$ref) { target { oid } refUpdateRule {
      requiredApprovingReviewCount requiredStatusCheckContexts requiresCodeOwnerReviews viewerCanPush } }`,
    { ref: `refs/heads/${base}` }, ',$ref:String!').ref;
    const pin = ref?.target?.oid;
    requireData(sha(pin), 'Cannot pin the destination branch.');
    const prefix = `repos/${this.repo}`, branch = encodeURIComponent(base);
    const rules: Rule[] = [];
    let readable = true;
    for (let page = 1; ; page++) {
      const chunk = this.request([`${prefix}/rules/branches/${branch}?per_page=100&page=${page}`], true);
      if (!chunk) { readable = false; break; }
      requireData(Array.isArray(chunk) && chunk.every(r => typeof r?.type === 'string'));
      if (chunk.length && page > 1) requireData(digest(chunk) !== digest(rules.slice(-100)));
      rules.push(...chunk);
      if (chunk.length < 100) break;
    }
    const branchInfo = this.request([`${prefix}/branches/${branch}`]);
    requireData(branchInfo?.commit?.sha === pin);
    const classic = branchInfo.protected === true ? this.request([`${prefix}/branches/${branch}/protection`], true) : null;
    const access = { protected: branchInfo.protected, update: ref.refUpdateRule, classic: Boolean(classic), reviews: classic?.required_pull_request_reviews,
      classicReadable: branchInfo.protected !== true || classic !== undefined, classicChecks: classic?.required_status_checks?.contexts ?? [], rules, readable };
    let load = loadPolicyAt(process.cwd(), pin, `origin/${base}`);
    if (isUnavailable(load)) {
      const remote = this.repository(`object(expression:$path) { ... on Blob { text isTruncated } }`,
        { path: `${pin}:${SHIP_POLICY_PATH}` }, ',$path:String!');
      requireData(remote.object === null || (remote.object?.isTruncated === false && typeof remote.object.text === 'string'));
      load = finish(remote.object?.text ?? null, { kind: 'base', ref: base, sha: pin, label: SHIP_POLICY_PATH });
    }
    let policy = load.errors.length || load.setAside || load.warnings.length ? null : load.policy;
    if (git('rev-parse', '--verify', `refs/remotes/origin/${base}`) === pin) {
      const result = runScriptSync(path.join(BIN_DIR, 'gstack-ship-policy'), ['show-effective', '--base', base, '--json'],
        { encoding: 'utf8', timeout: 30000, env: { ...process.env, GSTACK_SHIP_CALL_NESTED: '1' } });
      let effective = null;
      if (result.status === 0) { try { effective = JSON.parse(result.stdout); } catch { effective = null; } }
      if (!effective?.valid || effective.source?.sha !== pin || effective.present !== load.present ||
          result.stderr.trim() || digest(effective.policy) !== digest(policy)) policy = null;
    }
    return { repo: this.repo, base, pin, access, policy, present: load.present, policyDigest: digest([access, load.present, policy]) };
  }
  list(base: string, history: boolean, output: Pull[], verify = false, since?: number, needTimeline = true, includeBody = !history) {
    const names = (Object.keys(nested) as (keyof typeof nested)[]).filter(n =>
      history ? n === 'timelineItems' : (needTimeline || n !== 'timelineItems'));
    const bodyField = includeBody ? ' body' : '';
    const more = verify ? '' : `url createdAt author { login } ${history ? '' : current}${bodyField} ${names.map(n => fields(n)).join(' ')}`;
    const pageSize = verify ? 100 : 50;
    const seen = new Set<number>();
    const batches = history && since !== undefined ? [
      { states: 'states:[OPEN],', order: 'field:CREATED_AT,direction:ASC', cutoff: false, allow: ['OPEN'] },
      { states: 'states:[CLOSED,MERGED],', order: 'field:UPDATED_AT,direction:DESC', cutoff: true, allow: ['CLOSED', 'MERGED'] },
    ] : [{ states: history ? '' : 'states:[OPEN],', order: 'field:CREATED_AT,direction:ASC', cutoff: false, allow: history ? ['OPEN', 'CLOSED', 'MERGED'] : ['OPEN'] }];
    for (const batch of batches) {
      pages<Pull>(cursor => {
        const result = this.repository(`pullRequests(baseRefName:$base,${batch.states}
          orderBy:{${batch.order}},first:${pageSize},after:$cursor) { ${pageFields} nodes { ${pins} ${more} } }`,
        { base: base || null, cursor }, ',$base:String,$cursor:String').pullRequests;
        const kept: Pull[] = [];
        let stop = false;
        for (const p of result?.nodes ?? []) {
          requireData(p?.baseRefName && (!base || p.baseRefName === base) && p.id && Number.isSafeInteger(p.number) && !seen.has(p.number) &&
            batch.allow.includes(p.state));
          if (batch.cutoff && since !== undefined && p.updatedAt) {
            const updated = Date.parse(p.updatedAt);
            if (Number.isFinite(updated) && updated < since) { stop = true; break; }
          }
          seen.add(p.number);
          kept.push(p);
          if (verify) continue;
          if (!history && !needTimeline && !Array.isArray(p.timelineItems)) p.timelineItems = [];
          for (const n of names) {
            if (!p[n]) { if (history) requireData(false); continue; }
            const values = pages<any>(after => after === null ? p[n] :
              this.repository(`pullRequest(number:$pr) { ${fields(n, true)} }`, { pr: p.number, cursor: after },
                ',$pr:Int!,$cursor:String!').pullRequest?.[n], [], n === 'timelineItems');
            const ids = values.map(x => x.id).filter(Boolean);
            requireData(new Set(ids).size === ids.length);
            p[n] = values;
          }
        }
        return result ? { ...result, nodes: kept, stop } : result;
      }, output);
    }
  }
  gate(p: Pull) {
    const guarded: GhRunner = args => {
      const kind = args[0] === 'api' ? (args[1] === 'graphql' ? 'graphql' : 'rest') : 'cli';
      const r = this.callGh(args, kind);
      const bucket = args[0] === 'pr' || (args[0] === 'api' && args[1] === 'graphql') ? 'graphql' : 'core';
      this.checkFailure(r, bucket);
      return r;
    };
    return runGateWithAudit(this.repo, String(p.number), p.headRefOid, guarded);
  }
  private buildChecksChunk(chunk: readonly Pull[], includeSuites: boolean) {
    const vars: Record<string, unknown> = {}, types: string[] = [], sels: string[] = [];
    const suitesSel = includeSuites ? ` ${CHECK_SUITES_SELECTION}` : '';
    chunk.forEach((p, idx) => {
      const oidVar = `oid${idx}`, prVar = `pr${idx}`;
      vars[oidVar] = p.headRefOid; vars[prVar] = p.number;
      types.push(`,$${oidVar}:String!,$${prVar}:Int!`);
      sels.push(`c${idx}: object(expression:$${oidVar}) { ... on Commit { oid statusCheckRollup { contexts(first:100) { ${pageFields} nodes { ${CHECK_CONTEXT_NODES.replaceAll('$pr', `$${prVar}`)} } } }${suitesSel} } }`);
    });
    return { selection: sels.join(' '), vars, types: types.join('') };
  }
  private parseBatchCommit(
    commit: any,
    p: Pull,
    opts: { allowMissing?: boolean; suitesOut?: Map<number, CheckSuitesConnection | null>; missingOut?: Set<number> },
    result: Map<number, Check[]>,
  ): 'done' | 'overflow' {
    if (commit === null && opts.allowMissing) {
      opts.missingOut?.add(p.number);
      result.set(p.number, []);
      if (opts.suitesOut) opts.suitesOut.set(p.number, null);
      return 'done';
    }
    requireData(commit?.oid === p.headRefOid);
    if (opts.suitesOut && Object.prototype.hasOwnProperty.call(commit, 'checkSuites')) {
      opts.suitesOut.set(p.number, (commit.checkSuites ?? null) as CheckSuitesConnection | null);
    }
    if (commit.statusCheckRollup === null) { result.set(p.number, []); return 'done'; }
    const ctx = commit.statusCheckRollup?.contexts;
    requireData(ctx && Number.isSafeInteger(ctx.totalCount) && Array.isArray(ctx.nodes) && typeof ctx.pageInfo?.hasNextPage === 'boolean');
    if (ctx.pageInfo.hasNextPage) return 'overflow';
    const rows = ctx.nodes as Check[];
    requireData(rows.length === ctx.totalCount && rows.every(c => c?.id && c.name && typeof c.isRequired === 'boolean') &&
      new Set(rows.map(c => c.id)).size === rows.length);
    result.set(p.number, rows);
    return 'done';
  }
  async checksBatchAsync(
    pulls: readonly Pull[],
    opts: { allowMissing?: boolean; includeSuites?: boolean; suitesOut?: Map<number, CheckSuitesConnection | null>; missingOut?: Set<number>; signal?: AbortSignal } = {},
  ): Promise<Map<number, Check[]> | null> {
    if (!this.hasAsyncRunner()) return this.checksBatch(pulls, opts);
    const result = new Map<number, Check[]>();
    const overflow: Pull[] = [];
    const chunks: Pull[][] = [];
    for (let i = 0; i < pulls.length; i += 20) chunks.push(pulls.slice(i, i + 20));
    const localAbort = new AbortController();
    const onOuter = () => localAbort.abort();
    if (opts.signal?.aborted) localAbort.abort();
    else opts.signal?.addEventListener('abort', onOuter, { once: true });
    let unsupported = false;
    let adaptiveMax = 20;
    const includeSuites = opts.includeSuites !== false;
    const runChunkAsync = async (chunk: readonly Pull[], signal: AbortSignal): Promise<void> => {
      if (unsupported || signal.aborted || !chunk.length) return;
      if (chunk.length > adaptiveMax) {
        const mid = Math.ceil(chunk.length / 2);
        await runChunkAsync(chunk.slice(0, mid), signal);
        await runChunkAsync(chunk.slice(mid), signal);
        return;
      }
      const { selection, vars, types } = this.buildChecksChunk(chunk, includeSuites);
      let repo: any;
      try {
        repo = await this.repositoryAsync(selection, vars, types, signal);
      } catch (err) {
        if (chunk.length > 1 && !signal.aborted && err instanceof Failure && err.code === 'MQ_INCOMPLETE' && err.details.splittable === true) {
          const mid = Math.ceil(chunk.length / 2);
          adaptiveMax = Math.min(adaptiveMax, mid);
          await runChunkAsync(chunk.slice(0, mid), signal);
          await runChunkAsync(chunk.slice(mid), signal);
          return;
        }
        throw err;
      }
      if (chunk.length > 0 && !Object.prototype.hasOwnProperty.call(repo, 'c0')) { if (!signal.aborted) { unsupported = true; localAbort.abort(); } return; }
      chunk.forEach((p, idx) => {
        const alias = `c${idx}`;
        requireData(Object.prototype.hasOwnProperty.call(repo, alias));
        if (this.parseBatchCommit(repo[alias], p, opts, result) === 'overflow') overflow.push(p);
      });
    };
    try {
      await mapConcurrent(chunks, 6, runChunkAsync, localAbort.signal);
    } catch (err) {
      if (err instanceof Failure && (err.code === 'MQ_RATE_LIMIT' || err.code === 'MQ_GH_AUTH')) throw err;
      if (unsupported && !opts.signal?.aborted) return null;
      throw err;
    } finally {
      opts.signal?.removeEventListener('abort', onOuter);
    }
    if (unsupported) return null;
    if (overflow.length) {
      await mapConcurrent(overflow, 6, async (p, signal) => {
        opts.suitesOut?.set(p.number, null);
        const rows: Check[] = [];
        let cursor: string | null = null, expected: number | undefined;
        const seen = new Set<string>();
        do {
          const commit: any = (await this.repositoryAsync(`object(expression:$oid) { ... on Commit { oid statusCheckRollup {
            contexts(first:100,after:$cursor) { ${pageFields} nodes { ${CHECK_CONTEXT_NODES} } } } } }`,
          { oid: p.headRefOid, pr: p.number, cursor }, ',$oid:String!,$pr:Int!,$cursor:String', signal)).object;
          if (commit === null && opts.allowMissing) { opts.missingOut?.add(p.number); result.set(p.number, []); return; }
          requireData(commit?.oid === p.headRefOid);
          const page: any = commit.statusCheckRollup === null ? { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } : commit.statusCheckRollup?.contexts;
          requireData(page && Number.isSafeInteger(page.totalCount) && page.totalCount >= 0 && Array.isArray(page.nodes) && typeof page.pageInfo?.hasNextPage === 'boolean');
          expected ??= page.totalCount;
          requireData(typeof expected === 'number' && page.totalCount === expected && rows.length + page.nodes.length <= expected);
          rows.push(...page.nodes);
          if (!page.pageInfo.hasNextPage) break;
          cursor = page.pageInfo.endCursor;
          requireData(cursor && !seen.has(cursor) && page.nodes.length > 0);
          seen.add(cursor);
        } while (cursor);
        requireData(rows.length === expected && rows.every(c => c?.id && c.name && typeof c.isRequired === 'boolean') &&
          new Set(rows.map(c => c.id)).size === rows.length);
        result.set(p.number, rows);
      }, opts.signal);
    }
    return result;
  }
  checksBatch(
    pulls: readonly Pull[],
    opts: { allowMissing?: boolean; includeSuites?: boolean; suitesOut?: Map<number, CheckSuitesConnection | null>; missingOut?: Set<number> } = {},
  ): Map<number, Check[]> | null {
    const result = new Map<number, Check[]>();
    const includeSuites = opts.includeSuites !== false;
    let adaptiveMax = 20;
    const runChunkSync = (chunk: readonly Pull[]): boolean => {
      if (!chunk.length) return true;
      if (chunk.length > adaptiveMax) {
        const mid = Math.ceil(chunk.length / 2);
        return runChunkSync(chunk.slice(0, mid)) && runChunkSync(chunk.slice(mid));
      }
      const { selection, vars, types } = this.buildChecksChunk(chunk, includeSuites);
      let repo: any;
      try {
        repo = this.repository(selection, vars, types);
      } catch (err) {
        if (chunk.length > 1 && err instanceof Failure && err.code === 'MQ_INCOMPLETE' && err.details.splittable === true) {
          const mid = Math.ceil(chunk.length / 2);
          adaptiveMax = Math.min(adaptiveMax, mid);
          return runChunkSync(chunk.slice(0, mid)) && runChunkSync(chunk.slice(mid));
        }
        throw err;
      }
      if (chunk.length > 0 && !Object.prototype.hasOwnProperty.call(repo, 'c0')) return false;
      chunk.forEach((p, idx) => {
        const alias = `c${idx}`;
        requireData(Object.prototype.hasOwnProperty.call(repo, alias));
        if (this.parseBatchCommit(repo[alias], p, opts, result) === 'overflow') {
          opts.suitesOut?.set(p.number, null);
          result.set(p.number, this.checks(p, p.headRefOid, opts.allowMissing, () => opts.missingOut?.add(p.number)));
        }
      });
      return true;
    };
    for (let i = 0; i < pulls.length; i += 20) {
      if (!runChunkSync(pulls.slice(i, i + 20))) return null;
    }
    return result;
  }
  checks(p: Pull, oid = p.headRefOid, allowMissing = false, onMissing?: () => void) {
    let missing = false;
    const rows = pages<Check>(cursor => {
      const commit = this.repository(`object(expression:$oid) { ... on Commit { oid statusCheckRollup {
        contexts(first:100,after:$cursor) { ${pageFields} nodes { ${CHECK_CONTEXT_NODES} } } } } }`,
      { oid, pr: p.number, cursor }, ',$oid:String!,$pr:Int!,$cursor:String').object;
      if (commit === null && allowMissing) {
        missing = true;
        onMissing?.();
        return { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null }, stop: true };
      }
      requireData(commit?.oid === oid);
      return commit.statusCheckRollup === null ? { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } } :
        commit.statusCheckRollup?.contexts;
    });
    if (missing) return [];
    requireData(rows.every(c => c.id && c.name && typeof c.isRequired === 'boolean') && new Set(rows.map(c => c.id)).size === rows.length);
    return rows;
  }
  notesRef(qualifiedRef: string): { exists: boolean; oid: string | null } | null {
    try {
      const repo = this.repository('ref(qualifiedName:$ref) { name target { oid } }', { ref: qualifiedRef }, ',$ref:String!');
      if (repo.ref === null) return { exists: false, oid: null };
      if (typeof repo.ref?.name !== 'string') return null;
      const expectedShort = qualifiedRef.replace(/^refs\/notes\//, '');
      if (repo.ref.name !== qualifiedRef && repo.ref.name !== expectedShort) return null;
      const oid = repo.ref.target?.oid;
      return sha(oid) ? { exists: true, oid } : null;
    } catch (err) {
      if (err instanceof Failure && ['MQ_RATE_LIMIT', 'MQ_GH_AUTH'].includes(err.code)) throw err;
      return null;
    }
  }
  notesTree(notesOid: string): Map<string, string> | null {
    if (this.treeCache.has(notesOid)) return this.treeCache.get(notesOid) ?? null;
    try {
      const res = this.request([`repos/${this.repo}/git/trees/${notesOid}?recursive=1`], true);
      if (!res || res.truncated === true || !Array.isArray(res.tree)) {
        this.treeCache.set(notesOid, null);
        return null;
      }
      const map = new Map<string, string>();
      for (const e of res.tree as { path?: string; sha?: string; type?: string }[]) {
        if (e?.type !== 'blob' || typeof e.path !== 'string' || !sha(e.sha)) continue;
        const flat = e.path.replaceAll('/', '');
        if (sha(flat)) map.set(flat, e.sha);
      }
      this.treeCache.set(notesOid, map);
      return map;
    } catch (err) {
      if (err instanceof Failure && ['MQ_RATE_LIMIT', 'MQ_GH_AUTH'].includes(err.code)) throw err;
      this.treeCache.set(notesOid, null);
      return null;
    }
  }
  private noteFanout(notesOid: string): number[] {
    const cached = this.fanoutCache.get(notesOid);
    if (cached) return cached;
    try {
      const tree = this.repository('object(expression:$expr) { ... on Tree { entries { name type } } }',
        { expr: `${notesOid}:` }, ',$expr:String!').object;
      const entries: { name?: string; type?: string }[] = Array.isArray(tree?.entries) ? tree.entries : [];
      if (!entries.length) { this.fanoutCache.set(notesOid, [1, 0, 2]); return [1, 0, 2]; }
      const hasBlob40 = entries.some(e => e.type === 'blob' && e.name?.length === 40);
      const subs = entries.filter(e => e.type === 'tree' && e.name?.length === 2);
      if (!subs.length) { const f = hasBlob40 ? [0] : [1, 0, 2]; this.fanoutCache.set(notesOid, f); return f; }
      if (subs.length > 20) { const f = hasBlob40 ? [1, 2, 0] : [1, 2]; this.fanoutCache.set(notesOid, f); return f; }
      const vars: Record<string, unknown> = {}, types: string[] = [], sels: string[] = [];
      subs.forEach((s, i) => {
        vars[`s${i}`] = `${notesOid}:${s.name}`;
        types.push(`,$s${i}:String!`);
        sels.push(`t${i}: object(expression:$s${i}) { ... on Tree { entries { name type } } }`);
      });
      const subRes = this.repository(sels.join(' '), vars, types.join(''));
      let hasLevel1 = false, hasLevel2 = false;
      subs.forEach((_, i) => {
        const subEntries: { name?: string; type?: string }[] = Array.isArray(subRes[`t${i}`]?.entries) ? subRes[`t${i}`].entries : [];
        if (subEntries.some(e => e.type === 'blob' && e.name?.length === 38)) hasLevel1 = true;
        if (subEntries.some(e => e.type === 'tree' && e.name?.length === 2)) hasLevel2 = true;
      });
      const found = [...(hasLevel1 ? [1] : []), ...(hasLevel2 ? [2] : []), ...(hasBlob40 ? [0] : [])];
      const out = found.length ? found : [1, 0, 2];
      this.fanoutCache.set(notesOid, out);
      return out;
    } catch (err) {
      if (err instanceof Failure && ['MQ_RATE_LIMIT', 'MQ_GH_AUTH'].includes(err.code)) throw err;
      return [1, 0, 2];
    }
  }
  private readNoteBlobText(obj: any, required = false): string | null {
    if (obj === null || obj === undefined) {
      if (required) requireData(false, 'Missing notes blob proven in refs/notes/gstack-trains tree; refresh.');
      return null;
    }
    requireData(obj.isTruncated === false && typeof obj.text === 'string', 'Truncated or unreadable notes blob; sync refs/notes/gstack-trains.');
    return obj.text;
  }
  private buildOidQuery(chunk: readonly { targetOid: string; blobSha: string }[]) {
    const vars: Record<string, unknown> = {}, types: string[] = [], sels: string[] = [];
    chunk.forEach((e, idx) => {
      vars[`o${idx}`] = e.blobSha;
      types.push(`,$o${idx}:GitObjectID!`);
      sels.push(`b${idx}: object(oid:$o${idx}) { ... on Blob { text isTruncated } }`);
    });
    return { selection: sels.join(' '), vars, types: types.join('') };
  }
  private readOidChunk(chunk: readonly { targetOid: string; blobSha: string }[], repo: any, result: Map<string, string | null>) {
    chunk.forEach((e, idx) => {
      const alias = `b${idx}`;
      requireData(Object.prototype.hasOwnProperty.call(repo, alias), 'Incomplete GraphQL response reading refs/notes/gstack-trains.');
      result.set(e.targetOid, this.readNoteBlobText(repo[alias], true));
    });
  }
  private buildFanoutQuery(notesOid: string, chunk: readonly string[], fanouts: readonly number[]) {
    const vars: Record<string, unknown> = {}, types: string[] = [], sels: string[] = [];
    chunk.forEach((b, idx) => {
      fanouts.forEach((d, k) => {
        const p = d === 0 ? b : d === 1 ? `${b.slice(0, 2)}/${b.slice(2)}` : `${b.slice(0, 2)}/${b.slice(2, 4)}/${b.slice(4)}`;
        const v = `p${idx}_${k}`;
        vars[v] = `${notesOid}:${p}`;
        types.push(`,$${v}:String!`);
        sels.push(`${v}: object(expression:$${v}) { ... on Blob { text isTruncated } }`);
      });
    });
    return { selection: sels.join(' '), vars, types: types.join('') };
  }
  private readFanoutChunk(chunk: readonly string[], fanouts: readonly number[], repo: any, result: Map<string, string | null>) {
    chunk.forEach((b, idx) => {
      let text: string | null = null;
      for (let k = 0; k < fanouts.length; k++) {
        const alias = `p${idx}_${k}`;
        requireData(Object.prototype.hasOwnProperty.call(repo, alias), 'Incomplete GraphQL response reading refs/notes/gstack-trains.');
        const read = this.readNoteBlobText(repo[alias], false);
        if (read !== null) { text = read; break; }
      }
      result.set(b, text);
    });
  }
  async noteBlobsByOidAsync(entries: readonly { targetOid: string; blobSha: string }[], signal?: AbortSignal): Promise<Map<string, string | null>> {
    if (!this.hasAsyncRunner()) return this.noteBlobsByOid(entries);
    const result = new Map<string, string | null>();
    const chunks: { targetOid: string; blobSha: string }[][] = [];
    for (let i = 0; i < entries.length; i += 40) chunks.push(entries.slice(i, i + 40));
    await mapConcurrent(chunks, 6, async (chunk, sig) => {
      const q = this.buildOidQuery(chunk);
      this.readOidChunk(chunk, await this.repositoryAsync(q.selection, q.vars, q.types, sig), result);
    }, signal);
    return result;
  }
  noteBlobsByOid(entries: readonly { targetOid: string; blobSha: string }[]): Map<string, string | null> {
    const result = new Map<string, string | null>();
    for (let i = 0; i < entries.length; i += 40) {
      const chunk = entries.slice(i, i + 40);
      const q = this.buildOidQuery(chunk);
      this.readOidChunk(chunk, this.repository(q.selection, q.vars, q.types), result);
    }
    return result;
  }
  private splitTreeBlobs(tree: Map<string, string>, unique: readonly string[], result: Map<string, string | null>) {
    const present: { targetOid: string; blobSha: string }[] = [];
    for (const b of unique) {
      const oid = tree.get(b);
      if (oid) present.push({ targetOid: b, blobSha: oid });
      else result.set(b, null);
    }
    return present;
  }
  async noteBlobsAsync(notesOid: string, blobShas: readonly string[], signal?: AbortSignal): Promise<Map<string, string | null>> {
    if (!this.hasAsyncRunner()) return this.noteBlobs(notesOid, blobShas);
    const result = new Map<string, string | null>();
    const unique = [...new Set(blobShas.filter(sha))];
    if (!unique.length) return result;
    const tree = this.notesTree(notesOid);
    if (tree) {
      const present = this.splitTreeBlobs(tree, unique, result);
      if (present.length) for (const [k, v] of await this.noteBlobsByOidAsync(present, signal)) result.set(k, v);
      return result;
    }
    const fanouts = this.noteFanout(notesOid);
    const chunkSize = Math.max(10, Math.floor(60 / Math.max(1, fanouts.length)));
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += chunkSize) chunks.push(unique.slice(i, i + chunkSize));
    await mapConcurrent(chunks, 6, async (chunk, sig) => {
      const q = this.buildFanoutQuery(notesOid, chunk, fanouts);
      this.readFanoutChunk(chunk, fanouts, await this.repositoryAsync(q.selection, q.vars, q.types, sig), result);
    }, signal);
    return result;
  }
  noteBlobs(notesOid: string, blobShas: readonly string[]): Map<string, string | null> {
    const result = new Map<string, string | null>();
    const unique = [...new Set(blobShas.filter(sha))];
    if (!unique.length) return result;
    const tree = this.notesTree(notesOid);
    if (tree) {
      const present = this.splitTreeBlobs(tree, unique, result);
      if (present.length) for (const [k, v] of this.noteBlobsByOid(present)) result.set(k, v);
      return result;
    }
    const fanouts = this.noteFanout(notesOid);
    const chunkSize = Math.max(10, Math.floor(60 / Math.max(1, fanouts.length)));
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const q = this.buildFanoutQuery(notesOid, chunk, fanouts);
      this.readFanoutChunk(chunk, fanouts, this.repository(q.selection, q.vars, q.types), result);
    }
    return result;
  }
  lookup(pr: number): Pull {
    const p = this.repository(`pullRequest(number:$pr) { ${pins} }`, { pr }, ',$pr:Int!').pullRequest;
    requireData(p?.number === pr);
    return p;
  }
  landed(p: Pull, target: Target) {
    if (p.state !== 'MERGED' || p.baseRefName !== target.base || !p.mergedAt || !sha(p.mergeCommit?.oid)) return false;
    const cmp = this.request([`repos/${this.repo}/compare/${p.mergeCommit.oid}...${target.pin}?per_page=1`], true);
    return Boolean(cmp?.merge_base_commit?.sha === p.mergeCommit.oid && ['ahead', 'identical'].includes(cmp.status));
  }
  async landedBatchAsync(pulls: readonly Pull[], target: Target, signal?: AbortSignal): Promise<Map<number, boolean>> {
    const out = new Map<number, boolean>();
    const eligible = pulls.filter(p => p.state === 'MERGED' && p.baseRefName === target.base && p.mergedAt && sha(p.mergeCommit?.oid));
    await mapConcurrent(eligible, 6, async (p, sig) => {
      const cmp = await this.requestAsync([`repos/${this.repo}/compare/${p.mergeCommit!.oid}...${target.pin}?per_page=1`], true, sig);
      out.set(p.number, Boolean(cmp?.merge_base_commit?.sha === p.mergeCommit!.oid && ['ahead', 'identical'].includes(cmp.status)));
    }, signal);
    return out;
  }
  queue(base: string) {
    return this.repository(`mergeQueue(branch:$base) { id configuration { maximumEntriesToBuild mergingStrategy }
      entries(first:2) { totalCount nodes { id position state pullRequest { number } } } }`,
    { base }, ',$base:String!').mergeQueue;
  }
}


