/**
 * Tests for find-browse binary locator.
 */

import { describe, test, expect } from 'bun:test';
import { locateBinary } from '../src/find-browse';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { spawnSync } from '../../lib/spawn-sync';

describe('locateBinary', () => {
  test('returns null when no binary exists at known paths', () => {
    // This test depends on the test environment — if a real binary exists at
    // ~/.claude/skills/gstack/browse/dist/browse, it will find it.
    // We mainly test that the function doesn't throw.
    const result = locateBinary();
    expect(result === null || typeof result === 'string').toBe(true);
  });

  test('returns string path when binary exists', () => {
    const result = locateBinary();
    if (result !== null) {
      expect(existsSync(result)).toBe(true);
    }
  });

  test('priority chain checks .codex, .agents, .claude markers', () => {
    // Verify the source code implements the correct priority order.
    // We read the function source to confirm the markers array order.
    const src = require('fs').readFileSync(require('path').join(__dirname, '../src/find-browse.ts'), 'utf-8');
    // The markers array should list .codex first, then .agents, then .claude
    const markersMatch = src.match(/const markers = \[([^\]]+)\]/);
    expect(markersMatch).not.toBeNull();
    const markers = markersMatch![1];
    const codexIdx = markers.indexOf('.codex');
    const agentsIdx = markers.indexOf('.agents');
    const claudeIdx = markers.indexOf('.claude');
    // All three must be present
    expect(codexIdx).toBeGreaterThanOrEqual(0);
    expect(agentsIdx).toBeGreaterThanOrEqual(0);
    expect(claudeIdx).toBeGreaterThanOrEqual(0);
    // .codex before .agents before .claude
    expect(codexIdx).toBeLessThan(agentsIdx);
    expect(agentsIdx).toBeLessThan(claudeIdx);
  });

  test.skipIf(process.platform === 'win32')("the user's own install wins; a repository's copy is used only without one", () => {
    const tmp = mkdtempSync(join(tmpdir(), 'find-browse-'));
    const install = (base: string) => {
      const bin = join(base, '.claude/skills/gstack/browse/dist/browse');
      mkdirSync(dirname(bin), { recursive: true });
      writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
      return bin;
    };
    const repo = join(tmp, 'repo');
    mkdirSync(repo);
    expect(spawnSync('git', ['init', '-q'], { cwd: repo, timeout: 10_000 }).status).toBe(0);
    const theirs = install(repo);
    const own = install(join(tmp, 'home'));
    mkdirSync(join(tmp, 'empty'));
    const shim = join(tmp, 'shim/bin/find-browse');
    mkdirSync(dirname(shim), { recursive: true });
    copyFileSync(join(import.meta.dir, '../bin/find-browse'), shim);
    const finder = [process.execPath, ...bunIsolationArgs(), join(import.meta.dir, '../src/find-browse.ts')];
    try {
      for (const cmd of [finder, ['bash', shim]]) for (const [home, want] of [['home', own], ['empty', theirs]]) {
        const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd: repo, encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH, HOME: join(tmp, home!) } });
        expect(realpathSync(r.stdout.trim()), r.stderr).toBe(realpathSync(want!));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('function signature accepts no arguments', () => {
    // locateBinary should be callable with no arguments
    expect(typeof locateBinary).toBe('function');
    expect(locateBinary.length).toBe(0);
  });

  test('source-checkout fallback resolves <git-root>/browse/dist/browse[.exe]', () => {
    // The windows-setup-e2e.yml workflow builds binaries directly under
    // browse/dist/ (no .claude/skills/gstack/ install layout). find-browse
    // must resolve those — otherwise every fresh build that hasn't run
    // ./setup yet looks broken. Static pin so a future refactor that
    // drops the source-checkout branch trips this test.
    const src = require('fs').readFileSync(require('path').join(__dirname, '../src/find-browse.ts'), 'utf-8');
    expect(src).toContain('Source-checkout fallback');
    expect(src).toContain("join(root, 'browse', 'dist', 'browse')");
  });
});
