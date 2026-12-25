/**
 * Rejected shipping approvals in a branch's approval record (lib/approval-record.ts). One holds the change until its owner approves
 * the same scope later; a record that cannot be read holds it too.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isGstackActor } from './actors';
import { branchKey, locate, readRecord, type Env } from './approval-record';
import { readVersionedSlugCache, sanitizeSlug } from './bin-context';
import { isAuthoritativeForChannel } from './lab-provenance';
import { remoteSlug } from './remote-identity';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

const NON_SHIP_HOLD_SCOPE_RE = /^(?:ruled_note|gate_disposition|test_lane_exception|read_only_review)\b/i;

const SHIP_HOLD_SCOPE_RE =
  /(?:^|[\s:/_-])(?:ship(?:ping)?[_-]hold|merge[_-]hold|release[_-]hold|owner[_-]hold|publish[_-]hold|land[_-]hold|deploy[_-]hold|ship(?:ping)?[_-]auth(?:orization)?|merge[_-]auth(?:orization)?|release[_-]auth(?:orization)?)(?:$|[\s:/_-])|\b(?:hold\s+(?:ship|shipping|merge|release|publish|land)|(?:ship|shipping|merge|release|publish|land)\s+hold)\b|^(?:ship|shipping|merge|release|publish|land)(?:\s+(?:authorization|approval|this\b|pr\b|branch\b|changes?\b|release\b)|$)/i;

interface ApprovalHoldRowLike {
  id: string;
  scope: string;
  outcome: string;
  by: string;
  words: string;
  ask: string;
  recorded_at: string;
  source?: string;
  words_by?: string;
}

interface RejectedShipHold {
  id: string;
  scope: string;
  by: string;
  words: string;
  ask: string;
  recorded_at: string;
}

function isShippingHoldScope(scope: string): boolean {
  const trimmed = scope.trim();
  if (!trimmed || NON_SHIP_HOLD_SCOPE_RE.test(trimmed)) return false;
  return SHIP_HOLD_SCOPE_RE.test(trimmed);
}

function activeRejectedShipHolds(
  rows: readonly ApprovalHoldRowLike[],
  isHumanActor: (by: string) => boolean,
): RejectedShipHold[] {
  const indexed = rows.map((row, idx) => {
    const parsed = typeof row.recorded_at === "string" ? Date.parse(row.recorded_at) : Number.NaN;
    const sortMs = Number.isFinite(parsed)
      ? parsed
      : row.outcome === "rejected"
        ? Number.POSITIVE_INFINITY
        : Number.NEGATIVE_INFINITY;
    return { row, idx, parsed, sortMs };
  });
  indexed.sort((a, b) => {
    if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
    const aRej = a.row.outcome === "rejected" ? 1 : 0;
    const bRej = b.row.outcome === "rejected" ? 1 : 0;
    if (aRej !== bRej) return aRej - bRej;
    return a.idx - b.idx;
  });
  const active = new Map<string, RejectedShipHold>();
  for (const { row, parsed } of indexed) {
    const src = typeof row.source === "string" ? row.source.trim() : "";
    const scope = typeof row.scope === "string" ? row.scope.trim() : "";
    if (/^autoplan:.+@gate_rev=\d+$/i.test(src) && /^the (?:reviewed )?plan \(sha256 [0-9a-f]+[);]/i.test(scope)) continue;
    if (!isShippingHoldScope(scope)) continue;
    const key = scope.toLowerCase().replace(/[\s_-]+/g, "_");
    if (row.outcome === "rejected") {
      active.set(key, {
        id: row.id,
        scope,
        by: typeof row.by === "string" ? row.by.trim() : "",
        words: typeof row.words === "string" ? row.words.trim() : "",
        ask: typeof row.ask === "string" ? row.ask.trim() : "",
        recorded_at: row.recorded_at,
      });
    } else if (row.outcome === "approved") {
      if (!Number.isFinite(parsed) || /^autoplan:/i.test(src)) continue;
      const by = typeof row.by === "string" ? row.by.trim() : "";
      const words = typeof row.words === "string" ? row.words.trim() : "";
      if (by && isHumanActor(by) && words && !row.words_by) {
        active.delete(key);
      }
    }
  }
  return [...active.values()];
}

function git(cwd: string, args: string[], timeout = 15_000): string | null {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
}

export function resolveSlug(cwd: string, env: Env): string {
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim());
  if (envSlug && envSlug !== '.' && envSlug !== '..') return envSlug;
  const cached = readVersionedSlugCache(resolveStateRoot(env), cwd, { scope: 'repository' });
  if (cached && cached !== '.' && cached !== '..') return cached;
  const origin = git(cwd, ['remote', 'get-url', 'origin']);
  if (origin) {
    const rs = remoteSlug(origin);
    if (rs && rs !== '.' && rs !== '..' && !rs.includes('/')) return rs;
  }
  const common = git(cwd, ['rev-parse', '--git-common-dir']);
  if (common) {
    const absCommon = path.resolve(cwd, common);
    if (path.basename(absCommon) === '.git') {
      const base = sanitizeSlug(path.basename(path.dirname(absCommon)));
      if (base && base !== '.' && base !== '..') return base;
    }
  }
  const top = git(cwd, ['rev-parse', '--show-toplevel']) || cwd;
  return sanitizeSlug(path.basename(top)) || 'unknown';
}

const VALID_APPROVAL_OUTCOMES = new Set(['approved', 'rejected', 'pending', 'standing']);

function probePath(p: string): 'exists' | 'absent' | 'unreadable' {
  try {
    fs.lstatSync(p);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'unreadable';
  }
  try {
    fs.statSync(p);
    return 'exists';
  } catch {
    return 'unreadable';
  }
}

function probeDirEntryKind(p: string): 'dir' | 'file' | 'absent' | 'unreadable' {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(p);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'unreadable';
  }
  if (!lstat.isSymbolicLink()) return lstat.isDirectory() ? 'dir' : 'file';
  try {
    return fs.statSync(p).isDirectory() ? 'dir' : 'file';
  } catch {
    return 'unreadable';
  }
}

function probeAncestors(filePath: string, anchorRoots: readonly string[]): string | null {
  const stopSet = new Set(anchorRoots.filter(Boolean).map(r => path.resolve(r)));
  let cur = path.resolve(path.dirname(filePath));
  for (let depth = 0; depth < 16; depth += 1) {
    const state = probePath(cur);
    if (state === 'unreadable') {
      return `unreadable approval store ancestor ${cur} for ${path.basename(filePath)}`;
    }
    if (state === 'exists') {
      try {
        if (!fs.statSync(cur).isDirectory()) {
          return `approval store ancestor ${cur} is not a directory`;
        }
      } catch {
        return `unreadable approval store ancestor ${cur} for ${path.basename(filePath)}`;
      }
    }
    if (stopSet.has(cur)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolvedNearestPath(p: string): string {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
    }
  }
}

function probeCapyDriveApprovalMirrors(
  cwd: string,
  env: Env,
  slug: string,
  branch: string,
): { files: string[]; anchorRoots: string[] } | { error: string } {
  if (env.GSTACK_CAPY !== '1' || env.GSTACK_APPROVALS_MIRROR === '0') {
    return { files: [], anchorRoots: [] };
  }
  const drive = path.join(env.HOME || os.homedir(), '.capy', 'drive');
  const tmpRoot = resolvedNearestPath(os.tmpdir());
  const stateRoot = resolveStateRoot(env);
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  const underTmp = (p: string) => p === tmpRoot || p.startsWith(tmpRoot + path.sep);
  const isFixture = env.NODE_ENV === 'test'
    || underTmp(resolvedNearestPath(stateRoot))
    || Boolean(top && underTmp(resolvedNearestPath(top)));
  if (isFixture && !underTmp(resolvedNearestPath(drive))) {
    return { files: [], anchorRoots: [] };
  }
  const driveState = probePath(drive);
  if (driveState === 'absent') return { files: [], anchorRoots: [] };
  if (driveState === 'unreadable') return { error: `unreadable Capy Drive directory ${drive}` };
  let entries: string[];
  try {
    entries = fs.readdirSync(drive);
  } catch (err) {
    return { error: `unreadable Capy Drive directory ${drive} (${err instanceof Error ? err.message : String(err)})` };
  }
  const files: string[] = [];
  const anchorRoots: string[] = [drive];
  const fileName = `${branchKey(branch)}.jsonl`;
  const captainDirs: string[] = [];
  const allProjectUsers = entries.filter(n => n.startsWith('project-user-'));
  const repoBase = top ? path.basename(top) : undefined;
  const targetProjectUsers = allProjectUsers.length > 1 && repoBase
    ? allProjectUsers.filter(n => n.startsWith(`project-user-${repoBase}-`))
    : allProjectUsers;
  for (const name of entries) {
    if (!name.startsWith('captain-')) continue;
    const capPath = path.join(drive, name);
    const kind = probeDirEntryKind(capPath);
    if (kind === 'unreadable') return { error: `unreadable Captain Drive entry ${capPath}` };
    if (kind === 'dir') captainDirs.push(capPath);
  }
  for (const name of targetProjectUsers) {
    const puPath = path.join(drive, name);
    const kind = probeDirEntryKind(puPath);
    if (kind === 'unreadable') return { error: `unreadable project-user Drive entry ${puPath}` };
    if (kind === 'dir') {
      const appDir = path.join(puPath, 'approvals');
      const appState = probeDirEntryKind(appDir);
      if (appState === 'unreadable' || appState === 'file') {
        return { error: `unreadable approvals directory ${appDir}` };
      }
      if (appState === 'dir') {
        anchorRoots.push(appDir);
        files.push(path.join(appDir, slug, fileName));
      }
    }
  }
  if (captainDirs.length === 1) {
    const appDir = path.join(captainDirs[0]!, 'approvals');
    const appState = probeDirEntryKind(appDir);
    if (appState === 'unreadable' || appState === 'file') {
      return { error: `unreadable Captain approvals directory ${appDir}` };
    }
    if (appState === 'dir') {
      anchorRoots.push(appDir);
      files.push(path.join(appDir, slug, fileName));
    }
  }
  return { files, anchorRoots };
}

function hasApprovalsSource(stateRoot: string, slug: string, branch: string, env: Env): boolean {
  const file = `${branchKey(branch)}.jsonl`;
  if (probePath(stateRoot) === 'unreadable') return true;
  const projectsDir = path.join(stateRoot, 'projects');
  const projState = probePath(projectsDir);
  if (projState === 'unreadable') return true;
  const slugDir = path.join(projectsDir, slug);
  if (probePath(slugDir) === 'unreadable') return true;
  const primaryDir = path.join(slugDir, 'approvals');
  if (probePath(primaryDir) === 'unreadable' || probePath(path.join(primaryDir, file)) !== 'absent') return true;
  if (env.GSTACK_APPROVALS_DIR) {
    const dirState = probePath(env.GSTACK_APPROVALS_DIR);
    if (dirState === 'unreadable') return true;
    if (dirState === 'exists') {
      const envSlugDir = path.join(env.GSTACK_APPROVALS_DIR, slug);
      if (probePath(envSlugDir) === 'unreadable' || probePath(path.join(envSlugDir, file)) !== 'absent') return true;
      try {
        for (const ent of fs.readdirSync(env.GSTACK_APPROVALS_DIR)) {
          const entPath = path.join(env.GSTACK_APPROVALS_DIR, ent);
          const entKind = probeDirEntryKind(entPath);
          if (entKind === 'unreadable') return true;
          if (entKind !== 'dir') continue;
          if (probePath(path.join(entPath, file)) !== 'absent') return true;
        }
      } catch { return true; }
    }
  }
  if (projState === 'exists') {
    try {
      for (const ent of fs.readdirSync(projectsDir)) {
        const entPath = path.join(projectsDir, ent);
        const entKind = probeDirEntryKind(entPath);
        if (entKind === 'unreadable') return true;
        if (entKind !== 'dir') continue;
        const entAppDir = path.join(entPath, 'approvals');
        if (probePath(entAppDir) === 'unreadable' || probePath(path.join(entAppDir, file)) !== 'absent') return true;
      }
    } catch { return true; }
  }
  return env.GSTACK_CAPY === '1' && env.GSTACK_APPROVALS_MIRROR !== '0';
}

/**
 * Read active rejected shipping/merge/owner hold approvals for this branch.
 * Fails closed when an explicit owner rejection applies (across follow-up commits),
 * and only clears a hold when a later genuine non-gstack owner approval in the owner's
 * own words explicitly approves the same scope.
 */
function readValidatedApprovalHoldRows(
  storeFiles: readonly string[],
  env: Env,
  anchorRoots: readonly string[] = [],
): { rows: Array<ReturnType<typeof readRecord>['rows'][number]> } | { error: string } {
  const rows: Array<ReturnType<typeof readRecord>['rows'][number]> = [];
  const seenExact = new Set<string>();
  for (const file of storeFiles) {
    const fileState = probePath(file);
    if (fileState === 'unreadable') return { error: `unreadable approval store path ${file}` };
    if (fileState === 'absent') {
      const ancestorErr = probeAncestors(file, anchorRoots);
      if (ancestorErr) return { error: ancestorErr };
      continue;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    const rawLines = raw.split('\n');
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const line = rawLines[idx]!;
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        return { error: `corrupt JSONL at ${file}:${idx + 1} (${err instanceof Error ? err.message : String(err)}); inspect and repair or remove the malformed line` };
      }
      const row = parsed as Record<string, unknown> | null;
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return { error: `malformed approval row at ${file}:${idx + 1}; inspect and repair or remove the malformed line` };
      }
      if (typeof row.schema_version === 'number' && Number.isInteger(row.schema_version) && row.schema_version > 1) {
        continue;
      }
      if (
        row.schema_version !== 1
        || typeof row.id !== 'string' || !row.id.trim()
        || typeof row.scope !== 'string'
        || typeof row.recorded_at !== 'string'
        || typeof row.outcome !== 'string' || !VALID_APPROVAL_OUTCOMES.has(row.outcome)
      ) {
        return { error: `malformed approval row at ${file}:${idx + 1}; inspect and repair or remove the malformed line` };
      }
      const typed = row as unknown as ReturnType<typeof readRecord>['rows'][number];
      if (!isAuthoritativeForChannel(typed, env)) continue;
      const dedupKey = JSON.stringify([typed.id, typed.scope, typed.outcome, typed.recorded_at, typed.by ?? '', typed.words ?? '', typed.source ?? '', (typed as any).words_by ?? '']);
      if (seenExact.has(dedupKey)) continue;
      seenExact.add(dedupKey);
      rows.push(typed);
    }
  }
  return { rows };
}

export function readActiveRejectedShipHolds(
  cwd: string,
  env: Env = process.env,
  branch?: string,
  opts?: { requireBranch?: boolean; requireResolvedBranch?: boolean },
): RejectedShipHold[] {
  const explicitBranch = branch?.trim() || '';
  if (opts?.requireBranch && !explicitBranch) {
    return [{
      id: 'MISSING_BRANCH_NAME',
      scope: 'ship_hold',
      by: 'approval-store',
      ask: 'PR headRefName is empty; refusing to skip shipping hold check',
      words: 'missing branch name',
      recorded_at: '',
    }];
  }
  const effectiveBranch = explicitBranch || git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || '';
  if (!effectiveBranch) {
    if (opts?.requireResolvedBranch) {
      return [{
        id: 'MISSING_BRANCH_NAME',
        scope: 'ship_hold',
        by: 'approval-store',
        ask: 'HEAD is detached and no branch name was provided; refusing to skip shipping hold check',
        words: 'detached HEAD without branch name',
        recorded_at: '',
      }];
    }
    return [];
  }
  const stateRoot = resolveStateRoot(env);
  const slug = resolveSlug(cwd, env);
  const needSlugSync = env !== process.env && (env.GSTACK_PROJECT_SLUG ?? '') !== (process.env.GSTACK_PROJECT_SLUG ?? '');
  if (!hasApprovalsSource(stateRoot, slug, effectiveBranch, env)) return [];
  let loc: ReturnType<typeof locate>;
  if (needSlugSync) {
    const prevSlug = process.env.GSTACK_PROJECT_SLUG;
    try {
      if (env.GSTACK_PROJECT_SLUG === undefined) delete process.env.GSTACK_PROJECT_SLUG;
      else process.env.GSTACK_PROJECT_SLUG = env.GSTACK_PROJECT_SLUG;
      loc = locate({ cwd, branch: effectiveBranch, env });
    } finally {
      if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG;
      else process.env.GSTACK_PROJECT_SLUG = prevSlug;
    }
  } else {
    loc = locate({ cwd, branch: effectiveBranch, env });
  }
  if ('code' in loc) {
    return [{
      id: loc.code,
      scope: 'ship_hold',
      by: 'approval-store',
      ask: loc.message,
      words: loc.message,
      recorded_at: '',
    }];
  }
  const capyMirrors = probeCapyDriveApprovalMirrors(cwd, env, loc.slug || slug, effectiveBranch);
  if ('error' in capyMirrors) {
    return [{
      id: 'APPROVAL_RECORD_UNREADABLE',
      scope: 'ship_hold',
      by: 'approval-store',
      ask: `approval store integrity check failed (${capyMirrors.error}); refusing to skip shipping hold check`,
      words: capyMirrors.error,
      recorded_at: '',
    }];
  }
  const storeFiles = [...new Set([...(loc.read_also ?? []), loc.mirror, loc.file, ...capyMirrors.files].filter((f): f is string => Boolean(f)))];
  const anchorRoots = [stateRoot, ...(env.GSTACK_APPROVALS_DIR ? [env.GSTACK_APPROVALS_DIR] : []), ...capyMirrors.anchorRoots];
  const parsedRows = readValidatedApprovalHoldRows(storeFiles, env, anchorRoots);
  if ('error' in parsedRows) {
    return [{
      id: 'APPROVAL_RECORD_UNREADABLE',
      scope: 'ship_hold',
      by: 'approval-store',
      ask: `approval store integrity check failed (${parsedRows.error}); refusing to skip shipping hold check`,
      words: parsedRows.error,
      recorded_at: '',
    }];
  }
  return activeRejectedShipHolds(parsedRows.rows, by => !isGstackActor(by));
}

export function formatRejectedShipHoldsReason(holds: readonly RejectedShipHold[], branch?: string): string {
  const clean = (s: string) => s.replace(/[\r\n\t]+/g, ' ').replace(/[\[\]]/g, '').replace(/\s+/g, ' ').trim();
  const detail = holds
    .map(h => `${clean(h.id)}[scope=${clean(h.scope)}]`)
    .join('; ');
  const safeBranch = branch ? clean(branch) : '';
  return `explicit rejected shipping authorization hold active${safeBranch ? ` on branch=${safeBranch}` : ''} (${detail}; outcome=rejected)`;
}
