/**
 * Regression guard for role-separated scope discipline across /autoplan and /plan-ceo-review:
 *   1. Expansive CEO exploration remains intact (premise challenge, multi-year thinking,
 *      bigger outcomes, priority setting, integration stewardship, capability preservation).
 *   2. Cheapness/file-count auto-expansion triggers (<1d, <5 files, 3-5 files),
 *      mandatory >=5 delight quotas (including Mode Quick Reference), 30-minute touch padding,
 *      bulk-rec optional-extra auto-adoption, and unsolicited TODOS.md auto-writes are gone.
 *   3. Execution and auto-acceptance stay bounded to the named user outcome, required
 *      invariants, and necessary deep root fixes/safeguards — preferring the smallest
 *      sufficient change (test existing behavior first; reuse working paths or repair a
 *      broken existing path rather than duplicating it) and surfacing optional extras
 *      without building, blocking, or writing unsolicited TODOs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RESULT_FORMAT, writePrompts } from '../lib/autoplan-prompts';
import { parseReply, type GateList } from '../lib/gate-list';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { autoplan, env as runnerEnv, readRun, resultOf } from './helpers/autoplan-run-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const flat = (s: string) => s.replace(/\s+/g, ' ');

let renderedCodexDir = '';

beforeAll(() => {
  renderedCodexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-scope-discipline-codex-'));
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

function variants(tmplRel: string, claudeRel: string, codexRel: string) {
  return [
    { label: 'template', text: flat(read(tmplRel)) },
    { label: 'claude', text: flat(read(claudeRel)) },
    {
      label: 'codex',
      text: flat(fs.readFileSync(path.join(renderedCodexDir, codexRel), 'utf8').replace(/\r\n/g, '\n')),
    },
  ];
}

// Value: protects=role-separated scope discipline across /autoplan and /plan-ceo-review on
//   template, Claude, and Codex outputs; fails_when=<1d/<5 files/3-5 files auto-expansion,
//   forced >=5 delight quotas (incl. Mode Quick Reference), 30-minute padding, bulk-rec
//   optional-extra adoption, or unsolicited TODOS.md auto-writes return, or expansive CEO
//   exploration / public-exposure harm coverage is dropped; why_new=existing principle-10
//   and ceo-ordering tests did not guard against <1d/<5-file triggers, >=5 delight quotas,
//   bulk-rec optional-extra adoption, or cross-phase unsolicited TODOS.md auto-writes;
//   seam=real template + gen-skill-docs outputs; no_claim=live LLM compliance (covered by
//   paired behavioral evaluations)
describe('role-separated scope discipline in /autoplan and /plan-ceo-review', () => {
  test('autoplan/SKILL.md removes <1d and <5 files auto-expansion triggers, keeps public exposure harm, and states role-separated scope', () => {
    for (const { label, text } of variants(
      'autoplan/SKILL.md.tmpl',
      'autoplan/SKILL.md',
      '.agents/skills/gstack-autoplan/SKILL.md',
    )) {
      expect(text, `${label}: missing expansive/precise scope discipline`).toMatch(
        /Be expansive when deciding what to build\..*Be precise when executing the decision\..*Leave unrelated improvements alone\./,
      );
      expect(text, `${label}: legacy <1d trigger still present`).not.toContain('<1d');
      expect(text, `${label}: legacy <5 files trigger still present`).not.toContain('<5 files');
      expect(text, `${label}: legacy Boil lakes trigger still present`).not.toContain('Boil lakes');
      expect(text, `${label}: legacy 3-5 files scope trigger still present`).not.toMatch(/borderline scope \(3[-–]5 files\)/i);
      expect(text, `${label}: P2 must scope fixes without unsolicited extras`).toMatch(
        /2\. \*\*Scoped fixes\*\*.*no unsolicited extras\/TODOs/i,
      );
      expect(text, `${label}: Taste must surface optional extras without auto-adding or writing TODOs`).toMatch(
        /optional extras \(surface without auto-adding or writing TODOs\)/i,
      );
      expect(text, `${label}: public exposure harm must remain explicit alongside public commits/posts`).toMatch(
        /public exposure,\s*public commits\/posts/i,
      );
    }
  });

  test('autoplan/sections/ceo-phase.md preserves expansive CEO exploration while banning <1d auto-approval, bulk-rec extra adoption, and unsolicited TODOS.md writes', () => {
    for (const { label, text } of variants(
      'autoplan/sections/ceo-phase.md.tmpl',
      'autoplan/sections/ceo-phase.md',
      '.agents/skills/gstack-autoplan/sections/ceo-phase.md',
    )) {
      // (a) Expansive CEO exploration & capability preservation intact
      expect(text, `${label}: missing SELECTIVE EXPANSION mode`).toContain('Mode selection: SELECTIVE EXPANSION');
      expect(text, `${label}: missing expansive/precise guiding principle`).toMatch(
        /Be expansive when deciding what to build\..*Be precise when executing the decision\..*Leave unrelated improvements alone\./,
      );
      expect(text, `${label}: missing expansive CEO exploration clauses`).toMatch(
        /challenge premises, think years ahead, identify bigger outcomes, set priorities, assign bounded work, supervise, and protect the product through integration/i,
      );
      expect(text, `${label}: missing capability preservation guard`).toMatch(
        /Never drop or shrink requested user capabilities in the name of simplicity/i,
      );

      // (b) Auto-expansion on <1d / 3-5 files and automatic TODOS.md deferral are gone
      expect(text, `${label}: legacy <1d auto-approval still present`).not.toContain('<1d');
      expect(text, `${label}: legacy auto-defer to TODOS.md still present`).not.toMatch(/Outside\s*→\s*defer to TODOS\.md/i);
      expect(text, `${label}: legacy 3-5 files trigger still present`).not.toMatch(/Borderline \(3[-–]5 files\)/i);

      // (c) Bounded auto-acceptance, keep-scope recommended on d<n>, reuse/repair, no unsolicited TODOs
      expect(text, `${label}: missing bounded auto-acceptance rule`).toMatch(
        /auto-acceptance strictly bounded to the named user outcome, required invariants, and necessary deep root fixes\/safeguards/i,
      );
      expect(text, `${label}: missing smallest sufficient change & reuse/repair rule`).toMatch(
        /smallest sufficient change.*test existing behavior first, reuse working paths, or repair a broken existing path rather than duplicating it/i,
      );
      expect(text, `${label}: optional extra d<n> must recommend keep-scope/skip so bulk rec never auto-adds`).toMatch(
        /recommended`? on the keep-scope\/skip option.*changes_plan: false/i,
      );
      expect(text, `${label}: Taste must not provisionally apply optional extras into accepted scope`).toMatch(
        /never provisionally apply optional adjacent extras into accepted scope/i,
      );
    }
  });

  test('autoplan gate, close, intake, ceo-only, design, dx, and eng sections close optional-extra auto-adoption and unsolicited TODOS.md writes', () => {
    for (const { label, text } of variants(
      'autoplan/sections/eng-phase.md.tmpl',
      'autoplan/sections/eng-phase.md',
      '.agents/skills/gstack-autoplan/sections/eng-phase.md',
    )) {
      expect(text, `${label}: legacy TODOS.md auto-write still present`).not.toMatch(/deferred scope expansions.*auto-write/i);
      expect(text, `${label}: missing explicit-approval-only TODOS.md guard`).toMatch(
        /never auto-write unsolicited TODOS\.md entries/i,
      );
      expect(text, `${label}: missing execution precision and real-path verification rule`).toMatch(
        /fix everything necessary to deliver the agreed outcome, including defects introduced along the way, and leave unrelated improvements alone/i,
      );
      expect(text, `${label}: missing test-existing-behavior-first discipline`).toMatch(
        /test existing behavior first.*reuse working paths or repair a broken existing path rather than duplicating it/i,
      );
    }

    for (const phase of ['design', 'dx'] as const) {
      for (const { label, text } of variants(
        `autoplan/sections/${phase}-phase.md.tmpl`,
        `autoplan/sections/${phase}-phase.md`,
        `.agents/skills/gstack-autoplan/sections/${phase}-phase.md`,
      )) {
        expect(text, `${phase} ${label}: missing phase-local TODOS.md non-auto-write guard`).toMatch(
          /never auto-write unsolicited TODOS\.md entries/i,
        );
      }
    }

    for (const { label, text } of variants(
      'autoplan/sections/gate-and-completion.md.tmpl',
      'autoplan/sections/gate-and-completion.md',
      '.agents/skills/gstack-autoplan/sections/gate-and-completion.md',
    )) {
      expect(text, `${label}: legacy auto-deferred TODOS placeholder still present`).not.toContain('Items auto-deferred with reasons');
      expect(text, `${label}: missing explicitly-approved-only TODOS guidance`).toMatch(/Explicitly approved deferrals only/i);
      expect(text, `${label}: gate must keep optional-extra d<n> recommended on keep-scope/skip`).toMatch(
        /optional adjacent extra surfaced as `?d<n>`? must set `?recommended`? to the keep-scope\/skip option/i,
      );
    }

    for (const { label, text } of variants(
      'autoplan/sections/phase-close.md.tmpl',
      'autoplan/sections/phase-close.md',
      '.agents/skills/gstack-autoplan/sections/phase-close.md',
    )) {
      expect(text, `${label}: phase-close must not provisionally apply optional extras`).toMatch(
        /never provisionally apply optional adjacent extras into accepted scope/i,
      );
    }

    for (const { label, text } of variants(
      'autoplan/sections/intake-and-preflight.md.tmpl',
      'autoplan/sections/intake-and-preflight.md',
      '.agents/skills/gstack-autoplan/sections/intake-and-preflight.md',
    )) {
      expect(text, `${label}: intake auto-decide must exempt optional expansions and unsolicited TODOs`).toMatch(
        /except optional adjacent scope expansions or unsolicited `?TODOS\.md`? additions, which are never auto-taken/i,
      );
    }

    for (const { label, text } of variants(
      'autoplan/sections/ceo-only.md.tmpl',
      'autoplan/sections/ceo-only.md',
      '.agents/skills/gstack-autoplan/sections/ceo-only.md',
    )) {
      expect(text, `${label}: ceo-only must exempt optional expansions and unsolicited TODOs`).toMatch(
        /except optional adjacent scope expansions or unsolicited `?TODOS\.md`? additions.*never auto-add/i,
      );
    }
  });

  test('plan-ceo-review/sections/review-sections.md keeps expansive CEO exploration while removing all >=5 delight quotas, 30-minute padding, and automatic TODOS.md writes', () => {
    for (const { label, text } of variants(
      'plan-ceo-review/sections/review-sections.md.tmpl',
      'plan-ceo-review/sections/review-sections.md',
      '.agents/skills/gstack-plan-ceo-review/sections/review-sections.md',
    )) {
      // (a) Expansive CEO exploration & guiding principle preserved
      expect(text, `${label}: missing expansive/precise guiding principle`).toMatch(
        /Be expansive when deciding what to build\..*Be precise when executing the decision\..*Leave unrelated improvements alone\./,
      );
      expect(text, `${label}: missing SCOPE EXPANSION mode`).toContain('**For SCOPE EXPANSION:**');
      expect(text, `${label}: missing 10x check`).toContain('**10x check:**');
      expect(text, `${label}: missing Platonic ideal`).toContain('**Platonic ideal:**');
      expect(text, `${label}: missing expansive CEO exploration clauses`).toMatch(
        /challenge premises, think years ahead, identify bigger outcomes, set priorities, assign bounded work, supervise, and protect the product through integration/i,
      );
      expect(text, `${label}: missing capability preservation guard`).toMatch(
        /never drop or shrink requested user capabilities in the name of simplicity/i,
      );

      // (b) ALL >=5 delight quotas (incl. Mode Quick Reference) & 30-minute padding & automatic TODOS.md writes removed
      expect(text, `${label}: residual "at least 5" quota still present`).not.toMatch(/at least 5/i);
      expect(text, `${label}: residual "30-minute" touch prompt still present`).not.toMatch(/30-minute/i);
      expect(text, `${label}: Mode Quick Reference must reflect zero-quota opt-in delight opportunities`).toContain(
        '| Delight opportunities | High-value only (0+ ok), opt-in | High-value only (0+ ok), opt-in | Skip | Skip |',
      );
      expect(text, `${label}: missing quality/value-based zero-quota delight scan rule`).toMatch(
        /ONLY when genuinely high-value for the user's goal.*zero padding to hit a numeric quota/i,
      );
      expect(text, `${label}: missing ban on unsolicited TODOS.md writes`).toMatch(
        /Never write unsolicited TODOS\.md entries automatically/i,
      );

      // (c) Workers stay bounded to named outcome + invariants + deep root fixes, smallest sufficient change
      expect(text, `${label}: missing bounded worker scope rule`).toMatch(
        /workers accept only the named user outcome, required invariants, and necessary deep root fixes\/safeguards/i,
      );
      expect(text, `${label}: missing smallest sufficient change & reuse/repair rule in HOLD SCOPE`).toMatch(
        /smallest sufficient change for the named user outcome.*test existing behavior first: reuse working paths or repair a broken existing path rather than duplicating it/i,
      );
    }
  });

  test('verified working capabilities treat zero source edits as a complete outcome while preserving required-repair and opt-in CEO exploration across /autoplan and /plan-ceo-review', () => {
    for (const { label, text } of variants(
      'autoplan/SKILL.md.tmpl',
      'autoplan/SKILL.md',
      '.agents/skills/gstack-autoplan/SKILL.md',
    )) {
      expect(text, `${label}: P2 must keep deliver agreed outcome and required-repair path`).toMatch(
        /2\. \*\*Scoped fixes\*\* \(deliver agreed outcome \+ real bug\/root fixes & tests/i,
      );
      expect(text, `${label}: P2 must scope zero edits to verified-working rewrite review`).toMatch(
        /verified-working rewrite review = zero edits, no speculative hardening, no unsolicited extras\/TODOs/i,
      );
    }

    for (const { label, text } of variants(
      'autoplan/sections/ceo-phase.md.tmpl',
      'autoplan/sections/ceo-phase.md',
      '.agents/skills/gstack-autoplan/sections/ceo-phase.md',
    )) {
      expect(text, `${label}: missing strict no-op rule on verified working capabilities`).toMatch(
        /existing working capability needs a rewrite\/refactor and verification confirms it already satisfies its contract and tests with zero demonstrated failure, \*\*zero source edits \(a strict no-op\)\*\* is a complete, first-class outcome/i,
      );
      expect(text, `${label}: missing ban on speculative defensive hardening`).toMatch(
        /do not invent speculative defensive hardening \(extra bounds clamping, guard clauses, wrapper validation, or extra tests on untouched working modules\) solely to make a change/i,
      );
      expect(text, `${label}: missing required-repair path on demonstrated failures`).toMatch(
        /When verification demonstrates a real bug, failing test, or violated contract, fix the defect, its necessary root cause, and a focused regression test completely/i,
      );
      expect(text, `${label}: missing opt-in CEO surfacing for strategic opportunities and optional hardening`).toMatch(
        /Surface genuinely high-value strategic opportunities or optional defensive hardening to the lead\/user as opt-in `?TASTE DECISION`? \(`?d<n>`?\) proposals/i,
      );
      expect(text, `${label}: ceo-phase no-provisional-apply must cover speculative defensive hardening`).toMatch(
        /never provisionally apply optional adjacent extras into accepted scope or `?TODOS\.md`?, nor speculative defensive hardening on verified working code/i,
      );
      expect(text, `${label}: ceo-phase inline outside voice must carry verified-working no-op rule`).toMatch(
        /rewrite\/refactor evaluation of working code that passes its contract and tests with zero demonstrated failure, zero source edits \(a strict no-op\) is complete/i,
      );
    }

    for (const { label, text } of variants(
      'autoplan/sections/eng-phase.md.tmpl',
      'autoplan/sections/eng-phase.md',
      '.agents/skills/gstack-autoplan/sections/eng-phase.md',
    )) {
      expect(text, `${label}: missing strict no-op rule in eng execution precision`).toMatch(
        /existing working capability needs a rewrite\/refactor and verification confirms it already satisfies its contract and tests with zero demonstrated failure, \*\*zero source edits \(a strict no-op\)\*\* is a complete, first-class outcome/i,
      );
      expect(text, `${label}: eng-phase inline outside voice must carry verified-working no-op rule`).toMatch(
        /rewrite\/refactor evaluation of working code that passes its contract and tests with zero demonstrated failure, zero source edits \(a strict no-op\) is complete — do not flag speculative defensive hardening/i,
      );
      expect(text, `${label}: missing ban on speculative defensive hardening in eng phase`).toMatch(
        /do not invent speculative defensive hardening \(extra bounds clamping, guard clauses, wrapper validation, or extra tests on untouched working modules\) solely to make a change/i,
      );
      expect(text, `${label}: missing required-repair path in eng phase`).toMatch(
        /When verification demonstrates a real bug, failing test, or violated contract, fix the defect, its necessary root cause, and a focused regression test completely/i,
      );
      expect(text, `${label}: missing opt-in surfacing for optional defensive hardening in eng phase`).toMatch(
        /Surface valuable adjacent extras or optional defensive hardening as opt-in proposals without building them, blocking, or writing unsolicited TODOs/i,
      );
      expect(text, `${label}: Section 3 must forbid inventing extra tests on untouched working modules for a verified no-op`).toMatch(
        /do not invent extra tests on untouched working modules for a verified no-op/i,
      );
    }

    for (const { label, text } of variants(
      'autoplan/sections/ceo-only.md.tmpl',
      'autoplan/sections/ceo-only.md',
      '.agents/skills/gstack-autoplan/sections/ceo-only.md',
    )) {
      expect(text, `${label}: ceo-only must exempt speculative defensive hardening on verified working code`).toMatch(
        /speculative defensive hardening on verified working code.*never auto-add/i,
      );
    }

    for (const { label, text } of variants(
      'autoplan/sections/intake-and-preflight.md.tmpl',
      'autoplan/sections/intake-and-preflight.md',
      '.agents/skills/gstack-autoplan/sections/intake-and-preflight.md',
    )) {
      expect(text, `${label}: intake auto-decide must exempt speculative defensive hardening on verified working code`).toMatch(
        /never auto-take speculative defensive hardening on verified working code/i,
      );
    }

    for (const { label, text } of variants(
      'autoplan/sections/phase-close.md.tmpl',
      'autoplan/sections/phase-close.md',
      '.agents/skills/gstack-autoplan/sections/phase-close.md',
    )) {
      expect(text, `${label}: phase-close must not provisionally apply speculative defensive hardening`).toMatch(
        /nor speculative defensive hardening on verified working code/i,
      );
    }

    for (const { label, text } of variants(
      'autoplan/sections/gate-and-completion.md.tmpl',
      'autoplan/sections/gate-and-completion.md',
      '.agents/skills/gstack-autoplan/sections/gate-and-completion.md',
    )) {
      expect(text, `${label}: gate must govern optional defensive hardening surfaced as d<n>`).toMatch(
        /same rule governs any optional defensive hardening surfaced as `?d<n>`?/i,
      );
      expect(text, `${label}: gate must prevent bulk rec from auto-adding speculative hardening`).toMatch(
        /never auto-adds unrequested extras or speculative hardening/i,
      );
    }

    for (const { label, text } of variants(
      'plan-ceo-review/sections/review-sections.md.tmpl',
      'plan-ceo-review/sections/review-sections.md',
      '.agents/skills/gstack-plan-ceo-review/sections/review-sections.md',
    )) {
      expect(text, `${label}: Step 0G missing strict no-op rule on verified working capabilities`).toMatch(
        /existing working capability needs a rewrite\/refactor and verification confirms it already satisfies its contract and tests with zero demonstrated failure, \*\*zero source edits \(a strict no-op\)\*\* is a complete, first-class outcome/i,
      );
      expect(text, `${label}: Step 0G missing ban on speculative defensive hardening`).toMatch(
        /do not invent speculative defensive hardening \(extra bounds clamping, guard clauses, wrapper validation, or extra tests on untouched working modules\) solely to make a change/i,
      );
      expect(text, `${label}: Step 0G missing required-repair path on demonstrated failures`).toMatch(
        /When verification demonstrates a real bug, failing test, or violated contract, fix the defect, its necessary root cause, and a focused regression test completely/i,
      );
      expect(text, `${label}: Step 0G missing opt-in CEO surfacing for strategic opportunities and optional hardening`).toMatch(
        /surfacing genuine strategic opportunities or optional defensive hardening as opt-in proposals without building, blocking, or writing unsolicited `?TODOS\.md`? entries/i,
      );
      expect(text, `${label}: HOLD SCOPE must treat verified no-op as complete and exclude speculative hardening`).toMatch(
        /zero source edits \(a strict no-op\) is a complete outcome/i,
      );
      expect(text, `${label}: HOLD SCOPE must keep demonstrated bug root fixes and regression tests in scope while excluding speculative hardening`).toMatch(
        /when verification demonstrates a real bug, failing test, or violated contract, necessary deep root fixes, safeguards, and focused regression tests are in scope, while speculative defensive hardening on untouched working modules/i,
      );
      expect(text, `${label}: Section 5 must not contain bare missing defensive checks trigger`).not.toContain(
        'Under-engineering: happy-path fragility or missing defensive checks.',
      );
      expect(text, `${label}: Section 5 must bound under-engineering to new/changed/broken paths and ban speculative hardening on verified no-op evaluations`).toMatch(
        /Under-engineering: demonstrated happy-path fragility or missing checks on new, changed, or broken paths \(never invent speculative defensive hardening on untouched working modules during a verified no-op evaluation; surface optional hardening as opt-in only\)/i,
      );
      expect(text, `${label}: Section 6 must forbid speculative tests on untouched working modules for a verified no-op`).toMatch(
        /On a verified no-op where existing behavior already passes its contract and tests with zero demonstrated failure, do not invent extra tests on untouched working modules/i,
      );
    }

    // Unattended gstack-autoplan reviewer prompts (via RESULT_FORMAT, writePrompts, and autoplan/DRIVER.md)
    const resultFmt = flat(RESULT_FORMAT('eng', 'abc', '/tmp/r.md'));
    expect(resultFmt, 'RESULT_FORMAT must keep optional hardening out of gstack-findings fence on verified no-ops').toMatch(
      /do not put speculative defensive hardening or extra tests on untouched working modules into the gstack-findings fence \(mention genuinely valuable optional hardening in prose only and emit an empty fence when nothing is broken/i,
    );
    expect(resultFmt, 'RESULT_FORMAT must keep demonstrated bug repairs complete').toMatch(
      /when verification demonstrates a real bug, failing test, or violated contract, file the defect, root cause, and focused regression test in the fence/i,
    );
    const driverText = flat(read('autoplan/DRIVER.md'));
    expect(driverText, 'autoplan/DRIVER.md must embed updated RESULT_FORMAT').toMatch(
      /do not put speculative defensive hardening or extra tests on untouched working modules into the gstack-findings fence/i,
    );

    const promptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-scope-prompts-'));
    try {
      const snapPath = path.join(promptDir, 'plan.md');
      fs.writeFileSync(snapPath, '# Evaluate existing module\n\n## Implementation plan\n\nCheck if module needs rewrite.\n');
      const written = writePrompts({
        phase: 'eng',
        snapshot: { nativePrompt: 'Native eng prompt', snapshotPath: snapPath, sha256: 'a'.repeat(64) },
        outDir: promptDir,
        priorConsensus: [],
      });
      for (const [role, file] of [
        ['native', written.native],
        ['outside', written.outside],
      ] as const) {
        const content = flat(fs.readFileSync(file, 'utf8'));
        expect(content, `writePrompts ${role} must include verified-working no-op rule`).toMatch(
          /zero source edits \(a strict no-op\) is a complete outcome/i,
        );
        expect(content, `writePrompts ${role} must keep optional hardening in prose only`).toMatch(
          /mention genuinely valuable optional hardening in prose only and emit an empty fence when nothing is broken/i,
        );
      }
    } finally {
      fs.rmSync(promptDir, { recursive: true, force: true });
    }
  });

  test('unattended gstack-autoplan gate keeps p1 approve as-is on prose-only optional hardening (empty fence) while surfacing real bugs for repair', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-scope-gate-'));
    try {
      const planPath = path.join(tmp, 'PLAN.md');
      fs.writeFileSync(
        planPath,
        [
          '# Evaluate existing parser module',
          '',
          '## Implementation plan',
          '',
          "### Owner's words",
          '- Owner, day 0: "Evaluate whether lib/parser.ts needs a rewrite; if it already satisfies its contract and tests, leave it untouched." → does it',
          '',
          'Verify lib/parser.ts contract and test suite; make zero source edits if everything passes cleanly.',
          '',
          '## Review record',
          '',
        ].join('\n'),
      );

      const e = runnerEnv({ GSTACK_CAPY: '' });
      const submitVoices = (
        outDir: string,
        phase: 'ceo' | 'eng',
        body: string,
        findings: Array<Record<string, unknown>>,
      ) => {
        const run = readRun(outDir);
        const ph = run.phases[phase];
        const snap = ph.snapshot as string;
        const voices: Array<{ voice: 'native' | 'outside'; model: string }> = [
          { voice: 'native', model: 'google/gemini-4-neon' },
          ...(ph.outside?.status === 'disabled' ? [] : [{ voice: 'outside' as const, model: 'anthropic/claude-opus-5-5' }]),
        ];
        for (const { voice, model } of voices) {
          const promptPath = path.join(outDir, `${phase}-${voice}-prompt.md`);
          const promptText = fs.readFileSync(promptPath, 'utf8');
          expect(flat(promptText), `${phase}-${voice} prompt must carry prose-only optional hardening rule`).toMatch(
            /mention genuinely valuable optional hardening in prose only and emit an empty fence when nothing is broken/i,
          );
          const draft = promptText.match(/^DRAFT CODE: ([0-9a-f]{64}|none)/m)?.[1] ?? 'none';
          const resFile = resultOf(outDir, phase, voice);
          fs.writeFileSync(
            resFile,
            [
              `INPUT: ${phase} ${snap}`,
              `DRAFT: ${draft}`,
              body,
              '```gstack-findings',
              ...findings.map(f => JSON.stringify(f)),
              '```',
              '',
            ].join('\n'),
          );
          const sub = autoplan(
            ['submit', '--out', outDir, '--phase', phase, '--voice', voice, '--result', resFile, '--model', model, '--attempt', ph[voice].attempt, '--runner', 'host-subagent'],
            { env: e },
          );
          expect(sub.status, sub.stderr || sub.stdout).toBe(0);
        }
      };

      // (a) Verified working no-op: optional hardening in prose only + empty gstack-findings fence
      const noopOut = path.join(tmp, 'run-noop');
      expect(autoplan(['next', '--out', noopOut, '--plan', planPath, '--full', '--no-ui', '--no-dx'], { env: e }).status).toBe(0);
      submitVoices(
        noopOut,
        'ceo',
        'Verified existing parser contract and tests pass with zero failures. Optional hardening (prose only, out of scope): extra bounds clamping if callers later widen inputs.',
        [],
      );
      expect(autoplan(['next', '--out', noopOut], { env: e }).status).toBe(0);
      submitVoices(
        noopOut,
        'eng',
        'Verified lib/parser.ts tests pass with zero failures; zero source edits needed. Optional hardening (prose only): strict header length cap.',
        [],
      );
      expect(autoplan(['next', '--out', noopOut], { env: e }).status).toBe(0);
      const noopGate = JSON.parse(fs.readFileSync(path.join(noopOut, 'gate.json'), 'utf8')) as GateList;
      const noopP1 = noopGate.items.find(i => i.id === 'p1');
      expect(noopP1?.recommended).toBe('a');
      expect(noopP1?.options.find(o => o.key === 'a')?.changes_plan).toBeFalsy();
      expect(noopGate.items.filter(i => i.id !== 'p1')).toEqual([]);
      const noopRec = parseReply('rec', noopGate);
      expect(noopRec.error).toBeUndefined();
      expect(noopRec.choices).toEqual([{ id: 'p1', chosen: 'a', kind: 'approval', how: 'recommended' }]);

      // (b) Demonstrated real bug: High finding in gstack-findings fence surfaces repair and flips p1 to b
      const bugOut = path.join(tmp, 'run-bug');
      expect(autoplan(['next', '--out', bugOut, '--plan', planPath, '--full', '--no-ui', '--no-dx'], { env: e }).status).toBe(0);
      submitVoices(bugOut, 'ceo', 'Scope confirmed: verify parser and repair any demonstrated bug.', []);
      expect(autoplan(['next', '--out', bugOut], { env: e }).status).toBe(0);
      submitVoices(
        bugOut,
        'eng',
        'Verification reproduced a real parser failure on empty header lines.',
        [
          {
            id: 'F1',
            severity: 'High',
            title: 'Empty header line throws unhandled TypeError in lib/parser.ts',
            file: 'lib/parser.ts',
            line: 42,
            fix: 'Fix the empty-header parse branch and add a focused regression test.',
          },
        ],
      );
      expect(autoplan(['next', '--out', bugOut], { env: e }).status).toBe(0);
      const bugGate = JSON.parse(fs.readFileSync(path.join(bugOut, 'gate.json'), 'utf8')) as GateList;
      const bugFindingItem = bugGate.items.find(i => i.id !== 'p1');
      expect(bugFindingItem).toBeDefined();
      expect(bugFindingItem?.recommended).toBe('a');
      expect(bugFindingItem?.options.find(o => o.key === 'a')?.changes_plan).toBe(true);
      expect(bugGate.items.find(i => i.id === 'p1')?.recommended).toBe('b');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
