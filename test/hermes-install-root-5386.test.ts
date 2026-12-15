/**
 * Regression test for #5386: a per-install Hermes render whose install root ends in `/.claude/skills/gstack`
 * (the README's recommended checkout) must keep that root intact. The relative `.claude/skills/gstack` host
 * rewrite used to match inside it and write a start command under `.hermes/` that does not exist.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runGeneration } from '../scripts/gen-skill-docs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-5386-'));
const outDir = path.join(tmp, 'hermes');
const ROOT = '/home/user/.claude/skills/gstack';

function walkMd(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walkMd(path.join(dir, e.name)) : e.name.endsWith('.md') ? [path.join(dir, e.name)] : []);
}

beforeAll(async () => {
  const res = await runGeneration({ host: 'hermes', outputRoot: outDir, installRoot: ROOT, log: () => {} });
  if (res.exitCode !== 0) throw new Error(res.diagnostics.filter(d => d.kind === 'error').map(d => d.message).join('\n'));
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('#5386: Hermes install root under ~/.claude/skills/gstack', () => {
  test('no rendered file names a path that the install root was rewritten into', () => {
    const files = walkMd(outDir);
    expect(files.length).toBeGreaterThan(50);
    const broken: string[] = [];
    let intact = 0;
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\/home\/user\/\.hermes\/skills\/gstack[^\s"`'\)]*/g)) broken.push(`${path.relative(outDir, file)}: ${m[0]}`);
      intact += text.split(`${ROOT}/bin/gstack-skill-start`).length - 1;
    }
    expect(broken).toEqual([]);
    expect(intact).toBeGreaterThan(0);
  });

  test('every GSTACK_ROOT fallback assignment keeps the install root', () => {
    for (const file of walkMd(outDir)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/GSTACK_ROOT="(\/home\/user\/[^"]*)"/g)) {
        expect(m[1]).toBe(ROOT);
      }
    }
  });
});
