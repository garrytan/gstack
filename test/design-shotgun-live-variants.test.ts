/**
 * /design-shotgun live mode, free checks. The browser contract of the switcher itself
 * lives in test/design-shotgun-variant-switcher.test.ts; this file pins what the skill
 * prose relies on:
 *   - the switcher reaches the Codex render byte for byte under the generated banner
 *     setup's render prune recognizes (Claude installs it through
 *     setup's runtime-asset linker, covered in test/setup-claude-skill-assets.test.ts);
 *   - every attribute and paste-back form the section tells agents to use is one the
 *     switcher actually reads or writes;
 *   - the section's cleanup check reports a scratch folder, a switcher copy and a left
 *     import as file:line leftovers, ignores notes in Markdown, and prints
 *     CLEANUP_CLEAN once promote or abandon removed everything.
 */
import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runGeneration } from '../scripts/gen-skill-docs';

const ROOT = path.resolve(import.meta.dir, '..');
const SWITCHER_PATH = path.join(ROOT, 'design-shotgun', 'assets', 'variant-switcher.js');
const SWITCHER = fs.readFileSync(SWITCHER_PATH, 'utf-8');
const SECTION = fs.readFileSync(path.join(ROOT, 'design-shotgun', 'sections', 'live-variants.md'), 'utf-8');
const SKILL = fs.readFileSync(path.join(ROOT, 'design-shotgun', 'SKILL.md'), 'utf-8');
const PICK_LINE = /^([a-z0-9]+(?:-[a-z0-9]+)*-[a-z0-9]{4}): ((?:[A-Za-z0-9_-]+:)?[A-Za-z0-9_-]+(?: [A-Za-z0-9_-]+:[A-Za-z0-9_-]+)*)(?: \((.*)\))?$/;

function cleanupBlock(): string {
  const m = SECTION.match(/```bash\n(# live-variants cleanup check\n[\s\S]*?)```/);
  if (!m) throw new Error('cleanup check block missing from sections/live-variants.md');
  return m[1];
}

function runCleanup(repo: string, scratch: string, choiceId: string): string {
  const r = spawnSync('bash', ['-c', cleanupBlock()], {
    cwd: repo, encoding: 'utf-8', timeout: 20_000,
    env: { ...process.env, _SCRATCH: scratch, _CHOICE_ID: choiceId },
  });
  expect(r.status).toBe(0);
  return r.stdout;
}

describe('/design-shotgun live mode (free)', () => {
  test('routes the trigger phrase to live mode and keeps image mode the default', () => {
    expect(SKILL).toMatch(/^triggers:\n(?:  - .+\n)*  - build working versions\n/m);
    expect(SKILL).toContain('"build working versions" or `/design-shotgun live` means coded variants on one page, not images; skip Steps 0-6.');
    expect(SKILL).toContain('sections/live-variants.md');
    expect(SKILL).toContain('## Step 3: Generate Variants');
  });

  test('the Codex render carries the switcher byte for byte under the generated banner', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-live-variants-codex-'));
    try {
      await runGeneration({ host: 'codex', outputRoot: out });
      const rendered = path.join(out, '.agents', 'skills', 'gstack-design-shotgun', 'assets', 'variant-switcher.js');
      const copy = fs.readFileSync(rendered, 'utf-8');
      expect(copy).toStartWith('// <!-- AUTO-GENERATED from design-shotgun/assets/variant-switcher.js');
      expect(copy.split('\n').slice(2).join('\n')).toBe(SWITCHER);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  test('every attribute the section names is one the switcher reads', () => {
    for (const attr of ['choice-id', 'placement', 'param', 'blind']) {
      expect(SECTION).toContain(attr);
      expect(SWITCHER).toMatch(new RegExp("(getAttribute|hasAttribute)\\('" + attr + "'\\)|:host\\(\\[" + attr + '='));
    }
    for (const attr of ['data-variant', 'data-variant-name', 'data-slot']) expect(SECTION).toContain(attr + '="');
    expect(SWITCHER).toContain("'data-variant'");
    expect(SWITCHER).toContain("attr + '-name'");
    expect(SWITCHER).toContain("'data-slot'");
    expect(SWITCHER.split('\n')[0]).toContain('gstack-variant-switcher');
  });

  test('every paste-back example in the section parses as one choice-id line', () => {
    const examples = [...SECTION.matchAll(/`([a-z0-9-]+-[a-z0-9]{4}: [^`]+)`/g)].map((m) => m[1]);
    expect(examples.length).toBeGreaterThanOrEqual(1);
    for (const ex of examples) expect(ex).toMatch(PICK_LINE);
    expect('share-menu-7k2m: V2 (use V3 header)'.match(PICK_LINE)?.slice(1)).toEqual(['share-menu-7k2m', 'V2', 'use V3 header']);
    expect('settings-ab12: 1:V2 2:V1'.match(PICK_LINE)?.slice(1, 3)).toEqual(['settings-ab12', '1:V2 2:V1']);
    for (const bare of ['A', 'B', 'A1 B1 C1', 'V2', ': V2', 'sharemenu: V2', 'share-menu-7k2m:', 'share-menu-7k2m V2']) expect(bare).not.toMatch(PICK_LINE);
  });

  test.skipIf(process.platform === 'win32')('cleanup check lists leftovers as file:line and passes once promote removed them', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-live-variants-repo-'));
    try {
      const id = 'share-menu-7k2m';
      const write = (rel: string, body: string) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), body); };
      expect(spawnSync('git', ['init', '-q'], { cwd: repo, timeout: 10_000 }).status).toBe(0);
      write('src/App.tsx', "import { ShareMenu } from './ShareMenu';\nexport const App = () => <ShareMenu />;\n");
      write('src/router.tsx', "const routes = [];\nif (import.meta.env.DEV) routes.push({ path: '/__gstack_variants/share-menu-7k2m', load: () => import('./__gstack_variants/share-menu-7k2m/page') });\n");
      write('src/__gstack_variants/share-menu-7k2m/page.tsx', 'export default function Page() { return null; }\n');
      write('src/__gstack_variants/share-menu-7k2m/variant-switcher.js', SWITCHER);
      write('src/lib/copied-switcher.js', SWITCHER);
      write('NOTES.md', 'Picked V2 from share-menu-7k2m.\n');
      const scratch = 'src/__gstack_variants/share-menu-7k2m';

      const dirty = runCleanup(repo, scratch, id);
      expect(dirty).toContain('CLEANUP_LEFTOVERS:');
      expect(dirty).toContain('src/__gstack_variants/share-menu-7k2m: still exists');
      expect(dirty).toMatch(/^src\/router\.tsx:2:/m);
      expect(dirty).toMatch(/^src\/lib\/copied-switcher\.js:1:/m);
      expect(dirty).not.toContain('NOTES.md');

      fs.rmSync(path.join(repo, scratch), { recursive: true });
      fs.rmSync(path.join(repo, 'src/lib/copied-switcher.js'));
      write('src/router.tsx', 'const routes = [];\n');
      expect(runCleanup(repo, scratch, id).trim()).toBe('CLEANUP_CLEAN');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
