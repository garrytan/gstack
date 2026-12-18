/**
 * review-task-continuity-delta — batched tree/working-tree dependency scanning,
 * unified-zero diff parsing, safe scoped-delta promotion, same-tree edge
 * reachability, and verified dispatch targeted-class extraction.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readLedgerEvents, readManifestMeta } from './branch-review-starts';
import { isAuthoritativeForChannel } from './lab-provenance';
import { isGatePath } from './review-depth';
import { matchRisk } from './review-risk';
import { isUnavailable, loadPolicyFromBase, loadPolicyFromHead, matchesAny } from './ship-policy';
import { spawnSync } from './spawn-sync';
import type { BranchReviewRound } from './branch-review-rounds';
import {
  gitIsAncestor, gitOut, gitRawOut, isSafeUnderRoot, lstatOrMissing, resolveMergeBase, SHA40_RE,
  type Env, type GitRevSnapshot, type TaskContinuityDelta, type TaskContinuityRecord,
} from './review-task-continuity-store';

const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|sh|bash|py)$/i;
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const AUTH_PATH_RE = /auth|login|session|token|oauth|jwt|cred/i;
const MAX_DEP_SCAN_FILES = 5000;
const MAX_DEP_FILE_BYTES = 1024 * 1024;
const GIT_ENV: Env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

export function parsePorcelainZ(buf: Buffer | null): string[] {
  if (!buf) return [];
  const out: string[] = [], parts = buf.toString('utf8').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2), filePath = entry.slice(3);
    if (filePath) out.push(filePath);
    if (xy.includes('R') || xy.includes('C')) i++;
  }
  return out;
}

export function parseUnifiedZeroLines(diffText: string): { added: Record<string, string[]>; removed: Record<string, string[]> } {
  const added: Record<string, string[]> = {}, removed: Record<string, string[]> = {};
  let curFile: string | null = null, prevFile: string | null = null;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('--- a/')) { prevFile = line.slice(6).trim(); continue; }
    if (line.startsWith('--- /dev/null')) { prevFile = null; continue; }
    if (line.startsWith('+++ b/')) { curFile = line.slice(6).trim(); continue; }
    if (line.startsWith('+++ /dev/null')) { curFile = prevFile; continue; }
    if (!curFile || line.startsWith('@@ ') || line.startsWith('diff --git ')) continue;
    if (line.startsWith('+')) (added[curFile] ??= []).push(line.slice(1));
    else if (line.startsWith('-')) (removed[curFile] ??= []).push(line.slice(1));
  }
  return { added, removed };
}

export function resolveRowHexCommit(cwd: string, row: Record<string, unknown>): string {
  const full = [row.commit_full, row.commit, row.head].find((v): v is string => typeof v === 'string' && SHA40_RE.test(v.trim()));
  if (full) return full.trim().toLowerCase();
  const raw = typeof row.commit === 'string' ? row.commit.trim() : '';
  if (!/^[0-9a-f]{7,40}$/i.test(raw)) return '';
  return gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`])?.toLowerCase() ?? '';
}

export function hasAncestorBranch(task: TaskContinuityRecord, env: Env, startBranch: string, targetBranch: string): boolean {
  const seen = new Set<string>(), trs = Array.isArray(task.transitions) ? task.transitions : [];
  let cur = startBranch;
  while (cur && !seen.has(cur)) {
    if (cur === targetBranch) return true;
    seen.add(cur);
    const tr = [...trs].reverse().find(t => t && typeof t === 'object' && !Array.isArray(t) && t.to_branch === cur && isAuthoritativeForChannel(t, env));
    if (!tr) break;
    cur = tr.from_branch;
  }
  return false;
}

export function isSameTreeEdgeReachable(
  fromHead: string, toHead: string, treeSha: string,
  edges: ReadonlyArray<{ from_head: string; to_head: string; from_tree: string; to_tree: string }>,
): boolean {
  const f = fromHead.toLowerCase(), t = toHead.toLowerCase(), tr = treeSha.toLowerCase();
  if (f === t) return true;
  const same = edges.filter(e => e.from_tree === tr && e.to_tree === tr);
  if (!same.length) return false;
  const seen = new Set<string>([f]), q = [f];
  while (q.length > 0) {
    const cur = q.shift()!;
    for (const e of same) {
      const next = e.from_head === cur ? e.to_head : e.to_head === cur ? e.from_head : null;
      if (!next || seen.has(next)) continue;
      if (next === t) return true;
      seen.add(next); q.push(next);
    }
  }
  return false;
}

export function collectVerifiedTargetedClasses(
  stateRoot: string,
  rounds: readonly BranchReviewRound[],
  targetHead: string,
  targetTree: string,
  env: Env,
): Set<string> {
  const classes = new Set<string>();
  const tTree = targetTree.toLowerCase();
  const extractTreeSha = (v: unknown): string => typeof v === 'string' ? v.trim().split(/\s+/)[0]?.toLowerCase() ?? '' : '';
  for (const r of rounds) {
    if (!isAuthoritativeForChannel(r, env) || !r.out || !r.ledger) continue;
    if (r.status === 'in_progress' || r.status === 'stopped' || r.blocking_open.length > 0 || r.unlocated_blocking) continue;
    if (r.tree.toLowerCase() !== tTree) continue;
    const mfPath = path.join(r.out, 'pass-manifest.json');
    if (!isSafeUnderRoot(stateRoot, mfPath) || !isSafeUnderRoot(stateRoot, r.ledger)) continue;
    const mf = readManifestMeta(mfPath);
    if (!mf || !Array.isArray(mf.readers)) continue;
    if (typeof mf.bound_tree === 'string' && mf.bound_tree.toLowerCase() !== tTree) continue;
    const ls = lstatOrMissing(r.ledger);
    if (!ls.exists || ls.stat.isSymbolicLink() || !ls.stat.isFile()) continue;
    const events = readLedgerEvents(r.ledger);
    const renderedClasses = new Map<string, Set<string>>();
    const validOutput = new Set<string>();
    const cancelled = new Set<string>();
    for (const ev of events) {
      const rdr = typeof ev.reader === 'string' ? ev.reader : '';
      if (!rdr.startsWith('targeted')) continue;
      if (ev.event === 'rendered' && ev.role === 'targeted') {
        const evTree = extractTreeSha(ev.tree);
        if (evTree && evTree !== tTree) continue;
        const cset = renderedClasses.get(rdr) ?? new Set<string>();
        if (Array.isArray(ev.classes)) for (const c of ev.classes) if (typeof c === 'string' && c.trim()) cset.add(c.trim());
        renderedClasses.set(rdr, cset);
      } else if (ev.event === 'output') {
        const verdictState = ev.verdict && typeof ev.verdict === 'object' ? (ev.verdict as Record<string, unknown>).state : undefined;
        const evTree = extractTreeSha(ev.tree);
        if (ev.review !== false && ev.tree_ok !== false && verdictState !== 'invalid' && (!evTree || evTree === tTree)) validOutput.add(rdr);
      } else if (ev.event === 'cancelled' || ev.event === 'quarantined') {
        cancelled.add(rdr);
      }
    }
    for (const rdr of mf.readers) {
      if (rdr.role !== 'targeted' || rdr.quarantined || rdr.state !== 'collected') continue;
      const rdrTree = extractTreeSha((rdr as { tree?: unknown }).tree);
      if (rdrTree && rdrTree !== tTree) continue;
      const rName = typeof rdr.reader === 'string' ? rdr.reader : 'targeted';
      if (cancelled.has(rName) && !validOutput.has(rName)) continue;
      if (!validOutput.has(rName)) continue;
      const rClasses = (rdr as { classes?: unknown }).classes;
      const rendered = renderedClasses.get(rName);
      if (Array.isArray(rClasses)) {
        for (const c of rClasses) if (typeof c === 'string' && c.trim() && (!rendered || rendered.size === 0 || rendered.has(c.trim()))) classes.add(c.trim());
      }
    }
  }
  return classes;
}

function readBlobsBatched(cwd: string, treeSha: string, rels: readonly string[]): { contents: Map<string, string>; oversize: Set<string>; failed: boolean } {
  const contents = new Map<string, string>(), oversize = new Set<string>();
  if (!rels.length) return { contents, oversize, failed: false };
  const input = rels.map(r => `${treeSha}:${r}\n`).join('');
  const res = spawnSync('git', ['cat-file', '--batch'], { cwd, input, timeout: 20_000, maxBuffer: 64 * 1024 * 1024, env: GIT_ENV });
  if (res.status !== 0 || !res.stdout) return { contents, oversize, failed: true };
  const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(String(res.stdout), 'utf8');
  let offset = 0;
  for (const rel of rels) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) return { contents, oversize, failed: true };
    const header = buf.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    if (header.endsWith(' missing')) continue;
    const parts = header.split(' ');
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) return { contents, oversize, failed: true };
    if (size <= MAX_DEP_FILE_BYTES) contents.set(rel, buf.subarray(offset, offset + size).toString('utf8'));
    else oversize.add(rel);
    offset += size + 1;
  }
  return { contents, oversize, failed: false };
}

export function scanReverseImportCallers(
  cwd: string, treeSha: string, headSha: string, dirty: boolean, seedFiles: readonly string[],
): { affectedDeps: string[]; affectedTests: string[]; scanIncomplete: boolean } {
  const depSet = new Set<string>(), testSet = new Set<string>(seedFiles.filter(f => TEST_PATH_RE.test(f)));
  let scanIncomplete = false;
  const cwdHead = gitOut(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])?.toLowerCase();
  const useWorkTree = dirty || (cwdHead === headSha.toLowerCase() && gitOut(cwd, ['status', '--porcelain']) === '');
  const lsRaw = useWorkTree ? gitOut(cwd, ['ls-files']) : gitOut(cwd, ['ls-tree', '-r', '--name-only', treeSha]);
  if (lsRaw === null) return { affectedDeps: [], affectedTests: [...testSet].sort(), scanIncomplete: true };
  const trackedFiles = lsRaw.split('\n').map(s => s.trim()).filter(Boolean), trackedSet = new Set(trackedFiles);
  const candidates: string[] = [];
  for (const rel of trackedFiles) {
    const isBinNoExt = rel.startsWith('bin/') && !path.posix.extname(rel);
    if (!CODE_EXT_RE.test(rel) && !isBinNoExt) continue;
    if (candidates.length >= MAX_DEP_SCAN_FILES) { scanIncomplete = true; break; }
    candidates.push(rel);
  }
  const reverseGraph = new Map<string, Set<string>>();
  const resolveImport = (importer: string, spec: string): string | null => {
    if (!spec.startsWith('.')) return null;
    const j = path.posix.normalize(path.posix.join(path.posix.dirname(importer), spec));
    const stem = j.replace(/\.(?:[cm]?js)$/i, '');
    for (const c of [j, `${j}.ts`, `${j}.tsx`, `${j}.js`, `${j}.jsx`, `${j}.mjs`, `${j}.cjs`, `${j}.mts`, `${j}/index.ts`, `${j}/index.tsx`, `${j}/index.js`, ...(stem !== j ? [`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`] : [])]) if (trackedSet.has(c)) return c;
    return null;
  };
  const scanText = (rel: string, content: string) => {
    if (rel.startsWith('bin/') && !path.posix.extname(rel) && !content.startsWith('#!')) return;
    for (const re of [/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g, /\b(?:require|import)\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g]) {
      for (const m of content.matchAll(re)) {
        const target = m[1] ? resolveImport(rel, m[1]) : null;
        if (!target) continue;
        (reverseGraph.get(target) ?? reverseGraph.set(target, new Set()).get(target)!).add(rel);
      }
    }
  };
  if (useWorkTree) {
    for (const rel of candidates) {
      try {
        const full = path.join(cwd, rel), st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.size > MAX_DEP_FILE_BYTES) { if (!TEST_PATH_RE.test(rel)) scanIncomplete = true; continue; }
        scanText(rel, fs.readFileSync(full, 'utf8'));
      } catch { if (!TEST_PATH_RE.test(rel)) scanIncomplete = true; }
    }
  } else {
    const batch = readBlobsBatched(cwd, treeSha, candidates);
    if (batch.failed) scanIncomplete = true;
    for (const rel of batch.oversize) if (!TEST_PATH_RE.test(rel)) scanIncomplete = true;
    for (const [rel, content] of batch.contents) scanText(rel, content);
  }
  const visited = new Set<string>(seedFiles), queue = [...seedFiles];
  while (queue.length > 0) {
    for (const caller of reverseGraph.get(queue.shift()!) ?? []) {
      if (visited.has(caller)) continue;
      visited.add(caller);
      if (TEST_PATH_RE.test(caller)) testSet.add(caller); else depSet.add(caller);
      queue.push(caller);
    }
  }
  return { affectedDeps: [...depSet].sort(), affectedTests: [...testSet].sort(), scanIncomplete };
}

function matchesPolicyRiskPath(cwd: string, filePaths: readonly string[], baseRef?: string): boolean {
  try {
    const globs = new Set<string>();
    if (baseRef) {
      const baseLoad = loadPolicyFromBase(cwd, baseRef);
      if (!isUnavailable(baseLoad)) for (const g of baseLoad.policy.review.risk_paths) globs.add(g);
    }
    const headLoad = loadPolicyFromHead(cwd);
    for (const g of headLoad.policy.review.risk_paths) globs.add(g);
    if (!globs.size) return false;
    const list = [...globs];
    return filePaths.some(f => matchesAny(list, f));
  } catch { return false; }
}

export function isSafeScopedPromotion(cwd: string, fullCleanHead: string, toHead: string, baseRef: string): boolean {
  if (!SHA40_RE.test(fullCleanHead) || !SHA40_RE.test(toHead) || !gitIsAncestor(cwd, fullCleanHead, toHead)) return false;
  const mbFrom = resolveMergeBase(cwd, baseRef, fullCleanHead), mbTo = resolveMergeBase(cwd, baseRef, toHead);
  if (!mbFrom || !mbTo || mbFrom !== mbTo) return false;
  const toTree = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${toHead}^{tree}`])?.toLowerCase();
  if (!toTree || !SHA40_RE.test(toTree)) return false;
  const ns = gitOut(cwd, ['diff', '--numstat', '--no-renames', fullCleanHead, toHead]);
  const ud = gitOut(cwd, ['diff', '--unified=0', '--no-ext-diff', '--no-renames', fullCleanHead, toHead]);
  if (ns === null || ud === null) return false;
  let lines = 0; const files: string[] = [];
  for (const l of ns.split('\n')) { if (!l.trim()) continue; const [a, d, f] = l.split('\t'); if (a === '-' || d === '-' || !f) return false; lines += Number(a) + Number(d); files.push(f); }
  if (lines > 500) return false;
  const deps = scanReverseImportCallers(cwd, toTree, toHead, false, files);
  if (deps.scanIncomplete) return false;
  const allAffected = [...files, ...deps.affectedDeps];
  if (allAffected.some(f => isGatePath(f)) || matchesPolicyRiskPath(cwd, allAffected, baseRef)) return false;
  const { added, removed } = parseUnifiedZeroLines(ud);
  return matchRisk({ codePaths: allAffected, added, removed, executables: allAffected.filter(f => f.startsWith('bin/')), scopeAuth: allAffected.some(f => AUTH_PATH_RE.test(f)) }).size === 0;
}

export function computeDeltaAndAffectedDependencies(
  cwd: string, snap: { head: string; tree: string; merge_base: string; base_ref?: string }, rev: GitRevSnapshot, currentMergeBase: string, skipDepScan = false,
): TaskContinuityDelta {
  const baseMoved = currentMergeBase !== snap.merge_base, predIsAncestor = gitIsAncestor(cwd, snap.head, rev.head);
  const [diffFrom, diffTo] = predIsAncestor && !baseMoved ? [snap.head, rev.head] : [snap.tree, rev.tree];
  const changedSet = new Set<string>();
  const nameOnlyRaw = gitOut(cwd, ['diff', '--name-only', '--no-renames', diffFrom, diffTo]);
  for (const line of (nameOnlyRaw ?? '').split('\n')) if (line.trim()) changedSet.add(line.trim());
  if (rev.dirty) for (const p of parsePorcelainZ(gitRawOut(cwd, ['status', '--porcelain', '-z', '--untracked-files=normal']))) changedSet.add(p);
  const numstatRaw = gitOut(cwd, ['diff', '--numstat', '--no-renames', diffFrom, diffTo]);
  let scanIncomplete = nameOnlyRaw === null || numstatRaw === null, hasBinaryDelta = false, deltaLines = 0;
  for (const line of (numstatRaw ?? '').split('\n')) {
    if (!line.trim()) continue;
    const [a, d] = line.split('\t');
    if (a === '-' || d === '-') { hasBinaryDelta = true; continue; }
    if (Number.isFinite(Number(a))) deltaLines += Number(a);
    if (Number.isFinite(Number(d))) deltaLines += Number(d);
  }
  if (rev.dirty && deltaLines === 0) deltaLines = Math.max(1, changedSet.size);
  const changedFiles = [...changedSet].sort();
  let affectedDeps: string[] = [], affectedTests: string[] = changedFiles.filter(f => TEST_PATH_RE.test(f));
  if (!skipDepScan) {
    const depRes = scanReverseImportCallers(cwd, rev.tree, rev.head, rev.dirty, changedFiles);
    affectedDeps = depRes.affectedDeps; affectedTests = depRes.affectedTests;
    if (depRes.scanIncomplete) scanIncomplete = true;
  }
  const allAffected = [...changedFiles, ...affectedDeps];
  const unifiedDiff = gitOut(cwd, ['diff', '--unified=0', '--no-ext-diff', '--no-renames', diffFrom, diffTo]);
  if (unifiedDiff === null) scanIncomplete = true;
  const { added, removed } = parseUnifiedZeroLines(unifiedDiff ?? '');
  const executables = allAffected.filter(f => f.startsWith('bin/'));
  const riskHits = matchRisk({ codePaths: allAffected, added, removed, executables, scopeAuth: allAffected.some(f => AUTH_PATH_RE.test(f)) });
  const touchedGateOrRisk = hasBinaryDelta || allAffected.some(f => isGatePath(f)) || matchesPolicyRiskPath(cwd, allAffected, snap.base_ref) || riskHits.size > 0;
  return {
    base_moved: baseMoved, predecessor_is_ancestor: predIsAncestor, changed_files: changedFiles,
    affected_dependencies: affectedDeps, affected_tests: affectedTests, delta_lines: deltaLines,
    touched_gate_or_risk: touchedGateOrRisk, ...(scanIncomplete ? { scan_incomplete: true } : {}),
  };
}
