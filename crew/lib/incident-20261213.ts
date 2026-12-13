import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { BIN_DIR, runScriptSync } from '../../lib/script-invocation';
import { COVERAGE_TAGS } from '../../lib/gate-diff/tags';
import { headCheckRows } from '../../lib/ci-head-checks';
import { bucketClass } from '../../lib/ci-gate';
import { latestRunPerName, replacedCancels } from '../../lib/ship-queue';
import { classifyScopePaths } from '../../lib/diff-scope';
import { collectCommit } from '../../lib/review-collect';
import { targetedClasses, type TargetedClass } from '../../lib/review-targeted';
import { bindShippedReceipt } from '../../lib/ship-receipt-depth';
import { parseNote, repoIdentity } from './ship-queue-train-record';
import { benchmarkGate, benchmarkStatus, readRecords } from './release-benchmark';
import {
  BACKSTOP_CHECK, CUT_WORKFLOW, INCIDENT_EXPIRY, NOTES_LOCAL, REQUIRED_CHECK, cutExclusions, cutRelease, describePlan, gateVerdict,
  gitIn, incidentMismatch, planRelease, readTrainNotes, runGh, type Gh, type Git,
} from '../scripts/release-cut';

const reason = 'workflow-recovery';
const expiry = new Date(INCIDENT_EXPIRY).toISOString();
const planDigest = '4b25f166e702ebf05ecd06e66cfffe2fbd30b9eef25f32471b79a2fa8ab79059';
const sha = /^[a-f0-9]{40}$/;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const canonical = (value: unknown) => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);

type Pull = { pr: number; head: string; merge: string; exclusion?: { comment: number; digest: string; classes: TargetedClass[] } };
export interface Candidate {
  policy: Pull; fixes: Pull[]; stamp: Pull; tree: string; tag: string; issuer: number; ownerDecision?: string;
}
const candidate: Candidate | null = {
  policy: {
    pr: 5375,
    head: '8726062c51e8dff812387e3fd571c8dc808174fe',
    merge: '942eec113e253d8351eb894fc3f93508bb9811b7',
    exclusion: {
      comment: 7680256744,
      digest: '145843f3074b7d6fa54c648a06a1c64ca5abd7496d4ae3679b2d101452c4ee05',
      classes: [],
    },
  },
  fixes: [{
    pr: 5376,
    head: 'f3b3238fde0de2a04d82c63fa83d2d7ec8ca9884',
    merge: '80e5e83843ba60d6c93741c0217d59d25098689a',
    exclusion: {
      comment: 7680257779,
      digest: '6ef141a7ab931b03164c4b0357c8c5a87a60fb7a635cf98e6bc9702f914348ff',
      classes: ['money'],
    },
  }],
  stamp: {
    pr: 5379,
    head: 'f553733aa9ee0b8ba36fa10dbc4696eb1ac4b62a',
    merge: 'a3f7389b675ded2cd8de088c7cf67f5f03cdb193',
  },
  tree: '70c104367fe44a40d30e7d42840a582beb5ace9d',
  tag: 'v1.111.2.0',
  issuer: 230910855,
  ownerDecision: '0b41acf92297e72fbe90729318d49989881e5aeec1b6c709b00c27fa29ef8f96',
};
interface Context {
  repo: string; root: string; git: Git; gh: Gh; now: () => number;
  baseline: string; previous: string; published: string; trace: string;
}
const required = new Map([
  [REQUIRED_CHECK, 'free-tests'], ['windows-smoke', 'windows-smoke'], ['Check VERSION is not stale vs queue', 'version-gate'],
  ['quality', 'quality-gate'], ['check-freshness', 'skill-docs'], ['actionlint', 'actionlint'], ['Plain title', 'plain-title'],
]);
type Code = 'INVALID' | 'HELD' | 'PARTIAL';
class Refusal extends Error {
  constructor(readonly expected: string, readonly actual: string, readonly code: Code = 'HELD') { super(expected); }
}
function need(ok: unknown, expected: string, actual = 'missing-or-invalid', code: Code = 'HELD'): asserts ok {
  if (!ok) throw new Refusal(expected, actual, code);
}

function read(git: Git, ...args: string[]) {
  const r = git(args);
  need(r.ok, 'git-' + args[0]);
  return r.out;
}

function api<T>(c: Context, path: string, pages = false): T {
  const r = c.gh(['api', ...(pages ? ['--paginate', '--slurp'] : []), `repos/${c.repo}/${path}`]);
  need(r.status === 0, 'GitHub-evidence', 'unreadable');
  return JSON.parse(r.stdout);
}

function list<T>(c: Context, path: string, key: string): T[] {
  const pages = api<Array<{ total_count: number } & Record<string, T[]>>>(c, path + (path.includes('?') ? '&' : '?') + 'per_page=100', true);
  const items = pages.flatMap(p => p[key]!);
  need(pages.length && pages.every(p => Array.isArray(p[key]) && p.total_count === items.length), key, 'incomplete');
  return items;
}

interface Run {
  id: number; head_sha: string; head_branch: string; event: string; path: string; status: string; conclusion: string;
  run_attempt: number; check_suite_id: number; workflow_id: number; display_title: string; updated_at: string;
}
interface Check {
  id: number; head_sha: string; name: string; status: string; conclusion: string;
  app: { slug: string; id: number }; check_suite: { id: number }; completed_at: string;
}
const success = (r: Run | Check, head: string) => positive(r.id) && r.head_sha === head && r.status === 'completed' && r.conclusion === 'success';

function currentChecks(c: Context, head: string, runs: Run[], checks: Check[]) {
  const latest = latestRunPerName(checks);
  const cancelled = replacedCancels(checks);
  const jobs = new Map<number, Check[]>();
  const verified = (run: Run, check: Check) => {
    if (!success(run, head) || !positive(run.run_attempt) || !success(check, head) || run.check_suite_id !== check.check_suite.id) return false;
    if (!jobs.has(run.id)) jobs.set(run.id, list<Check>(c, `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, 'jobs'));
    return jobs.get(run.id)!.some(j => j.id === check.id && j.name === check.name && success(j, head));
  };
  for (const r of runs) {
    need(r.head_sha === head && r.status === 'completed' && positive(r.run_attempt), 'completed-workflows', 'pending-or-stale');
    if (success(r, head)) continue;
    const next = runs.filter(n => n.id > r.id && positive(r.workflow_id) && n.workflow_id === r.workflow_id &&
      n.path === r.path && n.event === r.event).sort((a, b) => b.id - a.id)[0];
    need(next && success(next, head), 'successful-replacement', 'unreplaced-workflow');
    const prior = checks.filter(j => j.check_suite.id === r.check_suite_id);
    if (!prior.length) {
      const name = [...required].find(([, file]) => r.path === `.github/workflows/${file}.yml`)?.[0];
      need(name && latest.some(j => j.name === name && verified(next, j)), 'replacement-job', 'jobless-workflow');
    }
    for (const old of prior) {
      need(positive(old.app.id) && latest.some(j => j.name === old.name && j.app.id === old.app.id && verified(next, j)), 'replacement-job', 'different-or-missing');
    }
  }
  for (const j of checks) {
    need(j.head_sha === head && j.status === 'completed', 'completed-checks');
    if (['success', 'neutral', 'skipped'].includes(j.conclusion)) continue;
    need(!latest.includes(j) && (j.conclusion !== 'cancelled' || cancelled.has(j)) &&
      runs.some(r => r.check_suite_id === j.check_suite.id && r.conclusion !== 'success'), 'verified-replacement', 'unmatched-check');
  }
  return { latest, verified };
}

export function incidentChecks(c: Context, head: string, main = false) {
  if (!main) {
    const ci = headCheckRows(c.gh, c.repo, head);
    need('rows' in ci && ci.rows.every(r => bucketClass(r.bucket) === 'pass'), 'green-PR-CI', 'pending-red-or-unreadable');
  }
  const workflows = list<Run>(c, `actions/runs?head_sha=${head}`, 'workflow_runs');
  const aside = main ? cutExclusions(c.gh, c.repo, workflows) : undefined;
  const runs = workflows.filter(r => !aside?.workflowRunIds.has(r.id));
  const checks = list<Check>(c, `commits/${head}/check-runs`, 'check_runs').filter(j => !aside?.checkRunIds.has(j.id));
  const statuses = list<{ id: number; state: string; context: string }>(c, `commits/${head}/status`, 'statuses');
  need(statuses.every(s => positive(s.id) && s.state === 'success'), 'green-statuses');
  const { latest, verified } = currentChecks(c, head, runs, checks);
  const names = main ? [REQUIRED_CHECK, BACKSTOP_CHECK] : [...required.keys()];
  const proof = names.map(name => {
    const matches = latest.filter(check => check.name === name);
    const check = matches[0];
    need(matches.length === 1 && check && success(check, head) && check.app.slug === 'github-actions', name.replaceAll(' ', '-'), 'not-one-current-success');
    if (name === BACKSTOP_CHECK) return { name, check: check.id };
    const sources = runs.filter(r => r.path === `.github/workflows/${required.get(name)}.yml`);
    const run = sources.find(r => r.check_suite_id === check.check_suite.id);
    need(run && success(run, head) && positive(run.run_attempt) && !sources.some(r => r.id > run.id), 'current-workflow', 'superseded-or-incomplete');
    need(verified(run, check), 'current-job', 'stale-or-missing');
    return { name, check: check.id, run: run.id, attempt: run.run_attempt };
  });
  const all = hash(canonical({
    statuses: statuses.map(s => [s.id, s.context]).sort(),
    runs: runs.map(r => [r.id, r.run_attempt, r.path, r.conclusion]).sort(),
    checks: checks.map(j => [j.id, j.name, j.conclusion]).sort(),
  }));
  return { proof, all };
}

function noteLine(c: Context, name: string, key: string) {
  const text = `gstack-trains:${name.replace(':', `:${key}:`)}`;
  const target = createHash('sha1').update(`blob ${text.length}\0${text}`).digest('hex');
  return read(c.git, 'notes', '--ref=' + NOTES_LOCAL, 'list').split('\n').find(l => l.endsWith(' ' + target));
}

function note(c: Context, name: string) {
  const key = repoIdentity(c.root).key;
  const line = noteLine(c, name, key);
  need(line, name.split(':')[0] + '-note');
  const r = parseNote(read(c.git, 'cat-file', 'blob', line.split(' ')[0]!));
  need(r && 'repo_key' in r && r.repo_key === key, 'repository-note');
  return r;
}

interface Metadata {
  merged: boolean; number: number; merge_commit_sha: string; merged_at: string; body: string;
  base: { ref: string; repo: { full_name: string } }; head: { ref: string; sha: string; repo: { full_name: string } };
}
interface ChecksRecord {
  kind: string; repo: string; pr: number; head: string; tree: string; parent: string; merge: string; mergedTree: string;
  ownerDecision: string; ci: string; plan: string; gateTagged: number;
  pregate: { verdict: string; digest: string; uncleared: number };
  docs: { status: string; digest: string };
  targeted: { classes: TargetedClass[]; status: string; digest?: string };
  findings: { open: number; digest: string };
}
const digestOf = (s: string) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);

export function incidentGateCount(root: string, parent: string, head: string, mergeBase: string | null, scanner = join(BIN_DIR, 'gstack-gate-diff')) {
  need(mergeBase && sha.test(mergeBase) && sha.test(parent) && sha.test(head), 'known-gate-range');
  const scan = runScriptSync(scanner, [parent, '--head', head, '--format', 'summary'], {
    cwd: root, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
  });
  need(scan.status === 0 && !scan.error && !scan.stderr.includes('gstack-gate-diff: unsupported'), 'complete-gate-scan', 'unavailable');
  const [line, ...rows] = scan.stdout.trimEnd().split('\n');
  const m = /^GATE_SUMMARY: listed=(\d+) eligible=(\d+) inspected=(\d+) unread=0 tagged=\{([^}]*)\} unmatched=\d+ coverage=(\S+) languages_unlisted=none candidate=(\S+) artifact=.+$/.exec(line!);
  need(m && Number(m[1]) >= Number(m[2]) && m[2] === m[3] && m[5] === COVERAGE_TAGS.join(',') &&
    m[6] === `${mergeBase.slice(0, 12)}..${head.slice(0, 12)}`, 'complete-gate-scan', 'unknown-or-unread');
  const counts = new Map<string, number>();
  for (const row of rows) {
    const { tags } = JSON.parse(row);
    need(Array.isArray(tags) && tags.length, 'known-gate-tags');
    for (const tag of tags) {
      need(typeof tag === 'string' && COVERAGE_TAGS.some(t => tag === t || tag === t + '?'), 'known-gate-tags');
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  need([...counts].map(([tag, n]) => `${tag}:${n}`).sort().join(',') === m[4]!.split(',').sort().join(','), 'complete-gate-tags');
  return [...counts.values()].reduce((n, v) => n + v, 0);
}

function exclusionProof(c: Context, pin: Candidate, p: Pull, m: Metadata, parent: string, tree: string, mergedTree: string, ci: string) {
  const x = p.exclusion!;
  need(p !== pin.stamp && positive(pin.issuer) && positive(x.comment) && digestOf(x.digest) && !m.body.includes('```gstack-ship-receipt') &&
    !noteLine(c, `ready:${p.pr}:${p.head}`, repoIdentity(c.root).key), 'distinct-owner-exclusion');
  const pages = api<Comment[][]>(c, `issues/${p.pr}/comments?per_page=100`, true);
  const records = pages.flat().filter(r => r.user.id === pin.issuer && r.user.type === 'Bot' && r.body.startsWith('Incident-20261213 checks'));
  const comment = records[0];
  need(records.length === 1 && comment && comment.id === x.comment && comment.created_at === comment.updated_at &&
    Date.parse(m.merged_at) <= Date.parse(comment.created_at) && Date.parse(comment.created_at) <= c.now() &&
    comment.body.startsWith('Incident-20261213 checks\n') && hash(comment.body) === x.digest, 'one-unedited-checks-record', 'missing-stale-or-conflicting');
  const r = JSON.parse(comment.body.slice(comment.body.indexOf('\n') + 1)) as ChecksRecord;
  need(r.kind === 'owner-excluded-review-panel-only' && digestOf(r.ownerDecision) && r.ownerDecision === pin.ownerDecision &&
    r.ownerDecision !== planDigest && r.repo === c.repo &&
    r.pr === p.pr && r.head === p.head && r.tree === tree && r.merge === p.merge && r.parent === parent &&
    r.mergedTree === mergedTree && read(c.git, 'merge-tree', '--write-tree', parent, p.head) === mergedTree, 'bound-landing');
  need(r.ci === ci && r.pregate.uncleared === 0 && ['pass', 'requires-remote cleared'].includes(r.pregate.verdict) &&
    digestOf(r.pregate.digest), 'exact-CI-and-pregate');
  need(['current', 'updated'].includes(r.docs.status) && digestOf(r.docs.digest) && r.findings.open === 0 &&
    digestOf(r.findings.digest), 'completed-docs-and-no-open-blockers');
  need(digestOf(r.plan) && Number.isSafeInteger(r.gateTagged) && r.gateTagged >= 0, 'final-targeted-plan');
  const diff = collectCommit(c.root, parent, p.head);
  const gateTagged = incidentGateCount(c.root, parent, p.head, diff.mergeBase);
  need(gateTagged === r.gateTagged, 'matching-gate-scan', 'count-mismatch');
  const scope = classifyScopePaths(diff.paths);
  const t = targetedClasses({ ...diff, scope: { SCOPE_AUTH: String(scope.flags.auth) }, gateTagged });
  need(!t.errors.length && canonical(t.classes) === canonical(x.classes) && canonical(t.classes) === canonical(r.targeted.classes) &&
    (t.classes.length ? r.targeted.status === 'done' && digestOf(r.targeted.digest!) : r.targeted.status === 'not-required'), 'required-targeted-proof');
  return { comment: x.comment, digest: x.digest };
}

function pullProof(c: Context, pin: Candidate, p: Pull, span: string[]) {
  const { pr, head, merge } = p;
  need(positive(pr) && sha.test(head) && span.includes(merge), 'pinned-merge-in-span');
  const m = api<Metadata>(c, `pulls/${pr}`);
  need(m.merged && m.number === pr && m.base.ref === 'main' && m.base.repo.full_name === c.repo && m.head.repo.full_name === c.repo &&
    m.merge_commit_sha === merge && m.head.sha === head, 'merged-PR-' + pr, 'mismatch');
  if (!c.git(['cat-file', '-e', head + '^{commit}']).ok) {
    read(c.git, 'fetch', '-q', '--no-tags', 'origin', `refs/pull/${pr}/head`);
    need(read(c.git, 'rev-parse', 'FETCH_HEAD') === head, 'pinned-PR-head-' + pr);
  }
  const landed = note(c, `land:${pr}:${head}`);
  const parent = read(c.git, 'rev-parse', merge + '^1');
  need(landed.kind === 'land' && landed.pr === String(pr) && landed.pin === head && landed.merge_sha === merge &&
    landed.tree === read(c.git, 'rev-parse', merge + '^{tree}') && landed.base_sha === parent, 'pinned-land-' + pr);
  const checks = incidentChecks(c, head);
  const tree = read(c.git, 'rev-parse', head + '^{tree}');
  if (p === pin.stamp) {
    need(!p.exclusion && m.head.ref === 'release/' + pin.tag.slice(1) && tree === pin.tree && landed.tree === tree &&
      read(c.git, 'rev-parse', head + '^1') === parent, 'validated-release-stamp');
    return { pr, checks, land: hash(canonical(landed)) };
  }
  if (p === pin.policy) {
    need(read(c.git, 'show', pin.stamp.merge + ':' + CUT_WORKFLOW).includes('incident_20261213:') &&
      c.git(['diff', '--quiet', merge, pin.stamp.merge, '--', CUT_WORKFLOW, 'crew/scripts/release-cut.ts', 'crew/lib/incident-20261213.ts']).ok, 'landed-timing-policy');
  }
  if (p.exclusion) {
    const exclusion = exclusionProof(c, pin, p, m, parent, tree, landed.tree, checks.all);
    return { pr, checks, land: hash(canonical(landed)), exclusion };
  }
  const ready = note(c, `ready:${pr}:${head}`);
  need(ready.kind === 'ready' && !ready.base_red && ready.pr === String(pr) && ready.head === head, 'unconditional-ready-' + pr);
  const bound = bindShippedReceipt(c.root, parent, m.body, String(pr), [head], true);
  need(bound.ok && bound.receipt.head_tree === tree && bound.receipt.review_depth &&
    (p !== pin.policy || bound.receipt.review_depth.depth === 'full'), 'review-and-receipt-' + pr);
  const pregate = bound.receipt.pregate ?? '';
  const cleared = pregate.startsWith('requires-remote cleared ') && bound.receipt.requires_remote?.length;
  need((pregate.startsWith('pass ') || cleared) && pregate.includes(` @${tree.slice(0, 12)} (`) &&
    pregate.endsWith(`current for ${head.slice(0, 12)})`), 'pregate-' + pr);
  return { pr, checks, land: hash(canonical(landed)), ready: hash(canonical(ready)), receipt: hash(canonical(bound.receipt)) };
}

export function incidentSpan(c: Context, pin: Candidate) {
  const ref = pin.stamp.merge;
  const pulls = [pin.policy, ...pin.fixes, pin.stamp];
  need(pin.fixes.length >= 1 && pin.fixes.length <= 3 && new Set(pulls.map(p => p.pr)).size === pulls.length &&
    new Set(pulls.map(p => p.merge)).size === pulls.length, 'policy-plus-verified-fix-and-stamp');
  const span = read(c.git, 'rev-list', '--first-parent', '--reverse', `${c.baseline}..${ref}`).split('\n');
  need(span.at(-1) === ref && read(c.git, 'rev-parse', span[0] + '^1') === c.baseline &&
    pulls.every(p => span.includes(p.merge)), 'first-parent-incident-merges');
  const start = Math.max(span.indexOf(pin.policy.merge), Math.min(...pin.fixes.map(p => span.indexOf(p.merge))));
  need(read(c.git, 'rev-list', '--first-parent', `${span[start]}..${ref}`, '--', 'VERSION') === ref, 'first-eligible-stamp');
  return span;
}

function prove(c: Context, pin: Candidate, verifyPull = pullProof) {
  const ref = pin.stamp.merge;
  const span = incidentSpan(c, pin);
  const policy = JSON.parse(read(c.git, 'show', ref + '^1:.gstack/ship-policy.json'));
  need(canonical(policy.changelog_fragments.required_checks) === canonical([...required.keys()]), 'stamp-check-policy');
  const pulls = [pin.policy, ...pin.fixes, pin.stamp].map(p => verifyPull(c, pin, p, span));
  const checks = incidentChecks(c, ref, true);
  const gate = note(c, `release:${ref}`);
  need(gate.kind === 'release' && gate.sha === ref && gate.branch === 'main' && gate.tree === pin.tree && gate.stable === c.baseline &&
    gate.verdict === 'GREEN' && gate.red_cases.length === 0 && gate.run && positive(gate.run.id) && gate.nonce, 'green-release-note');
  const paid = api<Run>(c, `actions/runs/${gate.run.id}`);
  need(paid.id === gate.run.id && success(paid, ref) && positive(paid.run_attempt) && paid.path === '.github/workflows/evals.yml' &&
    paid.event === 'workflow_dispatch' && paid.head_branch === 'main' && paid.display_title === `E2E Evals [eval-bg ${gate.nonce}]` &&
    Date.parse(paid.updated_at) <= Date.parse(gate.updated_at), 'matching-paid-run');
  const bench = benchmarkStatus({ read: readRecords(c.gh), git: c.git, candidate: ref, stable: c.baseline, now: c.now() });
  const decision = benchmarkGate(bench, { trigger: 'hand', important: [], exception: null, waiver: null });
  need(bench.state === 'clear' && decision.action === 'pass', 'clear-benchmark', bench.state);
  return { span: read(c.git, 'rev-list', '--topo-order', `${c.baseline}..${ref}`).split('\n'), pulls, checks,
    paid: paid.id, attempt: paid.run_attempt, gate: hash(canonical(gate)), benchmark: hash(canonical(bench.record)) };
}

function beforeExpiry(c: Context) {
  const now = c.now();
  need(now >= Date.parse(c.published) && now < INCIDENT_EXPIRY, 'before-' + expiry, 'outside-window');
}

export function previewIncident(c: Context, pin: Candidate, verifyPull = pullProof) {
  const ref = pin.stamp.merge;
  need(sha.test(ref) && sha.test(pin.tree) && /^v\d+(\.\d+){2,3}$/.test(pin.tag), 'validated-stamp');
  const mismatch = incidentMismatch(c.git, c.gh, c.repo, c.baseline, pin.tag, null);
  if (mismatch) throw new Refusal('unused-tag-and-release-at-baseline', mismatch, 'PARTIAL');
  beforeExpiry(c);
  const planned = planRelease({ ...c, ref });
  need(!planned.ok && planned.code === 'REFUSED_FLOOR' && planned.plan, 'REFUSED_FLOOR', planned.ok ? 'not-refused' : planned.code);
  const p = planned.plan;
  const published = api<{ published_at: string; draft: boolean; tag_name: string }>(c, `releases/tags/${c.previous}`);
  need(p.prevStable === c.baseline && p.prevTag === c.previous && p.tag === pin.tag && p.tagExists === 'no' &&
    p.sha === ref && p.via === BACKSTOP_CHECK && !p.exception && p.floor.verdict === 'refused' &&
    published.draft === false && published.tag_name === c.previous && published.published_at === c.published &&
    read(c.git, 'rev-parse', ref + '^{tree}') === pin.tree, 'dated-published-baseline-and-pinned-stamp');
  const evidence = prove(c, pin, verifyPull);
  const digest = hash(canonical({ incident: '20261213', reason, expiry, planDigest, baseline: c.baseline, published: c.published,
    pin, evidence, notes: p.notes }));
  beforeExpiry(c);
  return { p, digest, evidence, marker: `INCIDENT_PREVIEW_OK ${digest} ref=${ref} writes=0` };
}

type Preview = ReturnType<typeof previewIncident>;
interface Comment { id: number; body: string; user: { id: number; type: string }; created_at: string; updated_at: string }
export function publicationRecord(c: Context, pin: Candidate, preview: Preview) {
  need(positive(pin.issuer), 'designated-publisher');
  const pages = api<Comment[][]>(c, `issues/${pin.stamp.pr}/comments?per_page=100`, true);
  const comments = pages.flat().filter(r => r.user.id === pin.issuer && r.user.type === 'Bot');
  const latest = comments.at(-1);
  need(latest && positive(latest.id) && latest.created_at === latest.updated_at, 'latest-unedited-publication-receipt');
  const match = /^Incident-20261213 publish (v[\d.]+) ([a-f0-9]{40}) preview=(\d+)\.(\d+) digest=([a-f0-9]{64}) receipt=([a-f0-9]{64})$/.exec(latest.body);
  need(match && match[1] === pin.tag && match[2] === pin.stamp.merge && match[5] === preview.digest &&
    match[6] !== planDigest && match[6] !== pin.ownerDecision && match[6] !== preview.digest, 'separate-version-consent', 'stale-or-withdrawn');
  const run = api<Run>(c, `actions/runs/${match[3]}`);
  need(String(run.id) === match[3] && String(run.run_attempt) === match[4] && run.path === CUT_WORKFLOW &&
    run.event === 'workflow_dispatch' && run.head_branch === 'main' && success(run, read(c.git, 'rev-parse', 'HEAD')) &&
    Date.parse(run.updated_at) <= Date.parse(latest.created_at) && Date.parse(latest.created_at) <= c.now(), 'successful-preview-run');
  const jobs = list<Check>(c, `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, 'jobs');
  const job = jobs.find(j => j.name === 'Cut the release' && success(j, run.head_sha));
  need(job, 'preview-job');
  const logs = c.gh(['api', '--allow-escape-sequences', `repos/${c.repo}/actions/jobs/${job.id}/logs`]);
  need(logs.status === 0 && logs.stdout.split(/\r?\n/).some(l => l.replace(/^\S+Z /, '') === preview.marker), 'positive-preview-marker');
  return `Incident-20261213: ${reason} plan=${planDigest} preview=${run.id}.${run.run_attempt} digest=${preview.digest} receipt=${match[6]} comment=${latest.id} paid=${preview.evidence.paid} cut=${c.trace} notes=${hash(preview.p.notes)}`;
}

export function incidentCommand(args: string[], c: Context, pin: Candidate | null, emit: (s: string) => void, error: (s: string) => void) {
  let effects = 'none';
  try {
    const [selector, value, flag, ref, live] = args;
    need(selector === '--incident-20261213' && value === reason && flag === '--ref' && ref && sha.test(ref) &&
      (args.length === 4 || (args.length === 5 && live === '--publish-20261213')), 'one-selector-and-full-ref', 'invalid-or-mixed', 'INVALID');
    need(pin, 'validated-stamp-pin', 'unavailable');
    need(ref === pin.stamp.merge, 'exact-stamp-ref', 'mismatch', 'INVALID');
    const preview = previewIncident(c, pin);
    const { p, digest, evidence } = preview;
    emit([`REFUSED_FLOOR: ${p.floor.message}`, ...describePlan(p, !live, c.repo), `CHECKS: ${canonical(evidence)}`, 'BENCHMARK: clear',
      `INCIDENT: ${reason} expires=${expiry} plan=${planDigest} digest=${digest}`, p.notes].join('\n'));
    if (!live) { emit(preview.marker); return 0; }
    const record = publicationRecord(c, pin, preview);
    const beforeWrite = (step: 'tag' | 'stable' | 'release') => {
      if (step === 'stable') effects = 'tag:pushed,stable:unchanged-by-run';
      if (step === 'release') effects = 'tag:pushed,stable:moved';
      beforeExpiry(c);
      if (step !== 'release') {
        if (step === 'tag') {
          need(previewIncident(c, pin).digest === digest, 'unchanged-preview', 'changed');
        } else {
          const notes = readTrainNotes(c.git);
          need(notes.ok && !notes.freeze && gateVerdict(c.gh, c.repo, ref).green &&
            canonical(prove(c, pin)) === canonical(evidence), 'unchanged-evidence', 'changed');
        }
        need(publicationRecord(c, pin, preview) === record, 'unchanged-consent', 'changed');
        const mismatch = incidentMismatch(c.git, c.gh, c.repo, c.baseline, p.tag, step === 'tag' ? null : ref);
        if (mismatch) throw new Refusal(step === 'tag' ? 'unused-version' : 'only-annotated-tag', mismatch, 'PARTIAL');
        beforeExpiry(c);
      }
      effects = step === 'tag' ? 'tag:unknown' : step === 'stable' ? 'tag:pushed,stable:unknown' : 'tag:pushed,stable:moved,release:unknown';
    };
    emit(record);
    const cut = cutRelease({ ...p, incidentRecord: record, notes: `${p.notes}\n\n${record}\n` }, { ...c, beforeWrite });
    need(cut.ok, 'completed-cut', 'unknown', 'PARTIAL');
    emit(cut.lines.join('\n'));
    return 0;
  } catch (e) {
    const failure = e instanceof Refusal ? e : new Refusal('readable-evidence', 'unexpected');
    const code = effects === 'none' ? failure.code : 'PARTIAL';
    const action = { INVALID: 'correct-input', HELD: 'restore-proof-and-preview', PARTIAL: 'stop-and-reconcile-history' }[code];
    error(`INCIDENT_${code} expected=${failure.expected} actual=${failure.actual} effects=${effects} retries=0 action=${action} trace=${c.trace} crew/docs/release-cut.md#incident-${code.toLowerCase()}`);
    return 1;
  }
}

export function dispatchIncident(argv: string[]) {
  const [repoFlag, repo, summaryFlag, summary, ...args] = argv;
  const trace = `${process.env.GITHUB_RUN_ID}.${process.env.GITHUB_RUN_ATTEMPT}`;
  const valid = repoFlag === '--repo' && repo === 'garrytan/gstack' && process.env.GITHUB_REPOSITORY === repo &&
    summaryFlag === '--summary' && summary && process.env.GITHUB_STEP_SUMMARY === summary && /^\d+\.\d+$/.test(trace) &&
    process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.GITHUB_REF === 'refs/heads/main';
  const c = { root: process.cwd(), repo: repo ?? '', git: gitIn(process.cwd()), gh: runGh, now: Date.now,
    trace: valid ? trace : 'local', baseline: '2f2e799f262306c130b2c251f99dbd0311b74cbe', previous: 'v1.111.1.0', published: '2026-12-13T17:47:51Z' };
  return incidentCommand(valid ? args : [], c, candidate, s => { console.log(s); appendFileSync(summary!, s + '\n'); }, console.error);
}
