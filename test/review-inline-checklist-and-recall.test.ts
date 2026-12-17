import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  buildActiveReviewChecklist,
  classifyReviewPrType,
  formatActiveChecklistMarkers,
  isDocOnlyPath,
  isTestPath,
  normalizeRepoPath,
  normalizeReviewPath,
  selectDiffTriggeredSpecialists,
} from '../lib/review-precision';
import { checkContract, lookupContract, type Transcript } from '../lib/skill-contract';
import { HOST_PATHS } from '../scripts/resolvers/types';
import { generateReviewInlineOutsidePreflight } from '../scripts/resolvers/outside-voice';

const ROOT = path.resolve(import.meta.dir, '..');
const PRECISION_BIN = path.join(ROOT, 'bin', 'gstack-review-precision');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'review-inline-checklist-'));

afterAll(() => {
  fs.rmSync(TEMP, { recursive: true, force: true });
});

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'GSTACK_OFFLINE',
    'GSTACK_NO_VOICE',
    'CODEX_MODE',
    'CODEX_THREAD_ID',
    'CODEX_SANDBOX',
    'CLAUDECODE',
    'GSTACK_ACTIVE_HOST',
    'GSTACK_HOME',
    'GSTACK_STATE_DIR',
    'GSTACK_STATE_ROOT',
    'CLAUDE_PLUGIN_DATA',
  ]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function initGitFixture(name: string, files: Record<string, string>, baseFiles: Record<string, string> = { 'README.md': '# Fixture\n' }): { repo: string; baseSha: string } {
  const repo = fs.mkdtempSync(path.join(TEMP, name));
  const git = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'commit.gpgsign', 'false']);
  for (const [rel, body] of Object.entries(baseFiles)) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);
  git(['checkout', '-qb', 'feature']);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  git(['add', '.']);
  git(['commit', '-qm', 'feature']);
  return { repo, baseSha };
}

describe('structural active checklist emission in gstack-review-precision select', () => {
  test('selectDiffTriggeredSpecialists emits PR type and surface-matched checklist items for TS, Python, Go, docs, CI, and mixed diffs', () => {
    const tsSel = selectDiffTriggeredSpecialists({
      changedPaths: ['packages/core/src/sync/provider.ts'],
      diffLines: 120,
    }) as ReturnType<typeof selectDiffTriggeredSpecialists> & {
      prType?: string;
      activeChecklist?: Array<{ id: string; pass: string; text: string }>;
      checklistNotApplicable?: string[];
    };
    expect(tsSel.prType).toBe('application');
    expect(tsSel.checklistNotApplicable).toEqual([]);
    const tsIds = (tsSel.activeChecklist ?? []).map((i) => i.id);
    expect(tsIds).toContain('state-data-preservation');
    expect(tsIds).toContain('boundaries-contracts');
    expect(tsIds).toContain('enum-callers-sideways');
    expect(tsIds).toContain('concurrency-safety');
    expect(tsIds).toContain('gate-integrity');
    expect(tsIds).toContain('approval-classes-repairs');
    expect(tsIds).toContain('ts-js');
    expect(tsSel.activeChecklist?.find((i) => i.id === 'gate-integrity')?.text).toContain('prereg-with-results');
    expect(tsSel.activeChecklist?.find((i) => i.id === 'approval-classes-repairs')?.text).toContain('gstack-approval-classes check --base <base>');
    expect(tsIds).toContain('edge-case-inline');
    expect(tsIds).toContain('calibration');
    expect(tsIds).not.toContain('python');
    expect(tsIds).not.toContain('go');

    const pySel = selectDiffTriggeredSpecialists({
      changedPaths: ['cli/commands/backup.py', 'tests/test_backup.py'],
      diffLines: 90,
      prodDiffLines: 60,
      testDiffLines: 30,
    }) as typeof tsSel;
    expect(pySel.prType).toBe('application');
    const pyIds = (pySel.activeChecklist ?? []).map((i) => i.id);
    expect(pyIds).toContain('python');
    expect(pyIds).toContain('tests');
    expect(pyIds).not.toContain('go');
    expect(pyIds).not.toContain('ts-js');

    const goSel = selectDiffTriggeredSpecialists({
      changedPaths: ['pkg/k8s/controllers/reconciler.go'],
      diffLines: 140,
    }) as typeof tsSel;
    expect(goSel.prType).toBe('application');
    const goIds = (goSel.activeChecklist ?? []).map((i) => i.id);
    expect(goIds).toContain('go');
    expect(goIds).not.toContain('python');
    expect(goIds).not.toContain('ts-js');

    // Non-app PR types (docs-only, CI/infra, scripts/tooling) always include all five mandatory checklist categories
    const docsSel = selectDiffTriggeredSpecialists({
      changedPaths: ['docs/guide.md', 'README.md'],
      diffLines: 40,
    }) as typeof tsSel;
    expect(docsSel.prType).toBe('docs-only');
    const docsIds = (docsSel.activeChecklist ?? []).map((i) => i.id);
    expect(docsIds).toContain('gate-integrity');
    expect(docsIds).toContain('shell-injection');
    expect(docsIds).toContain('completeness-gaps');
    expect(docsIds).toContain('distribution-ci');
    expect(docsIds).toContain('repo-conventions');
    expect((docsSel.checklistNotApplicable ?? []).length).toBe(9);

    // PR-type classifier parity with review/checklist.md + Windows/prompt edge cases
    expect(classifyReviewPrType(['review/SKILL.md.tmpl', 'review/SKILL.md'])).toBe('application');
    expect(classifyReviewPrType(['bin/gstack-approval-classes'])).toBe('application');
    expect(classifyReviewPrType(['package.json', 'bun.lock'])).toBe('application');
    expect(classifyReviewPrType(['Dockerfile.ci'])).toBe('CI/infra');
    expect(classifyReviewPrType(['scripts/build.bat'])).toBe('scripts/tooling');
    expect(classifyReviewPrType(['docs/skills.md', 'review/checklist.md'])).toBe('mixed');
    expect(classifyReviewPrType(['assets/logo.svg'])).toBe('application');
    expect(classifyReviewPrType(['.\\docs\\guide.md'])).toBe('docs-only');
    expect(classifyReviewPrType(['.\\.github\\workflows\\ci.yml'])).toBe('CI/infra');
    expect(classifyReviewPrType(['././docs/guide.md'])).toBe('docs-only');
    expect(classifyReviewPrType(['docs/AGENTS.md'])).toBe('application');
    expect(classifyReviewPrType([])).toBe('application');

    const ciSel = selectDiffTriggeredSpecialists({
      changedPaths: ['.github/workflows/ci.yml'],
      diffLines: 25,
    }) as typeof tsSel;
    expect(ciSel.prType).toBe('CI/infra');
    const ciIds = (ciSel.activeChecklist ?? []).map((i) => i.id);
    expect(ciIds).toContain('gate-integrity');
    expect(ciIds).toContain('shell-injection');
    expect(ciIds).toContain('distribution-ci');
    expect(ciIds).not.toContain('state-machines');
    expect(ciSel.highRiskTriggers).not.toContain('state-machine');
    expect(ciSel.checklistNotApplicable).toContain('Race Conditions & Concurrency');
    expect(ciSel.checklistNotApplicable).toContain('Enum & Value Completeness');
    expect((ciSel.checklistNotApplicable ?? []).length).toBe(9);

    // Buildkite pipeline.yml also excludes path-only STATE_MACHINE_PATH unless SCOPE_STATE_MACHINE=true
    const buildkiteSel = selectDiffTriggeredSpecialists({
      changedPaths: ['.buildkite/pipeline.yml'],
      diffLines: 30,
    });
    expect(buildkiteSel.prType).toBe('CI/infra');
    expect(buildkiteSel.highRiskTriggers).not.toContain('state-machine');
    expect(buildkiteSel.activeChecklist.map((i) => i.id)).not.toContain('state-machines');
    expect(buildkiteSel.checklistNotApplicable).toContain('Race Conditions & Concurrency');

    const scopedCiSm = selectDiffTriggeredSpecialists({
      changedPaths: ['.github/workflows/ci.yml'],
      diffLines: 25,
      scope: { SCOPE_STATE_MACHINE: 'true' },
    });
    expect(scopedCiSm.prType).toBe('CI/infra');
    expect(scopedCiSm.highRiskTriggers).toContain('state-machine');
    expect(scopedCiSm.activeChecklist.map((i) => i.id)).toContain('state-machines');
    expect(scopedCiSm.checklistNotApplicable).not.toContain('Race Conditions & Concurrency');
    expect(scopedCiSm.checklistNotApplicable).not.toContain('Enum & Value Completeness');

    // App workflow paths still trigger state-machines via path-only matching
    const appWorkflowSel = selectDiffTriggeredSpecialists({
      changedPaths: ['src/workflow/order.ts'],
      diffLines: 40,
    });
    expect(appWorkflowSel.prType).toBe('application');
    expect(appWorkflowSel.highRiskTriggers).toContain('state-machine');
    expect(appWorkflowSel.activeChecklist.map((i) => i.id)).toContain('state-machines');

    const scriptSel = selectDiffTriggeredSpecialists({
      changedPaths: ['scripts/release.sh', 'Makefile'],
      diffLines: 35,
    }) as typeof tsSel;
    expect(scriptSel.prType).toBe('scripts/tooling');
    expect((scriptSel.activeChecklist ?? []).map((i) => i.id)).toContain('shell-injection');

    const mixedSel = selectDiffTriggeredSpecialists({
      changedPaths: ['.github/workflows/ci.yml', 'src/auth/token.ts'],
      diffLines: 80,
    }) as typeof tsSel;
    expect(mixedSel.prType).toBe('mixed');
    const mixedIds = (mixedSel.activeChecklist ?? []).map((i) => i.id);
    expect(mixedIds).toContain('auth-security');
    expect(mixedIds).toContain('ts-js');
    expect(mixedIds).toContain('ci-scripts');
    expect(mixedSel.checklistNotApplicable).toEqual([]);

    // Mixed docs + app negative control must NOT emit ci-scripts
    const mixedDocsApp = selectDiffTriggeredSpecialists({
      changedPaths: ['docs/guide.md', 'src/app.ts'],
      diffLines: 40,
    });
    expect(mixedDocsApp.prType).toBe('mixed');
    expect(mixedDocsApp.activeChecklist.map((i) => i.id)).not.toContain('ci-scripts');

    // CI/infra and scripts/tooling diffs with auth/security triggers STILL emit auth-security
    for (const p of ['k8s/rbac.yaml', 'infra/iam-policy.tf', 'scripts/auth-rotate.sh']) {
      const secNonApp = selectDiffTriggeredSpecialists({ changedPaths: [p], diffLines: 60 });
      expect(secNonApp.activeChecklist.map((i) => i.id), p).toContain('auth-security');
    }
    const scopedCiAuth = selectDiffTriggeredSpecialists({
      changedPaths: ['.github/workflows/deploy.yml'],
      diffLines: 20,
      scope: { SCOPE_AUTH: 'true' },
    });
    expect(scopedCiAuth.prType).toBe('CI/infra');
    expect(scopedCiAuth.activeChecklist.map((i) => i.id)).toContain('auth-security');

    // Non-app money/gate/concurrency diffs (bin/gstack-lock.sh, install.sh, CI billing gate) emit CRITICAL rule and clear Race Conditions
    for (const p of ['bin/gstack-lock.sh', 'install.sh', '.github/workflows/billing-gate.yml']) {
      const mgc = selectDiffTriggeredSpecialists({ changedPaths: [p], diffLines: 45 });
      expect(['CI/infra', 'scripts/tooling']).toContain(mgc.prType);
      expect(mgc.highRiskTriggers, p).toContain('money/gate/concurrency');
      const rule = mgc.activeChecklist.find((i) => i.id === 'money-gate-concurrency');
      expect(rule, p).toBeDefined();
      expect(rule?.pass, p).toBe('CRITICAL');
      expect(mgc.checklistNotApplicable, p).not.toContain('Race Conditions & Concurrency');
    }
    // App and mixed diffs already carry concurrency-safety and must NOT duplicate money-gate-concurrency
    const appLock = selectDiffTriggeredSpecialists({ changedPaths: ['src/billing/lock.ts'], diffLines: 45 });
    expect(appLock.prType).toBe('application');
    expect(appLock.highRiskTriggers).toContain('money/gate/concurrency');
    expect(appLock.activeChecklist.map((i) => i.id)).toContain('concurrency-safety');
    expect(appLock.activeChecklist.map((i) => i.id)).not.toContain('money-gate-concurrency');

    const mixedLock = selectDiffTriggeredSpecialists({ changedPaths: ['bin/gstack-lock.sh', 'src/app.ts'], diffLines: 45 });
    expect(mixedLock.prType).toBe('mixed');
    expect(mixedLock.activeChecklist.map((i) => i.id)).toContain('concurrency-safety');
    expect(mixedLock.activeChecklist.map((i) => i.id)).not.toContain('money-gate-concurrency');

    // Non-app surface rules: migrations-sql, api-contract, tests, frontend-view negative control, and docs-only guard
    const nonAppMigrations = selectDiffTriggeredSpecialists({
      changedPaths: ['scripts/migrate.sh'],
      diffLines: 30,
      scope: { SCOPE_MIGRATIONS: 'true' },
    });
    expect(nonAppMigrations.prType).toBe('scripts/tooling');
    expect(nonAppMigrations.activeChecklist.map((i) => i.id)).toContain('migrations-sql');
    expect(nonAppMigrations.checklistNotApplicable).not.toContain('SQL & Data Safety');
    expect(nonAppMigrations.checklistNotApplicable).not.toContain('Column/Field Name Safety');

    const nonAppApi = selectDiffTriggeredSpecialists({
      changedPaths: ['k8s/api/ingress.yaml'],
      diffLines: 30,
    });
    expect(nonAppApi.prType).toBe('CI/infra');
    expect(nonAppApi.activeChecklist.map((i) => i.id)).toContain('api-contract');
    expect(nonAppApi.checklistNotApplicable).not.toContain('Type Coercion at Boundaries');

    const nonAppTests = selectDiffTriggeredSpecialists({
      changedPaths: ['tests/run.sh'],
      diffLines: 25,
    });
    expect(nonAppTests.prType).toBe('scripts/tooling');
    expect(nonAppTests.activeChecklist.map((i) => i.id)).toContain('tests');
    expect(nonAppTests.activeChecklist.map((i) => i.id)).not.toContain('money-gate-concurrency');

    // Non-app PRs with explicit SCOPE_FRONTEND emit frontend-view and clear View/Frontend from NOT_APPLICABLE; without hasFrontend they keep it NOT_APPLICABLE
    const nonAppFrontendScoped = buildActiveReviewChecklist({
      changedPaths: ['.github/workflows/ci.yml'],
      hasFrontend: true,
      reviewMode: 'single-pass-inline',
    });
    expect(nonAppFrontendScoped.prType).toBe('CI/infra');
    expect(nonAppFrontendScoped.items.map((i) => i.id)).toContain('frontend-view');
    expect(nonAppFrontendScoped.notApplicable).not.toContain('View/Frontend');

    const nonAppFrontendNegative = buildActiveReviewChecklist({
      changedPaths: ['.github/workflows/ci.yml'],
      hasFrontend: false,
      reviewMode: 'single-pass-inline',
    });
    expect(nonAppFrontendNegative.prType).toBe('CI/infra');
    expect(nonAppFrontendNegative.items.map((i) => i.id)).not.toContain('frontend-view');
    expect(nonAppFrontendNegative.notApplicable).toContain('View/Frontend');

    // Executable source/frontend/script files under .github/ or matching Dockerfile* must NOT be swallowed as CI/infra
    for (const p of [
      '.github/actions/deploy-state-machine/index.ts',
      'src/dockerfile_state_machine.ts',
      'pkg/dockerfile-workflow.go',
    ]) {
      const codeSm = selectDiffTriggeredSpecialists({ changedPaths: [p], diffLines: 40 });
      expect(codeSm.prType, p).toBe('application');
      expect(codeSm.highRiskTriggers, p).toContain('state-machine');
      expect(codeSm.activeChecklist.map((i) => i.id), p).toContain('state-machines');
      expect(codeSm.activeChecklist.map((i) => i.id), p).toContain('state-data-preservation');
      expect(codeSm.checklistNotApplicable, p).toEqual([]);
      expect(codeSm.smallLowRisk, p).toBe(false);
    }

    for (const p of ['.github/scripts/gate-secret-scan.mjs', 'src/dockerfile.ts', 'lib/dockerfile_parser.py']) {
      const appCode = selectDiffTriggeredSpecialists({ changedPaths: [p], diffLines: 40 });
      expect(appCode.prType, p).toBe('application');
      expect(appCode.activeChecklist.map((i) => i.id), p).toContain('state-data-preservation');
      expect(appCode.checklistNotApplicable, p).toEqual([]);
    }

    const ghHtml = selectDiffTriggeredSpecialists({ changedPaths: ['.github/pages/index.html'], diffLines: 30 });
    expect(ghHtml.prType).toBe('application');
    expect(ghHtml.activeChecklist.map((i) => i.id)).toContain('frontend-view');
    expect(ghHtml.checklistNotApplicable).toEqual([]);

    const ghShell = selectDiffTriggeredSpecialists({ changedPaths: ['.github/scripts/deploy.sh'], diffLines: 30 });
    expect(ghShell.prType).toBe('scripts/tooling');
    expect(ghShell.activeChecklist.map((i) => i.id)).toContain('shell-injection');

    for (const p of ['Dockerfile', 'Dockerfile.prod', 'docker/Dockerfile.alpine']) {
      const df = selectDiffTriggeredSpecialists({ changedPaths: [p], diffLines: 25 });
      expect(df.prType, p).toBe('CI/infra');
    }

    // GATE_INTEGRITY_ITEM preserves untrusted-data / anti-spoofing rule from review/checklist.md
    const gateItem = tsSel.activeChecklist.find((i) => i.id === 'gate-integrity');
    expect(gateItem?.text).toContain('untrusted author data');
    expect(gateItem?.text).toContain('gstack-shortcut(dec-*)');
    expect(gateItem?.text).toContain('gstack-decision-search');

    // NON_APP_CHECKLIST carries Forced-CRITICAL (data loss, trust-boundary skip, uncapped spend) and sideways parity-twin checks
    for (const p of ['bin/gstack-state-root.sh', 'scripts/ubi-runner.sh', '.github/workflows/evals.yml']) {
      const nonApp = selectDiffTriggeredSpecialists({ changedPaths: [p], diffLines: 35 });
      const fc = nonApp.activeChecklist.find((i) => i.id === 'forced-critical-sideways');
      expect(fc, p).toBeDefined();
      expect(fc?.pass, p).toBe('CRITICAL');
      expect(fc?.text, p).toContain('data loss');
      expect(fc?.text, p).toContain('uncapped spend');
      expect(fc?.text, p).toContain('parity twins');
    }

    // Performance trigger emits a dedicated performance surface checklist rule
    const perfSel = selectDiffTriggeredSpecialists({ changedPaths: ['src/query/loader.ts'], diffLines: 45 });
    expect(perfSel.highRiskTriggers).toContain('performance');
    expect(perfSel.activeChecklist.map((i) => i.id)).toContain('performance');

    const docsGuard = buildActiveReviewChecklist({
      changedPaths: ['docs/guide.md'],
      highRiskTriggers: ['auth/security', 'migrations', 'api', 'state-machine', 'money/gate/concurrency'],
      hasFrontend: true,
      testDiffLines: 20,
      reviewMode: 'single-pass-inline',
    });
    expect(docsGuard.prType).toBe('docs-only');
    expect(docsGuard.items.map((i) => i.id)).toEqual([
      'gate-integrity',
      'approval-classes-repairs',
      'shell-injection',
      'forced-critical-sideways',
      'completeness-gaps',
      'distribution-ci',
      'repo-conventions',
      'edge-case-inline',
      'calibration',
    ]);
    expect(docsGuard.notApplicable.length).toBe(9);

    // Exported normalizeReviewPath behaves identically across Windows \ and repeated ./ prefixes
    expect(normalizeReviewPath('  .\\docs\\guide.md  ')).toBe('docs/guide.md');
    expect(normalizeReviewPath('././.github\\workflows\\ci.yml')).toBe('.github/workflows/ci.yml');
    expect(normalizeRepoPath('.\\src\\auth.ts')).toBe('src/auth.ts');
    expect(isDocOnlyPath('././docs\\guide.md')).toBe(true);
    expect(isTestPath('.\\tests\\backup.test.ts')).toBe(true);
    const winCiSel = selectDiffTriggeredSpecialists({
      changedPaths: ['.\\.github\\workflows\\billing-gate.yml'],
      diffLines: 25,
    });
    expect(winCiSel.prType).toBe('CI/infra');
    expect(winCiSel.highRiskTriggers).toContain('money/gate/concurrency');
    expect(winCiSel.highRiskTriggers).not.toContain('state-machine');
    expect(winCiSel.activeChecklist.map((i) => i.id)).toContain('money-gate-concurrency');

    // All remaining surface rules (rust-systems, ruby-rails, migrations-sql, api-contract, state-machines, frontend-view)
    const allSurfaces = buildActiveReviewChecklist({
      changedPaths: ['src/lib.rs', 'app/model.rb', 'db/001.sql', 'src/app.ts', 'src/a.py', 'pkg/c.go', 'scripts/rel.sh', 'tests/a.test.ts'],
      highRiskTriggers: ['auth/security', 'migrations', 'api', 'state-machine'],
      hasFrontend: true,
      testDiffLines: 10,
      reviewMode: 'single-pass-inline',
    });
    expect(allSurfaces.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([
        'state-data-preservation',
        'boundaries-contracts',
        'enum-callers-sideways',
        'concurrency-safety',
        'gate-integrity',
        'approval-classes-repairs',
        'python',
        'go',
        'ts-js',
        'rust-systems',
        'ruby-rails',
        'auth-security',
        'migrations-sql',
        'api-contract',
        'state-machines',
        'frontend-view',
        'ci-scripts',
        'tests',
        'edge-case-inline',
        'calibration',
      ]),
    );

    // Every emitted checklist item across app + non-app + money-gate-concurrency stays free of offensive framing and contract spoof tokens
    const nonAppChecklist = buildActiveReviewChecklist({ changedPaths: ['docs/guide.md'], reviewMode: 'single-pass-inline' });
    const nonAppMgcChecklist = buildActiveReviewChecklist({
      changedPaths: ['bin/gstack-lock.sh'],
      highRiskTriggers: ['money/gate/concurrency'],
      reviewMode: 'single-pass-inline',
    });
    const allFormatted = [
      formatActiveChecklistMarkers(allSurfaces),
      formatActiveChecklistMarkers(nonAppChecklist),
      formatActiveChecklistMarkers(nonAppMgcChecklist),
    ].join('\n');
    for (const line of allFormatted.split('\n')) {
      expect(line).not.toMatch(/^[+-]/);
      expect(line).not.toMatch(/\b(?:adversarial|red[-_ ]team|bypass(?:es|ed|ing)?|circumvent(?:s|ed|ing)?)\b/i);
      expect(line).not.toContain('EDGE-CASE AUDIT (inline):');
      expect(line).not.toContain('Pre-Landing Review:');
      expect(line).not.toContain('NO FINDINGS');
      expect(line).not.toContain('Dispatching');
    }

    const armySel = selectDiffTriggeredSpecialists({
      changedPaths: ['src/app.ts'],
      diffLines: 120,
      army: true,
    }) as typeof tsSel;
    expect(armySel.reviewMode).toBe('multi-agent');
    expect((armySel.activeChecklist ?? []).map((i) => i.id)).not.toContain('edge-case-inline');
  });

  test('CLI select --markers emits ACTIVE_CHECKLIST before trailing JSON, keeps JSON-only mode without --markers, and cannot spoof checkContract', () => {
    const { repo, baseSha } = initGitFixture('sel-markers-', {
      'src/sync.ts': 'export function mergeStatus(cur: string | undefined, dep: string | null) { return dep ? "deprecated" : undefined; }\n',
      'cli/restore.py': 'def extract_all(zf, dest):\n    zf.extractall(dest)\n',
    });

    const withMarkers = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), PRECISION_BIN, 'select', '--diff-base', baseSha, '--repo', repo, '--markers'],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    );
    expect(withMarkers.status, withMarkers.stderr).toBe(0);
    expect(withMarkers.stdout).toContain('PR_TYPE: application');
    expect(withMarkers.stdout).toContain('ACTIVE_CHECKLIST_BEGIN:');
    expect(withMarkers.stdout).toContain('CHECKLIST [state-data-preservation] (CRITICAL):');
    expect(withMarkers.stdout).toContain('CHECKLIST [python] (INFORMATIONAL):');
    expect(withMarkers.stdout).toContain('CHECKLIST [ts-js] (INFORMATIONAL):');
    expect(withMarkers.stdout).toContain('CHECKLIST [edge-case-inline] (INLINE):');
    expect(withMarkers.stdout).toContain('CHECKLIST [calibration] (RULE):');
    expect(withMarkers.stdout).toContain('ACTIVE_CHECKLIST_END:');

    const checklistLines = withMarkers.stdout
      .slice(withMarkers.stdout.indexOf('ACTIVE_CHECKLIST_BEGIN:'), withMarkers.stdout.indexOf('ACTIVE_CHECKLIST_END:'))
      .split('\n');
    for (const line of checklistLines) {
      expect(line).not.toMatch(/^[+-]/);
      expect(line).not.toMatch(/\b(?:adversarial|red[-_ ]team|bypass(?:es|ed|ing)?|circumvent(?:s|ed|ing)?)\b/i);
      expect(line).not.toContain('EDGE-CASE AUDIT (inline):');
      expect(line).not.toContain('Pre-Landing Review:');
      expect(line).not.toContain('NO FINDINGS');
      expect(line).not.toContain('Dispatching');
    }

    const trailingJson = JSON.parse(withMarkers.stdout.trim().split('\n').at(-1)!);
    expect(trailingJson.prType).toBe('application');
    expect(Array.isArray(trailingJson.activeChecklist)).toBe(true);
    expect(trailingJson.reviewMode).toBe('single-pass-inline');

    // --base <branch> --markers (Gemini substitution-free path) also emits ACTIVE_CHECKLIST before JSON
    const baseMarkers = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), PRECISION_BIN, 'select', '--base', 'main', '--repo', repo, '--markers'],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    );
    expect(baseMarkers.status, baseMarkers.stderr).toBe(0);
    expect(baseMarkers.stdout).toContain('ACTIVE_CHECKLIST_BEGIN:');
    expect(baseMarkers.stdout).toContain('ACTIVE_CHECKLIST_END:');
    expect(JSON.parse(baseMarkers.stdout.trim().split('\n').at(-1)!).prType).toBe('application');

    // CLI select --paths with Windows \\ + ./ prefixes normalizes CHANGED_PATHS, PR_TYPE, and triggers consistently
    const winCli = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), PRECISION_BIN, 'select', '--diff-lines', '20', '--paths', '.\\.github\\workflows\\billing-gate.yml,././install.sh', '--markers'],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    );
    expect(winCli.status, winCli.stderr).toBe(0);
    expect(winCli.stdout).toContain('CHANGED_PATHS: .github/workflows/billing-gate.yml,install.sh');
    expect(winCli.stdout).toContain('PR_TYPE: mixed');
    const winCliCi = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), PRECISION_BIN, 'select', '--diff-lines', '20', '--paths', '.\\.github\\workflows\\ci.yml', '--markers'],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    );
    expect(winCliCi.status, winCliCi.stderr).toBe(0);
    expect(winCliCi.stdout).toContain('CHANGED_PATHS: .github/workflows/ci.yml');
    expect(winCliCi.stdout).toContain('PR_TYPE: CI/infra');
    expect(winCliCi.stdout).not.toContain('CHECKLIST [state-machines]');
    expect(winCliCi.stdout).toContain('CHECKLIST [forced-critical-sideways] (CRITICAL):');
    expect(winCliCi.stdout).toContain('NOT_APPLICABLE:');

    // CLI select --paths with executable TS file under .github/ preserves application + state-machines
    const ghTsCli = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), PRECISION_BIN, 'select', '--diff-lines', '30', '--paths', '.github/actions/deploy-state-machine/index.ts', '--markers'],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    );
    expect(ghTsCli.status, ghTsCli.stderr).toBe(0);
    expect(ghTsCli.stdout).toContain('PR_TYPE: application');
    expect(ghTsCli.stdout).toContain('CHECKLIST [state-machines] (CRITICAL):');
    expect(ghTsCli.stdout).not.toContain('NOT_APPLICABLE:');

    // CLI select with invalid --diff-base fails closed with non-zero exit
    const badBaseCli = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), PRECISION_BIN, 'select', '--diff-base', 'nonexistent-ref-deadbeef', '--repo', repo, '--markers'],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    );
    expect(badBaseCli.status).not.toBe(0);

    // Without --markers, stdout stays pure JSON
    const plainJson = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), PRECISION_BIN, 'select', '--base', 'main', '--repo', repo],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    );
    expect(plainJson.status, plainJson.stderr).toBe(0);
    expect(plainJson.stdout).not.toContain('ACTIVE_CHECKLIST_BEGIN');
    expect(JSON.parse(plainJson.stdout).prType).toBe('application');

    // Real checkContract passes when inline edge-case audit runs, and STILL rejects when assistant omits it (no spoofing from select output)
    const foundContract = lookupContract('review', path.join(ROOT, 'review'), path.join(ROOT, 'review', 'SKILL.md'));
    expect(foundContract && 'contract' in foundContract).toBe(true);
    if (!foundContract || !('contract' in foundContract)) throw new Error('expected review contract');
    const contract = foundContract.contract;
    const state = fs.mkdtempSync(path.join(TEMP, 'contract-state-'));
    const preflightRes = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), PRECISION_BIN, 'preflight', '--host', 'claude'],
      { cwd: ROOT, env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, GSTACK_OFFLINE: '1' }), encoding: 'utf8', timeout: 15_000 },
    );
    expect(preflightRes.stdout.trim()).toBe('CODEX_MODE: offline');

    const probeBin = path.join(ROOT, 'bin', 'gstack-codex-probe');
    const claudePreflightCmd = `"${probeBin}" preflight --native-review 2>/dev/null || "${PRECISION_BIN}" preflight --host claude`;
    const baseEvents: Transcript['events'] = [
      { kind: 'prompt', line: 1, text: 'review my changes' },
      { kind: 'tool_use', line: 2, id: 'u1', name: 'Skill', input: { skill: 'review' } },
      { kind: 'tool_result', line: 3, id: 'u1', text: 'loaded', isError: false },
      { kind: 'tool_use', line: 4, id: 'u2', name: 'Bash', input: { command: `"${PRECISION_BIN}" select --diff-base ${baseSha} --markers` } },
      { kind: 'tool_result', line: 5, id: 'u2', text: withMarkers.stdout, isError: false },
      { kind: 'tool_use', line: 6, id: 'u3', name: 'Bash', input: { command: claudePreflightCmd } },
      { kind: 'tool_result', line: 7, id: 'u3', text: preflightRes.stdout, isError: false },
    ];

    const missingInline = checkContract(
      {
        sessionId: 'no-spoof',
        events: [...baseEvents, { kind: 'text', line: 8, text: 'Pre-Landing Review: No issues found.\nGate edits: none' }],
      },
      'review',
      contract,
      { env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, GSTACK_OFFLINE: '1' }) },
    );
    expect(missingInline.items.find((i) => i.id === 'edge-case-audit')?.status).toBe('missing');

    const completeInline = checkContract(
      {
        sessionId: 'valid-inline',
        events: [...baseEvents, { kind: 'text', line: 8, text: 'EDGE-CASE AUDIT (inline): NO FINDINGS\n\nPre-Landing Review: No issues found.\nGate edits: none' }],
      },
      'review',
      contract,
      { env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, GSTACK_OFFLINE: '1' }) },
    );
    expect(completeInline.items.map((i) => [i.id, i.status])).toEqual([
      ['specialists-dispatched', 'met'],
      ['edge-case-audit', 'met'],
      ['outside-voice', 'met'],
      ['review-report', 'met'],
    ]);

    // Combined Step 1.4 shell call with labeled start tokens + select --markers must NOT hijack extractReviewStartToken
    // via ACTIVE_CHECKLIST_BEGIN / ACTIVE_CHECKLIST_END and reject Step 5.8 --finish with mismatched_finish_token.
    const revTok = '11111111-2222-4333-8444-555555555555';
    const ecaTok = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const reviewLogBin = path.join(ROOT, 'bin', 'gstack-review-log');
    const labeledStartFallback = checkContract(
      {
        sessionId: 'labeled-start-no-collision',
        events: [
          { kind: 'prompt', line: 1, text: 'review my changes' },
          { kind: 'tool_use', line: 2, id: 'u1', name: 'Skill', input: { skill: 'review' } },
          { kind: 'tool_result', line: 3, id: 'u1', text: 'loaded', isError: false },
          {
            kind: 'tool_use',
            line: 4,
            id: 'u2',
            name: 'Bash',
            input: {
              command: 'REV_TOK=$("' + reviewLogBin + '" --start review); ECA_TOK=$("' + reviewLogBin + '" --start edge-case-audit); echo "REV_TOK=$REV_TOK ECA_TOK=$ECA_TOK"; "' + PRECISION_BIN + '" select --diff-base ' + baseSha + ' --markers',
            },
          },
          {
            kind: 'tool_result',
            line: 5,
            id: 'u2',
            text: 'REV_TOK=' + revTok + ' ECA_TOK=' + ecaTok + '\n' + withMarkers.stdout,
            isError: false,
          },
          { kind: 'tool_use', line: 6, id: 'u3', name: 'Bash', input: { command: claudePreflightCmd } },
          { kind: 'tool_result', line: 7, id: 'u3', text: preflightRes.stdout, isError: false },
          {
            kind: 'tool_use',
            line: 8,
            id: 'u4',
            name: 'Bash',
            input: {
              command: '"' + reviewLogBin + '" \'{"skill":"review","status":"clean","critical":0,"findings":[],"completed":true,"converged":true}\' --finish ' + revTok,
            },
          },
          { kind: 'tool_result', line: 9, id: 'u4', text: 'logged\n', isError: false },
          { kind: 'text', line: 10, text: 'EDGE-CASE AUDIT (inline): NO FINDINGS\n\nGate edits: none' },
        ],
      },
      'review',
      contract,
      { env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, GSTACK_OFFLINE: '1' }) },
    );
    expect(labeledStartFallback.items.find((i) => i.id === 'review-report')?.status).toBe('met');

    // Docs-only CLI select --markers emits NOT_APPLICABLE: and still cannot spoof checkContract
    const docsFixture = initGitFixture('sel-docs-', { 'docs/guide.md': '# Guide\n\nUpdated docs.\n' });
    const docsMarkers = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), PRECISION_BIN, 'select', '--diff-base', docsFixture.baseSha, '--repo', docsFixture.repo, '--markers'],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    );
    expect(docsMarkers.status, docsMarkers.stderr).toBe(0);
    expect(docsMarkers.stdout).toContain('PR_TYPE: docs-only');
    expect(docsMarkers.stdout).toContain('NOT_APPLICABLE: SQL & Data Safety');
    expect(docsMarkers.stdout).toContain('CHECKLIST [approval-classes-repairs] (CRITICAL):');
    const docsSpoof = checkContract(
      {
        sessionId: 'docs-no-spoof',
        events: [
          { kind: 'prompt', line: 1, text: 'review my changes' },
          { kind: 'tool_use', line: 2, id: 'u1', name: 'Skill', input: { skill: 'review' } },
          { kind: 'tool_result', line: 3, id: 'u1', text: 'loaded', isError: false },
          { kind: 'tool_use', line: 4, id: 'u2', name: 'Bash', input: { command: `"${PRECISION_BIN}" select --diff-base ${docsFixture.baseSha} --markers` } },
          { kind: 'tool_result', line: 5, id: 'u2', text: docsMarkers.stdout, isError: false },
          { kind: 'tool_use', line: 6, id: 'u3', name: 'Bash', input: { command: claudePreflightCmd } },
          { kind: 'tool_result', line: 7, id: 'u3', text: preflightRes.stdout, isError: false },
          { kind: 'text', line: 8, text: 'Pre-Landing Review: No issues found.\nGate edits: none' },
        ],
      },
      'review',
      contract,
      { env: cleanEnv({ HOME: state, GSTACK_STATE_ROOT: state, GSTACK_OFFLINE: '1' }) },
    );
    expect(docsSpoof.items.find((i) => i.id === 'edge-case-audit')?.status).toBe('missing');
  });
});

describe('single-pass-inline prompt calibration and Gemini shell hint without budget regression', () => {
  const renderedOut = fs.mkdtempSync(path.join(TEMP, 'all-hosts-'));
  for (const host of ['codex', 'gemini'] as const) {
    const gen = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'scripts', 'gen-skill-docs.ts'), '--host', host, '--out-dir', renderedOut],
      { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
    );
    if (gen.status !== 0) {
      throw new Error(`gen-skill-docs --host ${host} failed: ${gen.stderr || gen.stdout}`);
    }
  }

  test('Claude, Codex, and Gemini review/SKILL.md wire ACTIVE_CHECKLIST and replace blanket suppression with recall-preserving precision rules', () => {
    const docs: Array<[string, string]> = [
      ['claude', fs.readFileSync(path.join(ROOT, 'review', 'SKILL.md'), 'utf8')],
      ['codex', fs.readFileSync(path.join(renderedOut, '.agents', 'skills', 'gstack-review', 'SKILL.md'), 'utf8')],
      ['gemini', fs.readFileSync(path.join(renderedOut, '.gemini-cli', 'skills', 'gstack-review', 'SKILL.md'), 'utf8')],
    ];

    for (const [label, doc] of docs) {
      expect(doc, label).toContain('0 subagents unless 4/"full review"/"structured review"/"P1 gate"');
      expect(doc, label).toContain('inline:Step 1 `ACTIVE_CHECKLIST`(if present);else Read');
      expect(doc, label).not.toContain('`NO FINDINGS` > false blockers');
      expect(doc, label).not.toContain('<=4 drop');
      expect(doc, label).not.toContain('minor bugs/docs/guesses');
      expect(doc, label).toContain('report traced bugs');
      expect(doc, label).toContain('5-6 med(traced+caveat)');
      expect(doc, label).toContain('minor bugs/docs/5-6 med(drop guesses)');
      expect(doc, label).toContain('Step 4.7/Step 4.8(inline:keep 4.7 smoke)');
      expect(doc, label).toContain('`NO FINDINGS` iff clean');
      expect(doc, label).toContain('no commit/push/PR (`/gstack-ship`)');
    }

    // Companion docs align on INFORMATIONAL calibration
    const blockerGate = fs.readFileSync(path.join(ROOT, 'review', 'references', 'blocker-gate.md'), 'utf8');
    const fullWorkflow = fs.readFileSync(path.join(ROOT, 'review', 'sections', 'full-workflow.md'), 'utf8');
    expect(blockerGate).toContain('lower-impact real defects');
    expect(fullWorkflow).toContain('lower-impact real defects');

    const geminiDoc = docs.find(([label]) => label === 'gemini')![1];
    expect(geminiDoc).toContain('bare commands, no shell command substitution');
    expect(geminiDoc).not.toMatch(/\$\(/);
    expect(geminiDoc).not.toMatch(/<\(/);

    const geminiPreflight = generateReviewInlineOutsidePreflight({
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'gemini',
      paths: HOST_PATHS.gemini,
    });
    expect(geminiPreflight).toContain('bare commands, no shell command substitution');
    expect(geminiPreflight).not.toMatch(/\$\(/);

    const budget = spawnSync(process.execPath, [...bunIsolationArgs(), PRECISION_BIN, 'budget'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(budget.status, budget.stderr).toBe(0);
    const parsedBudget = JSON.parse(budget.stdout);
    expect(parsedBudget.ok).toBe(true);
    expect(parsedBudget.totalBytes).toBeLessThanOrEqual(10_020);
  });

});
