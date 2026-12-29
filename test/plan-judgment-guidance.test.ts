/**
 * Structural contract and positive/negative countertests for planning judgment guidance:
 * /plan-ceo-review checks and reuses established matching repo precedent first instead of
 * running rote external web searches, while retaining external research for new, uncertain,
 * risky, or stale-precedent choices; /autoplan lists extras as choices.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const flat = (text: string) => text.replace(/\s+/g, ' ');

const FALLBACK_LINE = '"Search unavailable — proceeding with in-distribution knowledge only."';

export function validateCeoLandscapeContract(text: string, label: string): void {
  const start = text.indexOf('### Landscape Check');
  if (start < 0) throw new Error(`${label}: missing Landscape Check heading`);
  const end = text.indexOf('{{LEARNINGS_SEARCH}}', start);
  const block = flat(end > start ? text.slice(start, end) : text.slice(start, start + 2500));

  // Cut 2 positive: matching repo precedent first, skip rote external web searches
  if (!/established matching repo precedent.*reuse that precedent and skip rote external web searches/i.test(block)) {
    throw new Error(`${label}: missing precedent-first rule in Landscape Check`);
  }

  // Cut 2 negative countertest: external landscape research retained for new/uncertain/risky/product-landscape choices
  if (!/For new product spaces, competitive strategy, unfamiliar domains, new external dependencies, or uncertain, risky, or stale-precedent choices, run read-only Aside queries/i.test(block)) {
    throw new Error(`${label}: missing external research retention in Landscape Check`);
  }
  if (!block.includes(FALLBACK_LINE)) {
    throw new Error(`${label}: missing pinned search-unavailable fallback line in Landscape Check`);
  }
  for (const layer of ['**[Layer 1]**', '**[Layer 2]**', '**[Layer 3]**']) {
    if (!block.includes(layer)) {
      throw new Error(`${label}: missing ${layer} synthesis in Landscape Check`);
    }
  }
}

let renderedCodexDir = '';

beforeAll(() => {
  renderedCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-plan-judgment-codex-'));
  const gen = spawnSync(
    'bun',
    [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', renderedCodexDir],
    { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
  );
  if (gen.status !== 0) {
    throw new Error(`gen-skill-docs --host codex failed: ${gen.stderr || gen.stdout}`);
  }
});

afterAll(() => {
  if (renderedCodexDir) fs.rmSync(renderedCodexDir, { recursive: true, force: true });
});

describe('Plan judgment guidance: extras stay choices & precedent-first research', () => {
  test('/autoplan: extras are listed as choices, never built or written to TODOS.md', () => {
    const autoplanSkill = flat(read('autoplan/SKILL.md'));
    expect(autoplanSkill).toContain('Optional extras and TODOS.md additions go in the plan as choices, recommended off.');
  });

  test('the precedent rule holds in the plan-ceo-review Landscape Check on template, Claude, and Codex', () => {
    const surfaces = [
      { label: 'plan-ceo-review/sections/review-sections.md.tmpl', text: read('plan-ceo-review/sections/review-sections.md.tmpl') },
      { label: 'plan-ceo-review/sections/review-sections.md', text: read('plan-ceo-review/sections/review-sections.md') },
      {
        label: 'codex plan-ceo-review/sections/review-sections.md',
        text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-plan-ceo-review/sections/review-sections.md'), 'utf8').replace(/\r\n/g, '\n'),
      },
    ];

    for (const { label, text } of surfaces) {
      validateCeoLandscapeContract(text, label);
    }
  });

  test('mutation negative controls: stripping any positive or negative guard fails validation', () => {
    const ceo = read('plan-ceo-review/sections/review-sections.md');

    // Dropping the precedent-first sentence fails
    expect(() =>
      validateCeoLandscapeContract(
        ceo.replace(/For internal or incremental changes[^.]+\./, ''),
        'mutated-ceo-no-precedent',
      ),
    ).toThrow(/missing precedent-first rule in Landscape Check/);

    // Dropping external research retention in CEO Landscape Check fails
    expect(() =>
      validateCeoLandscapeContract(
        ceo.replace('For new product spaces, competitive strategy, unfamiliar domains, new external dependencies, or uncertain, risky, or stale-precedent choices, run read-only Aside queries', ''),
        'mutated-ceo-no-external',
      ),
    ).toThrow(/missing external research retention in Landscape Check/);
  });
});
