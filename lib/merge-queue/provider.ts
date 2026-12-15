import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { BIN_DIR, runScriptSync } from '../script-invocation';
import { spawnSync } from '../spawn-sync';
import { MIN_GH_VERSION, runCiGate, type GhRunner } from '../ci-gate';
import { finish, isUnavailable, SHIP_POLICY_PATH } from '../ship-policy';
import { loadPolicyAt } from '../ship-policy-at';

export const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
export class Failure extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
  }
}
export function requireData(test: unknown, message = 'Incomplete provider response; refresh the inventory.'): asserts test {
  if (!test) throw new Failure('MQ_INCOMPLETE', message);
}
export function git(...args: string[]) {
  const r = spawnSync('git', args, { encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? r.stdout.trim() : null;
}
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'ssh.github.com', 'git.capy.ai']);
export function slug(remote: string | null) {
  const match = /^(?:(?:https|ssh):\/\/(?:[^@/\s]+@)?|git@)([^/:@\s]+)(?::(?:443|22))?[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/*$/i.exec((remote ?? '').trim());
  if (!match || !GITHUB_HOSTS.has(match[1].toLowerCase()) || match[2].split('/').some(s => ['.', '..'].includes(s)))
    throw new Failure('MQ_HOST_UNSUPPORTED', 'GitHub.com only. Use provider rules and local evidence to plan by hand; no writes.');
  return match[2].toLowerCase();
}
export const runGh: GhRunner = args => {
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' } });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message };
};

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
const current = `isDraft isCrossRepository mergeable mergeStateStatus reviewDecision viewerCanAssign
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
  viewerCanAssign: boolean; isInMergeQueue: boolean; isMergeQueueEnabled: boolean; autoMergeRequest: object | null;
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
}
interface Rule {
  type: string; parameters?: { required_approving_review_count?: number; dismiss_stale_reviews_on_push?: boolean;
    require_last_push_approval?: boolean; required_status_checks?: { context: string }[] };
}
export type Target = ReturnType<GitHub['target']>;

export class GitHub {
  constructor(readonly repo: string, private gh: GhRunner = runGh) {}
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
    const r = this.gh(['api', ...args]);
    this.checkFailure(r, args[0] === 'graphql' ? 'graphql' : 'core');
    if (r.status !== 0 || r.error) {
      if (optional && /\bHTTP (?:403|404)\b/.test(r.stderr)) return undefined;
      throw new Failure('MQ_INCOMPLETE', `Cannot read ${args[0].split('?')[0]}; check access and refresh.`);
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
    requireData(result?.data && !result.errors?.length);
    return result.data;
  }
  private repository(selection: string, vars: Record<string, unknown> = {}, types = '') {
    const [owner, name] = this.repo.split('/');
    const data = this.query(`query($owner:String!,$name:String!${types}) {
      repository(owner:$owner,name:$name) { ${selection} } }`, { owner, name, ...vars });
    requireData(data.repository);
    return data.repository;
  }
  identity() {
    const data = this.query(`query($owner:String!,$name:String!) { viewer { login }
      repository(owner:$owner,name:$name) { nameWithOwner viewerPermission defaultBranchRef { name } } }`,
    { owner: this.repo.split('/')[0], name: this.repo.split('/')[1] });
    requireData(data.repository?.nameWithOwner?.toLowerCase() === this.repo && data.viewer?.login);
    return { actor: String(data.viewer.login), permission: String(data.repository.viewerPermission),
      defaultBase: data.repository.defaultBranchRef?.name as string };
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
  list(base: string, history: boolean, output: Pull[], verify = false, since?: number) {
    const names = (Object.keys(nested) as (keyof typeof nested)[]).filter(n => !history || n === 'timelineItems');
    const more = verify ? '' : `url createdAt author { login } ${history ? '' : `${current} body`} ${names.map(n => fields(n)).join(' ')}`;
    const seen = new Set<number>();
    const batches = history && since !== undefined ? [
      { states: 'states:[OPEN],', order: 'field:CREATED_AT,direction:ASC', cutoff: false, allow: ['OPEN'] },
      { states: 'states:[CLOSED,MERGED],', order: 'field:UPDATED_AT,direction:DESC', cutoff: true, allow: ['CLOSED', 'MERGED'] },
    ] : [{ states: history ? '' : 'states:[OPEN],', order: 'field:CREATED_AT,direction:ASC', cutoff: false, allow: history ? ['OPEN', 'CLOSED', 'MERGED'] : ['OPEN'] }];
    for (const batch of batches) {
      pages<Pull>(cursor => {
        const result = this.repository(`pullRequests(baseRefName:$base,${batch.states}
          orderBy:{${batch.order}},first:50,after:$cursor) { ${pageFields} nodes { ${pins} ${more} } }`,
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
  assignable(login: string): string | null {
    const wanted = login.toLowerCase();
    let match: string | null = null;
    pages<{ id: string; login: string }>(cursor => {
      const conn = this.repository(`assignableUsers(query:$q,first:100,after:$cursor) { ${pageFields} nodes { id login } }`,
        { q: login, cursor }, ',$q:String!,$cursor:String').assignableUsers;
      if (Array.isArray(conn?.nodes)) {
        const hit = conn.nodes.find((u: { id?: string; login?: string }) =>
          typeof u?.id === 'string' && u.id.length > 0 && typeof u?.login === 'string' && u.login.toLowerCase() === wanted);
        if (hit) { match = hit.id; return { ...conn, stop: true }; }
      }
      return conn;
    });
    return match;
  }
  gate(p: Pull) {
    const guarded: GhRunner = args => {
      const r = this.gh(args);
      const bucket = args[0] === 'pr' || (args[0] === 'api' && args[1] === 'graphql') ? 'graphql' : 'core';
      this.checkFailure(r, bucket);
      return r;
    };
    return runCiGate({ repo: this.repo, pr: String(p.number), expectHead: p.headRefOid, excludes: [],
      waitSeconds: 0, intervalSeconds: 0, registrationWaitSeconds: 0 }, guarded);
  }
  checks(p: Pull, oid = p.headRefOid) {
    const rows = pages<Check>(cursor => {
      const commit = this.repository(`object(expression:$oid) { ... on Commit { oid statusCheckRollup {
        contexts(first:100,after:$cursor) { ${pageFields} nodes {
          ... on CheckRun { id name status conclusion startedAt completedAt link:detailsUrl isRequired(pullRequestNumber:$pr) }
          ... on StatusContext { id name:context state link:targetUrl isRequired(pullRequestNumber:$pr) }
        } } } } }`, { oid, pr: p.number, cursor }, ',$oid:String!,$pr:Int!,$cursor:String').object;
      requireData(commit?.oid === oid);
      return commit.statusCheckRollup === null ? { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } } :
        commit.statusCheckRollup?.contexts;
    });
    requireData(rows.every(c => c.id && c.name && typeof c.isRequired === 'boolean') && new Set(rows.map(c => c.id)).size === rows.length);
    return rows;
  }
  lookup(pr: number): Pull {
    const p = this.repository(`pullRequest(number:$pr) { ${pins} ${current} ${fields('assignees')} }`, { pr }, ',$pr:Int!').pullRequest;
    requireData(p?.number === pr && p.assignees?.nodes?.length === p.assignees?.totalCount);
    return { ...p, assignees: p.assignees.nodes };
  }
  landed(p: Pull, target: Target) {
    if (p.state !== 'MERGED' || p.baseRefName !== target.base || !p.mergedAt || !sha(p.mergeCommit?.oid)) return false;
    const cmp = this.request([`repos/${this.repo}/compare/${p.mergeCommit.oid}...${target.pin}?per_page=1`], true);
    return Boolean(cmp?.merge_base_commit?.sha === p.mergeCommit.oid && ['ahead', 'identical'].includes(cmp.status));
  }
  queue(base: string) {
    return this.repository(`mergeQueue(branch:$base) { id configuration { maximumEntriesToBuild mergingStrategy }
      entries(first:2) { totalCount nodes { id position state pullRequest { number } } } }`,
    { base }, ',$base:String!').mergeQueue;
  }
}

export function isRateLimitedBody(stdout: string): boolean {
  let parsed: { data?: unknown; errors?: { type?: string; message?: string }[]; message?: string } | null = null;
  try { parsed = JSON.parse(stdout); } catch { return false; }
  if (Array.isArray(parsed?.errors)) {
    return parsed.errors.some(e => e?.type === 'RATE_LIMITED' || /\brate limit\b/i.test(String(e?.message ?? '')));
  }
  return !parsed?.data && typeof parsed?.message === 'string' && /\brate limit\b/i.test(parsed.message);
}
export const isRateLimitFailure = (stderr: string, stdout: string) =>
  /\b(?:HTTP 429|RATE_LIMITED|rate limit)\b/i.test(stderr) || isRateLimitedBody(stdout);
export const isAuthFailure = (stderr: string) =>
  /\bHTTP 401\b|\b(?:gh auth login|not logged into|bad credentials|requires authentication)\b/i.test(stderr);

export function graphArgs(query: string, variables: Record<string, unknown>) {
  return ['graphql', '-f', `query=${query}`, ...Object.entries(variables).flatMap(([k, v]) =>
    [typeof v === 'string' ? '-f' : '-F', `${k}=${v}`])];
}
