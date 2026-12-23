import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALL_HOST_CONFIGS } from '../hosts';
import { generateAdversarialStep } from '../scripts/resolvers/outside-voice-steps';
import { generateCrossReviewDedup, generateSharedCodeReuse } from '../scripts/resolvers/review-scope';
import { HOST_PATHS } from '../scripts/resolvers/types';
import { expectMentions } from './helpers/prompt-structure';

const compact = (text: string) => text.replace(/\s+/g, ' ');
const review = compact(readFileSync(new URL('../ship/sections/review-army.md.tmpl', import.meta.url), 'utf8'));

describe.each(ALL_HOST_CONFIGS.map(({ name }) => name))('%s ship skip/requeue contract', host => {
  const ctx = { host, skillName: 'ship', tmplPath: '', paths: HOST_PATHS[host] };
  const dedup = compact(generateCrossReviewDedup(ctx));
  const adversarial = compact(generateAdversarialStep(ctx));
  const finish = adversarial.slice(adversarial.indexOf('### Finish the adversarial phase'));

  test('unchanged explicit skips are matched before the actionable queue drives a repeat', () => {
    const match = finish.indexOf("Apply Step 9.3's matching procedure");
    expect(match).toBeGreaterThan(-1);
    expect(match).toBeLessThan(finish.indexOf('2. **Fixes queued'));
    expectMentions(finish, [['only', 'unmatched', 'reopened']], 'finish');
    expect(dedup).toContain('Only explicit `skipped` actions qualify');
    expectMentions(dedup, [['do not', 'unrelated', 'finding']], 'dedup');
    const steps = ['1. **Validate severity.**', '2. **Read decisions.**',
      '3. **Match evidence.**', '4. **Match shared-code structurally.**', '5. **Apply dispositions.**'];
    const positions = steps.map(step => dedup.indexOf(step));
    expect(positions.every(position => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expectMentions(review, [['only', 'unmatched', 'reopened', 'auto-fix', 'ask']], 'review');
  });

  test('dedup and persistence include queued sources and preserve the explicit decision', () => {
    expect(review).toContain('preserve `advisory`, `evidence_paths` and `helper_target`');
  });

  test('working-tree changes and new evidence reopen matching identities', () => {
    expect(dedup).toContain('git diff --name-only <prior-review-commit>');
    expect(dedup).not.toContain('git diff --name-only <prior-review-commit> HEAD');
    expect(dedup).toContain('honoring later user decisions');
    expect(dedup).toContain('as a shortlist, not proof');
  });

  test('fixed regressions and missing Skip proof are not suppressed', () => {
    expect(dedup).toContain('never `fixed`, `auto-fixed` or unanswered questions');
    expectMentions(dedup, [['not', 'comparisons', 'suppression']], 'dedup');
    expect(finish).toContain('Keep scoped approvals');
    expect(finish).toContain('never jump to 9.3 or mint a late REVIEW_START');
  });

  test('shared-code and advisory collisions retain stricter identity checks', () => {
    expect(dedup).toContain('they cannot suppress defects');
    expect(dedup).toContain('remove `advisory`, never downgrade severity');
    expect(dedup).toContain('Reject contradictory saved decisions');
    expectMentions(dedup, [['never', 'metadata', 'ordinary']], 'dedup');
    expectMentions(dedup, [['cannot', 'prior-review', 'additionally']], 'dedup');
    const checker = compact(generateSharedCodeReuse(ctx));
    expect(checker).toContain('Only `reusable: true` permits suppression');
    expectMentions(checker, [['do not', 'snapshot', 'coverage']], 'checker');
  });

  test('skipped defects stay unresolved and required failures stay failed', () => {
    expectMentions(dedup, [['not', 'unresolved', 'defects']], 'dedup');
    expect(dedup).toContain('Keep required-probe failures failed');
    expectMentions(review, [['not', 'acceptance', 'skipping']], 'review');
    expectMentions(review, [['never', 'inconclusive', 'required']], 'review');
    expect(review).toContain('VERIFY_RESULT stays fail');
    expectMentions(adversarial, [['still', 'open', 'refuse', 'receipt']], 'adversarial');
    expectMentions(adversarial, [['failed', 'missing coverage']], 'adversarial');
  });

  test('fresh review after edits, native coverage and cycle limits remain required', () => {
    expect(finish).toContain('**A dispatched outside voice has no final reply:** confirm it stopped');
    expectMentions(finish, [['never', 'count', 'clean']], 'finish');
    expectMentions(finish, [['before', 'pending', 'insert']], 'finish');
    expectMentions(finish, [
      ['never', 'resets', 'history'],
      ['never', 'round', 'convergence'],
      ['churn', 'regression', 'STOP'],
    ], 'finish');
    expect(review).toContain('Set CYCLES to 0 on first entry only');
    expect(review).toContain('Increment CYCLES once if fixes were applied');
    expectMentions(review, [['do not', 'fixing', 'stop']], 'review');
    expectMentions(finish, [['never', 'preparation', 'directly']], 'finish');
  });
});

describe.each(ALL_HOST_CONFIGS.map(({ name }) => name))('%s full /review skip revalidation contract', host => {
  const ctx = { host, skillName: 'review', tmplPath: '', paths: HOST_PATHS[host] };
  const dedup = compact(generateCrossReviewDedup(ctx));

  test('unchanged explicit skips match only with matching evidence and unrelated edits do not reopen', () => {
    expect(dedup).toContain('Suppress only when all conditions hold: the user skipped the same unchanged finding.');
    expectMentions(dedup, [['do not', 'unrelated', 'finding']], 'review dedup');
    expect(dedup).toContain('honoring later user decisions');
  });

  test('unstaged and staged working-tree changes reopen prior skips instead of comparing only HEAD', () => {
    expect(dedup).toContain('git diff --name-only <prior-review-commit>');
    expect(dedup).not.toContain('git diff --name-only <prior-review-commit> HEAD');
    expect(dedup).toContain('committed, staged, unstaged and non-ignored untracked source, not just HEAD');
    expect(dedup).toContain('as a shortlist, not proof');
  });

  test('missing or unknown prior evidence reopens for a fresh decision instead of suppressing', () => {
    expect(dedup).toContain('missing or unresolvable');
    expectMentions(dedup, [['not', 'comparisons', 'suppression']], 'review dedup');
    expect(dedup).toContain('never `fixed`, `auto-fixed`, or unanswered questions');
  });
});

describe('full /review rendered Step 5.0 shortlist command against a real git working tree', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  const fullWorkflow = readFileSync(new URL('../review/sections/full-workflow.md', import.meta.url), 'utf8');
  const step50 = fullWorkflow.slice(
    fullWorkflow.indexOf('### Step 5.0: Cross-review finding dedup'),
    fullWorkflow.indexOf('### Step 5a: Classify each finding'),
  );
  const diffCmdMatch = step50.match(/```bash\r?\n(git diff [^\r\n]+)\r?\n```/);

  function seedRepo(baseEnv: NodeJS.ProcessEnv = process.env) {
    const dir = mkdtempSync(join(tmpdir(), 'gstack-review-skip-reval-'));
    tempDirs.push(dir);
    const gitconfig = join(dir, 'gitconfig');
    writeFileSync(gitconfig, '[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(baseEnv)) {
      if (!key.startsWith('GIT_')) env[key] = value;
    }
    env.GIT_AUTHOR_NAME = 'test';
    env.GIT_AUTHOR_EMAIL = 'test@example.com';
    env.GIT_COMMITTER_NAME = 'test';
    env.GIT_COMMITTER_EMAIL = 'test@example.com';
    env.GIT_CONFIG_GLOBAL = gitconfig;
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_COUNT = '0';
    const git = (args: string[]) => spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', timeout: 10_000 });
    const mustGit = (args: string[]) => {
      const r = git(args);
      expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0);
      return r.stdout.trim();
    };
    mustGit(['init', '-q']);
    writeFileSync(join(dir, 'count.js'), 'export const count = (n) => n + 1;\n');
    writeFileSync(join(dir, 'other.js'), 'export const other = 1;\n');
    mustGit(['add', 'count.js', 'other.js']);
    mustGit(['commit', '-qm', 'prior review baseline']);
    const prior = mustGit(['rev-parse', 'HEAD']);
    return { dir, prior, git, mustGit };
  }

  function runRenderedShortlist(git: (args: string[]) => ReturnType<typeof spawnSync>, priorCommit: string) {
    expect(diffCmdMatch, 'Step 5.0 must render a git diff shortlist command').not.toBeNull();
    const argv = diffCmdMatch![1]!.trim().split(/\s+/).map(arg => (arg === '<prior-review-commit>' ? priorCommit : arg));
    expect(argv[0]).toBe('git');
    const r = git(argv.slice(1));
    const files = String(r.stdout ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    return { status: r.status, files, stderr: String(r.stderr ?? '') };
  }

  test('unchanged file is not shortlisted as changed while unrelated edits stay isolated', () => {
    const { dir, prior, git } = seedRepo();
    const clean = runRenderedShortlist(git, prior);
    expect(clean.status).toBe(0);
    expect(clean.files).toEqual([]);

    writeFileSync(join(dir, 'other.js'), 'export const other = 2;\n');
    const unrelated = runRenderedShortlist(git, prior);
    expect(unrelated.status).toBe(0);
    expect(unrelated.files).toEqual(['other.js']);
    expect(unrelated.files).not.toContain('count.js');
  });

  test('unstaged working-tree edit on HEAD === prior review commit shortlists the modified file', () => {
    const { dir, prior, git } = seedRepo();
    writeFileSync(join(dir, 'count.js'), 'export const count = (n) => n / 0;\n');
    const result = runRenderedShortlist(git, prior);
    expect(result.status).toBe(0);
    expect(result.files).toContain('count.js');
  });

  test('staged edit on HEAD === prior review commit shortlists the modified file', () => {
    const { dir, prior, git, mustGit } = seedRepo();
    writeFileSync(join(dir, 'count.js'), 'export const count = (n) => n / 0;\n');
    mustGit(['add', 'count.js']);
    const result = runRenderedShortlist(git, prior);
    expect(result.status).toBe(0);
    expect(result.files).toContain('count.js');
  });

  test('missing or unresolvable prior commit fails nonzero and Step 5.0 requires reopening unknown evidence', () => {
    const { git } = seedRepo();
    const missing = runRenderedShortlist(git, '000000000000000000000000000000000000dead');
    expect(missing.status).not.toBe(0);
    expect(missing.files).toEqual([]);

    const flatStep50 = compact(step50);
    expect(flatStep50).toContain('missing or unresolvable');
    expect(flatStep50).toContain('Missing proof or unknown comparisons require a fresh decision, not suppression.');
  });

  test('fixture strips ambient Git routing variables so external indexes cannot be modified', () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'gstack-review-skip-outside-'));
    tempDirs.push(outsideDir);
    const externalIndex = join(outsideDir, 'external.index');
    const { prior, git } = seedRepo({
      ...process.env,
      GIT_DIR: join(outsideDir, '.git'),
      GIT_WORK_TREE: outsideDir,
      GIT_INDEX_FILE: externalIndex,
      GIT_COMMON_DIR: join(outsideDir, '.git'),
      GIT_OBJECT_DIRECTORY: join(outsideDir, 'objects'),
    });
    expect(existsSync(externalIndex)).toBe(false);
    expect(runRenderedShortlist(git, prior).files).toEqual([]);
  });
});

test('ship invocation matching does not change standalone review routing', () => {
  const ctx = { host: 'claude' as const, skillName: 'review', tmplPath: '', paths: HOST_PATHS.claude };
  expect(generateCrossReviewDedup(ctx)).not.toContain('5. **Apply dispositions.**');
  expect(generateAdversarialStep(ctx)).not.toContain('### Finish the adversarial phase');
});
