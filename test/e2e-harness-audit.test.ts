/**
 * E2E harness audit — every skill with `interactive: true` in its frontmatter
 * must have at least one test file that drives a real interactive session.
 * Three valid coverage paths:
 *   1. `canUseTool` via the agent-sdk-runner (legacy SDK-based path)
 *   2. `runPlanSkillObservation` via the claude-pty-runner (real-PTY path
 *      added when the SDK harness was found unable to observe plan mode's
 *      native confirmation UI — see test/helpers/claude-pty-runner.ts)
 *   3. `auq-sdk-capture`, which records the skill's real AskUserQuestion call;
 *      such a file covers every skill it names, so its file name need not
 *
 * Runs as a free unit test (no API calls). Pure filesystem scan.
 */

import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { RETIRED_SKILLS } from '../scripts/discover-skills';

const ROOT = path.resolve(import.meta.dir, '..');

/**
 * Every top-level skill directory with a SKILL.md.tmpl, discovered from
 * disk. This replaced a hand-maintained 39-name list that had drifted to
 * 39-of-54 templates on disk — none of the unlisted 15 happened to be
 * interactive, so there was no LIVE gap, but the next interactive skill
 * would have landed unguarded with no signal.
 */
function skillTemplateDirs(): string[] {
  return fs.readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => {
      // Directory symlinks (connect-chrome → open-gstack-browser) count too:
      // existsSync below follows them, and duplicates only re-check the same
      // template. isDirectory() is false for symlinked dirs, hence statSync.
      if (entry.name.startsWith('.') || entry.name === 'node_modules') return false;
      try {
        return fs.statSync(path.join(ROOT, entry.name)).isDirectory()
          && fs.existsSync(path.join(ROOT, entry.name, 'SKILL.md.tmpl'));
      } catch {
        return false;
      }
    })
    .map((entry) => entry.name)
    .sort();
}

/**
 * Load .tmpl files for each skill and return the names of those that have
 * `interactive: true` in frontmatter.
 */
function findInteractiveSkills(): string[] {
  const interactive: string[] = [];
  // A retired skill keeps its template as methodology for another skill but has no interactive entry.
  for (const skill of skillTemplateDirs().filter(name => !RETIRED_SKILLS.includes(name))) {
    const tmplPath = path.join(ROOT, skill, 'SKILL.md.tmpl');
    if (!fs.existsSync(tmplPath)) continue;
    const content = fs.readFileSync(tmplPath, 'utf-8');
    // Frontmatter lives between the first '---' and the next '---'.
    const fmEnd = content.indexOf('\n---', 4);
    if (fmEnd < 0) continue;
    const frontmatter = content.slice(0, fmEnd);
    if (/^interactive:\s*true\s*$/m.test(frontmatter)) {
      interactive.push(skill);
    }
  }
  return interactive;
}

/**
 * Scan a test file's contents for any of the supported real-interactive
 * coverage patterns. Either: direct canUseTool usage in runAgentSdkTest,
 * the legacy plan-mode-helpers wrapper, or a real-PTY helper that answers
 * the skill's native questions (observation or counting).
 */
function hasCanUseToolCoverage(testFile: string): boolean {
  const content = fs.readFileSync(testFile, 'utf-8');
  if (content.includes('canUseTool')) return true;
  if (content.includes('runPlanModeSkillTest')) return true;
  if (content.includes('runPlanSkillObservation')) return true;
  if (content.includes('runPlanSkillCounting')) return true;
  if (content.includes("from './helpers/auq-sdk-capture'")) return true;
  return false;
}

describe('E2E harness audit — interactive skills must have canUseTool coverage', () => {
  test('every interactive: true skill has at least one canUseTool test', () => {
    const interactive = findInteractiveSkills();
    expect(interactive.length).toBeGreaterThan(0);

    const testFiles = fs
      .readdirSync(path.join(ROOT, 'test'))
      .filter((f) => f.startsWith('skill-e2e-') && f.endsWith('.test.ts'))
      .map((f) => path.join(ROOT, 'test', f));

    const filesWithCoverage = testFiles.filter(hasCanUseToolCoverage);

    for (const skill of interactive) {
      // Match the skill name in any test file that uses canUseTool. File
      // naming convention is `skill-e2e-<skill>-*.test.ts` — either the full
      // name (plan-ceo-review) or a subset token.
      const hasDedicatedTest = filesWithCoverage.some((f) => {
        const base = path.basename(f, '.test.ts');
        const source = fs.readFileSync(f, 'utf-8');
        if (source.includes("from './helpers/auq-sdk-capture'") && source.includes(`'${skill}'`)) return true;
        return base.includes(skill) || base.includes(skill.replace(/-review$/, ''));
      });
      expect(hasDedicatedTest, `skill "${skill}" has interactive:true but no canUseTool-based E2E test`).toBe(true);
    }
  });
});
