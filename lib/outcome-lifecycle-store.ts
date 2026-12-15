/**
 * outcome-lifecycle-store — Storage, mirror containment, fail-closed JSONL I/O,
 * normalized secret scanning, repo-wide locking, and git fingerprinting
 * for the two-level anti-shelving parent outcome lifecycle (lib/outcome-lifecycle.ts).
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchKey, captainApprovalsDir, type Env, type RecordError } from './approval-record';
import { capyDriveFolder } from './autoplan-checkpoint';
import { outermostProjectRoot, outermostRemoteRepo, readVersionedSlugCache, sanitizeSlug, slugFromEnvironment } from './bin-context';
import { appendJsonl } from './jsonl-store';
import { normalizeWithMap, scan, type Finding } from './redact-engine';
import { remoteSlug } from './remote-identity';
import type { ResultCodeName } from './result-codes';
import { OWNER_REF } from './ruled-notes';
import { patchId, productPatchAgainstBase, productRules } from './ship-receipt-patch';
import { withGateLock } from './ship-run-record';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

export const OUTCOME_STATUSES = ['implementation_rejected', 'temporarily_blocked', 'objective_invalidated'] as const;
export type OutcomeStatus = typeof OUTCOME_STATUSES[number];
export const CAP_FORK_PATHS = ['path_a_ruled_finish', 'path_b_reproducer_retry', 'path_c_abandon_supersede'] as const;
export type CapForkPath = typeof CAP_FORK_PATHS[number];
export const DEAD_END_KINDS = ['empirical_falsification', 'two_failed_mechanisms', 'owner_cancelled'] as const;
export type DeadEndCondition = typeof DEAD_END_KINDS[number] | `superseded_by:${string}`;

export type OutcomeReason =
  | 'outcome_record_invalid'
  | 'outcome_cap_reset_refused'
  | 'outcome_path_a_exhausted'
  | 'outcome_abandon_unapproved'
  | 'outcome_dead_end_unmet';

export interface OutcomeError extends RecordError {
  reason?: OutcomeReason;
}

export interface RevisionFingerprint {
  branch: string;
  head: string;
  tree: string;
  product_patch_id: string;
  full_patch_id?: string;
  rounds: number;
  cap: number;
  stop_run?: string;
  pr_number?: number;
}

export interface OutcomeRecord {
  schema_version: 1;
  id: string;
  recorded_at: string;
  parent_outcome_id: string;
  outcome_status: OutcomeStatus;
  parent_state: 'open' | 'closed';
  path: CapForkPath;
  named_owner: string;
  next_checkpoint_utc?: string;
  preserved_evidence_ref: string;
  mechanism?: string;
  next_step?: string;
  target_head?: string;
  rationale?: string;
  authority?: string;
  words?: string;
  owner_ref?: string;
  dead_end_condition?: DeadEndCondition;
  writeup_ref?: string;
  revision: RevisionFingerprint;
  stopped_revision?: RevisionFingerprint;
}

export interface OutcomeLocation {
  file: string;
  mirror?: string;
  read_also: string[];
  dir: string;
  mirrorDir?: string;
  readAlsoDirs: string[];
  mirror_refused?: string;
  slug: string;
}

export interface OutcomeInput {
  parentId: string;
  status: string;
  path: string;
  owner: string;
  checkpoint?: string;
  evidence: string;
  mechanism?: string;
  nextStep?: string;
  targetHead?: string;
  rationale?: string;
  authority?: string;
  words?: string;
  ownerRef?: string;
  deadEnd?: string;
  writeup?: string;
  stopKind?: 'code' | 'plan';
  stopRun?: string;
  prNumber?: number;
  rounds?: number;
  cap?: number;
  base?: string;
  branch?: string;
}

export interface ResolvedBaseInfo {
  baseRef: string;
  resolvedBase: string;
  baseCommit: string;
}

export const SHA40 = /^[0-9a-f]{40,64}$/i;
export const SHA_ARG = /^[0-9a-f]{7,64}$/i;
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._#:/-]{1,119}$/;
export const STOP_RUN_RE = /^[\w.:-]{1,120}$/;

const EPOCH_SEC = '(?:1[5-9]\\d{8}|2\\d{9})';
const SESSION_RUN_ID = new RegExp(`^\\d{1,7}-${EPOCH_SEC}-(?:[0-9a-f]{8}|\\d{1,8})$`, 'i');
const PR_SHA_RUN_ID = /^[1-9]\d*-[0-9a-f]{7,12}$/i;
const SHIP_DATE_RUN_ID = /^ship-[1-9]\d*-\d{8}(?:-[A-Za-z0-9]{1,16})?$/i;
const COMPACT_TS = '(?:19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])(?:[01]\\d|2[0-3])[0-5]\\d[0-5]\\d';
const MINTED_AUTOPLAN_ID = new RegExp(`^[A-Za-z0-9._-]{1,64}-(${COMPACT_TS}|(?:19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])-(?:[01]\\d|2[0-3])[0-5]\\d[0-5]\\d)$`);
const OWNER_REF_TIME = new RegExp(`^(?:${EPOCH_SEC}(?:\\d{3})?|\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?:Z|[+-]\\d{2}:?\\d{2})?)$`);
const COMMIT_SHA_RE = /(?:(?:^|[^\w-])(?:commit|head|tree|sha|rev|revision)[=: ]+|(?:^|[\s(\[])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@)([0-9a-f]{12,64})(?=$|[\s:,;)\]])|^([0-9a-f]{12})(?=:)|\b([0-9a-f]{40,64})\b/gi;
const LEDGER_REPAIR_DOC = 'crew/docs/troubleshooting.md#artifact-malformed-jsonl';
const UNSAFE_GIT_REF_CHARS = /[\s\x00-\x1f\x7f~^:?*\\\[]|\.\.|@\{/;

export const outcomeErr = (code: ResultCodeName, message: string, reason?: OutcomeReason): OutcomeError =>
  reason ? { code, message, reason } : { code, message };

export const isSafeGitArg = (s: string): boolean => Boolean(s && !s.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(s));

export const isSyntheticBranch = (branch: string | undefined): boolean => {
  const b = branch?.trim();
  return !b || b === 'HEAD' || b === 'unknown' || /^detached-[0-9a-f]{7,64}$/i.test(b);
};

export const gitOut = (cwd: string, args: string[]): string | null => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
};

export const isAncestorCommit = (cwd: string, ancestor: string, descendant: string): boolean =>
  SHA40.test(ancestor) && SHA40.test(descendant)
  && spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, timeout: 15_000 }).status === 0;

export const isUnmergedAncestor = (cwd: string, baseCommit: string | undefined, ancestor: string, descendant: string): boolean => {
  if (!isAncestorCommit(cwd, ancestor, descendant)) return false;
  if (baseCommit && isAncestorCommit(cwd, ancestor, baseCommit)) return false;
  return true;
};

const contained = (root: string, file: string): boolean => {
  const rel = path.relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

export const resolvedTarget = (p: string): string => {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
    catch { if (path.dirname(cur) === cur) return path.resolve(p); rest.push(path.basename(cur)); }
  }
};

interface SafeSpan { from: number; to: number; allowCard: boolean }

function safeDigitSpans(field: string, v: string): SafeSpan[] {
  if (field === 'stopRun') {
    if (SESSION_RUN_ID.test(v)) return [{ from: 0, to: v.length, allowCard: true }];
    if (PR_SHA_RUN_ID.test(v) || SHIP_DATE_RUN_ID.test(v)) return [{ from: 0, to: v.length, allowCard: false }];
    const m = MINTED_AUTOPLAN_ID.exec(v);
    if (m?.[1]) {
      const ts = m[1];
      return [{ from: v.length - ts.length, to: v.length, allowCard: false }];
    }
  }
  if (field === 'ownerRef' && OWNER_REF.test(v)) {
    const colon = v.indexOf(':');
    const tail = colon >= 0 ? v.slice(colon + 1) : '';
    if (colon >= 0 && OWNER_REF_TIME.test(tail)) return [{ from: colon + 1, to: v.length, allowCard: /^\d{13}$/.test(tail) }];
  }
  if (field === 'evidence' || field === 'reproducer' || field === 'writeup') {
    const spans: SafeSpan[] = [];
    for (const m of v.matchAll(COMMIT_SHA_RE)) {
      const tok = m[1] ?? m[2] ?? m[3];
      if (!tok || m.index === undefined) continue;
      const start = m.index + m[0].lastIndexOf(tok);
      spans.push({ from: start, to: start + tok.length, allowCard: Boolean(m[3]) });
    }
    return spans;
  }
  return [];
}

const cardEnd = (line: string, col: number): number => {
  const re = /\b(?:\d[ -]?){13,19}\b/y;
  re.lastIndex = col - 1;
  return re.exec(line) ? re.lastIndex : Infinity;
};

const phoneEnd = (line: string, col: number): number => {
  const re = /[+\d(][\d(). -]*/y;
  re.lastIndex = col - 1;
  const m = re.exec(line);
  return m ? (col - 1) + m[0].replace(/[^\d]+$/, '').length : Infinity;
};

/** Secret-scan all outcome fields with normalized-text parity; obfuscated inputs get zero PII exemptions. */
export function scanOutcomeFields(fields: Record<string, string | undefined>): OutcomeError | null {
  for (const [k, v] of Object.entries(fields)) {
    if (!v) continue;
    const s = scan(v);
    const { normalized } = normalizeWithMap(v);
    const spans = normalized === v ? safeDigitSpans(k, normalized) : [];
    const isExemptPii = (f: Finding) => {
      if (f.line !== 1 || !spans.length) return false;
      if (f.id === 'pii.phone.e164') {
        const end = phoneEnd(normalized, f.col);
        return spans.some(sp => f.col - 1 >= sp.from && end <= sp.to);
      }
      if (f.id === 'pii.cc') {
        const end = cardEnd(normalized, f.col);
        return spans.some(sp => sp.allowCard && f.col - 1 >= sp.from && end <= sp.to);
      }
      return false;
    };
    const hits = s.findings.filter(f => (f.severity === 'HIGH' || f.severity === 'MEDIUM') && !isExemptPii(f));
    if (s.oversize || hits.length) {
      return outcomeErr('APPROVAL_RECORD_SECRET', `field ${k}: ${s.oversize ? 'oversize input' : [...new Set(hits.map(f => f.id))].join(', ')}`);
    }
  }
  return null;
}

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isOptNonEmptyStr = (v: unknown): boolean => v === undefined || isNonEmptyStr(v);
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function isValidRevisionFingerprint(v: unknown): v is RevisionFingerprint {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const rev = v as Record<string, unknown>;
  if ('base_ref' in rev && rev.base_ref !== undefined) return false;
  if (!isNonEmptyStr(rev.branch) || !isNonEmptyStr(rev.head) || !isNonEmptyStr(rev.tree) || !isNonEmptyStr(rev.product_patch_id)) return false;
  if (rev.head === 'plan-only') {
    if (rev.tree !== 'plan-only' || rev.product_patch_id !== 'plan-only' || rev.full_patch_id !== undefined) return false;
  } else {
    if (!SHA40.test(rev.head) || !SHA40.test(rev.tree)) return false;
    if (rev.product_patch_id !== 'none' && !SHA40.test(rev.product_patch_id)) return false;
    if (rev.full_patch_id !== undefined && (typeof rev.full_patch_id !== 'string' || !SHA40.test(rev.full_patch_id))) return false;
  }
  if (rev.stop_run !== undefined && (typeof rev.stop_run !== 'string' || !STOP_RUN_RE.test(rev.stop_run))) return false;
  if (rev.pr_number !== undefined && !isNonNegInt(rev.pr_number)) return false;
  if (!isNonNegInt(rev.rounds) || !isNonNegInt(rev.cap)) return false;
  return true;
}

export const recordRevisions = (r: OutcomeRecord): RevisionFingerprint[] =>
  r.stopped_revision && r.stopped_revision.head !== 'plan-only' ? [r.revision, r.stopped_revision] : [r.revision];

export function isValidOutcomeRecord(r: unknown): r is OutcomeRecord {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  const o = r as Record<string, unknown>;
  if (o.schema_version !== 1) return false;
  if (!isNonEmptyStr(o.id) || !isNonEmptyStr(o.recorded_at) || !Number.isFinite(Date.parse(o.recorded_at))) return false;
  if (!isNonEmptyStr(o.parent_outcome_id) || !ID_RE.test(o.parent_outcome_id) || !isNonEmptyStr(o.named_owner) || !isNonEmptyStr(o.preserved_evidence_ref)) return false;
  if (typeof o.outcome_status !== 'string' || !(OUTCOME_STATUSES as readonly string[]).includes(o.outcome_status)) return false;
  if (o.parent_state !== 'open' && o.parent_state !== 'closed') return false;
  if (typeof o.path !== 'string' || !(CAP_FORK_PATHS as readonly string[]).includes(o.path)) return false;
  const isClosedStatus = o.outcome_status === 'objective_invalidated';
  if (isClosedStatus !== (o.parent_state === 'closed') || isClosedStatus !== (o.path === 'path_c_abandon_supersede')) return false;
  if (o.outcome_status === 'temporarily_blocked' && o.path === 'path_a_ruled_finish') return false;
  if (!isOptNonEmptyStr(o.next_checkpoint_utc) || !isOptNonEmptyStr(o.mechanism) || !isOptNonEmptyStr(o.next_step) || !isOptNonEmptyStr(o.target_head)) return false;
  if (!isOptNonEmptyStr(o.rationale) || !isOptNonEmptyStr(o.authority) || !isOptNonEmptyStr(o.words) || !isOptNonEmptyStr(o.owner_ref)) return false;
  if (!isOptNonEmptyStr(o.dead_end_condition) || !isOptNonEmptyStr(o.writeup_ref)) return false;
  if (typeof o.owner_ref === 'string' && !OWNER_REF.test(o.owner_ref)) return false;
  if (o.parent_state === 'open') {
    if (!isNonEmptyStr(o.next_checkpoint_utc) || !Number.isFinite(Date.parse(o.next_checkpoint_utc))) return false;
    if (o.rationale !== undefined || o.authority !== undefined || o.words !== undefined || o.dead_end_condition !== undefined) return false;
  }
  if (o.outcome_status === 'temporarily_blocked' && !isNonEmptyStr(o.next_step)) return false;
  if (o.path === 'path_a_ruled_finish') {
    if (typeof o.target_head !== 'string' || !SHA40.test(o.target_head)) return false;
  } else if (o.target_head !== undefined) {
    return false;
  }
  if (o.parent_state === 'closed') {
    if (o.next_checkpoint_utc !== undefined || o.target_head !== undefined) return false;
    if (!isNonEmptyStr(o.rationale) || !isNonEmptyStr(o.authority) || !isNonEmptyStr(o.words) || !isNonEmptyStr(o.dead_end_condition)) return false;
    const isSup = o.dead_end_condition.startsWith('superseded_by:');
    const supTarget = isSup ? o.dead_end_condition.slice('superseded_by:'.length) : '';
    if (!(DEAD_END_KINDS as readonly string[]).includes(o.dead_end_condition) && !(isSup && ID_RE.test(supTarget) && supTarget !== o.parent_outcome_id)) return false;
  }
  if (!isValidRevisionFingerprint(o.revision)) return false;
  if (o.path === 'path_a_ruled_finish' && o.revision.head === 'plan-only') return false;
  if (o.stopped_revision !== undefined) {
    if (!isValidRevisionFingerprint(o.stopped_revision) || o.stopped_revision.head === 'plan-only') return false;
  }
  return true;
}

export const isOutcomeClosed = (rows: readonly OutcomeRecord[]): boolean =>
  rows.some(r => r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated');

export const effectiveParentState = (rows: readonly OutcomeRecord[]): 'none' | 'open' | 'closed' =>
  !rows.length ? 'none' : isOutcomeClosed(rows) ? 'closed' : 'open';

export const effectiveLatestOutcome = (rows: readonly OutcomeRecord[]): OutcomeRecord | null => {
  if (!rows.length) return null;
  const closed = rows.find(r => r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated');
  return closed ?? rows.at(-1)!;
};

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
  const { url: outerUrl } = outermostRemoteRepo(cwd);
  const rs = remoteSlug(outerUrl || gitOut(cwd, ['remote', 'get-url', 'origin']) || '');
  if (rs && rs !== '.' && rs !== '..' && !rs.includes('/')) return rs;
  const outerRoot = outermostProjectRoot(cwd);
  if (outerRoot) {
    const ob = sanitizeSlug(path.basename(outerRoot));
    if (ob && ob !== '.' && ob !== '..') return ob;
  }
  const common = gitOut(cwd, ['rev-parse', '--git-common-dir']);
  const abs = common ? path.resolve(cwd, common) : '';
  const base = abs && path.basename(abs) === '.git' ? sanitizeSlug(path.basename(path.dirname(abs))) : '';
  return (base && base !== '.' && base !== '..' ? base : sanitizeSlug(path.basename(gitOut(cwd, ['rev-parse', '--show-toplevel']) || cwd))) || 'unknown';
}

function siblingOutcomesFromApprovals(approvalsDir: string | undefined, env: Env): string | undefined {
  if (!approvalsDir || env.GSTACK_APPROVALS_MIRROR === '0') return undefined;
  if (!path.isAbsolute(approvalsDir)) return undefined;
  const clean = path.resolve(approvalsDir);
  if (path.basename(clean) !== 'approvals') return undefined;
  const parent = path.dirname(clean);
  const resolvedParent = resolvedTarget(parent);
  if (resolvedParent === resolvedTarget(os.tmpdir()) || resolvedParent === path.parse(resolvedParent).root) return undefined;
  return path.join(parent, 'outcomes');
}

export function locateOutcomesRoot(
  cwd: string,
  env: Env = process.env,
  write = false,
): { dir: string; mirrorDir?: string; readAlsoDirs: string[]; mirror_refused?: string; slug: string } | OutcomeError {
  const stateRoot = resolveStateRoot(env);
  const slug = resolveOutcomeSlug(stateRoot, cwd, env, write);
  const dir = path.join(stateRoot, 'projects', slug, 'outcomes');
  if (!contained(stateRoot, dir)) return outcomeErr('APPROVAL_RECORD_INVALID', `outcomes path escapes state root: ${dir}`, 'outcome_record_invalid');
  const top = gitOut(cwd, ['rev-parse', '--show-toplevel']) ?? undefined;
  const rawRoots: string[] = [];
  const pushRoot = (r: string | undefined) => { if (r && !rawRoots.includes(r)) rawRoots.push(r); };
  pushRoot(env.GSTACK_OUTCOMES_DIR || undefined);
  pushRoot(siblingOutcomesFromApprovals(env.GSTACK_APPROVALS_DIR, env));
  if (env.GSTACK_CAPY === '1' && env.GSTACK_APPROVALS_MIRROR !== '0') {
    const capApprovals = captainApprovalsDir(env);
    if (capApprovals) pushRoot(path.join(path.dirname(capApprovals), 'outcomes'));
    const folder = capyDriveFolder(env, top ? path.basename(top) : undefined);
    if (folder) pushRoot(path.join(path.dirname(folder), 'outcomes'));
  }
  for (const r of rawRoots) {
    if (!contained(r, path.join(r, slug))) return outcomeErr('APPROVAL_RECORD_INVALID', `outcomes mirror escapes ${r}`, 'outcome_record_invalid');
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

export function locateOutcome(cwd: string, env: Env, parentId: string, write = false): OutcomeLocation | OutcomeError {
  if (!ID_RE.test(parentId.trim())) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `invalid --parent ${JSON.stringify(parentId)}; expected 2-120 safe identifier chars`, 'outcome_record_invalid');
  }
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

export function readJsonlStrict(file: string | undefined): { rows: OutcomeRecord[]; error?: string } {
  if (!file) return { rows: [] };
  let text: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { rows: [], error: `${file} is not a regular file (repair: ${LEDGER_REPAIR_DOC})` };
    text = fs.readFileSync(file, 'utf8');
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { rows: [] };
    return { rows: [], error: `${file}: ${code ?? (e as Error).message} (repair: ${LEDGER_REPAIR_DOC})` };
  }
  const out: OutcomeRecord[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch {
      return { rows: [], error: `ARTIFACT_MALFORMED_JSONL: ${file}:${i + 1} is not valid JSON (repair: ${LEDGER_REPAIR_DOC})` };
    }
    if (!isValidOutcomeRecord(parsed)) {
      return { rows: [], error: `ARTIFACT_MALFORMED_JSONL: ${file}:${i + 1} failed outcome record schema validation (repair: ${LEDGER_REPAIR_DOC})` };
    }
    out.push(parsed);
  }
  return { rows: out };
}

export function readOutcomeRowsFromLoc(loc: OutcomeLocation): { rows: OutcomeRecord[]; error?: string } {
  const byId = new Map<string, OutcomeRecord>();
  for (const src of [...loc.read_also.slice().reverse(), loc.mirror, loc.file]) {
    const r = readJsonlStrict(src);
    if (r.error) return { rows: [], error: r.error };
    for (const row of r.rows) byId.set(row.id, row);
  }
  return { rows: [...byId.values()].sort((a, b) => a.recorded_at.localeCompare(b.recorded_at)) };
}

export function readOutcomeRowsStrict(cwd: string, env: Env, parentId: string): { rows: OutcomeRecord[]; error?: string } {
  const loc = locateOutcome(cwd, env, parentId);
  if ('code' in loc) return { rows: [], error: loc.message };
  return readOutcomeRowsFromLoc(loc);
}

export function readOutcomesInDirStrict(dir: string | undefined): { rows: OutcomeRecord[]; error?: string } {
  if (!dir) return { rows: [] };
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { rows: [] };
    return { rows: [], error: `${dir}: ${code ?? (e as Error).message} (repair: ${LEDGER_REPAIR_DOC})` };
  }
  const byId = new Map<string, OutcomeRecord>();
  for (const ent of entries) {
    if (!ent.name.endsWith('.jsonl')) continue;
    const r = readJsonlStrict(path.join(dir, ent.name));
    if (r.error) return { rows: [], error: r.error };
    for (const row of r.rows) byId.set(row.id, row);
  }
  return { rows: [...byId.values()].sort((a, b) => a.recorded_at.localeCompare(b.recorded_at)) };
}

export function listRepoOutcomesStrict(cwd: string, env: Env = process.env): { rows: OutcomeRecord[]; error?: string } {
  const root = locateOutcomesRoot(cwd, env);
  if ('code' in root) return { rows: [], error: root.message };
  const dirs = [...root.readAlsoDirs.slice().reverse(), root.mirrorDir, root.dir].filter((d): d is string => !!d);
  const byId = new Map<string, OutcomeRecord>();
  for (const d of dirs) {
    const r = readOutcomesInDirStrict(d);
    if (r.error) return { rows: [], error: r.error };
    for (const row of r.rows) byId.set(row.id, row);
  }
  return { rows: [...byId.values()].sort((a, b) => a.recorded_at.localeCompare(b.recorded_at)) };
}

function withDirLock<T>(lockPath: string, fn: () => T, waitMs = 15_000): T | OutcomeError {
  try { fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 }); }
  catch (e: unknown) { return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `${lockPath}: ${(e as Error).message}`); }
  const until = Date.now() + waitMs;
  for (;;) {
    try { fs.mkdirSync(lockPath); break; } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `${lockPath}: ${(e as Error).message}`);
      let st: fs.Stats | null = null;
      try { st = fs.lstatSync(lockPath); } catch (le: unknown) {
        if ((le as NodeJS.ErrnoException)?.code !== 'ENOENT') return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `${lockPath}: ${(le as Error).message}`);
      }
      if (st && !st.isDirectory()) return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `${lockPath} is not a lock directory`);
      if (st && Date.now() - st.mtimeMs > 60_000) {
        try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch {}
        continue;
      }
      if (Date.now() > until) return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `${lockPath} is held; another outcome writer is active`);
      Bun.sleepSync(100);
    }
  }
  try { return fn(); } finally { fs.rmSync(lockPath, { recursive: true, force: true }); }
}

/** Acquire local repo lock and repo-wide mirrorDir/.gstack-outcome.lock in one canonical order. */
export function withOutcomeWriteLocks<T>(cwd: string, loc: OutcomeLocation, fn: () => T): T | OutcomeError {
  const localLock = path.join(loc.dir, '.gstack-outcome.lock');
  const mirrorLock = loc.mirrorDir && !loc.mirror_refused && resolvedTarget(loc.mirrorDir) !== resolvedTarget(loc.dir)
    ? path.join(loc.mirrorDir, '.gstack-outcome.lock')
    : undefined;
  const runBody = () => (mirrorLock ? withDirLock(mirrorLock, fn) : fn());
  const runUnderLocal = () => withDirLock(localLock, runBody);
  if (!gitOut(cwd, ['rev-parse', '--git-common-dir'])) return runUnderLocal();
  return withGateLock(cwd, runUnderLocal);
}

export function writeMirrorAtomic(mirror: string, rows: readonly OutcomeRecord[]): OutcomeError | undefined {
  if (!rows.length) return undefined;
  const tmp = `${mirror}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(mirror), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, rows.map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, mirror);
    return undefined;
  } catch (e: unknown) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `mirror ${mirror}: ${(e as Error).message}`);
  }
}

export function appendOutcomeLocal(file: string, record: OutcomeRecord): OutcomeError | undefined {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    appendJsonl(file, record, { mode: 0o600 });
    return undefined;
  } catch (e: unknown) {
    return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `local ${file}: ${(e as Error).message}`);
  }
}

export function resolveOutcomeBase(repoRoot: string, explicitBase?: string): ResolvedBaseInfo | OutcomeError {
  let explicitNorm: string | undefined;
  let explicitCandidates: string[] | undefined;
  if (explicitBase !== undefined) {
    const raw = explicitBase.trim();
    if (!raw || raw.startsWith('-') || UNSAFE_GIT_REF_CHARS.test(raw)) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `invalid --base ${JSON.stringify(explicitBase)}; expected a branch name`, 'outcome_record_invalid');
    }
    let kind: 'remote' | 'local' | 'origin' | 'bare' = 'bare';
    let name = raw;
    if (raw.startsWith('refs/remotes/origin/')) { kind = 'remote'; name = raw.slice('refs/remotes/origin/'.length); }
    else if (raw.startsWith('refs/heads/')) { kind = 'local'; name = raw.slice('refs/heads/'.length); }
    else if (raw.startsWith('origin/')) { kind = 'origin'; name = raw.slice('origin/'.length); }
    else if (raw.startsWith('refs/')) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `invalid --base ${JSON.stringify(explicitBase)}; use a branch name under refs/heads/ or refs/remotes/origin/`, 'outcome_record_invalid');
    }
    if (!name || name === 'HEAD' || name.startsWith('-') || !gitOut(repoRoot, ['check-ref-format', '--branch', name])) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `invalid --base branch name ${JSON.stringify(explicitBase)}`, 'outcome_record_invalid');
    }
    explicitNorm = name;
    explicitCandidates = kind === 'remote'
      ? [`refs/remotes/origin/${name}`]
      : kind === 'local'
        ? [`refs/heads/${name}`]
        : [`refs/remotes/origin/${name}`, `refs/heads/${name}`];
  }

  let candidates: Array<{ ref: string; name: string }>;
  if (explicitCandidates && explicitNorm) {
    candidates = explicitCandidates.map(ref => ({ ref, name: explicitNorm! }));
  } else {
    const names: string[] = [];
    const oh = gitOut(repoRoot, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
    if (oh?.startsWith('refs/remotes/origin/')) {
      const n = oh.slice('refs/remotes/origin/'.length).trim();
      if (n && n !== 'HEAD') names.push(n);
    }
    const cfg = gitOut(repoRoot, ['config', '--local', '--get', 'init.defaultBranch'])?.trim();
    if (cfg && cfg !== 'HEAD' && gitOut(repoRoot, ['check-ref-format', '--branch', cfg])) names.push(cfg);
    names.push('main', 'master');
    candidates = [...new Map<string, { ref: string; name: string }>(
      names.flatMap((n): Array<[string, { ref: string; name: string }]> => [
        [`refs/remotes/origin/${n}`, { ref: `refs/remotes/origin/${n}`, name: n }],
        [`refs/heads/${n}`, { ref: `refs/heads/${n}`, name: n }],
      ]),
    ).values()];
  }

  const batch = spawnSync('git', ['cat-file', '--batch-check=%(objecttype) %(objectname)'], {
    cwd: repoRoot,
    input: candidates.map(c => `${c.ref}^{commit}`).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 15_000,
  });
  const lines = batch.status === 0 ? (batch.stdout ?? '').split('\n') : [];
  for (let i = 0; i < candidates.length; i++) {
    const parts = (lines[i] ?? '').trim().split(' ');
    if (parts[0] === 'commit' && parts[1] && SHA40.test(parts[1])) {
      return { baseRef: candidates[i]!.ref, resolvedBase: candidates[i]!.name, baseCommit: parts[1].toLowerCase() };
    }
  }
  return outcomeErr('APPROVAL_RECORD_INVALID', explicitNorm
    ? `unable to resolve explicit --base ${JSON.stringify(explicitBase!.trim())}`
    : `unable to resolve base branch (tried ${candidates.map(c => c.ref).join(', ')}); fetch the base or pass --base <ref>`,
    'outcome_record_invalid');
}

export function captureRevisionFingerprint(
  cwd: string,
  opts: {
    stopKind?: 'code' | 'plan'; base?: string; branch?: string; head?: string; rounds?: number; cap?: number;
    stopRun?: string; prNumber?: number; needFullPatch?: boolean; requireNonEmptyBranch?: boolean; refuseBaseBranch?: boolean;
  } = {},
): RevisionFingerprint | OutcomeError {
  if (opts.stopKind === 'plan') {
    return {
      branch: opts.branch?.trim() || 'plan-only', head: 'plan-only', tree: 'plan-only', product_patch_id: 'plan-only',
      rounds: opts.rounds ?? 2, cap: opts.cap ?? 2,
      ...(opts.stopRun ? { stop_run: opts.stopRun } : {}), ...(opts.prNumber !== undefined ? { pr_number: opts.prNumber } : {}),
    };
  }
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!repoRoot) return outcomeErr('APPROVAL_RECORD_INVALID', 'code outcome record must run inside a git repository (or pass --stop-kind plan)', 'outcome_record_invalid');
  const currentBranch = gitOut(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const explicitBranch = opts.branch?.trim();
  if (explicitBranch !== undefined && explicitBranch !== '') {
    if (!isSafeGitArg(explicitBranch) || !gitOut(repoRoot, ['check-ref-format', '--branch', explicitBranch])) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `invalid branch name for --branch ${JSON.stringify(explicitBranch)}`, 'outcome_record_invalid');
    }
  }
  let head: string | null = null;
  if (opts.head) {
    if (!isSafeGitArg(opts.head)) return outcomeErr('APPROVAL_RECORD_INVALID', `invalid commit ref ${JSON.stringify(opts.head)}`, 'outcome_record_invalid');
    head = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${opts.head}^{commit}`])?.toLowerCase() ?? null;
  } else if (explicitBranch) {
    const ref = [`refs/heads/${explicitBranch}`, `refs/remotes/origin/${explicitBranch}`]
      .find(r => gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]));
    if (!ref) return outcomeErr('APPROVAL_RECORD_INVALID', `unable to resolve branch ${JSON.stringify(explicitBranch)} under refs/heads/ or refs/remotes/origin/`, 'outcome_record_invalid');
    head = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.toLowerCase() ?? null;
  } else {
    head = gitOut(repoRoot, ['rev-parse', 'HEAD'])?.toLowerCase() ?? null;
  }
  const tree = head ? gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() ?? null : null;
  if (!head || !tree || !SHA40.test(head) || !SHA40.test(tree)) return outcomeErr('APPROVAL_RECORD_INVALID', 'unable to resolve git commit and tree', 'outcome_record_invalid');
  const branch = explicitBranch || currentBranch || `detached-${head.slice(0, 12)}`;
  const baseInfo = resolveOutcomeBase(repoRoot, opts.base);
  if ('code' in baseInfo) return baseInfo;
  const { baseRef, resolvedBase, baseCommit } = baseInfo;
  if ((opts.requireNonEmptyBranch || opts.refuseBaseBranch) && (branch === resolvedBase || (!explicitBranch && !currentBranch && head === baseCommit))) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `refusing code outcome operation on base branch ${resolvedBase}; pass --branch <feature-branch> (or --stop-kind plan)`, 'outcome_record_invalid');
  }
  const mb = gitOut(repoRoot, ['merge-base', baseRef, head]);
  if (!mb) return outcomeErr('APPROVAL_RECORD_INVALID', `unable to compute merge-base between ${resolvedBase} and ${head.slice(0, 12)}`, 'outcome_record_invalid');
  if (opts.requireNonEmptyBranch && mb.toLowerCase() === head.toLowerCase()) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `branch ${branch} has an empty diff against ${resolvedBase}; pass --branch <stopped-branch> with the stopped commits (or --stop-kind plan)`, 'outcome_record_invalid');
  }
  let product_patch_id = 'none';
  let full_patch_id: string | undefined;
  const p = productPatchAgainstBase(repoRoot, productRules(repoRoot, resolvedBase, []), baseRef, head);
  if (typeof p !== 'string') return outcomeErr('APPROVAL_RECORD_INVALID', `failed to compute product patch-id against ${resolvedBase}: ${p.error}`, 'outcome_record_invalid');
  if (p) product_patch_id = p.toLowerCase();
  if (product_patch_id === 'none' || opts.needFullPatch) {
    const full = patchId(repoRoot, mb, head, ['.']);
    if (typeof full !== 'string') return outcomeErr('APPROVAL_RECORD_INVALID', `failed to compute full patch-id against ${resolvedBase}: ${full.error}`, 'outcome_record_invalid');
    if (full) full_patch_id = full.toLowerCase();
  }
  if (opts.requireNonEmptyBranch && product_patch_id === 'none' && !full_patch_id) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `branch ${branch} has no net diff against ${resolvedBase}; pass --branch <stopped-branch> with the stopped commits (or --stop-kind plan)`, 'outcome_record_invalid');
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

/** Read the latest cap-stopped or reviewed commit SHA for a branch from its review-rounds ledger, if present. */
export function latestStoppedHeadOnBranch(cwd: string, env: Env, branch: string, excludeHead?: string): string | undefined {
  if (isSyntheticBranch(branch)) return undefined;
  const excl = excludeHead?.toLowerCase();
  try {
    const stateRoot = resolveStateRoot(env);
    const slug = resolveOutcomeSlug(stateRoot, cwd, env, false);
    const file = path.join(stateRoot, 'projects', slug, 'review-rounds', branchKey(branch) + '.json');
    if (!fs.existsSync(file)) return undefined;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { stops?: Array<{ head?: string }>; rounds?: Array<{ head?: string }> };
    for (const list of [raw.stops, raw.rounds]) {
      if (!Array.isArray(list)) continue;
      for (let i = list.length - 1; i >= 0; i--) {
        const h = list[i]?.head?.trim().toLowerCase();
        if (h && SHA40.test(h) && h !== excl) return h;
      }
    }
  } catch { /* best-effort lookup */ }
  return undefined;
}

/** Refuse a caller-supplied --base that is stale behind canonical base, or names/descends/clones a stopped revision. */
export function guardBaseNotStopped(
  repoRoot: string | null,
  callerBase: ResolvedBaseInfo | undefined,
  canonicalBase: ResolvedBaseInfo | undefined,
  stoppedRows: readonly OutcomeRecord[],
  needFullPatch: boolean,
): OutcomeError | null {
  if (!repoRoot || !callerBase) return null;
  const canonicalPoisoned = Boolean(canonicalBase && stoppedRows.some(r => r.revision.head !== 'plan-only' && r.revision.branch === canonicalBase.resolvedBase));
  const safeCanonical = canonicalPoisoned ? undefined : canonicalBase;
  const canonicalCommit = safeCanonical?.baseCommit;
  if (canonicalCommit && callerBase.baseCommit !== canonicalCommit && isAncestorCommit(repoRoot, callerBase.baseCommit, canonicalCommit)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `--base ${callerBase.resolvedBase} is behind repository base ${safeCanonical!.resolvedBase}; rebase onto the current base instead`, 'outcome_cap_reset_refused');
  }
  if (!stoppedRows.length) return null;
  const isCanonicalBase = Boolean(canonicalCommit && callerBase.baseCommit === canonicalCommit);
  let callerBaseTree: string | null | undefined;
  let baseFp: RevisionFingerprint | OutcomeError | undefined;

  for (const r of stoppedRows) {
    if (r.revision.head === 'plan-only') continue;
    if (r.revision.branch === callerBase.resolvedBase) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `--base ${callerBase.resolvedBase} names a stopped or closed branch (parent=${r.parent_outcome_id}); rebase onto the repository base instead`, 'outcome_cap_reset_refused');
    }
    if (isCanonicalBase) continue;
    const heads = [...recordRevisions(r).map(rv => rv.head), ...(r.target_head ? [r.target_head] : [])];
    for (const h of heads) {
      const descends = canonicalCommit
        ? isUnmergedAncestor(repoRoot, canonicalCommit, h, callerBase.baseCommit)
        : isAncestorCommit(repoRoot, h, callerBase.baseCommit);
      if (descends) {
        return outcomeErr('APPROVAL_RECORD_INVALID', `--base ${callerBase.resolvedBase} descends from unmerged stopped/closed revision ${h.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id})`, 'outcome_cap_reset_refused');
      }
    }
    if (callerBaseTree === undefined) {
      callerBaseTree = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${callerBase.baseCommit}^{tree}`])?.toLowerCase() ?? null;
    }
    if (safeCanonical && baseFp === undefined) {
      baseFp = captureRevisionFingerprint(repoRoot, { base: safeCanonical.baseRef, head: callerBase.baseCommit, needFullPatch });
    }
    for (const rv of recordRevisions(r)) {
      if (canonicalCommit && isAncestorCommit(repoRoot, rv.head, canonicalCommit)) continue;
      if (callerBaseTree && SHA40.test(rv.tree) && callerBaseTree === rv.tree.toLowerCase()) {
        return outcomeErr('APPROVAL_RECORD_INVALID', `--base ${callerBase.resolvedBase} matches the tree of unmerged stopped/closed revision ${rv.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id})`, 'outcome_cap_reset_refused');
      }
      if (baseFp && !('code' in baseFp) && (baseFp.product_patch_id !== 'none' || !!baseFp.full_patch_id) && samePatchFingerprint(baseFp, rv)) {
        return outcomeErr('APPROVAL_RECORD_INVALID', `--base ${callerBase.resolvedBase} matches the patch-id of unmerged stopped/closed revision ${rv.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id})`, 'outcome_cap_reset_refused');
      }
    }
  }
  return null;
}
