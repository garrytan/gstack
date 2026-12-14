/**
 * outcome-lifecycle-store — Storage, mirror containment, fail-closed JSONL I/O,
 * secret scanning with validated ID exemptions, and git revision fingerprinting
 * for the two-level anti-shelving parent outcome lifecycle (lib/outcome-lifecycle.ts).
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchKey, captainApprovalsDir, type Env, type RecordError } from './approval-record';
import { capyDriveFolder } from './autoplan-checkpoint';
import { readVersionedSlugCache, sanitizeSlug, slugFromEnvironment } from './bin-context';
import { scan, type Finding } from './redact-engine';
import { remoteSlug } from './remote-identity';
import { OWNER_REF } from './ruled-notes';
import { resolveBaseBranch } from './ship-policy';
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
export const OUTCOME_NEXT_CUE = 'OUTCOME_NEXT: record parent disposition with gstack-approvals outcome record|close [--branch <stopped-branch>] — Path A (<=1 narrow ruled-edits finish) | Path B (retire PR + reproducer-first distinct retry) | Path C (explicit rationale + authority + dead-end close)';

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
export interface OutcomeDispatchGuardOpts {
  base?: string;
  nextStep?: string;
  kind?: 'plan' | 'pass' | 'stage' | 'render';
  role?: string;
  voicesOnly?: boolean;
  manifestNext?: string;
  isTargetedManifest?: boolean;
  allowUnfetchedCommit?: boolean;
}
export type OutcomeDispatchGuard =
  | { blocked: false }
  | { blocked: true; code: 'OUTCOME_CAP_RESET_REFUSED' | 'OUTCOME_PATH_A_EXHAUSTED'; reason: string; lines: string[] };

export const SHA40 = /^[0-9a-f]{40,64}$/i;
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._#:/-]{1,119}$/;
export const STOP_RUN_RE = /^[\w.:-]{1,120}$/;

const SESSION_RUN_ID = /^\d{1,7}-\d{10}-(?:[0-9a-f]{8}|\d{1,8})$/i;
const PR_SHA_RUN_ID = /^[1-9]\d*-[0-9a-f]{7,12}$/i;
const SHIP_DATE_RUN_ID = /^ship-[1-9]\d*-\d{8}(?:-[A-Za-z0-9]{1,16})?$/i;
const MINTED_AUTOPLAN_ID = /^[A-Za-z0-9._-]{1,64}-(\d{14}|\d{4}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-(?:[01]\d|2[0-3])[0-5]\d[0-5]\d)$/;
const OWNER_REF_TIME = /^(?:\d{10,13}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)$/;
const COMMIT_SHA_RE = /(?:(?:^|[^\w-])(?:commit|head|tree|sha|rev|revision)[=: ]+|@)([0-9a-f]{12,64})\b|^([0-9a-f]{12})(?=:)|\b([0-9a-f]{40,64})\b/gi;

export const outcomeErr = (code: RecordError['code'], message: string): RecordError => ({ code, message });
export const gitOut = (cwd: string, args: string[]): string | null => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
};
export const isAncestorCommit = (cwd: string, ancestor: string, descendant: string): boolean =>
  SHA40.test(ancestor) && SHA40.test(descendant)
  && spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, timeout: 15_000 }).status === 0;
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
interface SafeSpan { from: number; to: number; allowCard: boolean }

function safeDigitSpans(field: string, v: string): SafeSpan[] {
  if (field === 'stopRun') {
    if (SESSION_RUN_ID.test(v)) return [{ from: 0, to: v.length, allowCard: true }];
    if (PR_SHA_RUN_ID.test(v) || SHIP_DATE_RUN_ID.test(v)) return [{ from: 0, to: v.length, allowCard: false }];
    const m = MINTED_AUTOPLAN_ID.exec(v);
    if (m?.[1]) {
      const ts = m[1];
      return [{ from: v.length - ts.length, to: v.length, allowCard: /^\d{14}$/.test(ts) }];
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

/** Secret-scan all outcome fields; only validated ID/timestamp/SHA spans clear pii.phone.e164 / pii.cc. */
export function scanOutcomeFields(fields: Record<string, string | undefined>): RecordError | null {
  for (const [k, v] of Object.entries(fields)) {
    if (!v) continue;
    const s = scan(v);
    const spans = safeDigitSpans(k, v);
    const isExemptPii = (f: Finding) => {
      if (f.line !== 1) return false;
      if (f.id === 'pii.phone.e164') {
        const end = phoneEnd(v, f.col);
        return spans.some(sp => f.col - 1 >= sp.from && end <= sp.to);
      }
      if (f.id === 'pii.cc') {
        const end = cardEnd(v, f.col);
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

export function isValidOutcomeRecord(r: unknown): r is OutcomeRecord {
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
  const rs = remoteSlug(gitOut(cwd, ['remote', 'get-url', 'origin']) || '');
  if (rs && rs !== '.' && rs !== '..' && !rs.includes('/')) return rs;
  const common = gitOut(cwd, ['rev-parse', '--git-common-dir']), abs = common ? path.resolve(cwd, common) : '';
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

export function locateOutcomesRoot(cwd: string, env: Env = process.env, write = false): { dir: string; mirrorDir?: string; readAlsoDirs: string[]; mirror_refused?: string; slug: string } | RecordError {
  const stateRoot = resolveStateRoot(env), slug = resolveOutcomeSlug(stateRoot, cwd, env, write), dir = path.join(stateRoot, 'projects', slug, 'outcomes');
  if (!contained(stateRoot, dir)) return outcomeErr('OUTCOME_RECORD_INVALID', `outcomes path escapes state root: ${dir}`);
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
    if (!contained(r, path.join(r, slug))) return outcomeErr('OUTCOME_RECORD_INVALID', `outcomes mirror escapes ${r}`);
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
  if (!ID_RE.test(parentId.trim())) return outcomeErr('OUTCOME_RECORD_INVALID', `invalid --parent ${JSON.stringify(parentId)}; expected 2-120 safe identifier chars`);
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

function readJsonlStrict(file: string | undefined): { rows: OutcomeRecord[]; error?: string } {
  if (!file) return { rows: [] };
  let text: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { rows: [], error: `${file} is not a regular file` };
    text = fs.readFileSync(file, 'utf8');
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { rows: [] };
    return { rows: [], error: `${file}: ${code ?? (e as Error).message}` };
  }
  const out: OutcomeRecord[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch {
      return { rows: [], error: `ARTIFACT_MALFORMED_JSONL: ${file}:${i + 1} is not valid JSON` };
    }
    if (!isValidOutcomeRecord(parsed)) {
      return { rows: [], error: `ARTIFACT_MALFORMED_JSONL: ${file}:${i + 1} failed outcome record schema validation` };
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



export function listRepoOutcomesStrict(cwd: string, env: Env = process.env): { rows: OutcomeRecord[]; error?: string } {
  const root = locateOutcomesRoot(cwd, env);
  if ('code' in root) return { rows: [], error: root.message };
  const dirs = [...root.readAlsoDirs.slice().reverse(), root.mirrorDir, root.dir].filter((d): d is string => !!d);
  const byId = new Map<string, OutcomeRecord>();
  for (const d of dirs) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      return { rows: [], error: `${d}: ${code ?? (e as Error).message}` };
    }
    for (const ent of entries) {
      if (!ent.name.endsWith('.jsonl')) continue;
      if (ent.isDirectory()) continue;
      const r = readJsonlStrict(path.join(d, ent.name));
      if (r.error) return { rows: [], error: r.error };
      for (const row of r.rows) byId.set(row.id, row);
    }
  }
  return { rows: [...byId.values()].sort((a, b) => a.recorded_at.localeCompare(b.recorded_at)) };
}



export function hasRepoOutcomes(cwd: string, env: Env = process.env): boolean {
  const root = locateOutcomesRoot(cwd, env);
  if ('code' in root) return true;
  return [root.dir, root.mirrorDir, ...root.readAlsoDirs].some(d => {
    if (!d) return false;
    try {
      return fs.readdirSync(d, { withFileTypes: true }).some(e => e.name.endsWith('.jsonl') && !e.isDirectory());
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException)?.code;
      return code !== 'ENOENT' && code !== 'ENOTDIR';
    }
  });
}

/** Lightweight signature of all outcome roots + file stats so lock-time callers detect concurrent outcome writes. */
export function outcomesDirSignature(cwd: string, env: Env = process.env): string {
  const root = locateOutcomesRoot(cwd, env);
  if ('code' in root) return `err:${root.code}`;
  const parts: string[] = [`slug=${root.slug}`];
  for (const d of [root.dir, root.mirrorDir, ...root.readAlsoDirs]) {
    if (!d) continue;
    try {
      const ents = fs.readdirSync(d, { withFileTypes: true })
        .filter(e => e.name.endsWith('.jsonl') && !e.isDirectory())
        .map(e => e.name)
        .sort();
      const files = ents.map(name => {
        try { const st = fs.statSync(path.join(d, name)); return `${name}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`; }
        catch (e: unknown) { return `${name}:err:${(e as NodeJS.ErrnoException)?.code ?? 'unknown'}`; }
      });
      parts.push(`${d}=[${files.join(',')}]`);
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException)?.code;
      parts.push(code === 'ENOENT' || code === 'ENOTDIR' ? `${d}=absent` : `${d}=err:${code ?? 'unknown'}`);
    }
  }
  return parts.join('|');
}

function withDirLock<T>(lockPath: string, fn: () => T, waitMs = 15_000): T | RecordError {
  try { fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 }); }
  catch (e: unknown) { return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `${lockPath}: ${(e as Error).message}`); }
  const until = Date.now() + waitMs;
  for (;;) {
    try { fs.mkdirSync(lockPath); break; } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `${lockPath}: ${(e as Error).message}`);
      try { if (Date.now() - fs.statSync(lockPath).mtimeMs > 60_000) { fs.rmSync(lockPath, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() > until) return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `${lockPath} is held; another outcome writer is active`);
      Bun.sleepSync(100);
    }
  }
  try { return fn(); } finally { fs.rmSync(lockPath, { recursive: true, force: true }); }
}

export function withOutcomeLock<T>(cwd: string, file: string, fn: () => T): T | RecordError {
  const dirLock = path.join(path.dirname(file), '.gstack-outcome.lock');
  const runUnderDir = () => withDirLock(dirLock, fn);
  if (!gitOut(cwd, ['rev-parse', '--git-common-dir'])) return runUnderDir();
  const held = withGateLock(cwd, runUnderDir);
  return held;
}

export function writeOutcomeMirrorFromLoc(loc: OutcomeLocation, newRecord?: OutcomeRecord): RecordError | undefined {
  if (loc.mirror_refused) return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', loc.mirror_refused);
  if (!loc.mirror) return undefined;
  const mirror = loc.mirror;
  const held = withDirLock(`${mirror}.lock`, (): RecordError | undefined => {
    if (newRecord) {
      const existingMirror = readJsonlStrict(mirror);
      if (existingMirror.error) return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `mirror ${mirror}: ${existingMirror.error}`);
      const priorMirror = existingMirror.rows.filter(r => r.id !== newRecord.id);
      const mirrorClosed = priorMirror.some(r => r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated');
      if (mirrorClosed) {
        return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `mirror ${mirror} already closed parent ${newRecord.parent_outcome_id}; refusing concurrent overwrite`);
      }
      if (newRecord.path === 'path_a_ruled_finish' && newRecord.outcome_status === 'implementation_rejected') {
        const priorA = priorMirror.find(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && r.revision.branch === newRecord.revision.branch);
        const firstT = priorA ? (priorA.target_head ?? priorA.revision.head) : undefined;
        const nextT = newRecord.target_head ?? newRecord.revision.head;
        if (firstT && firstT.toLowerCase() !== nextT.toLowerCase()) {
          return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `mirror ${mirror} already pinned Path A on ${newRecord.revision.branch} to ${firstT.slice(0, 12)}; refusing concurrent second target`);
        }
      }
    }
    const merged = readOutcomeRowsFromLoc(loc);
    if (merged.error) return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `mirror ${mirror}: ${merged.error}`);
    if (!merged.rows.length) return undefined;
    const tmp = `${mirror}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      fs.mkdirSync(path.dirname(mirror), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, merged.rows.map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
      fs.renameSync(tmp, mirror);
      return undefined;
    } catch (e: unknown) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `mirror ${mirror}: ${(e as Error).message}`);
    }
  });
  return held && 'code' in held ? held : undefined;
}

export function resolveOutcomeBase(repoRoot: string, explicitBase?: string): { baseRef: string; resolvedBase: string } | RecordError {
  const cleanExplicit = explicitBase?.trim()?.replace(/^origin\//, '');
  const cleanBase = (cleanExplicit || resolveBaseBranch(repoRoot) || 'main').replace(/^origin\//, '');
  const candidates = [...new Set(cleanExplicit
    ? [`origin/${cleanExplicit}`, cleanExplicit]
    : [`origin/${cleanBase}`, cleanBase, 'origin/main', 'main', 'origin/master', 'master'])];
  const batch = spawnSync('git', ['cat-file', '--batch-check=%(objecttype)'], {
    cwd: repoRoot, input: candidates.map(ref => `${ref}^{commit}`).join('\n') + '\n', encoding: 'utf8', timeout: 15_000,
  });
  const lines = batch.status === 0 ? (batch.stdout ?? '').split('\n') : [];
  const baseRef = candidates.find((_, i) => lines[i]?.trim() === 'commit');
  if (!baseRef) {
    return outcomeErr('OUTCOME_RECORD_INVALID', cleanExplicit
      ? `unable to resolve explicit --base ${JSON.stringify(explicitBase!.trim())}`
      : `unable to resolve base branch (tried ${candidates.join(', ')}); fetch the base or pass --base <ref>`);
  }
  return { baseRef, resolvedBase: baseRef.replace(/^origin\//, '') };
}

export function captureRevisionFingerprint(
  cwd: string,
  opts: { stopKind?: 'code' | 'plan'; base?: string; branch?: string; head?: string; rounds?: number; cap?: number; stopRun?: string; prNumber?: number; needFullPatch?: boolean; requireNonEmptyBranch?: boolean; refuseBaseBranch?: boolean } = {},
): RevisionFingerprint | RecordError {
  if (opts.stopKind === 'plan') {
    return {
      branch: opts.branch?.trim() || 'plan-only', head: 'plan-only', tree: 'plan-only', product_patch_id: 'plan-only',
      rounds: opts.rounds ?? 2, cap: opts.cap ?? 2,
      ...(opts.stopRun ? { stop_run: opts.stopRun } : {}), ...(opts.prNumber !== undefined ? { pr_number: opts.prNumber } : {}),
    };
  }
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!repoRoot) return outcomeErr('OUTCOME_RECORD_INVALID', 'code outcome record must run inside a git repository (or pass --stop-kind plan)');
  const currentBranch = gitOut(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const explicitBranch = opts.branch?.trim();
  let head: string | null = null;
  if (opts.head) {
    head = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${opts.head}^{commit}`])?.toLowerCase() ?? null;
  } else if (explicitBranch) {
    if (explicitBranch.startsWith('-') || !gitOut(repoRoot, ['check-ref-format', '--branch', explicitBranch])) {
      return outcomeErr('OUTCOME_RECORD_INVALID', `invalid branch name for --branch ${JSON.stringify(explicitBranch)}`);
    }
    const ref = [`refs/heads/${explicitBranch}`, `refs/remotes/origin/${explicitBranch}`]
      .find(r => gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]));
    if (!ref) return outcomeErr('OUTCOME_RECORD_INVALID', `unable to resolve branch ${JSON.stringify(explicitBranch)} under refs/heads/ or refs/remotes/origin/`);
    head = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.toLowerCase() ?? null;
  } else {
    head = gitOut(repoRoot, ['rev-parse', 'HEAD'])?.toLowerCase() ?? null;
  }
  const tree = head ? gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() ?? null : null;
  if (!head || !tree || !SHA40.test(head) || !SHA40.test(tree)) return outcomeErr('OUTCOME_RECORD_INVALID', 'unable to resolve git commit and tree');
  const branch = explicitBranch || currentBranch || `detached-${head.slice(0, 12)}`;
  const baseInfo = resolveOutcomeBase(repoRoot, opts.base);
  if ('code' in baseInfo) return baseInfo;
  const { baseRef, resolvedBase } = baseInfo;
  if ((opts.requireNonEmptyBranch || opts.refuseBaseBranch) && branch === resolvedBase) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `refusing code outcome operation on base branch ${resolvedBase}; pass --branch <feature-branch> (or --stop-kind plan)`);
  }
  const mb = gitOut(repoRoot, ['merge-base', baseRef, head]);
  if (!mb) return outcomeErr('OUTCOME_RECORD_INVALID', `unable to compute merge-base between ${baseRef} and ${head.slice(0, 12)}`);
  if (opts.requireNonEmptyBranch && mb.toLowerCase() === head.toLowerCase()) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `branch ${branch} has an empty diff against ${baseRef}; pass --branch <stopped-branch> with the stopped commits (or --stop-kind plan)`);
  }
  let product_patch_id = 'none', full_patch_id: string | undefined;
  const p = productPatchAgainstBase(repoRoot, productRules(repoRoot, resolvedBase, []), baseRef, head);
  if (typeof p !== 'string') return outcomeErr('OUTCOME_RECORD_INVALID', `failed to compute product patch-id against ${baseRef}: ${p.error}`);
  if (p) product_patch_id = p.toLowerCase();
  if (product_patch_id === 'none' || opts.needFullPatch) {
    const full = patchId(repoRoot, mb, head, ['.']);
    if (typeof full !== 'string') return outcomeErr('OUTCOME_RECORD_INVALID', `failed to compute full patch-id against ${baseRef}: ${full.error}`);
    if (full) full_patch_id = full.toLowerCase();
  }
  if (opts.requireNonEmptyBranch && product_patch_id === 'none' && !full_patch_id) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `branch ${branch} has no net diff against ${baseRef}; pass --branch <stopped-branch> with the stopped commits (or --stop-kind plan)`);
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

/**
 * Whether `head` is `targetHead` plus clean conflict-free merges of `base` and nothing else
 * (works whether `head` is currently checked out or verified from another branch such as `main`).
 */
export function isCleanBaseMergeDescendant(
  cwd: string,
  base: string | undefined,
  targetHead: string,
  head: string,
  wtree?: string,
): { ok: true } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (targetHead.toLowerCase() === head.toLowerCase()) {
    if (wtree) {
      if (!repoRoot) return no('not inside a git repository');
      const headTree = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase();
      if (!headTree || wtree.toLowerCase() !== headTree) return no('working tree has edits beyond HEAD');
    }
    return { ok: true };
  }
  if (!repoRoot) return no('not inside a git repository');
  const resolvedTargetHead = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${targetHead}^{commit}`])?.toLowerCase();
  const resolvedHead = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${head}^{commit}`])?.toLowerCase();
  if (!resolvedTargetHead || !resolvedHead) return no('target or current commit is not in this clone');
  if (wtree) {
    const headTree = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${resolvedHead}^{tree}`])?.toLowerCase();
    if (!headTree || wtree.toLowerCase() !== headTree) return no('working tree has edits beyond HEAD');
  }
  const baseInfo = resolveOutcomeBase(repoRoot, base);
  if ('code' in baseInfo) return no(baseInfo.message);
  const { baseRef, resolvedBase } = baseInfo;
  const isAnc = (a: string, d: string) => spawnSync('git', ['merge-base', '--is-ancestor', a, d], { cwd: repoRoot, timeout: 15_000 }).status === 0;
  if (!isAnc(resolvedTargetHead, resolvedHead)) return no('target head is not an ancestor of current head');
  const chain = (gitOut(repoRoot, ['rev-list', '--first-parent', '--parents', `${resolvedTargetHead}..${resolvedHead}`]) ?? '')
    .split('\n').filter(Boolean).map(l => l.split(' '));
  if (!chain.length || chain.at(-1)![1]?.toLowerCase() !== resolvedTargetHead) return no('first-parent chain does not connect to Path A target head');
  const secondParents: string[] = [];
  for (const [commit, ...parents] of chain) {
    if (parents.length !== 2) return no(`commit ${commit!.slice(0, 12)} is not a base merge`);
    secondParents.push(parents[1]!);
  }
  const nonBase = spawnSync('git', ['rev-list', '--no-walk', ...secondParents, '^' + baseRef], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 });
  if (nonBase.status !== 0 || nonBase.stdout.trim() !== '') return no('merge brings in non-base commit');
  const treeBatch = spawnSync('git', ['cat-file', '--batch-check=%(objectname)'], {
    cwd: repoRoot, input: chain.map(([c]) => `${c}^{tree}`).join('\n') + '\n', encoding: 'utf8', timeout: 15_000,
  });
  const commitTrees = treeBatch.status === 0 ? (treeBatch.stdout ?? '').split('\n') : [];
  for (let i = 0; i < chain.length; i++) {
    const [commit, p1, p2] = chain[i]!;
    // diff-guard-ok: git merge-tree has no batch mode and chain is bounded to clean post-Path-A base merges
    const replay = spawnSync('git', ['merge-tree', '--write-tree', '--no-messages', p1!, p2!], { cwd: repoRoot, encoding: 'utf8', timeout: 60_000 });
    if (replay.status !== 0) return no(`merge ${commit!.slice(0, 12)} was not conflict-free`);
    if (replay.stdout.split('\n')[0]!.trim().toLowerCase() !== commitTrees[i]?.trim().toLowerCase()) {
      return no(`merge ${commit!.slice(0, 12)} modified files beyond clean base merge`);
    }
  }
  const rules = productRules(repoRoot, resolvedBase, []);
  const mbT = gitOut(repoRoot, ['merge-base', baseRef, resolvedTargetHead]);
  const mbH = gitOut(repoRoot, ['merge-base', baseRef, resolvedHead]);
  if (!mbT || !mbH) return no(`unable to compute merge-base with ${baseRef}`);
  const pT = productPatchAgainstBase(repoRoot, rules, baseRef, resolvedTargetHead);
  const pH = productPatchAgainstBase(repoRoot, rules, baseRef, resolvedHead);
  if (typeof pT !== 'string' || typeof pH !== 'string' || pT !== pH) return no('product patch changed across base merge');
  const fT = patchId(repoRoot, mbT, resolvedTargetHead, ['.']);
  const fH = patchId(repoRoot, mbH, resolvedHead, ['.']);
  if (typeof fT !== 'string' || typeof fH !== 'string' || fT !== fH) return no('full branch patch changed across base merge');
  return { ok: true };
}
