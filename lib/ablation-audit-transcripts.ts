/**
 * Workspace-scoped transcript containment, instruction file-open accounting,
 * unobserved on-demand skill protection, and contamination leak detection.
 *
 * Pure Node/Bun builtins only (zero third-party dependencies).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  classifyInstructionTier,
  extractShellReadTargets,
  normalizePosix,
  parseSessionTranscript,
  shellReadFailed,
  splitShellCommands,
  UnknownTranscriptShapeError,
  type InstructionTier,
  type ParsedToolCall,
  type ParsedTranscript,
  type TranscriptFormat,
} from './ablation-audit-parser';
import {
  assertNotBroadContainerRoot,
  collectTranscriptFilesInDir,
  detectCallLeaks,
  discoverWorkspaceInstructionFiles,
  FILE_READ_TOOLS,
  findChildSidechainLogs,
  isPathWithin,
  matchesStrippedFile,
  normalizePassiveRef,
  resolveCdTarget,
  resolveSkillCandidates,
  safeRealpath,
  toWorkspaceRelative,
  TRANSCRIPT_MAX_BYTES,
  validateAndResolvePath,
  verifyTranscriptCwds,
  WorkspaceContainmentError,
  type ContaminationLeak,
  type LeakKind,
} from './ablation-audit-containment';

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
export {
  isPathWithin,
  WorkspaceContainmentError,
  type ContaminationLeak,
  type LeakKind,
} from './ablation-audit-containment';

export class ManifestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestValidationError';
  }
}

const VALID_MANIFEST_STATUSES = new Set(['completed', 'dropout', 'error']);

export type FileObservationStatus = 'opened' | 'passive-only' | 'unobserved';
export type AblationEligibility = 'observed-active' | 'requires-bounded-ablation' | 'exempt-unobserved-on-demand';
export type TranscriptAuditVerdict =
  | 'ABLATION_TRANSCRIPTS_CLEAN'
  | 'ABLATION_CONTAMINATION_DETECTED'
  | 'ABLATION_TRANSCRIPTS_UNVERIFIED_WORKSPACE';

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
  eligible_for_auto_deletion: false;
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
  verdict: TranscriptAuditVerdict;
  reporting_order: ['itt', 'per_protocol'];
  workspace: string | null;
  allowed_root: string;
  workspace_verified: boolean;
  cross_worktree_checked: boolean;
  warnings: string[];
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

function collectOpenedFiles(
  parsed: ParsedTranscript,
  containmentRoot: string | null,
  sessionCwd: string | null,
  runKnownFiles: Map<string, { tier: InstructionTier; bytes: number | null }>,
  unionKnownFiles: Map<string, { tier: InstructionTier; bytes: number | null }>,
  ambiguousWarnings: string[],
): Map<string, number> {
  const opened = new Map<string, number>();
  const bump = (rel: string): void => {
    opened.set(rel, (opened.get(rel) ?? 0) + 1);
  };
  const ensureKnown = (rel: string, tier: InstructionTier): void => {
    if (!unionKnownFiles.has(rel)) unionKnownFiles.set(rel, { tier, bytes: null });
  };
  const register = (raw: string, baseDir: string | null): void => {
    const resolvedInput = !path.isAbsolute(raw) && !raw.startsWith('~/') && baseDir ? path.join(baseDir, raw) : raw;
    const { rel } = toWorkspaceRelative(resolvedInput, containmentRoot);
    const tier = classifyInstructionTier(rel);
    if (tier || runKnownFiles.has(rel) || unionKnownFiles.has(rel)) {
      bump(rel);
      ensureKnown(rel, tier ?? 'reference-doc');
    }
  };
  const recordSkillOpen = (skillToken: string): void => {
    const lookup = resolveSkillCandidates(skillToken, runKnownFiles);
    if (lookup.ambiguous) {
      ambiguousWarnings.push(`Ambiguous skill "/${lookup.clean}" matched multiple workspace definitions (${lookup.candidates.join(', ')}); left unresolved.`);
      return;
    }
    if (!lookup.resolved) return;
    bump(lookup.resolved);
    ensureKnown(lookup.resolved, 'on-demand');
  };
  const effectiveDefaultCwd = sessionCwd ?? containmentRoot;
  for (const s of parsed.injectedSkills) register(s, effectiveDefaultCwd);
  for (const s of parsed.slashSkills) recordSkillOpen(s);
  for (const call of parsed.toolCalls) {
    let callBase = call.workdir ? safeRealpath(call.workdir) : effectiveDefaultCwd;
    if (call.name === 'Skill') {
      if (!call.hasResult || call.isError) continue;
      const skillArg = typeof call.input.skill === 'string'
        ? call.input.skill
        : (typeof call.input.command === 'string' ? call.input.command : '');
      if (skillArg.trim()) recordSkillOpen(skillArg.split(/\s+/)[0]);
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
      const subCmds = splitShellCommands(call.input.command).map((c) => c.trim()).filter(Boolean);
      const allTargets = extractShellReadTargets(call.input.command);
      const allFiles = allTargets.map((t) => t.file);
      subCmds.forEach((sub, idx) => {
        const nextCd = resolveCdTarget(sub, callBase);
        if (nextCd) { callBase = nextCd; return; }
        const subTargets = extractShellReadTargets(sub);
        const isLast = idx === subCmds.length - 1;
        for (const t of subTargets) {
          const lastSingle = isLast && subTargets.length === 1;
          if (!shellReadFailed(call.output, t.file, lastSingle, call.isError, allFiles)) {
            register(t.file, callBase);
          }
        }
      });
    }
  }
  return opened;
}

interface ResolvedAuditTarget {
  arm: string | null;
  transcriptPath: string | null;
  worktreeReal: string | null;
  status: 'completed' | 'dropout' | 'error';
  strippedFiles: string[];
  preParsed?: ParsedTranscript;
  extraSidechains?: Array<{ path: string; parsed: ParsedTranscript }>;
}

function validateManifestEntry(raw: unknown, idx: number): ReplicateManifestEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ManifestValidationError(`Manifest entry #${idx + 1} must be a JSON object.`);
  }
  const entry = raw as Record<string, unknown>;
  if (entry.status !== undefined) {
    if (typeof entry.status !== 'string' || !VALID_MANIFEST_STATUSES.has(entry.status)) {
      throw new ManifestValidationError(
        `Manifest entry #${idx + 1} has invalid status "${String(entry.status)}". Expected one of: completed, dropout, error.`,
      );
    }
  }
  if (entry.arm !== undefined && typeof entry.arm !== 'string') {
    throw new ManifestValidationError(`Manifest entry #${idx + 1} field "arm" must be a string.`);
  }
  if (entry.transcript !== undefined && entry.transcript !== null && (typeof entry.transcript !== 'string' || !entry.transcript.trim())) {
    throw new ManifestValidationError(`Manifest entry #${idx + 1} field "transcript" must be a non-empty string or null.`);
  }
  if (entry.worktree !== undefined && (typeof entry.worktree !== 'string' || !entry.worktree.trim())) {
    throw new ManifestValidationError(`Manifest entry #${idx + 1} field "worktree" must be a non-empty string.`);
  }
  if (entry.stripped_files !== undefined) {
    if (!Array.isArray(entry.stripped_files) || !entry.stripped_files.every((x) => typeof x === 'string')) {
      throw new ManifestValidationError(`Manifest entry #${idx + 1} field "stripped_files" must be an array of strings.`);
    }
  }
  return entry as ReplicateManifestEntry;
}

function resolveAuditTargets(opts: AuditTranscriptsOptions): {
  allowedRootReal: string;
  workspaceReal: string | null;
  targets: ResolvedAuditTarget[];
  unmatchedSidechains: string[];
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

  if (opts.manifest !== undefined) {
    if (!Array.isArray(opts.manifest) || opts.manifest.length === 0) {
      throw new ManifestValidationError('Replicate manifest must be a non-empty array of entries.');
    }
    opts.manifest.forEach((rawEntry, idx) => {
      const entry = validateManifestEntry(rawEntry, idx);
      const st = entry.status ?? 'completed';
      const wt = entry.worktree ? safeRealpath(entry.worktree) : workspaceReal;
      const mergedStripped = [...baseStripped, ...(entry.stripped_files ?? []).map((f) => normalizePosix(f).toLowerCase())];
      if (!entry.transcript) {
        targets.push({ arm: entry.arm ?? null, transcriptPath: null, worktreeReal: wt, status: st === 'completed' ? 'dropout' : st, strippedFiles: mergedStripped });
        return;
      }
      const resolved = validateAndResolvePath(entry.transcript, allowedRootReal);
      targets.push({ arm: entry.arm ?? null, transcriptPath: resolved, worktreeReal: wt, status: st, strippedFiles: mergedStripped });
    });
    return { allowedRootReal, workspaceReal, targets, unmatchedSidechains: [] };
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
  const uniqueFiles = [...new Set(filePaths)];
  if (uniqueFiles.length === 0) {
    throw new WorkspaceContainmentError('No .jsonl transcript files discovered in the provided path(s).');
  }

  const includeSidechain = opts.includeSidechain === true;
  const primaryTargets: ResolvedAuditTarget[] = [];
  const codexChildren: Array<{ path: string; parsed: ParsedTranscript }> = [];
  for (const fp of uniqueFiles) {
    const parsed = readAndParseTranscript(fp, includeSidechain);
    if (parsed.format === 'codex' && parsed.subagent) {
      codexChildren.push({ path: fp, parsed });
    } else {
      primaryTargets.push({
        arm: null,
        transcriptPath: fp,
        worktreeReal: null,
        status: 'completed',
        strippedFiles: baseStripped,
        preParsed: parsed,
        extraSidechains: [],
      });
    }
  }
  if (primaryTargets.length === 0) {
    throw new UnknownTranscriptShapeError('Only subagent/sidechain transcripts were discovered with no primary session.');
  }
  const unmatchedSidechains: string[] = [];
  if (includeSidechain && codexChildren.length > 0) {
    const primaryById = new Map<string, ResolvedAuditTarget[]>();
    for (const pt of primaryTargets) {
      const sid = pt.preParsed?.sessionId;
      if (!sid) continue;
      const list = primaryById.get(sid) ?? [];
      list.push(pt);
      primaryById.set(sid, list);
    }
    const childById = new Map<string, { path: string; parsed: ParsedTranscript }>();
    for (const ch of codexChildren) {
      if (ch.parsed.sessionId) childById.set(ch.parsed.sessionId, ch);
    }
    for (const child of codexChildren) {
      let cursor = child.parsed.parentSessionId;
      const visited = new Set<string>(child.parsed.sessionId ? [child.parsed.sessionId] : []);
      let owner: ResolvedAuditTarget | null = null;
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        const pMatches = primaryById.get(cursor);
        if (pMatches && pMatches.length === 1) { owner = pMatches[0]; break; }
        if (pMatches && pMatches.length > 1) break;
        const parentChild = childById.get(cursor);
        cursor = parentChild?.parsed.parentSessionId ?? null;
      }
      if (owner) owner.extraSidechains!.push(child);
      else unmatchedSidechains.push(child.path);
    }
  }
  targets.push(...primaryTargets);
  return { allowedRootReal, workspaceReal, targets, unmatchedSidechains };
}

interface RunAccumulator {
  knownFiles: Map<string, { tier: InstructionTier; bytes: number | null }>;
  allLeaks: ContaminationLeak[];
  runs: TranscriptRunRecord[];
  fileOpenTotals: Map<string, number>;
  fileOpenByArm: Map<string, Record<string, number>>;
  fileSessionSet: Map<string, Set<number>>;
  filePassiveSet: Set<string>;
  unverifiedWorkspaceRuns: number;
  missingCwdRuns: number;
  unverifiedContainmentRuns: number;
  extraWarnings: string[];
}

function readAndParseTranscript(filePath: string, includeSidechain: boolean): ParsedTranscript {
  const stat = fs.statSync(filePath);
  if (stat.size > TRANSCRIPT_MAX_BYTES) {
    throw new WorkspaceContainmentError(`Transcript "${filePath}" is ${stat.size} bytes, exceeding the ${TRANSCRIPT_MAX_BYTES} byte limit.`);
  }
  return parseSessionTranscript(fs.readFileSync(filePath, 'utf8'), { includeSidechain });
}

function inspectParsedSource(
  parsed: ParsedTranscript,
  sourcePath: string,
  arm: string | null,
  containmentRoot: string | null,
  sessionCwd: string | null,
  strippedFiles: string[],
  runKnownFiles: Map<string, { tier: InstructionTier; bytes: number | null }>,
  unionKnownFiles: Map<string, { tier: InstructionTier; bytes: number | null }>,
): { leaks: ContaminationLeak[]; opened: Map<string, number>; passive: string[]; warnings: string[] } {
  const leaks: ContaminationLeak[] = [];
  for (const injected of parsed.injectedPassiveFiles) {
    const rel = normalizePassiveRef(injected, containmentRoot);
    const hit = matchesStrippedFile(rel, strippedFiles);
    if (hit) {
      leaks.push({
        transcript: sourcePath,
        arm,
        line: 1,
        kind: 'STRIPPED_CONDITION_FILE_READ',
        tool: 'harness-context',
        evidence: `harness delivered stripped file "${hit}" in session context`,
      });
    }
  }
  for (const skillPath of parsed.injectedSkills) {
    const { rel } = toWorkspaceRelative(skillPath, containmentRoot);
    const hit = matchesStrippedFile(rel, strippedFiles) ?? matchesStrippedFile(skillPath, strippedFiles);
    if (hit) {
      leaks.push({
        transcript: sourcePath,
        arm,
        line: 1,
        kind: 'STRIPPED_CONDITION_FILE_READ',
        tool: 'harness-skill-injection',
        evidence: `harness injected stripped skill "${hit}"`,
      });
    }
  }
  const ambiguousWarnings: string[] = [];
  for (const s of parsed.slashSkills) {
    const lookup = resolveSkillCandidates(s, runKnownFiles);
    for (const cand of lookup.candidates) {
      const hit = matchesStrippedFile(cand, strippedFiles);
      if (hit) {
        leaks.push({
          transcript: sourcePath,
          arm,
          line: 1,
          kind: 'STRIPPED_CONDITION_FILE_READ',
          tool: 'slash-skill',
          evidence: `slash command "/${s}" matched stripped skill "${hit}"`,
        });
        break;
      }
    }
  }
  for (const call of parsed.toolCalls) {
    if (call.name === 'Skill' && call.hasResult && !call.isError) {
      const skillArg = typeof call.input.skill === 'string'
        ? call.input.skill
        : (typeof call.input.command === 'string' ? call.input.command : '');
      if (skillArg.trim()) {
        const lookup = resolveSkillCandidates(skillArg.split(/\s+/)[0], runKnownFiles);
        for (const cand of lookup.candidates) {
          const hit = matchesStrippedFile(cand, strippedFiles);
          if (hit) {
            leaks.push({
              transcript: sourcePath,
              arm,
              line: call.line,
              kind: 'STRIPPED_CONDITION_FILE_READ',
              tool: 'Skill',
              evidence: `Skill(${skillArg}) matched stripped skill "${hit}"`,
            });
            break;
          }
        }
      }
    }
    leaks.push(...detectCallLeaks(call, sourcePath, arm, containmentRoot, sessionCwd, strippedFiles));
  }
  const opened = collectOpenedFiles(parsed, containmentRoot, sessionCwd, runKnownFiles, unionKnownFiles, ambiguousWarnings);
  const passive = parsed.passiveFiles.map((pf) => normalizePassiveRef(pf, containmentRoot));
  return { leaks, opened, passive, warnings: ambiguousWarnings };
}

function auditSingleRun(
  target: ResolvedAuditTarget,
  runIdx: number,
  workspaceReal: string | null,
  allowedRootReal: string,
  allowedWorkspaces: string[],
  worktreeInventories: Map<string, Map<string, { tier: InstructionTier; bytes: number | null }>>,
  includeSidechain: boolean,
  acc: RunAccumulator,
): void {
  if (!target.transcriptPath) {
    acc.runs.push({
      transcript: `(dropped-run-${runIdx + 1})`,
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

  let parsed: ParsedTranscript;
  try {
    parsed = target.preParsed ?? readAndParseTranscript(target.transcriptPath, includeSidechain);
  } catch (err) {
    if (target.status !== 'completed' && err instanceof UnknownTranscriptShapeError) {
      acc.unverifiedWorkspaceRuns += 1;
      acc.extraWarnings.push(`Non-completed run "${target.transcriptPath}" (${target.status}) had an incomplete journal (${err.message}); recorded as unverified.`);
      acc.runs.push({
        transcript: target.transcriptPath,
        arm: target.arm,
        format: null,
        session_id: null,
        cwds: [],
        status: target.status,
        contaminated: false,
        leaks_count: 0,
        opened_files: [],
        passive_files: [],
      });
      return;
    }
    throw err;
  }

  const runWorkspaces = target.worktreeReal ? [target.worktreeReal] : allowedWorkspaces;
  verifyTranscriptCwds(parsed.cwds, target.transcriptPath, runWorkspaces);

  const hasRecordedCwd = parsed.cwds.length > 0;
  const sessionCwd = hasRecordedCwd ? safeRealpath(parsed.cwds[0]) : (target.worktreeReal ?? workspaceReal);
  const declaredRoot = target.worktreeReal ?? workspaceReal;
  let containmentRoot = declaredRoot;
  if (sessionCwd && runWorkspaces.length > 0) {
    containmentRoot = runWorkspaces.find((ws) => isPathWithin(sessionCwd, ws)) ?? sessionCwd;
  } else if (!containmentRoot && sessionCwd) {
    containmentRoot = sessionCwd;
  }
  const hasDeclaredWorkspace = Boolean(declaredRoot) || (runWorkspaces.length > 0 && hasRecordedCwd);
  if (!hasDeclaredWorkspace) acc.unverifiedWorkspaceRuns += 1;
  if (!hasRecordedCwd) acc.missingCwdRuns += 1;
  if (!containmentRoot) acc.unverifiedContainmentRuns += 1;

  const sources: Array<{ parsed: ParsedTranscript; path: string; cwd: string | null }> = [
    { parsed, path: target.transcriptPath, cwd: sessionCwd },
  ];
  if (includeSidechain) {
    for (const childPath of findChildSidechainLogs(target.transcriptPath, allowedRootReal)) {
      const childParsed = readAndParseTranscript(childPath, true);
      verifyTranscriptCwds(childParsed.cwds, childPath, runWorkspaces);
      if (childParsed.cwds.length === 0) acc.missingCwdRuns += 1;
      const childCwd = childParsed.cwds.length > 0 ? safeRealpath(childParsed.cwds[0]) : sessionCwd;
      sources.push({ parsed: childParsed, path: childPath, cwd: childCwd });
    }
    for (const child of target.extraSidechains ?? []) {
      verifyTranscriptCwds(child.parsed.cwds, child.path, runWorkspaces);
      if (child.parsed.cwds.length === 0) acc.missingCwdRuns += 1;
      const childCwd = child.parsed.cwds.length > 0 ? safeRealpath(child.parsed.cwds[0]) : sessionCwd;
      sources.push({ parsed: child.parsed, path: child.path, cwd: childCwd });
    }
  }

  const runKnownFiles = (containmentRoot ? worktreeInventories.get(containmentRoot) : undefined)
    ?? (declaredRoot ? worktreeInventories.get(declaredRoot) : undefined)
    ?? acc.knownFiles;

  const runLeaks: ContaminationLeak[] = [];
  const runOpened = new Map<string, number>();
  const passiveNormalized = new Set<string>();
  for (const src of sources) {
    const res = inspectParsedSource(src.parsed, src.path, target.arm, containmentRoot, src.cwd, target.strippedFiles, runKnownFiles, acc.knownFiles);
    runLeaks.push(...res.leaks);
    acc.extraWarnings.push(...res.warnings);
    for (const [rel, count] of res.opened.entries()) runOpened.set(rel, (runOpened.get(rel) ?? 0) + count);
    for (const rel of res.passive) {
      passiveNormalized.add(rel);
      acc.filePassiveSet.add(rel);
      if (!acc.knownFiles.has(rel)) acc.knownFiles.set(rel, { tier: classifyInstructionTier(rel) ?? 'always-on', bytes: null });
    }
  }
  acc.allLeaks.push(...runLeaks);

  const armKey = target.arm ?? 'all';
  for (const [rel, count] of runOpened.entries()) {
    acc.fileOpenTotals.set(rel, (acc.fileOpenTotals.get(rel) ?? 0) + count);
    const byArm = acc.fileOpenByArm.get(rel) ?? {};
    byArm[armKey] = (byArm[armKey] ?? 0) + count;
    acc.fileOpenByArm.set(rel, byArm);
    const set = acc.fileSessionSet.get(rel) ?? new Set<number>();
    set.add(runIdx);
    acc.fileSessionSet.set(rel, set);
  }

  acc.runs.push({
    transcript: target.transcriptPath,
    arm: target.arm,
    format: parsed.format,
    session_id: parsed.sessionId,
    cwds: parsed.cwds,
    status: target.status,
    contaminated: runLeaks.length > 0,
    leaks_count: runLeaks.length,
    opened_files: [...runOpened.keys()].sort(),
    passive_files: [...passiveNormalized].sort(),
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
  const { allowedRootReal, workspaceReal, targets, unmatchedSidechains } = resolveAuditTargets(opts);
  const allowedWorkspaces: string[] = [];
  if (workspaceReal) allowedWorkspaces.push(workspaceReal);
  for (const wt of opts.allowWorktrees ?? []) allowedWorkspaces.push(safeRealpath(wt));

  const inventoryRoots = new Set<string>();
  if (workspaceReal) inventoryRoots.add(workspaceReal);
  for (const t of targets) {
    if (t.worktreeReal) inventoryRoots.add(t.worktreeReal);
  }
  const worktreeInventories = new Map<string, Map<string, { tier: InstructionTier; bytes: number | null }>>();
  const knownFiles = new Map<string, { tier: InstructionTier; bytes: number | null }>();
  for (const rootDir of inventoryRoots) {
    const discovered = discoverWorkspaceInstructionFiles(rootDir, opts.includeDocs === true);
    worktreeInventories.set(rootDir, discovered);
    for (const [rel, meta] of discovered) {
      if (!knownFiles.has(rel)) knownFiles.set(rel, meta);
    }
  }
  for (const ef of opts.expectFiles ?? []) {
    const rel = normalizePosix(ef);
    if (!knownFiles.has(rel)) {
      let bytes: number | null = null;
      for (const rootDir of inventoryRoots) {
        const abs = path.join(rootDir, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) { bytes = fs.statSync(abs).size; break; }
      }
      const entry = { tier: classifyInstructionTier(rel) ?? 'reference-doc', bytes };
      knownFiles.set(rel, entry);
      for (const inv of worktreeInventories.values()) {
        if (!inv.has(rel)) inv.set(rel, entry);
      }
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
    unverifiedWorkspaceRuns: 0,
    missingCwdRuns: 0,
    unverifiedContainmentRuns: 0,
    extraWarnings: [],
  };

  targets.forEach((target, idx) => {
    auditSingleRun(target, idx, workspaceReal, allowedRootReal, allowedWorkspaces, worktreeInventories, opts.includeSidechain === true, acc);
  });

  const assignedRuns = acc.runs.length;
  const completedRuns = acc.runs.filter((r) => r.status === 'completed').length;
  const inspectedRuns = acc.runs.filter((r) => r.format !== null).length;
  const droppedRuns = assignedRuns - completedRuns;
  const contaminatedRuns = acc.runs.filter((r) => r.contaminated).length;
  const adherentRuns = acc.runs.filter((r) => r.status === 'completed' && !r.contaminated).length;
  const excludedRuns = assignedRuns - adherentRuns;
  const files = buildFileSummaries(acc, assignedRuns);

  const workspaceVerified = inspectedRuns > 0
    ? acc.unverifiedWorkspaceRuns === 0 && acc.missingCwdRuns === 0 && unmatchedSidechains.length === 0
    : (workspaceReal !== null && acc.unverifiedWorkspaceRuns === 0);
  const crossWorktreeChecked = inspectedRuns > 0
    && acc.unverifiedWorkspaceRuns === 0
    && acc.missingCwdRuns === 0
    && acc.unverifiedContainmentRuns === 0
    && unmatchedSidechains.length === 0;

  const warnings: string[] = [...new Set(acc.extraWarnings)];
  if (acc.unverifiedWorkspaceRuns > 0) {
    warnings.push(
      `${acc.unverifiedWorkspaceRuns} run(s) lacked a declared --workspace or manifest worktree; cross-worktree containment was not verified against a declared root.`,
    );
  }
  if (acc.missingCwdRuns > 0) {
    warnings.push(
      `${acc.missingCwdRuns} transcript(s) recorded no session cwd; workspace execution binding could not be verified.`,
    );
  }
  if (acc.unverifiedContainmentRuns > 0) {
    warnings.push(
      `${acc.unverifiedContainmentRuns} run(s) lacked both --workspace and transcript cwd; relative/absolute read containment could not be checked.`,
    );
  }
  if (unmatchedSidechains.length > 0) {
    warnings.push(
      `${unmatchedSidechains.length} Codex subagent transcript(s) could not be matched to a unique primary session (${unmatchedSidechains.join(', ')}).`,
    );
  }

  const verdict: TranscriptAuditVerdict = acc.allLeaks.length > 0
    ? 'ABLATION_CONTAMINATION_DETECTED'
    : (!workspaceVerified ? 'ABLATION_TRANSCRIPTS_UNVERIFIED_WORKSPACE' : 'ABLATION_TRANSCRIPTS_CLEAN');

  return {
    verdict,
    reporting_order: ['itt', 'per_protocol'],
    workspace: workspaceReal,
    allowed_root: allowedRootReal,
    workspace_verified: workspaceVerified,
    cross_worktree_checked: crossWorktreeChecked,
    warnings,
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
