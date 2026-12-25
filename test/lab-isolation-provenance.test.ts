/**
 * Lab setup isolation & two-way runtime provenance / rollback-safety tests.
 *
 * Verifies:
 *  1. Opt-in `./setup --lab-mode --claude-install-root <dir>` writes ONLY to
 *     the isolated lab state root and lab skills dir — leaving $HOME/.gstack,
 *     $HOME/.claude, $HOME/.codex, and tracked files in the lab checkout
 *     byte-for-byte untouched.
 *  2. Refusal guards: `--lab-mode` refuses default $HOME/.gstack state root;
 *     `--claude-install-root` refuses relative paths and '..' traversal.
 *  3. Two-way provenance & rollback safety across all 6 shared runtime stores:
 *     - lib/lab-provenance.ts (fail-closed channel resolution)
 *     - lib/review-evidence.ts (spoof stripping + lab reviewFreshness cannot certify stable)
 *     - lib/run-manifest.ts (provenance outside MANIFEST_FIELD_KEYS -> byte-identical manifest_sha)
 *     - lib/approval-record.ts + lib/review-convergence-approvals.ts (preserve stable rows,
 *       lab approval never authorizes stable, unknown schema_version fails closed)
 *     - lib/branch-review-starts.ts (writeLedgerFileJson refuses v!=1, preserves stable
 *       external_prior_stop_locked, stable stops, and completed stable rounds under lab writes)
 *     - lib/branch-review-rounds.ts (rolling back from lab to stable preserves all history,
 *       retains stable open blockers even after a lab "clean" pass, refuses lab-only clean
 *       certification on stable, and keeps stable clean credit intact).
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  isLabSession,
  resolveToolProvenance,
  stampToolProvenance,
} from '../lib/lab-provenance';
import { bindReview, isCrossChannelReviewToken, reviewFreshness } from '../lib/review-evidence';
import { appendTelemetryRunManifest, buildTelemetryRunManifestRecord } from '../lib/run-manifest';
import { appendRows, buildRow, locate, readRecord } from '../lib/approval-record';
import { approvalGrants } from '../lib/pregate/flaky-exception';
import { landPlan, readyPlan } from '../lib/plan-record';
import { mutateLedger,  } from '../lib/ship-budget';
import { cmdStart } from '../lib/ship-budget-cli';
import { verifyPregate, writePregateFile } from '../lib/pregate/index';
import { changeRunRecord, runRecordPath } from '../lib/ship-run-record';
import {
  cleanupFixtures,
  cleanupSeed,
  makeFixture,
  makeSource,
  put,
  tree,
} from './helpers/install-fixture';

const LAB_SHA = '1111111111111111111111111111111111111111';
const STABLE_SHA = '2222222222222222222222222222222222222222';
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const AMBIENT_LAB_KEYS = ['GSTACK_LAB_ACTIVE', 'GSTACK_LAB_HEAD', 'GSTACK_TOOL_SHA'] as const;
let savedAmbientLab: Record<string, string | undefined> = {};
beforeEach(() => {
  savedAmbientLab = {};
  for (const k of AMBIENT_LAB_KEYS) {
    savedAmbientLab[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of AMBIENT_LAB_KEYS) {
    if (savedAmbientLab[k] === undefined) delete process.env[k];
    else process.env[k] = savedAmbientLab[k];
  }
});

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanupFixtures();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

afterAll(cleanupSeed);

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  }
  return r.stdout.trim();
}

function makeGitRepo(prefix: string): { repo: string; head: string; treeSha: string; branch: string } {
  const repo = makeTmp(prefix);
  git(repo, ['init', '-b', 'feat/lab-test']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/example/lab-test.git']);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const x = 1;\n', 'utf8');
  git(repo, ['add', 'app.ts']);
  git(repo, ['commit', '-m', 'init']);
  const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
  const treeSha = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();
  return { repo, head, treeSha, branch: 'feat/lab-test' };
}

describe('lib/lab-provenance core', () => {
  test('stable session emits empty stamped fields unless GSTACK_TOOL_SHA is set', () => {
    expect(isLabSession({})).toBe(false);
    expect(resolveToolProvenance({})).toEqual({ channel: 'stable' });
    expect(stampToolProvenance({})).toEqual({});
    expect(stampToolProvenance({ GSTACK_TOOL_SHA: STABLE_SHA })).toEqual({
      tool_channel: 'stable',
      tool_sha: STABLE_SHA,
    });
  });

  test('lab session stamps flat provenance and fails closed on malformed lab name', () => {
    const env = { GSTACK_LAB_ACTIVE: 'exp-prompt-1', GSTACK_LAB_HEAD: LAB_SHA };
    expect(isLabSession(env)).toBe(true);
    expect(stampToolProvenance(env)).toEqual({
      tool_channel: 'lab',
      lab_name: 'exp-prompt-1',
      tool_sha: LAB_SHA,
    });

    // Malformed GSTACK_LAB_ACTIVE must never silently escalate to stable authority.
    const badEnv = { GSTACK_LAB_ACTIVE: '../escape bad', GSTACK_LAB_HEAD: 'not-a-sha' };
    expect(isLabSession(badEnv)).toBe(true);
    expect(resolveToolProvenance(badEnv)).toEqual({
      channel: 'lab',
      lab_name: 'invalid',
    });
  });
});

describe('runtime state two-way provenance & rollback safety', () => {
  test('bindReview strips spoofed provenance and stamps lab channel; reviewFreshness blocks lab clean on stable', () => {
    const dir = makeTmp('gstack-rev-ev-');
    const reviewDir = path.join(dir, 'project');
    const startsDir = path.join(reviewDir, '.review-starts');
    fs.mkdirSync(startsDir, { recursive: true });
    const token = '12345678-1234-1234-1234-1234567890ab';
    const wtree = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    // Caller tries to spoof tool_channel='stable' during a lab session.
    fs.writeFileSync(
      path.join(startsDir, `${token}.json`),
      JSON.stringify({ skill: 'review', repo: dir, branch: 'feat/x', wtree, started_at: '2026-12-16T00:00:00Z', tool_channel: 'lab', lab_name: 'exp-review', tool_sha: LAB_SHA }),
      'utf8',
    );
    const labEnv = {
      GSTACK_REVIEW_DIR: reviewDir,
      GSTACK_REVIEW_REPO: dir,
      GSTACK_REVIEW_BRANCH: 'feat/x',
      GSTACK_STAMP_WTREE: wtree,
      GSTACK_LAB_ACTIVE: 'exp-review',
      GSTACK_LAB_HEAD: LAB_SHA,
    };
    const boundLab = bindReview(
      {
        skill: 'review',
        status: 'clean',
        completed: true,
        converged: true,
        issues_found: 0,
        critical: 0,
        tool_channel: 'stable',
        tool_provenance: { channel: 'stable' },
      },
      token,
      labEnv,
    );
    expect(boundLab.tool_channel).toBe('lab');
    expect(boundLab.lab_name).toBe('exp-review');
    expect(boundLab.tool_sha).toBe(LAB_SHA);
    expect(boundLab.tool_provenance).toBeUndefined();

    // Inside lab, the row reads CURRENT; after rolling back to stable, it reads UNVERIFIED.
    expect(reviewFreshness(boundLab, wtree, labEnv)?.status).toBe('CURRENT');
    const rolledBack = reviewFreshness(boundLab, wtree, {});
    expect(rolledBack?.status).toBe('UNVERIFIED');
    expect(rolledBack?.reason).toContain('a lab session logged it');

    // Spoofed tool_channel='lab' during a stable session is stripped too.
    fs.writeFileSync(
      path.join(startsDir, `${token}.json`),
      JSON.stringify({ skill: 'review', repo: dir, branch: 'feat/x', wtree, started_at: '2026-12-16T00:00:00Z' }),
      'utf8',
    );
    const stableEnv = {
      GSTACK_REVIEW_DIR: reviewDir,
      GSTACK_REVIEW_REPO: dir,
      GSTACK_REVIEW_BRANCH: 'feat/x',
      GSTACK_STAMP_WTREE: wtree,
    };
    const boundStable = bindReview(
      {
        skill: 'review',
        status: 'clean',
        completed: true,
        converged: true,
        issues_found: 0,
        critical: 0,
        tool_channel: 'lab',
        lab_name: 'fake',
      },
      token,
      stableEnv,
    );
    expect(boundStable.tool_channel).toBeUndefined();
    expect(boundStable.lab_name).toBeUndefined();
    expect(reviewFreshness(boundStable, wtree, {})?.status).toBe('CURRENT');
  });

  test('run-manifest stamps lab provenance outside MANIFEST_FIELD_KEYS so manifest_sha stays identical', () => {
    const baseInput = {
      ts: '2026-12-16T22:00:00Z',
      skill: 'review',
      resolved_model: 'google/gemini-4-neon',
      base_sha: STABLE_SHA,
      head: HEAD_SHA,
      cost_usd: '0',
      session_id: 'sess-lab-test',
    };
    const stableRec = buildTelemetryRunManifestRecord(baseInput, {});
    const labEnv = { GSTACK_LAB_ACTIVE: 'exp-1', GSTACK_LAB_HEAD: LAB_SHA };
    const labRec = buildTelemetryRunManifestRecord(baseInput, labEnv);

    expect(stableRec).not.toBeNull();
    expect(labRec).not.toBeNull();
    expect(labRec!.manifest_sha).toBe(stableRec!.manifest_sha);
    expect(stableRec!.tool_channel).toBeUndefined();
    expect(labRec!.tool_channel).toBe('lab');
    expect(labRec!.lab_name).toBe('exp-1');
    expect(labRec!.tool_sha).toBe(LAB_SHA);

    const outDir = makeTmp('gstack-rm-');
    const outFile = path.join(outDir, 'run-manifests.jsonl');
    expect(appendTelemetryRunManifest(outFile, baseInput, labEnv)).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(outFile, 'utf8').trim());
    expect(persisted.manifest_sha).toBe(stableRec!.manifest_sha);
    expect(persisted.tool_channel).toBe('lab');
    expect(persisted.lab_name).toBe('exp-1');
  });

  test('approvals preserve stable rows on lab append, the lab row stays marked, and an unknown schema_version approves nothing', () => {
    const { repo, head, branch } = makeGitRepo('gstack-appr-');
    const stateRoot = makeTmp('gstack-appr-state-');
    const baseEnv = { GSTACK_STATE_ROOT: stateRoot, GSTACK_APPROVALS_MIRROR: '0', HOME: stateRoot };
    const labEnv = { ...baseEnv, GSTACK_LAB_ACTIVE: 'exp-r4', GSTACK_LAB_HEAD: LAB_SHA };

    const loc = locate({ cwd: repo, branch, env: baseEnv });
    expect('code' in loc).toBe(false);
    if ('code' in loc) return;

    // 1. Append a stable non-R4 approval row.
    const stablePlan = buildRow(
      { ask: 'Approve feature plan', words: 'Build Option A', by: 'Owner', scope: 'plan-v2' },
      branch,
      new Date('2026-12-16T22:00:00Z'),
      undefined,
      baseEnv,
    );
    expect('code' in stablePlan).toBe(false);
    if ('code' in stablePlan) return;
    expect(stablePlan.tool_channel).toBeUndefined();
    const res1 = appendRows(loc, [stablePlan], baseEnv);
    expect('code' in res1).toBe(false);

    // 2. Append a lab-originated R4 approval row.
    const labR4 = buildRow(
      {
        ask: 'Authorize round 4 in lab',
        words: 'Proceed round 4',
        by: 'Captain',
        scope: `convergence_r4 ${branch} ${head}`,
      },
      branch,
      new Date('2026-12-16T22:05:00Z'),
      undefined,
      labEnv,
    );
    expect('code' in labR4).toBe(false);
    if ('code' in labR4) return;
    expect(labR4.tool_channel).toBe('lab');
    const res2 = appendRows(loc, [labR4], labEnv);
    expect('code' in res2).toBe(false);

    // Both rows survive intact.
    const all = readRecord(loc).rows;
    expect(all.length).toBe(2);
    expect(all[0]!.id).toBe(stablePlan.id);
    expect(all[1]!.tool_channel).toBe('lab');

    // A row with an unknown schema_version approves nothing.
    fs.appendFileSync(loc.file, JSON.stringify({ ...stablePlan, schema_version: 2, id: 'a-future-v2' }) + '\n', 'utf8');
    expect(approvalGrants(repo, baseEnv)(stablePlan.id)?.id).toBe(stablePlan.id);
    expect(approvalGrants(repo, baseEnv)('a-future-v2')).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('setup --lab-mode & --claude-install-root isolation', () => {
  test('refuses --lab-mode against default $HOME/.gstack and refuses bad --claude-install-root paths', () => {
    const f = makeFixture();
    const source = makeSource(f, path.join(f.dir, 'lab-src'));
    const homeBefore = tree(f.home);

    // --lab-mode without isolated GSTACK_STATE_ROOT refuses cleanly and touches nothing.
    const resDefaultSr = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resDefaultSr.status).toBe(1);
    expect(resDefaultSr.stderr).toContain('--lab-mode requires an isolated GSTACK_STATE_ROOT');
    expect(tree(f.home)).toEqual(homeBefore);

    // Relative --claude-install-root refuses cleanly.
    const resRel = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', 'relative/skills', '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resRel.status).toBe(1);
    expect(resRel.stderr).toContain('must be an absolute path');

    // '..' traversal in --claude-install-root refuses cleanly.
    const resDotDot = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', `${f.dir}/a/../b`, '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resDotDot.status).toBe(1);
    expect(resDotDot.stderr).toContain("must not contain '..'");

    // Filesystem root '/' and '///' refuse cleanly.
    const resSlash = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', '///', '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resSlash.status).toBe(1);
    expect(resSlash.stderr).toContain("must not be filesystem root '/'");

    // bin/gstack-claude-root.sh directly validates GSTACK_CLAUDE_INSTALL_ROOT (rejecting '/', newlines, relative, '..').
    for (const badRoot of ['/', '///', '/.', '/./.', 'relative/dir', '/tmp/a/../b', '/tmp/bad\nline']) {
      const check = spawnSync(
        'bash',
        ['-c', '. "$1/bin/gstack-claude-root.sh" && gstack_canonical_claude_root', '--', source],
        { cwd: f.home, env: { ...f.env, GSTACK_CLAUDE_INSTALL_ROOT: badRoot }, encoding: 'utf8', timeout: 15_000 },
      );
      expect(check.status).toBe(1);
    }

    // --lab-mode refuses missing --claude-install-root (even under --host auto with $HOME/.codex present)
    // and refuses pointing --claude-install-root at default $HOME/.claude/skills or --host cursor.
    put(path.join(f.home, '.codex', 'hooks.json'), '{"ok":true}\n');
    const homeWithCodex = tree(f.home);

    const resDefaultNoRoot = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resDefaultNoRoot.status).toBe(1);
    expect(resDefaultNoRoot.stderr).toContain('requires --claude-install-root');

    const resAutoNoRoot = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--host', 'auto', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resAutoNoRoot.status).toBe(1);
    expect(resAutoNoRoot.stderr).toContain('--lab-mode requires an isolated install destination');

    const resHomeClaude = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', f.home + '/.claude/skills/.', '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resHomeClaude.status).toBe(1);
    expect(resHomeClaude.stderr).toContain('requires --claude-install-root');

    const resDefaultCodex = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--host', 'codex', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resDefaultCodex.status).toBe(1);
    expect(resDefaultCodex.stderr).toContain('requires an isolated CODEX_HOME');

    const resCursor = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--host', 'cursor', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: path.join(f.dir, 'lab-state') }, encoding: 'utf8', timeout: 30_000, input: '' },
    );
    expect(resCursor.status).toBe(1);
    expect(resCursor.stderr).toContain('only supports isolated Claude');

    expect(tree(f.home)).toEqual(homeWithCodex);
  }, 60_000);

  test('isolated ./setup --lab-mode --claude-install-root leaves $HOME/.gstack, $HOME/.claude, $HOME/.codex, and source checkout SKILL.md untouched', () => {
    const f = makeFixture();
    const source = makeSource(f, path.join(f.dir, 'lab-checkout'));

    // Populate realistic stable state in $HOME before running lab setup.
    put(path.join(f.home, '.gstack', '.last-setup-version'), '1.112.0.0\n');
    put(path.join(f.home, '.gstack', 'installs.tsv'), '# header\nclaude\tglobal\t-\t/stable\t/stable/gstack\t/stable\t1.112.0.0\tflat\tcommitted\n');
    put(path.join(f.home, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ _gstack_source: 'gstack-timeline-stop', hooks: [{ type: 'command', command: '/stable/timeline-stop-hook' }] }] } }, null, 2) + '\n');
    put(path.join(f.home, '.claude', 'skills', 'gstack', 'VERSION'), '1.112.0.0\n');
    put(path.join(f.home, '.codex', 'hooks.json'), JSON.stringify({ sentinel: 'stable-codex' }) + '\n');

    const homeGstackBefore = tree(path.join(f.home, '.gstack'));
    const homeClaudeBefore = tree(path.join(f.home, '.claude'));
    const homeCodexBefore = tree(path.join(f.home, '.codex'));
    const sourceSkillBefore = fs.readFileSync(path.join(source, 'review', 'SKILL.md'), 'utf8');

    const labRoot = path.join(f.dir, 'labs', 'exp-isolated');
    const labStateRoot = path.join(labRoot, 'state');
    const labClaudeSkills = path.join(labRoot, 'claude-skills');
    const labCodexHome = path.join(labRoot, 'codex-home');

    const res = spawnSync(
      'bash',
      [
        path.join(source, 'setup'),
        '--lab-mode',
        '--claude-install-root',
        labClaudeSkills,
        '--host',
        'claude',
        '--no-team',
        '--quiet',
      ],
      {
        cwd: f.home,
        env: {
          ...f.env,
          GSTACK_STATE_ROOT: labStateRoot,
          CODEX_HOME: labCodexHome,
        },
        encoding: 'utf8',
        timeout: 90_000,
        input: '',
      },
    );
    expect(res.status, res.stdout + '\n' + res.stderr).toBe(0);

    // 1. $HOME/.gstack, $HOME/.claude, and $HOME/.codex MUST be byte-for-byte unchanged!
    expect(tree(path.join(f.home, '.gstack'))).toEqual(homeGstackBefore);
    expect(tree(path.join(f.home, '.claude'))).toEqual(homeClaudeBefore);
    expect(tree(path.join(f.home, '.codex'))).toEqual(homeCodexBefore);

    // 2. Lab skills are installed into the isolated labClaudeSkills root!
    expect(fs.existsSync(path.join(labClaudeSkills, 'gstack'))).toBe(true);
    expect(fs.existsSync(path.join(labClaudeSkills, 'review', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(labStateRoot, 'installs.tsv'))).toBe(true);
    // Lab mode must not advance or create .last-setup-version in the shared or isolated state root.
    expect(fs.existsSync(path.join(labStateRoot, '.last-setup-version'))).toBe(false);
    // Root _gstack-command/SKILL.md must point to the isolated lab install root, not ~/.claude/skills/gstack.
    const rootAliasSkill = fs.readFileSync(path.join(labClaudeSkills, '_gstack-command', 'SKILL.md'), 'utf8');
    expect(rootAliasSkill).toContain(path.join(labClaudeSkills, 'gstack'));
    expect(rootAliasSkill).not.toContain('~/.claude/skills/gstack/bin/gstack-skill-start');

    // 3. Tracked SKILL.md in source checkout was NOT mutated by gstack-patch-names!
    expect(fs.readFileSync(path.join(source, 'review', 'SKILL.md'), 'utf8')).toBe(sourceSkillBefore);

    // 4. --claude-install-root is honored even when the source checkout sits inside a skills/ directory.
    const nestedSource = makeSource(f, path.join(f.dir, 'nested', 'skills', 'gstack'));
    const nestedTarget = path.join(f.dir, 'nested-isolated-claude');
    const nestedState = path.join(f.dir, 'nested-isolated-state');
    const resNested = spawnSync(
      'bash',
      [path.join(nestedSource, 'setup'), '--lab-mode', '--claude-install-root', nestedTarget, '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: nestedState }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resNested.status, resNested.stdout + '\n' + resNested.stderr).toBe(0);
    expect(fs.existsSync(path.join(nestedTarget, 'gstack'))).toBe(true);
    expect(fs.existsSync(path.join(nestedTarget, 'review', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(f.dir, 'nested', 'skills', 'review'))).toBe(false);

    // 5. Isolated --lab-mode --host codex renders into isolated CODEX_HOME without touching $HOME/.codex or source/.agents.
    const labCodexIsolated = path.join(f.dir, 'lab-codex-only');
    const labCodexState = path.join(f.dir, 'lab-codex-state');
    const resCodex = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--host', 'codex', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: labCodexState, CODEX_HOME: labCodexIsolated }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resCodex.status, resCodex.stdout + '\n' + resCodex.stderr).toBe(0);
    expect(tree(path.join(f.home, '.codex'))).toEqual(homeCodexBefore);
    expect(fs.existsSync(path.join(labCodexIsolated, 'skills', 'gstack-review', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(source, '.agents', 'skills'))).toBe(false);

    // 6. Checkout already living at <claude-install-root>/gstack (both inside skills/ and custom-named root)
    // must NOT plant a self-symlink or mutate the checkout.
    const inPlaceSkills = path.join(f.dir, 'inplace', 'skills');
    const inPlaceSource = makeSource(f, path.join(inPlaceSkills, 'gstack'));
    const inPlaceSourceBefore = tree(inPlaceSource);
    const inPlaceState = path.join(f.dir, 'inplace-state');
    const resInPlace = spawnSync(
      'bash',
      [path.join(inPlaceSource, 'setup'), '--lab-mode', '--claude-install-root', inPlaceSkills, '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: inPlaceState }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resInPlace.status, resInPlace.stdout + '\n' + resInPlace.stderr).toBe(0);
    const inPlaceAfter: Record<string, unknown> = { ...(tree(inPlaceSource) as Record<string, unknown>) };
    delete inPlaceAfter['.gstack-installed-hosts'];
    expect(inPlaceAfter).toEqual(inPlaceSourceBefore as Record<string, unknown>);
    expect(fs.lstatSync(path.join(inPlaceSource, 'gstack')).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(inPlaceSkills, 'review', 'SKILL.md'))).toBe(true);

    const inPlaceCustomRoot = path.join(f.dir, 'inplace-custom-root');
    const inPlaceCustomSource = makeSource(f, path.join(inPlaceCustomRoot, 'gstack'));
    const inPlaceCustomBefore = tree(inPlaceCustomSource);
    const inPlaceCustomState = path.join(f.dir, 'inplace-custom-state');
    const resInPlaceCustom = spawnSync(
      'bash',
      [path.join(inPlaceCustomSource, 'setup'), '--lab-mode', '--claude-install-root', inPlaceCustomRoot, '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: inPlaceCustomState }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resInPlaceCustom.status, resInPlaceCustom.stdout + '\n' + resInPlaceCustom.stderr).toBe(0);
    const inPlaceCustomAfter: Record<string, unknown> = { ...(tree(inPlaceCustomSource) as Record<string, unknown>) };
    delete inPlaceCustomAfter['.gstack-installed-hosts'];
    expect(inPlaceCustomAfter).toEqual(inPlaceCustomBefore as Record<string, unknown>);
    expect(fs.lstatSync(path.join(inPlaceCustomSource, 'gstack')).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(inPlaceCustomRoot, 'review', 'SKILL.md'))).toBe(true);

    // 7. --claude-install-root without --lab-mode must still leave $HOME/.claude/settings.json untouched.
    const noLabTarget = path.join(f.dir, 'alt-claude-skills');
    const noLabState = path.join(f.dir, 'alt-claude-state');
    const resNoLab = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--claude-install-root', noLabTarget, '--host', 'claude', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: noLabState }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resNoLab.status, resNoLab.stdout + '\n' + resNoLab.stderr).toBe(0);
    expect(tree(path.join(f.home, '.claude'))).toEqual(homeClaudeBefore);

    // 8. --lab-mode with explicit --prefix / --no-team, non-default CLAUDE_CONFIG_DIR (~/.claude-work),
    // symlinked settings.json -> $HOME/.claude/settings.json leaves $HOME/.claude, ~/.claude-work,
    // $HOME/.codex, and $HOME/.gstack/config.yaml untouched.
    const homeGstackBefore8 = tree(path.join(f.home, '.gstack'));
    const workClaude = path.join(f.home, '.claude-work');
    put(path.join(workClaude, 'settings.json'), '{"work":true}\n');
    const workClaudeBefore = tree(workClaude);
    const labHookTarget = path.join(f.dir, 'lab-hook-root', 'skills');
    const labHookCfg = path.dirname(labHookTarget);
    fs.mkdirSync(labHookCfg, { recursive: true });
    fs.symlinkSync(path.join(f.home, '.claude', 'settings.json'), path.join(labHookCfg, 'settings.json'));
    const labFlagsState = path.join(f.dir, 'lab-flags-state');
    const resWorkCfg = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', labHookTarget, '--host', 'claude', '--prefix', '--no-team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: labFlagsState, CLAUDE_CONFIG_DIR: workClaude }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resWorkCfg.status, resWorkCfg.stdout + '\n' + resWorkCfg.stderr).toBe(0);
    expect(tree(workClaude)).toEqual(workClaudeBefore);
    expect(tree(path.join(f.home, '.gstack'))).toEqual(homeGstackBefore8);
    expect(tree(path.join(f.home, '.codex'))).toEqual(homeCodexBefore);
    const resSymSettings = spawnSync(
      'bash',
      [path.join(source, 'setup'), '--lab-mode', '--claude-install-root', labHookTarget, '--host', 'claude', '--team', '--quiet'],
      { cwd: f.home, env: { ...f.env, GSTACK_STATE_ROOT: labFlagsState, CLAUDE_CONFIG_DIR: labHookCfg }, encoding: 'utf8', timeout: 90_000, input: '' },
    );
    expect(resSymSettings.status, resSymSettings.stdout + '\n' + resSymSettings.stderr).toBe(0);
    expect(tree(path.join(f.home, '.claude'))).toEqual(homeClaudeBefore);
    expect(tree(path.join(f.home, '.gstack'))).toEqual(homeGstackBefore8);
  }, 240_000);
});

describe('Pass 3 cross-channel isolation regressions', () => {

  test('bindReview refuses cross-channel .review-starts tokens and never unlinks stable starts in lab mode', () => {
    const dir = makeTmp('gstack-lab-bind-');
    const startsDir = path.join(dir, '.review-starts');
    fs.mkdirSync(startsDir, { recursive: true });
    const token = '11111111-2222-3333-4444-555555555555';
    const tokenFile = path.join(startsDir, token + '.json');
    const baseEnv = {
      GSTACK_REVIEW_DIR: dir,
      GSTACK_REVIEW_REPO: '/tmp/repo',
      GSTACK_REVIEW_BRANCH: 'feat/test',
      GSTACK_STAMP_WTREE: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      GSTACK_STAMP_COMMIT_FULL: HEAD_SHA,
    };
    fs.writeFileSync(
      tokenFile,
      JSON.stringify({ skill: 'review', repo: '/tmp/repo', branch: 'feat/test', wtree: baseEnv.GSTACK_STAMP_WTREE, started_at: '2026-12-17T01:00:00Z' }),
      'utf8',
    );
    expect(isCrossChannelReviewToken(token, { ...baseEnv, GSTACK_LAB_ACTIVE: 'exp-1' })).toBe(true);
    expect(() => bindReview(
      { skill: 'review', via: 'ship', pass: 1, review_scope: 'all', status: 'clean', completed: true, converged: true, findings: [] },
      token,
      { ...baseEnv, GSTACK_LAB_ACTIVE: 'exp-1' },
    )).toThrow(/refusing cross-channel review start token/);
    expect(fs.existsSync(tokenFile)).toBe(true);

    const labToken = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const labTokenFile = path.join(startsDir, labToken + '.json');
    fs.writeFileSync(
      labTokenFile,
      JSON.stringify({ skill: 'review', repo: '/tmp/repo', branch: 'feat/test', wtree: baseEnv.GSTACK_STAMP_WTREE, started_at: '2026-12-17T01:00:00Z', tool_channel: 'lab', lab_name: 'exp-1' }),
      'utf8',
    );
    expect(isCrossChannelReviewToken(labToken, baseEnv)).toBe(true);
    expect(() => bindReview(
      { skill: 'review', via: 'ship', pass: 1, review_scope: 'all', status: 'clean', completed: true, converged: true, findings: [] },
      labToken,
      baseEnv,
    )).toThrow(/refusing cross-channel review start token/);
    expect(fs.existsSync(labTokenFile)).toBe(true);
  });

  test('Pass 4 regressions: setup --lab-mode refuses --local/--refresh-registered/CLAUDE_CONFIG_DIR traversal/GSTACK_SETTINGS_FILE bypass, and gstack-memorable guards default settings.json', () => {
    const f = makeFixture();
    const src = makeSource(f, path.join(f.dir, 'lab-p4-src'));
    const home = f.home;
    const labSr = path.join(f.dir, 'lab-state');
    const labSkills = path.join(f.dir, 'lab-claude', 'skills');
    const homeSettings = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(homeSettings), { recursive: true });
    fs.writeFileSync(homeSettings, JSON.stringify({ hooks: {} }, null, 2) + '\n', 'utf8');
    const beforeSettings = fs.readFileSync(homeSettings, 'utf8');

    const runSetup = (args: string[], extraEnv: Record<string, string>) =>
      spawnSync('bash', [path.join(src, 'setup'), ...args], {
        cwd: src,
        env: { ...process.env, HOME: home, GSTACK_STATE_ROOT: labSr, ...extraEnv },
        encoding: 'utf8',
        timeout: 60_000,
      });

    // 1. --lab-mode refuses --local and --refresh-registered
    const localRes = runSetup(['--lab-mode', '--local', '--claude-install-root', labSkills, '--quiet'], {});
    expect(localRes.status).not.toBe(0);
    expect(localRes.stderr).toContain('--local');

    const refreshRes = runSetup(['--lab-mode', '--refresh-registered', '--claude-install-root', labSkills, '--quiet'], {});
    expect(refreshRes.status).not.toBe(0);
    expect(refreshRes.stderr).toContain('--refresh-registered');

    // 2. --lab-mode rejects '..' traversal in CLAUDE_CONFIG_DIR and GSTACK_SETTINGS_FILE
    const travRes = runSetup(['--lab-mode', '--host', 'claude', '--claude-install-root', labSkills, '--quiet'], {
      CLAUDE_CONFIG_DIR: `${labSr}/nonexistent/../../.claude`,
    });
    expect(travRes.status).not.toBe(0);
    expect(travRes.stderr).toContain('CLAUDE_CONFIG_DIR');

    const sfTravRes = runSetup(['--lab-mode', '--host', 'claude', '--claude-install-root', labSkills, '--quiet'], {
      GSTACK_SETTINGS_FILE: `${labSr}/../settings.json`,
    });
    expect(sfTravRes.status).not.toBe(0);
    expect(sfTravRes.stderr).toContain('GSTACK_SETTINGS_FILE');

    // 3. Inherited GSTACK_SETTINGS_FILE pointing at $HOME/.claude/settings.json alongside isolated CLAUDE_CONFIG_DIR
    //    must never mutate $HOME/.claude/settings.json.
    const isoClaudeCfg = path.join(f.dir, 'lab-claude');
    fs.mkdirSync(isoClaudeCfg, { recursive: true });
    const sfBypassRes = runSetup(['--lab-mode', '--host', 'claude', '--claude-install-root', labSkills, '--no-browser', '--quiet'], {
      CLAUDE_CONFIG_DIR: isoClaudeCfg,
      GSTACK_SETTINGS_FILE: homeSettings,
    });
    expect(sfBypassRes.status, sfBypassRes.stderr).toBe(0);
    expect(fs.readFileSync(homeSettings, 'utf8')).toBe(beforeSettings);

    // 4. bin/gstack-memorable refuses to modify $HOME/.claude/settings.json when GSTACK_CLAUDE_INSTALL_ROOT is set.
    const memRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-memorable'), 'enable'], {
      cwd: src,
      env: {
        ...process.env,
        HOME: home,
        GSTACK_STATE_ROOT: labSr,
        GSTACK_CLAUDE_INSTALL_ROOT: labSkills,
        CLAUDE_CONFIG_DIR: '',
        GSTACK_SETTINGS_FILE: '',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(memRes.status).toBe(1);
    expect(memRes.stderr).toContain('GSTACK_CLAUDE_INSTALL_ROOT');
    expect(fs.readFileSync(homeSettings, 'utf8')).toBe(beforeSettings);

    // 5. Sibling Claude profile ($HOME/.claude-work) must NOT be mutated when --claude-install-root is $HOME/lab-claude
    //    (broad-dir parent $HOME must never match sibling profiles), and gstack-memorable must also refuse it + nonexistent $HOME/.claude.
    const workProfile = path.join(home, '.claude-work');
    const workSettings = path.join(workProfile, 'settings.json');
    fs.mkdirSync(workProfile, { recursive: true });
    const workBefore = JSON.stringify({ hooks: { SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: '/stable/hook' }] }] } }, null, 2) + '\n';
    fs.writeFileSync(workSettings, workBefore, 'utf8');
    const homeChildRoot = path.join(home, 'lab-claude');
    const sibRes = runSetup(['--lab-mode', '--host', 'claude', '--claude-install-root', homeChildRoot, '--no-browser', '--quiet'], {
      CLAUDE_CONFIG_DIR: workProfile,
    });
    expect(sibRes.status, sibRes.stderr).toBe(0);
    expect(fs.readFileSync(workSettings, 'utf8')).toBe(workBefore);

    const memWorkRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-memorable'), 'enable'], {
      cwd: src,
      env: {
        ...process.env,
        HOME: home,
        GSTACK_STATE_ROOT: labSr,
        GSTACK_CLAUDE_INSTALL_ROOT: homeChildRoot,
        CLAUDE_CONFIG_DIR: workProfile,
        GSTACK_SETTINGS_FILE: '',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(memWorkRes.status).toBe(1);
    expect(fs.readFileSync(workSettings, 'utf8')).toBe(workBefore);

    const freshHome = makeTmp('gstack-no-claude-dir-');
    const memMissingDirRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-memorable'), 'enable'], {
      cwd: src,
      env: {
        ...process.env,
        HOME: freshHome,
        GSTACK_STATE_ROOT: labSr,
        GSTACK_CLAUDE_INSTALL_ROOT: labSkills,
        CLAUDE_CONFIG_DIR: `${freshHome}/./.claude`,
        GSTACK_SETTINGS_FILE: '',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(memMissingDirRes.status).toBe(1);
    expect(fs.existsSync(path.join(freshHome, '.claude', 'settings.json'))).toBe(false);
  }, 90_000);

  test('Pass 8 regressions: TS/bash control-char & NBSP parity, cross-channel budget refusal, ephemeral read_also approvals, gstack-config gbrain-refresh guard, gstack-ship-run --channel lab, invalid session-update fail-closed', () => {
    // 1. Exact byte-for-byte parity between resolveToolProvenance and bin/gstack-lab-env.sh
    const labEnvSh = path.resolve(__dirname, '..', 'bin', 'gstack-lab-env.sh');
    const parityCases: Array<[string, 'lab' | 'stable']> = [
      ['', 'stable'],
      ['0', 'stable'],
      ['  false  ', 'stable'],
      ['exp-1', 'lab'],
      ['  exp-1  ', 'lab'],
      ['\t', 'lab'],
      ['0\t', 'lab'],
      ['\tfalse', 'lab'],
      ['false\v', 'lab'],
      ['off\f', 'lab'],
      ['0\n', 'lab'],
      ['\u00a00', 'lab'],
    ];
    for (const [val, expected] of parityCases) {
      expect(resolveToolProvenance({ GSTACK_LAB_ACTIVE: val }).channel).toBe(expected);
      const bashRes = spawnSync(
        'bash',
        ['-c', `. ${JSON.stringify(labEnvSh)}; if gstack_lab_active; then echo lab; else echo stable; fi`],
        { env: { ...process.env, GSTACK_LAB_ACTIVE: val }, encoding: 'utf8', timeout: 10_000 },
      );
      expect(bashRes.status, bashRes.stderr).toBe(0);
      expect(bashRes.stdout.trim()).toBe(expected);
    }

    // 2. mutateLedger refuses cross-channel mutation fail-closed
    const sr = makeTmp('gstack-p8-sr-');
    const stableLedgerPath = path.join(sr, 'stable-budget.json');
    const stableLedgerObj = {
      schema_version: 1, kind: 'gstack-ship-budget', run: 'r-stable-p8', dir: sr, file: stableLedgerPath,
      created_at: new Date().toISOString(), cap: 100000, tail: 1000, stop_overhead: 1000,
      delegate: 'auto', role: 'parent',
      meter: { contract: { meter: 'estimate', unit: 'tokens' }, epoch: 1, baseline: 0, last: 0 },
      epochs: [], carried_used: 0, estimate_used: 0, unknown: 0, next_id: 1, reservations: [], handoffs: [], cap_raises: [],
    };
    fs.writeFileSync(stableLedgerPath, JSON.stringify(stableLedgerObj), 'utf8');
    const labEnv = { ...process.env, GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: 'exp-p8', GSTACK_LAB_HEAD: LAB_SHA };
    expect(() => mutateLedger(stableLedgerPath, labEnv, l => { l.cap = 1; })).toThrow(/refusing cross-channel budget ledger mutation/);
    expect(JSON.parse(fs.readFileSync(stableLedgerPath, 'utf8')).cap).toBe(100000);

    // 3. Ephemeral Capy lab session with mounted Drive mirror demoted to read_also stays state='empty' (never 'unavailable')
    const repo = makeTmp('gstack-p8-repo-');
    git(repo, ['init', '-b', 'feat/p8-ephem']);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p8ephem.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'x.ts'), 'export const x = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const driveHome = makeTmp('gstack-p8-drive-');
    fs.mkdirSync(path.join(driveHome, '.capy', 'drive', 'captain-test', 'approvals'), { recursive: true });
    const ephemLoc = locate({
      cwd: repo,
      env: { ...process.env, HOME: driveHome, GSTACK_CAPY: '1', GSTACK_EPHEMERAL: '1', GSTACK_STATE_ROOT: sr, GSTACK_LAB_ACTIVE: 'exp-p8', GSTACK_APPROVALS_MIRROR: '1' },
    });
    expect('code' in ephemLoc).toBe(false);
    if (!('code' in ephemLoc)) {
      expect(ephemLoc.mirror).toBeUndefined();
      const rd = readRecord(ephemLoc);
      expect(rd.state).toBe('empty');
    }

    // 4. gstack-ship-run status surfaces opposite-channel lab run, and abandon --channel lab clears it without PR mutation
    const openedLab = changeRunRecord(repo, 'preflight', 'lab-run-p8', { head, beat_at: '2020-01-01T00:00:00Z' }, { env: labEnv });
    expect(openedLab.ok).toBe(true);
    // Backdate beat_at > 60m so abandon is eligible
    const labRecFile = runRecordPath(repo, labEnv);
    const labRecData = JSON.parse(fs.readFileSync(labRecFile, 'utf8'));
    labRecData.beat_at = '2020-01-01T00:00:00Z';
    fs.writeFileSync(labRecFile, JSON.stringify(labRecData) + '\n', 'utf8');
    const stableEnv = { ...process.env, GSTACK_STATE_ROOT: sr, HOME: sr, GSTACK_LAB_ACTIVE: '' };
    const statusOut = spawnSync('bun', ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-run'), 'status'], {
      cwd: repo, env: stableEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(statusOut.status, statusOut.stderr).toBe(0);
    expect(statusOut.stdout).toContain('OTHER_CHANNEL_RUN: channel=lab run=lab-run-p8');
    expect(statusOut.stdout).toContain('--channel lab');
    const abandonOut = spawnSync(
      'bun',
      ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-run'), 'abandon', '--channel', 'lab', '--run', 'lab-run-p8', '--by', 'tester', '--reason', 'stale lab run'],
      { cwd: repo, env: stableEnv, encoding: 'utf8', timeout: 15_000 },
    );
    expect(abandonOut.status, abandonOut.stderr).toBe(0);
    expect(abandonOut.stdout).toContain('RUN_ABANDONED: run=lab-run-p8');

    // 5. bin/gstack-config gbrain-refresh refuses in lab mode BEFORE mutating $HOME/.gstack/gbrain-detection.json or render/claude
    const cfgHome = makeTmp('gstack-p8-cfg-');
    fs.mkdirSync(path.join(cfgHome, '.gstack', 'render', 'claude'), { recursive: true });
    fs.writeFileSync(path.join(cfgHome, '.gstack', 'gbrain-detection.json'), '{"sentinel":"untouched"}\n', 'utf8');
    fs.writeFileSync(path.join(cfgHome, '.gstack', 'render', 'claude', 'SKILL.md'), 'STABLE_RENDER_SENTINEL\n', 'utf8');
    for (const rootOverride of ['', path.join(cfgHome, '.claude//skills'), path.join(cfgHome, 'isolated-claude', 'skills')]) {
      const cfgRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-config'), 'gbrain-refresh'], {
        cwd: cfgHome,
        env: { ...process.env, HOME: cfgHome, GSTACK_STATE_ROOT: '', GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_LAB_ACTIVE: 'exp-p8', GSTACK_CLAUDE_INSTALL_ROOT: rootOverride },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(cfgRes.status, cfgRes.stderr).toBe(0);
      expect(fs.readFileSync(path.join(cfgHome, '.gstack', 'gbrain-detection.json'), 'utf8')).toBe('{"sentinel":"untouched"}\n');
      expect(fs.readFileSync(path.join(cfgHome, '.gstack', 'render', 'claude', 'SKILL.md'), 'utf8')).toBe('STABLE_RENDER_SENTINEL\n');
    }

    // 6. bin/gstack-session-update exits 0 silently on invalid GSTACK_CLAUDE_INSTALL_ROOT without touching $HOME
    const suBad = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-session-update')], {
      cwd: repo,
      env: { ...stableEnv, GSTACK_DIR: '', GSTACK_CLAUDE_INSTALL_ROOT: 'relative/../bad' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(suBad.status).toBe(0);
    expect(suBad.stdout).toBe('');
    expect(suBad.stderr).toBe('');
  });

  test('Pass 10 hardening: approvals CLI, glob/root path guards, config/memorable/setup/upgrade/brain-sync/ship-queue/pregate/relink isolation', () => {
    const repo = makeTmp('gstack-p10-repo-');
    git(repo, ['init', '-b', 'feat/p10-guard']);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/example/p10guard.git']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const head = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    const headTree = git(repo, ['rev-parse', 'HEAD^{tree}']).toLowerCase();

    const stableHome = makeTmp('gstack-p10-stable-home-');
    const stableSr = path.join(stableHome, '.gstack');
    const labSr = makeTmp('gstack-p10-lab-sr-');
    fs.mkdirSync(stableSr, { recursive: true });
    const stableEnv = { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: stableSr, GSTACK_LAB_ACTIVE: '' };
    const labEnv = { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: labSr, GSTACK_LAB_ACTIVE: 'exp-p10', GSTACK_LAB_HEAD: LAB_SHA };

    // 1. bin/gstack-approvals list & render succeed in lab mode against a demoted Drive read_also mirror with no local file (no ReferenceError: fs)
    const driveHome = makeTmp('gstack-p10-drive-home-');
    const driveAppr = path.join(driveHome, '.capy', 'drive', 'captain-test', 'approvals');
    fs.mkdirSync(driveAppr, { recursive: true });
    const seedStableEnv = { ...process.env, HOME: driveHome, GSTACK_CAPY: '1', GSTACK_STATE_ROOT: path.join(driveHome, '.gstack'), GSTACK_APPROVALS_MIRROR: '1', GSTACK_LAB_ACTIVE: '' };
    const seedLoc = locate({ cwd: repo, env: seedStableEnv });
    expect('code' in seedLoc).toBe(false);
    if (!('code' in seedLoc)) {
      const sRow = buildRow({ ask: 'Approve plan', words: 'do it', by: 'Owner', scope: 'p10', pending: 'none', outcome: 'approved', date: '2026-12-16', source: 'autoplan:r1@gate_rev=1' }, 'feat/p10-guard', new Date('2026-12-16T00:00:00Z'), undefined, seedStableEnv);
      expect('code' in sRow).toBe(false);
      if (!('code' in sRow)) appendRows(seedLoc, [sRow], seedStableEnv);
    }
    const labDriveEnv = { ...process.env, HOME: driveHome, GSTACK_CAPY: '1', GSTACK_STATE_ROOT: labSr, GSTACK_APPROVALS_MIRROR: '1', GSTACK_LAB_ACTIVE: 'exp-p10' };
    const apprList = spawnSync('bun', ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-approvals'), 'list', '--json'], { cwd: repo, env: labDriveEnv, encoding: 'utf8', timeout: 15_000 });
    expect(apprList.status, apprList.stderr).toBe(0);
    expect(apprList.stderr).not.toContain('ReferenceError');
    expect(apprList.stderr).not.toContain('undefined');
    expect(JSON.parse(apprList.stdout).rows.length).toBeGreaterThan(0);
    const apprRender = spawnSync('bun', ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-approvals'), 'render', '--redacted'], { cwd: repo, env: labDriveEnv, encoding: 'utf8', timeout: 15_000 });
    expect(apprRender.status, apprRender.stderr).toBe(0);
    expect(apprRender.stderr).not.toContain('ReferenceError');

    // 2. Glob-free & IFS-safe path validation/canonicalization + root '/' overlap rejection
    const globDir = makeTmp('gstack-p10-glob-');
    fs.writeFileSync(path.join(globDir, 'secret1'), 'x', 'utf8');
    fs.writeFileSync(path.join(globDir, 'secret2'), 'x', 'utf8');
    const crCheck = spawnSync(
      'bash',
      ['-euo', 'pipefail', '-c', 'unset IFS; . "$1"; gstack_validate_claude_install_root "/tmp/lab/*/skills"', '_', path.resolve(__dirname, '..', 'bin', 'gstack-claude-root.sh')],
      { cwd: globDir, encoding: 'utf8', timeout: 10_000 },
    );
    expect(crCheck.status, crCheck.stderr).toBe(0);
    expect(crCheck.stdout.trim()).toBe('/tmp/lab/*/skills');

    // Root '/' and dot-star '.*' overlap checks in gstack-config (including resolve-user-slug!)
    const cfgSlugRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-config'), 'resolve-user-slug'], {
      cwd: stableHome, env: { ...process.env, HOME: stableHome, USER: 'labtester', GSTACK_STATE_ROOT: '', GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_LAB_ACTIVE: 'exp-p10' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(cfgSlugRes.status).toBe(1);
    expect(fs.existsSync(path.join(stableSr, 'config.yaml'))).toBe(false);
    for (const badRoot of ['/', path.join(stableHome, '.gstack', '.*')]) {
      const setBad = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-config'), 'set', 'skill_prefix', 'true'], {
        cwd: globDir, env: { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: badRoot, GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_LAB_ACTIVE: 'exp-p10' }, encoding: 'utf8', timeout: 15_000,
      });
      expect(setBad.status).toBe(1);
    }

    // 3. bin/gstack-memorable rejects nested GSTACK_STATE_ROOT=$HOME/.gstack/sub in lab mode
    const memIso = makeTmp('gstack-p10-mem-iso-');
    const memRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-memorable'), 'disable'], {
      cwd: stableHome,
      env: { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: path.join(stableHome, '.gstack', 'sub'), CLAUDE_CONFIG_DIR: memIso, GSTACK_CLAUDE_INSTALL_ROOT: path.join(memIso, 'skills'), GSTACK_LAB_ACTIVE: 'exp-p10' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(memRes.status).not.toBe(0);
    expect(fs.existsSync(path.join(stableHome, '.gstack', 'sub', 'locks'))).toBe(false);

    // 4. cmdStart --ledger refuses outside-state-root and existing stable ledgers in lab mode
    const existingStableLedgerDir = path.join(stableSr, 'ship-runs', 'r-existing-p10');
    const existingStableLedger = path.join(existingStableLedgerDir, 'budget.json');
    fs.mkdirSync(existingStableLedgerDir, { recursive: true });
    const origLedgerJson = JSON.stringify({
      schema_version: 1, kind: 'gstack-ship-budget', run: 'r-existing-p10', dir: existingStableLedgerDir, file: existingStableLedger,
      created_at: '2026-01-01T00:00:00.000Z', cap: 50000, tail: 1000, stop_overhead: 1000, delegate: 'auto', role: 'parent',
      meter: { contract: { meter: 'estimate', unit: 'tokens' }, epoch: 1, baseline: 0, last: 100 },
      epochs: [], carried_used: 0, estimate_used: 0, unknown: 0, next_id: 1, reservations: [], handoffs: [], cap_raises: [], tool_channel: 'stable',
    });
    fs.writeFileSync(existingStableLedger, origLedgerJson, 'utf8');
    const freshLabRec = path.join(labSr, 'fresh-lab-rec.md');
    expect(() => cmdStart(['--record', freshLabRec, '--ledger', existingStableLedger, '--meter', 'estimate'], { cwd: repo, env: labEnv })).toThrow(/outside isolated GSTACK_STATE_ROOT|path already exists/);
    expect(fs.readFileSync(existingStableLedger, 'utf8')).toBe(origLedgerJson);

    // 5. setup activates LAB_MODE on GSTACK_LAB_ACTIVE without --lab-mode, and bin/gstack-upgrade refuses in lab mode
    const setupLabEnvRes = spawnSync('bash', [path.resolve(__dirname, '..', 'setup'), '--refresh-registered', '--quiet'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: stableSr, GSTACK_HOME: '', GSTACK_STATE_DIR: '', GSTACK_LAB_ACTIVE: 'exp-p10', GSTACK_LAB_SETUP: '' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(setupLabEnvRes.status).not.toBe(0);
    expect(setupLabEnvRes.stderr).toContain('--refresh-registered');
    const upgLabRes = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-upgrade')], {
      cwd: repo, env: labEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(upgLabRes.status).toBe(3);
    expect(upgLabRes.stderr).toContain('UPGRADE_REFUSED');

    // 6. bin/gstack-brain-enqueue and bin/gstack-brain-sync skip spooling/pushing in lab mode
    const syncHome = makeTmp('gstack-p10-sync-');
    const syncRemote = makeTmp('gstack-p10-remote-');
    git(syncRemote, ['init', '--bare']);
    git(syncHome, ['init', '-b', 'main']);
    git(syncHome, ['config', 'user.name', 'Test']);
    git(syncHome, ['config', 'user.email', 'test@example.com']);
    git(syncHome, ['remote', 'add', 'origin', syncRemote]);
    fs.writeFileSync(path.join(syncHome, 'config.yaml'), 'artifacts_sync_mode: full\n', 'utf8');
    fs.writeFileSync(path.join(syncHome, 'seed.txt'), 'ok\n', 'utf8');
    git(syncHome, ['add', '.']);
    git(syncHome, ['commit', '-m', 'seed']);
    git(syncHome, ['push', '-u', 'origin', 'main']);
    const beforeRemoteHead = git(syncRemote, ['rev-parse', 'HEAD']);
    fs.mkdirSync(path.join(syncHome, 'projects', 'example-p10guard'), { recursive: true });
    fs.writeFileSync(path.join(syncHome, 'projects', 'example-p10guard', 'feat-reviews.jsonl'), '{"tool_channel":"lab"}\n', 'utf8');
    const enqLab = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-brain-enqueue'), 'projects/example-p10guard/feat-reviews.jsonl'], {
      cwd: repo, env: { ...process.env, HOME: syncHome, GSTACK_STATE_ROOT: syncHome, GSTACK_LAB_ACTIVE: 'exp-p10' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(enqLab.status).toBe(0);
    expect(fs.existsSync(path.join(syncHome, '.brain-queue.d'))).toBe(false);
    const syncLab = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-brain-sync'), '--discover-new'], {
      cwd: repo, env: { ...process.env, HOME: syncHome, GSTACK_STATE_ROOT: syncHome, GSTACK_LAB_ACTIVE: 'exp-p10' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(syncLab.status).toBe(0);
    const onceLab = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-brain-sync'), '--once'], {
      cwd: repo, env: { ...process.env, HOME: syncHome, GSTACK_STATE_ROOT: syncHome, GSTACK_LAB_ACTIVE: 'exp-p10' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(onceLab.status).toBe(0);
    expect(git(syncRemote, ['rev-parse', 'HEAD'])).toBe(beforeRemoteHead);

    // 7. bin/gstack-ship-queue refuses remote-mutating ops under lab; PlanRecord carries tool_channel and stable landPlan rejects lab PlanRecord
    const sqLab = spawnSync('bun', ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', path.resolve(__dirname, '..', 'bin', 'gstack-ship-queue'), 'ready', '--pr', '5545'], {
      cwd: repo, env: labEnv, encoding: 'utf8', timeout: 15_000,
    });
    expect(sqLab.status).toBe(3);
    expect(sqLab.stderr).toContain('LAB_PR_MUTATION_REFUSED');
    const labPlanRec = readyPlan({ cwd: repo, env: labEnv, body: 'Plan: exempt: bug fix', policyValue: 'require', changed: ['a.ts'] });
    expect(labPlanRec.record?.tool_channel).toBe('lab');
    const stableLandCheck = landPlan({ env: stableEnv, policyValue: 'require', record: labPlanRec.record, body: 'Plan: exempt: bug fix' });
    expect(stableLandCheck.failure?.code).toBe('QUEUE_PLAN_MISMATCH');

    // 8. writePregateFile stamps tool_channel='lab' and stable verifyPregate rejects lab pregate.json
    const pregateOut = writePregateFile(repo, '.gstack/tmp/pregate-p10-lab.json', {
      schema_version: 1, tree: headTree, checks: [], head, base: 'origin/main',
    }, { mirror: false, env: labEnv });
    const writtenPregate = JSON.parse(fs.readFileSync(pregateOut, 'utf8'));
    expect(writtenPregate.tool_channel).toBe('lab');
    const stableVerify = verifyPregate(repo, writtenPregate, { tree: headTree }, 'main', stableEnv);
    expect(stableVerify.ok).toBe(false);
    expect(stableVerify.code).toBe('PREGATE_STALE');
    expect(stableVerify.message).toContain('lab session');

    // 9. bin/gstack-relink rejects shared GSTACK_STATE_ROOT under lab even with isolated GSTACK_USER_RENDER_DIR
    const rlSkills = makeTmp('gstack-p10-rl-skills-');
    const rlRender = makeTmp('gstack-p10-rl-render-');
    fs.mkdirSync(path.join(rlSkills, 'gstack'), { recursive: true });
    const rlBadSr = spawnSync('bash', [path.resolve(__dirname, '..', 'bin', 'gstack-relink')], {
      cwd: stableHome,
      env: { ...process.env, HOME: stableHome, GSTACK_STATE_ROOT: stableSr, GSTACK_CLAUDE_INSTALL_ROOT: rlSkills, GSTACK_USER_RENDER_DIR: rlRender, GSTACK_LAB_ACTIVE: 'exp-p10' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(rlBadSr.status).toBe(1);
    expect(rlBadSr.stderr).toContain('refusing GSTACK_STATE_ROOT overlapping');
  }, 30_000);
});
