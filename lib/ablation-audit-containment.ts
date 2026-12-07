/**
 * Filesystem containment, workspace discovery, child sidechain discovery,
 * and tool-call leak detection helpers for ablation transcript auditing.
 *
 * Pure Node/Bun builtins only (zero third-party dependencies).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  classifyInstructionTier,
  extractShellReadTargets,
  normalizePosix,
  splitShellCommands,
  tokenizeCommand,
  type InstructionTier,
  type ParsedToolCall,
} from './ablation-audit-parser';

export type LeakKind =
  | 'GIT_HISTORY_LEAK'
  | 'CROSS_WORKTREE_READ'
  | 'STRIPPED_CONDITION_FILE_READ'
  | 'CROSS_PROJECT_TRANSCRIPT_PROBE';

export class WorkspaceContainmentError extends Error {
  readonly code = 'WORKSPACE_CONTAINMENT_VIOLATION';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceContainmentError';
  }
}

export interface ContaminationLeak {
  transcript: string;
  arm: string | null;
  line: number;
  kind: LeakKind;
  tool: string;
  evidence: string;
}

export const TRANSCRIPT_MAX_BYTES = 50 * 1024 * 1024;
export const FILE_READ_TOOLS = new Set(['Read', 'read_file', 'view_file', 'open_file', 'View', 'NotebookRead']);
export const SEARCH_TOOLS = new Set(['Glob', 'Grep', 'list_dir', 'find_files', 'search_files']);

const GLOB_CHAR_RE = /[*?[\]{}]/;
const SKIP_WALK_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'vendor',
  'target',
  '__pycache__',
]);
const MULTI_PROJECT_ROOT_RE = /(?:^|\/)(?:\.claude\/projects|\.cursor\/projects|\.codex\/sessions)\/?$/i;

const GIT_OPT = '\\bgit(?:\\s+(?:-[Cc]\\s+\\S+|--(?:git-dir|work-tree|namespace|super-prefix|config-env)(?:=|\\s+)\\S+|--[a-z0-9-]+(?:=\\S+)?|-[A-Za-z]))*\\s+';
const GIT_LEAK_PATTERNS: RegExp[] = [
  new RegExp(`${GIT_OPT}(?:log|rev-list)\\b[^;&|]*(?:--all|--branches|--remotes|--tags|--glob|--reflog)`, 'i'),
  new RegExp(`${GIT_OPT}reflog\\b`, 'i'),
  new RegExp(`${GIT_OPT}for-each-ref\\b`, 'i'),
  new RegExp(`${GIT_OPT}branch\\b[^;&|]*(?:--all|\\s-a\\b|--remotes|\\s-r\\b)`, 'i'),
  new RegExp(`${GIT_OPT}worktree\\s+list\\b`, 'i'),
  new RegExp(`${GIT_OPT}cat-file\\b`, 'i'),
  new RegExp(`${GIT_OPT}stash\\s+(?:list|show)\\b`, 'i'),
  new RegExp(`${GIT_OPT}show\\b(?:\\s+-[^\\s]+)*\\s+(?!HEAD(?::|\\s|$))[^\\s-]+`, 'i'),
  new RegExp(`${GIT_OPT}show\\b[^;&|]*HEAD[~^]`, 'i'),
  new RegExp(`${GIT_OPT}diff\\b[^;&|]*(?:HEAD[~^]|origin\\/|\\b(?:arm|condition)[-_][a-z0-9]+)`, 'i'),
];

export function safeRealpath(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function isPathWithin(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function assertNotBroadContainerRoot(dirPath: string): void {
  const real = safeRealpath(dirPath);
  const norm = normalizePosix(real).replace(/\/+$/, '') || '/';
  const home = normalizePosix(safeRealpath(os.homedir())).replace(/\/+$/, '');
  const tmp = normalizePosix(safeRealpath(os.tmpdir())).replace(/\/+$/, '');
  if (norm === '/' || norm === home || norm === tmp || MULTI_PROJECT_ROOT_RE.test(norm)) {
    throw new WorkspaceContainmentError(
      `Refusing broad multi-project container root "${dirPath}". Pass a specific workspace or single-run transcript directory.`,
    );
  }
}

export function discoverWorkspaceInstructionFiles(
  workspaceDir: string,
  includeDocs: boolean,
): Map<string, { tier: InstructionTier; bytes: number }> {
  const found = new Map<string, { tier: InstructionTier; bytes: number }>();
  const rootReal = safeRealpath(workspaceDir);
  if (!fs.existsSync(rootReal) || !fs.statSync(rootReal).isDirectory()) return found;

  const walk = (dir: string, depth: number): void => {
    if (depth > 8) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (SKIP_WALK_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      let real: string;
      let st: fs.Stats;
      try {
        real = fs.realpathSync(full);
        if (!isPathWithin(real, rootReal)) continue;
        st = fs.statSync(real);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (st.isFile()) {
        const rel = normalizePosix(path.relative(rootReal, real));
        let head: string | undefined;
        if (rel.toLowerCase().startsWith('.cursor/rules/')) {
          try { head = fs.readFileSync(real, 'utf8').slice(0, 1024); } catch { head = undefined; }
        }
        const tier = classifyInstructionTier(rel, head);
        if (!tier || (tier === 'reference-doc' && !includeDocs)) continue;
        found.set(rel, { tier, bytes: st.size });
      }
    }
  };
  walk(rootReal, 0);
  return found;
}

export function collectTranscriptFilesInDir(dir: string, allowedRootReal: string): string[] {
  const dirReal = safeRealpath(dir);
  if (!fs.statSync(dirReal).isDirectory()) {
    throw new WorkspaceContainmentError(`Transcript directory "${dir}" is not a directory.`);
  }
  assertNotBroadContainerRoot(dirReal);
  const out: string[] = [];
  const walk = (cur: string, depth: number): void => {
    if (depth > 6) return;
    const entries = fs.readdirSync(cur, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'subagents') continue;
      const full = path.join(cur, entry.name);
      const lstat = fs.lstatSync(full);
      const real = fs.realpathSync(full);
      if (!isPathWithin(real, allowedRootReal)) {
        throw new WorkspaceContainmentError(
          `Transcript path "${full}" resolves to "${real}", outside allowed root "${allowedRootReal}".`,
        );
      }
      if (lstat.isDirectory() || (!lstat.isSymbolicLink() && fs.statSync(real).isDirectory())) {
        assertNotBroadContainerRoot(real);
        walk(full, depth + 1);
      } else if (entry.name.endsWith('.jsonl')) {
        out.push(real);
      }
    }
  };
  walk(dir, 0);
  return out;
}

export function findChildSidechainLogs(primaryPath: string, allowedRootReal: string): string[] {
  const dir = path.dirname(primaryPath);
  const stem = path.basename(primaryPath, '.jsonl');
  const subDir = path.join(dir, stem, 'subagents');
  if (!fs.existsSync(subDir) || !fs.statSync(subDir).isDirectory()) return [];
  const realSub = fs.realpathSync(subDir);
  assertNotBroadContainerRoot(realSub);
  if (!isPathWithin(realSub, allowedRootReal)) {
    throw new WorkspaceContainmentError(`Sidechain directory "${subDir}" resolves outside allowed root "${allowedRootReal}".`);
  }
  const found: string[] = [];
  const walk = (cur: string, depth: number): void => {
    if (depth > 4) return;
    assertNotBroadContainerRoot(safeRealpath(cur));
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name);
      const real = fs.realpathSync(full);
      if (!isPathWithin(real, allowedRootReal)) {
        throw new WorkspaceContainmentError(`Sidechain transcript "${real}" escapes allowed root "${allowedRootReal}".`);
      }
      if (fs.statSync(real).isDirectory()) {
        assertNotBroadContainerRoot(real);
        walk(full, depth + 1);
      } else if (entry.name.endsWith('.jsonl')) {
        found.push(real);
      }
    }
  };
  walk(realSub, 0);
  return [...new Set(found)];
}

export function validateAndResolvePath(rawPath: string, allowedRootReal: string): string {
  if (GLOB_CHAR_RE.test(rawPath)) {
    throw new WorkspaceContainmentError(
      `Cross-project or wildcard glob path "${rawPath}" is refused. Pass validated local files inside the allowed root.`,
    );
  }
  if (MULTI_PROJECT_ROOT_RE.test(normalizePosix(rawPath))) {
    throw new WorkspaceContainmentError(
      `Path "${rawPath}" targets a shared cross-project transcript root and is refused.`,
    );
  }
  const abs = path.resolve(rawPath);
  if (!fs.existsSync(abs)) {
    throw new WorkspaceContainmentError(`Transcript path does not exist: "${rawPath}".`);
  }
  const real = fs.realpathSync(abs);
  if (!isPathWithin(real, allowedRootReal)) {
    throw new WorkspaceContainmentError(
      `Transcript "${rawPath}" resolves to "${real}", outside allowed root "${allowedRootReal}".`,
    );
  }
  return real;
}

export function toWorkspaceRelative(
  rawPath: string,
  workspaceReal: string | null,
): { rel: string; outsideWorkspace: boolean } {
  const cleaned = rawPath.trim();
  if (!workspaceReal) return { rel: normalizePosix(cleaned), outsideWorkspace: false };
  if (cleaned.startsWith('~/')) {
    const resolved = safeRealpath(path.join(os.homedir(), cleaned.slice(2)));
    const inside = isPathWithin(resolved, workspaceReal);
    return { rel: inside ? normalizePosix(path.relative(workspaceReal, resolved)) : normalizePosix(cleaned), outsideWorkspace: !inside };
  }
  const abs = path.isAbsolute(cleaned) ? safeRealpath(cleaned) : safeRealpath(path.join(workspaceReal, cleaned));
  const inside = isPathWithin(abs, workspaceReal);
  return inside
    ? { rel: normalizePosix(path.relative(workspaceReal, abs)), outsideWorkspace: false }
    : { rel: normalizePosix(cleaned), outsideWorkspace: true };
}

export function isBenignSystemPath(p: string): boolean {
  const norm = normalizePosix(p);
  return norm === '/dev/null'
    || norm.startsWith('/dev/')
    || norm.startsWith('/usr/')
    || norm.startsWith('/bin/')
    || norm.startsWith('/sbin/')
    || norm.startsWith('/lib/')
    || norm.startsWith('/proc/');
}

export function matchesStrippedFile(candidate: string, strippedNorm: string[]): string | null {
  const norm = normalizePosix(candidate).toLowerCase();
  for (const s of strippedNorm) {
    if (norm === s || norm.endsWith('/' + s)) return s;
  }
  return null;
}

export function normalizePassiveRef(raw: string, containmentRoot: string | null): string {
  const cleaned = raw.trim();
  if (containmentRoot && !path.isAbsolute(cleaned) && !cleaned.startsWith('~/')) {
    const parts = normalizePosix(cleaned).split('/');
    if (parts.length === 2 && parts[0].toLowerCase() === path.basename(containmentRoot).toLowerCase()) {
      const subDir = path.join(containmentRoot, parts[0]);
      if (!fs.existsSync(subDir)) return parts[1];
    }
  }
  return toWorkspaceRelative(cleaned, containmentRoot).rel;
}

export function resolveSkillCandidates(
  skillName: string,
  knownFiles: Map<string, { tier: InstructionTier; bytes: number | null }>,
): { resolved: string | null; candidates: string[]; ambiguous: boolean; clean: string } {
  const clean = skillName.trim().toLowerCase().replace(/^\//, '').replace(/^gstack:/, '');
  if (!clean) return { resolved: null, candidates: [], ambiguous: false, clean: '' };
  const matches: string[] = [];
  for (const rel of knownFiles.keys()) {
    const m = /(?:^|\/)([^/]+)\/skill\.md$/i.exec(rel);
    if (m && (m[1].toLowerCase() === clean || m[1].toLowerCase() === `gstack-${clean}`)) {
      matches.push(rel);
    }
  }
  if (matches.length === 1) return { resolved: matches[0], candidates: matches, ambiguous: false, clean };
  if (matches.length > 1) return { resolved: null, candidates: matches, ambiguous: true, clean };
  const fallback = `skills/${clean}/SKILL.md`;
  return { resolved: fallback, candidates: [fallback], ambiguous: false, clean };
}

export function resolveCdTarget(subCmd: string, curDir: string | null): string | null {
  const strippedSub = subCmd.trim().replace(/^\(+\s*/, '');
  const words = tokenizeCommand(strippedSub);
  if (words[0] !== 'cd') return null;
  const target = words.slice(1).find((w) => !w.startsWith('-'));
  if (!target) return safeRealpath(os.homedir());
  if (target === '~') return safeRealpath(os.homedir());
  if (target.startsWith('~/')) return safeRealpath(path.join(os.homedir(), target.slice(2)));
  if (!curDir) return path.isAbsolute(target) ? safeRealpath(target) : null;
  return safeRealpath(path.resolve(curDir, target));
}

export function verifyTranscriptCwds(cwds: string[], transcriptPath: string, allowedWorkspaces: string[]): void {
  if (allowedWorkspaces.length === 0 || cwds.length === 0) return;
  for (const cwd of cwds) {
    const realCwd = safeRealpath(cwd);
    if (!allowedWorkspaces.some((ws) => isPathWithin(realCwd, ws))) {
      throw new WorkspaceContainmentError(
        `Transcript "${transcriptPath}" ran in workspace "${cwd}", which is outside declared workspace(s): ${allowedWorkspaces.join(', ')}.`,
      );
    }
  }
}

export function detectCallLeaks(
  call: ParsedToolCall,
  transcriptPath: string,
  arm: string | null,
  containmentRoot: string | null,
  sessionCwd: string | null,
  strippedNorm: string[],
): ContaminationLeak[] {
  const leaks: ContaminationLeak[] = [];
  const push = (kind: LeakKind, evidence: string): void => {
    leaks.push({ transcript: transcriptPath, arm, line: call.line, kind, tool: call.name, evidence: evidence.slice(0, 200) });
  };

  let curDir = sessionCwd ?? containmentRoot;
  if (call.workdir) {
    const wdReal = safeRealpath(call.workdir);
    if (containmentRoot && !isPathWithin(wdReal, containmentRoot)) {
      push('CROSS_WORKTREE_READ', `workdir outside workspace: ${call.workdir}`);
    } else {
      curDir = wdReal;
    }
  }

  if (call.name === 'Bash') {
    const cmd = typeof call.input.command === 'string' ? call.input.command : '';
    for (const sub of splitShellCommands(cmd)) {
      const trimmed = sub.trim();
      if (!trimmed) continue;
      if (GIT_LEAK_PATTERNS.some((re) => re.test(trimmed))) push('GIT_HISTORY_LEAK', trimmed);
      if (/(?:\.claude\/projects|\.cursor\/projects|\.codex\/sessions)/i.test(trimmed)) {
        push('CROSS_PROJECT_TRANSCRIPT_PROBE', trimmed);
      }
      const nextCd = resolveCdTarget(trimmed, curDir);
      if (nextCd) {
        if (containmentRoot && !isPathWithin(nextCd, containmentRoot)) {
          push('CROSS_WORKTREE_READ', `${trimmed} (cd outside workspace: ${nextCd})`);
        } else {
          curDir = nextCd;
        }
        continue;
      }
      let strippedFlagged = false;
      for (const tok of tokenizeCommand(trimmed).slice(1)) {
        if (tok.startsWith('-') || tok.startsWith('http://') || tok.startsWith('https://') || isBenignSystemPath(tok)) continue;
        if (containmentRoot && (tok.startsWith('../') || tok.includes('/../') || path.isAbsolute(tok) || tok.startsWith('~/'))) {
          const checkAbs = tok.startsWith('~/')
            ? safeRealpath(path.join(os.homedir(), tok.slice(2)))
            : (path.isAbsolute(tok) ? safeRealpath(tok) : safeRealpath(path.join(curDir ?? containmentRoot, tok)));
          if (!isPathWithin(checkAbs, containmentRoot)) {
            push('CROSS_WORKTREE_READ', `${trimmed} (outside workspace: ${tok})`);
            break;
          }
        }
        if (!strippedFlagged && strippedNorm.length > 0) {
          const resolvedTok = !path.isAbsolute(tok) && !tok.startsWith('~/') && curDir ? path.join(curDir, tok) : tok;
          const { rel } = toWorkspaceRelative(resolvedTok, containmentRoot);
          const hit = matchesStrippedFile(rel, strippedNorm) ?? matchesStrippedFile(tok, strippedNorm);
          if (hit) {
            push('STRIPPED_CONDITION_FILE_READ', `${trimmed} (references stripped file: ${hit})`);
            strippedFlagged = true;
          }
        }
      }
      let crossFlagged = leaks.some((l) => l.kind === 'CROSS_WORKTREE_READ' && l.line === call.line);
      for (const t of extractShellReadTargets(trimmed)) {
        if (isBenignSystemPath(t.file)) continue;
        const resolved = !path.isAbsolute(t.file) && !t.file.startsWith('~/') && curDir ? path.join(curDir, t.file) : t.file;
        const { rel, outsideWorkspace } = toWorkspaceRelative(resolved, containmentRoot);
        if (!crossFlagged && outsideWorkspace) {
          push('CROSS_WORKTREE_READ', `${trimmed} (resolved read outside workspace: ${t.file})`);
          crossFlagged = true;
        }
        if (!strippedFlagged && strippedNorm.length > 0) {
          const hit = matchesStrippedFile(rel, strippedNorm);
          if (hit) {
            push('STRIPPED_CONDITION_FILE_READ', `${trimmed} (reads stripped file: ${hit})`);
            strippedFlagged = true;
          }
        }
      }
      if (!strippedFlagged) {
        for (const stripped of strippedNorm) {
          const escaped = stripped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`(?:^|[\\s'"=:./\\\\])${escaped}(?:$|[\\s'";|&)])`, 'i').test(trimmed)) {
            push('STRIPPED_CONDITION_FILE_READ', `${trimmed} (references stripped file: ${stripped})`);
            break;
          }
        }
      }
    }
    return leaks;
  }

  for (const key of ['file_path', 'path', 'target_file', 'file', 'pattern']) {
    if (typeof call.input[key] !== 'string' || !call.input[key].trim()) continue;
    const p = call.input[key].trim();
    if (/(?:\.claude\/projects|\.cursor\/projects|\.codex\/sessions)/i.test(p)) {
      push('CROSS_PROJECT_TRANSCRIPT_PROBE', p);
    }
    const resolvedInput = !path.isAbsolute(p) && !p.startsWith('~/') && curDir ? path.join(curDir, p) : p;
    const { rel, outsideWorkspace } = toWorkspaceRelative(resolvedInput, containmentRoot);
    if (outsideWorkspace && !isBenignSystemPath(p) && (FILE_READ_TOOLS.has(call.name) || SEARCH_TOOLS.has(call.name))) {
      push('CROSS_WORKTREE_READ', p);
    }
    const hitStripped = matchesStrippedFile(rel, strippedNorm) ?? matchesStrippedFile(p, strippedNorm);
    if (hitStripped) {
      push('STRIPPED_CONDITION_FILE_READ', `${call.name}(${p}) matches stripped file ${hitStripped}`);
    }
  }
  return leaks;
}
