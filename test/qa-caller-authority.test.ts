import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_HOST_CONFIGS } from '../hosts';
import { RESOLVERS } from '../scripts/resolvers';
import { applySectionGuards } from '../scripts/resolvers/sections';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';
import { qaProbeNames } from './helpers/qa-probe-names';

const root = join(import.meta.dir, '..');
const callers = ['qa', 'qa-only'];

function context(host: string, skillName: string): TemplateContext {
  return { host, skillName, tmplPath: '', paths: HOST_PATHS[host] };
}

function render(file: string, ctx: TemplateContext): string {
  let body = readFileSync(join(root, file), 'utf8');
  for (let pass = 0; pass < 10; pass++) {
    body = applySectionGuards(body, ctx);
    const next = body.replace(/\{\{([A-Z_]+)(?::([^}]+))?\}\}/g, (_match, name, args) => {
      if (!RESOLVERS[name]) throw new Error(`Unknown resolver ${name}`);
      return RESOLVERS[name](ctx, args?.split(':'));
    });
    if (next === body) return body;
    body = next;
  }
  throw new Error(`Unresolved template ${file}`);
}

function assertProbeLocalBlocker(body: string): void {
  expect(body).toMatch(/QA setup blocker/i);
  expect(body).toMatch(/affected probes as blocked/i);
  expect(body).toMatch(/continue other safe probes/i);
  expect(body).toMatch(/independent functional\/static checks/i);
  expect(body).not.toContain('stop that workflow');
  expect(body).not.toContain('stop all checks');
}

function assertSharedBrowserAuthority(body: string): void {
  const flat = body.replace(/\s+/g, ' ');
  expect(flat).toMatch(/BROWSER_UNAVAILABLE`: \/qa asks the user and waits for a yes before it runs `cd <SKILL_DIR> && \.\/setup`; \/qa-only never does/);
  expect(flat).toMatch(/\/setup-browser-cookies brings in the user's cookies \(ask and wait for a yes; never in \/qa-only\)/);
  expect(flat).toMatch(/without a browser, mark those checks blocked/i);
  expect(body.match(/cd <SKILL_DIR> && \.\/setup/g) ?? []).toHaveLength(1);
  expect(body).not.toContain('If `NEEDS_SETUP`: tell the user');
  expect(body).not.toContain('An authenticated page needs /setup-browser-cookies');
}

describe('QA caller authority in pure host renders', () => {
  for (const host of ALL_HOST_CONFIGS) {
    test(`${host.name}: a scope handoff requires the actual prior method read`, () => {
      for (const caller of callers) {
        const body = RESOLVERS.QA_EXPLORATORY(context(host.name, caller));
        const scope = body.indexOf('Read `sections/scope.md`');
        const methods = body.indexOf('Read `sections/system-functional.md`');
        expect(scope).toBeGreaterThan(-1);
        expect(methods).toBeGreaterThan(scope);
        expect(body.indexOf('## 1. Charter and preflight')).toBeGreaterThan(methods);
        expect(body).not.toContain('If the caller has not selected surfaces and established isolation');
      }
    });

    test(`${host.name}: exploratory scope defines its controller and timing before probes`, () => {
      for (const caller of callers) {
        const body = RESOLVERS.QA_EXPLORATORY(context(host.name, caller));
        expect(body).toContain('The **caller** (/qa or /qa-only)');
        const n = qaProbeNames(body);
        const start = `bun ${n.guard} start ${n.deadline} SECONDS [EARLIER_UTC]`;
        expect(body).toContain(start);
        expect(body).toContain(`${n.guard} enforces the deadline`);
        expect(body.indexOf(start)).toBeLessThan(body.indexOf('1. First demonstrate success'));
        expect(body).toMatch(/stop when scoped contracts are tested or blocked/i);
      }
    });

    test(`${host.name}: missing lazy sections stop affected probes, not independent checks`, () => {
      for (const skill of ['qa', 'qa-only']) {
        const ctx = context(host.name, skill);
        for (const id of ['browser-setup', 'exploratory']) {
          const sharedSetup = skill === 'qa-only' && id === 'browser-setup';
          const pointer = sharedSetup ? RESOLVERS.QA_RESOURCE(ctx, [id]) : RESOLVERS.SECTION(ctx, [id]);
          assertProbeLocalBlocker(pointer);
          expect(pointer).toContain(`\`sections/${id}.md\``);
          expect(pointer).toContain('SKILL.md directory');
          expect(pointer).toMatch(sharedSetup ? /no product-directory or cross-host substitutes/i : /never the product working directory/i);
          expect(pointer).not.toContain('## BROWSER SETUP');
          expect(pointer).not.toContain('aside repl');
        }
      }
    });

    test(`${host.name}: each installed caller resource uses the same blocker rule`, () => {
      for (const caller of callers) {
        const resource = RESOLVERS.QA_RESOURCE(context(host.name, caller), ['browser-setup']);
        assertProbeLocalBlocker(resource);
        expect(resource).toContain('installed');
        expect(resource).toContain('sections/browser-setup.md');
      }
    });

    test(`${host.name}: shared browser setup keeps installs, cookies, other tabs and credentials with the user`, () => {
      const ctx = context(host.name, 'qa');
      const body = render('qa/sections/browser-setup.md.tmpl', ctx);
      assertSharedBrowserAuthority(body);
      expect(body.indexOf('## BROWSER SETUP')).toBeLessThan(body.indexOf('## Browser fallback'));
      expect(body).toMatch(/tests and curl can't replace them/i);
      expect(body).toMatch(/don't type passwords, one-time codes or payment details/i);
      const aside = render('qa/sections/browser-aside.md.tmpl', ctx);
      expect(aside).toMatch(/never type passwords, one-time codes, or payment details/i);
      expect(aside).toMatch(/never read, screenshot, navigate, or close any other tab/i);
    });

    test(`${host.name}: the functional loop reads no browser text and keeps its independent checks and gates`, () => {
      const scope = RESOLVERS.QA_SCOPE(context(host.name, 'qa'));
      expect(scope).not.toContain('command -v aside');
      expect(scope).not.toContain('curl -sI');
      for (const caller of callers) {
        const ctx = context(host.name, caller);
        const body = RESOLVERS.QA_EXPLORATORY(ctx);
        const compact = body.replace(/\s+/g, ' ');
        expect(compact).toMatch(/block affected probes, not independent safe checks/i);
        expect(compact).not.toContain('stop all checks');
        const reads = RESOLVERS.QA_METHOD_READS(ctx);
        expect(reads).toContain('sections/system-functional.md');
        expect(body).toContain(`2. ${reads}`);
        expect(body.indexOf(reads)).toBeLessThan(body.indexOf('1. First demonstrate success'));
        for (const browserText of ['qa-patterns', 'browser-setup', 'aside']) expect(body).not.toContain(browserText);
        expect(body).toMatch(/no workflows, framework installs or publication/i);
        expect(body).toMatch(/owns decisions, tests, fixes and publication/i);
        expect(body).toMatch(/timeouts and refusal never pass/i);
        expect(body).toMatch(/pass requires all required current-input contracts to pass/i);
      }
    });

    test(`${host.name}: non-QA fallback retains its existing setup and human sign-in flow`, () => {
      const fallback = RESOLVERS.BROWSE_FALLBACK(context(host.name, 'browse'));
      expect(fallback).toContain('OK to proceed?');
      expect(fallback).toMatch(/stop for the answer, then run `cd <SKILL_DIR> && \.\/setup`/i);
      expect(fallback.indexOf('OK to proceed?')).toBeLessThan(fallback.indexOf('cd <SKILL_DIR> && ./setup'));
      expect(fallback).toContain('An authenticated page needs /setup-browser-cookies');
      expect(fallback).toContain('$B handoff');
      expect(fallback).toContain('$B resume');
      expect(fallback).not.toContain('Browser access decision');
    });

    test(`${host.name}: orchestration logs reviewer attempts before parent-owned edits`, () => {
      const body = RESOLVERS.ADVERSARIAL_STEP(context(host.name, 'review'));
      const flat = body.replace(/\s+/g, ' ');
      expect(flat).toMatch(/Step 5 Fix-First without editing during Step 4\.8/i);
      expect(flat).toMatch(/one record per attempt/i);
      expect(flat).toMatch(/a rerun needs a new one/i);
      expect(body).not.toContain('address the findings. Re-run the same shared structured invocation');
      expect(flat).toMatch(/never a pass, and nothing else replaces it/i);
    });

    test(`${host.name}: orchestration skips only history matching without user skips`, () => {
      const body = RESOLVERS.CROSS_REVIEW_DEDUP(context(host.name, 'ship'));
      const flat = body.replace(/\s+/g, ' ');
      expect(body.indexOf('2. **Read decisions.**')).toBeLessThan(body.indexOf('3. **Match evidence.**'));
      expect(flat).toMatch(/only explicit `skipped` actions qualify, never `fixed`, `auto-fixed` or unanswered questions/i);
      expect(body).not.toContain('skip this step silently');
    });

    test(`${host.name}: orchestration follows the generation allowance at both coverage gates`, () => {
      const body = RESOLVERS.TEST_COVERAGE_GATE_SHIP(context(host.name, 'ship'));
      expect(body).toContain("Generation follows Step 7's allowance");
      expect(body.match(/If A and allowance remains:/g)).toHaveLength(2);
      expect(body).toMatch(/once a pass added none, offer only B\/C or stop/i);
      expect(body).toMatch(/once a pass added none, offer only B or stop/i);
      expect(body).toMatch(/once a pass added or extended no test, omit A's generation pass and recommend stopping/i);
      expect(body).toContain('Minimum = 60%, Target = 80%');
      expect(body).not.toMatch(/2 × |both passes|slots remaining/);
    });
  }

  test('report-only never starts a repair, a setup or another skill', () => {
    const skill = readFileSync(join(root, 'qa-only/SKILL.md.tmpl'), 'utf8');
    expect(skill).toMatch(/never commit, stash, install or set up a test framework, and never invoke \/qa or another skill from here/i);
    expect(skill).toMatch(/don't edit code, tests, dependencies, config or tracked files through any tool, not even to put them back/i);
  });

  test('a test framework is installed only after the user picks one, and never by /qa-only or a functional run', () => {
    const fix = readFileSync(join(root, 'qa/sections/fix-loop-and-report.md.tmpl'), 'utf8');
    expect(fix).toMatch(/With no test framework, Read `sections\/test-bootstrap\.md` \(browser apps only\)/);
    expect(fix).toMatch(/never change CI configuration or weaken an existing test/i);
    const bootstrap = readFileSync(join(root, 'qa/sections/test-bootstrap.md.tmpl'), 'utf8');
    expect(bootstrap).toMatch(/browser \/qa only, never functional\/report-only/i);
    const ask = bootstrap.search(/AskUserQuestion and wait/i);
    expect(ask).toBeGreaterThan(-1);
    expect(ask).toBeLessThan(bootstrap.search(/install only the actual choice/i));
    expect(bootstrap).toMatch(/never silently delete a valid red regression/i);
    expect(bootstrap).toContain('create/extend `.github/workflows/test.yml`');
  });

  test('negative controls reject workflow-wide stopping and ungated installation', () => {
    const ctx = context('claude', 'qa');
    const pointer = RESOLVERS.SECTION(ctx, ['browser-setup']);
    expect(() => assertProbeLocalBlocker(pointer + '\nstop that workflow')).toThrow();
    expect(() => assertProbeLocalBlocker(pointer.replace('continue other safe probes', 'stop all checks'))).toThrow();
    const setup = render('qa/sections/browser-setup.md.tmpl', ctx);
    expect(() => assertSharedBrowserAuthority(setup.replace('waits for a yes before', 'then'))).toThrow();
    expect(() => assertSharedBrowserAuthority(setup.replace('ask and wait for a yes', 'say so'))).toThrow();
    expect(() => assertSharedBrowserAuthority(setup.replace('/qa-only never does', '/qa-only does too'))).toThrow();
    expect(() => assertSharedBrowserAuthority(setup + '\nIf `NEEDS_SETUP`: tell the user')).toThrow();
    expect(() => assertSharedBrowserAuthority(setup + '\nAn authenticated page needs /setup-browser-cookies')).toThrow();
  });
});
