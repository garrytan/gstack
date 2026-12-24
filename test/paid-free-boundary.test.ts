import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isBuiltin } from 'node:module';
import { createHash } from 'node:crypto';
import { computePaidCaseSelection } from '../scripts/test-paid-shards';
import { FREE_ONLY_PR_FILES, PR_PROFILE_CASE_IDS, selectPrProfile, type PrProfileMaps } from '../scripts/test-pr-profile';
import { normalizeRelativePath } from '../scripts/test-strict-output';
import { normalizeRelativePath as freeNormalize } from '../scripts/test-free-shards';
import { PAID_TEST_GLOBS } from './helpers/paid-test-set';
import { E2E_TIERS, LLM_JUDGE_TOUCHFILES } from './helpers/touchfiles-data';
import { selectTests } from './helpers/test-selection';
import { sourceDependencyClosure } from '../crew/scripts/eval-input-cache';

const ROOT = path.resolve(import.meta.dir, '..');

function runnerDependencies(root: string, entries: string[]): string[] {
  const seen = new Set<string>();
  const parser = new Bun.Transpiler({ loader: 'tsx' });
  const visit = (file: string) => {
    file = fs.realpathSync(file);
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (relative.startsWith('../') || path.isAbsolute(relative)) throw new Error('Dependency outside checkout');
    if (seen.has(relative)) return;
    seen.add(relative);
    const contents = fs.readFileSync(file, 'utf8');
    if (relative.endsWith('.json')) {
      JSON.parse(contents);
      return;
    }
    const source = contents.replace(/^#![^\n]*(?:\n|$)/, '\n');
    let audited = source;
    if (relative === 'test/helpers/test-selection.ts') {
      if (createHash('sha256').update(source).digest('hex') !== 'd618192ed8d354df55ebe8df0c52d3437ef51b4517ef04513efced4ae097c6a6') {
        throw new Error('Re-audit the historical touchfile map loader before excluding its computed import');
      }
      audited = source.replace('`const m = await import(${JSON.stringify(dataPath)});`,', "'',");
    }
    const compiled = parser.transformSync(audited);
    const imports = [...parser.scanImports(source), ...parser.scanImports(compiled)];
    const nonliteral = compiled.replace(/(?<![\w.])(?:import|require)\s*\(\s*(['"])[^'"\n]+\1\s*\)/g, '');
    if (/\bimport\s*\(|\brequire\s*[([;,.?)]|\bcreateRequire\b/.test(nonliteral)) {
      throw new Error(`Unresolved module loading in ${relative}`);
    }
    for (const entry of imports) {
      if (isBuiltin(entry.path) || entry.path.startsWith('bun:')) continue;
      visit(Bun.resolveSync(entry.path, path.dirname(file)));
    }
  };
  for (const entry of entries) visit(path.join(root, entry));
  return [...seen].sort();
}

describe('paid/free dependency boundary', () => {
  test('shared normalization preserves the free export and path bytes', () => {
    expect(freeNormalize).toBe(normalizeRelativePath);
    for (const [input, expected] of [
      ['', ''], ['test/example.test.ts', 'test/example.test.ts'],
      ['test\\example.test.ts', 'test/example.test.ts'],
      ['.\\test\\..\\test\\example.test.ts', './test/../test/example.test.ts'],
      ['C:\\work\\test\\example.test.ts', 'C:/work/test/example.test.ts'],
    ]) expect(normalizeRelativePath(input)).toBe(expected);
  });

  test('the paid runner and all paid test static closures exclude every free-only exemption', () => {
    const runner = runnerDependencies(ROOT, ['scripts/test-paid-shards.ts', 'scripts/eval-select.ts']);
    const paid = [...new Set(PAID_TEST_GLOBS.flatMap(pattern => [...new Bun.Glob(pattern).scanSync(ROOT)]))];
    expect(paid.length).toBeGreaterThan(0);
    const all = sourceDependencyClosure(ROOT, ['test/helpers/llm-judge.ts', 'lib/eval-model.ts', 'test/helpers/eval-budgets.ts',
      'scripts/test-paid-shards.ts', 'scripts/test-strict-output.ts', 'scripts/eval-select.ts',
      'scripts/test-pr-profile.ts', '.github/workflows/evals.yml',
      'package.json', 'bun.lock', '.github/docker/Dockerfile.ci', ...paid]);
    for (const dependencies of [runner, all]) {
      expect(dependencies).toContain('scripts/lib/shard-engine.ts');
      expect(dependencies).toContain('test/helpers/test-selection.ts');
      expect(dependencies).toContain('lib/eval-frontier.json');
      expect(dependencies).not.toContain('scripts/eval-flake-rank.ts');
      for (const freeOnly of FREE_ONLY_PR_FILES) expect(dependencies).not.toContain(freeOnly);
    }
    expect(runnerDependencies(ROOT, ['scripts/eval-flake-rank.ts'])).toContain('scripts/test-free-shards.ts');
  });

  test('the runner audit follows re-exports, literal imports and requires; unknown loading fails closed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paid-imports-'));
    const write = (file: string, source: string) => fs.writeFileSync(path.join(root, file), source);
    try {
      write('entry.ts', "export * from './bridge';");
      write('bridge.ts', "export { value } from './free';");
      write('free.ts', 'export const value = 1;');
      expect(runnerDependencies(root, ['entry.ts'])).toContain('free.ts');
      for (const source of ["await import('./free');", "require('./free');", "module.require('./free');",
        "import './free';", "await import('./' + 'free');"]) {
        write('bridge.ts', source);
        expect(runnerDependencies(root, ['entry.ts'])).toContain('free.ts');
      }
      for (const source of [
        "const target = './free'; await import(target);",
        "const target = './free'; await import /* indirect */ (target);",
        "const target = 'free'; await import(`./${target}`);",
        "const target = './free'; require(target);",
        "const load = require; load('./free');",
        "const target = process.argv[2]; module.require(target);",
        "import { createRequire as loader } from 'node:module'; loader(import.meta.url)('./free');",
        "const target = process.argv[2]; await import('./' + target);",
        "import './missing';",
        'export {',
      ]) {
        write('bridge.ts', source);
        expect(() => runnerDependencies(root, ['entry.ts']), source).toThrow();
      }
      fs.mkdirSync(path.join(root, 'test/helpers'), { recursive: true });
      write('test/helpers/test-selection.ts', fs.readFileSync(path.join(ROOT, 'test/helpers/test-selection.ts'), 'utf8') + '\n');
      expect(() => runnerDependencies(root, ['test/helpers/test-selection.ts'])).toThrow('Re-audit');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('release metadata and crew templates never widen the PR gate; ETHOS.md selects only the prompts that quote it (#3499)', () => {
    // Release metadata no paid case reads keeps the PR profile, alone and beside a mapped prompt (#3499).
    for (const file of ['NOTICE.md', 'LICENSE', 'licenses/MIT-pstack.txt', 'captain/templates/merge-ask.md']) {
      expect(fs.existsSync(path.join(ROOT, file)), file).toBe(true);
      const result = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: [file, 'CHANGELOG.md'] });
      expect(result.coverage?.mode, file).toBe('pr');
      expect(result.coverage?.unknownFiles, file).toEqual([]);
      expect(result.selection, file).toEqual({ e2e: [], judges: [] });
    }
    // ETHOS.md is read by the /office-hours and /plan-ceo-review prompts, so it selects their cases, not the whole gate.
    const ethos = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: ['ETHOS.md', 'NOTICE.md'] });
    expect(ethos.coverage?.mode).toBe('pr');
    expect(ethos.coverage?.unknownFiles).toEqual([]);
    expect(ethos.selection.e2e).toContain('plan-ceo-review-plan-mode');
    expect(ethos.selection.e2e).toContain('office-hours-auto-mode');
    expect(ethos.selection.judges).toEqual([]);
    expect(ethos.selection.e2e!.length).toBeLessThan(10);
  });

  // Value: protects=a root guide that only README, docs and free tests read keeps a screen narrow, and a root doc a paid prompt quotes still selects beside it; fails_when=a guide-only PR restores every gate case as a "real unknown dependency" (GST-1027: screens 41246728073 and 41321112436 ran the full suite for it);
  //   why_new=the README regex in knownNonBehaviorFile names only five root docs; seam=FREE_ONLY_PR_FILES in scripts/test-pr-profile.ts; no_claim=the train gate's full census
  test('USING_GBRAIN_WITH_GSTACK.md selects no paid case; ETHOS.md beside it keeps its selection (GST-1027)', () => {
    const guide = 'USING_GBRAIN_WITH_GSTACK.md';
    expect(fs.existsSync(path.join(ROOT, guide))).toBe(true);
    const alone = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: [guide] });
    expect([alone.coverage?.mode, alone.coverage?.unknownFiles, alone.selection]).toEqual(['pr', [], { e2e: [], judges: [] }]);
    const ethos = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: ['ETHOS.md'] });
    expect(ethos.selection.e2e!.length).toBeGreaterThan(0);
    const both = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: [guide, 'ETHOS.md'] });
    expect([both.coverage?.mode, both.selection]).toEqual(['pr', ethos.selection]);
  });

  // Value: protects=editing the root BROWSER.md reference doc never restores the full paid gate, while an adjacent mapped doc keeps its selection; fails_when=a BROWSER.md edit falls back to full-fallback as a real unknown dependency;
  //   why_new=knownNonBehaviorFile exempted five root docs and USING_GBRAIN_WITH_GSTACK.md but omitted BROWSER.md; seam=FREE_ONLY_PR_FILES in scripts/test-pr-profile.ts; no_claim=the train gate's full census
  test('BROWSER.md selects no paid case; ETHOS.md beside it keeps its selection', () => {
    const doc = 'BROWSER.md';
    expect(fs.existsSync(path.join(ROOT, doc))).toBe(true);
    const alone = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: [doc] });
    expect([alone.coverage?.mode, alone.coverage?.unknownFiles, alone.selection]).toEqual(['pr', [], { e2e: [], judges: [] }]);
    const ethos = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: ['ETHOS.md'] });
    expect(ethos.selection.e2e!.length).toBeGreaterThan(0);
    const both = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: [doc, 'ETHOS.md'] });
    expect([both.coverage?.mode, both.coverage?.unknownFiles, both.selection]).toEqual(['pr', [], ethos.selection]);
  });

  test('only audited free-only dependencies avoid unknown-dependency fallback', () => {
    for (const file of [...FREE_ONLY_PR_FILES, 'scripts\\test-free-shards.ts']) {
      const result = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: [file] });
      expect(result.coverage?.mode).toBe('pr');
      expect(result.coverage?.unknownFiles).toEqual([]);
      expect(result.selection).toEqual({ e2e: [], judges: [] });
    }
    // Tracked files outside every mapping and outside the derivable directories restore the full gate.
    for (const file of ['SECURITY.md', 'conductor.json']) {
      const result = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: [FREE_ONLY_PR_FILES[0], file] });
      expect(result.coverage?.mode, file).toBe('full-fallback');
      expect(result.coverage?.unknownFiles).toContain(file);
      expect(result.selection.e2e).toEqual(Object.keys(E2E_TIERS).filter(id => E2E_TIERS[id] === 'gate').sort());
      expect(result.selection.judges).toEqual(Object.keys(LLM_JUDGE_TOUCHFILES).sort());
    }
    // A tracked file under a derivable directory that no paid case's reference closure reaches is consumed by no paid case.
    // (scripts/eval-flake-rank.ts was the example until the ship-measure seeded case's closure reached it.)
    const unconsumed = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: ['scripts/eval-tier-report.ts'] });
    expect(unconsumed.coverage?.mode).toBe('pr');
    expect(unconsumed.coverage?.noConsumerFiles).toEqual(['scripts/eval-tier-report.ts']);
    // A path absent from the head tree is a deletion: with no live reference it has no consumer.
    for (const file of ['scripts/new-helper.ts', 'lib/new-runtime.ts', 'test/helpers/new-helper.ts', '.github/workflows/new-free-tests.yml']) {
      const deleted = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: [file] });
      expect({ file, mode: deleted.coverage?.mode }).toEqual({ file, mode: 'pr' });
      expect(deleted.coverage?.noConsumerFiles).toEqual([file]);
    }
    const missingBase = computePaidCaseSelection({ profile: 'pr', env: { EVALS_BASE: 'missing-boundary-ref' },
      changedFiles: ['package.json'] });
    expect(missingBase.coverage?.mode).toBe('full-fallback');
  });

  test('mapped shared infrastructure retains every fast PR case and judge, as at 06ed920', () => {
    for (const file of ['scripts/test-pr-profile.ts', 'scripts/test-strict-output.ts',
      'scripts/test-paid-shards.ts', 'test/helpers/eval-budgets.ts']) {
      const result = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles: [FREE_ONLY_PR_FILES[0], file] });
      expect(result.coverage?.mode, file).toBe('pr');
      expect(result.coverage?.unknownFiles).toEqual([]);
      expect(result.selection.e2e).toEqual([...PR_PROFILE_CASE_IDS].sort());
      expect(result.selection.judges).toEqual(Object.keys(LLM_JUDGE_TOUCHFILES).sort());
    }
  });

  test('PR 2956 retains its mapped paid checks without the free runner restoring broad cases', () => {
    const changedFiles = [
      'plan-eng-review/SKILL.md', 'plan-eng-review/SKILL.md.tmpl',
      'plan-eng-review/sections/review-sections.md', 'plan-eng-review/sections/review-sections.md.tmpl',
      'scripts/test-free-shards.ts', 'scripts/test-strict-output.ts',
      'test/eng-scope-entry-ap.test.ts', 'test/helpers/plan-floor-review.ts',
      'test/plan-floor-permission.test.ts', 'test/plan-floor-review.test.ts',
      'test/plan-review-cases.test.ts', 'test/plan-scope-selection.test.ts',
      'test/strict-output-formats.test.ts',
    ];
    const result = computePaidCaseSelection({ profile: 'pr', env: {}, changedFiles });
    const withoutFree = computePaidCaseSelection({ profile: 'pr', env: {},
      changedFiles: changedFiles.filter(file => file !== 'scripts/test-free-shards.ts') });
    expect(result).toEqual(withoutFree);
    expect(result.coverage?.mode).toBe('pr');
    expect(result.coverage?.unknownFiles).toEqual([]);
    expect(result.selection.e2e).toEqual([...PR_PROFILE_CASE_IDS].sort());
    expect(result.selection.judges).toEqual(Object.keys(LLM_JUDGE_TOUCHFILES).sort());
    expect(result.coverage?.deferred.some(item => item.id === 'review-base-branch')).toBe(true);
    expect(result.coverage?.needsFullValidation).toBe(false);
  });

  test('mapped E2E, judge and global dependencies still win over the free-only exemption', () => {
    const file = FREE_ONLY_PR_FILES[0];
    for (const category of ['e2e', 'judge', 'global']) {
      const maps: PrProfileMaps = {
        e2eTouchfiles: { fast: category === 'e2e' ? [file] : ['skill/**'], broad: ['other/**'] },
        tiers: { fast: 'gate', broad: 'gate' },
        judgeTouchfiles: { quality: category === 'judge' ? [file] : ['skill/**'] },
        globalTouchfiles: category === 'global' ? [file] : [],
      };
      const e2e = selectTests([file], maps.e2eTouchfiles, maps.globalTouchfiles);
      const judges = selectTests([file], maps.judgeTouchfiles, maps.globalTouchfiles);
      const result = selectPrProfile({ changedFiles: [file], maps, profile: ['fast'],
        selectedE2E: e2e.selected, selectedJudges: judges.selected });
      expect(result.mode).toBe('pr');
      expect(result.e2e).toEqual(category === 'judge' ? [] : ['fast']);
      expect(result.judges).toEqual(category === 'e2e' ? [] : ['quality']);
    }
    const real = computePaidCaseSelection({ profile: 'pr', env: {},
      changedFiles: [file, 'plan-ceo-review/SKILL.md.tmpl', 'retro/SKILL.md'] });
    expect(real.coverage?.mode).toBe('pr');
    expect(real.selection.e2e).toContain('auq-format-gate');
    expect(real.selection.e2e?.every(id => PR_PROFILE_CASE_IDS.includes(id as typeof PR_PROFILE_CASE_IDS[number]))).toBe(true);
  });
});
