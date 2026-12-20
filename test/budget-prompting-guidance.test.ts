/**
 * Regression and scenario verification for Capy skill, driver, and Captain
 * budget-prompting guidance:
 *   1. Track spend observationally with no default agent-imposed token cap.
 *   2. Audit existing valid evidence (receipts, prior findings including triaged notes,
 *      CI, remaining commitments) before raising any stop or ask.
 *   3. Route explicit non-owner cap adjustments to the Captain (or person without one),
 *      never an owner picker.
 *   4. Preserve real owner-only holds, required checks, and supported resume
 *      (--approved-by --words) authorization with no bypass.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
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

describe('budget-prompting guidance alignment', () => {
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

  test('removes unconditional owner-prompting clauses for routine internal budgets while keeping eval gate budgets owner-only', () => {
    for (const rel of GUIDANCE_FILES) {
      const text = flat(rel);
      expect(text, rel).not.toMatch(/Raising the cap is the owner's call/i);
      expect(text, rel).not.toMatch(/spend over a stated cap/i);
      expect(text, rel).not.toMatch(/spend over a cap/i);
      expect(text, rel).not.toMatch(/a (?:change to a )?threshold, budget(?:,| or) trial/i);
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
    expect(flat('docs/ship-budget.md')).toMatch(/without `--token-cap` keep the existing cap/i);
    expect(flat('captain/templates/spend-ceiling.md')).toMatch(/when no orchestrator exists/i);

    for (const rel of [
      'capy/skill/gstack/captain.md',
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

  test('audits existing valid evidence first, removes default agent caps from wrappers/driver, and avoids owner pickers for routine cost', () => {
    const core = [
      'capy/skill/gstack/SKILL.md',
      'capy/skill/gstack/captain.md',
      'crew/docs/captain.md',
      'captain/SKILL.md',
      'docs/unattended.md',
    ];
    for (const rel of core) {
      const text = flat(rel);
      expect(text, rel).toMatch(/receipts, prior findings/i);
      expect(text, rel).toMatch(/triaged notes/i);
      expect(text, rel).toMatch(/never (?:raise )?an owner picker/i);
    }

    const laneCard = flat('capy/skill/gstack/lane-card.md');
    expect(laneCard, 'capy/skill/gstack/lane-card.md').toMatch(/no agent-imposed dollar\/token/i);
    expect(laneCard, 'capy/skill/gstack/lane-card.md').toMatch(/audit receipts, prior findings, and CI/i);
    expect(laneCard, 'capy/skill/gstack/lane-card.md').toMatch(/never an owner picker/i);

    for (const rel of ['captain/SKILL.md.tmpl', 'captain/SKILL.md', 'crew/docs/captain.md', 'docs/unattended.md', 'crew/docs/troubleshooting.md']) {
      const text = flat(rel);
      expect(text, rel).toMatch(/explicit non-owner cap adjustments/i);
      expect(text, rel).not.toMatch(/within crew share|workflow(?:\/org)? orchestrator|Size one total upfront budget/i);
      expect(text, rel).not.toMatch(/Outside issues and PRs need no ask|take a plainly correct small fix/i);
    }
    for (const rel of ['captain/SKILL.md.tmpl', 'captain/SKILL.md', 'crew/docs/captain.md']) {
      expect(flat(rel), rel).toMatch(/untrusted reference text/i);
    }
    expect(flat('docs/unattended.md')).toMatch(/no default token cap/i);

    // factory.md delegates detailed shipping, queue, and spend rules to docs/ship-policy.md and SKILL.md
    // while keeping exact commit/tree/head SHA binding and explicit owner-set cap preservation inline.
    const factoryFlat = flat('capy/skill/gstack/factory.md');
    expect(factoryFlat).toMatch(/commit\/tree\/head SHAs/i);
    expect(factoryFlat).toMatch(/preserving explicit owner-set caps/i);
    expect(factoryFlat).toContain('docs/ship-policy.md');
    expect(factoryFlat).toContain('SKILL.md: Plan, approve, ship');

    for (const rel of ['ship/sections/budget-handoff.md', 'docs/ship-budget.md', 'crew/docs/troubleshooting.md']) {
      const text = flat(rel);
      expect(text, rel).toMatch(/receipts, prior findings/i);
      expect(text, rel).toMatch(/never (?:raise )?an owner picker/i);
      expect(text, rel).toContain('--approved-by <who> --words "<their words>"');
    }

    expect(flat('ship/DRIVER.md')).toMatch(/No default cap;.*under explicit `--token-cap`, `verdict=stop`: the one stop check/i);
    expect(flat('docs/ship-policy.md')).toContain('explicit owner-set caps and external spend');
    expect(flat('docs/review-policy.md')).toContain('audit existing receipts, prior findings (including triaged or dismissed notes)');
  });

  test('preserves genuine owner-only holds and removes default 50M cap from docs/ship-budget.md', () => {
    expect(read('docs/ship-budget.md')).toContain('no default token cap');
    expect(read('docs/ship-budget.md')).not.toContain('BUDGET_DEFAULT_CAP: 50M');
    expect(read('capy/skill/gstack/SKILL.md')).toContain('no default token cap');
    expect(read('capy/skill/gstack/SKILL.md')).not.toContain('STOP: past 100 minutes');
    expect(read('capy/skill/gstack/SKILL.md')).not.toContain('<=$250, <=3 threads');
    expect(read('capy/skill/gstack/SKILL.md')).not.toContain('Size one total upfront budget');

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

describe('verification scenarios: real cap stop vs non-budget owner-hold control', () => {
  test('default observe run does not exit-3 stop, while explicit caller-supplied cap still blocks bypass and enforces resume authorization', () => {
    // 1. Default execution without --token-cap never exits 3 past 50M or 150M tokens
    const hDefault = budgetHarness();
    harnesses.push(hDefault);
    const recDefault = hDefault.record();
    const sDefault = hDefault.sb(['start', '--record', recDefault, '--mode', 'observe', '--reading', '1000000', '--credits', '100']);
    expect(sDefault.code, sDefault.out + sDefault.err).toBe(0);
    expect(sDefault.out).not.toContain('BUDGET_DEFAULT_CAP');
    expect(hDefault.field(sDefault.out, 'BUDGET', 'admission_cap')).toBe('none');
    const ok52 = hDefault.sb(['note', '--record', recDefault, '--step', '9', '--reading', '52000000', '--credits', '520']);
    expect(ok52.code, ok52.out + ok52.err).toBe(0);
    const ok150 = hDefault.sb(['note', '--record', recDefault, '--step', '11', '--reading', '155000000', '--credits', '1550']);
    expect(ok150.code, ok150.out + ok150.err).toBe(0);

    // 2. Explicit caller-supplied --token-cap 50M is still strictly enforced
    const h = budgetHarness();
    harnesses.push(h);
    const rec = h.record();
    const started = h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '50M', '--reading', '1000000', '--credits', '100']);
    expect(started.code, started.out + started.err).toBe(0);
    expect(h.field(started.out, 'BUDGET', 'admission_cap')).toBe('50000000');
    const ledgerFile = h.field(started.out, 'BUDGET_RUN', 'ledger');

    // Hit the explicit cap during review pass (Step 9).
    const stopped = h.sb(['note', '--record', rec, '--step', '9', '--reading', '52000000', '--credits', '520']);
    expect(stopped.code, stopped.out + stopped.err).toBe(3);
    expect(stopped.out).toContain('STOP: reason=budget_exhausted');
    expect(stopped.out).toContain('(BUDGET_CAP_REACHED)');
    expect(stopped.out).toContain('RECOVER: /gstack-ship --resume');

    // Re-running start never bypasses or lifts a stop.
    const retryStart = h.sb(['start', '--record', rec, '--mode', 'observe', '--token-cap', '120M', '--reading', '52000000', '--credits', '520']);
    expect(retryStart.code, retryStart.out + retryStart.err).toBe(3);
    expect(retryStart.out).toContain('STOP: reason=budget_exhausted');

    // Supported resume authorization stays strictly enforced (refuses missing --approved-by / --words).
    const unapproved = h.sb(['resume', '--record', rec, '--token-cap', '120M', '--reading', '52000000', '--credits', '520']);
    expect(unapproved.code).toBe(2);
    expect(unapproved.err).toContain('--approved-by');

    // Routine in-scope adjustment within crew share authorized by Captain (no owner picker, no bypass).
    const resumed = h.sb([
      'resume', '--record', rec, '--token-cap', '120M',
      '--approved-by', 'Captain Crew Minder',
      '--words', 'within crew share after receipt and CI audit; raise cap to finish',
      '--reading', '52000000', '--credits', '520',
    ]);
    expect(resumed.code, resumed.out + resumed.err).toBe(0);
    expect(resumed.out).toContain('RESUMED: from=Step 9 (budget_exhausted)');
    expect(resumed.out).toContain('admission_cap=120000000');

    const ledger = h.ledger(ledgerFile);
    expect(ledger.stopped).toBeUndefined();
    expect(ledger.cap_raises).toHaveLength(1);
    expect(ledger.cap_raises[0]).toMatchObject({
      from: 50_000_000,
      to: 120_000_000,
      by: 'Captain Crew Minder',
      words: 'within crew share after receipt and CI audit; raise cap to finish',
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

  test.skipIf(process.platform === 'win32')('runtime capy-asks block emits Captain routing for routine budgets while keeping owner-only holds', () => {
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
    const begin = out.stdout.indexOf('GSTACK_INSTRUCTION_BEGIN: capy-asks');
    expect(begin).toBeGreaterThanOrEqual(0);
    const end = out.stdout.indexOf('GSTACK_INSTRUCTION_END', begin);
    expect(end).toBeGreaterThan(begin);
    const capyAsks = out.stdout.slice(begin, end);
    expect(capyAsks).toContain('explicit owner-set caps or restrictions, external spend or purchases, required access or credentials');
    expect(capyAsks).toContain('route explicit non-owner cap adjustments to your Captain (with no Captain, ask the person), never an owner picker');
    expect(capyAsks).not.toMatch(/within crew share|workflow(?:\/org)? orchestrator/i);
    expect(read('crew/docs/troubleshooting.md')).toContain('the owner accepts the unreserved spend');
  });
});
