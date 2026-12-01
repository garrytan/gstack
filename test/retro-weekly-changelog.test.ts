import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const WEEKLY_DIR = path.join(ROOT, 'docs', 'weekly');

describe('retro weekly "Three things that changed" human changelog', () => {
  test('retro template, generated SKILL.md, and report-format include the weekly changelog step and never auto-post', () => {
    const tmpl = fs.readFileSync(path.join(ROOT, 'retro', 'SKILL.md.tmpl'), 'utf-8');
    const generated = fs.readFileSync(path.join(ROOT, 'retro', 'SKILL.md'), 'utf-8');
    const report = fs.readFileSync(path.join(ROOT, 'retro', 'sections', 'report-format.md'), 'utf-8');

    for (const [label, text] of [
      ['retro/SKILL.md.tmpl', tmpl],
      ['retro/SKILL.md', generated],
    ] as const) {
      expect(text, label).toContain('### Step 14.5: Weekly "Three Things That Changed"');
      expect(text, label).toContain('docs/weekly/');
      expect(text, label).toContain('weekly-social-');
      expect(text, label).toContain('NEVER auto-post');
      expect(text, label).toContain('verified PR links');
    }

    expect(report).toContain('### Three Things That Changed (Weekly Human Changelog)');
    expect(report).toContain('docs/weekly/<YYYY-MM-DD>.md');
    expect(report).toContain('$GSTACK_STATE_ROOT/projects/<slug>/weekly-social-<YYYY-MM-DD>.md');
    expect(report).toContain('NEVER auto-post');
  });

  test('docs/weekly/README.md documents the format, template, and no-auto-post rule', () => {
    const readmePath = path.join(WEEKLY_DIR, 'README.md');
    expect(fs.existsSync(readmePath)).toBe(true);
    const readme = fs.readFileSync(readmePath, 'utf-8');

    expect(readme).toContain('/retro');
    expect(readme).toContain('docs/weekly/YYYY-MM-DD.md');
    expect(readme).toContain('## Template');
    expect(readme.toLowerCase()).toContain('never posts to x');
  });

  test('dated docs/weekly/ notes have 3 user-visible bullets with GitHub PR links and no internal codes', () => {
    const entries = fs.readdirSync(WEEKLY_DIR).filter((f) => f !== 'README.md').sort();
    expect(entries).toContain('2026-11-30.md');

    const internalCode = /\b(?:GST|GSTA|GBRA|GEVA|FOUN|HARN|ALPH)-\d+\b/;
    const prLink = /https:\/\/github\.com\/garrytan\/gstack\/pull\/\d+/;

    for (const file of entries) {
      expect(file).toMatch(/^\d{4}-\d{2}-\d{2}\.md$/);
      const date = file.replace(/\.md$/, '');
      const fullPath = path.join(WEEKLY_DIR, file);
      const content = fs.readFileSync(fullPath, 'utf-8');

      expect(content).toContain(`# Week of ${date}: Three things that changed`);
      expect(content).not.toMatch(internalCode);

      const bullets = content.split('\n').filter((line) => /^[1-3]\.\s+\*\*/.test(line));
      expect(bullets, `${file} must have exactly 3 bold-lead numbered highlights`).toHaveLength(3);
      for (const bullet of bullets) {
        expect(bullet, `${file} bullet missing PR link`).toMatch(prLink);
      }

      // Every relative markdown link resolves to a real file.
      for (const match of content.matchAll(/\]\((?!https?:\/\/|#)([^)#]+)(?:#[^)]*)?\)/g)) {
        const target = path.resolve(path.dirname(fullPath), match[1]);
        expect(fs.existsSync(target), `${file} broken relative link: ${match[1]}`).toBe(true);
      }
    }
  });

  test('docs/releases.md links to docs/weekly/', () => {
    const releasesPath = path.join(ROOT, 'docs', 'releases.md');
    const releases = fs.readFileSync(releasesPath, 'utf-8');
    expect(releases).toContain('[docs/weekly/](weekly/README.md)');
    expect(fs.existsSync(path.resolve(path.dirname(releasesPath), 'weekly/README.md'))).toBe(true);
  });
});
