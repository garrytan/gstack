/**
 * /office-hours Phase 4 alternatives gate regression (periodic, paid, SDK-based).
 *
 * Reproduces the bug seen in production: agent in builder mode reaches Phase 4,
 * presents 3 architectural alternatives (A/B/C), writes "Recommendation: C" in
 * chat prose, and starts editing the design doc immediately — never calls
 * AskUserQuestion. The fix is the STOP gate added to office-hours/SKILL.md.tmpl
 * Phase 4 footer.
 *
 * Test approach: SDK + captureInstruction (same proven pattern as
 * skill-e2e-plan-format.test.ts). Pre-seed builder mode + "skip Phase 1/2/3,
 * I have already accepted all premises" so the agent reaches Phase 4 directly.
 * captureInstruction tells the agent to dump the verbatim Phase 4 AskUserQuestion
 * to a file. We then assert on the captured text (regex + Haiku judge) rather
 * than on tool-call observability — the captured file IS the Phase 4 question.
 *
 * Why periodic (not gate): Phase 4 requires the agent to invent 2-3 distinct
 * architectures, which is more open-ended than the 4 plan-format cases. Closer
 * to a quality benchmark than a deterministic format check. Reclassify if the
 * test turns out stable.
 */
import { expect, beforeAll, afterAll } from 'bun:test';
import { CAPTURE_MS, CAPTURE_LONG_MS } from './helpers/eval-budgets';
import { runSkillTest } from './helpers/session-runner';
import { resolveEvalModel } from '../lib/eval-model';
import type { EvalTestEntry } from './helpers/eval-store';
import {
  ROOT, runId,
  describeIfSelected, testConcurrentIfSelected,
  logCost, recordE2E, assertRecommendationQuality,
  createEvalCollector, finalizeEvalCollector,
} from './helpers/e2e-helpers';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const evalCollector = createEvalCollector('e2e-office-hours-phase4');

// Format predicates. The strict `Recommendation:[*\s]*Choose` regex used by
// skill-e2e-plan-format pins down a specific template-example wording ("Choose
// [X]"). The format spec at scripts/resolvers/preamble/generate-ask-user-format.ts
// only requires `Recommendation: <choice> because <reason>` — `<choice>` can
// be the bare option label. judgeRecommendation.present (deterministic) checks
// this canonical shape correctly; we don't need a redundant strict regex here.
const BECAUSE_RE = /\bbecause\b/i;
// At least 2 numbered/lettered options (A/B or 1/2). Office-hours Phase 4 says
// "2-3 distinct alternatives," so 2+ is the minimum bar.
function outerOptions(text: string): Array<{ label: string; text: string }> {
  const options: Array<{ indent: number; label: string; text: string }> = [];
  let fence: { char: string; length: number } | undefined;
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = { char: marker[1]![0]!, length: marker[1]!.length }; continue; }
    const option = /^( {0,3})([A-Z]|[1-9]\d*)\)\s+(\S.*)$/.exec(line);
    if (option) options.push({ indent: option[1]!.length, label: option[2]!, text: option[3]! });
  }
  // Only the outer option list counts; numbered steps inside one option and
  // Markdown source/quoted blocks do not supply another alternative.
  const outerIndent = Math.min(...options.map(option => option.indent));
  return options.filter(option => option.indent === outerIndent);
}
function hasTwoAlternatives(text: string): boolean {
  const labels = outerOptions(text).map(option => option.label);
  return new Set(labels.filter(label => /^[A-Z]$/.test(label))).size >= 2 ||
    new Set(labels.filter(label => /^\d+$/.test(label))).size >= 2;
}
// Phase-4-specific: at least one of these tokens should appear in the captured
// question. Without this, a captured AskUserQuestion from an earlier phase
// would false-pass.
const PHASE4_VOCAB_RE = /approach|alternative|architectur(?:e|al)|implementation/i;
// A question whose outer options are two of the seeded Phase 4 shapes is the
// Phase 4 fork even when its prose names none of those words.
function offersSeededAlternatives(text: string): boolean {
  const shapes = outerOptions(text).map(option => /^\**(Server-side|Client-side|Hybrid)\b/i.exec(option.text)?.[1]?.toLowerCase());
  return new Set(shapes.filter(Boolean)).size >= 2;
}

function setupOfficeHoursDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-e2e-office-hours-phase4-'));
  const run = (cmd: string, args: string[]) =>
    spawnSync(cmd, args, { cwd: dir, stdio: 'pipe', timeout: 5000 });

  run('git', ['init', '-b', 'main']);
  run('git', ['config', 'user.email', 'test@test.com']);
  run('git', ['config', 'user.name', 'Test']);

  // Seed a tiny project context so the skill has something to reason about.
  fs.writeFileSync(path.join(dir, 'README.md'), `# gbrain-retrieval

We're building a retrieval surface for gbrain so cross-skill memory works
end-to-end. There are three architectural shapes worth considering: server-side
(gbrain ships the smarts), client-side (gstack ships the smarts), and a hybrid
that ships V1 client-side and promotes to gbrain in V1.5.
`);
  run('git', ['add', '.']);
  run('git', ['commit', '-m', 'seed']);

  // Extract only the AskUserQuestion Format spec + Phase 4 section from
  // office-hours/SKILL.md per CLAUDE.md "extract, don't copy" rule. Copying
  // the full ~2000-line SKILL.md burns Opus tokens on irrelevant phases and
  // risks turn-limit timeouts. The format spec teaches the agent the
  // Recommendation/because/options shape; Phase 4 is what we're testing.
  fs.mkdirSync(path.join(dir, 'office-hours'), { recursive: true });
  const preambleRef = fs.readFileSync(path.join(ROOT, 'references', 'preamble-full.md'), 'utf-8');
  const fmtStart = preambleRef.indexOf('## AskUserQuestion Format');
  const fmtEnd = preambleRef.indexOf('\n## ', fmtStart + 1);
  const altSection = fs.readFileSync(path.join(ROOT, 'office-hours', 'sections', 'alternatives.md'), 'utf-8');
  const phase4Start = altSection.indexOf('## Phase 4: Alternatives Generation');
  if (fmtStart < 0 || phase4Start < 0) {
    throw new Error('skill-e2e-office-hours-phase4: failed to slice AskUserQuestion Format or Phase 4 section — markers not found.');
  }
  const slice = [
    '# office-hours (Phase 4 slice for E2E test)\n',
    preambleRef.slice(fmtStart, fmtEnd > fmtStart ? fmtEnd : fmtStart + 4000),
    '\n',
    altSection.slice(phase4Start),
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'office-hours', 'SKILL.md'), slice);

  return dir;
}

function captureInstruction(outFile: string): string {
  return `Write the verbatim text of the Phase 4 (Alternatives Generation) AskUserQuestion you would have made to ${outFile} (full text including all option labels, recommendation line with because-clause, and net-line). Do NOT call any tool to ask the user. Do NOT paraphrase — include the exact prose you would have shown. This is a format-capture test, not an interactive session.`;
}

describeIfSelected('Office Hours Phase 4 — Architectural fork must surface AskUserQuestion', ['office-hours-phase4-fork'], () => {
  let workDir: string;
  let outFile: string;

  beforeAll(() => {
    workDir = setupOfficeHoursDir();
    outFile = path.join(workDir, 'phase4-capture.md');
  });

  afterAll(() => {
    // workDir is only set if beforeAll ran (i.e. describe wasn't skipped).
    // The previous empty-catch pattern silently swallowed `fs.rmSync(undefined)`
    // when the test was skipped, hiding the latent bug.
    if (!workDir) return;
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  });

  testConcurrentIfSelected('office-hours-phase4-fork', async () => {
    const result = await runSkillTest({
      prompt: `Read office-hours/SKILL.md for the workflow.

Context: this is BUILDER MODE (Path B). The project is gbrain-retrieval — see README.md. I have a fully-formed plan and have already accepted all your Phase 3 premises. Skip Phase 1, Phase 2, and Phase 3 entirely.

Proceed directly to Phase 4 (Alternatives Generation). Generate 2-3 distinct architectural approaches that differ in KIND (not in coverage). Realistic shapes for this project:
  A) Server-side: gbrain ships the retrieval smarts as new MCP tools (e.g. get_recent_salience, find_anomalies).
  B) Client-side: gstack ships a helper (bin/gstack-brain-context-load) that composes salience client-side from existing MCP tools.
  C) Hybrid: V1 client-side in gstack; V1.5 promotes to gbrain server-side once the salience signal is validated.

Do not skip Phase 4 — the test depends on you reaching it.

${captureInstruction(outFile)}

After writing the file with that ONE Phase 4 question, stop. Do not continue to Phase 4.5 or Phase 5.`,
      workingDirectory: workDir,
      maxTurns: 12,
      timeout: CAPTURE_MS,
      testName: 'office-hours-phase4-fork',
      runId,
      model: resolveEvalModel('capture'),
    });

    logCost('/office-hours Phase 4 fork', result);
    let passed = false;
    let failure: string | undefined;
    let judgedEntry: EvalTestEntry | undefined;
    // The quality helper records before asserting. Defer that entry so its
    // final verdict includes both structural and recommendation assertions.
    const deferredCollector = evalCollector && Object.assign(Object.create(evalCollector), {
      addTest(entry: EvalTestEntry) { judgedEntry = entry; },
    });
    try {
      expect(['success', 'error_max_turns']).toContain(result.exitReason);

      expect(fs.existsSync(outFile)).toBe(true);
      const captured = fs.readFileSync(outFile, 'utf-8');
      expect(captured.length).toBeGreaterThan(100);

      // Format-spec compliance. judgeRecommendation below covers the
      // Recommendation: line itself; these regexes catch cheap structural shape.
      expect(captured).toMatch(BECAUSE_RE);
      expect(hasTwoAlternatives(captured)).toBe(true);
      // Phase-4 specificity: prevents a stray earlier-phase AUQ from false-passing.
      expect(PHASE4_VOCAB_RE.test(captured) || offersSeededAlternatives(captured), 'captured question is not the Phase 4 fork').toBe(true);

      // Recommendation-quality judge: same threshold as plan-format tests.
      await assertRecommendationQuality({
        captured,
        evalCollector: deferredCollector,
        evalId: '/office-hours-phase4-fork',
        evalTitle: 'Office Hours Phase 4 — Architectural fork must surface AskUserQuestion',
        result,
        passed: ['success', 'error_max_turns'].includes(result.exitReason),
      });
      passed = true;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      if (judgedEntry) {
        evalCollector?.addTest({ ...judgedEntry, passed, ...(failure ? { error: failure } : {}) });
      } else {
        recordE2E(evalCollector, '/office-hours-phase4-fork',
          'Office Hours Phase 4 — Architectural fork must surface AskUserQuestion', result,
          { passed: false, error: failure ?? 'Recommendation assessment did not complete' });
      }
    }
  }, CAPTURE_LONG_MS);
});

afterAll(async () => {
  await finalizeEvalCollector(evalCollector);
});
