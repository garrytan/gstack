/**
 * outcome-lifecycle — Two-Level Anti-Shelving Lifecycle helper.
 * Stores parent outcomes under <stateRoot>/projects/<slug>/outcomes/<key>.jsonl (mirrored on Capy),
 * enforcing 3-state stops, <= 1 Path A finish, fresh-PR cap-reset blocks, and explicit Path C authority.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchKey, captainApprovalsDir, type Env, type RecordError } from './approval-record';
import { capyDriveFolder } from './autoplan-checkpoint';
import { readVersionedSlugCache, sanitizeSlug, slugFromEnvironment } from './bin-context';
import { ONE_LINE } from './gate-dispositions';
import { scan } from './redact-engine';
import { remoteSlug } from './remote-identity';
import { isGstackActor, openShipRun, OWNER_REF, OWNER_REF_SHAPE } from './ruled-notes';
import { resolveBaseBranch } from './ship-policy';
import { patchId, productPatchAgainstBase, productRules } from './ship-receipt-patch';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

export const OUTCOME_STATUSES = ['implementation_rejected', 'temporarily_blocked', 'objective_invalidated'] as const;
export type OutcomeStatus = typeof OUTCOME_STATUSES[number];
export const CAP_FORK_PATHS = ['path_a_ruled_finish', 'path_b_reproducer_retry', 'path_c_abandon_supersede'] as const;
export type CapForkPath = typeof CAP_FORK_PATHS[number];
export const DEAD_END_KINDS = ['empirical_falsification', 'two_failed_mechanisms', 'owner_cancelled'] as const;
export type DeadEndCondition = typeof DEAD_END_KINDS[number] | `superseded_by:${string}`;
export const OUTCOME_NEXT_CUE = 'OUTCOME_NEXT: record parent disposition with gstack-approvals outcome record|close — Path A (<=1 narrow ruled-edits finish) | Path B (retire PR + reproducer-first distinct retry) | Path C (explicit rationale + authority + dead-end close)';

export interface RevisionFingerprint {
  branch: string; head: string; tree: string; product_patch_id: string; full_patch_id?: string;
  rounds: number; cap: number; stop_run?: string; pr_number?: number;
}
export interface OutcomeRecord {
  schema_version: 1; id: string; recorded_at: string; parent_outcome_id: string; outcome_status: OutcomeStatus;
  parent_state: 'open' | 'closed'; path: CapForkPath; named_owner: string; next_checkpoint_utc?: string;
  preserved_evidence_ref: string; mechanism?: string; next_step?: string; target_head?: string; rationale?: string;
  authority?: string; words?: string; owner_ref?: string; dead_end_condition?: DeadEndCondition; writeup_ref?: string;
  revision: RevisionFingerprint;
}
export interface OutcomeLocation {
  file: string; mirror?: string; read_also: string[]; dir: string; mirrorDir?: string; readAlsoDirs: string[];
  mirror_refused?: string; slug: string;
}
export interface OutcomeInput {
  parentId: string; status: string; path: string; owner: string; checkpoint?: string; evidence: string;
  mechanism?: string; nextStep?: string; targetHead?: string; rationale?: string; authority?: string;
  words?: string; ownerRef?: string; deadEnd?: string; writeup?: string;
  stopKind?: 'code' | 'plan'; stopRun?: string; prNumber?: number; rounds?: number; cap?: number; base?: string; branch?: string;
}
export type OutcomeDispatchGuard =
  | { blocked: false }
  | { blocked: true; code: 'OUTCOME_CAP_RESET_REFUSED' | 'OUTCOME_PATH_A_EXHAUSTED'; reason: string; lines: string[] };

const SHA40 = /^[0-9a-f]{40,64}$/i;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._#:/-]{1,119}$/;
const STOP_RUN_RE = /^[\w.:-]{1,120}$/;
const PLACEHOLDER = /^(none|n\/a|na|tbd|todo|unassigned|unknown|-+)$/i;
const ISO_TZ = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const MAX_CHECKPOINT_DAYS = 90;

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const err = (code: RecordError['code'], message: string): RecordError => ({ code, message });
const git = (cwd: string, args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
};
const contained = (root: string, file: string) => {
  const rel = path.relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};
const resolvedTarget = (p: string): string => {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
    catch { if (path.dirname(cur) === cur) return path.resolve(p); rest.push(path.basename(cur)); }
  }
};
const scanFields = (fields: Record<string, string | undefined>): RecordError | null => {
  for (const [k, v] of Object.entries(fields)) {
    if (!v) continue;
    const s = scan(v), hits = s.findings.filter(f => f.severity === 'HIGH' || f.severity === 'MEDIUM');
    if (s.oversize || hits.length) {
      return err('APPROVAL_RECORD_SECRET', `field ${k}: ${s.oversize ? 'oversize input' : [...new Set(hits.map(f => f.id))].join(', ')}`);
    }
  }
  return null;
};
const optLine = (name: string, v: string | undefined, cap = 300): RecordError | null =>
  v && (!ONE_LINE.test(v.trim()) || v.trim().length > cap) ? err('OUTCOME_RECORD_INVALID', `--${name} must be one line <= ${cap} chars`) : null;

function isValidOutcomeRecord(r: unknown): r is OutcomeRecord {
  if (!r || typeof r !== 'object') return false;
  const o = r as Record<string, unknown>, rev = o.revision as Record<string, unknown> | undefined;
  return o.schema_version === 1
    && typeof o.id === 'string' && typeof o.recorded_at === 'string' && typeof o.parent_outcome_id === 'string'
    && typeof o.outcome_status === 'string' && (o.parent_state === 'open' || o.parent_state === 'closed')
    && typeof o.path === 'string' && typeof o.named_owner === 'string' && typeof o.preserved_evidence_ref === 'string'
    && !!rev && typeof rev === 'object'
    && typeof rev.branch === 'string' && typeof rev.head === 'string' && typeof rev.tree === 'string'
    && typeof rev.product_patch_id === 'string' && typeof rev.rounds === 'number' && typeof rev.cap === 'number';
}

function resolveOutcomeSlug(stateRoot: string, cwd: string, env: Env, write: boolean): string {
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim());
  if (envSlug && envSlug !== '.' && envSlug !== '..') return envSlug;
  if (write) {
    const prev = process.env.GSTACK_PROJECT_SLUG;
    try {
      if (prev !== undefined && env !== process.env) delete process.env.GSTACK_PROJECT_SLUG;
      const claimed = slugFromEnvironment(stateRoot, cwd, { scope: 'repository' });
      if (claimed && claimed !== '.' && claimed !== '..') return claimed;
    } finally {
      if (prev !== undefined && env !== process.env) process.env.GSTACK_PROJECT_SLUG = prev;
    }
  }
  const cached = readVersionedSlugCache(stateRoot, cwd, { scope: 'repository' });
  if (cached && cached !== '.' && cached !== '..') return cached;
  const rs = remoteSlug(git(cwd, ['remote', 'get-url', 'origin']) || '');
  if (rs && rs !== '.' && rs !== '..' && !rs.includes('/')) return rs;
  const common = git(cwd, ['rev-parse', '--git-common-dir']), abs = common ? path.resolve(cwd, common) : '';
  const base = abs && path.basename(abs) === '.git' ? sanitizeSlug(path.basename(path.dirname(abs))) : '';
  return (base && base !== '.' && base !== '..' ? base : sanitizeSlug(path.basename(git(cwd, ['rev-parse', '--show-toplevel']) || cwd))) || 'unknown';
}

export function locateOutcomesRoot(cwd: string, env: Env = process.env, write = false): { dir: string; mirrorDir?: string; readAlsoDirs: string[]; mirror_refused?: string; slug: string } | RecordError {
  const stateRoot = resolveStateRoot(env), slug = resolveOutcomeSlug(stateRoot, cwd, env, write), dir = path.join(stateRoot, 'projects', slug, 'outcomes');
  if (!contained(stateRoot, dir)) return err('OUTCOME_RECORD_INVALID', `outcomes path escapes state root: ${dir}`);
  const top = git(cwd, ['rev-parse', '--show-toplevel']) ?? undefined;
  const rawRoots: string[] = [];
  const pushRoot = (r: string | undefined) => { if (r && !rawRoots.includes(r)) rawRoots.push(r); };
  pushRoot(env.GSTACK_OUTCOMES_DIR || undefined);
  if (env.GSTACK_APPROVALS_DIR) pushRoot(path.join(path.dirname(env.GSTACK_APPROVALS_DIR), 'outcomes'));
  if (env.GSTACK_CAPY === '1' && env.GSTACK_APPROVALS_MIRROR !== '0') {
    const capApprovals = captainApprovalsDir(env);
    if (capApprovals) pushRoot(path.join(path.dirname(capApprovals), 'outcomes'));
    const folder = capyDriveFolder(env, top ? path.basename(top) : undefined);
    if (folder) pushRoot(path.join(path.dirname(folder), 'outcomes'));
  }
  for (const r of rawRoots) {
    if (!contained(r, path.join(r, slug))) return err('OUTCOME_RECORD_INVALID', `outcomes mirror escapes ${r}`);
  }
  let mirror_refused: string | undefined;
  let roots = rawRoots;
  if (roots.length) {
    const tmpRoot = resolvedTarget(os.tmpdir());
    const fixture = env.NODE_ENV === 'test' || contained(tmpRoot, resolvedTarget(stateRoot)) || (!!top && contained(tmpRoot, resolvedTarget(top)));
    const escapes = (r: string) => !contained(tmpRoot, resolvedTarget(path.join(r, slug)));
    if (fixture && escapes(roots[0]!)) {
      mirror_refused = `mirror ${path.join(roots[0]!, slug)} resolves outside temp root ${tmpRoot} during a fixture run; set GSTACK_OUTCOMES_DIR inside the fixture or GSTACK_APPROVALS_MIRROR=0 (local row kept)`;
    }
    if (fixture) roots = roots.filter(r => !escapes(r));
  }
  const [chosen, ...rest] = mirror_refused ? [undefined, ...roots] : roots;
  return {
    dir,
    mirrorDir: chosen ? path.join(chosen, slug) : undefined,
    readAlsoDirs: rest.map(r => path.join(r!, slug)),
    ...(mirror_refused ? { mirror_refused } : {}),
    slug,
  };
}

export function locateOutcome(cwd: string, env: Env, parentId: string, write = false): OutcomeLocation | RecordError {
  if (!ID_RE.test(parentId.trim())) return err('OUTCOME_RECORD_INVALID', `invalid --parent ${JSON.stringify(parentId)}; expected 2-120 safe identifier chars`);
  const root = locateOutcomesRoot(cwd, env, write);
  if ('code' in root) return root;
  const key = `${branchKey(parentId.trim())}.jsonl`;
  return {
    ...root,
    file: path.join(root.dir, key),
    ...(root.mirrorDir ? { mirror: path.join(root.mirrorDir, key) } : {}),
    read_also: root.readAlsoDirs.map(d => path.join(d, key)),
  };
}

function readJsonl(file: string | undefined): OutcomeRecord[] {
  if (!file) return [];
  let text: string;
  try {
    if (!fs.statSync(file).isFile()) return [];
    text = fs.readFileSync(file, 'utf8');
  } catch { return []; }
  const out: OutcomeRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (isValidOutcomeRecord(r)) out.push(r); } catch { /* skip torn tail */ }
  }
  return out;
}

export function readOutcomeRows(cwd: string, env: Env, parentId: string): OutcomeRecord[] {
  const loc = locateOutcome(cwd, env, parentId);
  if ('code' in loc) return [];
  const byId = new Map<string, OutcomeRecord>();
  for (const src of [...loc.read_also.slice().reverse(), loc.mirror, loc.file]) {
    for (const r of readJsonl(src)) byId.set(r.id, r);
  }
  return [...byId.values()].sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
}

export function listRepoOutcomes(cwd: string, env: Env = process.env): OutcomeRecord[] {
  const root = locateOutcomesRoot(cwd, env);
  if ('code' in root) return [];
  const dirs = [...root.readAlsoDirs.slice().reverse(), root.mirrorDir, root.dir].filter((d): d is string => !!d);
  const byId = new Map<string, OutcomeRecord>();
  for (const d of dirs) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.name.endsWith('.jsonl') || !ent.isFile()) continue;
      for (const r of readJsonl(path.join(d, ent.name))) byId.set(r.id, r);
    }
  }
  return [...byId.values()].sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
}

export const hasRepoOutcomes = (cwd: string, env: Env = process.env): boolean => {
  const root = locateOutcomesRoot(cwd, env);
  if ('code' in root) return false;
  return [root.dir, root.mirrorDir, ...root.readAlsoDirs].some(d => {
    if (!d) return false;
    try { return fs.readdirSync(d, { withFileTypes: true }).some(e => e.isFile() && e.name.endsWith('.jsonl')); } catch { return false; }
  });
};

export function captureRevisionFingerprint(
  cwd: string,
  opts: { stopKind?: 'code' | 'plan'; base?: string; branch?: string; head?: string; rounds?: number; cap?: number; stopRun?: string; prNumber?: number; needFullPatch?: boolean } = {},
): RevisionFingerprint | RecordError {
  if (opts.stopKind === 'plan') {
    return {
      branch: opts.branch?.trim() || 'plan-only', head: 'plan-only', tree: 'plan-only', product_patch_id: 'plan-only',
      rounds: opts.rounds ?? 2, cap: opts.cap ?? 2,
      ...(opts.stopRun ? { stop_run: opts.stopRun } : {}), ...(opts.prNumber !== undefined ? { pr_number: opts.prNumber } : {}),
    };
  }
  const repoRoot = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!repoRoot) return err('OUTCOME_RECORD_INVALID', 'code outcome record must run inside a git repository (or pass --stop-kind plan)');
  const currentBranch = git(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const explicitBranch = opts.branch?.trim();
  let head: string | null = null;
  if (opts.head) {
    head = git(repoRoot, ['rev-parse', '--verify', '--quiet', `${opts.head}^{commit}`])?.toLowerCase() ?? null;
  } else if (explicitBranch && explicitBranch !== currentBranch) {
    const ref = [`refs/heads/${explicitBranch}`, `refs/remotes/origin/${explicitBranch}`, explicitBranch]
      .find(r => git(repoRoot, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]));
    if (!ref) return err('OUTCOME_RECORD_INVALID', `unable to resolve commit for --branch ${JSON.stringify(explicitBranch)}`);
    head = git(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.toLowerCase() ?? null;
  } else {
    head = git(repoRoot, ['rev-parse', 'HEAD'])?.toLowerCase() ?? null;
  }
  const tree = head ? git(repoRoot, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() ?? null : null;
  if (!head || !tree || !SHA40.test(head) || !SHA40.test(tree)) return err('OUTCOME_RECORD_INVALID', 'unable to resolve git commit and tree');
  const branch = explicitBranch || currentBranch || `detached-${head.slice(0, 12)}`;
  const explicitBase = opts.base?.trim();
  const cleanBase = (explicitBase || resolveBaseBranch(repoRoot) || 'main').replace(/^origin\//, '');
  const baseCandidates = explicitBase
    ? [`origin/${cleanBase}`, cleanBase]
    : [`origin/${cleanBase}`, cleanBase, 'origin/main', 'main', 'origin/master', 'master'];
  const baseRef = baseCandidates.find(ref => git(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]));
  if (explicitBase && !baseRef) return err('OUTCOME_RECORD_INVALID', `unable to resolve explicit --base ${JSON.stringify(explicitBase)}`);
  let product_patch_id = 'none', full_patch_id: string | undefined;
  if (baseRef) {
    const mb = git(repoRoot, ['merge-base', baseRef, head]);
    if (!mb) return err('OUTCOME_RECORD_INVALID', `unable to compute merge-base between ${baseRef} and ${head.slice(0, 12)}`);
    const p = productPatchAgainstBase(repoRoot, productRules(repoRoot, cleanBase, []), baseRef, head);
    if (typeof p !== 'string') return err('OUTCOME_RECORD_INVALID', `failed to compute product patch-id against ${baseRef}: ${p.error}`);
    if (p) product_patch_id = p.toLowerCase();
    if (product_patch_id === 'none' || opts.needFullPatch) {
      const full = patchId(repoRoot, mb, head, ['.']);
      if (typeof full !== 'string') return err('OUTCOME_RECORD_INVALID', `failed to compute full patch-id against ${baseRef}: ${full.error}`);
      if (full) full_patch_id = full.toLowerCase();
    }
  }
  return {
    branch, head, tree, product_patch_id, ...(full_patch_id ? { full_patch_id } : {}),
    rounds: opts.rounds ?? 2, cap: opts.cap ?? 2,
    ...(opts.stopRun ? { stop_run: opts.stopRun } : {}), ...(opts.prNumber !== undefined ? { pr_number: opts.prNumber } : {}),
  };
}

export function samePatchFingerprint(
  a: Pick<RevisionFingerprint, 'head' | 'tree' | 'product_patch_id' | 'full_patch_id'>,
  b: Pick<RevisionFingerprint, 'head' | 'tree' | 'product_patch_id' | 'full_patch_id'>,
): boolean {
  if (a.head === 'plan-only' || b.head === 'plan-only') return false;
  if (SHA40.test(a.tree) && a.tree.toLowerCase() === b.tree.toLowerCase()) return true;
  if (SHA40.test(a.product_patch_id) && a.product_patch_id.toLowerCase() === b.product_patch_id.toLowerCase()) return true;
  return a.product_patch_id === 'none' && b.product_patch_id === 'none'
    && !!a.full_patch_id && !!b.full_patch_id && SHA40.test(a.full_patch_id)
    && a.full_patch_id.toLowerCase() === b.full_patch_id.toLowerCase();
}

function validCheckpoint(raw: string | undefined, now: Date): string | RecordError {
  const s = (raw ?? '').trim(), m = ISO_TZ.exec(s);
  if (!m) return err('OUTCOME_RECORD_INVALID', '--checkpoint must be a future ISO-8601 timestamp with timezone (e.g. 2026-12-20T18:00:00Z)');
  const [y, mo, d] = m[1]!.split('-').map(Number);
  if (new Date(Date.UTC(y!, mo! - 1, d!)).toISOString().slice(0, 10) !== m[1]) return err('OUTCOME_RECORD_INVALID', `--checkpoint is not a real calendar date: ${s}`);
  const ts = Date.parse(s);
  if (!Number.isFinite(ts) || ts <= now.getTime()) return err('OUTCOME_RECORD_INVALID', `--checkpoint must be strictly in the future (got ${s})`);
  if (ts > now.getTime() + MAX_CHECKPOINT_DAYS * 86_400_000) return err('OUTCOME_RECORD_INVALID', `--checkpoint exceeds ${MAX_CHECKPOINT_DAYS}-day bound (prevents disguised silent shelving): ${s}`);
  return new Date(ts).toISOString();
}

function countDistinctFailedMechanisms(existing: readonly OutcomeRecord[]): number {
  const accepted: OutcomeRecord[] = [];
  const seenMechanisms = new Set<string>();
  const seenPlanEvidence = new Set<string>();
  for (const r of existing) {
    if (r.outcome_status !== 'implementation_rejected') continue;
    const mech = r.mechanism ? norm(r.mechanism) : '';
    if (mech && seenMechanisms.has(mech)) continue;
    if (r.revision.head !== 'plan-only') {
      if (accepted.some(a => samePatchFingerprint(a.revision, r.revision))) continue;
    } else {
      const ek = norm(r.preserved_evidence_ref);
      if (seenPlanEvidence.has(ek)) continue;
      seenPlanEvidence.add(ek);
    }
    if (mech) seenMechanisms.add(mech);
    accepted.push(r);
  }
  return accepted.length;
}

function validateClosure(cwd: string, input: OutcomeInput, existing: readonly OutcomeRecord[]): RecordError | { rationale: string; authority: string; words: string; owner_ref?: string; dead_end_condition: DeadEndCondition } {
  const rationale = (input.rationale ?? '').trim(), authority = (input.authority ?? '').trim(), words = (input.words ?? '').trim(), deadEnd = (input.deadEnd ?? '').trim(), ownerRef = input.ownerRef?.trim();
  if (!rationale || PLACEHOLDER.test(rationale) || !ONE_LINE.test(rationale) || rationale.length > 500) return err('OUTCOME_ABANDON_UNAPPROVED', 'Path C / objective_invalidated requires a concrete one-line --rationale (<= 500 chars)');
  if (!authority || PLACEHOLDER.test(authority) || !ONE_LINE.test(authority) || authority.length > 120 || isGstackActor(authority)) return err('OUTCOME_ABANDON_UNAPPROVED', 'Path C / objective_invalidated requires a non-gstack human or delegated Captain --authority');
  if (!words || !ONE_LINE.test(words) || words.length > 2000) return err('OUTCOME_ABANDON_UNAPPROVED', 'Path C / objective_invalidated requires --words quoting the authorizing owner or Captain');
  if (ownerRef !== undefined && !OWNER_REF.test(ownerRef)) return err('OUTCOME_ABANDON_UNAPPROVED', `--owner-ref must match ${OWNER_REF_SHAPE}`);
  if (openShipRun(cwd) && !ownerRef) return err('OUTCOME_ABANDON_UNAPPROVED', 'cannot close a parent outcome inside an open /gstack-ship run without --owner-ref relaying explicit authority');
  const isSup = deadEnd.startsWith('superseded_by:'), supTarget = isSup ? deadEnd.slice('superseded_by:'.length).trim() : '';
  if (!(DEAD_END_KINDS as readonly string[]).includes(deadEnd) && !(isSup && ID_RE.test(supTarget) && supTarget !== input.parentId.trim())) return err('OUTCOME_ABANDON_UNAPPROVED', `--dead-end must be ${DEAD_END_KINDS.join('|')} or superseded_by:<other-id>`);
  if (deadEnd === 'two_failed_mechanisms') {
    const distinct = countDistinctFailedMechanisms(existing);
    if (distinct < 2) return err('OUTCOME_DEAD_END_UNMET', `--dead-end two_failed_mechanisms requires >= 2 distinct prior failed mechanisms/patches in the outcome ledger (found ${distinct})`);
  }
  return { rationale, authority, words, ...(ownerRef ? { owner_ref: ownerRef } : {}), dead_end_condition: deadEnd as DeadEndCondition };
}

export function recordOutcome(cwd: string, env: Env, input: OutcomeInput, now = new Date()): { record: OutcomeRecord; loc: OutcomeLocation; skipped: boolean; mirrorError?: RecordError } | RecordError {
  const parentId = input.parentId.trim(), loc = locateOutcome(cwd, env, parentId, true);
  if ('code' in loc) return loc;
  const status = input.status.trim() as OutcomeStatus, forkPath = input.path.trim() as CapForkPath;
  if (!OUTCOME_STATUSES.includes(status)) return err('OUTCOME_RECORD_INVALID', `--status must be one of ${OUTCOME_STATUSES.join('|')}`);
  if (!CAP_FORK_PATHS.includes(forkPath)) return err('OUTCOME_RECORD_INVALID', `--path must be one of ${CAP_FORK_PATHS.join('|')}`);
  if ((status === 'objective_invalidated') !== (forkPath === 'path_c_abandon_supersede')) return err('OUTCOME_ABANDON_UNAPPROVED', 'objective_invalidated and path_c_abandon_supersede must be paired together');
  if (status === 'temporarily_blocked' && forkPath === 'path_a_ruled_finish') return err('OUTCOME_RECORD_INVALID', 'temporarily_blocked cannot use path_a_ruled_finish (Path A applies only to cap-stopped implementation_rejected branches)');
  const owner = input.owner.trim(), evidence = input.evidence.trim();
  if (!owner || PLACEHOLDER.test(owner) || !ONE_LINE.test(owner) || owner.length > 120 || isGstackActor(owner)) return err('OUTCOME_RECORD_INVALID', '--owner must name a concrete non-gstack owner');
  if (!evidence || PLACEHOLDER.test(evidence) || !ONE_LINE.test(evidence) || evidence.length > 300) return err('OUTCOME_RECORD_INVALID', '--evidence must name a preserved commit, reproducer, failing test, or report ref');
  const stopRun = input.stopRun?.trim();
  if (stopRun !== undefined && !STOP_RUN_RE.test(stopRun)) return err('OUTCOME_RECORD_INVALID', '--stop-run must be 1-120 safe identifier chars');
  const optErr = optLine('mechanism', input.mechanism) ?? optLine('next-step', input.nextStep) ?? optLine('writeup', input.writeup);
  if (optErr) return optErr;
  const rev = captureRevisionFingerprint(cwd, {
    stopKind: input.stopKind, base: input.base, branch: input.branch,
    rounds: input.rounds ?? (status === 'implementation_rejected' ? 2 : 0),
    cap: input.cap, stopRun, prNumber: input.prNumber,
  });
  if ('code' in rev) return rev;
  const existing = readOutcomeRows(cwd, env, parentId), parent_state = status === 'objective_invalidated' ? 'closed' : 'open';
  if (parent_state === 'open' && existing.at(-1)?.parent_state === 'closed') return err('OUTCOME_DEAD_END_UNMET', `parent outcome ${parentId} is closed (objective_invalidated); cannot add open states without explicit owner reopen`);
  let next_checkpoint_utc: string | undefined, target_head: string | undefined;
  let closure: { rationale: string; authority: string; words: string; owner_ref?: string; dead_end_condition: DeadEndCondition } | undefined;
  if (parent_state === 'open') {
    const cp = validCheckpoint(input.checkpoint, now);
    if (typeof cp !== 'string') return cp;
    next_checkpoint_utc = cp;
    if (forkPath === 'path_a_ruled_finish') {
      const th = input.targetHead ? git(cwd, ['rev-parse', '--verify', '--quiet', `${input.targetHead}^{commit}`])?.toLowerCase() : rev.head;
      if (!th || !SHA40.test(th)) return err('OUTCOME_RECORD_INVALID', 'path_a_ruled_finish requires a valid git commit SHA (--target-head or HEAD)');
      target_head = th;
      const priorA = listRepoOutcomes(cwd, env).filter(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && r.revision.branch === rev.branch);
      if (priorA.some(r => (r.target_head ?? r.revision.head) !== target_head)) return err('OUTCOME_PATH_A_EXHAUSTED', `branch ${rev.branch} already used its single Path A surgical finish (${(priorA[0]!.target_head ?? priorA[0]!.revision.head).slice(0, 12)}); retire the PR and take Path B or Path C`);
    }
  } else {
    const c = validateClosure(cwd, input, existing);
    if ('code' in c) return c;
    closure = c;
  }
  const mechanism = input.mechanism?.trim() || undefined, nextStep = input.nextStep?.trim() || undefined, writeup = input.writeup?.trim() || undefined;
  const secretHit = scanFields({
    parentId, branch: rev.branch, owner, evidence, mechanism, nextStep, writeup, stopRun,
    rationale: closure?.rationale, authority: closure?.authority, words: closure?.words,
    ownerRef: closure?.owner_ref, deadEnd: closure?.dead_end_condition,
  });
  if (secretHit) return secretHit;
  const id = 'o-' + createHash('sha256').update([
    parentId, status, forkPath, owner, next_checkpoint_utc ?? '', evidence, mechanism ?? '', nextStep ?? '',
    target_head ?? '', writeup ?? '', closure?.rationale ?? '', closure?.authority ?? '', closure?.words ?? '',
    closure?.owner_ref ?? '', closure?.dead_end_condition ?? '', rev.branch, rev.head, rev.stop_run ?? '',
    rev.pr_number !== undefined ? String(rev.pr_number) : '',
  ].join('\u0000')).digest('hex').slice(0, 12);
  const dup = existing.find(r => r.id === id);
  const record: OutcomeRecord = dup ?? {
    schema_version: 1, id, recorded_at: now.toISOString(), parent_outcome_id: parentId, outcome_status: status,
    parent_state, path: forkPath, named_owner: owner,
    ...(next_checkpoint_utc ? { next_checkpoint_utc } : {}), preserved_evidence_ref: evidence,
    ...(mechanism ? { mechanism } : {}), ...(nextStep ? { next_step: nextStep } : {}),
    ...(target_head ? { target_head } : {}), ...(writeup ? { writeup_ref: writeup } : {}),
    ...(closure ?? {}), revision: rev,
  };
  if (!dup) {
    try {
      fs.mkdirSync(path.dirname(loc.file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(loc.file, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch (e: unknown) {
      return err('APPROVAL_RECORD_WRITE_FAILED', `local ${loc.file}: ${(e as Error).message}`);
    }
  }
  let mirrorError: RecordError | undefined;
  if (loc.mirror_refused) mirrorError = err('APPROVAL_RECORD_WRITE_FAILED', loc.mirror_refused);
  else if (loc.mirror) {
    try {
      const merged = readOutcomeRows(cwd, env, parentId), tmp = `${loc.mirror}.${process.pid}.tmp`;
      fs.mkdirSync(path.dirname(loc.mirror), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, merged.map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
      fs.renameSync(tmp, loc.mirror);
    } catch (e: unknown) { mirrorError = err('APPROVAL_RECORD_WRITE_FAILED', `mirror ${loc.mirror}: ${(e as Error).message}`); }
  }
  return { record, loc, skipped: Boolean(dup), ...(mirrorError ? { mirrorError } : {}) };
}

export function checkOutcomeRetry(
  cwd: string,
  env: Env,
  opts: { parentId: string; mechanism: string; reproducer: string; base?: string; branch?: string },
): { ok: true; parentId: string; attempt: number; priorRejected: number; mechanism: string; reproducer: string } | RecordError {
  const parentId = opts.parentId.trim(), mechanism = opts.mechanism.trim(), reproducer = opts.reproducer.trim();
  const rows = readOutcomeRows(cwd, env, parentId);
  if (!rows.length) return err('OUTCOME_RECORD_INVALID', `no outcome record found for ${parentId}; record the cap stop first`);
  if (rows.at(-1)!.parent_state === 'closed') return err('OUTCOME_DEAD_END_UNMET', `parent outcome ${parentId} is closed (objective_invalidated); cannot open a retry without explicit owner reopen`);
  if (!mechanism || PLACEHOLDER.test(mechanism) || !ONE_LINE.test(mechanism)) return err('OUTCOME_RECORD_INVALID', '--mechanism must name a distinct hypothesis for Path B');
  if (!reproducer || PLACEHOLDER.test(reproducer) || !ONE_LINE.test(reproducer)) return err('OUTCOME_RECORD_INVALID', '--reproducer must reference the failing test or preserved reproducer');
  const secretHit = scanFields({ mechanism, reproducer });
  if (secretHit) return secretHit;
  const rejected = rows.filter(r => r.outcome_status === 'implementation_rejected');
  if (rejected.some(r => r.mechanism && norm(r.mechanism) === norm(mechanism))) {
    return err('OUTCOME_RECORD_INVALID', `--mechanism ${JSON.stringify(mechanism)} repeats a prior rejected mechanism under ${parentId}; propose a distinct approach`);
  }
  const needFullPatch = rejected.some(r => r.revision.product_patch_id === 'none' && !!r.revision.full_patch_id);
  const cur = captureRevisionFingerprint(cwd, { base: opts.base, branch: opts.branch, needFullPatch });
  if ('code' in cur) return cur;
  for (const r of rejected) {
    if (r.revision.branch === cur.branch) return err('OUTCOME_CAP_RESET_REFUSED', `cannot run Path B on cap-stopped branch ${cur.branch}; retire the PR and start a fresh branch`);
    if (samePatchFingerprint(cur, r.revision)) return err('OUTCOME_CAP_RESET_REFUSED', `branch ${cur.branch} carries the same tree or patch-id as rejected revision ${r.revision.head.slice(0, 12)} under ${parentId}; opening a fresh PR with identical code cannot reset the two-round cap`);
  }
  return { ok: true, parentId, attempt: rejected.length + 1, priorRejected: rejected.length, mechanism, reproducer };
}

export function checkOutcomeDispatchGuard(
  cwd: string,
  env: Env,
  rev: { branch: string; head: string; tree: string },
  opts: { base?: string; nextStep?: string } = {},
): OutcomeDispatchGuard {
  const outcomes = listRepoOutcomes(cwd, env);
  if (!outcomes.length) return { blocked: false };
  const priorA = outcomes.filter(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && r.revision.branch === rev.branch);
  const firstTarget = priorA[0] ? (priorA[0].target_head ?? priorA[0].revision.head) : undefined;
  if (firstTarget && firstTarget !== rev.head) {
    const reason = `OUTCOME_PATH_A_EXHAUSTED: branch ${rev.branch} already used its single Path A surgical finish at ${firstTarget.slice(0, 12)} (parent=${priorA[0]!.parent_outcome_id}); retire the PR for Path B or close with Path C`;
    return {
      blocked: true, code: 'OUTCOME_PATH_A_EXHAUSTED', reason,
      lines: [
        reason,
        `STOP_RECORD: branch=${rev.branch} head=${rev.head} tree=${rev.tree} reason=OUTCOME_PATH_A_EXHAUSTED`,
        `OUTCOME_NEXT: Path B (retire PR + reproducer-first retry via gstack-approvals outcome check-retry --parent ${priorA[0]!.parent_outcome_id}) | Path C (explicit close via gstack-approvals outcome close)`,
      ],
    };
  }
  const retiredB = outcomes.find(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_b_reproducer_retry' && r.revision.head !== 'plan-only' && r.revision.branch === rev.branch);
  if (retiredB) {
    const reason = `OUTCOME_CAP_RESET_REFUSED: branch ${rev.branch} was retired for Path B under parent=${retiredB.parent_outcome_id} (rejected revision ${retiredB.revision.head.slice(0, 12)}); start a fresh branch instead of continuing on the retired branch`;
    return {
      blocked: true, code: 'OUTCOME_CAP_RESET_REFUSED', reason,
      lines: [
        reason,
        `STOP_RECORD: branch=${rev.branch} head=${rev.head} tree=${rev.tree} reason=OUTCOME_CAP_RESET_REFUSED`,
        `OUTCOME_NEXT: start a fresh branch with a distinct mechanism backed by the preserved reproducer (${retiredB.preserved_evidence_ref}) and verify with gstack-approvals outcome check-retry --parent ${retiredB.parent_outcome_id}`,
      ],
    };
  }
  const otherStopped = outcomes.filter(r =>
    r.outcome_status === 'implementation_rejected' && r.revision.head !== 'plan-only'
    && (r.revision.branch !== rev.branch || r.path !== 'path_a_ruled_finish'));
  const needFullPatch = otherStopped.some(r => r.revision.product_patch_id === 'none' && !!r.revision.full_patch_id);
  let liveFp: RevisionFingerprint | RecordError | null = null;
  for (const r of otherStopped) {
    let matched = SHA40.test(r.revision.tree) && r.revision.tree.toLowerCase() === rev.tree.toLowerCase();
    if (!matched && (SHA40.test(r.revision.product_patch_id) || (r.revision.product_patch_id === 'none' && !!r.revision.full_patch_id))) {
      liveFp ??= captureRevisionFingerprint(cwd, { base: opts.base, branch: rev.branch, head: rev.head, needFullPatch });
      if ('code' in liveFp) {
        const reason = `OUTCOME_CAP_RESET_REFUSED: unable to verify branch ${rev.branch} (${rev.head.slice(0, 12)}) against rejected revision ${r.revision.head.slice(0, 12)} (parent=${r.parent_outcome_id}): ${liveFp.message}`;
        return {
          blocked: true, code: 'OUTCOME_CAP_RESET_REFUSED', reason,
          lines: [
            reason,
            `STOP_RECORD: branch=${rev.branch} head=${rev.head} tree=${rev.tree} reason=OUTCOME_CAP_RESET_REFUSED`,
            `OUTCOME_NEXT: fetch the base branch or pass a valid --base so cap-reset verification can run against parent=${r.parent_outcome_id}`,
          ],
        };
      }
      matched = samePatchFingerprint(liveFp, r.revision);
    }
    if (matched) {
      const reason = `OUTCOME_CAP_RESET_REFUSED: branch ${rev.branch} (${rev.head.slice(0, 12)}) matches cap-stopped revision ${r.revision.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id}); fresh PRs with the same code cannot reset the two-round cap`;
      return {
        blocked: true, code: 'OUTCOME_CAP_RESET_REFUSED', reason,
        lines: [
          reason,
          `STOP_RECORD: branch=${rev.branch} head=${rev.head} tree=${rev.tree} reason=OUTCOME_CAP_RESET_REFUSED`,
          `OUTCOME_NEXT: implement a distinct mechanism backed by the preserved reproducer (${r.preserved_evidence_ref}) and verify with gstack-approvals outcome check-retry --parent ${r.parent_outcome_id}`,
        ],
      };
    }
  }
  return { blocked: false };
}
