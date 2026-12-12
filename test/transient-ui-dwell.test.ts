/**
 * Contract tests for the transient UI readability dwell-time check in
 * /design-taste and /qa across committed outputs, templates, taxonomy, and
 * every supported host render.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_HOST_CONFIGS } from '../hosts';
import { RESOLVERS } from '../scripts/resolvers';
import { applySectionGuards } from '../scripts/resolvers/sections';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';

const ROOT = join(import.meta.dir, '..');

function readRepo(relPath: string): string {
  return readFileSync(join(ROOT, relPath), 'utf8');
}

function renderTemplate(file: string, host: string, skillName: string): string {
  let body = readRepo(file);
  const tierMatch = body.match(/^preamble-tier:\s*(\d+)/m);
  const ctx: TemplateContext = {
    host,
    skillName,
    tmplPath: file,
    paths: HOST_PATHS[host],
    ...(tierMatch ? { preambleTier: Number(tierMatch[1]) } : {}),
  };
  for (let pass = 0; pass < 10; pass++) {
    body = applySectionGuards(body, ctx);
    const next = body.replace(/\{\{([A-Z_]+)(?::([^}]+))?\}\}/g, (_match, name, args) => {
      if (!RESOLVERS[name]) throw new Error(`Unknown resolver ${name}`);
      return RESOLVERS[name](ctx, args?.split(':'));
    });
    if (next === body) return body;
    body = next;
  }
  throw new Error(`Unresolved template ${file}`);
}

function assertTransientDwellContract(text: string, label: string): void {
  const normalized = text.replace(/\s+/g, ' ');
  for (const surface of ['banners', 'toasts', 'captions', 'temporary cards', 'timed reveals']) {
    expect(normalized.toLowerCase(), `${label}: missing transient surface "${surface}"`).toContain(surface);
  }
  expect(normalized, `${label}: missing dwell floor formula`).toContain('max(4s, wordCount * 400ms + 2s)');
  expect(normalized, `${label}: missing voiced audio duration rule`).toMatch(/full audio duration/i);
  expect(normalized, `${label}: missing breathing beat for voiced text`).toMatch(/breathing beat/i);
  expect(normalized, `${label}: missing voiced condition`).toMatch(/when voiced/i);
  expect(normalized, `${label}: missing explicit manual user advance alternative`).toMatch(/explicit manual user advance/i);
  expect(normalized, `${label}: missing readability defect action`).toMatch(/readability defect/i);
}

describe('transient UI readability dwell-time contract', () => {
  test('/design-taste enforces the dwell-time floor, voiced extension, and manual advance in Step 3', () => {
    for (const file of ['design-taste/SKILL.md.tmpl', 'design-taste/SKILL.md']) {
      const content = readRepo(file);
      const step3Start = content.indexOf('## Step 3: Verify Fidelity');
      const step4Start = content.indexOf('## Step 4:');
      expect(step3Start, `${file}: missing Step 3`).toBeGreaterThan(-1);
      expect(step4Start, `${file}: missing Step 4`).toBeGreaterThan(step3Start);
      assertTransientDwellContract(content.slice(step3Start, step4Start), file);
    }
  });

  test('/qa enforces the dwell-time check in its required browser methodology section and taxonomy', () => {
    const exploratory = readRepo('qa/sections/exploratory.md');
    expect(exploratory).toContain('Read `sections/qa-patterns.md` in full.');

    for (const file of ['qa/sections/qa-patterns.md.tmpl', 'qa/sections/qa-patterns.md']) {
      const content = readRepo(file);
      const sectionStart = content.indexOf('## Transient UI Readability Dwell Time');
      expect(sectionStart, `${file}: missing dwell-time heading`).toBeGreaterThan(-1);
      const section = content.slice(sectionStart);
      assertTransientDwellContract(section, file);
      expect(section, `${file}: missing measurement instruction`).toMatch(/measure its visible duration/i);
      expect(section, `${file}: missing UX classification`).toMatch(/\*\*UX\*\* readability defect/);
    }

    const taxonomy = readRepo('qa/references/issue-taxonomy.md');
    const uxStart = taxonomy.indexOf('### 3. UX');
    const contentStart = taxonomy.indexOf('### 4. Content');
    expect(uxStart).toBeGreaterThan(-1);
    expect(contentStart).toBeGreaterThan(uxStart);
    const uxSection = taxonomy.slice(uxStart, contentStart);
    expect(uxSection).toContain('max(4s, wordCount * 400ms + 2s)');
    expect(uxSection).toMatch(/full audio duration/i);
    expect(uxSection).toMatch(/breathing beat/i);
    expect(uxSection).toMatch(/explicit manual user advance/i);

    const checklist = taxonomy.slice(taxonomy.indexOf('## Per-Page Exploration Checklist'));
    expect(checklist).toMatch(/transient text dwell times/i);
  });

  test('every host render preserves the dwell-time contract for /design-taste and /qa', () => {
    for (const host of ALL_HOST_CONFIGS) {
      const tasteRendered = renderTemplate('design-taste/SKILL.md.tmpl', host.name, 'design-taste');
      expect(tasteRendered, `${host.name}/design-taste unresolved token`).not.toContain('{{');
      assertTransientDwellContract(tasteRendered, `${host.name}/design-taste`);

      const qaPatternsRendered = renderTemplate('qa/sections/qa-patterns.md.tmpl', host.name, 'qa');
      expect(qaPatternsRendered, `${host.name}/qa-patterns unresolved token`).not.toContain('{{');
      assertTransientDwellContract(qaPatternsRendered, `${host.name}/qa-patterns`);
    }
  });

  test('contract verifier rejects drafts missing the floor, voiced audio rule, manual advance, or defect flagging', () => {
    const valid = readRepo('design-taste/SKILL.md');
    expect(() => assertTransientDwellContract(valid, 'valid')).not.toThrow();
    expect(() =>
      assertTransientDwellContract(valid.replace('max(4s, wordCount * 400ms + 2s)', '2s'), 'missing-floor'),
    ).toThrow();
    expect(() =>
      assertTransientDwellContract(valid.replace(/full audio duration/gi, 'sound'), 'missing-audio'),
    ).toThrow();
    expect(() =>
      assertTransientDwellContract(valid.replace(/breathing beat/gi, 'gap'), 'missing-beat'),
    ).toThrow();
    expect(() =>
      assertTransientDwellContract(valid.replace(/explicit manual user advance/gi, 'click'), 'missing-manual'),
    ).toThrow();
    expect(() =>
      assertTransientDwellContract(valid.replace(/readability defect/gi, 'note'), 'missing-defect'),
    ).toThrow();
  });
});
