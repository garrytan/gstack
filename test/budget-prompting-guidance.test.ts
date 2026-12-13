/**
 * Regression and scenario verification for observational spend tracking, opt-in explicit
 * spend caps, and removal of spend-only Capy prompts across Capy skill, driver, and Captain docs:
 *   1. Cost tracking is observational by default (no agent-imposed dollar/token caps,
 *      no crew-share stops, no spend-only owner pickers).
 *   2. Audit existing valid evidence (receipts, prior findings including triaged notes,
 *      CI, remaining commitments) before stopping or escalating genuine defects/runaways.
 *   3. Observe-mode /gstack-ship defaults to admission_cap=none (SUBAGENT_DEFAULT_CAP === null)
 *      and never emits BUDGET_DEFAULT_CAP: 50M or stops on omitted --token-cap.
 *   4. Explicit opt-in --token-cap still stops cleanly, blocks silent start bypass, and resumes
 *      via supported resume --token-cap without requiring --approved-by/--words bureaucracy
 *      (still recording them verbatim when supplied).
 *   5. Non-budget owner-only holds (--owner-ref, product/UX, explicit owner-set caps,
 *      external spend/purchases, credentials, eval gate budgets, destructive actions) stay intact.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { SUBAGENT_DEFAULT_CAP } from '../lib/ship-budget';
import { changeRunRecord } from '../lib/ship-run-record';
import { budgetHarness, type Harness } from './helpers/ship-budget-harness';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const flat = (rel: string) => read(rel).replace(/\s+/g, ' ');

const harnesses: Harness[] = [];
const temps: string[] = [];
afterEach(() => {
  while (harnesses.length) harnesses.pop()!.cleanup();
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('observational spend tracking and no spend-only Capy prompts', () => {
  const GUIDANCE_FILES = [
    'capy/skill/gstack/SKILL.md',
    'capy/skill/gstack/captain.md',
    'capy/skill/gstack/factory.md',
    'capy/skill/gstack/lane-card.md',
    'crew/docs/captain.md',
    'crew/docs/troubleshooting.md',
    'captain/SKILL.md',
    'captain/SKILL.md.tmpl',
    'captain/templates/brief.md',
    'captain/templates/CREW.md',
    'captain/templates/spend-ceiling.md',
    'ship/DRIVER.md',
    'ship/DRIVER.md.tmpl',
    'ship/sections/budget-handoff.md',
    'ship/sections/budget-handoff.md.tmpl',
    'docs/ship-budget.md',
    'docs/ship-policy.md',
    'docs/review-policy.md',
    'docs/unattended.md',
    'bin/gstack-skill-start',
  ] as const;

  test('removes unconditional owner-prompting and agent-imposed spend-stop clauses while keeping eval gate budgets owner-only', () => {
    for (const rel of GUIDANCE_FILES) {
      const text = flat(rel);
      expect(text, rel).not.toMatch(/Raising the cap is the owner's call/i);
      expect(text, rel).not.toMatch(/spend over a stated cap/i);
      expect(text, rel).not.toMatch(/spend over a cap/i);
      expect(text, rel).not.toMatch(/a (?:change to a )?threshold, budget(?:,| or) trial/i);
      expect(text, rel).not.toMatch(/starts no new threads until the week resets/i);
      expect(text, rel).not.toContain('BUDGET_DEFAULT_CAP: 50M');
    }
    for (const rel of [
      'capy/skill/gstack/SKILL.md',
      'capy/skill/gstack/captain.md',
      'capy/skill/gstack/lane-card.md',
      'captain/SKILL.md',
      'crew/docs/captain.md',
      'bin/gstack-skill-start',
    ]) {
      expect(flat(rel), rel).toMatch(/eval(?:\/test)? gate[- ]budget/i);
    }
    expect(flat('capy/skill/gstack/SKILL.md')).toMatch(/delta allowance/i);
    expect(flat('capy/skill/gstack/captain.md')).toMatch(/delta allowance/i);
    expect(flat('capy/skill/gstack/factory.md')).toMatch(/in that repo/i);
    expect(flat('docs/ship-budget.md')).toMatch(/without `--token-cap` keep the existing cap/i);
    expect(flat('captain/templates/spend-ceiling.md')).toMatch(/when no orchestrator exists/i);
    expect(flat('runaway-stopper/SKILL.md')).not.toMatch(/Raising a brief's `--token-cap` needs the owner's words/i);

    for (const rel of [
      'capy/skill/gstack/captain.md',
      'capy/skill/gstack/factory.md',
      'crew/docs/captain.md',
      'captain/SKILL.md',
      'docs/ship-policy.md',
    ]) {
      const text = flat(rel);
      expect(text, rel).toMatch(/one integration owner/i);
      expect(text, rel).toMatch(/overlap/i);
      expect(text, rel).toMatch(/commit\/tree\/head SHAs|commit, tree, and head SHAs/i);
      expect(text, rel).toMatch(/outcome[- ]level authority|outcome authority/i);
      expect(text, rel).toMatch(/approval wait/i);
      expect(text, rel).toMatch(/repeat defects/i);
      expect(text, rel).toMatch(/time to first usable result/i);
      expect(text, rel).toMatch(/owner interruptions/i);
    }
  });

  test('encodes observational cost tracking, evidence audit before stopping, and no owner picker for routine spend', () => {
    const core = [
      'capy/skill/gstack/SKILL.md',
      'capy/skill/gstack/captain.md',
      'crew/docs/captain.md',
      'captain/SKILL.md',
      'docs/unattended.md',
    ];
    for (const rel of core) {
      const text = flat(rel);
      expect(text, rel).toMatch(/observational/i);
      expect(text, rel).toMatch(/receipts, prior findings/i);
      expect(text, rel).toMatch(/triaged notes/i);
      expect(text, rel).toMatch(/never (?:opens? )?an owner picker/i);
    }

    for (const rel of ['capy/skill/gstack/factory.md', 'capy/skill/gstack/lane-card.md']) {
      const text = flat(rel);
      expect(text, rel).toMatch(/observational/i);
      expect(text, rel).toMatch(/audit receipts, prior findings, and CI/i);
      expect(text, rel).toMatch(/never (?:opens? )?an owner picker/i);
    }

    for (const rel of ['ship/sections/budget-handoff.md', 'docs/ship-budget.md', 'crew/docs/troubleshooting.md']) {
      const text = flat(rel);
      expect(text, rel).toMatch(/receipts, prior findings/i);
      expect(text, rel).toMatch(/never (?:open )?an owner picker/i);
      expect(text, rel).toContain('--token-cap <n|none>');
    }

    expect(flat('ship/DRIVER.md')).toMatch(/observational; no default cap/i);
    expect(flat('ship/DRIVER.md')).toMatch(/Never pause over routine spend/i);
    expect(flat('docs/ship-policy.md')).toContain('explicit owner-set caps and external spend');
    expect(flat('docs/review-policy.md')).toContain('audit existing receipts, prior findings (including triaged or dismissed notes)');
  });

  test('preserves genuine owner-only holds and removes the 50M automatic default cap', () => {
    expect(SUBAGENT_DEFAULT_CAP).toBeNull();
    expect(read('docs/ship-budget.md')).not.toContain('BUDGET_DEFAULT_CAP: 50M');

    for (const rel of ['capy/skill/gstack/SKILL.md', 'capy/skill/gstack/captain.md', 'crew/docs/captain.md', 'captain/SKILL.md']) {
      const text = flat(rel);
      expect(text, rel).toMatch(/product, UX/i);
      expect(text, rel).toMatch(/explicit owner-set caps or restrictions/i);
      expect(text, rel).toMatch(/external spend or purchases/i);
      expect(text, rel).toMatch(/required access or credentials/i);
      expect(text, rel).toMatch(/destructive or irreversible/i);
    }
  });
});

describe('verification scenarios: observational default vs explicit cap vs non-budget owner-hold control', () => {
  test('omitting --token-cap in observe mode tracks telemetry past 50M without stopping', () => {
    const h = budgetHarness();
    harnesses.push(h);
    const rec = h.record();

    const started = h.sb(['start', '--record', rec, '--mode', 'observe', '--reading', '1000000', '--credits', '100']);
    expect(started.code, started.out + started.err).toBe(0);
    expect(started.out).not.toContain('BUDGET_DEFAULT_CAP');
    expect(started.out).toContain('admission_cap=none');

    // Spend well past the former 50M threshold: observational mode keeps running.
    const note = h.sb(['note', '--record', rec, '--step', '9', '--reading', '85000000', '--credits', '850']);
    expect(note.code, note.out + note.err).toBe(0);
    expect(note.out).toContain('NOTE: 9 used=84000000 credits=750');
    expect(note.out).toContain('admission_cap=none');
    expect(note.out).not.toContain('STOP:');

    const closed = h.sb(['close', '--record', rec, '--reading', '90000000', '--credits', '900']);
    expect(closed.code, closed.out + closed.err).toBe(0);
    expect(closed.out).toContain('BUDGET_FINAL:');
    expect(closed.out).toContain('BUDGET_TIMELINE:');
  });

  test('explicit --token-cap still stops, blocks silent start bypass, and resumes without mandatory --approved-by/--words', () => {
    const h = budgetHarness();
    harnesses.push(h);
    const rec = h.record();

    // Caller explicitly opts into a 50M token cap.
    const started = h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '50M', '--reading', '1000000', '--credits', '100']);
    expect(started.code, started.out + started.err).toBe(0);
    expect(started.out).toContain('admission_cap=50000000');
    const ledgerFile = h.field(started.out, 'BUDGET_RUN', 'ledger');

    // Hit the explicit cap during review pass (Step 9).
    const stopped = h.sb(['note', '--record', rec, '--step', '9', '--reading', '52000000', '--credits', '520']);
    expect(stopped.code, stopped.out + stopped.err).toBe(3);
    expect(stopped.out).toContain('STOP: reason=budget_exhausted');
    expect(stopped.out).toContain('(BUDGET_CAP_REACHED)');
    expect(stopped.out).toContain('RECOVER: /gstack-ship --resume');

    // Re-running start never silently bypasses or lifts a stop on an explicit cap.
    const retryStart = h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '120M', '--reading', '52000000', '--credits', '520']);
    expect(retryStart.code, retryStart.out + retryStart.err).toBe(3);
    expect(retryStart.out).toContain('STOP: reason=budget_exhausted');

    // resume --token-cap succeeds directly without mandatory --approved-by / --words bureaucracy.
    const directResumed = h.sb(['resume', '--record', rec, '--token-cap', '120M', '--reading', '52000000', '--credits', '520']);
    expect(directResumed.code, directResumed.out + directResumed.err).toBe(0);
    expect(directResumed.out).toContain('RESUMED: from=Step 9 (budget_exhausted)');
    expect(directResumed.out).toContain('admission_cap=120000000');

    // Optional --approved-by / --words are still recorded verbatim when provided.
    const clearedWithWords = h.sb([
      'resume', '--record', rec, '--token-cap', 'none',
      '--approved-by', 'Captain Crew Minder',
      '--words', 'clear explicit cap to finish',
      '--reading', '53000000', '--credits', '530',
    ]);
    expect(clearedWithWords.code, clearedWithWords.out + clearedWithWords.err).toBe(0);
    expect(clearedWithWords.out).toContain('admission_cap=none');

    const ledger = h.ledger(ledgerFile);
    expect(ledger.stopped).toBeUndefined();
    expect(ledger.cap_raises).toHaveLength(2);
    // pregate-literal: SUBAGENT_DEFAULT_CAP=50_000_000 explicit --token-cap 50M test input
    expect(ledger.cap_raises[0]).toMatchObject({ from: 50_000_000, to: 120_000_000, by: 'resume' });
    expect(ledger.cap_raises[1]).toMatchObject({
      from: 120_000_000,
      to: null,
      by: 'Captain Crew Minder',
      words: 'clear explicit cap to finish',
    });

    const closed = h.sb(['close', '--record', rec, '--reading', '55000000', '--credits', '550']);
    expect(closed.code, closed.out + closed.err).toBe(0);
    expect(closed.out).toContain('BUDGET_FINAL:');
  });

  test('non-budget owner-hold control: shipping past a genuine blocker during an open run still requires --owner-ref', () => {
    const h = budgetHarness();
    harnesses.push(h);
    const head = h.git('rev-parse', 'HEAD');

    // Open a /gstack-ship run record on this checkout.
    const opened = changeRunRecord(h.repo, 'preflight', 'control-run-1');
    expect(opened.ok).toBe(true);

    // Attempting to rule past a genuine blocker without --owner-ref still refuses (real owner-only hold intact).
    const refused = spawnSync(
      process.execPath,
      [
        ...bunIsolationArgs(),
        path.join(ROOT, 'bin', 'gstack-approvals'),
        'rule',
        '--finding', 'app.ts:1:logic',
        '--head', head,
        '--reason', 'ship with open blocker',
        '--by', 'Captain Crew Minder',
        '--words', 'ship it anyway',
      ],
      { cwd: h.repo, env: h.env, encoding: 'utf8', timeout: 30_000 },
    );
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('APPROVAL_RULING_RUN_OPEN');
    expect(refused.stderr).toContain('--owner-ref');
  });

  test.skipIf(process.platform === 'win32')('runtime capy-asks block emits observational cost tracking with zero spend-only asks while keeping owner-only holds', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-capy-asks-'));
    temps.push(tmp);
    const state = path.join(tmp, 'state');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'config.yaml'), 'update_check: false\n');
    const out = spawnSync('bash', [path.join(ROOT, 'bin', 'gstack-skill-start'), '--skill', 'ship'], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        HOME: tmp,
        GSTACK_HOME: state,
        GSTACK_STATE_ROOT: state,
        GSTACK_LEASE_DIR: path.join(state, 'leases'),
        GSTACK_CAPY: '1',
        GSTACK_CAPY_ASKS: '1',
      },
    });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain('GSTACK_INSTRUCTION_BEGIN: capy-asks');
    expect(out.stdout).toContain('explicit owner-set caps or restrictions, external spend or purchases, required access or credentials');
    expect(out.stdout).toContain('Cost tracking is observational: never pause, stop, or ask your Captain or the owner over an agent-imposed dollar/token cap or crew-share limit');
    expect(out.stdout).not.toContain('route routine in-scope engineering budget adjustments');
    expect(read('crew/docs/troubleshooting.md')).toContain('the owner accepts the unreserved spend');
  });
});
