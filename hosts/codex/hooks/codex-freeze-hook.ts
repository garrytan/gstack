#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * codex-freeze-hook — /freeze's edit-boundary check as a Codex PreToolUse hook
 * (matcher apply_patch). Fast no-op when no freeze-dir.txt exists in the active
 * gstack state root. While a freeze boundary is set, parses every target path
 * from Codex's apply_patch payload (Add File, Update File, Move to, Delete File)
 * and delegates boundary checks to freeze/bin/check-freeze.sh so symlink,
 * lexical/physical <link>/.., tilde, and Windows canonicalization stay one
 * source of truth. Polarity is fail-closed while frozen.
 * Docs: docs/skill-routing-and-contracts.md#codex.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveWindowsBashCached, runScriptSync } from '../../../lib/script-invocation';
import { resolveStateRoot } from '../../../lib/state-root';

const DEFAULT_CHECK_FREEZE = path.join(import.meta.dir, '..', '..', '..', 'freeze', 'bin', 'check-freeze.sh');
const BEGIN_PATCH = '*** Begin Patch';
const END_PATCH = '*** End Patch';
const END_OF_FILE = '*** End of File';
const ADD_PREFIX = '*** Add File: ';
const DELETE_PREFIX = '*** Delete File: ';
const UPDATE_PREFIX = '*** Update File: ';
const MOVE_PREFIX = '*** Move to: ';

export type CodexFreezeOutput = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'deny';
    permissionDecisionReason: string;
  };
};

export type PatchParseResult = { ok: true; paths: string[] } | { ok: false; reason: string };
export type PayloadParseResult = { ok: true; patch: string; cwd?: string } | { ok: false; reason: string } | { ignore: true };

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

function pushPath(paths: string[], raw: string, label: string): string | null {
  if (raw.includes('\r') || raw.includes('\0')) return `invalid control character in ${label} path`;
  const trimmed = raw.trim();
  if (!trimmed) return `empty path in ${label} header`;
  paths.push(trimmed);
  if (raw !== trimmed) paths.push(raw);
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
    } else if (chunks > 0) {
      break;
    } else if (trimmed.startsWith('*** ')) {
      break;
    }
    let bodyLines = 0;
    while (i < end) {
      const line = lines[i];
      if (line.trim() === END_OF_FILE) {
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
 * Delete, Update, Move to). Mirrors codex-apply-patch's line-trimming rules for
 * hunk headers and fails closed on unknown directives or malformed envelopes.
 */
export function extractApplyPatchPaths(patch: string): PatchParseResult {
  if (typeof patch !== 'string' || !patch.trim()) return { ok: false, reason: 'empty apply_patch payload' };
  const rawLines = patch.trim().replace(/\r\n/g, '\n').split('\n');
  const lines = unwrapHeredoc(rawLines);
  if (lines.length < 3 || lines[0].trim() !== BEGIN_PATCH || lines[lines.length - 1].trim() !== END_PATCH) {
    return { ok: false, reason: 'apply_patch payload is missing *** Begin Patch / *** End Patch markers' };
  }
  const paths: string[] = [];
  const end = lines.length - 1;
  let i = 1;
  while (i < end) {
    const header = lines[i].trim();
    if (!header) { i++; continue; }
    if (header.startsWith(ADD_PREFIX)) {
      const err = pushPath(paths, header.slice(ADD_PREFIX.length), 'Add File');
      if (err) return { ok: false, reason: err };
      i++;
      while (i < end && lines[i].startsWith('+')) i++;
      continue;
    }
    if (header.startsWith(DELETE_PREFIX)) {
      const err = pushPath(paths, header.slice(DELETE_PREFIX.length), 'Delete File');
      if (err) return { ok: false, reason: err };
      i++;
      continue;
    }
    if (header.startsWith(UPDATE_PREFIX)) {
      const err = pushPath(paths, header.slice(UPDATE_PREFIX.length), 'Update File');
      if (err) return { ok: false, reason: err };
      i++;
      if (i < end && lines[i].trim().startsWith(MOVE_PREFIX)) {
        const moveErr = pushPath(paths, lines[i].trim().slice(MOVE_PREFIX.length), 'Move to');
        if (moveErr) return { ok: false, reason: moveErr };
        i++;
      }
      const res = consumeUpdateChunks(lines, i, end);
      if (!res.ok) return { ok: false, reason: 'Update File hunk has no diff lines' };
      i = res.next;
      continue;
    }
    return { ok: false, reason: `unrecognized apply_patch header: ${header.slice(0, 80)}` };
  }
  if (paths.length === 0) return { ok: false, reason: 'apply_patch contains no file operations' };
  return { ok: true, paths: [...new Set(paths)] };
}

/** Extract the apply_patch text and optional cwd from Codex's PreToolUse stdin JSON. */
export function extractFreezePayload(rawInput: string): PayloadParseResult {
  if (!rawInput.trim()) return { ok: false, reason: 'empty PreToolUse hook payload' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    return { ok: false, reason: 'could not parse PreToolUse hook payload as JSON' };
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

/** Resolve a patch path against payload.cwd (without collapsing .. or symlinks; check-freeze.sh does dual physical/lexical resolution). */
export function resolvePatchTargetPath(patchPath: string, cwd: string | undefined): { ok: true; filePath: string } | { ok: false; reason: string } {
  if (/[\r\n\0]/.test(patchPath)) return { ok: false, reason: 'line break or null byte in patch path' };
  if (patchPath.startsWith('/') || patchPath === '~' || patchPath.startsWith('~/') || patchPath.startsWith('~\\')
    || /^[A-Za-z]:/.test(patchPath) || patchPath.startsWith('\\\\')) {
    return { ok: true, filePath: patchPath };
  }
  const base = cwd ?? process.cwd();
  if (!base || /[\r\n\0]/.test(base) || !(base.startsWith('/') || /^[A-Za-z]:[\\/]/.test(base) || base.startsWith('\\\\'))) {
    return { ok: false, reason: 'cannot resolve relative apply_patch path without an absolute cwd' };
  }
  const sep = base.endsWith('/') || base.endsWith('\\') ? '' : '/';
  return { ok: true, filePath: `${base}${sep}${patchPath}` };
}

export function isFreezeActive(stateRoot = resolveStateRoot()): boolean {
  const freezeFile = path.join(stateRoot, 'freeze-dir.txt');
  try {
    return fs.statSync(freezeFile).isFile();
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }
}

function checkWithFreezeScript(filePath: string, checkScript: string, stateRoot: string, env?: NodeJS.ProcessEnv): CodexFreezeOutput | null {
  const payload = JSON.stringify({ tool_name: 'apply_patch', tool_input: { file_path: filePath } });
  const r = runScriptSync(checkScript, [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    input: payload,
    encoding: 'utf8',
    timeout: 8000,
    ...(env ? { env } : {}),
  }, {
    resolve: () => resolveWindowsBashCached(path.join(stateRoot, 'cache', 'windows-bash.json')),
  });
  if (r.error || r.status !== 0) {
    return deny(`[freeze] Freeze boundary check failed to execute for ${filePath} (fail closed). Re-run ./setup --host codex or /unfreeze.`);
  }
  const out = (r.stdout ?? '').trim();
  if (!out) {
    return deny(`[freeze] Freeze boundary check returned empty output for ${filePath} (fail closed). Re-run ./setup --host codex or /unfreeze.`);
  }
  try {
    const parsed = JSON.parse(out) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    if (parsed?.hookSpecificOutput?.permissionDecision === 'deny') {
      const reason = (parsed.hookSpecificOutput.permissionDecisionReason ?? '').trim();
      return deny(reason || `[freeze] Blocked: apply_patch ${filePath} is outside the freeze boundary.`);
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0) {
      return null;
    }
  } catch {
    // Fall through to fail-closed deny below.
  }
  return deny(`[freeze] Freeze boundary check returned an unrecognized response for ${filePath} (fail closed). Re-run ./setup --host codex or /unfreeze.`);
}

export function codexFreezeDecision(
  rawInput: string,
  opts: { stateRoot?: string; checkScript?: string; env?: NodeJS.ProcessEnv } = {},
): CodexFreezeOutput | null {
  const stateRoot = opts.stateRoot ?? resolveStateRoot();
  if (!isFreezeActive(stateRoot)) return null;
  const payload = extractFreezePayload(rawInput);
  if ('ignore' in payload) return null;
  if (!payload.ok) {
    return deny(`[freeze] Blocked: ${payload.reason} (fail closed). Run /unfreeze to remove the boundary.`);
  }
  const parsed = extractApplyPatchPaths(payload.patch);
  if (!parsed.ok) {
    return deny(`[freeze] Blocked: ${parsed.reason} (fail closed). Run /unfreeze to remove the boundary.`);
  }
  const checkScript = opts.checkScript ?? DEFAULT_CHECK_FREEZE;
  const childEnv = opts.stateRoot
    ? { ...(opts.env ?? process.env), GSTACK_STATE_ROOT: opts.stateRoot }
    : opts.env;
  for (const patchPath of parsed.paths) {
    const resolved = resolvePatchTargetPath(patchPath, payload.cwd);
    if (!resolved.ok) {
      return deny(`[freeze] Blocked: ${resolved.reason} (fail closed). Run /unfreeze to remove the boundary.`);
    }
    const verdict = checkWithFreezeScript(resolved.filePath, checkScript, stateRoot, childEnv);
    if (verdict) return verdict;
  }
  return null;
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const input = Buffer.concat(chunks).toString('utf8');
  const out = codexFreezeDecision(input);
  if (out) process.stdout.write(JSON.stringify(out) + '\n');
}

if (import.meta.main) {
  main().catch(() => {
    if (isFreezeActive()) {
      process.stdout.write(JSON.stringify(deny('[freeze] Codex freeze hook hit an unexpected error (fail closed). Run /unfreeze to remove the boundary.')) + '\n');
    }
  }).finally(() => process.exit(0));
}
