/**
 * pstack absorb (GSTA-116 plan, item 6): benchmark's vet-the-number
 * section. Pins the carve shape
 * (manifest ids, STOP pointers, where each pointer sits) and the tokens each
 * section must carry; prose is not pinned.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CARVE_GUARDS } from './helpers/carve-guards';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('benchmark carve: vet the number', () => {
  const skeleton = read('benchmark/SKILL.md');
  const section = read('benchmark/sections/vet-the-number.md');
  const manifest = JSON.parse(read('benchmark/sections/manifest.json')) as { skill: string; sections: Array<{ id: string; file: string }> };

  test('hunt precedes browser setup and Phase 5 still vets every web comparison', () => {
    expect(manifest.skill).toBe('benchmark');
    expect(manifest.sections.map(s => s.id)).toEqual(['win-hunt', 'vet-the-number']);
    expect(CARVE_GUARDS.benchmark!.expectedSections).toEqual(['win-hunt.md', 'vet-the-number.md']);
    const phase5 = skeleton.indexOf('### Phase 5: Comparison');
    const hunt = skeleton.indexOf('> **STOP.**');
    const setup = skeleton.indexOf('## BROWSER SETUP');
    expect(skeleton.indexOf('## Arguments')).toBeGreaterThan(0);
    expect(skeleton.indexOf('## Arguments')).toBeLessThan(hunt);
    expect(skeleton.slice(hunt, setup)).toContain('sections/win-hunt.md');
    expect(setup).toBeGreaterThan(hunt);
    expect(phase5).toBeGreaterThan(setup);
    const stop = skeleton.lastIndexOf('> **STOP.**');
    expect(skeleton.slice(stop)).toContain('sections/vet-the-number.md');
    expect(stop).toBeGreaterThan(phase5);
    expect(stop).toBeLessThan(skeleton.indexOf('If baseline exists, compare current metrics against it'));
    expect(skeleton.match(/> \*\*STOP\.\*\*/g)).toHaveLength(2);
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

describe('every pstack-derived section carries its credit line', () => {
  for (const rel of ['context-restore/sections/transcripts.md.tmpl', 'benchmark/sections/vet-the-number.md.tmpl']) {
    test(rel, () => {
      const credit = read(rel).split('\n')[0]!;
      expect(credit.startsWith('<!--')).toBe(true);
      expect(credit).toContain('pstack');
      expect(credit).toContain('MIT');
      expect(credit).toContain('rewritten');
      expect(credit).toContain('See NOTICE.md');
      expect(read('NOTICE.md')).toContain(rel.replace('.tmpl', ''));
    });
  }
});
