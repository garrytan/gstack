/**
 * Detect-only pre-admission conflict and dependency-drift probing for the merge
 * queue (requires Git >= 2.38 for `git merge-tree --write-tree`). Strictly
 * read-only against immutable Git refs/trees: never fetches, writes `.git`, or
 * runs PR verifyCommands; isolates merge-tree/blob reads in a bare sandbox via
 * GIT_ALTERNATE_OBJECT_DIRECTORIES. Repo `.gitattributes` merge rules are
 * intentionally skipped (no untrusted drivers: conservative false-conflicts on
 * `merge=union` route to owner; permissive false-cleans on `-merge`/`binary`
 * non-NUL text files are caught at land time). Ref revalidation is local-only
 * unless custom hooks are passed; merged tests stay in `land.merged_checks`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../../lib/spawn-sync';
import { toolPath } from '../../lib/tool-path';

const NULL_DEV = process.platform === 'win32' ? 'NUL' : '/dev/null';
const HEX_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export const LOCKFILES = ['bun.lock', 'bun.lockb', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml'] as const;
const WORKSPACE_MANIFESTS = ['pnpm-workspace.yaml'] as const;
const BINARY_LOCKFILES = new Set<string>(['bun.lockb']);
const DEP_KEYS = [
  'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
  'peerDependenciesMeta', 'bundledDependencies', 'bundleDependencies', 'workspaces',
  'overrides', 'patchedDependencies', 'resolutions', 'trustedDependencies',
  'pnpm', 'catalog', 'catalogs', 'packageManager',
] as const;
const SAFE_GIT_ENV_KEYS = [
  'PATH', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'PATHEXT', 'WINDIR', 'OS',
  'TMPDIR', 'TEMP', 'TMP', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
] as const;
const READ_ONLY_GIT_FLAGS = [
  '-c', 'safe.directory=*', '-c', `core.hooksPath=${NULL_DEV}`, '-c', 'core.fsmonitor=false',
  '-c', 'core.pager=cat', '-c', 'gc.auto=0', '-c', 'core.commitGraph=false',
] as const;
export const MERGE_TREE_CONFIG_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['merge.renormalize', 'false'], ['merge.default', ''], ['merge.conflictStyle', 'merge'],
  ['merge.directoryRenames', 'conflict'], ['merge.renameLimit', '7000'], ['core.autocrlf', 'false'],
  ['core.attributesFile', NULL_DEV], ['core.commitGraph', 'false'], ['core.hooksPath', NULL_DEV],
  ['core.fsmonitor', 'false'], ['core.pager', 'cat'], ['gc.auto', '0'],
  ['diff.algorithm', 'myers'], ['diff.renames', 'true'], ['diff.renameLimit', '1000'], ['diff.external', ''],
];

export type MergeClassification = 'clean_current' | 'mechanical_clean' | 'semantic_conflict' | 'error';
export type PreadmitVerdict =
  | 'clean_current' | 'mechanical_clean' | 'semantic_conflict' | 'dependency_drift'
  | 'head_moved' | 'base_moved' | 'probe_error' | 'invalid_input';

export interface ConflictDetail { paths: string[]; conflict_type: string; message: string }
export interface RefRevalidationResult { baseSha?: string | null; headSha?: string | null }
export interface OwnerHandoffPayload {
  candidate_id: string; pr: string | number | null; owner: string | null;
  reason: 'semantic_conflict' | 'dependency_drift';
  base_sha: string; head_sha: string; merge_base_sha: string | null; merged_tree_sha: string | null;
  behind_count: number | null; ahead_count: number | null;
  conflicting_files: string[]; conflict_details: ConflictDetail[]; conflict_messages: string[];
  conflict_summary: string; drifted_manifests: string[]; action_required: string;
}
export interface PreadmitCandidate { id: string; headSha: string; headRef?: string; pr?: number | string; owner?: string }
export interface PreadmitOptions {
  repoRoot: string; baseSha?: string; baseRef?: string; candidates: PreadmitCandidate[];
  manifestDirs?: string[]; now?: () => Date;
  resolveRef?: (repoRoot: string, ref: string) => string | null;
  revalidate?: (ctx: {
    candidate: PreadmitCandidate; stage: 'pre_probe' | 'final'; baseSha: string; headSha: string;
  }) => RefRevalidationResult | null | undefined;
}
export interface PreadmitCandidateResult {
  candidate_id: string; pr: string | number | null; owner: string | null;
  base_ref: string | null; base_sha: string; head_ref: string | null; head_sha: string;
  observed_base_sha: string | null; observed_head_sha: string | null;
  merge_base_sha: string | null; head_tree_sha: string | null; merged_tree_sha: string | null;
  behind_count: number | null; ahead_count: number | null;
  merge_classification: MergeClassification; verdict: PreadmitVerdict;
  admissible: boolean; needs_merged_verification: boolean; route_to_owner: boolean;
  conflicting_files: string[]; conflict_details: ConflictDetail[]; conflict_messages: string[];
  conflict_summary: string | null; drifted_manifests: string[];
  owner_handoff: OwnerHandoffPayload | null; detail: string;
}
export interface PreadmitBatchSummary {
  total: number; admissible: number; clean_current: number; mechanical_clean: number;
  semantic_conflict: number; dependency_drift: number; head_moved: number; base_moved: number;
  probe_error: number; invalid_input: number; route_to_owner: number;
}
export interface PreadmitBatchReport {
  schema_version: 1; mode: 'detect'; repo_root: string; base_ref: string | null;
  base_sha: string; evaluated_at: string; all_admissible: boolean;
  summary: PreadmitBatchSummary; candidates: PreadmitCandidateResult[];
}
export interface ParsedMergeTree {
  ok: boolean; conflict: boolean; unrelatedHistories: boolean; mergedTreeSha: string | null;
  conflictingFiles: string[]; conflictDetails: ConflictDetail[]; conflictMessages: string[];
  infoMessages: string[]; error: string | null;
}

interface GitResult { ok: boolean; out: string; rawOut: string; err: string; status: number | null }
interface MergeTreeSandbox {
  sandboxDir: string; objectFormat: 'sha1' | 'sha256'; expectedShaLen: 40 | 64;
  isShallow: boolean; env: NodeJS.ProcessEnv; close(): void;
}
type TreeEntry = { kind: 'blob'; oid: string } | { kind: 'invalid' };
type ManifestBlob = { kind: 'missing' } | { kind: 'invalid' } | { kind: 'file'; data: Buffer };

export function normalizeHexSha(value: string, expectedLen?: 40 | 64): string | null {
  const trimmed = value.trim().toLowerCase();
  if (!HEX_SHA_RE.test(trimmed)) return null;
  return expectedLen !== undefined && trimmed.length !== expectedLen ? null : trimmed;
}

const normalizeOptionalSha = (value: string | null | undefined, expectedLen?: 40 | 64): string | null =>
  typeof value === 'string' ? normalizeHexSha(value, expectedLen) : null;

function buildScrubbedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: os.tmpdir(), ...(process.platform === 'win32' ? { USERPROFILE: os.tmpdir() } : {}),
    LC_ALL: 'C', LANG: 'C', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: NULL_DEV, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
    GIT_ATTR_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1',
  };
  for (const key of SAFE_GIT_ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

function withGitConfigEnv(baseEnv: NodeJS.ProcessEnv, entries: ReadonlyArray<readonly [string, string]>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, val], idx) => { env[`GIT_CONFIG_KEY_${idx}`] = key; env[`GIT_CONFIG_VALUE_${idx}`] = val; });
  return env;
}

function formatGitAlternateObjectDir(dir: string): string {
  return dir.startsWith('"') || dir.includes(path.delimiter) || /["\r\n]/.test(dir)
    ? `"${dir.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`
    : dir;
}

function runGit(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, input?: string): GitResult {
  const r = spawnSync(toolPath('git', env.PATH), [...args], { cwd, env, input, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER });
  const rawOut = r.stdout ?? '';
  return { ok: r.status === 0 && !r.error, out: rawOut.replace(/\r?\n$/, ''), rawOut, err: (r.stderr || (r.error ? r.error.message : '')).trim(), status: r.status };
}

function runGitBuffer(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, input?: string): { ok: boolean; data: Buffer; err: string } {
  const r = spawnSync(toolPath('git', env.PATH), [...args], { cwd, env, input, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER });
  const data = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout ?? '');
  const errText = Buffer.isBuffer(r.stderr) ? r.stderr.toString('utf8') : (r.stderr ?? '');
  return { ok: r.status === 0 && !r.error, data, err: (errText || (r.error ? r.error.message : '')).trim() };
}

const gitReadOnly = (cwd: string, args: readonly string[]): GitResult =>
  runGit(cwd, [...READ_ONLY_GIT_FLAGS, ...args], buildScrubbedGitEnv());

export function isValidGitRefInput(ref: string): boolean {
  return ref.length > 0 && ref.trim() === ref && !/[\0\r\n]/.test(ref) && !ref.startsWith('-');
}

export function resolveGitCommitRef(repoRoot: string, ref: string): string | null {
  if (!isValidGitRefInput(ref)) return null;
  const r = gitReadOnly(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  return r.ok ? normalizeHexSha(r.out) : null;
}

export function resolveGitRepoRoot(cwd: string): string | null {
  const top = gitReadOnly(cwd, ['rev-parse', '--show-toplevel']);
  if (top.ok && top.out) return path.resolve(top.out);
  const bare = gitReadOnly(cwd, ['rev-parse', '--is-bare-repository']);
  if (bare.ok && bare.out === 'true') {
    const dir = gitReadOnly(cwd, ['rev-parse', '--path-format=absolute', '--git-dir']);
    if (dir.ok && dir.out) return path.resolve(dir.out);
  }
  return null;
}

function openMergeTreeSandbox(repoRoot: string): { ok: true; sandbox: MergeTreeSandbox } | { ok: false; error: string } {
  const objRes = gitReadOnly(repoRoot, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  if (!objRes.ok || !objRes.out) return { ok: false, error: objRes.err || 'failed resolving repository object directory' };
  const fmtRes = gitReadOnly(repoRoot, ['rev-parse', '--show-object-format']);
  const objectFormat = fmtRes.ok && fmtRes.out === 'sha256' ? 'sha256' : fmtRes.ok && (!fmtRes.out || fmtRes.out === 'sha1') ? 'sha1' : null;
  if (!objectFormat) return { ok: false, error: `unsupported git object format: ${fmtRes.out || fmtRes.err}` };
  const shallowFlag = gitReadOnly(repoRoot, ['rev-parse', '--is-shallow-repository']);
  if (!shallowFlag.ok) return { ok: false, error: shallowFlag.err || 'failed checking shallow repository state' };
  const isShallow = shallowFlag.out.trim() === 'true';
  const shallowRes = isShallow ? gitReadOnly(repoRoot, ['rev-parse', '--path-format=absolute', '--git-path', 'shallow']) : null;
  if (shallowRes && (!shallowRes.ok || !shallowRes.out)) return { ok: false, error: shallowRes.err || 'failed resolving shallow boundary path' };
  const shallowPath = shallowRes?.out ?? null;

  let sandboxDir: string;
  try { sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-preadmit-mt-')); }
  catch (e) { return { ok: false, error: `failed creating merge-tree sandbox: ${(e as Error).message}` }; }
  const close = () => { try { fs.rmSync(sandboxDir, { recursive: true, force: true }); } catch { /* best effort */ } };
  try {
    const scrubbed = buildScrubbedGitEnv();
    const init = runGit(sandboxDir, ['init', '--bare', '--template=', `--object-format=${objectFormat}`, '-q', sandboxDir], scrubbed);
    if (!init.ok) { close(); return { ok: false, error: init.err || 'failed initializing bare merge-tree sandbox' }; }
    if (isShallow && shallowPath) {
      if (!fs.statSync(shallowPath).isFile()) { close(); return { ok: false, error: `shallow boundary path is not a regular file: ${shallowPath}` }; }
      fs.copyFileSync(shallowPath, path.join(sandboxDir, 'shallow'));
    }
    const env = withGitConfigEnv({
      ...scrubbed, GIT_DIR: sandboxDir, GIT_OBJECT_DIRECTORY: path.join(sandboxDir, 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: formatGitAlternateObjectDir(objRes.out),
    }, MERGE_TREE_CONFIG_ENTRIES);
    return { ok: true, sandbox: { sandboxDir, objectFormat, expectedShaLen: objectFormat === 'sha256' ? 64 : 40, isShallow, env, close } };
  } catch (e) {
    close();
    return { ok: false, error: `failed preparing merge-tree sandbox: ${(e as Error).message}` };
  }
}

/** Normalize and validate relative POSIX manifest directories (default `['.']`). */
export function normalizeManifestDirs(dirs?: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of dirs && dirs.length > 0 ? dirs : ['.']) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.trim() !== raw || /[\0\r\n\\]/.test(raw)) {
      throw new Error(`invalid manifestDir ${JSON.stringify(raw)}: must be a non-empty relative POSIX path without leading/trailing whitespace`);
    }
    if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) throw new Error(`invalid manifestDir ${JSON.stringify(raw)}: must be relative to repository root`);
    const cleaned = raw.replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) throw new Error(`invalid manifestDir ${JSON.stringify(raw)}: must be relative to repository root`);
    if (cleaned === '' || cleaned === '.') { out.add(''); continue; }
    const segments = cleaned.split('/');
    if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) throw new Error(`invalid manifestDir ${JSON.stringify(raw)}: path traversal or empty segments are not allowed`);
    out.add(segments.join('/'));
  }
  return [...out].sort();
}

interface ManifestQuery {
  dirs: string[]; paths: string[]; pathsByDepth: string[][]; ancestorsByDepth: string[][]; dirAncestors: Map<string, string[]>;
}

function groupByDepth(items: Iterable<string>): string[][] {
  const byDepth = new Map<number, string[]>();
  for (const item of new Set(items)) {
    const d = item.split('/').length;
    const list = byDepth.get(d);
    if (list) list.push(item); else byDepth.set(d, [item]);
  }
  return [...byDepth.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list.sort());
}

function buildManifestQuery(manifestDirs: readonly string[]): ManifestQuery {
  const paths: string[] = [];
  const ancestorSet = new Set<string>();
  const dirAncestors = new Map<string, string[]>();
  for (const dir of manifestDirs) {
    const prefix = dir ? `${dir}/` : '';
    paths.push(`${prefix}package.json`, ...WORKSPACE_MANIFESTS.map(wf => `${prefix}${wf}`), ...LOCKFILES.map(lf => `${prefix}${lf}`));
    if (!dir) continue;
    const segs = dir.split('/');
    const chain = segs.map((_, i) => segs.slice(0, i + 1).join('/'));
    chain.forEach(anc => ancestorSet.add(anc));
    dirAncestors.set(dir, chain);
  }
  return { dirs: [...manifestDirs], paths, pathsByDepth: groupByDepth(paths), ancestorsByDepth: groupByDepth(ancestorSet), dirAncestors };
}

/** Parse `git merge-tree --write-tree --name-only --messages -z` output. */
export function parseMergeTreeOutput(status: number | null, stdout: string, stderr: string, expectedShaLen?: 40 | 64): ParsedMergeTree {
  const errText = stderr.trim();
  const fail = (error: string, unrelated = false): ParsedMergeTree => ({
    ok: false, conflict: unrelated, unrelatedHistories: unrelated, mergedTreeSha: null,
    conflictingFiles: [], conflictDetails: unrelated ? [{ paths: [], conflict_type: 'unrelated_histories', message: error }] : [],
    conflictMessages: unrelated ? [error] : [], infoMessages: [], error,
  });
  if (status !== 0 && status !== 1) {
    const unrelated = status !== null && /unrelated histories/i.test(errText);
    return fail(errText || (unrelated ? 'refusing to merge unrelated histories' : `git merge-tree exited ${status ?? 'error'}`), unrelated);
  }
  if (!stdout.endsWith('\0')) return fail(errText || 'git merge-tree produced truncated output');
  const tokens = stdout.split('\0');
  const mergedTreeSha = normalizeHexSha(tokens[0] ?? '', expectedShaLen);
  if (!mergedTreeSha) return fail(errText || 'git merge-tree returned an invalid tree SHA');

  const conflictingFiles: string[] = [];
  let idx = 1;
  while (idx < tokens.length && tokens[idx] !== '') { conflictingFiles.push(tokens[idx]!); idx += 1; }
  if (idx < tokens.length && tokens[idx] === '') idx += 1;

  const conflictDetails: ConflictDetail[] = [];
  const conflictMessages: string[] = [];
  const infoMessages: string[] = [];
  while (idx < tokens.length) {
    const countRaw = tokens[idx];
    if (!countRaw) break;
    const pathCount = Number(countRaw);
    if (!Number.isInteger(pathCount) || pathCount < 0) break;
    const paths = tokens.slice(idx + 1, idx + 1 + pathCount);
    const conflictType = tokens[idx + 1 + pathCount] ?? '';
    const message = (tokens[idx + 2 + pathCount] ?? '').trim();
    idx += 3 + pathCount;
    if (status === 0 || conflictType === 'Auto-merging' || conflictType.startsWith('Auto-')) {
      if (message) infoMessages.push(message);
    } else if (conflictType || message) {
      conflictDetails.push({ paths, conflict_type: conflictType || 'conflict', message });
      if (message) conflictMessages.push(message);
    }
  }
  const uniqueFiles = [...new Set([...conflictingFiles, ...conflictDetails.flatMap(d => d.paths)])].sort();
  return { ok: status === 0, conflict: status === 1, unrelatedHistories: false, mergedTreeSha, conflictingFiles: uniqueFiles, conflictDetails, conflictMessages, infoMessages, error: null };
}

function normalizeCrlfBytes(buf: Buffer): Buffer {
  const out = Buffer.allocUnsafe(buf.length);
  let w = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) continue;
    out[w++] = buf[i]!;
  }
  return w === buf.length ? buf : out.subarray(0, w);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter(k => rec[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
}

function parsePackageDeps(entry: ManifestBlob): { kind: 'missing' } | { kind: 'invalid' } | { kind: 'ok'; sig: string } {
  if (entry.kind !== 'file') return entry;
  try {
    const parsed = JSON.parse(entry.data.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'invalid' };
    const rec = parsed as Record<string, unknown>;
    return { kind: 'ok', sig: canonicalJson(DEP_KEYS.map(k => rec[k] ?? null)) };
  } catch { return { kind: 'invalid' }; }
}

function lsTreeByDepth(
  sandbox: MergeTreeSandbox, treeSha: string, batches: readonly (readonly string[])[], label: string,
  onEntry: (mode: string, type: string, oid: string, name: string) => void,
): { ok: true } | { ok: false; error: string } {
  for (const batch of batches) {
    const wanted = new Set(batch);
    const ls = runGit(sandbox.sandboxDir, ['--literal-pathspecs', 'ls-tree', '-z', treeSha, '--', ...batch], sandbox.env); // diff-guard-ok: bounded by manifestDir path depth (same-depth ls-tree avoids sibling expansion)
    if (!ls.ok) return { ok: false, error: `failed ${label} at tree ${treeSha.slice(0, 12)}: ${ls.err}` };
    if (ls.rawOut && !ls.rawOut.endsWith('\0')) return { ok: false, error: `truncated ls-tree output while ${label} at tree ${treeSha.slice(0, 12)}` };
    for (const raw of ls.rawOut.split('\0').filter(Boolean)) {
      const tab = raw.indexOf('\t');
      if (tab < 0) continue;
      const name = raw.slice(tab + 1);
      if (!wanted.has(name)) continue;
      const [mode = '', type = '', oid = ''] = raw.slice(0, tab).split(' ');
      onEntry(mode, type, oid, name);
    }
  }
  return { ok: true };
}

function listTreeManifests(
  sandbox: MergeTreeSandbox, treeSha: string, query: ManifestQuery,
): { ok: true; entries: Map<string, TreeEntry>; invalidAncestors: Set<string> } | { ok: false; error: string } {
  const invalidAncestors = new Set<string>();
  const ancRes = lsTreeByDepth(sandbox, treeSha, query.ancestorsByDepth, 'checking manifest ancestors', (mode, type, _oid, name) => {
    if (mode !== '040000' || type !== 'tree') invalidAncestors.add(name);
  });
  if (!ancRes.ok) return ancRes;
  const entries = new Map<string, TreeEntry>();
  const entryRes = lsTreeByDepth(sandbox, treeSha, query.pathsByDepth, 'reading manifests', (mode, type, oid, name) => {
    entries.set(name, (mode === '100644' || mode === '100755') && type === 'blob' && oid && normalizeHexSha(oid, sandbox.expectedShaLen)
      ? { kind: 'blob', oid } : { kind: 'invalid' });
  });
  return entryRes.ok ? { ok: true, entries, invalidAncestors } : entryRes;
}

function readBlobsBatch(
  sandbox: MergeTreeSandbox, oids: readonly string[],
): { ok: true; blobs: Map<string, Buffer> } | { ok: false; error: string } {
  const unique = [...new Set(oids)];
  const blobs = new Map<string, Buffer>();
  if (unique.length === 0) return { ok: true, blobs };
  const batch = runGitBuffer(sandbox.sandboxDir, ['cat-file', '--batch'], sandbox.env, unique.join('\n') + '\n');
  if (!batch.ok) return { ok: false, error: `failed reading manifest blobs: ${batch.err}` };
  let offset = 0;
  for (const oid of unique) {
    const nl = batch.data.indexOf(0x0a, offset);
    if (nl < 0) return { ok: false, error: `truncated cat-file header for ${oid}` };
    const parts = batch.data.subarray(offset, nl).toString('utf8').split(' ');
    const size = Number(parts[2]);
    if (parts[1] !== 'blob' || !Number.isInteger(size) || size < 0 || nl + 1 + size >= batch.data.length || batch.data[nl + 1 + size] !== 0x0a) {
      return { ok: false, error: `unexpected cat-file entry for ${oid}` };
    }
    blobs.set(oid, Buffer.from(batch.data.subarray(nl + 1, nl + 1 + size)));
    offset = nl + 1 + size + 1;
  }
  return offset === batch.data.length ? { ok: true, blobs } : { ok: false, error: 'cat-file batch stream trailing byte mismatch' };
}

function probeDependencyDrift(
  sandbox: MergeTreeSandbox, headTreeSha: string, mergedTreeSha: string, query: ManifestQuery,
): { ok: true; drifted: string[] } | { ok: false; error: string } {
  if (headTreeSha === mergedTreeSha) return { ok: true, drifted: [] };
  const headList = listTreeManifests(sandbox, headTreeSha, query);
  if (!headList.ok) return headList;
  const mergedList = listTreeManifests(sandbox, mergedTreeSha, query);
  if (!mergedList.ok) return mergedList;

  const drifted: string[] = [];
  const blockedDirs = new Set<string>();
  for (const [dir, chain] of query.dirAncestors) {
    if (chain.some(anc => headList.invalidAncestors.has(anc) || mergedList.invalidAncestors.has(anc))) {
      blockedDirs.add(dir);
      drifted.push(dir);
    }
  }
  const toCompare: Array<{ file: string; headOid: string; mergedOid: string }> = [];
  for (const file of query.paths) {
    const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
    if (dir && blockedDirs.has(dir)) continue;
    const h = headList.entries.get(file);
    const m = mergedList.entries.get(file);
    if (!h && !m) continue;
    if (h?.kind === 'blob' && m?.kind === 'blob' && h.oid === m.oid) continue;
    if (!h || !m || h.kind === 'invalid' || m.kind === 'invalid') { drifted.push(file); continue; }
    if (BINARY_LOCKFILES.has(path.posix.basename(file))) { drifted.push(file); continue; }
    toCompare.push({ file, headOid: h.oid, mergedOid: m.oid });
  }
  if (toCompare.length === 0) return { ok: true, drifted: drifted.sort() };

  const blobRes = readBlobsBatch(sandbox, toCompare.flatMap(item => [item.headOid, item.mergedOid]));
  if (!blobRes.ok) return blobRes;
  for (const item of toCompare) {
    const hBuf = blobRes.blobs.get(item.headOid);
    const mBuf = blobRes.blobs.get(item.mergedOid);
    if (!hBuf || !mBuf) return { ok: false, error: `missing blob payload for ${item.file}` };
    if (path.posix.basename(item.file) === 'package.json') {
      const hp = parsePackageDeps({ kind: 'file', data: hBuf });
      const mp = parsePackageDeps({ kind: 'file', data: mBuf });
      if (hp.kind !== 'ok' || mp.kind !== 'ok' || hp.sig !== mp.sig) drifted.push(item.file);
    } else if (!normalizeCrlfBytes(hBuf).equals(normalizeCrlfBytes(mBuf))) {
      drifted.push(item.file);
    }
  }
  return { ok: true, drifted: drifted.sort() };
}

function summarizeConflicts(files: readonly string[], messages: readonly string[], unrelated: boolean): string {
  if (unrelated) return 'Candidate and base have unrelated git histories and cannot merge cleanly.';
  if (files.length === 0) return messages[0] ?? 'Semantic merge conflict detected by git merge-tree.';
  const shown = files.slice(0, 6).join(', ');
  return `Merge conflict in ${files.length} file(s): ${shown}${files.length > 6 ? ` (+${files.length - 6} more)` : ''}.`;
}

function buildOwnerHandoff(args: {
  candidate: PreadmitCandidate; reason: OwnerHandoffPayload['reason'];
  baseSha: string; headSha: string; mergeBaseSha: string | null; mergedTreeSha: string | null;
  behindCount: number | null; aheadCount: number | null;
  conflictingFiles?: string[]; conflictDetails?: ConflictDetail[]; conflictMessages?: string[];
  conflictSummary?: string; driftedManifests?: string[];
}): OwnerHandoffPayload {
  const conflictingFiles = args.conflictingFiles ?? [];
  const driftedManifests = args.driftedManifests ?? [];
  const baseShort = args.baseSha.slice(0, 12);
  const conflictSummary = args.reason === 'dependency_drift'
    ? `Dependency manifests diverged when merged onto base ${baseShort} (${driftedManifests.join(', ')}).`
    : (args.conflictSummary ?? '');
  const actionRequired = args.reason === 'semantic_conflict'
    ? `Rebase or merge base ${baseShort} locally, resolve conflicts in ${conflictingFiles.length ? conflictingFiles.slice(0, 6).join(', ') : 'affected paths'}, rerun targeted tests, and push a fresh head commit.`
    : `Rebase or merge base ${baseShort}, reconcile dependency manifests (${driftedManifests.join(', ')}), rerun targeted tests, and push a fresh head commit.`;
  return {
    candidate_id: args.candidate.id, pr: args.candidate.pr ?? null, owner: args.candidate.owner ?? null,
    reason: args.reason, base_sha: args.baseSha, head_sha: args.headSha,
    merge_base_sha: args.mergeBaseSha, merged_tree_sha: args.mergedTreeSha,
    behind_count: args.behindCount, ahead_count: args.aheadCount,
    conflicting_files: conflictingFiles, conflict_details: args.conflictDetails ?? [],
    conflict_messages: args.conflictMessages ?? [], conflict_summary: conflictSummary,
    drifted_manifests: driftedManifests, action_required: actionRequired,
  };
}

function makeBaseResult(options: PreadmitOptions, candidate: PreadmitCandidate, baseSha: string, headSha: string): PreadmitCandidateResult {
  return {
    candidate_id: candidate.id, pr: candidate.pr ?? null, owner: candidate.owner ?? null,
    base_ref: options.baseRef ?? null, base_sha: baseSha, head_ref: candidate.headRef ?? null, head_sha: headSha,
    observed_base_sha: baseSha, observed_head_sha: null, merge_base_sha: null, head_tree_sha: null,
    merged_tree_sha: null, behind_count: null, ahead_count: null, merge_classification: 'error',
    verdict: 'invalid_input', admissible: false, needs_merged_verification: false, route_to_owner: false,
    conflicting_files: [], conflict_details: [], conflict_messages: [], conflict_summary: null,
    drifted_manifests: [], owner_handoff: null, detail: '',
  };
}

function markMoved(result: PreadmitCandidateResult, kind: 'head_moved' | 'base_moved', label: string, observed: string | null): void {
  Object.assign(result, {
    head_tree_sha: null, merge_base_sha: null, merged_tree_sha: null, behind_count: null, ahead_count: null,
    merge_classification: 'error', verdict: kind, admissible: false, needs_merged_verification: false,
    route_to_owner: false, conflicting_files: [], conflict_details: [], conflict_messages: [],
    conflict_summary: null, drifted_manifests: [], owner_handoff: null,
  });
  const isHead = kind === 'head_moved';
  if (isHead) result.observed_head_sha = observed; else result.observed_base_sha = observed;
  const prev = (isHead ? result.head_sha : result.base_sha).slice(0, 12);
  result.detail = `${isHead ? 'candidate head' : 'base'} moved ${label} from ${prev} to ${(observed ?? 'missing').slice(0, 12)}`;
}

function observeRefs(
  options: PreadmitOptions, candidate: PreadmitCandidate, stage: 'pre_probe' | 'final',
  baseSha: string, headSha: string, resolver: (repoRoot: string, ref: string) => string | null,
  expectedShaLen: 40 | 64, cachedBaseRef?: string | null,
): { observedBase: string | null; observedHead: string | null } {
  let observedBase = options.baseRef
    ? (cachedBaseRef !== undefined ? cachedBaseRef : normalizeOptionalSha(resolver(options.repoRoot, options.baseRef), expectedShaLen))
    : baseSha;
  let observedHead = candidate.headRef ? normalizeOptionalSha(resolver(options.repoRoot, candidate.headRef), expectedShaLen) : headSha;
  const custom = options.revalidate?.({ candidate, stage, baseSha, headSha });
  if (custom) {
    if (custom.baseSha !== undefined) observedBase = normalizeOptionalSha(custom.baseSha, expectedShaLen);
    if (custom.headSha !== undefined) observedHead = normalizeOptionalSha(custom.headSha, expectedShaLen);
  }
  return { observedBase, observedHead };
}

function applyPreProbeMoveGuard(
  options: PreadmitOptions, candidate: PreadmitCandidate, result: PreadmitCandidateResult,
  resolver: (repoRoot: string, ref: string) => string | null, expectedShaLen: 40 | 64, headCommitExists: boolean,
): boolean {
  const { observedBase, observedHead } = observeRefs(options, candidate, 'pre_probe', result.base_sha, result.head_sha, resolver, expectedShaLen);
  result.observed_base_sha = observedBase;
  result.observed_head_sha = observedHead;
  if (observedHead !== result.head_sha) { markMoved(result, 'head_moved', 'before merge-tree probe', observedHead); return true; }
  if (observedBase !== result.base_sha) {
    if (!headCommitExists && !candidate.headRef) result.observed_head_sha = null;
    markMoved(result, 'base_moved', 'before merge-tree probe', observedBase);
    return true;
  }
  return false;
}

function resolveCommitTreesBatch(
  sandbox: MergeTreeSandbox, shas: readonly string[],
): { ok: true; commits: Map<string, string | null> } | { ok: false; error: string } {
  const unique = [...new Set(shas)];
  const commits = new Map<string, string | null>();
  if (unique.length === 0) return { ok: true, commits };
  const queries = unique.flatMap(sha => [`${sha}^{commit}`, `${sha}^{tree}`]);
  const res = runGit(sandbox.sandboxDir, ['cat-file', '--batch-check=%(objecttype) %(objectname)'], sandbox.env, queries.join('\n') + '\n');
  if (!res.ok) return { ok: false, error: `failed batch-checking commit objects: ${res.err}` };
  const lines = res.rawOut.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines.length !== queries.length) return { ok: false, error: 'unexpected cat-file --batch-check line count' };
  for (let i = 0; i < unique.length; i += 1) {
    const sha = unique[i]!;
    const [cType, cOid] = (lines[i * 2] ?? '').split(' ');
    const [tType, tOid] = (lines[i * 2 + 1] ?? '').split(' ');
    if (cType === 'commit' && normalizeHexSha(cOid ?? '', sandbox.expectedShaLen) === sha) {
      commits.set(sha, tType === 'tree' ? normalizeHexSha(tOid ?? '', sandbox.expectedShaLen) : null);
    }
  }
  return { ok: true, commits };
}

function evaluateCandidate(
  options: PreadmitOptions, sandbox: MergeTreeSandbox, manifestQuery: ManifestQuery,
  resolver: (repoRoot: string, ref: string) => string | null, commitTrees: ReadonlyMap<string, string | null>,
  candidate: PreadmitCandidate, baseSha: string,
): PreadmitCandidateResult {
  const trimmedId = typeof candidate.id === 'string' ? candidate.id.trim() : '';
  const headSha = normalizeHexSha(candidate.headSha, sandbox.expectedShaLen);
  const result = makeBaseResult(options, candidate, baseSha, headSha ?? candidate.headSha);
  if (!trimmedId) { result.detail = 'candidate id must be a non-empty string'; return result; }
  if (!headSha) { result.detail = `candidate headSha must be a pinned ${sandbox.expectedShaLen}-hex commit SHA, got ${JSON.stringify(candidate.headSha)}`; return result; }
  if (candidate.headRef !== undefined && !isValidGitRefInput(candidate.headRef)) { result.detail = `candidate headRef must be a valid non-empty git ref, got ${JSON.stringify(candidate.headRef)}`; return result; }
  const headCommitExists = commitTrees.has(headSha);
  if (applyPreProbeMoveGuard(options, candidate, result, resolver, sandbox.expectedShaLen, headCommitExists)) return result;
  if (!headCommitExists) { result.observed_head_sha = null; result.detail = `candidate commit ${headSha} not found in ${options.repoRoot}`; return result; }

  result.head_tree_sha = commitTrees.get(headSha) ?? null;
  if (!result.head_tree_sha) { result.verdict = 'probe_error'; result.detail = `failed resolving tree for candidate commit ${headSha.slice(0, 12)}`; return result; }

  const mbRes = runGit(sandbox.sandboxDir, ['merge-base', baseSha, headSha], sandbox.env);
  result.merge_base_sha = mbRes.ok ? normalizeHexSha(mbRes.out, sandbox.expectedShaLen) : null;
  const countsRes = runGit(sandbox.sandboxDir, ['rev-list', '--left-right', '--count', `${baseSha}...${headSha}`], sandbox.env);
  if (countsRes.ok) {
    const [behind, ahead] = countsRes.out.trim().split(/\s+/).map(Number);
    if (Number.isInteger(behind) && Number.isInteger(ahead)) { result.behind_count = behind!; result.ahead_count = ahead!; }
  }
  const mt = runGit(sandbox.sandboxDir, ['merge-tree', '--write-tree', '--name-only', '--messages', '-z', baseSha, headSha], sandbox.env);
  const parsed = parseMergeTreeOutput(mt.status, mt.rawOut, mt.err, sandbox.expectedShaLen);
  if (parsed.unrelatedHistories && sandbox.isShallow) { result.verdict = 'probe_error'; result.detail = 'cannot evaluate merge-tree in a shallow clone (common ancestor outside fetch depth)'; return result; }
  if (!parsed.ok && parsed.conflict) {
    const conflictSummary = summarizeConflicts(parsed.conflictingFiles, parsed.conflictMessages, parsed.unrelatedHistories);
    Object.assign(result, {
      merge_classification: 'semantic_conflict', verdict: 'semantic_conflict', route_to_owner: true,
      conflicting_files: parsed.conflictingFiles, conflict_details: parsed.conflictDetails,
      conflict_messages: parsed.conflictMessages, conflict_summary: conflictSummary, detail: conflictSummary,
      owner_handoff: buildOwnerHandoff({
        candidate, reason: 'semantic_conflict', baseSha, headSha, mergeBaseSha: result.merge_base_sha,
        mergedTreeSha: null, behindCount: result.behind_count, aheadCount: result.ahead_count,
        conflictingFiles: parsed.conflictingFiles, conflictDetails: parsed.conflictDetails,
        conflictMessages: parsed.conflictMessages, conflictSummary,
      }),
    });
    return result;
  }
  if (!parsed.ok || !parsed.mergedTreeSha) { result.verdict = 'probe_error'; result.detail = parsed.error ?? 'git merge-tree failed'; return result; }
  result.merged_tree_sha = parsed.mergedTreeSha;

  const drift = probeDependencyDrift(sandbox, result.head_tree_sha, parsed.mergedTreeSha, manifestQuery);
  if (!drift.ok) { result.verdict = 'probe_error'; result.detail = drift.error; return result; }
  if (drift.drifted.length > 0) {
    const handoff = buildOwnerHandoff({
      candidate, reason: 'dependency_drift', baseSha, headSha, mergeBaseSha: result.merge_base_sha,
      mergedTreeSha: parsed.mergedTreeSha, behindCount: result.behind_count, aheadCount: result.ahead_count,
      driftedManifests: drift.drifted,
    });
    return Object.assign(result, {
      merge_classification: 'mechanical_clean', verdict: 'dependency_drift', route_to_owner: true,
      drifted_manifests: drift.drifted, owner_handoff: handoff, detail: handoff.conflict_summary,
    });
  }
  if (result.behind_count === 0 && parsed.mergedTreeSha === result.head_tree_sha) {
    return Object.assign(result, {
      merge_classification: 'clean_current', verdict: 'clean_current', admissible: true,
      detail: `0 commits behind base ${baseSha.slice(0, 12)}; tree ${parsed.mergedTreeSha.slice(0, 12)} matches head`,
    });
  }
  return Object.assign(result, {
    merge_classification: 'mechanical_clean', verdict: 'mechanical_clean', admissible: true, needs_merged_verification: true,
    detail: `${result.behind_count ?? '?'} commit(s) behind base ${baseSha.slice(0, 12)}; clean merge-tree ${parsed.mergedTreeSha.slice(0, 12)} with no dependency drift (merged verification deferred to land)`,
  });
}

const isLiveVerdict = (c: PreadmitCandidateResult): boolean => c.admissible || c.route_to_owner;

function finalizeBatchVerdicts(
  options: PreadmitOptions, baseSha: string, resolver: (repoRoot: string, ref: string) => string | null,
  results: PreadmitCandidateResult[], expectedShaLen: 40 | 64,
): void {
  let movedBaseTo: string | null | undefined;
  for (const c of results) if (c.verdict === 'base_moved' || c.observed_base_sha !== baseSha) movedBaseTo = c.observed_base_sha;
  if (movedBaseTo === undefined && results.some(isLiveVerdict)) {
    const cachedBaseRef = options.baseRef ? normalizeOptionalSha(resolver(options.repoRoot, options.baseRef), expectedShaLen) : undefined;
    for (let i = 0; i < results.length; i += 1) {
      const c = results[i]!;
      if (!isLiveVerdict(c)) continue;
      const { observedBase, observedHead } = observeRefs(options, options.candidates[i]!, 'final', baseSha, c.head_sha, resolver, expectedShaLen, cachedBaseRef);
      c.observed_base_sha = observedBase; c.observed_head_sha = observedHead;
      if (observedHead !== c.head_sha) markMoved(c, 'head_moved', 'during batch evaluation', observedHead);
      if (observedBase !== baseSha) movedBaseTo = observedBase;
    }
  }
  if (movedBaseTo !== undefined) for (const c of results) if (isLiveVerdict(c)) markMoved(c, 'base_moved', 'during batch evaluation', movedBaseTo);
}

function summarizeBatch(candidates: readonly PreadmitCandidateResult[]): PreadmitBatchSummary {
  const s: PreadmitBatchSummary = {
    total: candidates.length, admissible: 0, clean_current: 0, mechanical_clean: 0,
    semantic_conflict: 0, dependency_drift: 0, head_moved: 0, base_moved: 0,
    probe_error: 0, invalid_input: 0, route_to_owner: 0,
  };
  for (const c of candidates) {
    if (c.admissible) s.admissible += 1;
    if (c.route_to_owner) s.route_to_owner += 1;
    s[c.verdict] += 1;
  }
  return s;
}

/**
 * Run zero-mutation merge-tree conflict detection, dependency-drift probing,
 * and base/head revalidation across a batch of merge-queue candidates.
 */
export function preadmitCandidates(options: PreadmitOptions): PreadmitBatchReport {
  const evaluatedAt = (options.now?.() ?? new Date()).toISOString();
  const repoRoot = resolveGitRepoRoot(options.repoRoot);
  if (!repoRoot) throw new Error(`not inside a git repository: ${options.repoRoot}`);
  const manifestQuery = buildManifestQuery(normalizeManifestDirs(options.manifestDirs));
  const opened = openMergeTreeSandbox(repoRoot);
  if (!opened.ok) throw new Error(opened.error);
  const { sandbox } = opened;

  try {
    const normalizedOptions: PreadmitOptions = { ...options, repoRoot };
    const resolver = normalizedOptions.resolveRef ?? resolveGitCommitRef;
    if (normalizedOptions.baseRef !== undefined && !isValidGitRefInput(normalizedOptions.baseRef)) {
      throw new Error(`invalid baseRef ${JSON.stringify(normalizedOptions.baseRef)}: must be a valid non-empty git ref`);
    }
    let baseSha: string | null = null;
    if (normalizedOptions.baseSha !== undefined) {
      baseSha = normalizeHexSha(normalizedOptions.baseSha, sandbox.expectedShaLen);
      if (!baseSha) throw new Error(`baseSha must be a pinned ${sandbox.expectedShaLen}-hex commit SHA, got ${JSON.stringify(normalizedOptions.baseSha)}`);
    } else if (normalizedOptions.baseRef) {
      baseSha = normalizeOptionalSha(resolver(repoRoot, normalizedOptions.baseRef), sandbox.expectedShaLen);
      if (!baseSha) throw new Error(`baseRef ${JSON.stringify(normalizedOptions.baseRef)} does not resolve to a commit in ${repoRoot}`);
    } else {
      throw new Error('preadmitCandidates requires baseSha or baseRef');
    }

    const candidateShas = normalizedOptions.candidates
      .map(c => normalizeHexSha(c.headSha, sandbox.expectedShaLen))
      .filter((s): s is string => s !== null);
    const batchTrees = resolveCommitTreesBatch(sandbox, [baseSha, ...candidateShas]);
    if (!batchTrees.ok) throw new Error(batchTrees.error);
    if (!batchTrees.commits.has(baseSha)) throw new Error(`base commit ${baseSha} not found in ${repoRoot}`);

    const results: PreadmitCandidateResult[] = [];
    for (const candidate of normalizedOptions.candidates) {
      results.push(evaluateCandidate(normalizedOptions, sandbox, manifestQuery, resolver, batchTrees.commits, candidate, baseSha)); // diff-guard-ok: per-candidate merge-tree/merge-base isolation (merge-tree --stdin aborts stream on first error)
    }
    finalizeBatchVerdicts(normalizedOptions, baseSha, resolver, results, sandbox.expectedShaLen);
    const summary = summarizeBatch(results);
    return {
      schema_version: 1, mode: 'detect', repo_root: repoRoot, base_ref: normalizedOptions.baseRef ?? null,
      base_sha: baseSha, evaluated_at: evaluatedAt,
      all_admissible: results.length > 0 && summary.admissible === results.length,
      summary, candidates: results,
    };
  } finally {
    sandbox.close();
  }
}

/** Convenience wrapper for evaluating one pinned candidate PR head. */
export function preadmitCandidate(
  options: Omit<PreadmitOptions, 'candidates'> & { candidate: PreadmitCandidate },
): PreadmitCandidateResult {
  const { candidate, ...rest } = options;
  return preadmitCandidates({ ...rest, candidates: [candidate] }).candidates[0]!;
}

/** Parse compact CLI spec `<id>=<40-or-64-hex>[@<headRef>][#<owner>]` (use --candidates-json for refs containing "#"). */
export function parseCandidateSpec(spec: string): PreadmitCandidate {
  const eq = spec.indexOf('=');
  const id = eq > 0 ? spec.slice(0, eq).trim() : '';
  const rest = eq > 0 ? spec.slice(eq + 1) : '';
  if (!id || !rest.trim()) throw new Error(`invalid candidate spec ${JSON.stringify(spec)}; expected <id>=<hex-sha>[@<headRef>][#<owner>]`);
  const at = rest.indexOf('@');
  const firstHash = rest.indexOf('#');
  if (firstHash >= 0 && at > firstHash) throw new Error(`invalid candidate spec ${JSON.stringify(spec)}; "@<headRef>" must precede "#<owner>" (use --candidates-json for refs containing "#")`);
  const shaPart = at >= 0 ? rest.slice(0, at) : firstHash >= 0 ? rest.slice(0, firstHash) : rest;
  let headRef: string | undefined;
  let owner: string | undefined;
  const parseOwner = (raw: string): string => {
    if (!raw || raw.trim() !== raw || raw.includes('#') || raw.includes('@') || /[\0\r\n]/.test(raw)) {
      throw new Error(`invalid candidate spec ${JSON.stringify(spec)}; invalid "#<owner>" suffix (use --candidates-json for refs containing "#")`);
    }
    return raw;
  };
  if (at >= 0) {
    const afterAt = rest.slice(at + 1);
    const ownerHash = afterAt.indexOf('#');
    const refPart = ownerHash >= 0 ? afterAt.slice(0, ownerHash) : afterAt;
    if (!isValidGitRefInput(refPart) || refPart.includes('@')) throw new Error(`invalid candidate spec ${JSON.stringify(spec)}; headRef after "@" must be a valid non-empty git ref`);
    headRef = refPart;
    if (ownerHash >= 0) owner = parseOwner(afterAt.slice(ownerHash + 1));
  } else if (firstHash >= 0) {
    owner = parseOwner(rest.slice(firstHash + 1));
  }
  const headSha = normalizeHexSha(shaPart);
  if (!headSha) throw new Error(`invalid candidate spec ${JSON.stringify(spec)}; head SHA must be a 40- or 64-hex commit SHA`);
  const prMatch = /^(?:pr#?)?(\d+)$/i.exec(id);
  return { id, headSha, headRef, owner, ...(prMatch ? { pr: Number(prMatch[1]) } : {}) };
}

function sanitizeReportField(value: string): string {
  return value.replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\0/g, '\\0')
    .replace(/[\x01-\x1f\x7f]/g, ch => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

/** Format a compact, deterministic plain-text report for operator or automation stdout. */
export function formatPreadmitReport(report: PreadmitBatchReport): string {
  const safeBaseRef = report.base_ref ? sanitizeReportField(report.base_ref) : null;
  const safeBaseSha = sanitizeReportField(report.base_sha.slice(0, 12));
  const lines = [
    `PREADMIT: mode=${report.mode} base=${safeBaseSha}${safeBaseRef ? ` (${safeBaseRef})` : ''} total=${report.summary.total} admissible=${report.summary.admissible} route_to_owner=${report.summary.route_to_owner}`,
  ];
  for (const c of report.candidates) {
    const parts = [
      `CANDIDATE: id=${sanitizeReportField(c.candidate_id)}`, `verdict=${c.verdict}`,
      `class=${c.merge_classification}`, `admissible=${c.admissible}`,
      `needs_verify=${c.needs_merged_verification}`, `route_to_owner=${c.route_to_owner}`,
      `head=${sanitizeReportField(c.head_sha.slice(0, 12))}`,
    ];
    if (c.behind_count !== null) parts.push(`behind=${c.behind_count}`);
    if (c.merged_tree_sha) parts.push(`merged_tree=${sanitizeReportField(c.merged_tree_sha.slice(0, 12))}`);
    if (c.conflicting_files.length) parts.push(`conflicts=${c.conflicting_files.map(sanitizeReportField).join(',')}`);
    if (c.drifted_manifests.length) parts.push(`drifted=${c.drifted_manifests.map(sanitizeReportField).join(',')}`);
    lines.push(parts.join(' '));
    if (c.detail) lines.push(`  detail: ${sanitizeReportField(c.detail)}`);
  }
  return lines.join('\n') + '\n';
}
