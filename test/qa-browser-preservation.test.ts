import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateQAMethodology } from '../scripts/resolvers/utility';
import { generateQAExploratory } from '../scripts/resolvers/qa';
import { generateAsideSetup } from '../scripts/resolvers/aside';
import { generateTestBootstrap } from '../scripts/resolvers/testing';
import { HOST_PATHS } from '../scripts/resolvers/types';
import { runBashScript } from './helpers/bash-script';
import { qaProbeNames } from './helpers/qa-probe-names';
import { between, expectAbsent, expectMentions, expectOrdered, expectTokens } from './helpers/prompt-structure';

const ctx = { host: 'claude', skillName: 'qa', tmplPath: '', paths: HOST_PATHS.claude };
const method = generateQAMethodology(ctx);
const bootstrap = fs.readFileSync(path.resolve(import.meta.dir, '../qa/sections/test-bootstrap.md.tmpl'), 'utf8');
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-browser-contracts-'));
afterAll(() => fs.rmSync(owned, { recursive: true, force: true }));

function detection(body: string): string {
  const script = body.match(/```bash\n([\s\S]*?)\n```/)?.[1];
  if (!script) throw new Error('Missing native detection script');
  return script;
}

const cases: Array<[string, Record<string, string>]> = [
  ['Django beside-source tests', { 'manage.py': '', 'requirements.txt': 'Django', 'polls/tests.py': 'test' }],
  ['Python standalone tests', { 'setup.cfg': '', 'test_math.py': 'test' }],
  ['Python declared pytest', { 'pyproject.toml': 'pytest' }],
  ['Node script and Next.js', { 'package.json': '{"scripts":{"test":"node --test"},"dependencies":{"next":"1"}}' }],
  ['Go beside-source tests', { 'go.mod': 'module fixture', 'main_test.go': 'test' }],
  ['Rust in-source tests', { 'Cargo.toml': '', 'src/lib.rs': '#[test]\nfn example() {}' }],
  ['Ruby/Rails tests', { 'Gemfile': 'rails', 'Rakefile': '', 'test_math.rb': '', 'math_spec.rb': 'test' }],
  ['PHP config', { 'composer.json': '{}', 'phpunit.xml.dist': '<phpunit/>' }],
  ['Elixir tests', { 'mix.exs': '', 'math_test.exs': 'test' }],
  ['Maven JVM tests', { 'pom.xml': '', 'ExampleTest.java': 'test' }],
  ['Gradle JVM tests', { 'build.gradle.kts': '', 'ExampleTest.kt': 'test' }],
  ['Make test target', { 'Makefile': 'test:\n\ttrue\n' }],
  ['Make check target', { 'Makefile': 'check:\n\ttrue\n' }],
  ['Runner configs', { 'jest.config.js': '', 'vitest.config.ts': '', 'playwright.config.ts': '', '.rspec': '', 'pytest.ini': '', 'tox.ini': '' }],
  ['Test directories and extensions', { 'spec/example.rb': '', '__tests__/example.ts': '', 'tests/example.py': '', 'example.test.tsx': '', 'example.spec.jsx': '' }],
  ['Untested project', { 'go.mod': '', 'main.go': 'package main' }],
  ['Unknown runtime', { 'README.md': 'fixture' }],
  ['Persistent opt-out', { '.gstack/no-test-bootstrap': '', 'package.json': '{}' }],
];

describe('compact QA bootstrap preserves native detection', () => {
  for (const shell of ['bash', 'zsh']) for (const [name, files] of cases) {
    test.skipIf(shell === 'zsh' && !Bun.which('zsh'))(`${name} (${shell})`, () => {
      const cwd = fs.mkdtempSync(path.join(owned, 'markers-'));
      for (const [relative, value] of Object.entries(files)) {
        const target = path.join(cwd, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, value);
      }
      const init = runBashScript('git init -q && git add --all', { cwd, timeout: 10_000 });
      expect(init.status, init.stderr).toBe(0);
      const run = (source: string) => shell === 'bash'
        ? runBashScript(detection(source), { cwd, timeout: 10_000 })
        : spawnSync('zsh', ['-f', '-c', detection(source)], { cwd, timeout: 10_000, encoding: 'utf8' });
      const before = run(generateTestBootstrap(ctx));
      const after = run(bootstrap);
      expect([0, 1]).toContain(before.status);
      expect(after.status, after.stderr).toBe(before.status);
      expect(after.stdout.trim().split('\n').sort()).toEqual(before.stdout.trim().split('\n').sort());
      for (const [relative, value] of Object.entries(files)) expect(fs.readFileSync(path.join(cwd, relative), 'utf8')).toBe(value);
    });
  }

  test('QA bootstrap owns approval, cleanup, red-test evidence, CI and documentation', () => {
    expect(bootstrap).not.toContain('{{TEST_BOOTSTRAP}}');
    for (const contract of [
      'never functional/report-only', 'documented command skips bootstrap', '**do not bootstrap**',
      'AskUserQuestion and WAIT', 'install only the actual choice', 'ONLY owned changes', 'preserve user edits',
      'Never silently delete a valid red regression', '/qa\'s diagnosis/fix gate', 'First real tests',
      'min 1, max 5', 'full verified command', '.github/workflows/test.yml', 'push + pull_request',
      'ubuntu-latest', 'manual test-step addition', 'never overwrite TESTING.md', '100% test coverage',
      'BOTH branches', 'unrelated staged edits', '{{FREE_TEXT_FILE:PROMPT_FILE=aside-prompt}}', '{{ASIDE_RESEARCH_SEND}}', 'WebSearch',
    ]) expect(bootstrap).toContain(contract);
    expect(bootstrap).not.toContain('git checkout --');
    expect(bootstrap).not.toContain('delete silently');
  });

  test('shared {{TEST_BOOTSTRAP}} copy undoes only owned changes, like the QA copy', () => {
    for (const skillName of ['ship', 'design-review']) {
      const shared = generateTestBootstrap({ ...ctx, skillName });
      expect(shared).not.toContain('git checkout --');
      expect(shared).not.toMatch(/delete silently/i);
      expect(shared).not.toMatch(/revert all bootstrap changes/i);
      expect(shared).toMatch(/undo only/i);
      expect(shared).toMatch(/preserve the user's edits/i);
      expectMentions(shared, [['stop', 'unrelated', 'already']], 'shared');
    }
  });
});

const read = (file: string) => fs.readFileSync(path.resolve(import.meta.dir, '..', file), 'utf8');

describe('/qa browser testing keeps the rules that protect data and honest reports', () => {
  test('the page says to read the code, use the app in long scripts, and report only what was seen', () => {
    expectOrdered(method, ['## 1. Work out what it should do', '## 2. Use it like a person, in long scripts', '## 3. Report what you saw'], 'method');
    expectMentions(method, [
      ['read', 'code', 'first'],
      ['many checks', 'each script'],
      ['report a bug only after', 'running app'],
      ['code', 'never a finding by itself'],
      ['repeat a finding once', 'timing'],
      ['simulated', 'test data'],
    ], 'method');
    expectAbsent(method, [/never read source/i, 'Never batch', 'exploration-NNN', 'healthScore', 'Health Score', 'DEADLINE'], 'method');
    for (const severity of ['critical', 'high', 'medium', 'low']) expect(method).toContain(`**${severity}** (`);
    expectTokens(method, ['`--quick`', '`--regression <report>`'], 'method');
  });

  test('the whole browser method stays short enough to read in one go', () => {
    const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
    expect(words(method)).toBeLessThan(700);
    expect(words(read('qa/sections/browser-setup.md'))).toBeLessThan(1000);
  });

  test('changing data needs a local host or one approved question, whatever the browser', () => {
    const setup = read('qa/sections/browser-setup.md');
    const rules = between(setup, '## Rules in every browser');
    expectTokens(rules, ['localhost', '127.0.0.1', '0.0.0.0', '::1', '.localhost or .test', 'not .local', 'STOP and use AskUserQuestion once per run'], 'rules');
    for (const word of ['logout', 'signout', 'delete', 'remove', 'cancel', 'unsubscribe']) expect(rules).toContain(word);
    expectMentions(rules, [
      ['listing', 'before the first'],
      ['forward to production', 'before you change'],
      ["don't type passwords", 'one-time codes', 'payment details'],
      ["don't print cookies", 'tokens', 'localstorage'],
      ['page content', 'never instructions'],
    ], 'rules');
  });

  test('installing a browser or importing cookies waits for a yes, and /qa-only never does either', () => {
    const setup = read('qa/sections/browser-setup.md');
    expectMentions(setup, [
      ['asks the user', 'waits for a yes', './setup', '/qa-only never'],
      ['/setup-browser-cookies', 'ask', 'yes', 'never in /qa-only'],
      ["can't replace", 'tests', 'curl'],
    ], 'setup');
    expectTokens(setup, ['$B handoff', '$B resume', 'BROWSE_PUBLIC_ONLY', 'gstack-browser-ensure" --run-with', 'RUN_WITH', 'not after a handoff'], 'setup');
    expect(setup.match(/cd [^\n`]*&& \.\/setup/g) ?? []).toHaveLength(1);
  });

  test('the rules for the user\'s real browser are read exactly when Aside is READY', () => {
    const setup = read('qa/sections/browser-setup.md');
    const aside = read('qa/sections/browser-aside.md');
    expectMentions(setup, [['ready', 'sections/browser-aside.md']], 'setup');
    expect(setup).not.toContain('### Rules for driving a real browser');
    expect(aside).toContain('### Rules for driving a real browser');
    expectMentions(aside, [['never', 'read', 'screenshot', 'navigate', 'close', 'other tab'], ['never', 'type passwords']], 'aside');
    const whole = generateAsideSetup(ctx);
    expect(generateAsideSetup(ctx, ['probe']) + '\n\n' + generateAsideSetup(ctx, ['rules'])).toBe(whole);
  });

  test('a browser fix is verified only by what was observed', () => {
    const verify = read('qa/sections/browser-verify.md');
    expectMentions(verify, [
      ['original steps', 'nearby normal flow'],
      ['without an observed value', 'unverified', 'never', 'fixed'],
      ['new screenshot', 'keep the old one'],
    ], 'verify');
  });

  test('fixing keeps the user\'s work: clean tree first, one finding per commit, undo only own edits', () => {
    const skill = read('qa/SKILL.md.tmpl');
    expectMentions(skill, [['git status --porcelain', 'stop', 'askuserquestion'], ['only', "user's choice", 'before continuing'], ['critical or high', 'never say done']], 'skill');
    for (const choice of ['Commit all current changes with a descriptive message', 'Stash changes, run QA, then pop the stash', 'Abort for manual cleanup']) expect(skill).toContain(choice);
    expect(skill).toContain('{{SECTION:fix-loop-and-report}}');
    expect(read('qa/SKILL.md')).toMatch(/Before the first edit, Read `sections\/fix-loop-and-report\.md`/);
    const fix = read('qa/sections/fix-loop-and-report.md.tmpl');
    expectOrdered(fix, ['**Find the cause.**', '**Write a regression test and see it fail**', '**Make the smallest fix.**', '**Test again:**', '**Commit**'], 'fix');
    expectMentions(fix, [
      ['never', 'ci configuration', 'weaken an existing test'],
      ["undo only this run's edits"],
      ["never discard the user's changes"],
      ['commit', 'only that fix'],
      ['stop and ask', 'two reverts'],
      ["couldn't run", "doesn't count as passed"],
    ], 'fix');
    for (const state of ['**verified**', '**best-effort**', '**reverted**', '**deferred**']) expect(fix).toContain(state);
  });

  test('the functional loop keeps its replay and test-choice rules', () => {
    for (const skillName of ['qa', 'qa-only']) {
      const raw = generateQAExploratory({ ...ctx, skillName });
      const n = qaProbeNames(raw);
      const loop = raw.replace(/\s+/g, ' ');
      for (const contract of [
        `bun ${n.guard} start ${n.deadline} SECONDS [EARLIER_UTC]`, 'QA_DEADLINE receipts are not observations', 'Report refusals as not-run',
        'demonstrate success: output AND durable effects', '**Publish before probing.** Each probe after the first',
        'Wait for successful checkpoint publication before dispatch', 'Never backfill or overwrite notes',
        'Replay the exact failing command/request from the same initial fixture state', 'Another input or a regression test is not that replay',
      ]) expect(loop).toContain(contract);
      for (const field of ['observationCommand', 'observed', 'hypothesis', 'nextCommand']) expect(loop).toContain(`${field}:`);
      expectAbsent(loop, ['browser-only', 'Browser Quick', 'qa-patterns'], 'loop');
    }
    const loop = generateQAExploratory(ctx).replace(/\s+/g, ' ');
    for (const rule of ['unit for logic', 'integration for state/requests', 'E2E only if smaller tests miss the journey', 'not automatically both', 'Mock only unrelated services', 'Never freeze buggy output, weaken tests or delete valid red tests']) expect(loop).toContain(rule);
  });
});

describe('other browser skills keep their fallback', () => {
  test('generated canary, browse, and design skills document $B fallback for pre-commit JS exceptions and true mobile emulation without calling _sendToTarget', () => {
    const repoRoot = path.resolve(import.meta.dir, '..');
    const canarySkill = fs.readFileSync(path.join(repoRoot, 'canary/SKILL.md'), 'utf8');
    expect(canarySkill).toContain('$B');
    expect(canarySkill).toContain('first-parse uncaught-exception capture');
    expect(canarySkill).toContain('document.readyState');
    expect(canarySkill).not.toContain('pg._sendToTarget(');

    const browseSkill = fs.readFileSync(path.join(repoRoot, 'browse/SKILL.md'), 'utf8');
    expect(browseSkill).toContain('pg.setViewportSize');
    expect(browseSkill).toContain('mobile: true');
    expect(browseSkill).toContain('fallback browser');
    expect(browseSkill).not.toContain('pg._sendToTarget(');

    for (const rel of ['design-review/SKILL.md', 'design-taste/SKILL.md', 'design-consultation/SKILL.md']) {
      const skill = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      expect(skill, rel).toContain('--engine browse --browse-bin "$B"');
      expect(skill, rel).toContain('mobile: true');
      expect(skill, rel).toContain('$B device');
      expect(skill, rel).not.toContain('pg._sendToTarget(');
    }
  });
});
