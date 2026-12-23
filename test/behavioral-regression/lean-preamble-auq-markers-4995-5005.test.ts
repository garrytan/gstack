import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { importFromRoot, resolveRegressionRoot } from './root';

const ROOT = resolveRegressionRoot();
const { readSkillStartup, SHARED_PREAMBLE_FILE } = await importFromRoot<{
  readSkillStartup: (skillMd: string) => string;
  SHARED_PREAMBLE_FILE: string;
}>(ROOT, 'test/helpers/skill-startup.ts');
const { generateHotPathPreambleStub, HOT_PATH_PREAMBLE_MAX_BYTES } = await importFromRoot<{
  generateHotPathPreambleStub: (ctx: Record<string, unknown>) => string;
  HOT_PATH_PREAMBLE_MAX_BYTES: number;
}>(ROOT, 'scripts/resolvers/preamble/generate-hot-path-stub.ts');

const EXPECTED_INTERACTIVE = [
  'plan-ceo-review',
  'plan-eng-review',
  'plan-design-review',
  'plan-devex-review',
  'office-hours',
  'ship',
  'review',
  'qa',
  'qa-only',
  'codex',
  'autoplan',
  'retro',
  'design-review',
  'design-consultation',
  'spec',
  'land-and-deploy',
];

function discoverSharedPreambleSkills(): Array<{ skill: string; skillMd: string; preambleMd: string }> {
  return fs
    .readdirSync(ROOT, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .filter(
      skill =>
        fs.existsSync(path.join(ROOT, skill, 'SKILL.md')) &&
        fs.existsSync(path.join(ROOT, skill, 'sections', SHARED_PREAMBLE_FILE)),
    )
    .map(skill => ({
      skill,
      skillMd: path.join(ROOT, skill, 'SKILL.md'),
      preambleMd: path.join(ROOT, skill, 'sections', SHARED_PREAMBLE_FILE),
    }));
}

function extractQuestionTuningClauses(text: string): string[] {
  return [...text.matchAll(/QUESTION_TUNING:\s*true[^\n;]*(?=$|;|\n)/gi)].map(m => m[0]);
}

describe('Behavioral regression contract: lean hot-path preamble AskUserQuestion markers (#4995 -> #5005)', () => {
  const sharedSkills = discoverSharedPreambleSkills();

  test('every expected interactive skill ships shared sections/preamble.md within the 1,400-byte lean cap', () => {
    const names = new Set(sharedSkills.map(s => s.skill));
    for (const req of EXPECTED_INTERACTIVE) {
      expect(names.has(req), `${req} missing shared sections/preamble.md`).toBe(true);
    }
    const stub = generateHotPathPreambleStub({
      host: 'claude',
      paths: { binDir: '~/.claude/skills/gstack/bin', skillRoot: '~/.claude/skills/gstack' },
    });
    expect(Buffer.byteLength(stub, 'utf8')).toBeLessThanOrEqual(HOT_PATH_PREAMBLE_MAX_BYTES);
    for (const { skill, preambleMd } of sharedSkills) {
      const bytes = Buffer.byteLength(fs.readFileSync(preambleMd, 'utf8'), 'utf8');
      expect(bytes, `${skill}/sections/preamble.md exceeded ${HOT_PATH_PREAMBLE_MAX_BYTES}B (${bytes}B)`).toBeLessThanOrEqual(
        HOT_PATH_PREAMBLE_MAX_BYTES,
      );
    }
  });

  test('always-loaded startup preserves every AskUserQuestion contract marker, option-label placement, and runtime rule independent of single-line layout', () => {
    const requiredBehavioralElements: Array<{ name: string; test: (s: string) => boolean }> = [
      { name: 'AskUserQuestion tool named', test: s => /`AskUserQuestion`/.test(s) },
      {
        name: 'one decision/choice per call rule (general phrasing)',
        test: s => /(?:one|single)\s+(?:decision|choice|question)\s+per\b/i.test(s),
      },
      { name: 'body: marker scope', test: s => /\bbody\s*:/i.test(s) },
      { name: 'ELI10: marker', test: s => /ELI10\s*:/i.test(s) },
      { name: 'Recommendation: ... because ... marker', test: s => /Recommendation:\s*\S[^,;\n]*\bbecause\b\s+\S/i.test(s) },
      { name: 'Pros / cons: marker', test: s => /Pros\s*\/\s*cons\s*:/i.test(s) },
      { name: 'pro bullet icon ✅', test: s => s.includes('✅') },
      { name: 'con bullet icon ❌', test: s => s.includes('❌') },
      { name: 'Net: synthesis marker', test: s => /Net\s*:/i.test(s) },
      {
        name: 'options differ in kind with kind-based condition',
        test: s => /options differ in kind[^\n;.]*\b(?:if|when)\s+kind[- ]based\b/i.test(s),
      },
      {
        name: 'option label carries (recommended) outside QUESTION_TUNING clause',
        test: s => {
          const qtClauses = extractQuestionTuningClauses(s);
          if (qtClauses.length === 0) return false;
          if (qtClauses.some(c => /\(recommended\)/i.test(c))) return false;
          let outsideQt = s;
          for (const c of qtClauses) outsideQt = outsideQt.replace(c, '');
          return /option\s+label\s*[:=-]?\s*\(recommended\)/i.test(outsideQt);
        },
      },
      { name: 'headless -> BLOCKED branch', test: s => /headless\b[^\n]*BLOCKED/.test(s) },
      { name: 'CONDUCTOR_SESSION: true -> prose+STOP branch', test: s => /CONDUCTOR_SESSION:\s*true[^\n]*STOP/.test(s) },
      {
        name: 'QUESTION_TUNING: true references gstack-question-preference and <gstack-qid:id> as distinct tokens',
        test: s =>
          /QUESTION_TUNING:\s*true/.test(s) &&
          /`gstack-question-preference`/.test(s) &&
          /`<gstack-qid:id>`/.test(s) &&
          !/gstack-question-preference<gstack-qid:id>/.test(s),
      },
      { name: 'opt-in references/preamble-full.md pointer', test: s => /references\/preamble-full\.md/.test(s) },
    ];

    for (const { skill, skillMd } of sharedSkills) {
      const startup = readSkillStartup(skillMd);
      for (const el of requiredBehavioralElements) {
        expect(el.test(startup), `${skill}: always-loaded startup missing "${el.name}"`).toBe(true);
      }
    }
  });

  test('opt-in references/preamble-full.md retains full AskUserQuestion decision-brief template', () => {
    const full = fs.readFileSync(path.join(ROOT, 'references', 'preamble-full.md'), 'utf8');
    for (const pat of [
      /##\s*AskUserQuestion Format/i,
      /ELI10\s*:/i,
      /Recommendation\s*:/i,
      /Pros\s*\/\s*cons/i,
      /Net\s*:/i,
      /options differ in kind/i,
      /SESSION_KIND/,
    ]) {
      expect(full).toMatch(pat);
    }
  });
});
