import { execFile } from 'node:child_process';
import { LAND_LOCK_REF, readLock, writeLock, type LandLock } from '../../crew/lib/ship-queue-land-lock';
import { configured, requirements, type Row } from './inventory';
import { digest, Failure, git, GitHub, graphArgs, requireData, sha, slug, type Pull, type Target } from './provider';

type Action = { kind: 'land' | 'enqueue' | 'assign' | 'prepare'; pr: number; user?: string; userId?: string };
export type Step = 'acquire' | 'renew' | 'arm' | 'release' | 'reconcile';
type Entry = Action & { head: string; id: string };
type Journal = {
  op: string; scope: string; actor: string; repo: string; base: string; pin: string;
  actions: Entry[]; pending: boolean; expires: number; done: boolean; attempted: number;
};
const ttl = 10 * 60_000;
const ref = () => {
  const out = git('ls-remote', 'origin', LAND_LOCK_REF);
  requireData(out !== null, 'Cannot read the remote lease.');
  const hit = out ? out.split('\n').map(l => l.split('\t')).find(([, name]) => name === LAND_LOCK_REF)?.[0] ?? '' : '';
  requireData(!hit || sha(hit), 'Cannot read the remote lease.');
  return hit;
};
function origin(repo: string) {
  for (const args of [[], ['--push']]) {
    const urls = git('remote', 'get-url', ...args, '--all', 'origin');
    requireData(urls && !urls.includes('\n') && slug(urls) === repo, 'Verify fetch and push origin identity.');
  }
}
export function actions(kind: Action['kind'], value: string) {
  const items = value.split(',').map(s => {
    const match = (kind === 'assign' ? /^([1-9]\d*):([a-zA-Z0-9-]{1,39})$/ : /^([1-9]\d*)$/).exec(s);
    requireData(match && Number.isSafeInteger(+match[1]), 'Specify PR numbers; use PR:login for assignments.');
    return { kind, pr: +match[1], user: match[2] };
  });
  requireData(new Set(items.map(i => i.pr)).size === items.length && items.length <=
    (kind === 'land' ? 1 : kind === 'enqueue' ? 2 : 10), 'Select one landing, one queue prefix or up to ten independent tasks.');
  return items;
}
export function plan(api: GitHub, t: Target, actor: string, rows: Row[], pulls: Pull[], requested: Action[], prior?: Pick<Journal, 'op'>) {
  const blockers: string[] = [];
  const entries: Entry[] = [];
  const kind = requested[0]?.kind;
  const assignableCache = new Map<string, string | null>();
  let queue;
  if (kind === 'enqueue') {
    queue = api.queue(t.base);
    if (!requirements(t).queue || !queue?.id || queue.entries?.totalCount !== 0 ||
      (requested.length > 1 && (queue.configuration?.mergingStrategy !== 'ALLGREEN' ||
        !(queue.configuration.maximumEntriesToBuild >= 2)))) blockers.push('Need an empty, enforced provider queue; depth two also needs ALLGREEN and two build slots.');
  }
  for (const action of requested) {
    const p = pulls.find(p => p.number === action.pr), row = rows.find(r => r.pr === action.pr);
    if (!row || !p) { blockers.push(`Outside target: ${action.pr}`); continue; }
    const entry: Entry = { ...action, head: row.head, id: p.id };
    if (kind === 'assign' || kind === 'prepare') {
      if (row.reasons.some(r => ['hold', 'queued', 'dependency', 'head_changed', 'missing_evidence', 'stale_dependency'].includes(r)))
        blockers.push(`Not independent: ${row.pr}`);
      if (kind === 'assign') {
        if (configured(row.route) || row.route === 'unknown' || !t.policy) blockers.push('Use the configured coordinator for assignments; no second lock.');
        if (!p.viewerCanAssign || p.assignees?.length !== 0) blockers.push(`Cannot assign without an unowned item: ${row.pr}`);
        const key = action.user!.toLowerCase();
        if (!assignableCache.has(key)) assignableCache.set(key, api.assignable(action.user!));
        entry.userId = assignableCache.get(key) ?? undefined;
        if (!entry.userId) blockers.push(`Not assignable: ${action.user}`);
      }
    } else {
      if (row.state !== 'eligible' || (kind === 'enqueue' ? row.route !== 'enqueue' :
        row.route !== 'land-and-deploy' && !configured(row.route))) blockers.push(`Not eligible for ${kind}: ${row.pr}`);
      if (kind === 'enqueue' && !row.checks.some(c => c.isRequired)) blockers.push('Cannot verify required queue checks.');
    }
    entries.push(entry);
  }
  const delegated = kind === 'land' && rows.some(r => r.pr === requested[0].pr && configured(r.route));
  const lock = !!kind && !delegated && kind !== 'prepare';
  let lease = '';
  if (lock && !blockers.length && !prior) {
    try { origin(t.repo); lease = ref(); } catch { blockers.push('Verify the remote origin and lease before execution.'); }
  }
  const effects = !kind ? 'preview only' : delegated ? 'handoff only; configured lander owns its checks, lock and write' :
    kind === 'prepare' ? 'independent work list only; no delegation backend' :
    `remote lease and journal; ${kind === 'assign' ? 'add named assignees only' : kind === 'enqueue' ?
      'enqueue in order; CI and later merge possible' : 'one /land-and-deploy handoff; release after merge, before deploy'}`;
  const scope = { actor, host: 'github.com', repo: t.repo, base: t.base, pin: t.pin, policyDigest: t.policyDigest,
    ordered: rows.map(r => ({ pr: r.pr, head: r.head, depends: r.depends, route: r.route, command: r.command,
      reasons: r.reasons, evidence: r.evidence, checks: r.checks })), requested, entries, effects, queue, blockers };
  const op = prior?.op ?? digest([scope, lease]).slice(0, 32);
  return { scope, op, confirm: digest([scope, op]), lease, delegated };
}
export function prefixes(api: GitHub, t: Target, pulls: Pull[]) {
  const req = requirements(t);
  const queue = api.queue(t.base);
  const proof: { pr: number; group: string; tree: string; status: string; fingerprint: string }[] = [];
  const heads: string[] = [];
  let base = t.pin;
  if (!req.established) return { proof, stop: 'Serial only: target branch rules are not established.' };
  const nodes = queue?.entries?.nodes;
  if (!Array.isArray(nodes) || queue?.configuration?.mergingStrategy !== 'ALLGREEN' || !(queue.configuration.maximumEntriesToBuild >= 2))
    return { proof, stop: 'Serial only: ordered, independently gated groups unavailable.' };
  for (const item of nodes.slice(0, 2)) {
    const p = pulls.find(p => p.number === item?.pullRequest?.number), entry = p?.mergeQueueEntry;
    if (!p || !entry || entry.id !== item.id || entry.position !== proof.length + 1 || entry.state !== item.state ||
        entry.baseCommit?.oid !== base || !sha(entry.headCommit?.oid) || !sha(entry.headCommit.tree?.oid) ||
        entry.headCommit.oid === p.headRefOid || entry.state === 'UNMERGEABLE') break;
    const { parents, oid: group } = entry.headCommit, tree = entry.headCommit.tree.oid;
    if (parents?.totalCount !== 2 || parents.nodes[0]?.oid !== base || parents.nodes[1]?.oid !== p.headRefOid) break;
    const checks = api.checks(p, group);
    if (!checks.some(c => c.isRequired) || req.required.some(name => !checks.some(c => c.name === name)) ||
      checks.some(c => c.state ? !['SUCCESS', 'PENDING'].includes(c.state) :
      c.status === 'COMPLETED' && !['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(c.conclusion ?? ''))) break;
    heads.push(p.headRefOid);
    const status = checks.every(c => c.state === 'SUCCESS' || c.status === 'COMPLETED') && proof.every(p => p.status === 'observed') ? 'observed' : 'pending';
    proof.push({ pr: p.number, group, tree, status,
      fingerprint: digest([t.repo, t.base, t.pin, t.policyDigest, heads, base, group, tree, checks, proof.map(p => p.fingerprint)]) });
    base = group;
  }
  return { proof, stop: proof.length === 2 ? null : 'Discard unverified suffix; no reusable check credit.' };
}
type Preview = ReturnType<typeof plan>;
function uncertain(op: string): never {
  throw new Failure('MQ_WRITE_UNKNOWN', `/merge-queue drain --reconcile ${op}`, { op, effects: 'unknown' });
}
function changed(preview?: Preview): never {
  throw new Failure('MQ_SCOPE_CHANGED', 'Review the fresh preview and request new consent.', { preview });
}
function rebind(p: Preview, lease: string): Preview {
  const lock = !!p.scope.requested.length && !p.delegated && p.scope.requested[0].kind !== 'prepare' && !p.scope.blockers.length;
  const nextLease = lock ? lease : '';
  const op = digest([p.scope, nextLease]).slice(0, 32);
  return { ...p, op, confirm: digest([p.scope, op]), lease: nextLease };
}
function lockContended(live: string, preview: Preview): never {
  const current = readLock(process.cwd());
  if (current.sha === live && current.state === 'held') {
    const { holder, pr, phase } = current.lock;
    let lockOp: string | undefined;
    if (current.lock.journal?.startsWith('merge-queue:')) {
      try { const parsed = JSON.parse(current.lock.journal.slice('merge-queue:'.length)); if (typeof parsed?.op === 'string') lockOp = parsed.op; } catch {}
    }
    throw new Failure('MQ_SCOPE_CHANGED',
      `Remote lease is held by ${holder} for PR #${pr} (phase: ${phase}${lockOp ? `, op: ${lockOp}` : ''}). Wait for release or reconcile before retrying.`,
      { lock: { holder, pr, phase, ...(lockOp ? { op: lockOp } : {}) } });
  }
  if (current.sha === live && current.state === 'released') changed(rebind(preview, live));
  changed(preview);
}
function journal(lock: LandLock): Journal {
  requireData(lock.journal?.startsWith('merge-queue:'), 'Another lander owns this lease.');
  return JSON.parse(lock.journal.slice('merge-queue:'.length));
}
function heldLock(initial: Journal, expected: string, clock: () => number) {
  let lease = expected, remoteMoved = false;
  const root = process.cwd();
  function save(value: LandLock | { released: true; by: string; at: string }, effects: 'none' | 'unknown' | 'applied' = 'none') {
    const result = writeLock(root, lease, value);
    if (!result.ok) {
      if (effects === 'applied') throw new Failure('MQ_WRITE_UNKNOWN',
        `GitHub writes verified, but lease release failed; run /merge-queue drain release --op ${initial.op} with the original --confirm digest.`,
        { op: initial.op, effects: 'applied' });
      if (result.origin === null) uncertain(initial.op);
      remoteMoved = result.origin !== lease;
      throw new Failure('MQ_SCOPE_CHANGED', 'The remote lease moved or the push was refused. Reconcile before continuing.',
        effects === 'none' ? {} : { op: initial.op, effects });
    }
    remoteMoved = false;
    lease = result.sha;
    return lease;
  }
  return {
    moved() { return remoteMoved; },
    check() {
      if (ref() !== lease || !lease) { remoteMoved = true; changed(); }
    },
    set(j: Journal, effects: 'none' | 'unknown' | 'applied' = 'none') {
      const at = new Date(clock()).toISOString();
      return save({ pr: String(j.actions[0].pr), holder: j.actor, phase: j.pending ? 'merging' : 'waiting',
        started_at: at, phase_at: at, journal: `merge-queue:${JSON.stringify(j)}` }, effects);
    },
    release(j: Journal, effects: 'none' | 'unknown' | 'applied' = 'none') {
      if (j.pending || !j.done) uncertain(j.op);
      return save({ released: true, by: j.actor, at: new Date(clock()).toISOString() }, effects);
    },
  };
}
export function resume(t: Target, actor: string, op: string, confirm: string | undefined, execute: boolean) {
  origin(t.repo);
  const lease = ref();
  requireData(sha(lease), 'No remote handoff to reconcile.');
  const body = git('show', `${lease}:lock.json`);
  let lock: LandLock;
  if (body) lock = JSON.parse(body);
  else {
    requireData(execute && confirm, 'Read the lease in the original checkout or authorize a lease refresh.');
    const read = readLock(process.cwd());
    requireData(read.sha === lease && read.state === 'held');
    lock = read.lock;
  }
  const j = journal(lock);
  requireData(j.op === op && lock.holder === actor && j.actor === actor && j.repo === t.repo && j.base === t.base &&
    typeof j.scope === 'string' && j.scope.length > 0 && typeof j.pending === 'boolean' && typeof j.done === 'boolean' &&
    Number.isFinite(j.expires) && Array.isArray(j.actions) && j.actions.length > 0 &&
    Number.isSafeInteger(j.attempted) && j.attempted >= 0 && j.attempted <= j.actions.length && sha(j.pin) &&
    j.actions.every(a => sha(a.head) && Number.isSafeInteger(a.pr) && typeof a.id === 'string' && a.id.length > 0 &&
      ['land', 'enqueue', 'assign'].includes(a.kind) && (a.kind !== 'assign' || (typeof a.user === 'string' && a.user.length > 0))),
  'Check the operation, holder and target.');
  if (execute && j.scope !== confirm) throw new Failure('MQ_SCOPE_CHANGED',
    `Acquired handoff ${op} requires its original --confirm digest; if scope drifted, reconcile and release with the original digest first: /merge-queue drain --reconcile ${op}`,
    { op });
  return { j, lease };
}
function observed(api: GitHub, t: Target, j: Journal) {
  return j.actions.map((a, i) => {
    if (i >= j.attempted) return 'not sent';
    const p = api.lookup(a.pr);
    if (p.id !== a.id || p.baseRefName !== j.base) return 'unknown';
    if (a.kind === 'assign') return p.assignees.some(u => u.login.toLowerCase() === a.user?.toLowerCase()) ? 'assigned' : 'unknown';
    if (p.headRefOid !== a.head) return 'unknown';
    if (api.landed(p, t)) return 'merged';
    if (a.kind === 'enqueue' && p.state === 'OPEN' && p.isInMergeQueue && p.mergeQueueEntry?.id) return 'queued';
    return 'unknown';
  });
}
export function reconcile(api: GitHub, t: Target, saved: ReturnType<typeof resume>, execute: boolean, step: Step, clock: () => number) {
  const { j, lease } = saved, held = heldLock(j, lease, clock);
  if (step === 'release') {
    if (j.pending) uncertain(j.op);
    requireData(j.done, 'Reconcile the handoff before release.');
    if (execute) held.release(j);
    return { op: j.op, result: execute ? 'released' : 'release preview' };
  }
  let outcomes: string[];
  try { outcomes = j.pending ? observed(api, t, j) : [j.done ? 'resolved' : 'not sent']; }
  catch { uncertain(j.op); }
  if (outcomes.includes('unknown')) uncertain(j.op);
  if (execute && !j.done) held.set({ ...j, done: true, pending: false });
  return { op: j.op, outcomes, result: execute ? 'resolved; release before deploy' : 'readback only' };
}
export function send(a: Entry, op: string) {
  const [mutation, variables] = a.kind === 'assign' ?
    ['mutation($id:ID!,$user:ID!,$op:String!){ addAssigneesToAssignable(input:{assignableId:$id,assigneeIds:[$user],clientMutationId:$op}){clientMutationId} }',
      { id: a.id, user: a.userId, op }] :
    ['mutation($id:ID!,$head:GitObjectID!,$op:String!){ enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head,jump:false,clientMutationId:$op}){mergeQueueEntry{id}} }',
      { id: a.id, head: a.head, op }];
  return new Promise<void>(resolve => execFile('gh', ['api', ...graphArgs(mutation, variables)],
    { timeout: 60000, env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' } }, () => resolve()));
}
export async function execute(api: GitHub, t: Target, preview: Preview, confirm: string, step: Step,
  saved: ReturnType<typeof resume> | undefined, refresh: () => Promise<Preview>, clock = Date.now) {
  const { op, scope } = preview;
  if (preview.confirm !== confirm || scope.blockers.length || !scope.entries.length) changed(preview);
  const first = scope.entries[0];
  if (preview.delegated) return { op, handoff: scope.ordered.find(r => r.pr === first.pr)?.command };
  if (first.kind === 'prepare') return { op, work: scope.entries, result: 'Use separate checkouts; no writer authority.' };
  origin(t.repo);
  const j: Journal = saved?.j ?? { op, scope: confirm, actor: scope.actor, repo: t.repo, base: t.base, pin: t.pin,
    actions: scope.entries, attempted: 0, pending: false, expires: clock() + ttl, done: false };
  const held = heldLock(j, saved?.lease ?? preview.lease, clock);
  let leased = !!saved, sent = false;
  if (!saved) {
    if (first.kind === 'land' && git('rev-parse', 'HEAD') !== first.head) {
      throw new Failure('MQ_SCOPE_CHANGED', `Checkout HEAD does not match ${first.head}; switch to ${first.head} before acquiring PR #${first.pr}.`, { preview });
    }
    const live = ref();
    if (live) {
      const current = readLock(process.cwd());
      if (current.sha !== live || current.state !== 'released') lockContended(live, preview);
      if (live !== preview.lease) changed(rebind(preview, live));
    } else if (live !== preview.lease) {
      changed(rebind(preview, ''));
    }
    held.set(j);
    leased = true;
  } else {
    if (j.pending) uncertain(j.op);
    if (j.expires <= clock()) throw new Failure('MQ_SCOPE_CHANGED', `Handoff expired; /merge-queue drain --reconcile ${op}`, { op });
    if (j.done || first.kind !== 'land' || !['renew', 'arm'].includes(step)) {
      throw new Failure('MQ_SCOPE_CHANGED', `Handoff ${op} cannot run ${step}; reconcile or release with /merge-queue drain --reconcile ${op}`, { op });
    }
    held.check();
  }
  try {
    const latest = await refresh();
    if (latest.confirm !== confirm || j.expires <= clock()) {
      if (saved) {
        const why = j.expires <= clock() ? `Handoff ${op} expired` : `Acquired handoff ${op} scope drifted`;
        throw new Failure('MQ_SCOPE_CHANGED',
          `${why}; reconcile and release with the original --confirm digest before acquiring a new preview: /merge-queue drain --reconcile ${op}`,
          { op });
      }
      changed(latest);
    }
    held.check();
    if (first.kind === 'land' && git('rev-parse', 'HEAD') !== first.head) {
      if (saved) {
        throw new Failure('MQ_SCOPE_CHANGED',
          `Checkout HEAD does not match ${first.head} for handoff ${op}; switch to ${first.head} or reconcile and release: /merge-queue drain --reconcile ${op}`,
          { op });
      }
      throw new Failure('MQ_SCOPE_CHANGED', `Checkout HEAD does not match ${first.head}; switch to ${first.head} and confirm the fresh preview.`, { preview: latest });
    }
    const arm = step === 'arm' || first.kind !== 'land';
    const armed = { ...j, expires: clock() + ttl, pending: arm, attempted: arm ? 1 : 0 };
    held.set(armed);
    Object.assign(j, armed);
    if (first.kind === 'land') return { op, expires: new Date(j.expires).toISOString(),
      result: arm ? 'One /land-and-deploy attempt; reconcile before release and deploy.' : 'Held. Renew during setup; arm only immediately before the approved merge.' };
    sent = true;
    if (first.kind === 'assign') {
      await send(j.actions[0], op);
      for (let i = 1; i < j.actions.length; i++) {
        if (clock() >= j.expires) break;
        const next = { ...j, attempted: i + 1 };
        held.set(next);
        Object.assign(j, next);
        await send(j.actions[i], op);
      }
    } else {
      await send(first, op);
      if (j.actions.length === 2) {
        const next = j.actions[1], refreshed = await refresh();
        const q = api.queue(t.base), a = api.lookup(first.pr);
        const others = (s: Preview['scope']) => s.ordered.filter(r => r.pr !== first.pr);
        if (q?.id === scope.queue.id && q.entries.totalCount === 1 && q.entries.nodes[0]?.id === a.mergeQueueEntry?.id &&
          q.entries.nodes[0]?.state !== 'UNMERGEABLE' && digest(q.configuration) === digest(scope.queue.configuration) &&
          a.headRefOid === first.head && a.baseRefName === t.base && a.isInMergeQueue && !a.autoMergeRequest &&
          digest(others(refreshed.scope)) === digest(others(scope)) && clock() < j.expires) {
          const second = { ...j, attempted: 2 };
          held.set(second);
          Object.assign(j, second);
          await send(next, op);
        }
      }
    }
    const outcomes = observed(api, api.target(t.base), j);
    if (outcomes.includes('unknown')) uncertain(op);
    const settled = { ...j, done: true, pending: false };
    held.set(settled);
    Object.assign(j, settled);
    held.release(j, 'applied');
    return { op, outcomes, result: 'Verified and released. Queued entries can land later.' };
  } catch (error) {
    if (j.pending || (sent && !j.done)) uncertain(op);
    if (error instanceof Failure && error.code === 'MQ_WRITE_UNKNOWN') throw error;
    if (!saved && leased && !j.done && !held.moved()) {
      let releasedLease = '';
      try { releasedLease = held.release({ ...j, done: true }); } catch { uncertain(op); }
      if (error instanceof Failure && error.details.preview) {
        error.details.preview = rebind(error.details.preview as Preview, releasedLease);
      }
    }
    throw error;
  }
}
