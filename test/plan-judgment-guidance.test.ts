/**
 * Structural contract and positive/negative countertests for planning judgment guidance:
 * 1. /plan-eng-review drops one-question-per-speculative-TODO churn (zero TODOs / None is valid,
 *    optional extras and dashboards get no AskUserQuestion and no TODOS.md entry while considered
 *    extras are listed briefly under "NOT in scope" consistent with autoplan eng-phase), while
 *    still requiring questions on consequential delivery semantics in Sections 1-4 (or the
 *    decision ledger / final-gate User Challenges in headless /autoplan).
 * 2. /plan-eng-review and /plan-ceo-review check and reuse established matching repo precedent
 *    first instead of running rote external web searches, while retaining external research for
 *    new, uncertain, risky, or stale-precedent choices.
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

export function validateEngReviewJudgmentContract(text: string, label: string): void {
  const f = flat(text);

  // Cut 1 positive: zero TODOs valid, no per-speculative-TODO questioning, no manufactured follow-ups
  if (!f.includes('Zero TODOs (`None`) is a completely valid outcome.')) {
    throw new Error(`${label}: missing explicit zero-TODO (None) validity clause`);
  }
  if (!/do not manufacture optional follow-ups, speculative dashboards/i.test(f)) {
    throw new Error(`${label}: missing ban on manufacturing optional follow-ups or speculative dashboards`);
  }
  if (!/do not ask one `?AskUserQuestion`? per speculative TODO/i.test(f)) {
    throw new Error(`${label}: missing ban on asking one AskUserQuestion per speculative TODO`);
  }
  if (!/no `?AskUserQuestion`? and no `?TODOS\.md`? entry.*NOT in scope/i.test(f)) {
    throw new Error(`${label}: missing non-blocking NOT-in-scope handling for optional extras/dashboards`);
  }

  // Cut 1 removal guard: legacy per-TODO mandate must be gone
  if (/ask about each unanswered proposal in its own AskUserQuestion/i.test(f) || /Never batch TODOs or silently skip them/i.test(f)) {
    throw new Error(`${label}: legacy one-question-per-TODO mandate still present`);
  }

  // Cut 1 negative countertest: consequential delivery semantics MUST still be asked in Sections 1-4
  // (and routed to decision ledger / User Challenges in headless /autoplan, never raw AskUserQuestion)
  const sectionsStart = text.indexOf('## Review Sections');
  const todosStart = text.indexOf('### TODOS.md updates');
  if (sectionsStart < 0 || todosStart < 0 || todosStart <= sectionsStart) {
    throw new Error(`${label}: missing expected Review Sections / TODOS.md updates structure`);
  }
  const sectionsProse = flat(text.slice(sectionsStart, todosStart));
  if (!/Ask on consequential delivery semantics:/i.test(sectionsProse)) {
    throw new Error(`${label}: consequential delivery semantics escalation missing from Sections 1-4`);
  }
  if (!/user-visible behavior, delivery guarantees, data contracts, security\/trust boundaries, or irreversible tradeoffs/i.test(sectionsProse)) {
    throw new Error(`${label}: missing concrete consequential delivery semantics scope in Sections 1-4`);
  }
  if (!/headless `?\/autoplan`?, route it to the decision ledger \/ final-gate User Challenges rather than raw `?AskUserQuestion`?/i.test(sectionsProse)) {
    throw new Error(`${label}: missing headless /autoplan decision-ledger routing for consequential delivery semantics`);
  }

  // Cut 2 positive: established matching repo precedent first, skip rote external searches
  const scopeStart = text.indexOf('## Scope Challenge');
  if (scopeStart < 0 || scopeStart >= sectionsStart) {
    throw new Error(`${label}: missing Scope Challenge section`);
  }
  const scopeProse = flat(text.slice(scopeStart, sectionsStart));
  if (!/Check established matching repo precedent first:.*skip rote external web searches/i.test(scopeProse)) {
    throw new Error(`${label}: missing precedent-first rule in Scope Challenge Search check`);
  }

  // Cut 2 negative countertest: external research retained for new, uncertain, risky, or stale-precedent choices
  if (!/For new, uncertain, risky, or stale-precedent choices.*run one read-only Aside request/i.test(scopeProse)) {
    throw new Error(`${label}: missing external research retention for new/uncertain/risky choices`);
  }
  if (!scopeProse.includes(FALLBACK_LINE)) {
    throw new Error(`${label}: missing pinned search-unavailable fallback line`);
  }
}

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

describe('Plan judgment guidance: speculative TODO cuts & precedent-first research', () => {
  test('Cut 1 & Cut 2A hold across plan-eng-review template, Claude, Codex, and self-contained autoplan copy', () => {
    const surfaces = [
      { label: 'plan-eng-review/sections/review-sections.md.tmpl', text: read('plan-eng-review/sections/review-sections.md.tmpl') },
      { label: 'plan-eng-review/sections/review-sections.md', text: read('plan-eng-review/sections/review-sections.md') },
      {
        label: 'codex plan-eng-review/sections/review-sections.md',
        text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-plan-eng-review/sections/review-sections.md'), 'utf8').replace(/\r\n/g, '\n'),
      },
      {
        label: 'codex autoplan/plan-eng-review.md',
        text: fs.readFileSync(path.join(renderedCodexDir, '.agents/skills/gstack-autoplan/plan-eng-review.md'), 'utf8').replace(/\r\n/g, '\n'),
      },
    ];

    for (const { label, text } of surfaces) {
      validateEngReviewJudgmentContract(text, label);
      expect(text, `${label}: completion summary should acknowledge None`).toContain('- TODOS.md updates: ___ items (or None)');
      expect(text, `${label}: completion summary must drop legacy proposed-to-user wording`).not.toContain('- TODOS.md updates: ___ items proposed to user');
    }
  });

  test('Cut 1 reconciles cleanly with autoplan eng-phase surfacing rule without contradiction', () => {
    const engPhase = flat(read('autoplan/sections/eng-phase.md'));
    const engReview = flat(read('plan-eng-review/sections/review-sections.md'));
    // autoplan eng-phase still surfaces valuable extras without building/blocking/unsolicited TODOs
    expect(engPhase).toMatch(/Surface valuable adjacent extras or optional defensive hardening as opt-in proposals without building them, blocking, or writing unsolicited TODOs/i);
    // plan-eng-review aligns: no AskUserQuestion, no unsolicited TODOS.md, listed briefly under NOT in scope without blocking
    expect(engReview).not.toMatch(/silently defer.*without listing/i);
    expect(engReview).toMatch(/list considered extras briefly under `?"NOT in scope"`?,? without blocking/i);
  });

  test('Cut 2A holds across plan-ceo-review Landscape Check on template, Claude, and Codex', () => {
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
    const eng = read('plan-eng-review/sections/review-sections.md');
    const ceo = read('plan-ceo-review/sections/review-sections.md');

    // Control 1a: dropping explicit zero-TODO validity clause fails its own guard
    expect(() =>
      validateEngReviewJudgmentContract(
        eng.replace('Zero TODOs (`None`) is a completely valid outcome.', 'Propose every possible follow-up.'),
        'mutated-no-zero-todo',
      ),
    ).toThrow(/missing explicit zero-TODO/);

    // Control 1b: restoring legacy per-TODO mandate fails without touching zero-TODO validity
    expect(() =>
      validateEngReviewJudgmentContract(
        eng + '\nNever batch TODOs or silently skip them.',
        'mutated-legacy-todo',
      ),
    ).toThrow(/legacy one-question-per-TODO mandate/);

    // Control 2: dropping consequential delivery semantics escalation fails
    expect(() =>
      validateEngReviewJudgmentContract(
        eng.replace('**Ask on consequential delivery semantics:**', ''),
        'mutated-no-delivery-semantics',
      ),
    ).toThrow(/consequential delivery semantics escalation missing from Sections 1-4/);

    // Control 3: dropping headless /autoplan decision-ledger routing fails
    expect(() =>
      validateEngReviewJudgmentContract(
        eng.replace(
          'in headless `/autoplan`, route it to the decision ledger / final-gate User Challenges rather than raw `AskUserQuestion`',
          'always call AskUserQuestion directly',
        ),
        'mutated-autoplan-auq-leak',
      ),
    ).toThrow(/missing headless \/autoplan decision-ledger routing/);

    // Control 4: dropping precedent-first sentence only in eng Search check fails its own guard
    expect(() =>
      validateEngReviewJudgmentContract(
        eng.replace(/Check established matching repo precedent first:[^.]+\./, 'Always run external web search first.'),
        'mutated-eng-no-precedent',
      ),
    ).toThrow(/missing precedent-first rule in Scope Challenge Search check/);

    // Control 5: dropping external research retention in eng Search check fails
    expect(() =>
      validateEngReviewJudgmentContract(
        eng.replace('For new, uncertain, risky, or stale-precedent choices', 'Never run external research'),
        'mutated-eng-no-external',
      ),
    ).toThrow(/missing external research retention for new\/uncertain\/risky choices/);

    // Control 6: dropping precedent-first sentence only in CEO Landscape Check fails
    expect(() =>
      validateCeoLandscapeContract(
        ceo.replace(/For internal or incremental changes[^.]+\./, ''),
        'mutated-ceo-no-precedent',
      ),
    ).toThrow(/missing precedent-first rule in Landscape Check/);

    // Control 7: dropping external research retention in CEO Landscape Check fails
    expect(() =>
      validateCeoLandscapeContract(
        ceo.replace('For new product spaces, competitive strategy, unfamiliar domains, new external dependencies, or uncertain, risky, or stale-precedent choices, run read-only Aside queries', ''),
        'mutated-ceo-no-external',
      ),
    ).toThrow(/missing external research retention in Landscape Check/);
  });

  test('scope guard: plan-eng-review SKILL.md skeleton stays untouched and within Core-10 body budget', () => {
    const engSkill = read('plan-eng-review/SKILL.md');
    expect(Buffer.byteLength(engSkill, 'utf8')).toBeLessThanOrEqual(10_500);
    const engTmpl = read('plan-eng-review/SKILL.md.tmpl');
    expect(Buffer.byteLength(engTmpl, 'utf8')).toBeLessThanOrEqual(8_000);
  });
});
