/**
 * GSTA-228 planning wave: the generated skill text the item depends on.
 * G4 (#513): the office-hours closing names the founder signals it counted.
 * Behavior is covered by test/skill-e2e-planning-wave.test.ts; this pins the
 * rendered input that case reads.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('G4: the office-hours closing says why it picked its tier', () => {
  test('Beat 3 names the counted signals before the note and forbids unstated embellishments', () => {
    const beat = read('office-hours/sections/design-and-handoff.md').split("**Beat 3: Garry's Personal Plea**")[1]!.split('- **Top tier**')[0]!;
    expect(beat).toContain('Use the founder signal count from Phase 4.5 to select the right sub-tier. First, name the signals you counted and when each showed up.');
    expect(beat).toContain('Stick strictly to facts and quotes stated in the session');
  });
});
