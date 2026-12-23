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
  resolvePatchTargetPaths,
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
      unlinkingPaths: ['allowed/old.ts', 'allowed/gone.ts'],
    });
  });

  test('normalizes CRLF, lenient heredoc wrapper, and leading whitespace while keeping untrimmed trailing whitespace for dual checking', () => {
    const heredoc = "<<'EOF'\r\n*** Begin Patch\r\n  *** Add File: a.txt   \r\n+hi\r\n\t*** Add File: b.txt\r\n+yo\r\n*** End Patch\r\nEOF";
    expect(extractApplyPatchPaths(heredoc)).toEqual({
      ok: true,
      paths: ['a.txt', 'a.txt   ', 'b.txt'],
      unlinkingPaths: [],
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
      unlinkingPaths: [],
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
      unlinkingPaths: [],
    });
  });

  test('negative control: diff content lines looking like headers or End of File inside a hunk do not false-trigger', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: allowed/doc.md',
      '@@',
      ' *** Add File: /etc/passwd',
      ' *** End of File',
      '-*** Delete File: /etc/shadow',
      '+*** Update File: /etc/hosts',
      '*** End Patch',
    ].join('\n');
    expect(extractApplyPatchPaths(patch)).toEqual({
      ok: true,
      paths: ['allowed/doc.md'],
      unlinkingPaths: [],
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

  test('resolves relative paths against cwd with platform/base-aware rules and dual-checks POSIX tilde paths', () => {
    expect(resolvePatchTargetPaths('allowed/../outside/x.ts', workDir, { platform: 'linux' })).toEqual({
      ok: true,
      filePaths: [`${workDir}/allowed/../outside/x.ts`],
    });
    expect(resolvePatchTargetPaths('/etc/passwd', workDir, { platform: 'linux' })).toEqual({
      ok: true,
      filePaths: ['/etc/passwd'],
    });
    expect(resolvePatchTargetPaths('~/secret.txt', workDir, { platform: 'linux' })).toEqual({
      ok: true,
      filePaths: [`${workDir}/~/secret.txt`, '~/secret.txt'],
    });
    expect(resolvePatchTargetPaths('a:pwn.txt', outsideDir, { platform: 'linux' })).toEqual({
      ok: true,
      filePaths: [`${outsideDir}/a:pwn.txt`],
    });
    expect(resolvePatchTargetPaths('rel.txt', 'relative/cwd', { platform: 'linux' }).ok).toBe(false);
    expect(resolvePatchTargetPaths('\\outside.txt', 'C:\\work\\allowed', { platform: 'win32' }).ok).toBe(false);
    expect(resolvePatchTargetPaths('C:rel.txt', 'C:\\work\\allowed', { platform: 'win32' }).ok).toBe(false);
    expect(resolvePatchTargetPaths('/c/work/allowed/pwn.txt', 'D:\\other', { platform: 'win32' }).ok).toBe(false);
    expect(resolvePatchTargetPaths('\\\\srv\\share\\ok.txt', 'C:\\work\\allowed', { platform: 'win32' })).toEqual({
      ok: true,
      filePaths: ['\\\\srv\\share\\ok.txt'],
    });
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

  test('blocks Windows drive-root-relative, drive-relative, leading-slash, malformed UNC, and POSIX letter-colon/backslash/tilde bypasses', () => {
    // Windows-shaped boundary & cwd
    fs.writeFileSync(path.join(stateDir, 'freeze-dir.txt'), 'C:\\work\\allowed\n');
    for (const [label, patchPath, cwd] of [
      ['single backslash drive-root-relative', '\\outside.txt', 'C:\\work\\allowed'],
      ['drive-relative C:rel', 'C:outside.txt', 'C:\\work\\allowed'],
      ['drive-relative C:', 'C:', 'C:\\work\\allowed'],
      ['leading forward slash on different drive', '/c/work/allowed/pwn.txt', 'D:\\other'],
      ['malformed UNC triple backslash', '\\\\\\srv\\share\\x.txt', 'C:\\work\\allowed'],
      ['malformed UNC device prefix', '\\\\?\\C:\\work\\allowed\\x.txt', 'C:\\work\\allowed'],
      ['Windows tilde path', '~/work/allowed/x.txt', 'C:\\work\\allowed'],
      ['Windows trailing dot component', 'C:\\work\\allowed\\evil.', 'C:\\work\\allowed'],
    ] as const) {
      const payload = JSON.stringify(patchPayload(`*** Begin Patch\n*** Add File: ${patchPath}\n+no\n*** End Patch`, cwd));
      const out = codexFreezeDecision(payload, { stateRoot: stateDir });
      expect(out?.hookSpecificOutput.permissionDecision, label).toBe('deny');
    }
    const winAllowed = JSON.stringify(patchPayload('*** Begin Patch\n*** Add File: C:\\work\\allowed\\ok.txt\n+yes\n*** End Patch', 'C:\\work\\allowed'));
    expect(codexFreezeDecision(winAllowed, { stateRoot: stateDir })).toBeNull();

    // POSIX boundary with process.cwd() inside allowedDir and payload.cwd outside
    setFreeze(allowedDir);
    const origCwd = process.cwd();
    process.chdir(allowedDir);
    try {
      for (const name of ['a:pwn.txt', '~\\pwn.txt', '\\\\\\pwn.txt', '\\\\', '\\\\/pwn.txt']) {
        const payload = JSON.stringify(patchPayload(`*** Begin Patch\n*** Add File: ${name}\n+no\n*** End Patch`, outsideDir));
        const out = codexFreezeDecision(payload, { stateRoot: stateDir, platform: 'linux' });
        expect(out?.hookSpecificOutput.permissionDecision, name).toBe('deny');
      }
    } finally {
      process.chdir(origCwd);
    }

    // POSIX tilde expansion mismatch: freezeDir under $HOME, cwd outside freezeDir
    const fakeHome = path.join(dir, 'home');
    const homeRepo = path.join(fakeHome, 'repo');
    const homeFrozen = path.join(homeRepo, 'src');
    fs.mkdirSync(homeFrozen, { recursive: true });
    setFreeze(homeFrozen);
    const tildeEscape = JSON.stringify(patchPayload('*** Begin Patch\n*** Add File: ~/repo/src/escaped.txt\n+no\n*** End Patch', homeRepo));
    expect(codexFreezeDecision(tildeEscape, { stateRoot: stateDir, env: { ...process.env, HOME: fakeHome }, platform: 'linux' })?.hookSpecificOutput.permissionDecision).toBe('deny');
    setFreeze(fakeHome);
    const bareTilde = JSON.stringify(patchPayload('*** Begin Patch\n*** Add File: ~\n+no\n*** End Patch', outsideDir));
    expect(codexFreezeDecision(bareTilde, { stateRoot: stateDir, env: { ...process.env, HOME: fakeHome }, platform: 'linux' })?.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  test('verifies 300 in-boundary paths and 18 ./-padded paths + escape well below the 10s Codex hook timeout', () => {
    setFreeze(allowedDir);
    const manyLines = ['*** Begin Patch'];
    for (let i = 0; i < 300; i++) {
      manyLines.push(`*** Add File: allowed/f${i}.ts`, '+x');
    }
    manyLines.push('*** End Patch');
    const t0 = Date.now();
    expect(codexFreezeDecision(JSON.stringify(patchPayload(manyLines.join('\n'))), { stateRoot: stateDir })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);

    const pad = './'.repeat(1850);
    const dosLines = ['*** Begin Patch'];
    for (let i = 0; i < 18; i++) {
      dosLines.push(`*** Add File: allowed/${pad}ok${i}.ts`, '+x');
    }
    dosLines.push('*** Add File: /tmp/outside-escape.txt', '+boom', '*** End Patch');
    const t1 = Date.now();
    const out = codexFreezeDecision(JSON.stringify(patchPayload(dosLines.join('\n'))), { stateRoot: stateDir });
    expect(out?.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(Date.now() - t1).toBeLessThan(2000);
  });

  test.skipIf(process.platform === 'win32')('blocks Delete File and Update File + Move to targeting outside symlinks whose targets resolve inside the frozen directory', () => {
    setFreeze(allowedDir);
    fs.writeFileSync(path.join(allowedDir, 'inside.txt'), 'ok\n');
    fs.symlinkSync(path.join(allowedDir, 'inside.txt'), path.join(outsideDir, 'link-in-file'));
    fs.symlinkSync(allowedDir, path.join(outsideDir, 'link-in-dir'));
    fs.symlinkSync(path.join(allowedDir, 'nonexistent.txt'), path.join(outsideDir, 'dangling-in'));
    fs.symlinkSync(path.join(outsideDir, 'link-in-file'), path.join(outsideDir, 'hop1'));
    fs.symlinkSync(path.join(allowedDir, 'inside.txt'), path.join(allowedDir, 'inner-link'));
    fs.symlinkSync(outsideDir, path.join(allowedDir, 'link-out'));

    for (const [label, patch, cwd] of [
      ['Delete File on outside symlink to inside file', `*** Begin Patch\n*** Delete File: ${path.join(outsideDir, 'link-in-file')}\n*** End Patch`, workDir],
      ['Delete File on outside symlink to inside dir', `*** Begin Patch\n*** Delete File: ${path.join(outsideDir, 'link-in-dir')}\n*** End Patch`, workDir],
      ['Delete File on outside dir symlink with trailing slash', `*** Begin Patch\n*** Delete File: ${path.join(outsideDir, 'link-in-dir')}/\n*** End Patch`, workDir],
      ['Delete File on outside dangling symlink pointing inside', `*** Begin Patch\n*** Delete File: ${path.join(outsideDir, 'dangling-in')}\n*** End Patch`, workDir],
      ['Delete File relative from outside cwd', '*** Begin Patch\n*** Delete File: link-in-file\n*** End Patch', outsideDir],
      ['Delete File on multi-hop outside chain pointing inside', `*** Begin Patch\n*** Delete File: ${path.join(outsideDir, 'hop1')}\n*** End Patch`, workDir],
      ['Update File + Move to from outside symlink to inside', `*** Begin Patch\n*** Update File: ${path.join(outsideDir, 'link-in-file')}\n*** Move to: ${path.join(allowedDir, 'moved.txt')}\n@@\n-ok\n+new\n*** End Patch`, workDir],
      ['Delete File on inside symlink pointing outside', `*** Begin Patch\n*** Delete File: ${path.join(allowedDir, 'link-out')}\n*** End Patch`, workDir],
    ] as const) {
      const out = codexFreezeDecision(JSON.stringify(patchPayload(patch, cwd)), { stateRoot: stateDir });
      expect(out?.hookSpecificOutput.permissionDecision, label).toBe('deny');
    }

    // Deleting a symlink that lives inside allowedDir and points inside allowedDir stays allowed.
    const innerDelete = `*** Begin Patch\n*** Delete File: ${path.join(allowedDir, 'inner-link')}\n*** End Patch`;
    expect(codexFreezeDecision(JSON.stringify(patchPayload(innerDelete)), { stateRoot: stateDir })).toBeNull();
  });

  test('blocks trailing whitespace, tabs, and bare CRs on patch headers that name siblings outside the boundary', () => {
    setFreeze(allowedDir);
    for (const [label, patch] of [
      ['Add File trailing space on freezeDir', `*** Begin Patch\n*** Add File: ${allowedDir} \n+x\n*** End Patch`],
      ['Move to trailing space on freezeDir', `*** Begin Patch\n*** Update File: allowed/a.ts\n*** Move to: ${allowedDir} \n@@\n-a\n+b\n*** End Patch`],
      ['Move to trailing tab on freezeDir', `*** Begin Patch\n*** Update File: allowed/a.ts\n*** Move to: ${allowedDir}\t\n@@\n-a\n+b\n*** End Patch`],
      ['Add File trailing bare CR', `*** Begin Patch\n*** Add File: ${allowedDir}\r\r\n+x\n*** End Patch`],
      ['Move to trailing bare CR', `*** Begin Patch\n*** Update File: allowed/a.ts\n*** Move to: ${allowedDir}\r\r\n@@\n-a\n+b\n*** End Patch`],
    ] as const) {
      const out = codexFreezeDecision(JSON.stringify(patchPayload(patch)), { stateRoot: stateDir });
      expect(out?.hookSpecificOutput.permissionDecision, label).toBe('deny');
    }

    // Windows trailing-space guard on header path
    fs.writeFileSync(path.join(stateDir, 'freeze-dir.txt'), 'C:\\work\\allowed\n');
    const winTrailingSpace = '*** Begin Patch\n*** Add File: C:\\work\\allowed\\a.ts \n+x\n*** End Patch';
    expect(codexFreezeDecision(JSON.stringify(patchPayload(winTrailingSpace, 'C:\\work\\allowed')), { stateRoot: stateDir })?.hookSpecificOutput.permissionDecision).toBe('deny');
    const winTrailingNel = '*** Begin Patch\n*** Add File: C:\\work\\allowed\\a.txt.\u0085\n+x\n*** End Patch';
    expect(codexFreezeDecision(JSON.stringify(patchPayload(winTrailingNel, 'C:\\work\\allowed')), { stateRoot: stateDir, platform: 'win32' })?.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  test.skipIf(process.platform === 'win32')('blocks U+0085 (NEL) and U+FEFF (BOM) Rust-vs-JS whitespace differentials on out-pointing symlinks', () => {
    setFreeze(allowedDir);
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret\n');
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(allowedDir, 'escape-link'));

    for (const [label, patch] of [
      ['Add File trailing U+0085', '*** Begin Patch\n*** Add File: allowed/escape-link\u0085\n+pwn\n*** End Patch'],
      ['Update File trailing U+0085', '*** Begin Patch\n*** Update File: allowed/escape-link\u0085\n@@\n-secret\n+pwn\n*** End Patch'],
      ['Delete File trailing U+0085', '*** Begin Patch\n*** Delete File: allowed/escape-link\u0085\n*** End Patch'],
      ['Move to trailing U+0085', '*** Begin Patch\n*** Update File: allowed/ok.txt\n*** Move to: allowed/escape-link\u0085\n@@\n-a\n+b\n*** End Patch'],
      ['Leading U+0085', '*** Begin Patch\n*** Add File: \u0085allowed/escape-link\n+pwn\n*** End Patch'],
      ['Update File trailing U+FEFF', '*** Begin Patch\n*** Update File: allowed/escape-link\uFEFF\n@@\n-secret\n+pwn\n*** End Patch'],
    ] as const) {
      const out = codexFreezeDecision(JSON.stringify(patchPayload(patch)), { stateRoot: stateDir });
      expect(out?.hookSpecificOutput.permissionDecision, label).toBe('deny');
    }
  });

  test.skipIf(process.platform === 'win32')('fails closed on wall-clock budget expiry, symlink loops, >2 MiB stdin, dangling/relative freeze-dir.txt, and env isolation', () => {
    setFreeze(allowedDir);
    const okPayload = JSON.stringify(patchPayload('*** Begin Patch\n*** Add File: allowed/a.ts\n+x\n*** End Patch'));

    // 1. Shared wall-clock budget expiry
    const timedOut = codexFreezeDecision(okPayload, { stateRoot: stateDir, totalTimeoutMs: 0 });
    expect(timedOut?.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(timedOut?.hookSpecificOutput.permissionDecisionReason).toContain('wall-clock budget');

    // 2. Mutual symlink loop inside frozen directory
    fs.symlinkSync(path.join(allowedDir, 'loop-b'), path.join(allowedDir, 'loop-a'));
    fs.symlinkSync(path.join(allowedDir, 'loop-a'), path.join(allowedDir, 'loop-b'));
    const loopPayload = JSON.stringify(patchPayload('*** Begin Patch\n*** Add File: allowed/loop-a/x.ts\n+x\n*** End Patch'));
    expect(codexFreezeDecision(loopPayload, { stateRoot: stateDir })?.hookSpecificOutput.permissionDecision).toBe('deny');

    // 3. Oversized >2 MiB stdin via bash shim fails closed cleanly (no EPIPE crash)
    const oversized = runShim('x'.repeat(2 * 1024 * 1024 + 128));
    expect(oversized?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(oversized?.hookSpecificOutput?.permissionDecisionReason).toContain('exceeded');

    // 4. opts.env GSTACK_STATE_ROOT forwarding without opts.stateRoot
    const outsidePayload = JSON.stringify(patchPayload('*** Begin Patch\n*** Add File: outside/x.ts\n+x\n*** End Patch'));
    expect(codexFreezeDecision(outsidePayload, { env: { GSTACK_STATE_ROOT: stateDir }, platform: 'linux' })?.hookSpecificOutput.permissionDecision).toBe('deny');

    // 5. Dangling symlink freeze-dir.txt fails closed
    fs.rmSync(path.join(stateDir, 'freeze-dir.txt'));
    fs.symlinkSync(path.join(dir, 'does-not-exist'), path.join(stateDir, 'freeze-dir.txt'));
    expect(codexFreezeDecision(okPayload, { stateRoot: stateDir })?.hookSpecificOutput.permissionDecision).toBe('deny');

    // 6. Legacy relative freeze-dir.txt fails closed
    fs.rmSync(path.join(stateDir, 'freeze-dir.txt'));
    fs.writeFileSync(path.join(stateDir, 'freeze-dir.txt'), 'relative/dir\n');
    expect(codexFreezeDecision(okPayload, { stateRoot: stateDir })?.hookSpecificOutput.permissionDecision).toBe('deny');

    // 7. Tilde boundary with opts.env omitting HOME fails closed instead of reading process.env.HOME
    fs.writeFileSync(path.join(stateDir, 'freeze-dir.txt'), '~\n');
    const noHome = codexFreezeDecision(okPayload, { stateRoot: stateDir, env: {}, platform: 'linux' });
    expect(noHome?.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(noHome?.hookSpecificOutput.permissionDecisionReason).toContain('without HOME');
  });

  test.skipIf(process.platform === 'win32')('in-process evaluator matches freeze/bin/check-freeze.sh across symlinks, link/.., non-existent dirs, prefix siblings, and oversized paths', () => {
    setFreeze(allowedDir);
    fs.mkdirSync(path.join(workDir, 'allowed-sibling'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(allowedDir, 'link-out'));
    const subAllowed = path.join(allowedDir, 'sub');
    fs.mkdirSync(subAllowed, { recursive: true });
    fs.symlinkSync(subAllowed, path.join(outsideDir, 'link-in'));
    const realCheckFreeze = path.join(ROOT, 'freeze', 'bin', 'check-freeze.sh');
    const runCheckFreezeScript = (target: string): 'allow' | 'deny' => {
      const absTarget = target.startsWith('/') ? target : `${workDir}/${target}`;
      const r = spawnSync('bash', [realCheckFreeze], {
        input: JSON.stringify({ tool_name: 'apply_patch', tool_input: { file_path: absTarget } }),
        env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: stateDir },
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(r.status, r.stderr).toBe(0);
      const parsed = JSON.parse(r.stdout.trim());
      return parsed?.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : 'allow';
    };

    fs.symlinkSync('/', path.join(allowedDir, 's-root1'));
    fs.symlinkSync('//', path.join(allowedDir, 's-root2'));
    fs.symlinkSync('///', path.join(allowedDir, 's-root3'));
    fs.symlinkSync('s-root2', path.join(allowedDir, 's-rel-chain'));
    const outsideRel = outsideDir.replace(/^\/+/, '');

    const cases: Array<[string, string, 'allow' | 'deny']> = [
      ['nested new file inside', 'allowed/deep/new/file.ts', 'allow'],
      ['symlink into allowed stays allowed', 'outside/link-in/file.ts', 'allow'],
      ['symlink pointing outside', 'allowed/link-out/new.ts', 'deny'],
      ['single-slash root symlink escape', `allowed/s-root1/${outsideRel}/pwn.ts`, 'deny'],
      ['double-slash root symlink escape', `allowed/s-root2/${outsideRel}/pwn.ts`, 'deny'],
      ['triple-slash root symlink escape', `allowed/s-root3/${outsideRel}/pwn.ts`, 'deny'],
      ['bare double-slash root symlink', 'allowed/s-root2', 'deny'],
      ['chained relative symlink to double-slash root', `allowed/s-rel-chain/${outsideRel}/pwn.ts`, 'deny'],
      ['link/.. lexical outside trap', 'outside/link-in/../file.ts', 'deny'],
      ['link/.. physical outside trap', 'allowed/link-out/../ok.txt', 'deny'],
      ['prefix sibling', 'allowed-sibling/x.ts', 'deny'],
      ['dotdot traversal out', 'allowed/sub/../../outside/x.ts', 'deny'],
      ['path over 4096 chars', 'allowed/' + 'a/'.repeat(2100) + 'x.ts', 'deny'],
    ];

    for (const [label, target, expected] of cases) {
      const payload = JSON.stringify(patchPayload(`*** Begin Patch\n*** Add File: ${target}\n+x\n*** End Patch`));
      const fastOut = codexFreezeDecision(payload, { stateRoot: stateDir });
      const scriptVerdict = runCheckFreezeScript(target);
      expect(fastOut ? 'deny' : 'allow', `in-process: ${label}`).toBe(expected);
      expect(scriptVerdict, `check-freeze.sh: ${label}`).toBe(expected);
    }
  });
  test('session-scoped freeze isolates sessions on Codex apply_patch', () => {
    const r = spawnSync('bash', [FREEZE_STATE, '--session', 'sess-a', 'set', allowedDir], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: stateDir },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('FREEZE_SESSION=sess-a');

    const blockedPatch = `*** Begin Patch\n*** Update File: ${path.join(outsideDir, 'x.ts')}\n@@\n-a\n+b\n*** End Patch`;
    const fromA = codexFreezeDecision(JSON.stringify({
      ...patchPayload(blockedPatch),
      session_id: 'sess-a',
    }), { stateRoot: stateDir, env: { ...process.env, HOME: dir } });
    expect(fromA?.hookSpecificOutput.permissionDecision).toBe('deny');

    const fromB = codexFreezeDecision(JSON.stringify({
      ...patchPayload(blockedPatch),
      session_id: 'sess-b',
    }), { stateRoot: stateDir, env: { ...process.env, HOME: dir } });
    expect(fromB).toBeNull();
  });

  test('legacy freeze-dir.txt with gstack-freeze-session-v1 line skips other sessions', () => {
    fs.writeFileSync(
      path.join(stateDir, 'freeze-dir.txt'),
      `${allowedDir}\ngstack-freeze-v1:${'a'.repeat(32)}\ngstack-freeze-session-v1:sess-owner\n`,
    );
    const blockedPatch = `*** Begin Patch\n*** Update File: ${path.join(outsideDir, 'x.ts')}\n@@\n-a\n+b\n*** End Patch`;
    const other = codexFreezeDecision(JSON.stringify({
      ...patchPayload(blockedPatch),
      session_id: 'sess-other',
    }), { stateRoot: stateDir, env: { ...process.env, HOME: dir } });
    expect(other).toBeNull();

    const owner = codexFreezeDecision(JSON.stringify({
      ...patchPayload(blockedPatch),
      session_id: 'sess-owner',
    }), { stateRoot: stateDir, env: { ...process.env, HOME: dir } });
    expect(owner?.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  test('session-scoped freeze-state.sh rejects unsafe session ids', () => {
    const r = spawnSync('bash', [FREEZE_STATE, '--session', '../evil', 'set', allowedDir], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, GSTACK_STATE_ROOT: stateDir },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('invalid session id');
  });

});
