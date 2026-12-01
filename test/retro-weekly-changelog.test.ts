import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const WEEKLY_DIR = path.join(ROOT, 'docs', 'weekly');
const INTERNAL_CODE = /\b(?:GST|GSTA|GBRA|GEVA|FOUN|HARN|ALPH)-\d+\b/;
const PR_LINK = /https:\/\/github\.com\/garrytan\/gstack\/pull\/\d+/;

function validateWeeklyNote(file: string, content: string, baseDir?: string): string[] {
  const errors: string[] = [];
  if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(file)) {
    errors.push(`${file}: filename must be YYYY-MM-DD.md`);
    return errors;
  }
  const date = file.slice(0, -3);
  if (!content.includes(`# Week of ${date}: Three things that changed`)) {
    errors.push(`${file}: missing "# Week of ${date}: Three things that changed" heading`);
  }
  if (INTERNAL_CODE.test(content)) {
    errors.push(`${file}: contains internal tracking code`);
  }

  let inFence = false;
  const numbered: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\d+\.\s+/.test(line)) numbered.push(line);
    if (/^[-*]\s+/.test(line)) errors.push(`${file}: unexpected unnumbered bullet: ${line.slice(0, 40)}`);
  }

  if (numbered.length < 1 || numbered.length > 3) {
    errors.push(`${file}: expected 1 to 3 numbered highlights, got ${numbered.length}`);
  }
  numbered.forEach((line, i) => {
    if (!new RegExp(`^${i + 1}\\.\\s+\\*\\*`).test(line)) {
      errors.push(`${file}: highlight ${i + 1} must start with "${i + 1}. **...**"`);
    }
    if (!PR_LINK.test(line)) {
      errors.push(`${file}: highlight ${i + 1} missing GitHub PR link`);
    }
  });

  if (baseDir) {
    for (const m of content.matchAll(/\]\((?!https?:\/\/|#)([^)#]+)(?:#[^)]*)?\)/g)) {
      const target = path.resolve(baseDir, m[1]);
      if (!fs.existsSync(target)) {
        errors.push(`${file}: broken relative link ${m[1]}`);
      }
    }
  }
  return errors;
}

describe('retro weekly "Three things that changed" human changelog', () => {
  test('Step 14.5 is ordered after Step 14 and before Global Mode with full containment, branch/window, noclobber, and no-auto-post guards', () => {
    const skill = fs.readFileSync(path.join(ROOT, 'retro', 'SKILL.md'), 'utf-8');
    const step14 = skill.indexOf('### Step 14:');
    const step145 = skill.indexOf('### Step 14.5:');
    const learnings = skill.indexOf('## Capture Learnings');
    const globalMode = skill.indexOf('## Global Retrospective Mode');

    expect(step14).toBeGreaterThan(-1);
    expect(step145).toBeGreaterThan(step14);
    expect(learnings).toBeGreaterThan(step145);
    expect(globalMode).toBeGreaterThan(learnings);

    const step = skill.slice(step145, learnings);
    expect(step).toContain('docs/weekly/');
    expect(step).toMatch(/when `docs\/weekly\/` exists.*explicitly asked/i);
    expect(step).toContain('git rev-parse --show-toplevel');
    expect(step).toContain('--path-format=absolute --git-dir');
    expect(step).toContain('docs/weekly/README.md');
    expect(step).toContain('weekly-social-');
    expect(step).not.toContain('report-format.md');
    expect(step).toMatch(/non-interactive/i);
    expect(step).toMatch(/0 user-visible changes/i);
    expect(step).toMatch(/non-symlink|symlink/i);
    expect(step).toMatch(/exists|overwrit/i);
    expect(step).toMatch(/format data/i);
    expect(step).toContain('gstack-paths');
    expect(step).toContain('gstack-slug');
    expect(step).toMatch(/never auto-post/i);

    const report = fs.readFileSync(path.join(ROOT, 'retro', 'sections', 'report-format.md'), 'utf-8');
    const sectionIdx = report.indexOf('### Three Things That Changed');
    expect(sectionIdx).toBeGreaterThan(-1);
    const section = report.slice(sectionIdx);
    expect(section).toContain('1 to 3 highest-impact user-visible changes');
    expect(section).toMatch(/0 user-visible changes/i);
    expect(section).toContain('Step 14.5');
    expect(section).not.toContain('```bash');
    expect(section).toMatch(/never auto-post/i);
  });

  test('dated docs/weekly/ notes pass the 1–3 highlight format and relative-link contract, and docs/releases.md links to docs/weekly/', () => {
    expect(fs.existsSync(path.join(WEEKLY_DIR, 'README.md'))).toBe(true);
    const entries = fs.readdirSync(WEEKLY_DIR).filter((f) => f !== 'README.md').sort();
    expect(entries).toContain('2026-11-30.md');

    for (const file of entries) {
      const content = fs.readFileSync(path.join(WEEKLY_DIR, file), 'utf-8');
      expect(validateWeeklyNote(file, content, WEEKLY_DIR)).toEqual([]);
    }

    const releases = fs.readFileSync(path.join(ROOT, 'docs', 'releases.md'), 'utf-8');
    expect(releases).toContain('weekly/README.md');
  });

  test('weekly-note validator accepts 1–3 highlights and rejects 0 or 4 highlights, duplicate numbering, missing PR links, internal codes, and broken relative links', () => {
    const valid = [
      '# Week of 2026-11-30: Three things that changed',
      '',
      '1. **One** ([PR #1](https://github.com/garrytan/gstack/pull/1)) — text.',
      '2. **Two** ([PR #2](https://github.com/garrytan/gstack/pull/2)) — text.',
      '3. **Three** ([PR #3](https://github.com/garrytan/gstack/pull/3)) — text.',
      '',
      'See [CHANGELOG.md](../../CHANGELOG.md).',
    ].join('\n');
    expect(validateWeeklyNote('2026-11-30.md', valid, WEEKLY_DIR)).toEqual([]);

    const oneBullet = [
      '# Week of 2026-12-07: Three things that changed',
      '',
      '1. **One** ([PR #1](https://github.com/garrytan/gstack/pull/1)) — text.',
    ].join('\n');
    expect(validateWeeklyNote('2026-12-07.md', oneBullet)).toEqual([]);

    const twoBullets = oneBullet + '\n2. **Two** ([PR #2](https://github.com/garrytan/gstack/pull/2)) — text.';
    expect(validateWeeklyNote('2026-12-07.md', twoBullets)).toEqual([]);

    const zeroBullets = '# Week of 2026-12-07: Three things that changed\n\nQuiet week.';
    expect(validateWeeklyNote('2026-12-07.md', zeroBullets).some((e) => e.includes('expected 1 to 3'))).toBe(true);

    const fourBullets = valid + '\n4. **Four** ([PR #4](https://github.com/garrytan/gstack/pull/4)) — extra.';
    expect(validateWeeklyNote('2026-11-30.md', fourBullets).some((e) => e.includes('expected 1 to 3'))).toBe(true);

    const dupNumbers = valid.replace('2. **Two**', '1. **Two**');
    expect(validateWeeklyNote('2026-11-30.md', dupNumbers).some((e) => e.includes('highlight 2 must start with'))).toBe(true);

    const noLink = valid.replace('([PR #3](https://github.com/garrytan/gstack/pull/3))', '');
    expect(validateWeeklyNote('2026-11-30.md', noLink).some((e) => e.includes('missing GitHub PR link'))).toBe(true);

    const withCode = valid.replace('text.', 'text (GST-4547).');
    expect(validateWeeklyNote('2026-11-30.md', withCode).some((e) => e.includes('internal tracking code'))).toBe(true);

    const brokenLink = valid.replace('../../CHANGELOG.md', '../../DOES_NOT_EXIST.md');
    expect(validateWeeklyNote('2026-11-30.md', brokenLink, WEEKLY_DIR).some((e) => e.includes('broken relative link'))).toBe(true);
  });
});
