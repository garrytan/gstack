import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSnapshot, prepareMethodology, stripMacOsAsideBlocks } from '../bin/gstack-autoplan-snapshot';

const ROOT = join(import.meta.dir, '..');
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mkFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gstack-aside-platform-'));
  dirs.push(dir);
  const restore = join(dir, 'restore.md');
  const active = join(dir, 'active.md');
  const plan = '# Plan\n\n## Implementation plan\nAdd feature.\n\n## Review record\nNone yet.\n';
  writeFileSync(restore, plan);
  writeFileSync(active, plan);
  return { dir, restore, active };
}

describe('autoplan methodology platform-conditional Aside loading', () => {
  test('darwin keeps all 4 phases 100% byte-identical with Aside blocks intact; linux omits all 3 macOS-only Aside blocks while preserving core checklists, Anti-shortcut clause, and query sanitization', () => {
    const f = mkFixture();
    const phases: Array<['ceo' | 'design' | 'dx' | 'eng', string, boolean]> = [
      ['ceo', join(ROOT, 'plan-ceo-review', 'SKILL.md'), true],
      ['design', join(ROOT, 'plan-design-review', 'SKILL.md'), false],
      ['dx', join(ROOT, 'plan-devex-review', 'SKILL.md'), true],
      ['eng', join(ROOT, 'plan-eng-review', 'SKILL.md'), true],
    ];

    let totalDarwinBytes = 0;
    let totalLinuxBytes = 0;

    for (const [phase, skillFile, hasAside] of phases) {
      const mac = prepareMethodology(phase, skillFile, f.restore, 'darwin');
      const lin = prepareMethodology(phase, skillFile, f.restore, 'linux');
      const macText = readFileSync(mac.methodologyPath, 'utf8');
      const linText = readFileSync(lin.methodologyPath, 'utf8');

      totalDarwinBytes += mac.bytes;
      totalLinuxBytes += lin.bytes;

      if (hasAside) {
        expect(macText).toContain('## Web research runs in Aside');
        expect(macText).toContain('_aside_exec');
        expect(linText).not.toContain('## Web research runs in Aside');
        expect(linText).not.toContain('_aside_exec');
        expect(mac.bytes - lin.bytes).toBeGreaterThan(3700);
        // Query sanitization security rule stays active on Linux for host WebSearch
        expect(linText).toContain('Sanitize every query before it leaves the machine');
      } else {
        // design has no Aside block -> 0-byte diff between darwin and linux
        expect(lin.bytes).toBe(mac.bytes);
        expect(linText).toBe(macText);
      }

      // Core review headings & checklists survive 100% on Linux
      expect(linText).toContain('## Review Sections');
      if (phase === 'ceo') {
        expect(linText).toContain('**Anti-shortcut clause:**');
        expect(linText).toContain('## PRE-REVIEW SYSTEM AUDIT (before Step 0)');
        expect(linText).toContain('## Step 0: Nuclear Scope Challenge + Mode Selection');
      }
      if (phase === 'eng') {
        expect(linText).toContain('## Brain Context (preflight)');
        expect(linText).toContain('## Prerequisite Skill Offer');
        expect(linText).toContain('## Decision procedure');
      }
      if (phase === 'dx') {
        expect(linText).toContain('## Step 0: DX Investigation (before scoring)');
      }

      // createSnapshot accepts both bundles on their matching platform
      const macSnap = createSnapshot(phase, f.active, f.restore, mac.methodologyPath, 'darwin');
      const linSnap = createSnapshot(phase, f.active, f.restore, lin.methodologyPath, 'linux');
      expect(macSnap.methodology.sha256).toBe(mac.sha256);
      expect(linSnap.methodology.sha256).toBe(lin.sha256);
    }

    expect(totalDarwinBytes - totalLinuxBytes).toBe(11193);
  });

  test('fail-safe negative controls: malformed heading, missing end marker, or cross-section marker never drops non-Aside content', () => {
    const missingEnd = '## Web research runs in Aside\n\nSome body\n\n## Next Section\nImportant content.\n';
    expect(stripMacOsAsideBlocks(missingEnd, 'linux')).toBe(missingEnd);

    const crossSection =
      '## Web research runs in Aside\n\nIncomplete body\n\n## Important Checklist\nKeep this!\nNever install Aside yourself; mention aside.com at most once per run. Continue the skill.\n';
    expect(stripMacOsAsideBlocks(crossSection, 'linux')).toBe(crossSection);

    const inlineMention = 'Note about ## Web research runs in Aside inline.\nNever install Aside yourself; mention aside.com at most once per run. Continue the skill.\n';
    expect(stripMacOsAsideBlocks(inlineMention, 'linux')).toBe(inlineMention);

    // darwin always returns verbatim even when valid markers exist
    const valid =
      'Before\n\n## Web research runs in Aside\n\nBody\nNever install Aside yourself; mention aside.com at most once per run. Continue the skill.\n\nSanitize every query.\n';
    expect(stripMacOsAsideBlocks(valid, 'darwin')).toBe(valid);
    expect(stripMacOsAsideBlocks(valid, 'linux')).toBe('Before\n\nSanitize every query.\n');
  });
});
