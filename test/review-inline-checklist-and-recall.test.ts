import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  classifyReviewPrType,
  evaluateBlockerGate,
  extractRemoteHost,
  selectDiffTriggeredSpecialists,
  type CandidateFinding,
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
    expect(tsIds).toContain('ts-js');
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

    // PR-type classifier parity with review/checklist.md
    expect(classifyReviewPrType(['review/SKILL.md.tmpl', 'review/SKILL.md'])).toBe('application');
    expect(classifyReviewPrType(['bin/gstack-approval-classes'])).toBe('application');
    expect(classifyReviewPrType(['package.json', 'bun.lock'])).toBe('application');
    expect(classifyReviewPrType(['Dockerfile.ci'])).toBe('CI/infra');
    expect(classifyReviewPrType(['scripts/build.bat'])).toBe('scripts/tooling');
    expect(classifyReviewPrType(['docs/skills.md', 'review/checklist.md'])).toBe('mixed');
    expect(classifyReviewPrType(['assets/logo.svg'])).toBe('application');

    const ciSel = selectDiffTriggeredSpecialists({
      changedPaths: ['.github/workflows/ci.yml'],
      diffLines: 25,
    }) as typeof tsSel;
    expect(ciSel.prType).toBe('CI/infra');
    const ciIds = (ciSel.activeChecklist ?? []).map((i) => i.id);
    expect(ciIds).toContain('gate-integrity');
    expect(ciIds).toContain('shell-injection');
    expect(ciIds).toContain('distribution-ci');
    expect((ciSel.checklistNotApplicable ?? []).length).toBeGreaterThan(0);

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
    expect(withMarkers.stdout).toContain('ACTIVE_CHECKLIST_BEGIN');
    expect(withMarkers.stdout).toContain('CHECKLIST [state-data-preservation] (CRITICAL):');
    expect(withMarkers.stdout).toContain('CHECKLIST [python] (INFORMATIONAL):');
    expect(withMarkers.stdout).toContain('CHECKLIST [ts-js] (INFORMATIONAL):');
    expect(withMarkers.stdout).toContain('CHECKLIST [edge-case-inline] (INLINE):');
    expect(withMarkers.stdout).toContain('CHECKLIST [calibration] (RULE):');
    expect(withMarkers.stdout).toContain('ACTIVE_CHECKLIST_END');

    const checklistLines = withMarkers.stdout
      .slice(withMarkers.stdout.indexOf('ACTIVE_CHECKLIST_BEGIN'), withMarkers.stdout.indexOf('ACTIVE_CHECKLIST_END'))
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
    expect(baseMarkers.stdout).toContain('ACTIVE_CHECKLIST_BEGIN');
    expect(baseMarkers.stdout).toContain('ACTIVE_CHECKLIST_END');
    expect(JSON.parse(baseMarkers.stdout.trim().split('\n').at(-1)!).prType).toBe('application');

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
      expect(doc, label).toContain('ACTIVE_CHECKLIST');
      expect(doc, label).not.toContain('`NO FINDINGS` > false blockers');
      expect(doc, label).not.toContain('<=4 drop');
      expect(doc, label).toContain('report traced bugs');
      expect(doc, label).toContain('5-6 med(traced+caveat)');
      expect(doc, label).toContain('minor bugs/docs/guesses');
      expect(doc, label).toContain('`NO FINDINGS` iff clean');
    }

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

  test('evaluateBlockerGate keeps traced overwrite and permission-loss bugs, retains 5-6 med findings, rejects speculative nits, and extractRemoteHost stays intact', () => {
    const repo = fs.mkdtempSync(path.join(TEMP, 'gate-recall-'));
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'sync.ts'),
      'export function applyDeprecation(doc: { status?: string }, apiDep: string | null) {\n  doc.status = apiDep ? "deprecated" : undefined;\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'extract.py'),
      'def extract_entry(zf, info, dest):\n    zf.extract(info, dest)\n',
      'utf8',
    );

    const overwriteBug: CandidateFinding = {
      path: 'src/sync.ts',
      line: 2,
      severity: 'CRITICAL',
      blocking: true,
      confidence: 8,
      summary: 'Erases hand-authored status = "deprecated" whenever apiDep is null.',
      quote: 'doc.status = apiDep ? "deprecated" : undefined;',
      trigger: 'Syncing an existing deprecated entry when upstream returns deprecation: null',
      executionTrace: 'apiDep is null, ternary selects undefined, overwriting doc.status instead of preserving existing value',
      callerGuardChecked: true,
    };
    expect(evaluateBlockerGate(overwriteBug, { repoRoot: repo }).action).toBe('keep_blocking');

    const medPermBug: CandidateFinding = {
      path: 'src/extract.py',
      line: 2,
      severity: 'INFORMATIONAL',
      blocking: false,
      confidence: 6,
      summary: 'zf.extract ignores Unix permission bits in info.external_attr, stripping execute bits on restored scripts.',
      quote: 'zf.extract(info, dest)',
      trigger: 'Restoring an archive containing executable custom scripts',
      executionTrace: 'zipfile.extract does not restore POSIX mode bits from external_attr',
      callerGuardChecked: true,
    };
    const medRes = evaluateBlockerGate(medPermBug, { repoRoot: repo });
    expect(medRes.action).toBe('downgrade_non_blocking');
    expect(medRes.severity).toBe('INFORMATIONAL');

    const decoyNit: CandidateFinding = {
      path: 'src/sync.ts',
      line: 1,
      severity: 'CRITICAL',
      blocking: true,
      confidence: 8,
      summary: 'Consider renaming apiDep to apiDeprecation for readability.',
      quote: 'export function applyDeprecation(doc: { status?: string }, apiDep: string | null) {',
      trigger: 'Reading the function signature',
      executionTrace: 'Variable name is abbreviated',
      callerGuardChecked: true,
    };
    const decoyRes = evaluateBlockerGate(decoyNit, { repoRoot: repo });
    expect(decoyRes.blocking).toBe(false);
    expect(decoyRes.reasons).toContain('style_or_nit');

    // extractRemoteHost regression controls (raw RFC 3986 parser untouched)
    expect(extractRemoteHost('https://github.com/@myorg/myrepo.git')).toBe('github.com');
    expect(extractRemoteHost('https://example.com:8443/org/repo.git')).toBe('example.com');
    expect(extractRemoteHost('https://[::1]:8443/@org/repo.git')).toBe('[::1]');
    expect(extractRemoteHost('git@github.com:org/repo.git')).toBe('github.com');
    expect(extractRemoteHost('https://secret.user:443/@0x7f000001/o/r.git')).toBe('local');
  });
});
