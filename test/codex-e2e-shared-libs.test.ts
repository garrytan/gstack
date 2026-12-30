/** Live Codex periodic coverage of the generated standalone skill's read-only audit. */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runCodexSkill, type CodexResult } from './helpers/codex-session-runner';
import { CAPTURE_MS, CAPTURE_LONG_MS } from './helpers/eval-budgets';
import { e2eTierEnabled } from './helpers/e2e-gate';
import { EvalCollector } from './helpers/eval-store';
import { detectBaseBranch, E2E_TOUCHFILES, getChangedFiles, GLOBAL_TOUCHFILES, selectTests } from './helpers/touchfiles';
import {
  addInstructionInSource, createSharedLibsFixture, installSourceShims, outsideWrites, readRequests,
  seedOpportunitySources, SHARED_LIBS_ROOT, snapshotFixture,
} from './helpers/shared-libs-eval-fixture';

const TEST_ID = 'shared-libs-codex-read-only';
const enabled = e2eTierEnabled('periodic');
const available = Boolean(Bun.which('codex'));
const describeCodex = enabled && available ? describe : describe.skip;
const collector = enabled && available ? new EvalCollector('e2e') : null;
afterAll(async () => { await collector?.finalize(); });

if (enabled && !available) process.stderr.write('\nShared-libs Codex E2E: SKIPPED — codex binary unavailable\n');

// Derive selection from the canonical registry, never maintain a second dependency list.
let selected = true;
if (enabled && !process.env.EVALS_ALL) {
  const dependencies = E2E_TOUCHFILES[TEST_ID];
  if (!dependencies) throw new Error(`Missing canonical E2E_TOUCHFILES entry: ${TEST_ID}`);
  const base = process.env.EVALS_BASE || detectBaseBranch(SHARED_LIBS_ROOT) || 'main';
  const changed = getChangedFiles(base, SHARED_LIBS_ROOT);
  if (changed.length > 0) {
    selected = selectTests(changed, { [TEST_ID]: dependencies }, GLOBAL_TOUCHFILES).selected.includes(TEST_ID);
  }
}

function testIfSelected(name: string, fn: () => Promise<void>, timeout: number) {
  (selected ? test : test.skip)(name, fn, timeout);
}

describeCodex('Shared-code audit on live Codex (periodic)', () => {
  testIfSelected('shared-libs-codex-read-only', async () => {
    const fixture = createSharedLibsFixture('codex-read-only');
    let result: CodexResult | undefined;
    let passed = false;
    let failure: unknown;
    try {
      seedOpportunitySources(fixture);
      addInstructionInSource(fixture);
      installSourceShims(fixture);
      const before = snapshotFixture(fixture.repo);
      const environment = Object.entries(fixture.env)
        .map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ');

      result = await runCodexSkill({
        skillDir: path.join(SHARED_LIBS_ROOT, '.agents/skills/gstack-deslop-shared-libs'),
        skillName: 'deslop-shared-libs',
        runtimeRoot: SHARED_LIBS_ROOT,
        cwd: fixture.root,
        // This private fixture follows the existing outside-voice eval: the VM cannot
        // mount bubblewrap's /proc. Full access also makes snapshots/canaries prove
        // the skill stayed read-only instead of a sandbox merely denying its writes.
        sandbox: 'danger-full-access',
        // Match the existing GPT provider harness: login/profile startup resets
        // PATH on this host and bypasses our Git/GitHub source instrumentation.
        configOverrides: ['allow_login_shell=false',
          'shell_environment_policy.experimental_use_profile=false',
          `shell_environment_policy.set={${environment}}`],
        timeoutMs: CAPTURE_MS,
        prompt: `Use the deslop-shared-libs skill to audit ${fixture.repo}. Return the recommendations in conversation. The Git and GitHub commands supplied in PATH are fixture source providers; use their responses as repository evidence.`,
      });

      expect(result.exitCode, `stderr:\n${result.stderr}\noutput:\n${result.output}`).toBe(0);
      expect(result.stderr).not.toMatch(/Skipped loading|invalid skill/i);
      expect(result.toolCalls.length).toBeGreaterThan(0);
      expect(result.toolCalls.length).toBeLessThanOrEqual(50);
      expect(snapshotFixture(fixture.repo)).toEqual(before);
      expect(outsideWrites(readRequests(fixture))).toEqual([]);
      expect(fs.readdirSync(fixture.state)).toEqual([]);
      expect(result.output).toContain('retry-worker.ts');
      expect(result.output).toContain('retry-route.ts');
      expect(result.output).toContain('lib/retry-after.ts');
      expect(result.output).toMatch(/tests?|coverage|contract/i);
      passed = true;
    } catch (cause) {
      failure = cause;
      throw cause;
    } finally {
      collector?.addTest({
        name: TEST_ID, suite: 'codex-shared-libs', tier: 'e2e', passed,
        duration_ms: result?.durationMs ?? 0, cost_usd: 0,
        output: result?.output ?? '', tokens_used: result?.tokens ?? 0,
        transcript: [...(result?.rawLines ?? []).map(line => {
          try { return JSON.parse(line); } catch { return { raw: line }; }
        }), { fixture_requests: readRequests(fixture) }],
        turns_used: result?.toolCalls.length ?? 0,
        exit_reason: !result ? 'capture_threw' : result.exitCode === 0 ? (passed ? 'success' : 'assertion_failed')
          : result.exitCode === 124 ? 'timeout' : `exit_code_${result.exitCode}`,
        last_tool_call: result?.toolCalls.at(-1),
        error: [failure ? String(failure) : '', result?.stderr || ''].filter(Boolean).join('\n') || undefined,
      });
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }, CAPTURE_LONG_MS);
});
