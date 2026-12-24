/**
 * /design-html and the user's files: the rule it starts with, and its own
 * screenshot command run as written in a folder that already holds pictures.
 *
 * Value: protects=a new page or its screenshots never replace a file the user has, an earlier page included; fails_when=the rule loses the check, the question or the save-beside fallback, or the screenshots go to the current folder; why_new=the skill has replaced users' files twice; seam=a stand-in bun that writes the pictures; no_claim=whether a model follows the rule
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SKILL = fs.readFileSync(path.resolve(import.meta.dir, '..', 'design-html', 'SKILL.md'), 'utf-8');

test('the rule comes before the first step: check the path, ask, or save beside it', () => {
  const rule = SKILL.slice(SKILL.indexOf('# Build the page'), SKILL.indexOf('\n1. '));
  expect(rule).toMatch(/before you write, move or copy to a path, check that nothing is there/i);
  expect(rule).toMatch(/an earlier page included/i);
  expect(rule).toMatch(/ask: replace it, or save beside it\?/i);
  expect(rule).toMatch(/nobody can answer, save beside it/i);
});

describe.skipIf(process.platform === 'win32')('/design-html screenshots', () => {
  const shoot = (check: (run: { exitCode: number; stdout: string; shots: string }) => void, mktemp?: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-design-html-keeps-'));
    try {
      const command = SKILL.match(/```bash\n\s*([^\n]*gstack-render\.ts [^\n]+)\n/)?.[1];
      if (!command) throw new Error('design-html/SKILL.md: no screenshot command');
      const bin = path.join(dir, 'bin');
      const work = path.join(dir, 'work');
      fs.mkdirSync(bin);
      fs.mkdirSync(work);
      fs.writeFileSync(path.join(bin, 'bun'), '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do [ "$1" = --screenshot ] && { printf shot > "$2"; echo x >> "$CALLS"; }; shift; done\n', { mode: 0o755 });
      if (mktemp) fs.writeFileSync(path.join(bin, 'mktemp'), mktemp, { mode: 0o755 });
      for (const name of ['phone.png', 'desktop.png']) fs.writeFileSync(path.join(work, name), 'mine');
      const run = Bun.spawnSync(['bash', '-c', command.replace('<page.html>', 'page.html')], {
        cwd: work, timeout: 30_000, env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir, CALLS: path.join(dir, 'calls') },
      });
      check({ exitCode: run.exitCode, stdout: run.stdout.toString().trim(), shots: fs.existsSync(path.join(dir, 'calls')) ? 'taken' : 'none' });
      expect(fs.readFileSync(path.join(work, 'phone.png'), 'utf-8')).toBe('mine');
      expect(fs.readFileSync(path.join(work, 'desktop.png'), 'utf-8')).toBe('mine');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  test('leave the pictures in the current folder alone', () => shoot(({ exitCode, stdout }) => {
    expect(exitCode).toBe(0);
    expect(fs.readdirSync(stdout).sort()).toEqual(['desktop.png', 'phone.png']);
  }));

  test('go to a temporary folder whose path has a space', () => shoot(({ exitCode, stdout }) => {
    expect(exitCode).toBe(0);
    expect(fs.readdirSync(stdout).sort()).toEqual(['desktop.png', 'phone.png']);
  }, '#!/bin/sh\nmkdir -p "$TMPDIR/a folder" && echo "$TMPDIR/a folder"\n'));

  test('are not taken when no temporary folder can be made', () => shoot(({ exitCode, shots }) => {
    expect(exitCode).not.toBe(0);
    expect(shots).toBe('none');
  }, '#!/bin/sh\nexit 1\n'));
});
