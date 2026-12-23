/**
 * gstack-checks (/verify's loop, GST-116): detection, the consent boundary,
 * pregate-owned test selection and the no-false-green verdicts, end to end on
 * the pregate fixture repo (bare origin + clone, node --test runner, a Windows
 * lane whose file list comes from a selection manifest command).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { HEALTH_STACK_FILES, VERDICT_BASIS_VERSION, declaredVerify, detectChecks, detectLocalTestRunner, findHealthStackFile, healthDimensions, healthStack, isOfflineEnv, ledgerPath, manifestChecks, quickLine, readLedger, testVerdict, type Outcome } from '../lib/checks';
import { mergeTestOutcomes } from '../lib/checks-fallback';
import { runScriptSync } from '../lib/script-invocation';
import { parseSummary } from '../lib/pregate/summary';
import type { CheckResult } from '../lib/pregate/types';
import { BASE_PREGATE, BIN, ROOT, cleanup, commit, makeFixtureRepo, runBin, write, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const dirs: string[] = [];
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const TYPECHECK = "const s=require('fs').readFileSync('lib/util.js','utf8');if(s.includes('TYPE_ERROR')){console.error('lib/util.js: TYPE_ERROR');process.exit(2)}";
const LIST = "require('fs').writeFileSync(process.env.SELECTION_MARK||'/dev/null','ran');if(process.argv.includes('--matrix'))console.log(JSON.stringify({files:['test/windows-paths.test.js']}));else console.log('test/windows-paths.test.js');\n";

function setup(runner = BASE_PREGATE.runner): { repo: FixtureRepo; mark: string; checks: (args: string[], env?: Record<string, string>) => ReturnType<typeof runBin> } {
  const repo = makeFixtureRepo({
    prefix: 'gstack-checks-fx-',
    baseFiles: {
      'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test test/*.test.js', typecheck: 'node scripts/typecheck.js' } }, null, 2) + '\n',
      'scripts/typecheck.js': TYPECHECK + '\n',
      'scripts/windows-list.js': LIST,
      '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, runner, dependencies: { ...BASE_PREGATE.dependencies, 'scripts/**': [], 'package.json': [] } }, null, 2) + '\n',
    },
  });
  repos.push(repo);
  const mark = path.join(repo.root, 'selection-ran');
  return { repo, mark, checks: (args, env = {}) => runBin(repo, 'gstack-checks', [...args, '--base', 'main'], { SELECTION_MARK: mark, ...env }) };
}
const run = (s: ReturnType<typeof setup>, ...extra: string[]) => s.checks(['run', ...extra]);

describe('detection', () => {
  // Value: protects=/verify reads the same gstack:verify: command gstack-verify-gate runs; fails_when=the TS port and the hook's sed
  //   disagree on a comment wrapper, backticks, trailing space, or Windows CRLF line endings; why_new=the port is new; seam=the hook's own sed line; no_claim=none
  test('declaredVerify matches gstack-verify-gate\'s sed on the same text', () => {
    const hook = fs.readFileSync(path.join(ROOT, 'bin/gstack-verify-gate'), 'utf8');
    const sed = /CMD="\$\(sed -n '([^']+)'/.exec(hook)![1];
    const cases: Array<[string, string | null]> = [
      ['<!-- gstack:verify: bun test -->', 'bun test'],
      ['  gstack:verify:   ' + '\u0060npm run check\u0060  ', 'npm run check'],
      ['intro\ngstack:verify: make test\ngstack:verify: second', 'make test'],
      ['no declaration here', null],
      ['gstack:verify:   ', null],
      ['gstack:verify: bun test\r\n', 'bun test'],
      ['<!-- gstack:verify: bun test -->\r\n', 'bun test'],
      ['  gstack:verify:   ' + '\u0060npm run check\u0060  \r\n', 'npm run check'],
      ['intro\r\ngstack:verify: make test\r\ngstack:verify: second\r\n', 'make test'],
      ['gstack:verify:   \r\n', null],
    ];
    for (const [text, expected] of cases) {
      const r = spawnSync('sh', ['-c', `sed -n '${sed}' | head -1`], { input: text + '\n', encoding: 'utf8', timeout: 10_000 });
      const viaSed = r.stdout.replace(/\n$/, '').split('-->')[0].replace(/\u0060/g, '').replace(/\s+$/, '');
      expect(viaSed || null).toBe(expected);
      expect(declaredVerify(text)).toBe(viaSed || null);
    }
  });

  // Value: protects=a Health Stack section replaces manifest detection and leaves tests to pregate; manifests never invent a tool;
  //   fails_when=test rows run twice or a tsc/eslint command appears for a project that does not declare the tool; why_new=detection is
  //   new; seam=none; no_claim=which commands succeed
  test('Health Stack rows and manifest checks', () => {
    expect(healthStack('# x\n## Health Stack\n\n- typecheck: tsc --noEmit\n- test: bun test\n- shell: shellcheck *.sh\n## Next\n- lint: nope\n').map(c => [c.name, c.command]))
      .toEqual([['typecheck', 'tsc --noEmit'], ['shell', 'shellcheck *.sh']]);
    // A repeated key keeps both checks under their own names, and a tests row is pregate's, so status never reads one verdict for two checks.
    expect(healthStack('## Health Stack\n- lint: eslint .\n- lint: stylelint "**/*.css"\n- lint: oxlint\n- tests: npm test\n').map(c => c.name)).toEqual(['lint', 'lint-2', 'lint-3']);
    expect(healthStack('## Health Stack\n- lint: eslint .\n- lint-2: oxlint\n- lint: stylelint x\n').map(c => c.name)).toEqual(['lint', 'lint-2', 'lint-3']);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-manifest-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'vite build' } }));
    expect(manifestChecks(dir).map(c => c.command)).toEqual(['npm run build']);
    fs.writeFileSync(path.join(dir, 'bun.lock'), '');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'eslint .' }, devDependencies: { typescript: '5' } }));
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module x\n');
    expect(manifestChecks(dir).map(c => c.command)).toEqual(['bunx tsc --noEmit', 'bun run lint', 'go vet ./...', `go build -o ${process.platform === 'win32' ? 'NUL' : '/dev/null'} ./...`]);
    // Clippy is a rustup component Cargo.toml does not declare: it runs only when the repo opts in.
    const rs = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-rs-'));
    dirs.push(rs);
    fs.writeFileSync(path.join(rs, 'Cargo.toml'), '[package]\nname = "x"\n');
    expect(manifestChecks(rs).map(c => c.command)).toEqual(['cargo check --all-targets']);
    fs.writeFileSync(path.join(rs, 'Cargo.toml'), '[package]\nname = "x"\n[lints.clippy]\npedantic = "warn"\n');
    expect(manifestChecks(rs).map(c => c.command)).toEqual(['cargo check --all-targets', 'cargo clippy --all-targets']);
    const py = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-py-'));
    dirs.push(py);
    expect(manifestChecks(py)).toEqual([]);
    fs.writeFileSync(path.join(py, 'pyproject.toml'), '[tool.ruff]\nline-length = 100\n[tool.mypy]\nstrict = true\n');
    expect(manifestChecks(py).map(c => c.command)).toEqual(['ruff check .', 'mypy .']);
  });

  // Value: protects=Health Stack discovery reads AGENTS.md and GEMINI.md as well as CLAUDE.md in deterministic
  //   CLAUDE.md > AGENTS.md > GEMINI.md precedence across healthDimensions, detectChecks, detectLocalTestRunner,
  //   and the real bin/gstack-checks detect --for health CLI; fails_when=AGENTS.md-only repos detect 0/3 commands,
  //   CLAUDE.md control regresses, multi-file precedence drifts, or unrelated AGENTS.md blocks fallback;
  //   why_new=multi-host Health Stack discovery; seam=real bin/gstack-checks detect --for health + lib/checks helpers
  test('Health Stack discovers AGENTS.md and GEMINI.md with CLAUDE.md > AGENTS.md > GEMINI.md precedence', () => {
    expect(HEALTH_STACK_FILES).toEqual(['CLAUDE.md', 'AGENTS.md', 'GEMINI.md']);
    const bareHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-home-'));
    dirs.push(bareHome);
    const cliEnv = { ...process.env, HOME: bareHome };
    const mk = (prefix: string, files: Record<string, string>) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      dirs.push(dir);
      for (const [rel, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
      }
      return dir;
    };
    const healthCli = (cwd: string) => {
      const r = runScriptSync(BIN('gstack-checks'), ['detect', '--for', 'health'], { cwd, env: cliEnv, encoding: 'utf8', timeout: 60_000 });
      expect(r.status, r.stderr).toBe(0);
      return (r.stdout ?? '').split(/\r?\n/).filter(Boolean);
    };

    const customStack = '# Project\n\n## Health Stack\n\n- typecheck: bun run typecheck\n- lint: bun run lint\n- test: bun test\n';

    // 1. AGENTS.md-only repo detects all 3/3 commands (and handles CRLF line endings).
    const agentsOnly = mk('gstack-checks-agents-only-', { 'AGENTS.md': customStack });
    const agentsHealth = healthDimensions(agentsOnly, { PATH: '', HOME: bareHome });
    expect(agentsHealth.checks).toEqual([
      { dimension: 'typecheck', command: 'bun run typecheck', source: 'AGENTS.md Health Stack' },
      { dimension: 'lint', command: 'bun run lint', source: 'AGENTS.md Health Stack' },
      { dimension: 'test', command: 'bun test', source: 'AGENTS.md Health Stack' },
    ]);
    expect(agentsHealth.missing).toEqual([
      { dimension: 'deadcode', reason: 'not in the AGENTS.md Health Stack section' },
      { dimension: 'shell', reason: 'not in the AGENTS.md Health Stack section' },
      { dimension: 'gbrain', reason: 'not in the AGENTS.md Health Stack section' },
    ]);
    const agentsLines = healthCli(agentsOnly);
    expect(agentsLines).toEqual([
      'DIMENSION typecheck bun run typecheck  (AGENTS.md Health Stack)',
      'DIMENSION lint bun run lint  (AGENTS.md Health Stack)',
      'DIMENSION test bun test  (AGENTS.md Health Stack)',
      'DIMENSION deadcode none  (not in the AGENTS.md Health Stack section)',
      'DIMENSION shell none  (not in the AGENTS.md Health Stack section)',
      'DIMENSION gbrain none  (not in the AGENTS.md Health Stack section)',
    ]);
    expect(detectChecks(agentsOnly)).toEqual([
      { name: 'typecheck', command: 'bun run typecheck', source: 'AGENTS.md Health Stack' },
      { name: 'lint', command: 'bun run lint', source: 'AGENTS.md Health Stack' },
    ]);
    expect(detectLocalTestRunner(agentsOnly)).toEqual({
      command: 'bun test',
      source: 'AGENTS.md Health Stack',
      kind: 'manifest-script',
    });

    const agentsCrlf = mk('gstack-checks-agents-crlf-', { 'AGENTS.md': customStack.replace(/\n/g, '\r\n') });
    expect(healthDimensions(agentsCrlf, { PATH: '', HOME: bareHome }).checks).toEqual(agentsHealth.checks);

    // 2. CLAUDE.md-only control detects all 3/3 commands identically with CLAUDE.md Health Stack source.
    const claudeOnly = mk('gstack-checks-claude-only-', { 'CLAUDE.md': customStack });
    const claudeHealth = healthDimensions(claudeOnly, { PATH: '', HOME: bareHome });
    expect(claudeHealth.checks).toEqual([
      { dimension: 'typecheck', command: 'bun run typecheck', source: 'CLAUDE.md Health Stack' },
      { dimension: 'lint', command: 'bun run lint', source: 'CLAUDE.md Health Stack' },
      { dimension: 'test', command: 'bun test', source: 'CLAUDE.md Health Stack' },
    ]);
    expect(claudeHealth.missing).toEqual([
      { dimension: 'deadcode', reason: 'not in the CLAUDE.md Health Stack section' },
      { dimension: 'shell', reason: 'not in the CLAUDE.md Health Stack section' },
      { dimension: 'gbrain', reason: 'not in the CLAUDE.md Health Stack section' },
    ]);
    expect(healthCli(claudeOnly)).toEqual([
      'DIMENSION typecheck bun run typecheck  (CLAUDE.md Health Stack)',
      'DIMENSION lint bun run lint  (CLAUDE.md Health Stack)',
      'DIMENSION test bun test  (CLAUDE.md Health Stack)',
      'DIMENSION deadcode none  (not in the CLAUDE.md Health Stack section)',
      'DIMENSION shell none  (not in the CLAUDE.md Health Stack section)',
      'DIMENSION gbrain none  (not in the CLAUDE.md Health Stack section)',
    ]);
    expect(detectChecks(claudeOnly).map(c => [c.name, c.source])).toEqual([
      ['typecheck', 'CLAUDE.md Health Stack'],
      ['lint', 'CLAUDE.md Health Stack'],
    ]);
    expect(detectLocalTestRunner(claudeOnly)?.source).toBe('CLAUDE.md Health Stack');

    // 3. GEMINI.md-only repo detects commands when neither CLAUDE.md nor AGENTS.md has Health Stack.
    const geminiOnly = mk('gstack-checks-gemini-only-', { 'GEMINI.md': customStack });
    expect(healthDimensions(geminiOnly, { PATH: '', HOME: bareHome }).checks).toEqual([
      { dimension: 'typecheck', command: 'bun run typecheck', source: 'GEMINI.md Health Stack' },
      { dimension: 'lint', command: 'bun run lint', source: 'GEMINI.md Health Stack' },
      { dimension: 'test', command: 'bun test', source: 'GEMINI.md Health Stack' },
    ]);

    // 4. Precedence when multiple files exist: CLAUDE.md > AGENTS.md > GEMINI.md.
    const bothHaveStack = mk('gstack-checks-both-stack-', {
      'CLAUDE.md': '## Health Stack\n- typecheck: tsc --noEmit\n- test: npm test\n',
      'AGENTS.md': '## Health Stack\n- typecheck: bun run typecheck\n- lint: bun run lint\n- test: bun test\n',
      'GEMINI.md': '## Health Stack\n- lint: ruff check .\n',
    });
    expect(healthDimensions(bothHaveStack, { PATH: '', HOME: bareHome }).checks).toEqual([
      { dimension: 'typecheck', command: 'tsc --noEmit', source: 'CLAUDE.md Health Stack' },
      { dimension: 'test', command: 'npm test', source: 'CLAUDE.md Health Stack' },
    ]);
    expect(healthCli(bothHaveStack).slice(0, 2)).toEqual([
      'DIMENSION typecheck tsc --noEmit  (CLAUDE.md Health Stack)',
      'DIMENSION test npm test  (CLAUDE.md Health Stack)',
    ]);
    expect(detectChecks(bothHaveStack)).toEqual([
      { name: 'typecheck', command: 'tsc --noEmit', source: 'CLAUDE.md Health Stack' },
    ]);
    expect(detectLocalTestRunner(bothHaveStack)).toEqual({
      command: 'npm test',
      source: 'CLAUDE.md Health Stack',
      kind: 'manifest-script',
    });

    const agentsOverGemini = mk('gstack-checks-agents-over-gemini-', {
      'AGENTS.md': '## Health Stack\n- lint: eslint .\n',
      'GEMINI.md': '## Health Stack\n- lint: ruff check .\n',
    });
    expect(healthDimensions(agentsOverGemini, { PATH: '', HOME: bareHome }).checks).toEqual([
      { dimension: 'lint', command: 'eslint .', source: 'AGENTS.md Health Stack' },
    ]);

    // When CLAUDE.md exists without a Health Stack section, fall through to AGENTS.md's Health Stack.
    const claudeWithoutStack = mk('gstack-checks-claude-no-stack-', {
      'CLAUDE.md': '# Project notes\n\n## Architecture\n- Keep it simple.\n',
      'AGENTS.md': customStack,
    });
    expect(healthDimensions(claudeWithoutStack, { PATH: '', HOME: bareHome }).checks).toEqual(agentsHealth.checks);
    expect(detectChecks(claudeWithoutStack).map(c => c.source)).toEqual(['AGENTS.md Health Stack', 'AGENTS.md Health Stack']);
    expect(detectLocalTestRunner(claudeWithoutStack)?.source).toBe('AGENTS.md Health Stack');

    // An explicit empty Health Stack in CLAUDE.md still wins over AGENTS.md and disables auto-detection.
    const claudeEmptyStack = mk('gstack-checks-claude-empty-stack-', {
      'CLAUDE.md': '## Health Stack\n\nNo health tools configured.\n',
      'AGENTS.md': customStack,
      'tsconfig.json': '{}',
    });
    const claudeEmptyRes = healthDimensions(claudeEmptyStack, { PATH: '', HOME: bareHome });
    expect(claudeEmptyRes.checks).toEqual([]);
    expect(claudeEmptyRes.missing[0].reason).toBe('the CLAUDE.md Health Stack section has no "- key: command" rows');

    // CLAUDE.md gstack:verify: keeps top authority over AGENTS.md Health Stack in detectChecks / detectLocalTestRunner.
    const claudeVerifyWithAgents = mk('gstack-checks-verify-over-agents-', {
      'CLAUDE.md': '<!-- gstack:verify: npm run verify -->\n',
      'AGENTS.md': customStack,
    });
    expect(detectChecks(claudeVerifyWithAgents)).toEqual([
      { name: 'verify', command: 'npm run verify', source: 'CLAUDE.md gstack:verify:' },
    ]);
    expect(detectLocalTestRunner(claudeVerifyWithAgents)).toBeNull();

    // 5. Empty or unrelated AGENTS.md without Health Stack falls through cleanly to auto-detection / manifests.
    for (const [label, body] of [
      ['empty', ''],
      ['unrelated', '# Agents\n\n## Conventions\n- Run tests before pushing.\n'],
      ['split-heading', '## \nHealth Stack\n- lint: nope\n'],
    ] as const) {
      const fallthrough = mk(`gstack-checks-agents-${label}-`, {
        'AGENTS.md': body,
        'tsconfig.json': '{}',
        'package.json': JSON.stringify({ scripts: { lint: 'eslint .', test: 'vitest run' } }),
      });
      expect(findHealthStackFile(fallthrough)).toBeNull();
      const h = healthDimensions(fallthrough, { PATH: '', HOME: bareHome });
      expect(h.checks).toEqual([
        { dimension: 'typecheck', command: 'tsc --noEmit', source: 'tsconfig.json' },
        { dimension: 'test', command: 'vitest run', source: 'package.json' },
      ]);
      expect(detectChecks(fallthrough).map(c => [c.name, c.source])).toEqual([['lint', 'package.json']]);
      expect(detectLocalTestRunner(fallthrough)).toEqual({
        command: 'npm run test',
        source: 'package.json',
        body: 'vitest run',
        kind: 'manifest-script',
      });
    }

    // Empty Health Stack section in AGENTS.md turns auto-detection off and names AGENTS.md in the reason.
    const agentsEmptyStack = mk('gstack-checks-agents-empty-stack-', {
      'AGENTS.md': '## Health Stack\n\nNo tools configured.\n',
      'tsconfig.json': '{}',
    });
    const agentsEmptyRes = healthDimensions(agentsEmptyStack, { PATH: '', HOME: bareHome });
    expect(agentsEmptyRes.checks).toEqual([]);
    expect(agentsEmptyRes.missing[0].reason).toBe('the AGENTS.md Health Stack section has no "- key: command" rows');

    // /health Step 1 recognizes any host's '<file> Health Stack' source rather than hardcoding CLAUDE.md Health Stack.
    for (const rel of ['health/SKILL.md.tmpl', 'health/SKILL.md']) {
      const skill = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(skill).toContain("no line's source ends with `Health Stack`");
      expect(skill).not.toContain("no line's source is `CLAUDE.md Health Stack`");
    }
  });
});

describe('testVerdict', () => {
  // Value: protects=only a pregate pass is green; fails_when=an unmapped file, a zero-run selection, a stall or an incomplete run reads
  //   PASS; why_new=the mapping is new; seam=pregate's CheckResult codes; no_claim=pregate's own classification
  test('maps pregate lanes results without a false green', () => {
    const r = (x: Partial<CheckResult>): CheckResult => ({ id: 'lanes', stage: 'tests', status: 'pass', inputs: {}, ...x } as CheckResult);
    expect(testVerdict(r({ status: 'fail', code: 'PREGATE_NO_LANE', detail: '1 touched file(s) with no test lane: a.js' })).verdict).toBe('UNMAPPED');
    expect(testVerdict(r({ status: 'warn', code: 'PREGATE_NO_POLICY', detail: 'x' })).verdict).toBe('UNMAPPED');
    expect(testVerdict(r({ status: 'fail', code: 'PREGATE_LANE_FAILED', detail: 'ZERO-RUN: the runner reported 0 tests' })).verdict).toBe('ZERO_RUN');
    expect(testVerdict(r({ status: 'incomplete', code: 'PREGATE_STALLED', detail: 'stalled' })).verdict).toBe('TIMEOUT');
    expect(testVerdict(r({ status: 'incomplete', code: 'PREGATE_INCOMPLETE', detail: 'no test runner detected' })).verdict).toBe('INCOMPLETE');
    expect(testVerdict(r({ status: 'incomplete', cause: 'environment', detail: 'not on PATH' } as Partial<CheckResult>)).verdict).toBe('ENV');
    const owed = testVerdict(r({ status: 'requires-remote', remote: [{ lane: 'windows.yml/windows-shard', receipt: null } as any] }));
    expect([owed.verdict, owed.notCovered]).toEqual(['PASS', ['windows.yml/windows-shard']]);
    const remoteOnly = testVerdict(r({ status: 'requires-remote', deferredOnly: true, remote: [{ lane: 'windows.yml/windows-shard', receipt: null } as any], detail: 'no local lane; 1 requires-remote obligation(s)' }));
    expect([remoteOnly.verdict, remoteOnly.notCovered]).toEqual(['DEFERRED', ['windows.yml/windows-shard']]);
    const deferredOnly = testVerdict(r({ status: 'pass', deferred: ['tests/live/**'], deferredOnly: true, detail: 'no local lane; 0 requires-remote obligation(s); 1 test file(s) in declared test trees not run here (CI tier: tests/live/**)' }));
    expect([deferredOnly.verdict, deferredOnly.notCovered]).toEqual(['DEFERRED', ['tests/live/**']]);
    expect(deferredOnly.detail).toContain('not run here');
    expect(deferredOnly.detail).toContain('tests/live/**');
    const mixed = testVerdict(r({ status: 'pass', deferred: ['tests/live/**'], detail: '1 tests ran in 1 file(s), exit 0' }));
    expect([mixed.verdict, mixed.notCovered]).toEqual(['PASS', ['tests/live/**']]);
    const unsupportedOnly = testVerdict(r({ status: 'pass', unsupported: ['test/resize_test.py'], unsupportedOnly: true, detail: 'no selected file is one the declared runner can run' }));
    expect([unsupportedOnly.verdict, unsupportedOnly.notCovered, unsupportedOnly.unsupported]).toEqual(['INCOMPLETE', ['test/resize_test.py'], ['test/resize_test.py']]);
    const unsupportedPlusDeferred = testVerdict(r({ status: 'pass', deferred: ['tests/live/**'], unsupported: ['test/resize_test.py'], unsupportedOnly: true, detail: 'no selected file is one the declared runner can run' }));
    expect([unsupportedPlusDeferred.verdict, unsupportedPlusDeferred.notCovered, unsupportedPlusDeferred.unsupported]).toEqual(['INCOMPLETE', ['test/resize_test.py', 'tests/live/**'], ['test/resize_test.py']]);
    const mixedUnsupported = testVerdict(r({ status: 'pass', unsupported: ['test/resize_test.py'], detail: '1 tests ran in 1 file(s), exit 0; 1 selected file(s) the declared runner cannot run' }));
    expect([mixedUnsupported.verdict, mixedUnsupported.notCovered, mixedUnsupported.unsupported]).toEqual(['PASS', ['test/resize_test.py'], ['test/resize_test.py']]);
    const warnUnsupportedOnly = testVerdict(r({ status: 'warn', code: 'PREGATE_NO_LANE', unsupported: ['test/resize_test.py'], unsupportedOnly: true, detail: 'no selected file is one the declared runner can run; 1 touched file(s) with no test lane: lib/orphan.ts' }));
    expect([warnUnsupportedOnly.verdict, warnUnsupportedOnly.notCovered, warnUnsupportedOnly.unsupported]).toEqual(['INCOMPLETE', ['test/resize_test.py'], ['test/resize_test.py']]);
    const noPolicyUnsupportedOnly = testVerdict(r({ status: 'warn', code: 'PREGATE_NO_POLICY', unsupported: ['test/resize_test.py'], unsupportedOnly: true, detail: 'no selected file is one the declared runner can run' }));
    expect([noPolicyUnsupportedOnly.verdict, noPolicyUnsupportedOnly.notCovered, noPolicyUnsupportedOnly.unsupported]).toEqual(['INCOMPLETE', ['test/resize_test.py'], ['test/resize_test.py']]);
    const warnMixedUnsupported = testVerdict(r({ status: 'warn', code: 'PREGATE_NO_LANE', unsupported: ['test/resize_test.py'], detail: '1 tests ran; 1 touched file(s) with no test lane' }));
    expect([warnMixedUnsupported.verdict, warnMixedUnsupported.notCovered, warnMixedUnsupported.unsupported]).toEqual(['UNMAPPED', ['test/resize_test.py'], ['test/resize_test.py']]);
  });
});

describe('parseSummary skipped vs executed', () => {
  // Value: protects=all-skipped and todo-only outputs across Node, Bun, Jest, and Vitest report executed=0 with exact skipped count,
  //   while mixed pass/fail+skip outputs count only executed passes+failures and bare # tests 0 stays executed=0, skipped=0;
  //   fails_when=totals include skips/todos or skipped/todo segments break Jest/Vitest regexes; seam=parseSummary
  test('separates executed from skipped across Node, Bun, Jest, and Vitest while preserving bare # tests 0', () => {
    expect(parseSummary('# tests 0')).toEqual({ executed: 0, skipped: 0, failed: 0 });
    expect(parseSummary('ℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0\nℹ duration_ms 8.1')).toEqual({ executed: 0, skipped: 1, failed: 0 });
    expect(parseSummary('# tests 2\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 1')).toEqual({ executed: 0, skipped: 2, failed: 0 });
    expect(parseSummary('ℹ tests 3\nℹ suites 0\nℹ pass 1\nℹ fail 1\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0')).toEqual({ executed: 2, skipped: 1, failed: 1 });
    expect(parseSummary(' 0 pass\n 1 skip\n 0 fail\nRan 1 test across 1 file. [4.00ms]', 'bun test {files}')).toEqual({ executed: 0, skipped: 1, failed: 0 });
    expect(parseSummary(' 0 pass\n 2 todo\n 0 fail\nRan 2 tests across 1 file. [2.00ms]', 'bun test {files}')).toEqual({ executed: 0, skipped: 2, failed: 0 });
    expect(parseSummary(' 1 pass\n 1 skip\n 1 todo\n 0 fail\n 1 expect() calls\nRan 3 tests across 1 file. [5.00ms]', 'bun test {files}')).toEqual({ executed: 1, skipped: 2, failed: 0 });
    expect(parseSummary(' 0 pass\n 1 skip\n 1 fail\nRan 2 tests across 1 file. [5.00ms]', 'bun test {files}')).toEqual({ executed: 1, skipped: 1, failed: 1 });
    expect(parseSummary('Tests:       3 skipped, 3 total')).toEqual({ executed: 0, skipped: 3, failed: 0 });
    expect(parseSummary('Tests:       2 todo, 2 total')).toEqual({ executed: 0, skipped: 2, failed: 0 });
    expect(parseSummary('Tests:       1 failed, 2 skipped, 1 todo, 5 passed, 9 total')).toEqual({ executed: 6, skipped: 3, failed: 1 });
    expect(parseSummary('Tests:       0 total')).toEqual({ executed: 0, skipped: 0, failed: 0 });
    expect(parseSummary('      Tests  3 skipped (3)')).toEqual({ executed: 0, skipped: 3, failed: 0 });
    expect(parseSummary('      Tests  1 skipped | 2 todo (3)')).toEqual({ executed: 0, skipped: 3, failed: 0 });
    expect(parseSummary('      Tests  1 failed | 2 skipped | 3 passed (6)')).toEqual({ executed: 4, skipped: 2, failed: 1 });
    expect(parseSummary('      Tests  2 passed | 1 skipped | 1 todo (4)')).toEqual({ executed: 2, skipped: 2, failed: 0 });
    expect(parseSummary('      Tests  no tests')).toEqual({ executed: 0, skipped: 0, failed: 0 });
    expect(parseSummary('===== 3 skipped in 0.05s =====')).toEqual({ executed: 0, skipped: 3, failed: 0 });
    expect(parseSummary('===== 1 failed, 2 passed, 3 skipped in 0.1s =====')).toEqual({ executed: 3, skipped: 3, failed: 1 });
    expect(parseSummary('===== 3 xfailed in 0.10s =====')).toEqual({ executed: 3, skipped: 0, failed: 0 });
    expect(parseSummary('===== 1 passed, 1 xfailed, 1 xpassed, 1 skipped in 0.10s =====')).toEqual({ executed: 3, skipped: 1, failed: 0 });
    // CRLF line endings must not split summary blocks into false executed counts.
    expect(parseSummary('ℹ tests 2\r\nℹ suites 0\r\nℹ pass 0\r\nℹ fail 0\r\nℹ cancelled 0\r\nℹ skipped 2\r\nℹ todo 0\r\n')).toEqual({ executed: 0, skipped: 2, failed: 0 });
    expect(parseSummary(' 0 pass\r\n 1 skip\r\n 0 fail\r\nRan 1 test across 1 file. [4.00ms]\r\n', 'bun test {files}')).toEqual({ executed: 0, skipped: 1, failed: 0 });
    // Bun snapshot summary lines must not hide pass/fail/skip counts above them.
    expect(parseSummary(' 0 pass\n 1 skip\n 0 fail\n snapshots: +1 added\nRan 1 test across 1 file. [4.00ms]', 'bun test {files}')).toEqual({ executed: 0, skipped: 1, failed: 0 });
    expect(parseSummary(' 1 pass\n 1 skip\n 1 todo\n 1 fail\n snapshots: +1 added\nRan 4 tests across 1 file. [4.00ms]', 'bun test {files}')).toEqual({ executed: 2, skipped: 2, failed: 1 });
    // Multi-suite scripts combine complete summaries so a passing second suite never erases an earlier failure.
    expect(parseSummary('ℹ tests 1\nℹ pass 0\nℹ fail 1\nℹ skipped 0\nℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ skipped 0')).toEqual({ executed: 2, skipped: 0, failed: 1 });
    expect(parseSummary('ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ skipped 0\nℹ tests 1\nℹ pass 0\nℹ fail 0\nℹ skipped 1')).toEqual({ executed: 1, skipped: 1, failed: 0 });
    expect(parseSummary(' 0 pass\n 1 fail\nRan 1 test across 1 file.\n 1 pass\n 0 fail\nRan 1 test across 1 file.', 'bun test {files}')).toEqual({ executed: 2, skipped: 0, failed: 1 });
    // Quiet pytest summaries (pytest -q, including failure-only runs without passed counts) and declared-runner precedence over nested output.
    expect(parseSummary('F\n1 failed in 0.01s\nteardown', 'pytest -q {files}; echo teardown')).toEqual({ executed: 1, skipped: 0, failed: 1 });
    expect(parseSummary('1 failed, 2 passed, 1 warning in 0.12s (0:00:00)', 'pytest -q {files}')).toEqual({ executed: 3, skipped: 0, failed: 1 });
    expect(parseSummary('3 skipped in 0.01s', 'pytest -q {files}')).toEqual({ executed: 0, skipped: 3, failed: 0 });
    expect(parseSummary('1 error in 0.02s', 'python3 -m pytest -q {files}')).toEqual({ executed: 1, skipped: 0, failed: 1 });
    expect(parseSummary(' 0 pass\n 1 fail\nRan 1 test across 1 file.\n======= 1 passed in 0.10s =======', 'pytest -s {files}')).toEqual({ executed: 1, skipped: 0, failed: 0 });
    expect(parseSummary('1 failed in 0.01s\n 1 pass\n 0 fail\nRan 1 test across 1 file.', 'bun test {files}')).toEqual({ executed: 1, skipped: 0, failed: 0 });
    // Compound runners combine all explicitly named suites, and bordered pytest blocks never suppress outer quiet footers.
    expect(parseSummary(' 0 pass\n 1 fail\nRan 1 test across 1 file.\nℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ skipped 0', 'bun test {files}; node --test test/extra.test.cjs; echo done')).toEqual({ executed: 2, skipped: 0, failed: 1 });
    expect(parseSummary('==== 1 passed in 0.03s ====\n1 failed in 0.02s\nteardown', 'pytest -q {files}; echo teardown')).toEqual({ executed: 2, skipped: 0, failed: 1 });
  });
});

describe('quickLine', () => {
  // Value: protects=the pre-commit line is red on a zero-run, incomplete or timed-out check and never green when nothing reached a
  //   result; fails_when=ZERO_RUN/INCOMPLETE/TIMEOUT leave the red set, or an all-ENV run reads VERIFY PASS; why_new=the fixture test only
  //   reaches PASS, FAIL and UNMAPPED; seam=none; no_claim=the wording after the VERIFY token
  test('classifies red, not-run and passed outcomes', () => {
    const o = (name: string, verdict: Outcome['verdict']): Outcome => ({ name, verdict, ms: 100, detail: 'exit 1', lines: [] });
    expect(quickLine([o('typecheck', 'ENV'), o('tests', 'ENV')])).toEqual({ red: [], line: 'VERIFY skipped: nothing ran to a result (typecheck ENV, tests ENV)' });
    expect(quickLine([o('typecheck', 'PASS'), o('tests', 'TIMEOUT')]).line).toBe('VERIFY FAIL: tests TIMEOUT');
    expect(quickLine([o('typecheck', 'ENV'), o('tests', 'TIMEOUT')]).red.map(r => r.name)).toEqual(['tests']);
    expect(quickLine([]).line).toBe('VERIFY skipped: nothing ran to a result (no checks)');
    expect(quickLine([o('typecheck', 'PASS'), o('tests', 'ZERO_RUN')]).line).toMatch(/^VERIFY FAIL: tests ZERO_RUN/);
    expect(quickLine([o('tests', 'INCOMPLETE')]).red.map(r => r.name)).toEqual(['tests']);
    expect(quickLine([o('typecheck', 'FAIL')]).line).toBe('VERIFY FAIL: typecheck exit 1');
    expect(quickLine([o('typecheck', 'PASS'), o('tests', 'TOO_BROAD')]).line).toBe('VERIFY PASS: typecheck in 0.2s (not run: tests TOO_BROAD)');
    const defTests: Outcome = { name: 'tests', verdict: 'DEFERRED', ms: 100, detail: 'not run here', lines: [], notCovered: ['tests/live/**'] };
    expect(quickLine([defTests])).toEqual({ red: [], line: 'VERIFY skipped: nothing ran to a result (tests DEFERRED (not run here: tests/live/**))' });
    expect(quickLine([o('typecheck', 'PASS'), defTests]).line).toBe('VERIFY PASS: typecheck in 0.2s (not run: tests DEFERRED (not run here: tests/live/**))');
    const mixedPass: Outcome = { name: 'tests', verdict: 'PASS', ms: 100, detail: '1 tests ran', lines: [], notCovered: ['tests/live/**'] };
    expect(quickLine([o('typecheck', 'PASS'), mixedPass]).line).toBe('VERIFY PASS: typecheck, tests in 0.2s (not run here: tests/live/**)');
    const unsupportedInc: Outcome = { name: 'tests', verdict: 'INCOMPLETE', ms: 100, detail: 'no selected file', lines: [], notCovered: ['test/resize_test.py'], unsupported: ['test/resize_test.py'] };
    expect(quickLine([unsupportedInc]).line).toBe('VERIFY FAIL: tests INCOMPLETE (unsupported by declared runner: test/resize_test.py)');
    const mixedUnsupPass: Outcome = { name: 'tests', verdict: 'PASS', ms: 100, detail: '1 tests ran', lines: [], notCovered: ['test/resize_test.py'], unsupported: ['test/resize_test.py'] };
    expect(quickLine([mixedUnsupPass]).line).toBe('VERIFY PASS: tests in 0.1s (not run here (unsupported by declared runner): test/resize_test.py)');
    const mixedBothPass: Outcome = { name: 'tests', verdict: 'PASS', ms: 100, detail: '1 tests ran', lines: [], notCovered: ['test/resize_test.py', 'tests/live/**'], unsupported: ['test/resize_test.py'] };
    expect(quickLine([mixedBothPass]).line).toBe('VERIFY PASS: tests in 0.1s (not run here: tests/live/**; not run here (unsupported by declared runner): test/resize_test.py)');
    // mergeTestOutcomes preserves PASS+DEFERRED -> PASS with notCovered and DEFERRED+DEFERRED -> DEFERRED.
    const mergedPassDef = mergeTestOutcomes(o('tests', 'PASS'), defTests, 20);
    expect([mergedPassDef.verdict, mergedPassDef.notCovered]).toEqual(['PASS', ['tests/live/**']]);
    const mergedDefDef = mergeTestOutcomes(defTests, { ...defTests, notCovered: ['apps/web/e2e/**'] }, 20);
    expect([mergedDefDef.verdict, mergedDefDef.notCovered]).toEqual(['DEFERRED', ['apps/web/e2e/**', 'tests/live/**']]);
  });
});

describe('gstack-checks on a fixture repo', () => {
  // Value: protects=nothing runs before consent, including pregate's selection manifest command, and any change to a check or a
  //   selection command needs consent again; fails_when=an untrusted or edited command executes; why_new=the boundary is new;
  //   seam=the fixture's selection command writes a marker when it runs; no_claim=the trust grant log's contents
  // #4407: an agent app that starts every session in a fresh git worktree asked for trust every time.
  test('trust covers every worktree of the repository while the command set matches', () => {
    const s = setup();
    expect(s.checks(['trust']).status).toBe(0);
    const wt = path.join(s.repo.root, 'wt-two');
    s.repo.git('worktree', 'add', '-q', wt, '-b', 'scratch');
    const inWorktree = (args: string[]) => runBin(s.repo, 'gstack-checks', [...args, '--base', 'main'], { SELECTION_MARK: s.mark }, wt);
    expect(inWorktree(['detect']).out).toContain('TRUST trusted');
    write(wt, 'package.json', JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test test/*.test.js', typecheck: 'node scripts/other.js' } }, null, 2) + '\n');
    expect(inWorktree(['detect']).out).toContain('TRUST untrusted');
    expect(s.checks(['detect']).out).toContain('TRUST trusted');
  });

  test('a folder whose .git file points at a trusted repository, without being its worktree, still asks', () => {
    const s = setup();
    expect(s.checks(['trust']).status).toBe(0);
    const forged = path.join(s.repo.root, 'forged');
    fs.cpSync(s.repo.work, forged, { recursive: true, filter: src => path.basename(src) !== '.git' });
    fs.writeFileSync(path.join(forged, '.git'), `gitdir: ${path.join(s.repo.work, '.git')}\n`);
    expect(runBin(s.repo, 'gstack-checks', ['detect', '--base', 'main'], { SELECTION_MARK: s.mark }, forged).out).toContain('TRUST untrusted');
  });

  test('consent covers the checks and the selection manifest commands', () => {
    const s = setup();
    commit(s.repo, { 'lib/util.js': 'exports.add = (a, b) => b + a;\n' });
    const refused = run(s);
    expect(refused.status).toBe(3);
    expect(refused.err).toContain('CHECKS_CONSENT_REQUIRED');
    expect(fs.existsSync(s.mark)).toBe(false);
    expect(s.checks(['detect']).out).toContain('TRUST untrusted');
    expect(fs.existsSync(s.mark)).toBe(false);
    expect(s.checks(['trust']).status).toBe(0);
    const green = run(s);
    expect(green.out).toContain('CHECK typecheck PASS');
    expect(green.out).toContain('CHECK tests PASS');
    expect(green.status).toBe(0);
    expect(s.checks(['status']).out).toMatch(/^READY_FOR_SHIP tree=\w+ checks=typecheck,tests not_covered=/);
    // A changed check command needs consent again.
    write(s.repo.work, 'package.json', JSON.stringify({ name: 'fixture', scripts: { typecheck: 'node scripts/typecheck.js --strict' } }) + '\n');
    expect(run(s).status).toBe(3);
    expect(s.checks(['status']).out).toStartWith('NOT_READY');
    s.repo.git('checkout', '-q', '--', 'package.json');
    // A selection manifest command changed on the base needs consent before anything executes.
    s.repo.git('checkout', '-q', 'main');
    write(s.repo.work, '.gstack/pregate.json', JSON.stringify({ ...BASE_PREGATE, selection: { 'windows.yml/windows-shard': 'node scripts/windows-list.js --changed' }, dependencies: { ...BASE_PREGATE.dependencies, 'scripts/**': [], 'package.json': [] } }, null, 2) + '\n');
    s.repo.git('commit', '-q', '-am', 'policy');
    s.repo.git('push', '-q', 'origin', 'main');
    s.repo.git('checkout', '-q', 'feature');
    fs.rmSync(s.mark, { force: true });
    const again = run(s);
    expect(again.status).toBe(3);
    expect(fs.existsSync(s.mark)).toBe(false);
  }, 60_000);

  // Value: protects=a source change that breaks an untouched test is a red to fix, not a pre-existing one; an unmapped file and a
  //   zero-run selection are never green; status never reports ready from a red or stale run; fails_when=any of those reads green;
  //   why_new=the verdicts are new; seam=pregate's real selection and runner; no_claim=output wording beyond the verdict tokens
  test('reds, unmapped and status', () => {
    const s = setup();
    expect(s.checks(['trust']).status).toBe(0);
    expect(s.checks(['status']).out).toStartWith('NOT_READY');
    commit(s.repo, { 'lib/util.js': 'exports.add = (a, b) => a - b;\n' });
    const red = run(s);
    expect(red.status).toBe(1);
    expect(red.out).toContain('CHECK tests FAIL');
    expect(s.checks(['status']).out).toContain('tests=FAIL');
    write(s.repo.work, 'lib/util.js', 'exports.add = (a, b) => a + b; // TYPE_ERROR\n');
    const typeRed = run(s, '--only', 'typecheck');
    expect(typeRed.out).toContain('CHECK typecheck FAIL');
    expect(typeRed.out).toContain('| lib/util.js: TYPE_ERROR');
    write(s.repo.work, 'lib/util.js', 'exports.add = (a, b) => a + b;\n');
    write(s.repo.work, 'lib/orphan.js', 'exports.lonely = () => 2;\n');
    const unmapped = run(s);
    expect(unmapped.out).toContain('CHECK tests UNMAPPED');
    expect(unmapped.status).toBe(1);
    s.repo.git('checkout', '-q', '--', 'lib/orphan.js');
    expect(run(s).status).toBe(0);
    expect(s.checks(['status']).status).toBe(0);
    write(s.repo.work, 'README.md', '# changed after the run\n');
    expect(s.checks(['status']).out).toContain('the last run was at');
  }, 60_000);

  // Value: protects=two --only runs at one tree add up to READY, and a tree that changes during a run is never green; bad arguments
  //   run nothing; fails_when=a partial rerun drops the other verdicts, a run that edited the tree reads PASS, or an unknown --only name
  //   is ignored; why_new=the ledger merge and tree re-check are new; seam=a declared check that writes a file; no_claim=signals
  test('partial runs, a tree moved mid-run and argument errors', () => {
    const s = setup();
    expect(s.checks(['trust']).status).toBe(0);
    commit(s.repo, { 'lib/util.js': 'exports.add = (a, b) => b + a;\n' });
    expect(run(s, '--only', 'typecheck').status).toBe(0);
    expect(s.checks(['status']).out).toContain('tests=not run');
    expect(run(s, '--only', 'tests').status).toBe(0);
    expect(s.checks(['status']).out).toStartWith('READY_FOR_SHIP');
    expect(run(s, '--only', 'nope').status).toBe(64);
    expect(run(s, '--timeout', '0').status).toBe(64);
    expect(s.checks(['--base']).status).toBe(64);
    write(s.repo.work, 'CLAUDE.md', 'gstack:verify: node -e "require(\'fs\').writeFileSync(\'touched.txt\', \'x\')"\n');
    commit(s.repo, {});
    expect(s.checks(['trust']).status).toBe(0);
    const moved = run(s, '--only', 'verify');
    expect(moved.out).toContain('CHECK verify INCOMPLETE');
    expect(moved.status).toBe(1);
  }, 60_000);

  // Value: protects=the pass Claude Code triggers before a commit never asks for consent, never stops on a missing remote and ends
  //   with one VERIFY line, red only on a real failure; fails_when=an untrusted command runs, a no-remote repo exits non-zero, an
  //   unmapped file blocks a commit, or the off switch still runs checks; why_new=quick is new (GST-3150); seam=pregate's real
  //   selection and the fixture's selection marker; no_claim=the wording after the VERIFY token
  test('quick: the pre-commit pass skips instead of stopping and ends with one line', () => {
    const s = setup();
    const quick = (env: Record<string, string> = {}) => s.checks(['quick'], env);
    const last = (out: string) => out.trim().split('\n').at(-1) ?? '';
    commit(s.repo, { 'lib/util.js': 'exports.add = (a, b) => b + a;\n' });
    const untrusted = quick();
    expect(untrusted.status).toBe(0);
    expect(untrusted.out).toMatch(/^VERIFY skipped: .*not trusted/);
    expect(fs.existsSync(s.mark)).toBe(false);
    expect(s.checks(['trust']).status).toBe(0);
    const green = quick();
    expect(green.status).toBe(0);
    expect(last(green.out)).toMatch(/^VERIFY PASS: typecheck, tests in [\d.]+s$/);
    write(s.repo.work, 'lib/util.js', 'exports.add = (a, b) => a - b;\n');
    const red = quick();
    expect(red.status).toBe(1);
    expect(last(red.out)).toMatch(/^VERIFY FAIL: tests /);
    write(s.repo.work, 'lib/util.js', 'exports.add = (a, b) => b + a;\n');
    write(s.repo.work, 'lib/orphan.js', 'exports.lonely = () => 2;\n');
    const unmapped = quick();
    expect(unmapped.status).toBe(0);
    expect(last(unmapped.out)).toMatch(/^VERIFY PASS: typecheck in [\d.]+s \(not run: tests UNMAPPED\)$/);
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-noremote-'));
    dirs.push(bare);
    expect(spawnSync('git', ['init', '-q'], { cwd: bare, timeout: 30_000 }).status).toBe(0);
    write(bare, 'calc.py', 'def add(a, b):\n    return a + b\n');
    const noRemote = runBin(s.repo, 'gstack-checks', ['quick'], {}, bare);
    expect(noRemote.status).toBe(0);
    expect(noRemote.out).toMatch(/^VERIFY skipped: no origin\/\S+ to compare against .*\(POLICY_SOURCE_UNAVAILABLE\)\n$/);
    fs.appendFileSync(path.join(s.repo.env.GSTACK_HOME, 'config.yaml'), 'verify_before_commit: off\n');
    const retired = quick();
    expect(retired.status).toBe(0);
    expect(last(retired.out)).toMatch(/^VERIFY PASS: /);
  }, 60_000);

  // Value: protects=a check that times out fails the pre-commit pass, and the pass ends with its line inside its --timeout, so a
  //   10-minute Bash call always sees it; fails_when=a timed-out check reads VERIFY PASS (not run), or each check gets the whole
  //   --timeout again; why_new=GST-3201; seam=the real quick pass on the fixture repo with a typecheck that never exits; no_claim=
  //   Claude Code's own Bash limit
  test('quick: a timeout is a red, and --timeout bounds the whole pass', () => {
    const s = setup();
    commit(s.repo, { 'lib/util.js': 'exports.add = (a, b) => b + a;\n' });
    expect(s.checks(['trust']).status).toBe(0);
    write(s.repo.work, 'scripts/typecheck.js', 'setTimeout(() => {}, 30000);\n');
    const started = Date.now();
    const slow = s.checks(['quick', '--timeout', '3']);
    expect(slow.status).toBe(1);
    expect(slow.out.trim().split('\n').at(-1)).toMatch(/^VERIFY FAIL: typecheck TIMEOUT, tests TIMEOUT/);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);

  // Value: protects=a selection that runs zero tests is not green; fails_when=exit 0 with no test counted reads PASS; why_new=the
  //   verdict is new; seam=pregate's runner summary (a bats stub printing an empty TAP plan); no_claim=node --test, which counts
  //   each file as a test, so an empty file there is not a zero run
  test('zero-run selection', () => {
    const z = setup('bats {files}');
    expect(z.checks(['trust']).status).toBe(0);
    const stub = path.join(z.repo.root, 'bin-stub');
    fs.mkdirSync(stub, { recursive: true });
    fs.writeFileSync(path.join(stub, 'bats'), "#!/bin/sh\nprintf '1..0\\n'\n", { mode: 0o755 });
    write(z.repo.work, 'test/empty.test.js', "require('../lib/util.js');\n");
    const zero = z.checks(['run', '--only', 'tests'], { PATH: `${stub}:${process.env.PATH ?? ''}` });
    expect(zero.out).toContain('CHECK tests ZERO_RUN');
    expect(zero.status).toBe(1);
  }, 60_000);

  // Value: protects=real Node and Bun all-skipped test files fail as ZERO_RUN across run/quick/status (never PASS),
  //   while removing .skip executes the body and passes, and offline fallback runner rejects skipped-only runs too;
  //   fails_when=runner totals count skipped tests as executed; seam=real node --test, bun test, and gstack-checks CLI
  test('all-skipped Node, Bun, and fallback runner selections fail ZERO_RUN; active tests pass', () => {
    // 1. Real node --test all-skipped vs active control
    const nodeFx = setup('node --test {files}');
    const nodeMark = path.join(nodeFx.repo.root, 'node-marker');
    expect(nodeFx.checks(['trust']).status).toBe(0);
    commit(nodeFx.repo, {
      'test/util.test.js': `const test = require('node:test');\nconst fs = require('node:fs');\ntest.skip('record', () => { fs.writeFileSync(${JSON.stringify(nodeMark)}, 'ran'); });\n`,
    });
    const nodeRun = run(nodeFx);
    expect(nodeRun.status).toBe(1);
    expect(nodeRun.out).toContain('CHECK tests ZERO_RUN');
    expect(nodeRun.out).toContain('1 skipped, 0 executed');
    expect(fs.existsSync(nodeMark)).toBe(false);
    const nodeQuick = nodeFx.checks(['quick']);
    expect(nodeQuick.status).toBe(1);
    expect(nodeQuick.out).toContain('VERIFY FAIL: tests ZERO_RUN');
    expect(nodeFx.checks(['status']).status).toBe(1);
    expect(nodeFx.checks(['status']).out).toContain('tests=ZERO_RUN');
    write(nodeFx.repo.work, 'test/util.test.js', `const test = require('node:test');\nconst fs = require('node:fs');\ntest('record', () => { fs.writeFileSync(${JSON.stringify(nodeMark)}, 'ran'); });\n`);
    expect(run(nodeFx).status).toBe(0);
    expect(fs.existsSync(nodeMark)).toBe(true);

    // 2. Real bun test all-skipped vs active control
    const bunCfg = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const bunFx = setup(`bun --no-env-file --config=${bunCfg} test {files}`);
    const bunMark = path.join(bunFx.repo.root, 'bun-marker');
    expect(bunFx.checks(['trust']).status).toBe(0);
    commit(bunFx.repo, {
      'test/util.test.js': `import { test } from 'bun:test';\nimport * as fs from 'node:fs';\ntest.skip('record', () => { fs.writeFileSync(${JSON.stringify(bunMark)}, 'ran'); });\n`,
    });
    const bunRun = run(bunFx);
    expect(bunRun.status).toBe(1);
    expect(bunRun.out).toContain('CHECK tests ZERO_RUN');
    expect(bunRun.out).toContain('1 skipped, 0 executed');
    expect(fs.existsSync(bunMark)).toBe(false);
    expect(bunFx.checks(['quick']).status).toBe(1);
    expect(bunFx.checks(['status']).out).toContain('tests=ZERO_RUN');
    write(bunFx.repo.work, 'test/util.test.js', `import { test } from 'bun:test';\nimport * as fs from 'node:fs';\ntest('record', () => { fs.writeFileSync(${JSON.stringify(bunMark)}, 'ran'); });\n`);
    expect(run(bunFx).status).toBe(0);
    expect(fs.existsSync(bunMark)).toBe(true);

    // 3. Local-fallback runner (no origin/main): all-skipped Node/Jest/Vitest outputs fail ZERO_RUN, mixed pass+skip passes.
    const fbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-fb-skip-'));
    dirs.push(fbDir);
    const gitEnv = { ...process.env, ...nodeFx.repo.env };
    expect(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: fbDir, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    write(fbDir, 'package.json', JSON.stringify({ name: 'fb', scripts: { test: 'node --test test/skip.test.js' } }) + '\n');
    write(fbDir, 'test/skip.test.js', "const test = require('node:test');\ntest.skip('only skipped', () => {});\n");
    expect(spawnSync('git', ['add', '-A'], { cwd: fbDir, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['commit', '-qm', 'init'], { cwd: fbDir, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    const fbSkip = runBin(nodeFx.repo, 'gstack-checks', ['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1' }, fbDir);
    expect(fbSkip.status).toBe(1);
    expect(fbSkip.out).toContain('CHECK tests ZERO_RUN');
    expect(fbSkip.out).toContain('1 skipped, 0 executed');
    // Local-fallback status and quick must also refuse readiness on all-skipped runs (never READY_LOCAL or READY_FOR_SHIP).
    const fbSkipStatus = runBin(nodeFx.repo, 'gstack-checks', ['status'], { GSTACK_OFFLINE: '1' }, fbDir);
    expect(fbSkipStatus.status).toBe(1);
    expect(fbSkipStatus.out).toStartWith('NOT_READY');
    expect(fbSkipStatus.out).toContain('tests=ZERO_RUN');
    expect(fbSkipStatus.out).not.toMatch(/READY_(?:FOR_SHIP|LOCAL)/);
    expect(runBin(nodeFx.repo, 'gstack-checks', ['trust'], { GSTACK_OFFLINE: '1' }, fbDir).status).toBe(0);
    const fbSkipQuick = runBin(nodeFx.repo, 'gstack-checks', ['quick'], { GSTACK_OFFLINE: '1' }, fbDir);
    expect(fbSkipQuick.status).toBe(1);
    expect(fbSkipQuick.out).toContain('VERIFY FAIL: tests ZERO_RUN');
    // Mixed fail + skip must also fail and never report ready.
    write(fbDir, 'test/skip.test.js', "const test = require('node:test');\nconst assert = require('node:assert');\ntest('fails', () => assert.strictEqual(1, 2));\ntest.skip('skips', () => {});\n");
    const fbFailSkip = runBin(nodeFx.repo, 'gstack-checks', ['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1' }, fbDir);
    expect(fbFailSkip.status).toBe(1);
    expect(fbFailSkip.out).toContain('CHECK tests FAIL');
    const fbFailSkipStatus = runBin(nodeFx.repo, 'gstack-checks', ['status'], { GSTACK_OFFLINE: '1' }, fbDir);
    expect(fbFailSkipStatus.status).toBe(1);
    expect(fbFailSkipStatus.out).toStartWith('NOT_READY');
    expect(fbFailSkipStatus.out).toContain('tests=FAIL');
    expect(fbFailSkipStatus.out).not.toMatch(/READY_(?:FOR_SHIP|LOCAL)/);
    write(fbDir, 'test/skip.test.js', "const test = require('node:test');\ntest('runs', () => {});\ntest.skip('skips', () => {});\n");
    const fbMix = runBin(nodeFx.repo, 'gstack-checks', ['run', '--allow-repo-commands'], { GSTACK_OFFLINE: '1' }, fbDir);
    expect(fbMix.status).toBe(0);
    expect(fbMix.out).toContain('CHECK tests PASS');
    expect(fbMix.out).toContain('1 skipped');
    const fbMixStatus = runBin(nodeFx.repo, 'gstack-checks', ['status'], { GSTACK_OFFLINE: '1' }, fbDir);
    expect(fbMixStatus.status).toBe(0);
    expect(fbMixStatus.out).toStartWith('READY_LOCAL');
  }, 60_000);

  // Value: protects=upgraded verdict rules invalidate pre-upgrade same-tree PASS ledgers in status and selective reruns
  //   without invalidating command trust (commandSet stays identical); fails_when=old unversioned basis stays READY_FOR_SHIP
  //   or carries stale tests=PASS across --only typecheck, or upgrading breaks TRUST trusted; seam=real ledger file & CLI
  test('versioned verdict basis rejects stale pre-upgrade PASS ledgers without invalidating command trust', () => {
    expect(VERDICT_BASIS_VERSION).toBeGreaterThanOrEqual(3);
    const s = setup();
    commit(s.repo, { 'lib/util.js': 'exports.add = (a, b) => b + a;\n' });
    expect(s.checks(['trust']).status).toBe(0);
    expect(run(s).status).toBe(0);
    expect(s.checks(['status']).status).toBe(0);

    // Overwrite last-run.json with a pre-upgrade (unversioned basis) same-tree PASS ledger.
    const env = { ...process.env, ...s.repo.env };
    const file = ledgerPath(s.repo.work, env);
    const current = readLedger(file);
    if (!current) throw new Error(`missing ledger at ${file}`);
    const baseSha = s.repo.git('rev-parse', 'origin/main');
    const configDigest = createHash('sha256')
      .update(fs.readFileSync(path.join(s.repo.work, '.gstack/pregate.json')))
      .digest('hex');
    const v2Basis = createHash('sha256')
      .update(JSON.stringify([2, 'origin/main', baseSha, 'origin/main:.gstack/pregate.json', configDigest]))
      .digest('hex');
    expect(v2Basis).not.toBe(current.basis);
    fs.writeFileSync(file, JSON.stringify({
      ...current,
      basis: v2Basis,
    }, null, 2) + '\n');

    // Command trust stays valid, while status rejects the stale ledger.
    expect(s.checks(['detect']).out).toContain('TRUST trusted');
    const staleSt = s.checks(['status']);
    expect(staleSt.status).toBe(1);
    expect(staleSt.out).toStartWith('NOT_READY');
    expect(staleSt.out).toContain('verdict rules changed');

    // Selective rerun (--only typecheck) must NOT carry forward stale tests=PASS.
    expect(run(s, '--only', 'typecheck').status).toBe(0);
    const afterPartial = s.checks(['status']);
    expect(afterPartial.status).toBe(1);
    expect(afterPartial.out).toContain('tests=not run');

    // Re-running tests writes the new versioned basis and restores READY_FOR_SHIP.
    expect(run(s, '--only', 'tests').status).toBe(0);
    expect(s.checks(['status']).status).toBe(0);
    expect(s.checks(['status']).out).toStartWith('READY_FOR_SHIP');
  }, 60_000);

  // Value: protects=a diff touching only a remote platform lane reports DEFERRED (not PASS) with NOT_COVERED and
  //   clears status as READY_FOR_SHIP naming that platform lane; fails_when=remote-only selection claims PASS or
  //   deadlocks status; seam=real bin/gstack-checks quick/run/status on a fixture repo with a Windows-only workflow lane
  test('remote-only platform lane selection reports DEFERRED with NOT_COVERED and READY_FOR_SHIP', () => {
    const unitWorkflow = 'name: Unit\non: [pull_request]\njobs:\n  unit:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: node --test test/util.test.js\n';
    const winWorkflow = 'name: Windows\non: [pull_request]\njobs:\n  win-unit:\n    runs-on: windows-latest\n    steps:\n      - run: node --test test/win/win.test.js\n';
    const repo = makeFixtureRepo({
      prefix: 'gstack-checks-remote-only-',
      pregate: {
        ...BASE_PREGATE,
        dependencies: { ...BASE_PREGATE.dependencies, 'lib/win.js': ['test/win/win.test.js'] },
      },
      baseFiles: {
        'lib/win.js': 'exports.ok = true;\n',
        'test/win/win.test.js': "const test = require('node:test');\ntest('win', () => {});\n",
        '.github/workflows/free-tests.yml': unitWorkflow,
        '.github/workflows/windows.yml': winWorkflow,
      },
    });
    repos.push(repo);
    commit(repo, { 'lib/win.js': 'exports.ok = false;\n' });
    expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
    const q = runBin(repo, 'gstack-checks', ['quick', '--base', 'main']);
    expect(q.status).toBe(0);
    expect(q.out).toContain('tests DEFERRED (not run here: windows.yml/win-unit)');
    expect(q.out).not.toContain('VERIFY PASS: tests');
    const r = runBin(repo, 'gstack-checks', ['run', '--base', 'main']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('CHECK tests DEFERRED');
    expect(r.out).toContain('NOT_COVERED windows.yml/win-unit');
    const st = runBin(repo, 'gstack-checks', ['status', '--base', 'main']);
    expect(st.status).toBe(0);
    expect(st.out).toStartWith('READY_FOR_SHIP');
    expect(st.out).toContain('tests=DEFERRED');
    expect(st.out).toContain('not_covered=windows.yml/win-unit');
    expect(st.out).toContain('windows.yml/win-unit');
  }, 60_000);

  // Value: protects=private 0o600 raw logs on both runCommand and runTests, first-failure recovery across 4 layers, and raw
  //   environment classification even when early ENOSPC is buried by trailing output; fails_when=logs are world-readable,
  //   early ENOSPC misclassifies as FAIL, or tests drops its structured log path; why_new=4-layer truncation fix;
  //   seam=real gstack-checks run and quick on fixture repo; no_claim=Windows ACL bits (mode check is POSIX-only)
  test('preserves private 0o600 logs, early failure excerpt, and raw env classification on both command and tests', () => {
    const s = setup();
    expect(s.checks(['trust']).status).toBe(0);
    commit(s.repo, { 'lib/util.js': 'exports.add = (a, b) => a - b;\n' });
    write(s.repo.work, 'scripts/typecheck.js', [
      'console.error("ENOSPC: no space left on device // EARLY_ENV_ERROR");',
      'for (let i = 0; i < 120; i++) console.log("trailing noise " + i);',
      'process.exit(1);',
    ].join('\n') + '\n');
    const r = run(s);
    expect(r.status).toBe(1);
    expect(r.out).toContain('CHECK typecheck ENV');
    expect(r.out).toContain('disk: ENOSPC');
    expect(r.out).toContain('EARLY_ENV_ERROR');
    expect(r.out).toContain('CHECK tests FAIL');
    const logs = [...r.out.matchAll(/^  log: (.+)$/gm)].map(m => m[1]!.trim());
    expect(logs).toHaveLength(2);
    if (process.platform !== 'win32') {
      for (const p of logs) expect(fs.statSync(p).mode & 0o777).toBe(0o600);
    }
  }, 60_000);

  // Value: protects=a green test run beside an unmapped file under no policy keeps the unmapped file list and PREGATE_STARTER
  //   lines instead of replacing them with the passing test log; fails_when=runTests reads the passing lanes.log on UNMAPPED;
  //   why_new=pass-1 review catch; seam=real gstack-checks run on a no-policy fixture repo; no_claim=none
  test('no-policy UNMAPPED keeps unmapped file names and PREGATE_STARTER when selected tests pass', () => {
    const repo = makeFixtureRepo({ pregate: null, prefix: 'gstack-checks-nopolicy-' });
    repos.push(repo);
    commit(repo, { 'lib/orphan.js': 'exports.lonely = () => 2;\n', 'lib/util.js': 'exports.add = (a, b) => b + a;\n' });
    expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
    const r = runBin(repo, 'gstack-checks', ['run', '--base', 'main']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('CHECK tests UNMAPPED');
    expect(r.out).toContain('lib/orphan.js');
    expect(r.out).toContain('PREGATE_STARTER: begin .gstack/pregate.json');
  }, 60_000);

  // Value: protects=a red test run beside an unmapped file under no policy keeps PREGATE_STARTER and unmapped names beside the failure excerpt;
  //   fails_when=runTests replaces all r.lines with the raw log excerpt; why_new=pass-2 specialist catch;
  //   seam=real gstack-checks run on a no-policy fixture repo; no_claim=none
  test('no-policy red tests keep starter and unmapped names beside the failure excerpt', () => {
    const repo = makeFixtureRepo({ pregate: null, prefix: 'gstack-checks-nopolicy-red-' });
    repos.push(repo);
    commit(repo, { 'lib/orphan.js': 'exports.lonely = () => 2;\n', 'lib/util.js': 'exports.add = (a, b) => a - b;\n' });
    expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
    const r = runBin(repo, 'gstack-checks', ['run', '--base', 'main']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('CHECK tests FAIL');
    expect(r.out).toContain('PREGATE_STARTER: begin .gstack/pregate.json');
    expect(r.out).toContain('lib/orphan.js');
    expect(r.out).toContain('TODO lib/orphan.js: no test lane and no nearby test');
  }, 60_000);

  // Value: protects=a timeout-only policy declaring no lanes still keeps its no lane policy line and trailing TODO lines after PREGATE_STARTER: end when tests fail;
  //   fails_when=extractLanesContext drops no lane policy: or stops keeping lines at PREGATE_STARTER: end;
  //   why_new=no lane policy and trailing TODO lines were previously dropped on simultaneous red test runs;
  //   seam=real gstack-checks run and quick on a fixture repo with a no-lane pregate.json; no_claim=none
  test('no-lane-policy red tests keep no lane policy, starter block, and trailing TODO lines beside failure excerpt', () => {
    const repo = makeFixtureRepo({
      pregate: { $schema: BASE_PREGATE.$schema, timeout_s: 120 },
      prefix: 'gstack-checks-nolanepolicy-red-',
    });
    repos.push(repo);
    commit(repo, {
      'standalone/lonely.js': 'exports.lonely = () => 2;\n',
      'lib/util.js': 'exports.add = (a, b) => a - b;\n',
    });
    expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
    const r = runBin(repo, 'gstack-checks', ['run', '--base', 'main']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('CHECK tests FAIL');
    expect(r.out).toContain('no lane policy: standalone/lonely.js');
    expect(r.out).toContain('PREGATE_STARTER: begin .gstack/pregate.json');
    expect(r.out).toContain('PREGATE_STARTER: end');
    expect(r.out).toContain('TODO standalone/lonely.js: no test lane and no nearby test');

    // Negative control: quick stays strictly within 10 lines and does not dump the starter block
    const q = runBin(repo, 'gstack-checks', ['quick', '--base', 'main']);
    expect(q.status).toBe(1);
    const pipeLines = q.out.split(/\r?\n/).filter(l => l.startsWith('  | '));
    expect(pipeLines.length).toBeGreaterThan(0);
    expect(pipeLines.length).toBeLessThanOrEqual(10);
    expect(q.out).not.toContain('PREGATE_STARTER: begin');
  }, 60_000);

  // Value: protects=45+ unmapped TODO lines under a no-lane policy cannot crowd out no lane policy or PREGATE_STARTER on a red test run;
  //   fails_when=unbounded TODO lines push combined output past MAX_FAIL_LINES and re-truncation evicts the warning and starter block;
  //   why_new=pass-1 adversarial review catch; seam=real gstack-checks run on a fixture repo with 45 unmapped files; no_claim=none
  test('many starter TODOs on a red test run budget trailing TODOs so no lane policy and starter stay visible', () => {
    const repo = makeFixtureRepo({
      pregate: { $schema: BASE_PREGATE.$schema, timeout_s: 120 },
      prefix: 'gstack-checks-many-todos-',
    });
    repos.push(repo);
    const edits: Record<string, string> = {
      'lib/util.js': 'exports.add = (a, b) => a - b;\n',
      'test/util.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "const { add } = require('../lib/util.js');",
        'console.log("TODO runner-spurious: not a starter line");',
        'console.log("  TODO indented-spurious: not a starter line");',
        'console.log("setup line 1");',
        'console.log("setup line 2");',
        "test('adds', () => assert.strictEqual(add(1, 2), 3));",
        'for (let i = 1; i <= 20; i++) test("passing follow-up " + i, () => assert.strictEqual(i, i));',
      ].join('\n') + '\n',
    };
    for (let i = 1; i <= 45; i++) {
      edits[`standalone/orphan-${String(i).padStart(2, '0')}.js`] = `exports.n = ${i};\n`;
    }
    commit(repo, edits);
    expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
    const r = runBin(repo, 'gstack-checks', ['run', '--base', 'main']);
    expect(r.status).toBe(1);
    const pipeLines = r.out.split(/\r?\n/).filter(l => l.startsWith('  | '));
    expect(pipeLines.length).toBeLessThanOrEqual(40);
    expect(Math.max(...pipeLines.map(l => l.length))).toBeLessThanOrEqual(435);
    expect(r.out).toContain('CHECK tests FAIL');
    expect(r.out).toContain('no lane policy:');
    expect(r.out).toContain('PREGATE_STARTER: begin .gstack/pregate.json');
    expect(r.out).toContain('PREGATE_STARTER: end');
    expect(r.out).toContain('TODO standalone/orphan-01.js:');
    expect(r.out).toMatch(/\.\.\. \d+ more TODO line\(s\) omitted \.\.\./);
    expect(r.out).not.toContain('  | TODO runner-spurious:');
    expect(r.out).not.toContain('  |   TODO indented-spurious:');
  }, 60_000);

  // Value: protects=an oversized starter JSON (15+ suggested mappings) plus TODOs stays within MAX_FAIL_LINES without dropping no lane policy or leaving a dangling PREGATE_STARTER: end;
  //   fails_when=fixed starter JSON lines bypass the context line budget and trigger second truncation in bin/gstack-checks;
  //   why_new=pass-2 outside-voice and red-team catch; seam=real gstack-checks run on a fixture repo with 15 mapped suggestions and 5 orphan TODOs; no_claim=none
  test('oversized starter JSON on a red run summarizes starter cleanly so no lane policy and TODOs survive', () => {
    const repo = makeFixtureRepo({
      pregate: { $schema: BASE_PREGATE.$schema, timeout_s: 120 },
      baseFiles: {
        'pkg/sample.test.js': "const test = require('node:test');\ntest('sample', () => {});\n",
      },
      prefix: 'gstack-checks-big-starter-',
    });
    repos.push(repo);
    const edits: Record<string, string> = {
      'lib/util.js': 'exports.add = (a, b) => a - b;\n',
    };
    for (let i = 1; i <= 15; i++) {
      edits[`pkg/mod-${String(i).padStart(2, '0')}.js`] = `exports.m = ${i};\n`;
    }
    for (let i = 1; i <= 5; i++) {
      edits[`standalone/lone-${String(i).padStart(2, '0')}.js`] = `exports.n = ${i};\n`;
    }
    commit(repo, edits);
    expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
    const r = runBin(repo, 'gstack-checks', ['run', '--base', 'main']);
    expect(r.status).toBe(1);
    const pipeLines = r.out.split(/\r?\n/).filter(l => l.startsWith('  | '));
    expect(pipeLines.length).toBeLessThanOrEqual(40);
    expect(Math.max(...pipeLines.map(l => l.length))).toBeLessThanOrEqual(435);
    expect(r.out).toContain('CHECK tests FAIL');
    expect(r.out).toContain('no lane policy:');
    expect(r.out).toContain('PREGATE_STARTER: omitted (');
    expect(r.out).toContain('gstack-pregate init');
    expect(r.out).not.toContain('PREGATE_STARTER: end');
    expect(r.out).toContain('TODO standalone/lone-01.js:');
    expect(r.out).toContain('TODO standalone/lone-05.js:');
  }, 60_000);

  // Value: protects=lanes environment classification stays on the last 25 raw lines so an earlier rateLimit/quota line cannot relabel a diff failure as ENV;
  //   fails_when=classifyCommandEnvironment scans earlier runner output above the 25-line raw tail; why_new=pass-2 red-team catch;
  //   seam=real gstack-checks run + quick on a fixture repo with a custom runner; no_claim=none
  test('an environment-looking line far above a diff failure stays FAIL, never ENV', () => {
    const repo = makeFixtureRepo({
      prefix: 'gstack-checks-envwin-',
      baseFiles: {
        'scripts/runner.js': "console.log('starting with rateLimit=10 per second');for(let i=0;i<40;i++)console.log('boot line '+i);for(const f of process.argv.slice(2))require(require('path').resolve(f));\n",
        '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, runner: 'node scripts/runner.js {files}', dependencies: { ...BASE_PREGATE.dependencies, 'scripts/**': [] } }) + '\n',
      },
    });
    repos.push(repo);
    commit(repo, { 'lib/util.js': "throw new TypeError('broken module');\n" });
    expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
    const r = runBin(repo, 'gstack-checks', ['run', '--base', 'main']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('CHECK tests FAIL');
    expect(r.out).not.toContain('CHECK tests ENV');
    const q = runBin(repo, 'gstack-checks', ['quick', '--base', 'main']);
    expect(q.status).toBe(1);
    expect(q.out).toContain('VERIFY FAIL');
  }, 60_000);

  test('master-only repositories resolve origin/master without falling back to origin/main', () => {
    const repo = makeFixtureRepo({
      prefix: 'gstack-checks-master-',
      baseFiles: {
        'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test test/*.test.js', typecheck: 'node scripts/typecheck.js' } }, null, 2) + '\n',
        'scripts/typecheck.js': TYPECHECK + '\n',
        'scripts/windows-list.js': LIST,
        '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'scripts/**': [], 'package.json': [] } }, null, 2) + '\n',
      },
    });
    repos.push(repo);
    // Convert the fixture to a genuine master-only repository with no main or origin/main refs.
    repo.git('branch', '-m', 'main', 'master');
    repo.git('push', '-q', 'origin', 'master');
    repo.git('--git-dir', repo.origin, 'symbolic-ref', 'HEAD', 'refs/heads/master');
    repo.git('push', '-q', 'origin', '--delete', 'main');
    repo.git('remote', 'set-head', 'origin', 'master');

    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => b + a;\n' });

    const detWithHead = runBin(repo, 'gstack-checks', ['detect']);
    expect(detWithHead.status, detWithHead.err).toBe(0);
    expect(detWithHead.out).toContain('TESTS pregate selection against origin/master');
    expect(detWithHead.err).not.toContain('origin/main is not a resolvable commit');

    // Also works when origin/HEAD is absent (falls back to origin/master).
    repo.git('symbolic-ref', '-d', 'refs/remotes/origin/HEAD');
    const detNoHead = runBin(repo, 'gstack-checks', ['detect']);
    expect(detNoHead.status, detNoHead.err).toBe(0);
    expect(detNoHead.out).toContain('TESTS pregate selection against origin/master');
    expect(detNoHead.err).not.toContain('origin/main is not a resolvable commit');

    // Also works when checked out directly on master with origin/master present.
    repo.git('checkout', '-q', 'master');
    try {
      const detOnMaster = runBin(repo, 'gstack-checks', ['detect']);
      expect(detOnMaster.status, detOnMaster.err).toBe(0);
      expect(detOnMaster.out).toContain('TESTS pregate selection against origin/master');
      expect(detOnMaster.err).not.toContain('origin/main is not a resolvable commit');
    } finally {
      repo.git('checkout', '-q', 'feature');
    }

    expect(runBin(repo, 'gstack-checks', ['trust']).status).toBe(0);
    const ran = runBin(repo, 'gstack-checks', ['run']);
    expect(ran.status, ran.err).toBe(0);
    expect(ran.out).toContain('CHECK tests PASS');
    expect(runBin(repo, 'gstack-checks', ['status']).out).toStartWith('READY_FOR_SHIP');

    // Offline master-only checkout with no remote-tracking refs references origin/master, never origin/main.
    const offlineMaster = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-offline-master-'));
    dirs.push(offlineMaster);
    const gitEnv = { ...process.env, ...repo.env };
    expect(spawnSync('git', ['init', '-q', '-b', 'master'], { cwd: offlineMaster, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    write(offlineMaster, 'app.js', 'exports.x = 1;\n');
    expect(spawnSync('git', ['add', '-A'], { cwd: offlineMaster, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['commit', '-qm', 'init'], { cwd: offlineMaster, env: gitEnv, timeout: 30_000 }).status).toBe(0);

    const offDetect = runBin(repo, 'gstack-checks', ['detect'], {}, offlineMaster);
    expect(offDetect.status, offDetect.err).toBe(0);
    expect(offDetect.out).toContain('CHECKS: none');
    expect(offDetect.err).not.toContain('POLICY_SOURCE_UNAVAILABLE');
    expect(offDetect.err).not.toMatch(/git\s+fetch/i);

    const offQuick = runBin(repo, 'gstack-checks', ['quick'], {}, offlineMaster);
    expect(offQuick.status).toBe(0);
    expect(offQuick.out).toContain('VERIFY skipped: the repo declares no checks or tests');

    // A local tag or branch named origin/master must never spoof refs/remotes/origin/master (offline or online).
    expect(spawnSync('git', ['tag', 'origin/master'], { cwd: offlineMaster, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    const spoofedDefault = runBin(repo, 'gstack-checks', ['detect'], {}, offlineMaster);
    expect(spoofedDefault.status).toBe(3);
    expect(spoofedDefault.err).toContain('origin/master is not a resolvable commit');
    const spoofedExplicit = runBin(repo, 'gstack-checks', ['detect', '--base', 'master'], {}, offlineMaster);
    expect(spoofedExplicit.status).toBe(3);
    expect(spoofedExplicit.err).toContain('origin/master is not a resolvable commit');
    expect(spawnSync('git', ['tag', '-d', 'origin/master'], { cwd: offlineMaster, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['branch', 'origin/master'], { cwd: offlineMaster, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    const spoofedBranchOffline = runBin(repo, 'gstack-checks', ['detect', '--base', 'master'], {}, offlineMaster);
    expect(spoofedBranchOffline.status).toBe(3);
    expect(spoofedBranchOffline.err).toContain('origin/master is not a resolvable commit');

    // Also refuse when a spoofing tag or local branch coexists with a real refs/remotes/origin/master.
    repo.git('tag', 'origin/master', 'HEAD');
    try {
      const spoofedOnlineTag = runBin(repo, 'gstack-checks', ['detect']);
      expect(spoofedOnlineTag.status).toBe(3);
      expect(spoofedOnlineTag.err).toContain('origin/master is ambiguous with a local tag or branch');
    } finally {
      repo.git('tag', '-d', 'origin/master');
    }
    repo.git('branch', 'origin/master', 'HEAD');
    try {
      const spoofedOnlineBranch = runBin(repo, 'gstack-checks', ['detect']);
      expect(spoofedOnlineBranch.status).toBe(3);
      expect(spoofedOnlineBranch.err).toContain('origin/master is ambiguous with a local tag or branch');
    } finally {
      repo.git('branch', '-D', 'origin/master');
    }

    // Negative control: offline main-only checkout falls back cleanly to CHECKS: none, and still refuses a spoofed origin/main tag.
    const offlineMain = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-offline-main-'));
    dirs.push(offlineMain);
    expect(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: offlineMain, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    write(offlineMain, 'app.js', 'exports.x = 1;\n');
    expect(spawnSync('git', ['add', '-A'], { cwd: offlineMain, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['commit', '-qm', 'init'], { cwd: offlineMain, env: gitEnv, timeout: 30_000 }).status).toBe(0);

    const offMainDetect = runBin(repo, 'gstack-checks', ['detect'], {}, offlineMain);
    expect(offMainDetect.status, offMainDetect.err).toBe(0);
    expect(offMainDetect.out).toContain('CHECKS: none');
    expect(spawnSync('git', ['tag', 'origin/main'], { cwd: offlineMain, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    const spoofedMain = runBin(repo, 'gstack-checks', ['detect'], {}, offlineMain);
    expect(spoofedMain.status).toBe(3);
    expect(spoofedMain.err).toContain('origin/main is not a resolvable commit');
  }, 60_000);

  // Value: protects=a teardown command that forces exit 0 after a counted test failure still fails gstack-checks run, quick,
  //   and status (both pregate-backed and local-fallback), while a green control certifies READY_FOR_SHIP;
  //   fails_when=exit 0 overrides parsed failure counts to certify PASS or READY_FOR_SHIP
  test('teardown-masked exit-0 test failures fail run, quick, and status across pregate and local fallback; green control passes', () => {
    const bunApp = {
      'lib/sum.ts': 'export const sum = (a: number, b: number) => a + b;\n',
      'test/sum.test.ts': "import { expect, test } from 'bun:test';\nimport { sum } from '../lib/sum';\ntest('sum', () => expect(sum(1, 2)).toBe(3));\n",
    };
    const makeRepo = (sumBody: string) => {
      const repo = makeFixtureRepo({
        prefix: 'gstack-checks-masked-fail-',
        pregate: { ...BASE_PREGATE, runner: 'bun test {files}; echo teardown' },
        baseFiles: bunApp,
      });
      repos.push(repo);
      commit(repo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
      repo.git('push', '-q', 'origin', 'HEAD:main');
      repo.git('fetch', '-q', 'origin');
      commit(repo, { 'lib/sum.ts': sumBody });
      expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
      return repo;
    };

    const red = makeRepo('export const sum = (a: number, b: number) => a + b - 1;\n');
    const rRed = runBin(red, 'gstack-checks', ['run', '--base', 'main']);
    expect(rRed.status).toBe(1);
    expect(rRed.out).toContain('CHECK tests FAIL');
    expect(rRed.out).toContain('runner exited 0');
    const stRed = runBin(red, 'gstack-checks', ['status', '--base', 'main']);
    expect(stRed.status).toBe(1);
    expect(stRed.out).toStartWith('NOT_READY');
    expect(stRed.out).toContain('tests=FAIL');
    const qRed = runBin(red, 'gstack-checks', ['quick', '--base', 'main']);
    expect(qRed.status).toBe(1);
    expect(qRed.out).toContain('VERIFY FAIL: tests');

    const green = makeRepo('export const sum = (a: number, b: number) => b + a;\n');
    const rGreen = runBin(green, 'gstack-checks', ['run', '--base', 'main']);
    expect(rGreen.status).toBe(0);
    expect(rGreen.out).toContain('CHECK tests PASS');
    const stGreen = runBin(green, 'gstack-checks', ['status', '--base', 'main']);
    expect(stGreen.status).toBe(0);
    expect(stGreen.out).toStartWith('READY_FOR_SHIP');

    // Local-fallback path (no origin/main): a package.json test script ending in `; echo teardown` still fails on counted failures.
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-fallback-masked-'));
    dirs.push(localDir);
    const gitEnv = { ...process.env, ...red.env };
    expect(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: localDir, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    write(localDir, 'package.json', JSON.stringify({ name: 'fx', version: '1.0.0', scripts: { test: 'bun test test/sum.test.ts; echo teardown' } }) + '\n');
    write(localDir, 'test/sum.test.ts', "import { expect, test } from 'bun:test';\ntest('sum', () => expect(1 + 1).toBe(3));\n");
    expect(spawnSync('git', ['add', '-A'], { cwd: localDir, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['commit', '-qm', 'init'], { cwd: localDir, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(runBin(red, 'gstack-checks', ['trust'], {}, localDir).status).toBe(0);
    const fbRun = runBin(red, 'gstack-checks', ['run'], {}, localDir);
    expect(fbRun.status).toBe(1);
    expect(fbRun.out).toContain('CHECK tests FAIL');
    expect(fbRun.out).toContain('exited 0');
    const fbSt = runBin(red, 'gstack-checks', ['status'], {}, localDir);
    expect(fbSt.status).toBe(1);
    expect(fbSt.out).toStartWith('NOT_READY');
  }, 60_000);

  // Value: protects=renaming a generated.json input into docs cannot pass gstack-checks as docs/no-tests under staged or
  //   committed R100 renames, while an ordinary non-generated docs rename remains READY_FOR_SHIP;
  //   fails_when=gstack-checks certifies READY_FOR_SHIP after a generator-input rename breaks a test reading its output
  test('renaming a generated.json input into docs fails gstack-checks; ordinary docs rename stays READY_FOR_SHIP', () => {
    const baseFiles = {
      'schema/product.json': '{"name":"widget"}\n',
      'generated/catalog.json': '{"items":["widget"]}\n',
      'docs/guide.md': '# Guide\n',
      'scripts/gen-catalog.js': "const fs=require('node:fs');if(fs.existsSync('schema/product.json')){const n=JSON.parse(fs.readFileSync('schema/product.json','utf8')).name;fs.writeFileSync('generated/catalog.json',JSON.stringify({items:[n]})+'\\n');}\n",
      'test/index.test.js': "const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');test('catalog',()=>{assert.equal(JSON.parse(fs.readFileSync('generated/catalog.json','utf8')).items.length,1);assert.equal(fs.existsSync('schema/product.json'),true);});\n",
      '.gstack/generated.json': JSON.stringify({ entries: [{ id: 'catalog', inputs: ['schema/**'], outputs: ['generated/catalog.json'], command: 'node scripts/gen-catalog.js' }] }) + '\n',
    };
    const makeGenRepo = () => {
      const repo = makeFixtureRepo({
        prefix: 'gstack-checks-gen-rename-',
        pregate: { ...BASE_PREGATE, dependencies: { ...BASE_PREGATE.dependencies, 'scripts/**': [] } },
        baseFiles,
      });
      repos.push(repo);
      commit(repo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
      repo.git('push', '-q', 'origin', 'HEAD:main');
      repo.git('fetch', '-q', 'origin');
      expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
      return repo;
    };

    const staged = makeGenRepo();
    staged.git('mv', 'schema/product.json', 'docs/product.md');
    expect(runBin(staged, 'gstack-checks', ['run', '--base', 'main']).status).toBe(1);
    expect(runBin(staged, 'gstack-checks', ['status', '--base', 'main']).out).toStartWith('NOT_READY');

    const committed = makeGenRepo();
    committed.git('mv', 'schema/product.json', 'docs/product.md');
    committed.git('commit', '-qm', 'rename schema to docs');
    expect(runBin(committed, 'gstack-checks', ['run', '--base', 'main']).status).toBe(1);
    expect(runBin(committed, 'gstack-checks', ['status', '--base', 'main']).out).toStartWith('NOT_READY');

    const control = makeGenRepo();
    control.git('mv', 'docs/guide.md', 'docs/manual.md');
    control.git('commit', '-qm', 'rename docs guide');
    expect(runBin(control, 'gstack-checks', ['run', '--base', 'main']).status).toBe(0);
    expect(runBin(control, 'gstack-checks', ['status', '--base', 'main']).out).toStartWith('READY_FOR_SHIP');
  }, 60_000);

  // Value: protects=when a declared runner drops unsupported selected test files (e.g. Python tests under bun test),
  //   all-dropped runs fail INCOMPLETE / NOT_READY, mixed runs surface unsupported files in NOT_COVERED and not_covered
  //   without ever claiming CI owns them (even alongside deferred CI tiers), and pure runnable selections stay PASS / not_covered=none;
  //   fails_when=unsupported files certify PASS / not_covered=none, get passed to bun, or are labeled as CI-owned
  test('declared-runner unsupported files report INCOMPLETE when all dropped, surface NOT_COVERED when mixed, and never claim CI owns them', () => {
    const bunApp = {
      'lib/sum.ts': 'export const sum = (a: number, b: number) => a + b;\n',
      'test/sum.test.ts': "import { expect, test } from 'bun:test';\nimport { sum } from '../lib/sum';\ntest('sum', () => expect(sum(1, 2)).toBe(3));\n",
      'test/resize_test.py': 'def test_resize():\n    assert False\n',
      'tests/live/x.test.ts': "import { expect, test } from 'bun:test';\ntest('live', () => expect(true).toBe(true));\n",
    };
    const makeRepo = (files: Record<string, string>, extraDeps: Record<string, string[]> = {}) => {
      const repo = makeFixtureRepo({
        prefix: 'gstack-checks-unsupported-',
        pregate: { ...BASE_PREGATE, runner: 'bun test {files}', dependencies: { ...BASE_PREGATE.dependencies, ...extraDeps } },
        baseFiles: bunApp,
      });
      repos.push(repo);
      commit(repo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
      repo.git('push', '-q', 'origin', 'HEAD:main');
      repo.git('fetch', '-q', 'origin');
      commit(repo, files);
      expect(runBin(repo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
      return repo;
    };

    // 1. Python-only selection under bun runner -> INCOMPLETE, NOT_READY, VERIFY FAIL
    const pyOnly = makeRepo({ 'test/resize_test.py': 'def test_resize():\n    assert 1 == 2\n' });
    const rPy = runBin(pyOnly, 'gstack-checks', ['run', '--base', 'main']);
    expect(rPy.status).toBe(1);
    expect(rPy.out).toContain('CHECK tests INCOMPLETE');
    expect(rPy.out).toContain('NOT_COVERED test/resize_test.py (not run here; unsupported by declared runner, not owned by CI)');
    expect(rPy.out).not.toContain('tests/live');
    const stPy = runBin(pyOnly, 'gstack-checks', ['status', '--base', 'main']);
    expect(stPy.status).toBe(1);
    expect(stPy.out).toStartWith('NOT_READY');
    expect(stPy.out).toContain('tests=INCOMPLETE');
    expect(stPy.out).toContain('unsupported by declared runner, not owned by CI: test/resize_test.py');
    const qPy = runBin(pyOnly, 'gstack-checks', ['quick', '--base', 'main']);
    expect(qPy.status).toBe(1);
    expect(qPy.out).toContain('VERIFY FAIL: tests INCOMPLETE (unsupported by declared runner: test/resize_test.py)');
    const pyLedger = readLedger(ledgerPath(pyOnly.work, { ...process.env, ...pyOnly.env }))!;
    expect(pyLedger.notCovered).toEqual(['test/resize_test.py']);
    expect(pyLedger.unsupported).toEqual(['test/resize_test.py']);

    // 2. Mixed Python + passing TS -> PASS with explicit NOT_COVERED (not owned by CI)
    const mixed = makeRepo({
      'lib/sum.ts': 'export const sum = (a: number, b: number) => b + a;\n',
      'test/resize_test.py': 'def test_resize():\n    assert 1 == 2\n',
    });
    const rMix = runBin(mixed, 'gstack-checks', ['run', '--base', 'main']);
    expect(rMix.status).toBe(0);
    expect(rMix.out).toContain('CHECK tests PASS');
    expect(rMix.out).toContain('test/resize_test.py');
    expect(rMix.out).toContain('NOT_COVERED test/resize_test.py (not run here; unsupported by declared runner, not owned by CI)');
    const stMix = runBin(mixed, 'gstack-checks', ['status', '--base', 'main']);
    expect(stMix.status).toBe(0);
    expect(stMix.out).toStartWith('READY_FOR_SHIP');
    expect(stMix.out).toContain('not_covered=test/resize_test.py');
    expect(stMix.out).not.toContain('not_covered=none');
    expect(stMix.out).toContain('unsupported by declared runner, not owned by CI: test/resize_test.py');
    const qMix = runBin(mixed, 'gstack-checks', ['quick', '--base', 'main']);
    expect(qMix.status).toBe(0);
    expect(qMix.out).toContain('VERIFY PASS: tests');
    expect(qMix.out).toContain('not run here (unsupported by declared runner): test/resize_test.py');

    // 3. Mixed Python + deferred CI tier (no runnable local test) -> INCOMPLETE (never DEFERRED) and distinguishes causes
    const pyPlusDeferred = makeRepo({
      'test/resize_test.py': 'def test_resize():\n    assert 1 == 2\n',
      'tests/live/x.test.ts': "import { expect, test } from 'bun:test';\ntest('live', () => expect(1).toBe(1));\n",
    }, { 'tests/live/**': [] });
    const rPyDef = runBin(pyPlusDeferred, 'gstack-checks', ['run', '--base', 'main']);
    expect(rPyDef.status).toBe(1);
    expect(rPyDef.out).toContain('CHECK tests INCOMPLETE');
    expect(rPyDef.out).not.toContain('CHECK tests DEFERRED');
    expect(rPyDef.out).toContain('unsupported by declared runner, not owned by CI: test/resize_test.py');
    expect(rPyDef.out).toContain("deferred/platform CI tiers /ship's pregate owns: tests/live/**");
    expect(runBin(pyPlusDeferred, 'gstack-checks', ['status', '--base', 'main']).status).toBe(1);

    // 3b. All-unsupported selection alongside an unrelated unmapped file under warn: ['lanes'] still fails quick as INCOMPLETE (never green UNMAPPED)
    const warnRepo = makeFixtureRepo({
      prefix: 'gstack-checks-unsup-warn-',
      pregate: { ...BASE_PREGATE, runner: 'bun test {files}', warn: ['lanes'], dependencies: { ...BASE_PREGATE.dependencies } },
      baseFiles: { ...bunApp, 'lib/orphan.ts': 'export const x = 1;\n' },
    });
    repos.push(warnRepo);
    commit(warnRepo, { '.github/workflows/free-tests.yml': null, '.github/workflows/windows.yml': null }, 'no workflows');
    warnRepo.git('push', '-q', 'origin', 'HEAD:main');
    warnRepo.git('fetch', '-q', 'origin');
    commit(warnRepo, { 'lib/orphan.ts': 'export const x = 2;\n', 'test/resize_test.py': 'def test_resize():\n    assert 1 == 2\n' });
    expect(runBin(warnRepo, 'gstack-checks', ['trust', '--base', 'main']).status).toBe(0);
    const qWarn = runBin(warnRepo, 'gstack-checks', ['quick', '--base', 'main']);
    expect(qWarn.status).toBe(1);
    expect(qWarn.out).toContain('VERIFY FAIL: tests INCOMPLETE (unsupported by declared runner: test/resize_test.py)');
    const rWarn = runBin(warnRepo, 'gstack-checks', ['run', '--base', 'main']);
    expect(rWarn.status).toBe(1);
    expect(rWarn.out).toContain('CHECK tests INCOMPLETE');
    expect(rWarn.out).toContain('NOT_COVERED test/resize_test.py');

    // 4. Control: pure passing TS has PASS and not_covered=none
    const ctrl = makeRepo({ 'lib/sum.ts': 'export const sum = (a: number, b: number) => b + a;\n' });
    const rCtrl = runBin(ctrl, 'gstack-checks', ['run', '--base', 'main']);
    expect(rCtrl.status).toBe(0);
    expect(rCtrl.out).toContain('CHECK tests PASS');
    expect(rCtrl.out).not.toContain('NOT_COVERED');
    const stCtrl = runBin(ctrl, 'gstack-checks', ['status', '--base', 'main']);
    expect(stCtrl.status).toBe(0);
    expect(stCtrl.out).toStartWith('READY_FOR_SHIP');
    expect(stCtrl.out).toContain('not_covered=none');
    expect(readLedger(ledgerPath(ctrl.work, { ...process.env, ...ctrl.env }))?.unsupported).toBeUndefined();
  }, 60_000);
});

describe('offline mode (GSTACK_OFFLINE) and missing origin remote', () => {
  test('isOfflineEnv treats GSTACK_OFFLINE=1/true/yes/on as offline and unset/empty/0/false/off/no as online', () => {
    for (const v of [undefined, '', '   ', '0', 'false', 'FALSE', 'off', 'no']) {
      expect(isOfflineEnv(v === undefined ? {} : { GSTACK_OFFLINE: v })).toBe(false);
    }
    for (const v of ['1', ' 1 ', 'true', 'TRUE', 'yes', 'on']) {
      expect(isOfflineEnv({ GSTACK_OFFLINE: v })).toBe(true);
    }
  });

  // Value: protects=offline runs and local-only checkouts never receive a git fetch fix hint from gstack-checks while online
  //   checkouts with an origin remote keep the existing git fetch hint verbatim; fails_when=GSTACK_OFFLINE=1 or a repo with no
  //   origin remote prints git fetch origin <base>, or online mode loses its git fetch fix hint; why_new=offline fix-hint guard;
  //   seam=real bin/gstack-checks detect/run/quick on git fixtures; no_claim=other binaries outside gstack-checks
  test('GSTACK_OFFLINE=1 suppresses git fetch fix hints while online mode preserves them', () => {
    const repo = makeFixtureRepo({
      prefix: 'gstack-checks-offline-env-',
      baseFiles: {
        'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test test/*.test.js' } }, null, 2) + '\n',
      },
    });
    repos.push(repo);
    const gitEnv = { ...process.env, ...repo.env };

    // Repo with origin remote configured, but refs/remotes/origin/main has not been fetched.
    const unfetched = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-unfetched-'));
    dirs.push(unfetched);
    expect(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: unfetched, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['remote', 'add', 'origin', repo.origin], { cwd: unfetched, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    write(unfetched, 'app.js', 'exports.x = 1;\n');
    expect(spawnSync('git', ['add', '-A'], { cwd: unfetched, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['commit', '-qm', 'init'], { cwd: unfetched, env: gitEnv, timeout: 30_000 }).status).toBe(0);

    // When origin/main is unfetched and HEAD exists, both online and offline detect fall back cleanly to local manifests (exit 0, CHECKS: none when empty).
    for (const env of [{ GSTACK_OFFLINE: '' }, { GSTACK_OFFLINE: '0' }, { GSTACK_OFFLINE: 'false' }, { GSTACK_OFFLINE: '1' }, { GSTACK_OFFLINE: 'true' }]) {
      const detDefault = runBin(repo, 'gstack-checks', ['detect'], env, unfetched);
      expect(detDefault.status, detDefault.err).toBe(0);
      expect(detDefault.out).toContain('CHECKS: none');
      expect(detDefault.err).not.toContain('POLICY_SOURCE_UNAVAILABLE');
      expect(detDefault.out + detDefault.err).not.toMatch(/git\s+fetch/i);

      const detExplicit = runBin(repo, 'gstack-checks', ['detect', '--base', 'main'], env, unfetched);
      expect(detExplicit.status, detExplicit.err).toBe(0);
      expect(detExplicit.out).toContain('CHECKS: none');
      expect(detExplicit.err).not.toContain('POLICY_SOURCE_UNAVAILABLE');

      const offRun = runBin(repo, 'gstack-checks', ['run'], env, unfetched);
      expect(offRun.status).toBe(3);
      expect(offRun.out).toContain('CHECKS: none');
      expect(offRun.err).not.toContain('POLICY_SOURCE_UNAVAILABLE');
      expect(offRun.err).not.toMatch(/git\s+fetch/i);

      const offQuick = runBin(repo, 'gstack-checks', ['quick'], env, unfetched);
      expect(offQuick.status).toBe(0);
      expect(offQuick.out).toContain('VERIFY skipped: the repo declares no checks or tests');
      expect(offQuick.out + offQuick.err).not.toMatch(/git\s+fetch/i);
    }

    // Unborn repository (zero commits): cannot build a HEAD fallback, so online mode keeps the git fetch hint and GSTACK_OFFLINE=1 suppresses it.
    const unborn = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-unborn-'));
    dirs.push(unborn);
    expect(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: unborn, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['remote', 'add', 'origin', repo.origin], { cwd: unborn, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    const unbornOnline = runBin(repo, 'gstack-checks', ['detect'], { GSTACK_OFFLINE: '' }, unborn);
    expect(unbornOnline.status).toBe(3);
    expect(unbornOnline.err).toContain('fix: git fetch origin main --depth=1 (the working-tree copy is never used silently)');
    const unbornOffline = runBin(repo, 'gstack-checks', ['detect'], { GSTACK_OFFLINE: '1' }, unborn);
    expect(unbornOffline.status).toBe(3);
    expect(unbornOffline.err).toContain('(POLICY_SOURCE_UNAVAILABLE)');
    expect(unbornOffline.err).toContain('GSTACK_OFFLINE');
    expect(unbornOffline.err).not.toMatch(/git\s+fetch/i);

    // When origin/main IS already present locally, GSTACK_OFFLINE=1 succeeds cleanly; an ambiguous tag/branch still refuses without git fetch.
    const okOffline = runBin(repo, 'gstack-checks', ['detect'], { GSTACK_OFFLINE: '1' });
    expect(okOffline.status, okOffline.err).toBe(0);
    expect(okOffline.out).toContain('TESTS pregate selection against origin/main');
    expect(okOffline.out + okOffline.err).not.toMatch(/git\s+fetch/i);

    repo.git('tag', 'origin/main', 'HEAD');
    try {
      const ambig = runBin(repo, 'gstack-checks', ['detect'], { GSTACK_OFFLINE: '1' });
      expect(ambig.status).toBe(3);
      expect(ambig.err).toContain('origin/main is ambiguous with a local tag or branch');
      expect(ambig.err).toContain('(POLICY_SOURCE_UNAVAILABLE)');
      expect(ambig.err).not.toMatch(/git\s+fetch/i);
    } finally {
      repo.git('tag', '-d', 'origin/main');
    }
  }, 60_000);

  // Value: protects=checkouts without an origin remote never suggest git fetch origin <base>, while adding origin restores it online;
  //   fails_when=no-origin checkout emits git fetch, or master-only repo with origin loses git fetch online; why_new=no-origin guard;
  //   seam=real bin/gstack-checks detect before and after git remote add origin; no_claim=non-origin remotes
  test('missing origin remote suppresses git fetch hint; adding origin restores it online', () => {
    const repo = makeFixtureRepo({ prefix: 'gstack-checks-no-origin-' });
    repos.push(repo);
    const gitEnv = { ...process.env, ...repo.env };
    const localOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-local-only-'));
    dirs.push(localOnly);
    expect(spawnSync('git', ['init', '-q', '-b', 'master'], { cwd: localOnly, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    write(localOnly, 'app.js', 'exports.x = 1;\n');
    expect(spawnSync('git', ['add', '-A'], { cwd: localOnly, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['commit', '-qm', 'init'], { cwd: localOnly, env: gitEnv, timeout: 30_000 }).status).toBe(0);

    const noRemoteDefault = runBin(repo, 'gstack-checks', ['detect'], {}, localOnly);
    expect(noRemoteDefault.status, noRemoteDefault.err).toBe(0);
    expect(noRemoteDefault.out).toContain('CHECKS: none');
    expect(noRemoteDefault.err).not.toContain('POLICY_SOURCE_UNAVAILABLE');
    expect(noRemoteDefault.err).not.toMatch(/git\s+fetch/i);

    const noRemoteExplicit = runBin(repo, 'gstack-checks', ['detect', '--base', 'master'], {}, localOnly);
    expect(noRemoteExplicit.status, noRemoteExplicit.err).toBe(0);
    expect(noRemoteExplicit.out).toContain('CHECKS: none');
    expect(noRemoteExplicit.err).not.toMatch(/git\s+fetch/i);

    // On an unborn repo without commits, missing origin suppresses git fetch; adding origin restores it online and GSTACK_OFFLINE=1 suppresses it.
    const unbornLocal = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-unborn-local-'));
    dirs.push(unbornLocal);
    expect(spawnSync('git', ['init', '-q', '-b', 'master'], { cwd: unbornLocal, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    const noOriginUnborn = runBin(repo, 'gstack-checks', ['detect'], {}, unbornLocal);
    expect(noOriginUnborn.status).toBe(3);
    expect(noOriginUnborn.err).toContain('no origin remote is configured');
    expect(noOriginUnborn.err).not.toMatch(/git\s+fetch/i);

    expect(spawnSync('git', ['remote', 'add', 'origin', repo.origin], { cwd: unbornLocal, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    const onlineWithOrigin = runBin(repo, 'gstack-checks', ['detect'], { GSTACK_OFFLINE: '' }, unbornLocal);
    expect(onlineWithOrigin.status).toBe(3);
    expect(onlineWithOrigin.err).toContain('git fetch origin master --depth=1');

    const offlineWithOrigin = runBin(repo, 'gstack-checks', ['detect'], { GSTACK_OFFLINE: '1' }, unbornLocal);
    expect(offlineWithOrigin.status).toBe(3);
    expect(offlineWithOrigin.err).toContain('GSTACK_OFFLINE');
    expect(offlineWithOrigin.err).not.toMatch(/git\s+fetch/i);
  }, 60_000);

  // Value: protects=GSTACK_OFFLINE=1 executes zero network git/gh subcommands (no gh pr view, git ls-remote, or git fetch) during detect;
  //   fails_when=resolveChecksBase shells out to gh or git ls-remote while GSTACK_OFFLINE=1; why_new=offline base-detection guard;
  //   seam=PATH shims for git and gh around real bin/gstack-checks detect; no_claim=Windows cmd shims (POSIX-only)
  test.skipIf(process.platform === 'win32')('GSTACK_OFFLINE=1 runs zero network git or gh subcommands during detect', () => {
    const repo = makeFixtureRepo({ prefix: 'gstack-checks-offline-shim-' });
    repos.push(repo);
    const gitEnv = { ...process.env, ...repo.env };
    const unfetched = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-checks-shim-repo-'));
    dirs.push(unfetched);
    expect(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: unfetched, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['remote', 'add', 'origin', repo.origin], { cwd: unfetched, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    write(unfetched, 'app.js', 'exports.x = 1;\n');
    expect(spawnSync('git', ['add', '-A'], { cwd: unfetched, env: gitEnv, timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['commit', '-qm', 'init'], { cwd: unfetched, env: gitEnv, timeout: 30_000 }).status).toBe(0);

    const origPath = process.env.PATH ?? '';
    const realGit = spawnSync('which', ['git'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    expect(realGit.length).toBeGreaterThan(0);
    const shQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
    const shimDir = path.join(unfetched, '.shim-bin');
    const logFile = path.join(unfetched, '.net-calls.log');
    fs.mkdirSync(shimDir);
    fs.writeFileSync(
      path.join(shimDir, 'git'),
      `#!/usr/bin/env bash\necho "git:$1" >> ${shQuote(logFile)}\nPATH=${shQuote(origPath)} exec ${shQuote(realGit)} "$@"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(shimDir, 'gh'),
      `#!/usr/bin/env bash\necho "gh:$1" >> ${shQuote(logFile)}\nexit 1\n`,
      { mode: 0o755 },
    );

    const res = runBin(repo, 'gstack-checks', ['detect'], { GSTACK_OFFLINE: '1', PATH: `${shimDir}:${origPath}` }, unfetched);
    expect(res.status, res.err).toBe(0);
    expect(res.out).toContain('CHECKS: none');
    expect(res.err).not.toContain('POLICY_SOURCE_UNAVAILABLE');
    expect(res.err).not.toMatch(/git\s+fetch/i);

    const calls = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n') : [];
    expect(calls).not.toContain('git:fetch');
    expect(calls).not.toContain('git:ls-remote');
    expect(calls).not.toContain('git:remote');
    expect(calls.some(c => c.startsWith('gh:'))).toBe(false);

    // Also verify the locally-present base path when HEAD is on main at origin/main (exercises baseContainsHead -> defaultBaseBranch).
    fs.writeFileSync(logFile, '');
    repo.git('checkout', '-q', 'main');
    try {
      const onBase = runBin(repo, 'gstack-checks', ['detect'], { GSTACK_OFFLINE: '1', PATH: `${shimDir}:${origPath}` });
      expect(onBase.status, onBase.err).toBe(0);
      expect(onBase.out).toContain('TESTS pregate selection against origin/main');
      const onBaseCalls = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : [];
      expect(onBaseCalls).not.toContain('git:fetch');
      expect(onBaseCalls).not.toContain('git:ls-remote');
      expect(onBaseCalls.some(c => c.startsWith('gh:'))).toBe(false);
    } finally {
      repo.git('checkout', '-q', 'feature');
    }
  }, 60_000);
});
