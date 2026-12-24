/**
 * /design-html's two write steps, run as written: the block that picks where a
 * page is saved, and the command that splices Pretext into it.
 *
 * Value: protects=a second page on the same day keeps the first one, and splicing Pretext leaves the folder's other files alone; fails_when=the save step names a directory that already holds a page, or the splice goes through a fixed file name in the current folder; why_new=both replaced a user's file and nothing ran them with one in place; seam=none; no_claim=whether a model follows the block
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { between } from './helpers/prompt-structure';

const ROOT = path.resolve(import.meta.dir, '..');
const SKILL = fs.readFileSync(path.join(ROOT, 'design-html', 'SKILL.md'), 'utf-8');
const VENDOR = path.join(ROOT, 'design-html', 'vendor', 'pretext.js');

function inTemp(run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-design-html-keeps-'));
  try { run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Run the documented save step with an isolated state root; returns the directory it prints. */
function outputDir(state: string, cwd: string): string {
  const step = between(SKILL, '### HTML Generation', '**Always include in vanilla HTML:**');
  const block = step.match(/```bash\n([\s\S]+?)\n```/)?.[1];
  if (!block) throw new Error('design-html/SKILL.md: "### HTML Generation" names a fixed path and never checks for an earlier page');
  const script = block.replaceAll('~/.claude/skills/gstack/bin', path.join(ROOT, 'bin')).replaceAll('<screen-name>', 'landing-page');
  const run = Bun.spawnSync(['bash', '-c', script], {
    cwd, timeout: 30_000, env: { PATH: process.env.PATH ?? '', HOME: state, GSTACK_HOME: state },
  });
  const dir = run.stdout.toString().match(/^OUTPUT_DIR: (.+)$/m)?.[1];
  if (run.exitCode !== 0 || !dir) throw new Error(`save step failed: ${run.stderr.toString()}`);
  return dir;
}

describe.skipIf(process.platform === 'win32')('/design-html keeps the user\'s files', () => {
  for (const name of ['finalized.html', 'finalized.tsx']) {
    test(`a later page on the same day never lands on an earlier ${name}`, () => inTemp((state) => {
      const seen = new Set<string>();
      for (let i = 0; i < 3; i++) {
        const dir = outputDir(state, state);
        expect(dir.startsWith(state)).toBe(true);
        expect(fs.readdirSync(dir)).toEqual([]);
        fs.writeFileSync(path.join(dir, name), `page ${i}`);
        seen.add(dir);
      }
      expect(seen.size).toBe(3);
    }));
  }

  test('the first page still goes beside the mockup it was built from', () => inTemp((state) => {
    const dir = outputDir(state, state);
    fs.writeFileSync(path.join(dir, 'approved.json'), '{}');
    expect(outputDir(state, state)).toBe(dir);
  }));

  test('splicing Pretext changes finalized.html and nothing else', () => inTemp((dir) => {
    const cmd = SKILL.match(/`([^`\n]*awk -v f="<VENDOR>" [^`]+)`/)?.[1];
    if (!cmd) throw new Error('design-html/SKILL.md: no awk splice command');
    fs.writeFileSync(path.join(dir, 'finalized.html'), '<html>\nPRETEXT_BUNDLE\n</html>\n');
    fs.writeFileSync(path.join(dir, 't'), 'the user\'s notes');
    const run = Bun.spawnSync(['sh', '-c', cmd.replace('<VENDOR>', VENDOR)], { cwd: dir, timeout: 30_000 });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'finalized.html'), 'utf-8')).toContain(fs.readFileSync(VENDOR, 'utf-8'));
    expect(fs.readdirSync(dir).sort()).toEqual(['finalized.html', 't']);
    expect(fs.readFileSync(path.join(dir, 't'), 'utf-8')).toBe('the user\'s notes');
  }));
});
