/**
 * Remaining Work provenance (#3004): prompt-byte contract for the shipped
 * context-save and context-restore SKILL.md files.
 *
 * The markers are a wire format between two skills: /context-save writes them
 * into a checkpoint and a later /context-restore sorts on them. Only that
 * contract is pinned (marker tokens, group headings, banner, option-A order),
 * not the surrounding prose. Behavior is covered by the periodic E2E case
 * context-restore-provenance-order.
 *
 * Value: protects=save writes the five provenance markers and restore sorts them into Next steps and Verify first; fails_when=a marker, a group or the saved-order option A is dropped; why_new=no test reads Remaining Work; seam=none
 */
import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const MARKERS = ['(path run)', '(path read)', '(path assumed)', '(code read)', '(target state checked)'];

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, `missing ${start}`).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, `missing ${end} after ${start}`).toBeGreaterThan(from);
  return text.slice(from, to);
}

describe('Remaining Work provenance contract', () => {
  test('context-save marks every item Open., defines all five markers (writing steps first), and enforces reversal hygiene', () => {
    const save = read('context-save/SKILL.md');
    const rules = between(save, '**Reversal hygiene:**', '### Step 2: Save and stamp in one call');
    for (const marker of MARKERS) expect(rules).toContain(`\`${marker}\``);
    expect(rules).toContain('`Open.`');
    expect(rules).toContain('`[done]`');
    expect(rules.indexOf('Writing step')).toBeLessThan(rules.indexOf('Concrete path'));
    expect(rules).toContain('**Markers stay English literals**');
    expect(rules).toContain('**Decisions & file claims:**');
    expect(rules).toContain('**Active Decisions**');
    expect(rules).toContain('**Reversals / Do-Not-Repeat**');
    const format = between(save, '### Active Decisions', '### Workspace');
    expect(format).toContain('REPLACE the old entry');
    expect(format).toContain('### Reversals / Do-Not-Repeat');
    expect(format).toContain('### Open Promises / Next Step');
    expect(format).toContain('Open.');
  });

  test('context-restore sorts into Next steps and Verify first, preserves reversal hygiene, and walks saved order', () => {
    const restore = read('context-restore/SKILL.md');
    expect(restore).not.toContain('{remaining work items}');
    expect(restore).toContain('**Backward compatible:**');
    expect(restore).toContain('**Reversal hygiene:**');
    expect(restore).toContain('no-branch-discriminator');
    const rules = between(restore, '**Sort Remaining Work by provenance**', 'Present compactly');
    const verifyFirst = between(rules, '**Verify first:**', '**Next steps:**');
    for (const marker of ['(path assumed)', '(code read)']) expect(verifyFirst).toContain(`\`${marker}\``);
    expect(verifyFirst).toContain('failed `(path run)`');
    expect(verifyFirst).toContain('unmarked write/concrete path');
    expect(verifyFirst).toContain('unknown/translated marker');
    const nextSteps = between(rules, '**Next steps:**', 'Pre-provenance file');
    for (const marker of ['(path run)', '(path read)', '(target state checked)']) expect(nextSteps).toContain(`\`${marker}\``);
    expect(rules).toContain(
      '`This checkpoint predates provenance markers; items naming commands, paths or writes are listed under Verify first.`',
    );
    const summary = between(restore, '### Remaining Work', '### Step 3: Resume or offer next step');
    expect(summary.indexOf('Next steps')).toBeLessThan(summary.indexOf('Verify first'));
    const step3 = between(restore, '### Step 3: Resume or offer next step', '## If no saved contexts exist');
    expect(step3).toContain('first Remaining Work item in saved order');
    expect(step3).toContain('inspect read-only before executing it or any later item');
  });
});
