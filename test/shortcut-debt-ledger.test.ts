/**
 * gstack-shortcut debt-ledger pins (free, static) — WS4.
 *
 * The convention has two halves that must stay joined:
 *   - WRITER: the AskUserQuestion Format preamble (generate-ask-user-format.ts)
 *     mandates the marker when a user accepts a Completeness ≤ 7 durable call:
 *     `gstack-shortcut(dec-<id>): <ceiling>, upgrade when <trigger>`.
 *   - HARVESTER: /retro Step 11.5 greps `gstack-shortcut(` into a debt ledger
 *     joined on the decision id.
 *
 * Nothing else pins either half (the golden ship fixtures are freshness
 * checks — a deliberate deletion regenerates them and passes). A drift where
 * the writer changes the marker shape while the harvester greps the old one
 * silently empties the ledger, so the joint is asserted here explicitly.
 * The marker's redaction-guard survival is pinned in redact-engine.test.ts.
 */
import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { readSkillStartup } from './helpers/skill-startup';

const ROOT = path.join(import.meta.dir, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

/** The canonical marker prefix both halves must agree on. */
const MARKER = 'gstack-shortcut(';

describe('writer: AUQ format preamble mandates the marker', () => {
  const resolver = read('scripts/resolvers/preamble/generate-ask-user-format.ts');

  test('resolver emits the full marker grammar and its guardrails', () => {
    expect(resolver).toContain('gstack-shortcut(dec-<id>): <ceiling>, upgrade when <trigger>');
    // User-sovereignty guardrail: the marker is never agent-initiated.
    expect(resolver).toContain('Never agent-initiated');
    // The trail is joined to the decision store, not free-floating.
    expect(resolver).toContain('gstack-decision-log');
    // Scope guard: turn-level choices never leave debt markers.
    expect(resolver).toContain('never a turn-level choice');
  });

  test('rendered tier-2+ skeletons point to the full preamble reference carrying the trail rule', () => {
    for (const skill of ['plan-ceo-review', 'ship', 'retro']) {
      const body = readSkillStartup(path.join(ROOT, skill, 'SKILL.md'));
      expect(body).toContain('references/preamble-full.md');
    }
    const fullRef = read('references/preamble-full.md');
    expect(fullRef).toContain('Accepted shortcuts leave a trail');
    expect(fullRef).toContain('gstack-shortcut(dec-<id>)');
  });
});
