/**
 * pstack absorb (GSTA-116 plan, items 6 and 9): benchmark's vet-the-number
 * section and plan-eng-review's design-twice pass. Pins the carve shape
 * (manifest ids, STOP pointers, where each pointer sits) and the tokens each
 * section must carry; prose is not pinned.
 *
 * The verification-skill port (create-verification-skill, maintain-verification-skill)
 * is pinned the same way: write-verify-skill's skeleton and its three sections.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CARVE_GUARDS } from './helpers/carve-guards';
import { between, expectAbsent, expectMentions, expectOrdered, expectTokens } from './helpers/prompt-structure';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('benchmark carve: vet the number', () => {
  const skeleton = read('benchmark/SKILL.md');
  const section = read('benchmark/sections/vet-the-number.md');
  const manifest = JSON.parse(read('benchmark/sections/manifest.json')) as { skill: string; sections: Array<{ id: string; file: string }> };

  test('one section, registered, pointed to at the top of Phase 5 before any comparison is written', () => {
    expect(manifest.skill).toBe('benchmark');
    expect(manifest.sections.map(s => s.id)).toEqual(['vet-the-number']);
    expect(CARVE_GUARDS.benchmark!.expectedSections).toEqual(['vet-the-number.md']);
    const phase5 = skeleton.indexOf('### Phase 5: Comparison');
    const stop = skeleton.indexOf('> **STOP.**');
    expect(skeleton.indexOf('## Arguments')).toBeLessThan(stop);
    expect(stop).toBeGreaterThan(phase5);
    expect(stop).toBeLessThan(skeleton.indexOf('If baseline exists, compare current metrics against it'));
    expect(skeleton.match(/> \*\*STOP\.\*\*/g)).toHaveLength(1);
    expect(skeleton).toContain('sections/vet-the-number.md');
    expect(skeleton).toMatch(/\*\*Vet every number before reporting it\.\*\*/);
  });

  test('the seven questions, the one-run ballpark rule, the 11% arithmetic, alternating runs, and the inconclusive verdict', () => {
    expect(section).toContain('## Vet the number');
    const questions = ['**Why not double?**', '**Was it tuned?**', '**Did it break a limit?**', '**Did it error?**', '**Does it reproduce?**', '**Does it matter?**', '**Did it even happen?**'];
    let last = -1;
    for (const q of questions) {
      const at = section.indexOf(q);
      expect(at, q).toBeGreaterThan(last);
      last = at;
    }
    expect(section).toContain('Name the limiter');
    expect(section).toMatch(/one run,\s+still answer questions 4 and 7/);
    expect(section).toMatch(/10%[\s\S]*at most about 11% faster/);
    expect(section).toMatch(/alternating A, B, A, B/);
    expect(section).toContain('A gap smaller than the run-to-run');
    expect(section).toMatch(/faster, slower, no measurable difference, or\s+inconclusive/);
    expect(section).toMatch(/cannot name the limiter/);
  });
});

describe('plan-eng-review: two shapes before one inside Section 1 of the lazy review section', () => {
  const skeleton = read('plan-eng-review/SKILL.md');
  const section = read('plan-eng-review/sections/review-sections.md');
  const manifest = JSON.parse(read('plan-eng-review/sections/manifest.json')) as { sections: Array<{ id: string }> };

  test('the pass lives in review-sections.md between Sections 1 and 2, the skeleton and manifest are unchanged, and the checklist maps it', () => {
    expect(manifest.sections.map(s => s.id)).toEqual(['review-sections', 'checklist']);
    expect(CARVE_GUARDS['plan-eng-review']!.expectedSections).toEqual(['review-sections.md']);
    expect(skeleton).not.toContain('design-twice');
    expect(skeleton.match(/> \*\*STOP\.\*\*/g)).toHaveLength(1);
    const one = section.indexOf('### 1. Architecture review');
    const pass = section.indexOf('### Two shapes before one (design-twice)');
    const two = section.indexOf('### 2. Code quality review');
    expect(one).toBeGreaterThan(0);
    expect(pass).toBeGreaterThan(one);
    expect(two).toBeGreaterThan(pass);
    expect(section.slice(pass, two)).toMatch(/only when the plan introduces a new module, service, package or\s+boundary/);
    expect(read('plan-eng-review/sections/checklist.md')).toContain('Two shapes before one (design-twice)');
  });

  test('a second structurally distinct shape, interface depth, the agent-contributor assumption, and the eight red flags in order', () => {
    const pass = section.slice(section.indexOf('### Two shapes before one (design-twice)'), section.indexOf('### 2. Code quality review'));
    expect(pass).toContain('**Ask for the second shape.**');
    expect(pass).toMatch(/require a second\s+shape that is structurally different/);
    expect(pass).toMatch(/A point fix inside\s+the first shape is not a second candidate\./);
    expect(pass).toContain('interface depth');
    expect(pass).toContain('A deep module is not a deep call chain');
    expect(pass).toMatch(/an agent that sees only the files it opened,\s+copies the nearest example and takes the shortest path that compiles/);
    const flags = ['**Shallow module.**', '**Information leakage.**', '**Temporal decomposition.**', '**Pass-through method.**', '**Split ownership.**', '**Two ways to do one task.**', '**Importable internals.**', '**Hand-synced list.**'];
    let last = pass.indexOf('**The eight red flags.**');
    expect(last).toBeGreaterThan(0);
    for (const f of flags) {
      const at = pass.indexOf(f);
      expect(at, f).toBeGreaterThan(last);
      last = at;
    }
  });
});

describe('write-verify-skill: the mode choice and the shared rules in the skeleton, the passes in sections', () => {
  const skeleton = read('write-verify-skill/SKILL.md');
  const manifest = JSON.parse(read('write-verify-skill/sections/manifest.json')) as { skill: string; sections: Array<{ id: string; file: string }> };

  test('the carve shape: manifest ids, the registry row, and three STOP pointers after the mode choice in create, maintain, feature-map order', () => {
    expect(manifest.skill).toBe('write-verify-skill');
    expect(manifest.sections.map(s => [s.id, s.file])).toEqual([['create', 'create.md'], ['maintain', 'maintain.md'], ['feature-map', 'feature-map.md']]);
    expect(CARVE_GUARDS['write-verify-skill']!.expectedSections).toEqual(['create.md', 'maintain.md', 'feature-map.md']);
    expect(skeleton.match(/> \*\*STOP\.\*\*/g)).toHaveLength(3);
    for (const id of manifest.sections.map(s => s.id)) expect(skeleton).toContain(`sections/${id}.md`);
    const mode = skeleton.indexOf('## Pick the mode');
    expect(skeleton.indexOf('## Rules, in both modes')).toBeLessThan(mode);
    expect(skeleton.indexOf('## What each piece is for')).toBeLessThan(mode);
    // The section index table names each file before any STOP, so the order is pinned on the STOP lines themselves.
    expectOrdered(skeleton, ['## Pick the mode', 'Before writing a new verify skill', 'Before checking an existing verify skill', 'Before writing or checking a feature file']);
  });

  test('the skeleton says which gstack piece answers which question, and keeps the rules both modes share', () => {
    expectTokens(skeleton, ['`bin/gstack-built-verify`', '`bin/gstack-evidence`', '`bin/gstack-e2e-receipt`', '`bin/gstack-verify-gate`', /plain request/, '`/build-check`', 'verify-<app>']);
    expectMentions(skeleton, [
      ['only the verify skill', 'helpers it ships'],
      ['never product code'],
      ['stop only', 'this run started'],
      ['never', 'process name'],
      ['cleanup keeps the evidence'],
      ['journey', 'never loosened'],
      ['skill nobody has run', 'draft'],
    ]);
  });

  test('the passes stay out of the always-loaded skeleton', () => {
    expectAbsent(skeleton, ['### 1. Ask the repo first', '### 2. Source wave', 'verified-unreachable', '**Baseline preconditions.**', '```markdown']);
  });

  test('create: five questions for the repo, six sections for the generated skill, one feature driven, the evidence checked after cleanup, the gstack wiring', () => {
    const section = read('write-verify-skill/sections/create.md');
    expectOrdered(section, ['**Surface**', '**Start**', '**Drive**', '**Observe**', '**Isolate**', '**Launch.**', '**Doctor.**', '**Drive.**', '**Evidence.**', '**Cleanup.**', '**Helpers.**', '### 3. Start the feature map', '### 4. Run it once', '### 5. Wire it to the rest', '### 6. Hand it over']);
    expectTokens(section, [/checkout does not build or start/, /no placeholder left/, /ithout frontmatter/, /drive \*\*one\*\* mapped feature/, /cleanup removed it/, /failed attempt gets the generated cleanup/, /stand-in/, /obody has proved/]);
    expectTokens(section, ['gstack-evidence run --label verify-<app> -- <that command>', 'gstack-evidence check --label verify-<app> --expect-cmd', 'gstack-e2e-receipt run --suite <name> -- <command>', '.gstack/e2e.json', 'run without them']);
  });

  test('maintain: three outcomes, the pass in order, three invariants held whatever fails, unreachable only with a prerequisite, no product edits', () => {
    const section = read('write-verify-skill/sections/maintain.md');
    expectOrdered(section, ['**clean.**', '**changed.**', '**blocked.**', '### 0. Find the skill', '### 1. Index', '### 2. Source wave', '### 3. Reconcile', '### 4. Live pass', '### 5. Triage', '### 6. Ship or stop']);
    expectTokens(section, [/does not start the app and changes nothing/, /[Nn]ot commit/]);
    const live = between(section, '### 4. Live pass', '### 5. Triage');
    expectMentions(live, [['required', 'source looked clean'], ['evidence', 'named path']]);
    expectOrdered(live, ['Doctor before every drive', 'Evidence outlives cleanup', 'Nothing outlives its use', 'retry once', 'verified-unreachable']);
    expectTokens(live, [/prerequisite/, /path you took/]);
    const triage = between(section, '### 5. Triage', '### 6. Ship or stop');
    expectOrdered(triage, ['drift in the map', 'gap in the harness', 'gap in the product']);
    expectMentions(section, [['never edit product code']]);
  });

  test('feature map: the README parts and the four H2s in order, and the example keeps its own contract', () => {
    const section = read('write-verify-skill/sections/feature-map.md');
    expectOrdered(section, ['`features/README.md`', '**Baseline preconditions.**', '**Driving conventions.**', '**Proof and skip reporting.**', '**Features.**', '### One file per feature', '`Behaviors`', '`Ways in`', '`Steps with <harness>`', '`Traps`', '#### A short example']);
    expectTokens(section, [/skipped entry point is never reported as verified/]);
    const example = between(section, '```markdown', '```');
    expectOrdered(example, ['# Reset a password', '## Behaviors', '## Ways in', '## Steps with app-verify', 'Preconditions:', '## Traps']);
    expectTokens(example, ['- **Proof.**']);
  });

  test('the skill names no model and no host-only tool', () => {
    const sources = ['write-verify-skill/SKILL.md.tmpl', 'write-verify-skill/sections/create.md.tmpl', 'write-verify-skill/sections/maintain.md.tmpl', 'write-verify-skill/sections/feature-map.md.tmpl'];
    for (const rel of sources) expectAbsent(read(rel), [/\b(claude-(opus|sonnet|haiku|fable|mythos)|opus|sonnet|haiku|gpt-?\d|gemini)\b/i, /AskUserQuestion/, /Agent tool/], rel);
  });
});

describe('every pstack-derived section carries its credit line', () => {
  const credited = {
    'context-restore/sections/transcripts.md.tmpl': 0,
    'benchmark/sections/vet-the-number.md.tmpl': 0,
    // The design-twice pass lives inside an existing section; its credit sits on the line above its heading.
    'plan-eng-review/sections/review-sections.md.tmpl': '### Two shapes before one (design-twice)',
    'write-verify-skill/sections/create.md.tmpl': 0,
    'write-verify-skill/sections/maintain.md.tmpl': 0,
    'write-verify-skill/sections/feature-map.md.tmpl': 0,
  } as const;
  for (const [rel, where] of Object.entries(credited)) {
    test(rel, () => {
      const lines = read(rel).split('\n');
      const at = typeof where === 'number' ? where : lines.indexOf(where) - 1;
      expect(at).toBeGreaterThanOrEqual(0);
      const credit = lines[at]!;
      expect(credit.startsWith('<!--')).toBe(true);
      expect(credit).toContain('pstack');
      expect(credit).toContain('MIT');
      expect(credit).toContain('rewritten');
      expect(credit).toContain('See NOTICE.md');
      expect(read('NOTICE.md')).toContain(rel.replace('.tmpl', ''));
    });
  }
});
