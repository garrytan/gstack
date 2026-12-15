#!/usr/bin/env -S bun --no-env-file --config=/dev/null
const fs = require('node:fs');
const dir = process.env.MQ_FIXTURE;
const state = JSON.parse(fs.readFileSync(`${dir}/state`));
const args = process.argv.slice(2);
const val = key => args.find(a => a.startsWith(key + '='))?.slice(key.length + 1);
const query = val('query') || '';
const prevCalls = fs.existsSync(`${dir}/calls`) ? fs.readFileSync(`${dir}/calls`, 'utf8') : '';
fs.appendFileSync(`${dir}/calls`, JSON.stringify(args) + '\n');
function out(value) { console.log(typeof value === 'string' ? value : JSON.stringify(value)); process.exit(0); }
function fail(message) { console.error(message); process.exit(1); }
function repo(repository) { out({ data: { viewer: { login: state.actor || 'keeper' }, repository } }); }
if (args[0] === '--version') {
  if (state.missing) fail('missing');
  out(`gh version ${state.old ? '2.49.0' : '2.50.0'}`);
}
if (state.auth) fail('HTTP 401');
const path = args[1];
if (path === 'rate_limit') out(args.includes('.resources.graphql.reset') ? '1893459600' : '1893456000');
if (args[0] === 'pr') {
  if (state.gateRateLimit) fail('HTTP 429');
  if (state.gateAuthFail) fail('HTTP 401');
  if (path === 'view') out(state.head || state.pin);
  out((state.queue && !state.queueNoChecks) || state.classicQueue || state.mixedCi || state.noRequiredChecks || state.forceGatePass
    ? [{ name: 'build', bucket: state.mixedCi ? 'fail' : 'pass' }] : []);
}
if (path.includes('/protection')) {
  if (state.classicOnlyAdmin) {
    out({ required_pull_request_reviews: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true },
      required_status_checks: { contexts: ['ci-classic'] } });
  }
  fail('HTTP 403');
}
if (path.includes('/rules/')) {
  if (state.unknown) fail('HTTP 403');
  if (state.classicOnlyAdmin || state.unprotectedQueue) out([]);
  if (state.nonPrRuleset) out([{ type: 'deletion' }]);
  out([{ type: 'pull_request', parameters: { required_approving_review_count: state.review || state.census ? 1 : 0,
    dismiss_stale_reviews_on_push: state.fresh === true } }, ...(state.queue || state.depthTwo ? [{ type: 'merge_queue' }] : [])]);
}
const activePin = state.baseMoveAfterFirst && fs.existsSync(`${dir}/p1`) ? '9'.repeat(40) : state.pin;
if (path.includes('/branches/')) out({ commit: { sha: activePin }, protected: state.unprotectedQueue ? false : true });
if (path.includes('/compare/')) {
  if (state.compare404) fail('HTTP 404');
  out({ status: 'identical', merge_base_commit: { sha: state.pin } });
}
if (path.includes('/check-runs')) out({ total_count: 0, check_runs: [] });
if (path.includes('/status')) out({ total_count: 0, statuses: [] });
if (path.includes('/actions/runs')) out({ total_count: 0, workflow_runs: [] });
if (path.includes('/contents/')) fail('HTTP 404');
if (path !== 'graphql') fail('unexpected read');
if (query.includes('viewer { login')) repo({ nameWithOwner: state.repoName || 'example/app', viewerPermission: state.permission || 'WRITE', defaultBranchRef: { name: 'main' } });
if (query.includes('ref(qualifiedName')) repo({ ref: { target: { oid: activePin },
  refUpdateRule: state.nullUpdateRule ? { requiredApprovingReviewCount: null, requiredStatusCheckContexts: null, requiresCodeOwnerReviews: false, viewerCanPush: true } :
    state.noUpdateRule ? null : { requiredApprovingReviewCount: 0, requiredStatusCheckContexts: [], requiresCodeOwnerReviews: false, viewerCanPush: true } } });
function page(nodes, limit = 50, offset = 0) {
  const end = offset + limit;
  return { nodes: nodes.slice(offset, end), totalCount: nodes.length,
    pageInfo: { hasNextPage: end < nodes.length, endCursor: state.loop ? '1' : String(end) } };
}
if (query.includes('assignableUsers(')) {
  const allowed = state.assignable ?? ['alice', 'bob'];
  const q = (val('q') || '').toLowerCase();
  const offset = +val('cursor') || 0;
  const matched = allowed.filter(u => u.toLowerCase().includes(q)).map(u => ({ id: u, login: u }));
  repo({ assignableUsers: page(matched, 100, offset) });
}
if (query.includes('user(login')) {
  if (state.unknownUser) out({ data: { user: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a User' }] });
  out({ data: { user: { id: val('login') } } });
}
if (query.startsWith('mutation')) {
  const id = val('id');
  fs.appendFileSync(`${dir}/writes`, `${id}\n`);
  if (state.rateLimitMutation) fail('HTTP 429 rate limit exceeded');
  if (state.rejectMutation) {
    out({ data: null, errors: [{ type: 'UNPROCESSABLE', message: 'Expected head mismatch' }] });
  }
  if (query.includes('addAssigneesToAssignable') && state.assignable && !state.assignable.includes(val('user'))) {
    out({ data: null, errors: [{ type: 'UNPROCESSABLE', message: 'Not assignable' }] });
  }
  if (!state.unknownWrite) fs.writeFileSync(`${dir}/${id}`, val('user') || 'queued');
  if (state.timeout) fail('timed out');
  out({ data: {} });
}
const G1 = '1'.repeat(40), G2 = '2'.repeat(40), T1 = '3'.repeat(40), T2 = '4'.repeat(40);
function pull(n) {
  const applied = fs.existsSync(`${dir}/p${n}`) ? fs.readFileSync(`${dir}/p${n}`, 'utf8') : '';
  const labels = state.nested && n === 1 ? Array.from({ length: 11 }, (_, i) => ({ id: `l${i}`, name: i === 10 ? 'hold' : `tag${i}` })) : [];
  const dirty = state.census && [55, 56].includes(n);
  const old = state.review || (state.census && n === 63);
  const queue = applied === 'queued' || !!(state.depthTwo && n <= 2);
  const oldClosed = state.oldClosed && n === 2;
  const headOid = state.heads?.[n] ?? (state.depthTwo ? String(n + 5).repeat(40) : (state.head || state.pin));
  const mqState = state.queueDriftAfterFirst && n === 1 && applied === 'queued' ? 'UNMERGEABLE' : (state.depthTwo ? 'MERGEABLE' : 'QUEUED');
  const mqEntry = state.depthTwo && n <= 2 ? {
    id: `entry${n}`, position: n, state: 'MERGEABLE',
    baseCommit: { oid: n === 1 ? state.pin : G1 },
    headCommit: { oid: n === 1 ? G1 : G2, tree: { oid: n === 1 ? T1 : T2 },
      parents: { totalCount: 2, nodes: [{ oid: n === 1 ? state.pin : G1 }, { oid: headOid }] } },
  } : queue ? { id: `entry${n}`, position: n, state: mqState } : null;
  return { id: `p${n}`, number: n, url: `https://github.com/example/app/pull/${n}`, headRefOid: headOid,
    headRepository: { nameWithOwner: 'example/app' }, headRefName: `work${n}`, baseRefName: state.stack && n > 1 ? `work${n - 1}` : 'main',
    createdAt: oldClosed ? '2020-01-01T00:00:00Z' : '2024-01-01T00:00:00Z',
    updatedAt: oldClosed ? '2020-01-02T00:00:00Z' : (state.otherPrChurn && n === 2 ? new Date().toISOString() : '2025-04-02T00:00:00Z'),
    author: { login: `dev${n}` }, body: state.bodies?.[n] ?? (state.body || ''), isCrossRepository: false,
    mergeable: dirty ? 'CONFLICTING' : 'MERGEABLE', mergeStateStatus: dirty ? 'DIRTY' : 'CLEAN',
    reviewDecision: old || state.census ? 'APPROVED' : null, isDraft: !!(state.census && n <= 54 || state.draft || state.many && n < 207),
    autoMergeRequest: null, viewerCanAssign: true, isInMergeQueue: queue, isMergeQueueEnabled: !!(state.queue || state.classicQueue || state.unprotectedQueue || state.depthTwo),
    mergeQueueEntry: mqEntry, stackEntry: null,
    state: oldClosed ? 'CLOSED' : state.merged ? 'MERGED' : 'OPEN',
    mergedAt: !oldClosed && state.merged ? '2025-04-02T00:00:00Z' : null,
    mergeCommit: !oldClosed && state.merged ? { oid: state.pin } : null,
    labels: query.includes('labels(first:100') ? page(labels, 100, 10) : page(labels, 10),
    assignees: page(applied && !queue ? [{ id: applied, login: applied }] : []), reviewRequests: page([]),
    latestOpinionatedReviews: page(old || state.census ? [{ id: 'r', state: 'APPROVED', commit: { oid: old ? 'a'.repeat(40) : state.pin } }] : []),
    timelineItems: (() => {
      const items = state.timelineMany && n === 1
        ? Array.from({ length: 12 }, (_, i) => ({ __typename: 'LabeledEvent', id: `t${i}`, createdAt: '2025-04-01T00:00:00Z', label: { name: i === 11 ? 'ready' : `t${i}` } }))
        : (oldClosed ? [{ __typename: 'ClosedEvent', id: 'c1', createdAt: '2020-01-02T00:00:00Z' }] : []);
      const isFollowUp = query.includes('timelineItems(') && query.includes('first:100,after:$cursor');
      const offset = isFollowUp ? (+val('cursor') || 10) : 0;
      const tl = page(items, isFollowUp ? 100 : 10, offset);
      if (query.includes('timelineItems(')) {
        tl.totalCount = query.includes('totalCount: filteredCount')
          ? Math.max(0, items.length - offset)
          : items.length + 7;
      }
      return tl;
    })() };
}
if (query.includes('mergeQueue(branch:')) {
  const nodes = state.queueNonEmpty
    ? [{ id: 'existing', position: 1, state: 'QUEUED', pullRequest: { number: 99 } }]
    : [1, 2].map(pull).filter(p => p.mergeQueueEntry).map(p => ({ ...p.mergeQueueEntry, pullRequest: { number: p.number } }));
  repo({ mergeQueue: { id: 'queue', configuration: { maximumEntriesToBuild: 2, mergingStrategy: state.queueNotAllGreen ? 'HEADGREEN' : 'ALLGREEN' }, entries: page(nodes) } });
}
if (query.includes('pullRequests(')) {
  const offset = +val('cursor') || 0;
  if (state.rate && offset) fail('HTTP 429');
  const prCallNum = prevCalls.split('\n').filter(l => l.includes('pullRequests(')).length + 1;
  const totalN = (state.driftFromCall && prCallNum >= state.driftFromCall) ? (state.n ?? 1) + 1 : (state.n ?? 1);
  const openOnly = query.includes('states:[OPEN]');
  const closedMerged = query.includes('states:[CLOSED,MERGED]');
  let all = Array.from({ length: totalN }, (_, i) => pull(i + 1))
    .filter(p => (!openOnly || p.state === 'OPEN') && (!closedMerged || p.state !== 'OPEN') && (val('base') === 'null' || p.baseRefName === val('base')));
  if (query.includes('field:UPDATED_AT,direction:DESC')) all = all.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  if (state.drift && val('base') === 'null') all.pop();
  const result = page(all, 50, offset);
  if (state.short) result.totalCount++;
  repo({ pullRequests: result });
}
if (query.includes('... on Blob')) repo({ object: null });
if (query.includes('pullRequest(')) repo({ pullRequest: pull(+val('pr')) });
if (query.includes('statusCheckRollup')) {
  const pending = state.census && +val('pr') < 63;
  const checks = state.statusExpected ? [
    { id: 'st1', isRequired: true, name: 'deploy-gate', state: 'EXPECTED', link: 'https://ci/st1' },
  ] : state.mixedCi ? [
    { id: 'lint', isRequired: true, name: 'lint', status: 'IN_PROGRESS', conclusion: null, link: 'https://ci/lint' },
    { id: 'tests', isRequired: true, name: 'tests', status: 'COMPLETED', conclusion: 'FAILURE', link: 'https://ci/tests' },
  ] : state.noRequiredChecks ? [
    { id: 'opt', isRequired: false, name: 'opt', status: 'COMPLETED', conclusion: 'SUCCESS',
      ...(state.otherPrChurn && +val('pr') === 2 ? { completedAt: new Date().toISOString() } : {}) },
  ] : (((state.queue && !state.queueNoChecks) || state.classicQueue || state.depthTwo || pending || state.many) ? [{ id: 'build', isRequired: true, name: 'build',
    status: pending ? 'IN_PROGRESS' : 'COMPLETED', conclusion: state.many ? 'FAILURE' : 'SUCCESS' }] : []);
  repo({ object: { oid: val('oid'), statusCheckRollup: { contexts: page(checks) } } });
}
fail('unknown query');
