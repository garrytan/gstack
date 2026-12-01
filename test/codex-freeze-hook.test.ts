/**
 * Codex /freeze PreToolUse hook (hosts/codex/hooks/codex-freeze-hook.ts + bash
 * shim). Tests Codex V4A apply_patch path extraction (including whitespace and
 * heredoc normalization matching codex-apply-patch), fail-closed polarity on
 * malformed/unknown headers, delegation to freeze/bin/check-freeze.sh (symlink,
 * .., prefix, tilde, Move to, multi-file), negative controls for diff body lines
 * that look like headers, and the bash shim's fail-closed fallback.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  codexFreezeDecision,
  extractApplyPatchPaths,
  extractFreezePayload,
  resolvePatchTargetPath,
} from '../hosts/codex/hooks/codex-freeze-hook.ts';

const ROOT = path.resolve(import.meta.dir, '..');
const SHIM = path.join(ROOT, 'hosts', 'codex', 'hooks', 'codex-freeze-hook');
const FREEZE_STATE = path.join(ROOT, 'freeze', 'bin', 'freeze-state.sh');

let dir = '';
let stateDir = '';
let workDir = '';
let allowedDir = '';
let outsideDir = '';

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-freeze-hook-')));
  stateDir = path.join(dir, 'state');
  workDir = path.join(dir, 'work');
  allowedDir = path.join(workDir, 'allowed');
  outsideDir = path.join(workDir, 'outside');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function setFreeze(target: string): void {
  const r = spawnSync('bash', [FREEZE_STATE, 'set', target], {
    env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: stateDir },
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(r.status, r.stderr).toBe(0);
}

function clearFreeze(): void {
  const r = spawnSync('bash', [FREEZE_STATE, 'clear'], {
    env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: stateDir },
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(r.status, r.stderr).toBe(0);
}

function runShim(payload: unknown, env: Record<string, string> = {}) {
  const r = spawnSync('bash', [SHIM], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: stateDir, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

const patchPayload = (command: string, cwd = workDir) => ({
  session_id: '01a23012-b943-7402-8e73-781471bb461a',
  turn_id: '01a23012-b950-7a31-a981-d7fffe89a480',
  transcript_path: path.join(dir, 'rollout.jsonl'),
  cwd,
  hook_event_name: 'PreToolUse',
  model: 'gpt-6.2-sol',
  permission_mode: 'bypassPermissions',
  tool_name: 'apply_patch',
  tool_input: { command },
  tool_use_id: 'call_ap_1',
});

describe('extractApplyPatchPaths', () => {
  test('extracts Add, Update, Delete, Move to, and multi-file paths', () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: allowed/new.ts',
      '+export const x = 1;',
      '*** Update File: allowed/old.ts',
      '*** Move to: allowed/renamed.ts',
      '@@',
      '-old',
      '+new',
      '*** Delete File: allowed/gone.ts',
      '*** End Patch',
    ].join('\n');
    expect(extractApplyPatchPaths(patch)).toEqual({
      ok: true,
      paths: ['allowed/new.ts', 'allowed/old.ts', 'allowed/renamed.ts', 'allowed/gone.ts'],
    });
  });

  test('normalizes CRLF, lenient heredoc wrapper, and leading/trailing header whitespace matching codex-apply-patch', () => {
    const heredoc = "<<'EOF'\r\n*** Begin Patch\r\n  *** Add File: a.txt   \r\n+hi\r\n\t*** Add File: b.txt\r\n+yo\r\n*** End Patch\r\nEOF";
    expect(extractApplyPatchPaths(heredoc)).toEqual({
      ok: true,
      paths: ['a.txt', 'b.txt'],
    });
  });

  test('detects indented headers immediately after Add File or after *** End of File', () => {
    const afterAdd = [
      '*** Begin Patch',
      '*** Add File: allowed/ok.txt',
      '+hi',
      ' *** Add File: outside/sneaked.txt',
      '+boom',
      '*** End Patch',
    ].join('\n');
    expect(extractApplyPatchPaths(afterAdd)).toEqual({
      ok: true,
      paths: ['allowed/ok.txt', 'outside/sneaked.txt'],
    });

    const afterEof = [
      '*** Begin Patch',
      '*** Update File: allowed/ok.txt',
      '@@',
      '-a',
      '+b',
      '*** End of File',
      '  *** Add File: outside/after-eof.txt',
      '+boom',
      '*** End Patch',
    ].join('\n');
    expect(extractApplyPatchPaths(afterEof)).toEqual({
      ok: true,
      paths: ['allowed/ok.txt', 'outside/after-eof.txt'],
    });
  });

  test('negative control: diff content lines looking like headers inside a hunk do not false-trigger', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: allowed/doc.md',
      '@@',
      ' *** Add File: /etc/passwd',
      '-*** Delete File: /etc/shadow',
      '+*** Update File: /etc/hosts',
      '*** End Patch',
    ].join('\n');
    expect(extractApplyPatchPaths(patch)).toEqual({
      ok: true,
      paths: ['allowed/doc.md'],
    });
  });

  test('fails closed on missing envelope, empty patch, unknown directives, stray Move to, or empty path', () => {
    for (const bad of [
      '',
      '*** Add File: a.txt\n+hi',
      '*** Begin Patch\n*** End Patch',
      '*** Begin Patch\n*** Copy File: outside/x.txt\n*** End Patch',
      '*** Begin Patch\n*** Move to: outside/x.txt\n*** End Patch',
      '*** Begin Patch\n*** Add File:   \n+hi\n*** End Patch',
      '*** Begin Patch\n*** Update File: allowed/a.txt\n*** End Patch',
    ]) {
      expect(extractApplyPatchPaths(bad).ok, bad).toBe(false);
    }
  });
});

describe('extractFreezePayload and resolvePatchTargetPath', () => {
  test('accepts tool_input.command, tool_input.input, tool_input.patch, and ignores non-apply_patch tools', () => {
    expect(extractFreezePayload(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }))).toEqual({ ignore: true });
    const p = '*** Begin Patch\n*** Delete File: a.txt\n*** End Patch';
    for (const tool_input of [{ command: p }, { input: p }, { patch: p }, p]) {
      expect(extractFreezePayload(JSON.stringify({ tool_name: 'apply_patch', cwd: workDir, tool_input }))).toEqual({
        ok: true,
        patch: p,
        cwd: workDir,
      });
    }
    expect(extractFreezePayload('not-json')).toMatchObject({ ok: false });
    expect(extractFreezePayload(JSON.stringify({ tool_name: 'apply_patch', tool_input: {} }))).toMatchObject({ ok: false });
    expect(extractFreezePayload(JSON.stringify({ tool_name: 'apply_patch', cwd: 'bad\npath', tool_input: { command: p } }))).toMatchObject({ ok: false });
  });

  test('resolves relative paths against cwd while leaving absolute, tilde, and traversal segments for check-freeze.sh', () => {
    expect(resolvePatchTargetPath('allowed/../outside/x.ts', workDir)).toEqual({
      ok: true,
      filePath: `${workDir}/allowed/../outside/x.ts`,
    });
    expect(resolvePatchTargetPath('/etc/passwd', workDir)).toEqual({ ok: true, filePath: '/etc/passwd' });
    expect(resolvePatchTargetPath('~/secret.txt', workDir)).toEqual({ ok: true, filePath: '~/secret.txt' });
    expect(resolvePatchTargetPath('rel.txt', 'relative/cwd').ok).toBe(false);
  });
});

describe('codex-freeze-hook end-to-end', () => {
  test('is a silent no-op when no freeze-dir.txt exists', () => {
    const patch = '*** Begin Patch\n*** Add File: outside/any.txt\n+ok\n*** End Patch';
    expect(runShim(patchPayload(patch))).toBeNull();
    expect(codexFreezeDecision('not-json', { stateRoot: stateDir })).toBeNull();
  });

  test('allows edits strictly inside the frozen boundary and blocks edits outside (Add, Update, Delete, Move, traversal, prefix, tilde)', () => {
    setFreeze(allowedDir);

    const inside = [
      '*** Begin Patch',
      '*** Add File: allowed/a.ts',
      '+const a = 1;',
      '*** Update File: allowed/sub/b.ts',
      '*** Move to: allowed/sub/c.ts',
      '@@',
      '-1',
      '+2',
      '*** Delete File: ' + path.join(allowedDir, 'old.ts'),
      '*** End Patch',
    ].join('\n');
    expect(runShim(patchPayload(inside))).toBeNull();

    // Sibling prefix trap (/work/allowed-other must not match /work/allowed)
    const siblingDir = path.join(workDir, 'allowed-other');
    fs.mkdirSync(siblingDir, { recursive: true });

    const deniedCases: Array<[string, string]> = [
      ['add outside', '*** Begin Patch\n*** Add File: outside/x.ts\n+no\n*** End Patch'],
      ['update outside', '*** Begin Patch\n*** Update File: outside/x.ts\n@@\n-a\n+b\n*** End Patch'],
      ['delete outside', '*** Begin Patch\n*** Delete File: outside/x.ts\n*** End Patch'],
      ['move from inside to outside', '*** Begin Patch\n*** Update File: allowed/a.ts\n*** Move to: outside/escaped.ts\n@@\n-a\n+b\n*** End Patch'],
      ['move from outside to inside', '*** Begin Patch\n*** Update File: outside/a.ts\n*** Move to: allowed/imported.ts\n@@\n-a\n+b\n*** End Patch'],
      ['multi-file with one outside', '*** Begin Patch\n*** Add File: allowed/ok.ts\n+ok\n*** Add File: outside/bad.ts\n+no\n*** End Patch'],
      ['dotdot traversal', '*** Begin Patch\n*** Add File: allowed/../outside/x.ts\n+no\n*** End Patch'],
      ['prefix collision sibling', '*** Begin Patch\n*** Add File: allowed-other/x.ts\n+no\n*** End Patch'],
      ['tilde escape', '*** Begin Patch\n*** Add File: ~/outside.txt\n+no\n*** End Patch'],
      ['indented sneak after Add File', '*** Begin Patch\n*** Add File: allowed/ok.ts\n+ok\n *** Add File: outside/sneak.ts\n+no\n*** End Patch'],
    ];

    for (const [label, patch] of deniedCases) {
      const out = runShim(patchPayload(patch));
      expect(out, label).not.toBeNull();
      expect(Object.keys(out), label).toEqual(['hookSpecificOutput']);
      expect(Object.keys(out.hookSpecificOutput).sort(), label).toEqual([
        'hookEventName',
        'permissionDecision',
        'permissionDecisionReason',
      ]);
      expect(out.hookSpecificOutput.hookEventName, label).toBe('PreToolUse');
      expect(out.hookSpecificOutput.permissionDecision, label).toBe('deny');
      expect(out.hookSpecificOutput.permissionDecisionReason, label).toContain('[freeze] Blocked');
    }

    // After /unfreeze, outside edits are allowed again.
    clearFreeze();
    expect(runShim(patchPayload('*** Begin Patch\n*** Add File: outside/x.ts\n+ok\n*** End Patch'))).toBeNull();
  });

  test.skipIf(process.platform === 'win32')('blocks a symlink inside the frozen boundary that points outside', () => {
    setFreeze(allowedDir);
    fs.symlinkSync(outsideDir, path.join(allowedDir, 'escape-link'));
    const patch = '*** Begin Patch\n*** Add File: allowed/escape-link/new.ts\n+no\n*** End Patch';
    const out = runShim(patchPayload(patch));
    expect(out?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out?.hookSpecificOutput?.permissionDecisionReason).toContain('[freeze] Blocked');
  });

  test('fails closed on malformed payload or unknown patch directive while frozen', () => {
    setFreeze(allowedDir);
    for (const bad of [
      '{not-json',
      JSON.stringify({ tool_name: 'apply_patch', tool_input: {} }),
      JSON.stringify(patchPayload('*** Begin Patch\n*** Unknown Op: allowed/a.ts\n*** End Patch')),
    ]) {
      const out = runShim(bad);
      expect(out?.hookSpecificOutput?.permissionDecision, bad).toBe('deny');
      expect(out?.hookSpecificOutput?.permissionDecisionReason, bad).toContain('fail closed');
    }
  });

  test.skipIf(process.platform === 'win32')('bash shim fails closed when bun is missing while frozen, and stays silent when unfrozen', () => {
    const fakeBin = path.join(dir, 'no-bun-bin');
    fs.mkdirSync(fakeBin);
    // Provide a broken bun stub so the shim enters its failure fallback deterministically.
    fs.writeFileSync(path.join(fakeBin, 'bun'), '#!/bin/sh\nexit 127\n', { mode: 0o755 });
    const env = { PATH: fakeBin + ':/usr/bin:/bin' };
    const payload = patchPayload('*** Begin Patch\n*** Add File: outside/x.ts\n+x\n*** End Patch');

    expect(runShim(payload, env)).toBeNull();

    setFreeze(allowedDir);
    const out = runShim(payload, env);
    expect(out?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out?.hookSpecificOutput?.permissionDecisionReason).toContain('fail closed');
  });
});
