import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runGeneration, type GenerationResult } from '../scripts/gen-skill-docs';
import { includesSkill } from '../scripts/discover-skills';
import { ALL_HOST_NAMES, getHostConfig } from '../hosts/index';

// #4770: /land-and-deploy armed GitHub auto-merge (a stopped run left a live
// request that could merge later with nobody watching) and always passed
// --delete-branch, which on a main-to-production promotion asks GitHub to delete
// main. Every host's rendered skill must merge directly, pinned to the commit it
// checked, and leave the branch alone.
const root = join(import.meta.dir, '..');
const base = mkdtempSync(join(tmpdir(), 'land-merge-safety-'));
const render = join(base, 'render');
let generated: GenerationResult;
let hosts: Array<{ host: string; paths: string[]; text: string }> = [];

beforeAll(async () => {
  generated = await runGeneration({ host: 'all', outputRoot: render, contentLinkRoot: null });
  expect(generated.exitCode, JSON.stringify(generated.diagnostics)).toBe(0);
  const rendered = generated.artifacts.filter(a => a.host && (a.kind === 'skill' || a.kind === 'section') && /(^|\/)(gstack-)?land-and-deploy\//.test(a.relativePath));
  hosts = [...new Set(rendered.map(a => a.host!))].map(host => {
    const paths = rendered.filter(a => a.host === host).map(a => a.relativePath).sort();
    return { host, paths, text: paths.map(file => readFileSync(join(render, file), 'utf8')).join('\n') };
  });
}, 180_000);
afterAll(() => rmSync(base, { recursive: true, force: true }));

// Both skills merge through this one command.
const command = readFileSync(join(root, 'bin', 'gstack-merge-pr'), 'utf8');
const bashBlocks = (text: string) => [...text.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(m => m[1]);

describe('land-and-deploy merge safety on every host (#4770)', () => {
  test('every host that ships the skill renders its merge step', () => {
    const shipping = ALL_HOST_NAMES.filter(host => includesSkill(getHostConfig(host), 'land-and-deploy'));
    expect(shipping.length).toBeGreaterThan(1);
    expect(hosts.map(h => h.host).sort()).toEqual([...shipping].sort());
    for (const h of hosts) {
      expect(bashBlocks(h.text).join('\n').match(/^gstack-merge-pr <pr-number> <head-sha> <merge-flag>/gm), h.host).toHaveLength(1);
      expect(h.text, h.host).not.toContain('gh pr merge');
    }
    const merges = command.split('\n').filter(line => line.trimStart().startsWith('gh pr merge '));
    expect(merges).toHaveLength(1);
    expect(merges[0]).toContain('--match-head-commit "$SHA"');
  });

  test('no rendered command asks GitHub for auto-merge, skips its protections or deletes the branch', () => {
    const hits = hosts.flatMap(h => bashBlocks(h.text).join('\n').split('\n').filter(line => /--(auto|admin|delete-branch)(?![\w-])/.test(line)).map(line => `${h.host}: ${line}`));
    expect(hits).toEqual([]);
    expect(command.split('\n').filter(line => /\bgh /.test(line) && !/^\s*echo /.test(line) && /--(auto|admin|delete-branch)(?![\w-])/.test(line))).toEqual([]);
  });
});
