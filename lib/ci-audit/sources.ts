import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  SafeReportRootError,
  assertOwnedPath,
  assertSafeReportRoot,
  readRegularFileBounded,
} from '../safe-report-root';
import { spawnSync } from '../spawn-sync';
import { OFFLINE_GIT_FLAGS, offlineGitEnv } from './config';
import { CiAuditError, type WorkflowParseFailure } from './types';
import { MAX_WORKFLOW_BYTES, parseWorkflowYaml, type ParsedWorkflow } from './yaml';

const SCRIPT_DIRS = ['.github/scripts', 'bin', 'lib', 'scripts'] as const;
const SCRIPT_EXTS = new Set(['.ts', '.js', '.mjs', '.cjs', '.sh', '.bash', '.py', '']);
const MAX_SCRIPT_BYTES = 512 * 1024;
const MAX_TOTAL_SCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_SCRIPTS_SCANNED = 10_000;
const GIT_BATCH_MAX_FILES = 100;
const GIT_BATCH_MAX_BYTES = 8 * 1024 * 1024;

export interface DiscoveredSources {
  workflows: ParsedWorkflow[];
  workflowsDiscovered: number;
  workflowsFailed: WorkflowParseFailure[];
  scriptFiles: Array<{ relPath: string; content: string }>;
  skippedScripts: string[];
}

interface GitTreeBlob {
  relPosix: string;
  oid: string;
  size: number;
}

export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

/** A link to a file beside it that was scanned itself hides nothing. Any other link stays listed as skipped. */
function withoutScannedLinks(skipped: string[], scanned: Array<{ relPath: string }>, targetOf: (relPosix: string) => string | null): string[] {
  const read = new Set(scanned.map((s) => s.relPath));
  return skipped.filter((relPosix) => {
    const target = targetOf(relPosix);
    return target === null || /[/\\]/.test(target) || !read.has(path.posix.join(path.posix.dirname(relPosix), target));
  });
}

function isExcludedScriptPath(relPosix: string): boolean {
  const parts = relPosix.split('/');
  if (parts.some((p) => p === 'test' || p === 'tests' || p === '__tests__' || p === 'node_modules' || p === 'dist' || p === 'fixtures' || p === '.git')) {
    return true;
  }
  if (relPosix.startsWith('lib/ci-audit/')) return true;
  if (/\.(?:test|spec)\.[a-z0-9]+$/i.test(relPosix)) return true;
  return false;
}

function isEligibleScriptPath(relPosix: string): boolean {
  if (isExcludedScriptPath(relPosix)) return false;
  const ext = path.extname(relPosix).toLowerCase();
  if (!SCRIPT_EXTS.has(ext)) return false;
  if (ext === '' && !relPosix.startsWith('bin/')) return false;
  return true;
}

function isWorkflowFile(relPosix: string): boolean {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(relPosix);
}

/** Return true when an extensionless file under bin/ is a compiled binary or lacks a shebang. */
function isNonScriptExtensionlessBin(relPosix: string, fullPath: string): boolean {
  if (path.extname(relPosix) !== '' || !relPosix.startsWith('bin/')) return false;
  let fd: number | null = null;
  try {
    fd = fs.openSync(fullPath, 'r');
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    if (n < 2) return true;
    const head = buf.subarray(0, n);
    if (head.includes(0x00)) return true;
    return !(head[0] === 0x23 && head[1] === 0x21);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function collectWorktreeScriptPathsFs(
  safeRoot: string,
  dirAbs: string,
  out: Array<{ relPosix: string; fullPath: string }>,
  skippedScripts: string[],
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    skippedScripts.push(toPosix(path.relative(safeRoot, dirAbs)));
    return;
  }
  entries.sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of entries) {
    const full = path.join(dirAbs, entry.name);
    const relPosix = toPosix(path.relative(safeRoot, full));
    if (isExcludedScriptPath(relPosix)) continue;
    if (entry.isSymbolicLink()) {
      if (isEligibleScriptPath(relPosix) || path.extname(relPosix) === '') {
        skippedScripts.push(relPosix);
      }
      continue;
    }
    if (entry.isDirectory()) {
      collectWorktreeScriptPathsFs(safeRoot, full, out, skippedScripts);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!isEligibleScriptPath(relPosix)) continue;
    out.push({ relPosix, fullPath: full });
  }
}

function collectWorktreeScriptsViaGit(
  safeRoot: string,
): { candidates: Array<{ relPosix: string; fullPath: string }>; skippedScripts: string[] } | null {
  const env = offlineGitEnv();
  const inGit = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', safeRoot, 'rev-parse', '--is-inside-work-tree'],
    { encoding: 'utf8', env, timeout: 10_000 },
  );
  if (inGit.status !== 0 || inGit.stdout.trim() !== 'true') return null;

  const lsRes = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', safeRoot, 'ls-files', '-z', '-c', '-o', '--exclude-standard', '--', ...SCRIPT_DIRS],
    { encoding: 'utf8', env, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (lsRes.status !== 0 || lsRes.error) return null;

  const candidates: Array<{ relPosix: string; fullPath: string }> = [];
  const skippedScripts: string[] = [];
  const seen = new Set<string>();

  for (const relPosix of lsRes.stdout.split('\0')) {
    if (!relPosix || seen.has(relPosix)) continue;
    seen.add(relPosix);
    if (!isEligibleScriptPath(relPosix)) continue;
    const full = path.join(safeRoot, ...relPosix.split('/'));
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) {
      skippedScripts.push(relPosix);
      continue;
    }
    if (!stat.isFile()) continue;
    try {
      assertOwnedPath(safeRoot, full);
    } catch {
      skippedScripts.push(relPosix);
      continue;
    }
    candidates.push({ relPosix, fullPath: full });
  }
  return { candidates, skippedScripts };
}

function detectSparseOmissions(safeRoot: string): {
  sparseWorkflows: WorkflowParseFailure[];
  sparseScripts: string[];
} {
  const env = offlineGitEnv();
  const inGit = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', safeRoot, 'rev-parse', '--is-inside-work-tree'],
    { encoding: 'utf8', env, timeout: 10_000 },
  );
  if (inGit.status !== 0 || inGit.stdout.trim() !== 'true') {
    return { sparseWorkflows: [], sparseScripts: [] };
  }
  const lsRes = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', safeRoot, 'ls-files', '-v', '-z', '--', '.github/workflows', ...SCRIPT_DIRS],
    { encoding: 'utf8', env, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (lsRes.status !== 0 || lsRes.error) {
    return { sparseWorkflows: [], sparseScripts: [] };
  }
  const sparseWorkflows: WorkflowParseFailure[] = [];
  const sparseScripts: string[] = [];
  for (const record of lsRes.stdout.split('\0')) {
    if (record.length < 3) continue;
    const tag = record[0];
    if ((tag !== 'S' && tag !== 's') || record[1] !== ' ') continue;
    const relPosix = record.slice(2);
    if (isWorkflowFile(relPosix)) {
      sparseWorkflows.push({
        file: relPosix,
        error: 'Omitted by sparse checkout (skip-worktree); full workflow tree is unavailable locally',
      });
    } else if (isEligibleScriptPath(relPosix)) {
      sparseScripts.push(relPosix);
    }
  }
  return { sparseWorkflows, sparseScripts };
}

function findShebangScriptsAtRef(absRoot: string, ref: string, relPaths: string[]): Set<string> {
  const shebangScripts = new Set<string>();
  if (relPaths.length === 0) return shebangScripts;
  const env = offlineGitEnv();
  const chunkSize = 100;
  for (let i = 0; i < relPaths.length; i += chunkSize) {
    const chunk = relPaths.slice(i, i + chunkSize);
    const res = spawnSync(
      'git',
      [...OFFLINE_GIT_FLAGS, '-C', absRoot, 'grep', '-I', '-n', '-m', '1', '^#!', ref, '--', ...chunk],
      { encoding: 'utf8', env, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
    );
    if (res.error || (res.status !== 0 && res.status !== 1)) {
      for (const p of chunk) shebangScripts.add(p);
      continue;
    }
    if (res.status !== 0) continue;
    const prefix = `${ref}:`;
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.startsWith(prefix)) continue;
      const rest = line.slice(prefix.length);
      const colon1 = rest.indexOf(':');
      if (colon1 < 0) continue;
      const rel = rest.slice(0, colon1);
      const afterRel = rest.slice(colon1 + 1);
      if (afterRel.startsWith('1:#!')) {
        shebangScripts.add(rel);
      }
    }
  }
  return shebangScripts;
}

function discoverWorktreeWorkflows(safeRoot: string): {
  workflows: ParsedWorkflow[];
  workflowsDiscovered: number;
  workflowsFailed: WorkflowParseFailure[];
} {
  const workflows: ParsedWorkflow[] = [];
  const workflowsFailed: WorkflowParseFailure[] = [];
  let workflowsDiscovered = 0;

  const wfDir = path.join(safeRoot, '.github', 'workflows');
  if (!fs.existsSync(wfDir)) return { workflows, workflowsDiscovered, workflowsFailed };

  try {
    assertOwnedPath(safeRoot, wfDir);
    const entries = fs.readdirSync(wfDir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
    for (const entry of entries) {
      if (!/\.ya?ml$/i.test(entry.name)) continue;
      const full = path.join(wfDir, entry.name);
      const relPosix = `.github/workflows/${entry.name}`;
      workflowsDiscovered++;
      try {
        const safeFile = assertOwnedPath(safeRoot, full);
        const read = readRegularFileBounded(safeFile, MAX_WORKFLOW_BYTES);
        if (read.oversize) throw new Error(`Workflow exceeds ${MAX_WORKFLOW_BYTES} byte limit`);
        workflows.push(parseWorkflowYaml(relPosix, read.data.toString('utf8')));
      } catch (err) {
        workflowsFailed.push({
          file: relPosix,
          error: err instanceof SafeReportRootError ? err.message : (err as Error).message,
        });
      }
    }
  } catch (err) {
    workflowsFailed.push({ file: '.github/workflows', error: (err as Error).message });
  }
  return { workflows, workflowsDiscovered, workflowsFailed };
}

export function discoverWorktreeSources(repoRoot: string): DiscoveredSources {
  let safeRoot: string;
  try {
    safeRoot = assertSafeReportRoot(repoRoot);
  } catch (err) {
    throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, (err as Error).message);
  }

  const { workflows, workflowsDiscovered: fsWfCount, workflowsFailed } = discoverWorktreeWorkflows(safeRoot);
  const { sparseWorkflows, sparseScripts } = detectSparseOmissions(safeRoot);
  const seenWfFailures = new Set(workflowsFailed.map((w) => w.file));
  let workflowsDiscovered = fsWfCount;
  for (const sw of sparseWorkflows) {
    if (!seenWfFailures.has(sw.file)) {
      seenWfFailures.add(sw.file);
      workflowsDiscovered++;
      workflowsFailed.push(sw);
    }
  }
  const gitCollected = collectWorktreeScriptsViaGit(safeRoot);

  const candidates: Array<{ relPosix: string; fullPath: string }> = [];
  const skippedScripts: string[] = [...sparseScripts];
  if (gitCollected) {
    candidates.push(...gitCollected.candidates);
    skippedScripts.push(...gitCollected.skippedScripts);
  } else {
    for (const sub of SCRIPT_DIRS) {
      const dirAbs = path.join(safeRoot, sub);
      if (!fs.existsSync(dirAbs)) continue;
      try {
        assertOwnedPath(safeRoot, dirAbs);
        collectWorktreeScriptPathsFs(safeRoot, dirAbs, candidates, skippedScripts);
      } catch {
        skippedScripts.push(sub);
      }
    }
  }
  candidates.sort((a, b) => compareAscii(a.relPosix, b.relPosix));

  const bounded = candidates.slice(0, MAX_SCRIPTS_SCANNED);
  for (let i = MAX_SCRIPTS_SCANNED; i < candidates.length; i++) {
    skippedScripts.push(candidates[i]!.relPosix);
  }

  const scriptFiles: Array<{ relPath: string; content: string }> = [];
  let totalScriptBytes = 0;
  for (const item of bounded) {
    if (isNonScriptExtensionlessBin(item.relPosix, item.fullPath)) continue;
    try {
      const read = readRegularFileBounded(item.fullPath, MAX_SCRIPT_BYTES);
      if (read.oversize || totalScriptBytes + read.data.length > MAX_TOTAL_SCRIPT_BYTES) {
        skippedScripts.push(item.relPosix);
        continue;
      }
      totalScriptBytes += read.data.length;
      scriptFiles.push({ relPath: item.relPosix, content: read.data.toString('utf8') });
    } catch {
      skippedScripts.push(item.relPosix);
    }
  }

  const targetOf = (relPosix: string) => {
    try { return fs.readlinkSync(path.join(safeRoot, ...relPosix.split('/'))); } catch { return null; }
  };
  return { workflows, workflowsDiscovered, workflowsFailed, scriptFiles, skippedScripts: withoutScannedLinks(skippedScripts, scriptFiles, targetOf) };
}

function readGitBlobsBatch(absRoot: string, blobs: GitTreeBlob[]): Map<string, string> {
  const out = new Map<string, string>();
  const env = offlineGitEnv();
  let idx = 0;
  while (idx < blobs.length) {
    const chunk: GitTreeBlob[] = [];
    let chunkBytes = 0;
    while (idx < blobs.length && chunk.length < GIT_BATCH_MAX_FILES) {
      const next = blobs[idx]!;
      if (chunk.length > 0 && chunkBytes + next.size > GIT_BATCH_MAX_BYTES) break;
      chunk.push(next);
      chunkBytes += next.size;
      idx++;
    }
    const input = chunk.map((b) => b.oid).join('\n') + '\n';
    const res = spawnSync('git', [...OFFLINE_GIT_FLAGS, '-C', absRoot, 'cat-file', '--batch'], {
      input,
      env,
      timeout: 30_000,
      maxBuffer: Math.max(chunkBytes + chunk.length * 128 + 65_536, 1024 * 1024),
    });
    if (res.status !== 0 || res.error) {
      const stderr = res.stderr ? res.stderr.toString('utf8').trim() : '';
      throw new CiAuditError(
        'CI_AUDIT_BASE_REF_MISSING',
        2,
        'git cat-file --batch failed while reading local base objects (partial clone objects may be missing locally)',
        stderr || res.error?.message,
      );
    }
    const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? '', 'utf8');
    let offset = 0;
    for (const blob of chunk) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl < 0) break;
      const header = buf.subarray(offset, nl).toString('utf8');
      offset = nl + 1;
      const parts = header.split(' ');
      if (parts[1] === 'missing') continue;
      const byteLen = Number.parseInt(parts[2] ?? '', 10);
      if (!Number.isFinite(byteLen) || offset + byteLen > buf.length) break;
      out.set(blob.relPosix, buf.subarray(offset, offset + byteLen).toString('utf8'));
      offset += byteLen + 1;
    }
  }
  return out;
}

export function discoverGitRefSources(repoRoot: string, ref: string): DiscoveredSources {
  const absRoot = path.resolve(repoRoot);
  const lsRes = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', absRoot, 'ls-tree', '-r', '-l', '-z', ref, '--', '.github/workflows', ...SCRIPT_DIRS],
    { encoding: 'utf8', env: offlineGitEnv(), timeout: 20_000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (lsRes.status !== 0 || lsRes.error) {
    throw new CiAuditError(
      'CI_AUDIT_BASE_REF_MISSING',
      2,
      `Could not list local files at base ref "${ref}"`,
      lsRes.stderr?.trim() || lsRes.error?.message,
    );
  }

  const workflowBlobs: GitTreeBlob[] = [];
  const scriptCandidates: GitTreeBlob[] = [];
  const linkBlobs: GitTreeBlob[] = [];
  const oversizedExtlessBins: string[] = [];
  const workflowsFailed: WorkflowParseFailure[] = [];
  const skippedScripts: string[] = [];
  let workflowsDiscovered = 0;

  for (const record of lsRes.stdout.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx < 0) continue;
    const meta = record.slice(0, tabIdx).trim().split(/\s+/);
    const relPosix = record.slice(tabIdx + 1);
    const mode = meta[0];
    const objType = meta[1];
    const oid = meta[2];
    const sizeRaw = meta[3] ?? '';
    const size = Number.parseInt(sizeRaw, 10);
    if (!oid) continue;

    if (isWorkflowFile(relPosix)) {
      workflowsDiscovered++;
      if (objType !== 'blob' || mode === '120000') {
        workflowsFailed.push({ file: relPosix, error: `Unsupported git object mode ${mode ?? 'unknown'}` });
        continue;
      }
      if (!Number.isFinite(size)) {
        workflowsFailed.push({ file: relPosix, error: `Base workflow blob unavailable locally (${sizeRaw || 'unknown'})` });
        continue;
      }
      if (size > MAX_WORKFLOW_BYTES) {
        workflowsFailed.push({ file: relPosix, error: `Workflow exceeds ${MAX_WORKFLOW_BYTES} byte limit` });
        continue;
      }
      workflowBlobs.push({ relPosix, oid, size });
      continue;
    }

    if (!isEligibleScriptPath(relPosix)) continue;
    if (objType !== 'blob' || mode === '120000') {
      if (mode === '120000') {
        skippedScripts.push(relPosix);
        if (size <= 255) linkBlobs.push({ relPosix, oid, size });
      }
      continue;
    }
    if (!Number.isFinite(size)) {
      skippedScripts.push(relPosix);
      continue;
    }
    if (size > MAX_SCRIPT_BYTES) {
      if (path.extname(relPosix) === '' && relPosix.startsWith('bin/')) {
        oversizedExtlessBins.push(relPosix);
      } else {
        skippedScripts.push(relPosix);
      }
      continue;
    }
    scriptCandidates.push({ relPosix, oid, size });
  }

  if (oversizedExtlessBins.length > 0) {
    const realScripts = findShebangScriptsAtRef(absRoot, ref, oversizedExtlessBins);
    for (const rel of oversizedExtlessBins) {
      if (realScripts.has(rel)) skippedScripts.push(rel);
    }
  }

  workflowBlobs.sort((a, b) => compareAscii(a.relPosix, b.relPosix));
  scriptCandidates.sort((a, b) => compareAscii(a.relPosix, b.relPosix));

  const boundedScripts: GitTreeBlob[] = [];
  let totalScriptBytes = 0;
  for (const sc of scriptCandidates) {
    if (boundedScripts.length >= MAX_SCRIPTS_SCANNED || totalScriptBytes + sc.size > MAX_TOTAL_SCRIPT_BYTES) {
      skippedScripts.push(sc.relPosix);
      continue;
    }
    totalScriptBytes += sc.size;
    boundedScripts.push(sc);
  }

  const contents = readGitBlobsBatch(absRoot, [...workflowBlobs, ...boundedScripts, ...linkBlobs]);
  const workflows: ParsedWorkflow[] = [];
  for (const wf of workflowBlobs) {
    const raw = contents.get(wf.relPosix);
    if (raw === undefined) {
      workflowsFailed.push({ file: wf.relPosix, error: 'git cat-file did not return local blob' });
      continue;
    }
    try {
      workflows.push(parseWorkflowYaml(wf.relPosix, raw));
    } catch (err) {
      workflowsFailed.push({ file: wf.relPosix, error: (err as Error).message });
    }
  }

  const scriptFiles: Array<{ relPath: string; content: string }> = [];
  for (const sc of boundedScripts) {
    const raw = contents.get(sc.relPosix);
    if (raw === undefined) {
      skippedScripts.push(sc.relPosix);
      continue;
    }
    if (path.extname(sc.relPosix) === '' && sc.relPosix.startsWith('bin/')) {
      if (raw.includes('\0') || !raw.startsWith('#!')) continue;
    }
    scriptFiles.push({ relPath: sc.relPosix, content: raw });
  }

  const targetOf = (relPosix: string) => (linkBlobs.some((l) => l.relPosix === relPosix) ? contents.get(relPosix) ?? null : null);
  return { workflows, workflowsDiscovered, workflowsFailed, scriptFiles, skippedScripts: withoutScannedLinks(skippedScripts, scriptFiles, targetOf) };
}
