#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * codex-freeze-hook — /freeze's edit-boundary check as a Codex PreToolUse hook
 * (matcher apply_patch). Fast no-op when no freeze-dir.txt exists in the active
 * gstack state root. While a freeze boundary is set, parses every target path
 * from Codex's apply_patch payload (Add File, Update File, Move to, Delete File)
 * and verifies each path in-process with the same dual physical/lexical symlink
 * and Windows canonicalization rules as freeze/bin/check-freeze.sh, plus an
 * unfollowed leaf check for unlinking operations (Delete File and Move to
 * sources), under a shared wall-clock budget safely below Codex's 10-second
 * PreToolUse timeout. Polarity is fail-closed while frozen.
 * Docs: docs/skill-routing-and-contracts.md#codex.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveStateRoot } from '../../../lib/state-root';

const BEGIN_PATCH = '*** Begin Patch';
const END_PATCH = '*** End Patch';
const END_OF_FILE = '*** End of File';
const ADD_PREFIX = '*** Add File: ';
const DELETE_PREFIX = '*** Delete File: ';
const UPDATE_PREFIX = '*** Update File: ';
const MOVE_PREFIX = '*** Move to: ';

const MAX_PATH_LENGTH = 4096;
const MAX_SYMLINK_HOPS = 40;
const MAX_RESOLVE_BUDGET = 8192;
const DEFAULT_TOTAL_TIMEOUT_MS = 7000;
const MAX_STDIN_BYTES = 2 * 1024 * 1024;

export type CodexFreezeOutput = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'deny';
    permissionDecisionReason: string;
  };
};

export type PatchParseResult =
  | { ok: true; paths: string[]; unlinkingPaths: string[] }
  | { ok: false; reason: string };
export type PayloadParseResult = { ok: true; patch: string; cwd?: string } | { ok: false; reason: string } | { ignore: true };
export type TargetResolveResult = { ok: true; filePaths: string[] } | { ok: false; reason: string };

export type CodexFreezeOptions = {
  stateRoot?: string;
  env?: NodeJS.ProcessEnv;
  totalTimeoutMs?: number;
  platform?: NodeJS.Platform;
};

function deny(reason: string): CodexFreezeOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

function unwrapHeredoc(lines: string[]): string[] {
  if (lines.length < 4) return lines;
  const open = /^<<(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_]+))$/.exec(lines[0].trim());
  const delim = open ? (open[1] ?? open[2] ?? open[3]) : null;
  if (delim && lines[lines.length - 1].trim() === delim) {
    return lines.slice(1, -1);
  }
  return lines;
}

const RUST_WHITESPACE_EDGE = /^\p{White_Space}+|\p{White_Space}+$/gu;

function pushPath(paths: string[], unlinking: Set<string>, raw: string, label: string, unlinks: boolean): string | null {
  if (raw.includes('\r') || raw.includes('\0') || raw.includes('\u0085')) return `invalid control character in ${label} path`;
  const rustTrimmed = raw.replace(RUST_WHITESPACE_EDGE, '');
  const trimmed = raw.trim();
  if (!rustTrimmed || !trimmed) return `empty path in ${label} header`;
  for (const candidate of new Set([rustTrimmed, trimmed, raw])) {
    paths.push(candidate);
    if (unlinks) unlinking.add(candidate);
  }
  return null;
}

function consumeUpdateChunks(lines: string[], start: number, end: number): { next: number; ok: boolean } {
  let i = start;
  let chunks = 0;
  while (i < end) {
    while (i < end && lines[i] === '') i++;
    if (i >= end) break;
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('@@')) {
      i++;
    } else if (chunks > 0 || trimmed.startsWith('*** ')) {
      break;
    }
    let bodyLines = 0;
    while (i < end) {
      const line = lines[i];
      if (line.trimEnd() === END_OF_FILE) {
        i++;
        bodyLines++;
        break;
      }
      if (line === '' || line.startsWith(' ') || line.startsWith('+') || line.startsWith('-')) {
        i++;
        bodyLines++;
        continue;
      }
      break;
    }
    if (bodyLines === 0 && !lines[i - 1]?.trim().startsWith('@@')) break;
    chunks++;
  }
  return { next: i, ok: chunks > 0 };
}

/**
 * Parse every file path touched by a Codex V4A apply_patch payload (Add,
 * Delete, Update, Move to). Mirrors codex-apply-patch's leading-whitespace
 * header matching while preserving trailing whitespace and bare CRs for
 * fail-closed checking, and marks unlinking operations (Delete File, and Update
 * File source paths paired with Move to) for unfollowed final-symlink checks.
 */
export function extractApplyPatchPaths(patch: string): PatchParseResult {
  if (typeof patch !== 'string' || !patch.trim()) return { ok: false, reason: 'empty apply_patch payload' };
  const rawLines = patch.trim().replace(/\r\n/g, '\n').split('\n');
  const lines = unwrapHeredoc(rawLines);
  if (lines.length < 3 || lines[0].trim() !== BEGIN_PATCH || lines[lines.length - 1].trim() !== END_PATCH) {
    return { ok: false, reason: 'apply_patch payload is missing *** Begin Patch / *** End Patch markers' };
  }
  const paths: string[] = [];
  const unlinking = new Set<string>();
  const end = lines.length - 1;
  let i = 1;
  while (i < end) {
    if (!lines[i].trim()) { i++; continue; }
    const header = lines[i].trimStart();
    if (header.startsWith(ADD_PREFIX)) {
      const err = pushPath(paths, unlinking, header.slice(ADD_PREFIX.length), 'Add File', false);
      if (err) return { ok: false, reason: err };
      i++;
      while (i < end && lines[i].startsWith('+')) i++;
      continue;
    }
    if (header.startsWith(DELETE_PREFIX)) {
      const err = pushPath(paths, unlinking, header.slice(DELETE_PREFIX.length), 'Delete File', true);
      if (err) return { ok: false, reason: err };
      i++;
      continue;
    }
    if (header.startsWith(UPDATE_PREFIX)) {
      const srcRaw = header.slice(UPDATE_PREFIX.length);
      i++;
      const moveLine = i < end ? lines[i].trimStart() : '';
      const hasMove = moveLine.startsWith(MOVE_PREFIX);
      const err = pushPath(paths, unlinking, srcRaw, 'Update File', hasMove);
      if (err) return { ok: false, reason: err };
      if (hasMove) {
        const moveErr = pushPath(paths, unlinking, moveLine.slice(MOVE_PREFIX.length), 'Move to', false);
        if (moveErr) return { ok: false, reason: moveErr };
        i++;
      }
      const res = consumeUpdateChunks(lines, i, end);
      if (!res.ok) return { ok: false, reason: 'Update File hunk has no diff lines' };
      i = res.next;
      continue;
    }
    return { ok: false, reason: `unrecognized apply_patch header: ${header.trim().slice(0, 80)}` };
  }
  if (paths.length === 0) return { ok: false, reason: 'apply_patch contains no file operations' };
  return { ok: true, paths: [...new Set(paths)], unlinkingPaths: [...unlinking] };
}

/** Extract the apply_patch text and optional cwd from Codex's PreToolUse stdin JSON. */
export function extractFreezePayload(rawInput: string): PayloadParseResult {
  if (!rawInput.trim()) return { ok: false, reason: 'empty PreToolUse hook payload' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'invalid JSON';
    return { ok: false, reason: `could not parse PreToolUse hook payload as JSON (${msg})` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'PreToolUse hook payload is not a JSON object' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.tool_name === 'string' && obj.tool_name !== '' && obj.tool_name !== 'apply_patch') {
    return { ignore: true };
  }
  let cwd: string | undefined;
  if (obj.cwd !== undefined && obj.cwd !== null) {
    if (typeof obj.cwd !== 'string' || !obj.cwd.trim() || /[\r\n\0]/.test(obj.cwd)) {
      return { ok: false, reason: 'PreToolUse payload carries an invalid cwd' };
    }
    cwd = obj.cwd;
  }
  const toolInput = obj.tool_input;
  let patch: string | undefined;
  if (typeof toolInput === 'string') {
    patch = toolInput;
  } else if (toolInput && typeof toolInput === 'object' && !Array.isArray(toolInput)) {
    const ti = toolInput as Record<string, unknown>;
    const candidate = ti.command ?? ti.input ?? ti.patch;
    if (typeof candidate === 'string') patch = candidate;
  }
  if (!patch || !patch.trim()) return { ok: false, reason: 'apply_patch payload has no patch text' };
  return { ok: true, patch, cwd };
}

function isWindowsDriveRooted(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p);
}

function isValidUncPath(p: string): boolean {
  if (!p.startsWith('\\\\') || p.startsWith('\\\\\\')) return false;
  const parts = p.slice(2).split(/[\\/]/);
  const [server, share] = parts;
  if (!server || !share) return false;
  return !['.', '..', '?'].includes(server) && !['.', '..', '?'].includes(share);
}

function isWindowsShape(p: string): boolean {
  return isWindowsDriveRooted(p) || isValidUncPath(p);
}

/**
 * Resolve one apply_patch path into one or more concrete candidate paths to
 * verify against the freeze boundary, without collapsing .. or symlinks.
 */
export function resolvePatchTargetPaths(
  patchPath: string,
  cwd: string | undefined,
  opts: { platform?: NodeJS.Platform; freezeDirRaw?: string } = {},
): TargetResolveResult {
  if (!patchPath || /[\r\n\0]/.test(patchPath)) {
    return { ok: false, reason: 'empty path or control character in patch path' };
  }
  const base = cwd ?? process.cwd();
  const isWinHost = (opts.platform ?? process.platform) === 'win32';
  const winContext = isWinHost || isWindowsShape(base) || (opts.freezeDirRaw ? isWindowsShape(opts.freezeDirRaw) : false);

  if (winContext) {
    if (patchPath === '~' || patchPath.startsWith('~/') || patchPath.startsWith('~\\')) {
      return { ok: false, reason: 'tilde path is ambiguous in a Windows freeze context' };
    }
    if (patchPath.startsWith('/')) {
      return { ok: false, reason: 'leading forward-slash path is drive-root-relative in a Windows context' };
    }
    if (patchPath.startsWith('\\')) {
      if (isValidUncPath(patchPath)) return { ok: true, filePaths: [patchPath] };
      return { ok: false, reason: 'drive-root-relative or malformed UNC path cannot be verified safely' };
    }
    if (/^[A-Za-z]:/.test(patchPath)) {
      if (isWindowsDriveRooted(patchPath)) return { ok: true, filePaths: [patchPath] };
      return { ok: false, reason: 'drive-relative Windows path cannot be verified safely' };
    }
    if (!base || /[\r\n\0]/.test(base) || !(base.startsWith('/') || isWindowsShape(base))) {
      return { ok: false, reason: 'cannot resolve relative apply_patch path without an absolute cwd' };
    }
    const sep = base.endsWith('/') || base.endsWith('\\') ? '' : (isWindowsShape(base) ? '\\' : '/');
    return { ok: true, filePaths: [`${base}${sep}${patchPath}`] };
  }

  if (patchPath.startsWith('/')) {
    return { ok: true, filePaths: [patchPath] };
  }
  if (!base || /[\r\n\0]/.test(base) || !base.startsWith('/')) {
    return { ok: false, reason: 'cannot resolve relative apply_patch path without an absolute cwd' };
  }
  const sep = base.endsWith('/') ? '' : '/';
  const joined = `${base}${sep}${patchPath}`;
  if (patchPath === '~' || patchPath.startsWith('~/')) {
    return { ok: true, filePaths: [joined, patchPath] };
  }
  return { ok: true, filePaths: [joined] };
}

function isWinShapedForNormalize(p: string, isWinHost: boolean): boolean {
  if (isWinHost) return true;
  return /^[A-Za-z]:([\\/]|$)/.test(p) || /^\\\\[^\\/]/.test(p);
}

function normalizeHookPath(raw: string, isWinHost: boolean): string {
  if (!isWinShapedForNormalize(raw, isWinHost)) return raw;
  let out = raw.replace(/\\/g, '/');
  if (/^[A-Za-z]:(\/|$)/.test(out)) {
    out = `/${out[0].toLowerCase()}${out.slice(2)}`;
  } else if (/^\/cygdrive\/[A-Za-z](\/|$)/.test(out)) {
    out = out.slice('/cygdrive'.length);
  }
  return out;
}

function toOsPath(normPath: string, isWinHost: boolean): string {
  if (!isWinHost) return normPath;
  if (/^\/[A-Za-z](\/|$)/.test(normPath)) {
    return `${normPath[1]}:${normPath.slice(2) || '/'}`;
  }
  return normPath;
}

function resolveBoundaryPath(
  raw: string,
  mode: 'physical' | 'lexical',
  win: boolean,
  isWinHost: boolean,
  followFinalSymlink = true,
): string | null {
  const probe = !(win && !isWinHost);
  let lead = '';
  const cur: string[] = [];
  let min = 0;
  let hops = 0;
  let budget = raw.length;
  let queue: string[] = [];
  let reroot = true;
  let rem = raw;

  const parseRoot = (input: string): boolean => {
    lead = '';
    cur.length = 0;
    min = 0;
    let s = input;
    if (s.startsWith('///')) {
      if (win) return false;
      while (s.startsWith('/')) s = s.slice(1);
    } else if (s.startsWith('//') && s.length > 2 && s[2] !== '/') {
      if (win) {
        lead = '/';
        min = 2;
      }
      s = s.slice(2);
    } else {
      while (s.startsWith('/')) s = s.slice(1);
      if (win && /^[A-Za-z](\/|$)/.test(s)) min = 1;
    }
    queue = s ? s.split('/') : [];
    return true;
  };

  while (true) {
    if (reroot) {
      reroot = false;
      if (!parseRoot(rem)) return null;
    }
    if (queue.length === 0) break;
    const part = queue.shift()!;
    if (win && lead === '/' && cur.length < 2) {
      if (!part || part === '.' || part === '..' || part === '?') return null;
    }
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (cur.length > min) cur.pop();
      continue;
    }
    if (win && (part.endsWith('.') || part.endsWith(' '))) return null;

    const isFinalLeaf = !followFinalSymlink && !queue.some((p) => p !== '' && p !== '.');
    if (mode === 'lexical' || !probe || isFinalLeaf) {
      cur.push(part);
      continue;
    }

    const candidate = `${lead}/${cur.length ? `${cur.join('/')}/${part}` : part}`;
    const osCandidate = toOsPath(candidate, isWinHost);
    let isLink = false;
    try {
      isLink = fs.lstatSync(osCandidate).isSymbolicLink();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') return null;
      isLink = false;
    }
    if (!isLink) {
      cur.push(part);
      continue;
    }

    hops++;
    if (hops > MAX_SYMLINK_HOPS) return null;
    let target: string;
    try {
      target = fs.readlinkSync(osCandidate);
    } catch (err) {
      void err;
      return null;
    }
    if (!target || /[\r\n\0]/.test(target)) return null;
    if (win) {
      if (/^[A-Za-z]:(?![\\/])/.test(target) || target === '\\' || /^\\(?!\\)/.test(target)) return null;
      target = normalizeHookPath(target, isWinHost);
    }
    budget += target.length;
    if (budget > MAX_RESOLVE_BUDGET) return null;
    if (target.startsWith('/')) {
      if (win && /^\/{2,}$/.test(target)) return null;
      const trimmed = target.replace(/\/+$/, '');
      rem = queue.length ? `${trimmed}/${queue.join('/')}` : (trimmed || '/');
      reroot = true;
    } else {
      const trimmed = target.replace(/\/+$/, '');
      const targetParts = trimmed ? trimmed.split('/') : [];
      queue = [...targetParts, ...queue];
    }
  }

  let out = cur.length ? `${lead}/${cur.join('/')}` : (lead || '/');
  if (mode === 'physical' && probe) {
    const existing = !followFinalSymlink && cur.length > 0 ? cur.slice(0, -1) : [...cur];
    const tail: string[] = !followFinalSymlink && cur.length > 0 ? [cur[cur.length - 1]] : [];
    while (existing.length > 0) {
      const probePath = toOsPath(`${lead}/${existing.join('/')}`, isWinHost);
      let isDir = false;
      try {
        isDir = fs.statSync(probePath).isDirectory();
      } catch (err) {
        void err;
        isDir = false;
      }
      if (isDir) {
        try {
          const real = fs.realpathSync(probePath);
          if (/[\r\n\0]/.test(real)) return null;
          const normReal = normalizeHookPath(real, isWinHost).replace(/\/+$/, '');
          out = tail.length ? `${normReal}/${tail.join('/')}` : (normReal || '/');
        } catch (err) {
          void err;
          out = `${lead}/${existing.join('/')}${tail.length ? '/' + tail.join('/') : ''}`;
        }
        break;
      }
      tail.unshift(existing.pop()!);
    }
    if (existing.length === 0) {
      out = tail.length ? `${lead}/${tail.join('/')}` : (lead || '/');
    }
  }
  return normalizeHookPath(out || '/', isWinHost);
}

function isInsideFreeze(resolved: string, freezeDir: string, caseInsensitive: boolean): boolean {
  const r = caseInsensitive ? resolved.toLowerCase() : resolved;
  const f = caseInsensitive ? freezeDir.toLowerCase() : freezeDir;
  if (f === '/') return r.startsWith('/');
  const prefix = f.endsWith('/') ? f.slice(0, -1) : f;
  return r === prefix || r.startsWith(`${prefix}/`);
}

function envHome(env: NodeJS.ProcessEnv, isWinHost: boolean): string {
  return env.HOME || (isWinHost ? env.USERPROFILE || '' : '');
}

type LoadedFreezeBoundary =
  | { active: false }
  | { active: true; raw: string; resolved: string; isWin: boolean }
  | { active: true; error: string };

function loadFreezeBoundary(stateRoot: string, env: NodeJS.ProcessEnv, isWinHost: boolean): LoadedFreezeBoundary {
  const freezeFile = path.join(stateRoot, 'freeze-dir.txt');
  try {
    fs.lstatSync(freezeFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { active: false };
    return { active: true, error: '[freeze] Could not stat freeze-dir.txt (fail closed). Run /unfreeze to remove the boundary.' };
  }
  let content: string;
  try {
    content = fs.readFileSync(freezeFile, 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unreadable';
    return { active: true, error: `[freeze] Could not read freeze-dir.txt (${msg}; fail closed). Run /unfreeze to remove the boundary.` };
  }
  const lines = content.split(/\r?\n/);
  let freezeDir = lines[0] ?? '';
  const ownerLine = lines[1] ?? '';
  if (!ownerLine.startsWith('gstack-freeze-v1:')) {
    freezeDir = freezeDir.trim();
  }
  const home = envHome(env, isWinHost);
  if (freezeDir === '~') {
    if (!home) return { active: true, error: '[freeze] Cannot expand ~ in freeze-dir.txt without HOME (fail closed).' };
    freezeDir = home;
  } else if (freezeDir.startsWith('~/')) {
    if (!home) return { active: true, error: '[freeze] Cannot expand ~/ in freeze-dir.txt without HOME (fail closed).' };
    freezeDir = `${home}/${freezeDir.slice(2)}`;
  }
  if (!freezeDir) return { active: false };
  if (/[\r\n\0]/.test(freezeDir)) {
    return { active: true, error: '[freeze] Blocked: freeze boundary contains an invalid control character (fail closed).' };
  }
  const raw = freezeDir;
  const isWin = isWinShapedForNormalize(freezeDir, isWinHost);
  const normalized = normalizeHookPath(freezeDir, isWinHost);
  if (!normalized.startsWith('/')) {
    return { active: true, error: '[freeze] Legacy relative boundary is ambiguous. Re-run /freeze with an absolute directory chosen by the user; the saved state was preserved.' };
  }
  if (isWinHost && !/^\/[A-Za-z](\/|$)/.test(normalized) && !normalized.startsWith('//')) {
    return { active: true, error: '[freeze] Blocked: non-drive POSIX freeze boundary cannot be verified on Windows without a drive root (fail closed). Re-run /freeze with a drive path.' };
  }
  const resolved = resolveBoundaryPath(normalized, 'physical', isWin, isWinHost);
  if (!resolved) {
    return { active: true, error: `[freeze] Blocked: cannot resolve freeze boundary ${raw} (fail closed). Run /unfreeze to remove the boundary.` };
  }
  return { active: true, raw, resolved, isWin };
}

function checkPathInProcess(
  candidate: string,
  boundary: { resolved: string; isWin: boolean },
  env: NodeJS.ProcessEnv,
  isWinHost: boolean,
  unlinks: boolean,
): CodexFreezeOutput | null {
  if (/[\r\n\0]/.test(candidate)) {
    return deny(`[freeze] Blocked: cannot tell where apply_patch ${candidate} lands (a line break or null byte in the path), so the freeze boundary cannot be checked (fail closed).`);
  }
  if (candidate.length > MAX_PATH_LENGTH) {
    return deny(`[freeze] Blocked: cannot tell where apply_patch path of ${candidate.length} characters lands (longer than ${MAX_PATH_LENGTH} characters), so the freeze boundary cannot be checked (fail closed).`);
  }
  let target = candidate;
  const home = envHome(env, isWinHost);
  if (target === '~') {
    if (!home) return deny('[freeze] Blocked: cannot expand ~ without HOME (fail closed).');
    target = home;
  } else if (target.startsWith('~/')) {
    if (!home) return deny('[freeze] Blocked: cannot expand ~/ without HOME (fail closed).');
    target = `${home}/${target.slice(2)}`;
  } else if (isWinHost && target.startsWith('~\\')) {
    if (!home) return deny('[freeze] Blocked: cannot expand ~\\ without HOME (fail closed).');
    target = `${home}/${target.slice(2)}`;
  }
  if (isWinHost) {
    if (/^[A-Za-z]:(?![\\/])/.test(target)) {
      return deny(`[freeze] Blocked: cannot tell where apply_patch ${target} lands (a drive-relative path), so the freeze boundary cannot be checked (fail closed).`);
    }
    if (target === '\\' || /^\\(?!\\)/.test(target)) {
      return deny(`[freeze] Blocked: cannot tell where apply_patch ${target} lands (a path relative to the current drive's root), so the freeze boundary cannot be checked (fail closed).`);
    }
  }
  const fileWin = isWinShapedForNormalize(target, isWinHost);
  const normalized = normalizeHookPath(target, isWinHost);
  if (!normalized.startsWith('/')) {
    return deny(`[freeze] Blocked: cannot tell where apply_patch ${candidate} lands (not an absolute path), so the freeze boundary cannot be checked (fail closed).`);
  }
  const phys = resolveBoundaryPath(normalized, 'physical', fileWin, isWinHost, true);
  const lex = resolveBoundaryPath(normalized, 'lexical', fileWin, isWinHost, true);
  const lexPhys = lex ? resolveBoundaryPath(lex, 'physical', fileWin, isWinHost, true) : null;
  if (!phys || !lexPhys) {
    return deny(`[freeze] Blocked: cannot tell where apply_patch ${candidate} lands (unresolvable symlink or path), so the freeze boundary cannot be checked (fail closed). Run /unfreeze to remove the boundary.`);
  }
  const checks: string[] = [phys, lexPhys];
  if (unlinks) {
    const noFollow = resolveBoundaryPath(normalized, 'physical', fileWin, isWinHost, false);
    const lexNoFollow = lex ? resolveBoundaryPath(lex, 'physical', fileWin, isWinHost, false) : null;
    if (!noFollow || !lexNoFollow) {
      return deny(`[freeze] Blocked: cannot tell which symlink entry apply_patch ${candidate} unlinks, so the freeze boundary cannot be checked (fail closed). Run /unfreeze to remove the boundary.`);
    }
    checks.push(noFollow, lexNoFollow);
  }
  const escaped = checks.find((resolved) => !isInsideFreeze(resolved, boundary.resolved, isWinHost));
  if (!escaped) return null;
  const label = escaped !== normalized ? `${candidate} (lands at ${escaped})` : candidate;
  return deny(`[freeze] Blocked: apply_patch ${label} is outside the freeze boundary (${boundary.resolved}). Only edits within the frozen directory are allowed; run /unfreeze to remove the boundary.`);
}

export function isFreezeActive(stateRoot = resolveStateRoot()): boolean {
  const freezeFile = path.join(stateRoot, 'freeze-dir.txt');
  try {
    fs.lstatSync(freezeFile);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }
}

export function codexFreezeDecision(
  rawInput: string,
  opts: CodexFreezeOptions = {},
): CodexFreezeOutput | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const isWinHost = platform === 'win32';
  const stateRoot = opts.stateRoot ?? resolveStateRoot(env, platform);
  const totalBudget = opts.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const deadline = Date.now() + totalBudget;

  const boundary = loadFreezeBoundary(stateRoot, env, isWinHost);
  if (!boundary.active) return null;
  if ('error' in boundary) return deny(boundary.error);

  const payload = extractFreezePayload(rawInput);
  if ('ignore' in payload) return null;
  if (!payload.ok) {
    return deny(`[freeze] Blocked: ${payload.reason} (fail closed). Run /unfreeze to remove the boundary.`);
  }
  const parsed = extractApplyPatchPaths(payload.patch);
  if (!parsed.ok) {
    return deny(`[freeze] Blocked: ${parsed.reason} (fail closed). Run /unfreeze to remove the boundary.`);
  }
  const unlinkingSet = new Set(parsed.unlinkingPaths);
  for (const patchPath of parsed.paths) {
    if (Date.now() >= deadline) {
      return deny('[freeze] Blocked: freeze boundary check exceeded wall-clock budget (fail closed). Run /unfreeze to remove the boundary.');
    }
    const resolved = resolvePatchTargetPaths(patchPath, payload.cwd, { platform, freezeDirRaw: boundary.raw });
    if (!resolved.ok) {
      return deny(`[freeze] Blocked: ${resolved.reason} (fail closed). Run /unfreeze to remove the boundary.`);
    }
    const unlinks = unlinkingSet.has(patchPath);
    for (const candidate of resolved.filePaths) {
      if (Date.now() >= deadline) {
        return deny('[freeze] Blocked: freeze boundary check exceeded wall-clock budget (fail closed). Run /unfreeze to remove the boundary.');
      }
      const verdict = checkPathInProcess(candidate, boundary, env, isWinHost, unlinks);
      if (verdict) return verdict;
    }
  }
  return null;
}

type StdinReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: string };

function readBoundedStdin(maxBytes: number, timeoutMs: number): Promise<StdinReadResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;
    let settled = false;
    const finish = (result: StdinReadResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      process.stdin.pause();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, reason: exceeded ? `apply_patch hook payload exceeded ${maxBytes} bytes` : 'timed out reading PreToolUse hook stdin' });
    }, Math.max(100, timeoutMs));
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (exceeded) {
        finish({ ok: false, reason: `apply_patch hook payload exceeded ${maxBytes} bytes` });
        return;
      }
      finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') });
    };
    const onError = (err: Error) => {
      finish({ ok: false, reason: `stdin read error: ${err.message}` });
    };
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    process.stdin.resume();
  });
}

function writeStdoutFlushed(text: string): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write(text, () => resolve());
  });
}

async function main(): Promise<void> {
  const started = Date.now();
  if (!isFreezeActive()) return;
  const raw = await readBoundedStdin(MAX_STDIN_BYTES, DEFAULT_TOTAL_TIMEOUT_MS);
  if (!raw.ok) {
    await writeStdoutFlushed(JSON.stringify(deny(`[freeze] Blocked: ${raw.reason} (fail closed). Run /unfreeze to remove the boundary.`)) + '\n');
    return;
  }
  const remaining = Math.max(0, DEFAULT_TOTAL_TIMEOUT_MS - (Date.now() - started));
  const out = codexFreezeDecision(raw.text, { totalTimeoutMs: remaining });
  if (out) await writeStdoutFlushed(JSON.stringify(out) + '\n');
}

if (import.meta.main) {
  main().catch(async (err) => {
    if (isFreezeActive()) {
      const msg = err instanceof Error ? err.message : 'unexpected error';
      await writeStdoutFlushed(JSON.stringify(deny(`[freeze] Codex freeze hook hit an unexpected error (${msg}; fail closed). Run /unfreeze to remove the boundary.`)) + '\n');
    }
  }).finally(() => process.exit(0));
}
