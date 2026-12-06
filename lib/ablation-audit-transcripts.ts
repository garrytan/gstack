/**
 * Workspace-scoped transcript containment, instruction file-open accounting,
 * unobserved on-demand skill protection, and contamination leak detection.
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
  parseSessionTranscript,
  shellReadFailed,
  splitShellCommands,
  tokenizeCommand,
  UnknownTranscriptShapeError,
  type InstructionTier,
  type ParsedToolCall,
  type ParsedTranscript,
  type TranscriptFormat,
} from './ablation-audit-parser';

export {
  classifyInstructionTier,
  isCodexRolloutText,
  normalizePosix,
  parseSessionTranscript,
  UnknownTranscriptShapeError,
  type InstructionTier,
  type ParsedToolCall,
  type ParsedTranscript,
  type TranscriptFormat,
} from './ablation-audit-parser';

export const TRANSCRIPT_MAX_BYTES = 32 * 1024 * 1024;
export type FileObservationStatus = 'opened' | 'passive-only' | 'unobserved';
export type AblationEligibility = 'observed-active' | 'requires-bounded-ablation' | 'exempt-unobserved-on-demand';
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

export interface FileOpenSummary {
  file: string;
  bytes: number | null;
  tier: InstructionTier;
  status: FileObservationStatus;
  opens: number;
  opens_by_arm: Record<string, number>;
  sessions_opened: number;
  opened_rate: number;
  passive_only: boolean;
  unobserved: boolean;
  eligible_for_auto_deletion: boolean;
  ablation_eligibility: AblationEligibility;
  protection_reason: string | null;
}

export interface TranscriptRunRecord {
  transcript: string;
  arm: string | null;
  format: TranscriptFormat | null;
  session_id: string | null;
  cwds: string[];
  status: 'completed' | 'dropout' | 'error';
  contaminated: boolean;
  leaks_count: number;
  opened_files: string[];
  passive_files: string[];
}

export interface TranscriptIttSummary {
  assigned_runs: number;
  completed_runs: number;
  dropped_runs: number;
  contaminated_runs: number;
  dropout_rate: number;
  contamination_rate: number;
}

export interface TranscriptPerProtocolSummary {
  adherent_runs: number;
  excluded_runs: number;
  excluded_rate: number;
}

export interface TranscriptAuditReport {
  verdict: 'ABLATION_TRANSCRIPTS_CLEAN' | 'ABLATION_CONTAMINATION_DETECTED';
  reporting_order: ['itt', 'per_protocol'];
  workspace: string | null;
  allowed_root: string;
  itt: TranscriptIttSummary;
  per_protocol: TranscriptPerProtocolSummary;
  files: FileOpenSummary[];
  unobserved_on_demand_skills: string[];
  leaks: ContaminationLeak[];
  runs: TranscriptRunRecord[];
}

export interface ReplicateManifestEntry {
  arm?: string;
  transcript?: string | null;
  worktree?: string;
  status?: 'completed' | 'dropout' | 'error';
  stripped_files?: string[];
}

export interface AuditTranscriptsOptions {
  inputs: string[];
  dir?: string;
  workspace?: string;
  allowedRoot?: string;
  allowWorktrees?: string[];
  strippedFiles?: string[];
  expectFiles?: string[];
  includeDocs?: boolean;
  includeSidechain?: boolean;
  manifest?: ReplicateManifestEntry[];
}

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
const FILE_READ_TOOLS = new Set(['Read', 'read_file', 'view_file', 'open_file', 'View', 'NotebookRead']);
const SEARCH_TOOLS = new Set(['Glob', 'Grep', 'list_dir', 'find_files', 'search_files']);
const MULTI_PROJECT_ROOT_RE = /(?:^|\/)(?:\.claude\/projects|\.cursor\/projects|\.codex\/sessions)\/?$/i;
const GIT_LEAK_PATTERNS: RegExp[] = [
  /\bgit(?:\s+-[Cc]\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+(?:log|rev-list)\b[^;&|]*(?:--all|--branches|--remotes|--tags|--glob|--reflog)/i,
  /\bgit(?:\s+-[Cc]\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+reflog\b/i,
  /\bgit(?:\s+-[Cc]\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+for-each-ref\b/i,
  /\bgit(?:\s+-[Cc]\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+branch\b[^;&|]*(?:--all|\s-a\b|--remotes|\s-r\b)/i,
  /\bgit(?:\s+-[Cc]\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+worktree\s+list\b/i,
  /\bgit(?:\s+-[Cc]\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+cat-file\b/i,
  /\bgit(?:\s+-[Cc]\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+stash\s+(?:list|show)\b/i,
  /\bgit(?:\s+-[Cc]\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+show\b(?:\s+-[^\s]+)*\s+(?!HEAD(?::|\s|$))[^\s-]+/i,
  /\bgit(?:\s+-[Cc]\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+show\b[^;&|]*HEAD[~^]/i,
  /\bgit(?:\s+-[Cc]\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+diff\b[^;&|]*(?:HEAD[~^]|origin\/|\b(?:arm|condition)[-_][a-z0-9]+)/i,
];

function safeRealpath(p: string): string {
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

function assertNotBroadContainerRoot(dirPath: string): void {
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

function discoverWorkspaceInstructionFiles(workspaceDir: string, includeDocs: boolean): Map<string, { tier: InstructionTier; bytes: number }> {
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

function collectTranscriptFilesInDir(dir: string, allowedRootReal: string): string[] {
  if (!fs.statSync(dir).isDirectory()) {
    throw new WorkspaceContainmentError(`Transcript directory "${dir}" is not a directory.`);
  }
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
        walk(full, depth + 1);
      } else if (entry.name.endsWith('.jsonl')) {
        out.push(real);
      }
    }
  };
  walk(dir, 0);
  return out;
}

function validateAndResolvePath(rawPath: string, allowedRootReal: string): string {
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

function toWorkspaceRelative(rawPath: string, workspaceReal: string | null): { rel: string; outsideWorkspace: boolean } {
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

function isBenignSystemPath(p: string): boolean {
  const norm = normalizePosix(p);
  return norm === '/dev/null'
    || norm.startsWith('/dev/')
    || norm.startsWith('/usr/')
    || norm.startsWith('/bin/')
    || norm.startsWith('/sbin/')
    || norm.startsWith('/lib/')
    || norm.startsWith('/proc/');
}

function matchesStrippedFile(candidate: string, strippedNorm: string[]): string | null {
  const norm = normalizePosix(candidate).toLowerCase();
  for (const s of strippedNorm) {
    if (norm === s || norm.endsWith('/' + s)) return s;
  }
  return null;
}

function detectCallLeaks(
  call: ParsedToolCall,
  transcriptPath: string,
  arm: string | null,
  workspaceReal: string | null,
  strippedNorm: string[],
): ContaminationLeak[] {
  const leaks: ContaminationLeak[] = [];
  const push = (kind: LeakKind, evidence: string): void => {
    leaks.push({ transcript: transcriptPath, arm, line: call.line, kind, tool: call.name, evidence: evidence.slice(0, 200) });
  };

  let callBase = workspaceReal;
  if (call.workdir && workspaceReal) {
    const wdReal = safeRealpath(call.workdir);
    if (!isPathWithin(wdReal, workspaceReal)) {
      push('CROSS_WORKTREE_READ', `workdir outside workspace: ${call.workdir}`);
    } else {
      callBase = wdReal;
    }
  }

  if (call.name === 'Bash') {
    const cmd = typeof call.input.command === 'string' ? call.input.command : '';
    for (const sub of splitShellCommands(cmd)) {
      const trimmed = sub.trim();
      if (!trimmed) continue;
      if (GIT_LEAK_PATTERNS.some((re) => re.test(trimmed))) {
        push('GIT_HISTORY_LEAK', trimmed);
      }
      if (/(?:\.claude\/projects|\.cursor\/projects|\.codex\/sessions)/i.test(trimmed)) {
        push('CROSS_PROJECT_TRANSCRIPT_PROBE', trimmed);
      }
      for (const tok of tokenizeCommand(trimmed).slice(1)) {
        if (tok.startsWith('-') || tok.startsWith('http://') || tok.startsWith('https://') || isBenignSystemPath(tok)) continue;
        if (workspaceReal && (tok.startsWith('../') || tok.includes('/../') || path.isAbsolute(tok) || tok.startsWith('~/'))) {
          const checkAbs = tok.startsWith('~/')
            ? safeRealpath(path.join(os.homedir(), tok.slice(2)))
            : (path.isAbsolute(tok) ? safeRealpath(tok) : safeRealpath(path.join(callBase ?? workspaceReal, tok)));
          if (!isPathWithin(checkAbs, workspaceReal)) {
            push('CROSS_WORKTREE_READ', `${trimmed} (outside workspace: ${tok})`);
            break;
          }
        }
      }
      for (const stripped of strippedNorm) {
        const escaped = stripped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?:^|[\\s'"=:./\\\\])${escaped}(?:$|[\\s'";|&)])`, 'i').test(trimmed)) {
          push('STRIPPED_CONDITION_FILE_READ', `${trimmed} (references stripped file: ${stripped})`);
          break;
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
    const { rel, outsideWorkspace } = toWorkspaceRelative(p, workspaceReal);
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

function resolveSkillFile(skillName: string, knownFiles: Map<string, { tier: InstructionTier; bytes: number | null }>): string {
  const clean = skillName.trim().toLowerCase().replace(/^\//, '').replace(/^gstack:/, '');
  for (const rel of knownFiles.keys()) {
    const m = /(?:^|\/)skills\/(?:.*\/)?([^/]+)\/skill\.md$/i.exec(rel);
    if (m && (m[1].toLowerCase() === clean || m[1].toLowerCase() === `gstack-${clean}`)) return rel;
  }
  return `skills/${clean}/SKILL.md`;
}

function collectOpenedFiles(
  parsed: ParsedTranscript,
  workspaceReal: string | null,
  knownFiles: Map<string, { tier: InstructionTier; bytes: number | null }>,
): Map<string, number> {
  const opened = new Map<string, number>();
  const bump = (rel: string): void => {
    opened.set(rel, (opened.get(rel) ?? 0) + 1);
  };
  const register = (raw: string, baseDir: string | null): void => {
    const resolvedInput = !path.isAbsolute(raw) && !raw.startsWith('~/') && baseDir ? path.join(baseDir, raw) : raw;
    const { rel } = toWorkspaceRelative(resolvedInput, workspaceReal);
    const tier = classifyInstructionTier(rel);
    if (tier || knownFiles.has(rel)) {
      bump(rel);
      if (!knownFiles.has(rel)) knownFiles.set(rel, { tier: tier ?? 'reference-doc', bytes: null });
    }
  };
  for (const s of parsed.injectedSkills) register(s, workspaceReal);
  for (const s of parsed.slashSkills) {
    const resolved = resolveSkillFile(s, knownFiles);
    bump(resolved);
    if (!knownFiles.has(resolved)) knownFiles.set(resolved, { tier: 'on-demand', bytes: null });
  }
  for (const call of parsed.toolCalls) {
    const callBase = call.workdir ? safeRealpath(call.workdir) : workspaceReal;
    if (call.name === 'Skill') {
      const skillArg = typeof call.input.skill === 'string'
        ? call.input.skill
        : (typeof call.input.command === 'string' ? call.input.command : '');
      if (skillArg.trim()) {
        const resolved = resolveSkillFile(skillArg.split(/\s+/)[0], knownFiles);
        bump(resolved);
        if (!knownFiles.has(resolved)) knownFiles.set(resolved, { tier: 'on-demand', bytes: null });
      }
      continue;
    }
    if (FILE_READ_TOOLS.has(call.name)) {
      if (!call.hasResult || call.isError) continue;
      for (const key of ['file_path', 'path', 'target_file', 'file']) {
        if (typeof call.input[key] === 'string' && call.input[key].trim()) register(call.input[key], callBase);
      }
      continue;
    }
    if (call.name === 'Bash' && typeof call.input.command === 'string') {
      if (!call.hasResult) continue;
      const targets = extractShellReadTargets(call.input.command);
      const allFiles = targets.map((t) => t.file);
      for (const target of targets) {
        if (!shellReadFailed(call.output, target.file, target.isLastSingle, call.isError, allFiles)) {
          register(target.file, callBase);
        }
      }
    }
  }
  return opened;
}

function verifyTranscriptCwds(cwds: string[], transcriptPath: string, allowedWorkspaces: string[]): void {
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

interface ResolvedAuditTarget {
  arm: string | null;
  transcriptPath: string | null;
  worktreeReal: string | null;
  status: 'completed' | 'dropout' | 'error';
  strippedFiles: string[];
}

function resolveAuditTargets(opts: AuditTranscriptsOptions): {
  allowedRootReal: string;
  workspaceReal: string | null;
  targets: ResolvedAuditTarget[];
} {
  const workspaceReal = opts.workspace ? safeRealpath(opts.workspace) : null;
  let allowedRootRaw: string | undefined = opts.allowedRoot;
  if (!allowedRootRaw) {
    if (opts.dir) {
      assertNotBroadContainerRoot(opts.dir);
      allowedRootRaw = opts.dir;
    } else if (workspaceReal) {
      allowedRootRaw = workspaceReal;
    } else {
      throw new WorkspaceContainmentError(
        'Missing containment boundary: pass --allowed-root <dir>, --workspace <dir>, or --dir <single-run-dir>.',
      );
    }
  }
  assertNotBroadContainerRoot(allowedRootRaw);
  const allowedRootReal = safeRealpath(allowedRootRaw);
  const baseStripped = (opts.strippedFiles ?? []).map((f) => normalizePosix(f).toLowerCase());
  const targets: ResolvedAuditTarget[] = [];

  if (opts.manifest && opts.manifest.length > 0) {
    for (const entry of opts.manifest) {
      const st = entry.status ?? 'completed';
      const wt = entry.worktree ? safeRealpath(entry.worktree) : workspaceReal;
      const mergedStripped = [...baseStripped, ...(entry.stripped_files ?? []).map((f) => normalizePosix(f).toLowerCase())];
      if (!entry.transcript) {
        targets.push({ arm: entry.arm ?? null, transcriptPath: null, worktreeReal: wt, status: st === 'completed' ? 'dropout' : st, strippedFiles: mergedStripped });
        continue;
      }
      const resolved = validateAndResolvePath(entry.transcript, allowedRootReal);
      targets.push({ arm: entry.arm ?? null, transcriptPath: resolved, worktreeReal: wt, status: st, strippedFiles: mergedStripped });
    }
    return { allowedRootReal, workspaceReal, targets };
  }

  const filePaths: string[] = [];
  if (opts.dir) {
    const dirReal = validateAndResolvePath(opts.dir, allowedRootReal);
    filePaths.push(...collectTranscriptFilesInDir(dirReal, allowedRootReal));
  }
  for (const input of opts.inputs) {
    const resolved = validateAndResolvePath(input, allowedRootReal);
    if (fs.statSync(resolved).isDirectory()) filePaths.push(...collectTranscriptFilesInDir(resolved, allowedRootReal));
    else filePaths.push(resolved);
  }
  for (const fp of [...new Set(filePaths)]) {
    targets.push({ arm: null, transcriptPath: fp, worktreeReal: null, status: 'completed', strippedFiles: baseStripped });
  }
  if (targets.length === 0) {
    throw new WorkspaceContainmentError('No .jsonl transcript files discovered in the provided path(s).');
  }
  return { allowedRootReal, workspaceReal, targets };
}

interface RunAccumulator {
  knownFiles: Map<string, { tier: InstructionTier; bytes: number | null }>;
  allLeaks: ContaminationLeak[];
  runs: TranscriptRunRecord[];
  fileOpenTotals: Map<string, number>;
  fileOpenByArm: Map<string, Record<string, number>>;
  fileSessionSet: Map<string, Set<number>>;
  filePassiveSet: Set<string>;
}

function auditSingleRun(
  target: ResolvedAuditTarget,
  runIdx: number,
  workspaceReal: string | null,
  allowedWorkspaces: string[],
  includeSidechain: boolean,
  acc: RunAccumulator,
): void {
  if (!target.transcriptPath || target.status !== 'completed') {
    acc.runs.push({
      transcript: target.transcriptPath ?? `(dropped-run-${runIdx + 1})`,
      arm: target.arm,
      format: null,
      session_id: null,
      cwds: [],
      status: target.status === 'completed' ? 'dropout' : target.status,
      contaminated: false,
      leaks_count: 0,
      opened_files: [],
      passive_files: [],
    });
    return;
  }

  const stat = fs.statSync(target.transcriptPath);
  if (stat.size > TRANSCRIPT_MAX_BYTES) {
    throw new WorkspaceContainmentError(
      `Transcript "${target.transcriptPath}" is ${stat.size} bytes, exceeding the ${TRANSCRIPT_MAX_BYTES} byte limit.`,
    );
  }
  const rawText = fs.readFileSync(target.transcriptPath, 'utf8');
  const parsed = parseSessionTranscript(rawText, { includeSidechain });
  const runWorkspaces = target.worktreeReal ? [target.worktreeReal] : allowedWorkspaces;
  verifyTranscriptCwds(parsed.cwds, target.transcriptPath, runWorkspaces);

  let runWs = target.worktreeReal ?? workspaceReal;
  if (parsed.cwds.length > 0 && runWorkspaces.length > 0) {
    const realCwd = safeRealpath(parsed.cwds[0]);
    const matchedRoot = runWorkspaces.find((ws) => isPathWithin(realCwd, ws));
    runWs = matchedRoot ?? realCwd;
  }

  const runLeaks: ContaminationLeak[] = [];
  for (const injected of parsed.injectedPassiveFiles) {
    const { rel } = toWorkspaceRelative(injected, runWs);
    const hitStripped = matchesStrippedFile(rel, target.strippedFiles) ?? matchesStrippedFile(injected, target.strippedFiles);
    if (hitStripped) {
      runLeaks.push({
        transcript: target.transcriptPath,
        arm: target.arm,
        line: 1,
        kind: 'STRIPPED_CONDITION_FILE_READ',
        tool: 'harness-context',
        evidence: `harness delivered stripped file "${hitStripped}" in session context`,
      });
    }
  }
  for (const call of parsed.toolCalls) {
    runLeaks.push(...detectCallLeaks(call, target.transcriptPath, target.arm, runWs, target.strippedFiles));
  }
  acc.allLeaks.push(...runLeaks);

  const opened = collectOpenedFiles(parsed, runWs, acc.knownFiles);
  const armKey = target.arm ?? 'all';
  for (const [rel, count] of opened.entries()) {
    acc.fileOpenTotals.set(rel, (acc.fileOpenTotals.get(rel) ?? 0) + count);
    const byArm = acc.fileOpenByArm.get(rel) ?? {};
    byArm[armKey] = (byArm[armKey] ?? 0) + count;
    acc.fileOpenByArm.set(rel, byArm);
    const set = acc.fileSessionSet.get(rel) ?? new Set<number>();
    set.add(runIdx);
    acc.fileSessionSet.set(rel, set);
  }

  const passiveNormalized: string[] = [];
  for (const pf of parsed.passiveFiles) {
    const { rel } = toWorkspaceRelative(pf, runWs);
    passiveNormalized.push(rel);
    acc.filePassiveSet.add(rel);
    if (!acc.knownFiles.has(rel)) {
      acc.knownFiles.set(rel, { tier: classifyInstructionTier(rel) ?? 'always-on', bytes: null });
    }
  }

  acc.runs.push({
    transcript: target.transcriptPath,
    arm: target.arm,
    format: parsed.format,
    session_id: parsed.sessionId,
    cwds: parsed.cwds,
    status: 'completed',
    contaminated: runLeaks.length > 0,
    leaks_count: runLeaks.length,
    opened_files: [...opened.keys()].sort(),
    passive_files: [...new Set(passiveNormalized)].sort(),
  });
}

function buildFileSummaries(acc: RunAccumulator, assignedRuns: number): FileOpenSummary[] {
  return [...acc.knownFiles.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, meta]) => {
      const opens = acc.fileOpenTotals.get(file) ?? 0;
      const sessionsOpened = acc.fileSessionSet.get(file)?.size ?? 0;
      const isOnDemand = meta.tier === 'on-demand';
      const status: FileObservationStatus = opens > 0 ? 'opened' : (isOnDemand ? 'unobserved' : 'passive-only');
      const unobserved = status === 'unobserved';
      const passiveOnly = status === 'passive-only';
      const ablationEligibility: AblationEligibility = unobserved
        ? 'exempt-unobserved-on-demand'
        : (passiveOnly ? 'requires-bounded-ablation' : 'observed-active');
      const protectionReason = unobserved
        ? 'on-demand skill was unobserved in this run; never eligible for auto-deletion'
        : (passiveOnly ? 'passive-only file requires bounded ablation with headroom check before pruning' : null);
      return {
        file,
        bytes: meta.bytes,
        tier: meta.tier,
        status,
        opens,
        opens_by_arm: acc.fileOpenByArm.get(file) ?? {},
        sessions_opened: sessionsOpened,
        opened_rate: assignedRuns > 0 ? Number((sessionsOpened / assignedRuns).toFixed(4)) : 0,
        passive_only: passiveOnly || (opens === 0 && acc.filePassiveSet.has(file)),
        unobserved,
        eligible_for_auto_deletion: false,
        ablation_eligibility: ablationEligibility,
        protection_reason: protectionReason,
      };
    });
}

export function auditTranscripts(opts: AuditTranscriptsOptions): TranscriptAuditReport {
  const { allowedRootReal, workspaceReal, targets } = resolveAuditTargets(opts);
  const allowedWorkspaces: string[] = [];
  if (workspaceReal) allowedWorkspaces.push(workspaceReal);
  for (const wt of opts.allowWorktrees ?? []) allowedWorkspaces.push(safeRealpath(wt));

  const knownFiles = new Map<string, { tier: InstructionTier; bytes: number | null }>();
  if (workspaceReal) {
    for (const [rel, meta] of discoverWorkspaceInstructionFiles(workspaceReal, opts.includeDocs === true)) {
      knownFiles.set(rel, meta);
    }
  }
  for (const ef of opts.expectFiles ?? []) {
    const rel = normalizePosix(ef);
    if (!knownFiles.has(rel)) {
      const abs = workspaceReal ? path.join(workspaceReal, rel) : null;
      const bytes = abs && fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.statSync(abs).size : null;
      knownFiles.set(rel, { tier: classifyInstructionTier(rel) ?? 'reference-doc', bytes });
    }
  }

  const acc: RunAccumulator = {
    knownFiles,
    allLeaks: [],
    runs: [],
    fileOpenTotals: new Map(),
    fileOpenByArm: new Map(),
    fileSessionSet: new Map(),
    filePassiveSet: new Set(),
  };

  targets.forEach((target, idx) => {
    auditSingleRun(target, idx, workspaceReal, allowedWorkspaces, opts.includeSidechain === true, acc);
  });

  const assignedRuns = acc.runs.length;
  const completedRuns = acc.runs.filter((r) => r.status === 'completed').length;
  const droppedRuns = assignedRuns - completedRuns;
  const contaminatedRuns = acc.runs.filter((r) => r.contaminated).length;
  const adherentRuns = acc.runs.filter((r) => r.status === 'completed' && !r.contaminated).length;
  const excludedRuns = assignedRuns - adherentRuns;
  const files = buildFileSummaries(acc, assignedRuns);

  return {
    verdict: acc.allLeaks.length > 0 ? 'ABLATION_CONTAMINATION_DETECTED' : 'ABLATION_TRANSCRIPTS_CLEAN',
    reporting_order: ['itt', 'per_protocol'],
    workspace: workspaceReal,
    allowed_root: allowedRootReal,
    itt: {
      assigned_runs: assignedRuns,
      completed_runs: completedRuns,
      dropped_runs: droppedRuns,
      contaminated_runs: contaminatedRuns,
      dropout_rate: assignedRuns > 0 ? Number((droppedRuns / assignedRuns).toFixed(4)) : 0,
      contamination_rate: assignedRuns > 0 ? Number((contaminatedRuns / assignedRuns).toFixed(4)) : 0,
    },
    per_protocol: {
      adherent_runs: adherentRuns,
      excluded_runs: excludedRuns,
      excluded_rate: assignedRuns > 0 ? Number((excludedRuns / assignedRuns).toFixed(4)) : 0,
    },
    files,
    unobserved_on_demand_skills: files.filter((f) => f.unobserved).map((f) => f.file),
    leaks: acc.allLeaks,
    runs: acc.runs,
  };
}
