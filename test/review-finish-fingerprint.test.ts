/**
 * "Did anything change after the review was logged?" answered from the disk.
 *
 * gstack-review-log --finish fingerprints the checkout (lib/worktree-fingerprint.ts) and saves it under the state
 * root; the Stop hook fingerprints it again (lib/review-finish-proof.ts). These tests run the real logger and the
 * real hook against real git checkouts:
 *   - shell idioms that only touch scratch folders, agent memory or the index pass, however they are written;
 *   - fixes made between --start and --finish are part of what the finish recorded;
 *   - any change after the finish is refused, including ones no command pattern can see;
 *   - a caller cannot supply the fingerprint, and a record for another review or checkout is not used;
 *   - taking out the comparison, the check or the file hashing makes these tests fail (mutants);
 *   - without a recorded fingerprint the transcript-only reading is unchanged.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bindReview } from '../lib/review-evidence';
import { recordFinishProof, verifyFinishProof } from '../lib/review-finish-proof';
import { checkContract, parseContract, parseTranscript, type Contract, type FinishVerifier } from '../lib/skill-contract';
import { readFrontmatter } from '../lib/skill-route';
import { worktreeFingerprint } from '../lib/worktree-fingerprint';
import { gitArgvIn } from './helpers/scratch-repo';
import { CONTRACT_HOOK, ROOT, hookEnv, result, runHook, say, skillsDir, tmpDir, tool, user } from './helpers/skill-contract-fixture';

const LOGGER = path.join(ROOT, 'bin', 'gstack-review-log');
const B = '~/.claude/skills/gstack/bin';
const LOG = B + '/gstack-review-log';
const EC = '57a48330-862a-4c9f-8fa1-6b6e140d285d';
const MEMORY = '/root/.claude/projects/-work-app/memory';
const CLEAN = '{"skill":"review","status":"clean","issues_found":0,"critical":0,"informational":0,"completed":true,"converged":true}';
const FIXED = '{"skill":"review","status":"clean","issues_found":1,"critical":0,"informational":1,"auto_fixed":1}';

const contract = ((): Contract => {
  const parsed = parseContract(readFrontmatter(path.join(ROOT, 'test', 'fixtures', 'skill-contract', 'review-before-two-reviewers.md')) ?? '');
  if (!parsed || !('contract' in parsed)) throw new Error('the earlier /review contract does not parse');
  return parsed.contract;
})();

const made: string[] = [];
afterAll(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });
const scratch = (prefix: string) => { const dir = tmpDir(prefix); made.push(dir); return dir; };

interface Fixture { repo: string; state: string; git: (...args: string[]) => string; write: (rel: string, text: string) => void }

/** A committed checkout with a source file, a test, a script, a symlink and an ignored folder, and a state root outside it. */
function fixture(): Fixture {
  const repo = scratch('gstack-finish-repo-');
  const state = scratch('gstack-finish-state-');
  const git = (...args: string[]) => {
    const r = gitArgvIn(repo, args, 20_000);
    if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
    return r.stdout.toString().trim();
  };
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  };
  git('init', '-q', '-b', 'main');
  write('src/app.ts', 'export const retries = 3;\n');
  write('src/app.test.ts', 'expect(retries).toBe(3);\n');
  write('run.sh', '#!/bin/sh\necho run\n');
  write('.gitignore', 'ignored/\n');
  write('ignored/cache.bin', 'cache\n');
  fs.symlinkSync('src/app.ts', path.join(repo, 'current'));
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return { repo, state, git, write };
}

/** The real logger, run inside the checkout with the fixture's state root. */
function logger(f: Fixture, args: string[]): string {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^GSTACK_|^CLAUDE_PLUGIN_/.test(k)) env[k] = v;
  const r = spawnSync(LOGGER, args, { cwd: f.repo, env: { ...env, GSTACK_STATE_ROOT: f.state, GSTACK_HOME: f.state, GSTACK_SESSION_KIND: 'unattended' }, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error('gstack-review-log ' + args.join(' ') + ' exited ' + r.status + ': ' + r.stderr);
  return r.stdout.trim();
}
const lastRow = (f: Fixture) => {
  const dir = path.join(f.state, 'projects', fs.readdirSync(path.join(f.state, 'projects'))[0]!);
  const file = fs.readdirSync(dir).find(name => name.endsWith('-reviews.jsonl'))!;
  return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n').pop()!);
};
const proofFile = (f: Fixture, token: string) => path.join(f.state, 'review-finishes', token + '.json');
const verifier = (f: Fixture): FinishVerifier => (token, startedIn) => verifyFinishProof({ token, skill: 'review', startedIn, stateRoot: f.state });
const print = (f: Fixture) => { const p = worktreeFingerprint(f.repo); if (!p.ok) throw new Error(p.why); return p.sha256; };

const bash = (id: string, command: string, output = '', isError = false) => [tool(id, 'Bash', { command }), result(id, output, isError)];
const edit = (id: string, file: string) => [tool(id, 'Edit', { file_path: file, old_string: 'a', new_string: 'b' }), result(id, 'edited')];
/** A /review session in the checkout: both passes started, inPass steps, the review logged with token, then after steps. */
function session(f: Fixture, token: string, record: string, steps: { inPass?: string[][]; after?: string[][]; startOutput?: string } = {}): string[] {
  const lines = [
    user('review my change'),
    tool('s1', 'Skill', { skill: 'review' }),
    ...bash('b0', LOG + ' --start review; ' + LOG + ' --start edge-case-audit', steps.startOutput ?? token + '\n' + EC + '\n'),
    ...bash('b1', B + '/gstack-review-precision select --diff-base abc123',
      JSON.stringify({ selected: [], smallLowRisk: true, reviewMode: 'single-pass-inline', edgeCaseAuditMode: 'inline', highRiskTriggers: [], prodDiffLines: 12, testDiffLines: 170, totalDiffLines: 182 })),
    ...bash('b2', 'P=' + B + '/gstack-codex-probe; if ! $P check-auth >/dev/null 2>&1; then echo "CODEX_MODE: not_authed"; else echo "CODEX_MODE: ready"; fi', 'CODEX_MODE: not_authed\n'),
    ...bash('b3', LOG + " '{\"skill\":\"edge-case-audit\",\"status\":\"clean\",\"source\":\"in-host\",\"issues_found\":0,\"critical\":0,\"informational\":0}' --finish " + EC),
    ...(steps.inPass ?? []).flat(),
    ...bash('b4', LOG + " '" + record + "' --finish " + token + '; echo rc=$?', 'rc=0\n'),
    ...(steps.after ?? []).flat(),
    say('Review finished.'),
  ];
  return lines.map(l => JSON.stringify({ ...JSON.parse(l), cwd: f.repo }));
}
const check = (lines: string[], verifyFinish?: FinishVerifier) => checkContract(parseTranscript(lines.join('\n')), 'review', contract, { verifyFinish });
const reviewReport = (lines: string[], verifyFinish?: FinishVerifier) => check(lines, verifyFinish).items.find(i => i.id === 'review-report')!;
/** Start and finish a real review of the checkout as it stands; returns the token. */
const review = (f: Fixture, record = CLEAN) => { const token = logger(f, ['--start', 'review']); logger(f, [record, '--finish', token]); return token; };

describe('the fingerprint ignores staging that only mirrors the disk, and nothing else', () => {
  test('git add -N then git reset -q, and a full git add then git reset, leave it identical', () => {
    const f = fixture();
    f.write('src/new.ts', 'export const added = true;\n');
    const before = print(f);
    f.git('add', '-N', 'src/new.ts');
    expect(print(f)).toBe(before);
    f.git('reset', '-q', 'src/new.ts');
    expect(print(f)).toBe(before);
    f.git('add', '-A');
    expect(print(f)).toBe(before);
    f.git('reset', '-q');
    expect(print(f)).toBe(before);
    expect(f.git('status', '--porcelain')).toBe('?? src/new.ts');
  });

  test('it is the same from a subdirectory, with GIT_* variables set, and it writes nothing to the checkout', () => {
    const f = fixture();
    const before = print(f);
    const listing = () => spawnSync('find', ['.', '-newer', path.join(f.repo, '.git', 'HEAD'), '-not', '-path', './.git/objects/*'], { cwd: f.repo, encoding: 'utf8', timeout: 20_000 }).stdout;
    const quiet = listing();
    const elsewhere = scratch('gstack-finish-other-');
    const noisy = worktreeFingerprint(f.repo, { env: { ...process.env, GIT_DIR: path.join(elsewhere, '.git'), GIT_INDEX_FILE: path.join(elsewhere, 'index'), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: path.join(elsewhere, 'ignore') } });
    expect(noisy).toMatchObject({ ok: true, sha256: before, repo_root: f.repo });
    expect(listing()).toBe(quiet);
    expect(worktreeFingerprint(path.join(f.repo, 'src'))).toMatchObject({ ok: false });
    expect(worktreeFingerprint(elsewhere)).toMatchObject({ ok: false });
  });

  test('a record made under one config folder verifies under another, and a change to the ignore file it read is seen', () => {
    const f = fixture();
    const [made, other] = [scratch('gstack-finish-xdg-'), scratch('gstack-finish-xdg-')];
    for (const dir of [made, other]) fs.mkdirSync(path.join(dir, 'git'));
    fs.writeFileSync(path.join(made, 'git', 'ignore'), '*.log\n');
    fs.writeFileSync(path.join(other, 'git', 'ignore'), '*.tmp\n');
    f.write('build.log', 'noise\n');
    const token = '11111111-2222-4333-8444-555555555555';
    expect(recordFinishProof({ token, skill: 'review', repo: f.repo, stateRoot: f.state, env: { ...process.env, XDG_CONFIG_HOME: made } })).toBeDefined();
    const verify = () => verifyFinishProof({ token, skill: 'review', startedIn: f.repo, stateRoot: f.state, env: { ...process.env, XDG_CONFIG_HOME: other } });
    expect(verify()).toEqual({ state: 'unchanged' });
    expect(worktreeFingerprint(f.repo, { env: { ...process.env, XDG_CONFIG_HOME: other } })).not.toMatchObject({ sha256: JSON.parse(fs.readFileSync(proofFile(f, token), 'utf8')).worktree_sha256 });
    fs.writeFileSync(path.join(made, 'git', 'ignore'), '*.log\n*.ts\n');
    expect(verify().state).toBe('changed');
  });

  test('ignored files and an untracked root .bun folder do not count; a tracked file under .bun does', () => {
    const f = fixture();
    const before = print(f);
    f.write('ignored/cache.bin', 'rebuilt\n');
    f.write('.bun/install/cache/pkg.json', '{}\n');
    expect(print(f)).toBe(before);
    f.git('add', '-f', '.bun/install/cache/pkg.json');
    f.git('commit', '-q', '-m', 'track a cache file');
    const tracked = print(f);
    f.write('.bun/install/cache/pkg.json', '{"changed":true}\n');
    expect(print(f)).not.toBe(tracked);
  });
});

describe('gstack-review-log --finish records the fingerprint itself', () => {
  test('a forged finish_wtree in the caller JSON is dropped and the real one is stamped and saved', () => {
    const f = fixture();
    const token = logger(f, ['--start', 'review']);
    const forged = JSON.stringify({ ...JSON.parse(CLEAN), finish_wtree: { version: 1, repo_root: '/somewhere/else', worktree_sha256: '0'.repeat(64) } });
    logger(f, [forged, '--finish', token]);
    const real = { version: 1, repo_root: f.repo, worktree_sha256: print(f) };
    expect(lastRow(f).finish_wtree).toEqual(real);
    expect(JSON.parse(fs.readFileSync(proofFile(f, token), 'utf8'))).toMatchObject({ ...real, token, skill: 'review' });
    if (process.platform !== 'win32') expect(fs.statSync(proofFile(f, token)).mode & 0o777).toBe(0o600);
  });

  test('a finish that consumed no start of its own records nothing, whatever the caller sends', () => {
    const f = fixture();
    const forged = JSON.stringify({ ...JSON.parse(CLEAN), finish_wtree: { version: 1, repo_root: f.repo, worktree_sha256: print(f) } });
    logger(f, [forged]);
    expect(lastRow(f).finish_wtree).toBeUndefined();
    logger(f, [forged, '--finish', 'a1b2c3d4-0000-4000-8000-000000000001']);
    expect(lastRow(f).finish_wtree).toBeUndefined();
    expect(fs.existsSync(path.join(f.state, 'review-finishes'))).toBe(false);
    const other = logger(f, ['--start', 'edge-case-audit']);
    logger(f, [forged, '--finish', other]);
    expect(lastRow(f).finish_wtree).toBeUndefined();
    expect(fs.existsSync(proofFile(f, other))).toBe(false);
  });

  test('bindReview adds nothing without a state root, and no fingerprint exists outside a git checkout', () => {
    const plain = scratch('gstack-finish-plain-');
    const state = scratch('gstack-finish-state-');
    expect(bindReview({ skill: 'review', status: 'clean', finish_wtree: { forged: true } }, '', { GSTACK_REVIEW_DIR: state }).finish_wtree).toBeUndefined();
    expect(recordFinishProof({ token: crypto.randomUUID(), skill: 'review', repo: plain, stateRoot: state })).toBeUndefined();
    expect(fs.existsSync(path.join(state, 'review-finishes'))).toBe(false);
  });

  test('a state root inside the checkout that git does not ignore records nothing', () => {
    const f = fixture();
    const inside = path.join(f.repo, 'state');
    fs.mkdirSync(inside);
    fs.writeFileSync(path.join(inside, 'note'), 'x\n');
    expect(recordFinishProof({ token: crypto.randomUUID(), skill: 'review', repo: f.repo, stateRoot: inside })).toBeUndefined();
    const ignored = path.join(f.repo, 'ignored', 'state');
    expect(recordFinishProof({ token: crypto.randomUUID(), skill: 'review', repo: f.repo, stateRoot: ignored })).toMatchObject({ repo_root: f.repo });
  });
});

describe('after a logged review, shell idioms that leave the checkout alone pass', () => {
  const idioms: Array<[name: string, steps: string[][], transcriptOnly: 'met' | 'missing']> = [
    ['git reset -q undoing the review\'s own git add -N', [bash('p1', 'git reset -q src/new.ts')], 'met'],
    ['sed -i on an agent memory file', [bash('p2', "sed -i 's/old note/new note/' " + MEMORY + '/MEMORY.md')], 'met'],
    ['cd into agent memory, write a note, then print a file', [bash('p3', 'cd ' + MEMORY + "; cat > note.md <<'EOF'\n# note\nEOF\ncat MEMORY.md", '# Memory\n- note.md\n')], 'missing'],
    ['a scratch server started in a brace group', [bash('p4', 'cd /tmp/repro && { ./caddy run --config Caddyfile >log.txt 2>&1 & sleep 1; curl -s localhost:8080; kill %1; }', 'ok\n')], 'missing'],
  ];

  const f = fixture();
  f.write('src/new.ts', 'export const added = true;\n');
  f.git('add', '-N', 'src/new.ts');
  const token = review(f);
  f.git('reset', '-q', 'src/new.ts');

  test.each(idioms)('%s', (_name, steps, transcriptOnly) => {
    const lines = session(f, token, CLEAN, { inPass: [bash('a1', 'git add -N src/new.ts && git diff HEAD --stat', ' src/new.ts | 1 +\n')], after: steps });
    const live = reviewReport(lines, verifier(f));
    expect(live).toMatchObject({ status: 'met' });
    expect(live.detail).toContain('fingerprint match');
    expect(check(lines, verifier(f)).missing).toEqual([]);
    expect(reviewReport(lines).status).toBe(transcriptOnly);
  });

  test('all four together, and the same commands inside the pass', () => {
    const all = idioms.flatMap(([, steps]) => steps);
    const add = bash('a1', 'git add -N src/new.ts');
    expect(check(session(f, token, CLEAN, { inPass: [add], after: all }), verifier(f)).missing).toEqual([]);
    expect(check(session(f, token, CLEAN, { inPass: [add, ...all] }), verifier(f)).missing).toEqual([]);
  });
});

describe('fixes made between --start and --finish are part of what the finish recorded', () => {
  test('a fix and a new test before the finish pass; the same edits after it are refused', () => {
    const f = fixture();
    const token = logger(f, ['--start', 'review']);
    f.write('src/app.ts', 'export const retries = 5;\n');
    f.write('src/retry.test.ts', 'expect(retries).toBe(5);\n');
    logger(f, [FIXED, '--finish', token]);
    const row = lastRow(f);
    expect(row.review_binding.state).toBe('changed');
    expect(row.finish_wtree.worktree_sha256).toBe(print(f));
    const fixes = [edit('e1', path.join(f.repo, 'src/app.ts')), [tool('w1', 'Write', { file_path: path.join(f.repo, 'src/retry.test.ts'), content: 'x' }), result('w1', 'written')]];
    expect(check(session(f, token, FIXED, { inPass: fixes }), verifier(f)).missing).toEqual([]);
    expect(check(session(f, token, FIXED, { inPass: fixes })).missing).toEqual([]);
    expect(check(session(f, token, CLEAN, { inPass: fixes })).missing).toEqual(['review-report']);

    f.write('src/app.ts', 'export const retries = 7;\n');
    const late = reviewReport(session(f, token, FIXED, { inPass: fixes }), verifier(f));
    expect(late.status).toBe('missing');
    expect(late.detail).toContain('changed after gstack-review-log --finish recorded the review');
  });

  test('informational >= 1 and critical >= 1 each record a finish fingerprint and pass Stop-hook verification', () => {
    const INFO_ONLY = '{"skill":"review","status":"clean","mode":"single-pass-inline","critical":0,"informational":1,"commit":"6727b2f3"}';
    const CRIT_ONLY = '{"skill":"review","status":"issues_found","critical":1,"informational":0}';

    const fInfo = fixture();
    const infoToken = logger(fInfo, ['--start', 'review']);
    fInfo.write('src/retry.test.ts', 'expect(1).toBe(1);\n');
    logger(fInfo, [INFO_ONLY, '--finish', infoToken]);
    const infoRow = lastRow(fInfo);
    expect(infoRow.review_binding.state).toBe('changed');
    expect(infoRow.finish_wtree.worktree_sha256).toBe(print(fInfo));
    expect(fs.existsSync(proofFile(fInfo, infoToken))).toBe(true);
    const infoFixes = [[tool('w1', 'Write', { file_path: path.join(fInfo.repo, 'src/retry.test.ts'), content: 'x' }), result('w1', 'written')]];
    expect(check(session(fInfo, infoToken, INFO_ONLY, { inPass: infoFixes }), verifier(fInfo)).missing).toEqual([]);
    expect(reviewReport(session(fInfo, infoToken, INFO_ONLY, { inPass: infoFixes }), verifier(fInfo)).detail).toContain('fingerprint match');
    expect(check(session(fInfo, infoToken, INFO_ONLY, { inPass: infoFixes })).missing).toEqual([]);
    fInfo.write('src/retry.test.ts', 'expect(1).toBe(2);\n');
    expect(reviewReport(session(fInfo, infoToken, INFO_ONLY, { inPass: infoFixes }), verifier(fInfo)).status).toBe('missing');

    const fCrit = fixture();
    const critToken = logger(fCrit, ['--start', 'review']);
    fCrit.write('src/app.ts', 'export const retries = 8;\n');
    logger(fCrit, [CRIT_ONLY, '--finish', critToken]);
    const critRow = lastRow(fCrit);
    expect(critRow.review_binding.state).toBe('changed');
    expect(critRow.finish_wtree.worktree_sha256).toBe(print(fCrit));
    expect(fs.existsSync(proofFile(fCrit, critToken))).toBe(true);
    const gateStep = bash('g1', B + '/gstack-review-precision gate --repo . --format text', '{"acceptedBlockers":[{"path":"src/app.ts","line":1}]}\n');
    const critSteps = [edit('e1', path.join(fCrit.repo, 'src/app.ts')), gateStep];
    expect(check(session(fCrit, critToken, CRIT_ONLY, { inPass: critSteps }), verifier(fCrit)).missing).toEqual([]);
    expect(reviewReport(session(fCrit, critToken, CRIT_ONLY, { inPass: critSteps }), verifier(fCrit)).detail).toContain('fingerprint match');
    expect(check(session(fCrit, critToken, CRIT_ONLY, { inPass: critSteps })).missing).toEqual([]);
    fCrit.write('src/app.ts', 'export const retries = 9;\n');
    expect(reviewReport(session(fCrit, critToken, CRIT_ONLY, { inPass: critSteps }), verifier(fCrit)).status).toBe('missing');
  });

  test('a pass that changes a file and reports nothing records no fingerprint, so the transcript reading refuses it', () => {
    for (const record of [CLEAN, '{"skill":"review","status":"clean","critical":0,"informational":0}']) {
      const f = fixture();
      const token = logger(f, ['--start', 'review']);
      f.write('src/app.ts', 'export const retries = 6;\n');
      logger(f, [record, '--finish', token]);
      expect(lastRow(f).review_binding.state).toBe('changed');
      expect(lastRow(f).finish_wtree).toBeUndefined();
      expect(fs.existsSync(proofFile(f, token))).toBe(false);
      const lines = session(f, token, record, { inPass: [edit('e1', path.join(f.repo, 'src/app.ts'))] });
      expect(check(lines, verifier(f)).missing).toEqual(['review-report']);
      expect(reviewReport(session(f, token, record), verifier(f)).detail).not.toContain('fingerprint match');
    }
  });
});

describe('any change after the finish is refused, however it was made', () => {
  const f = fixture();
  f.git('checkout', '-q', '-b', 'side');
  f.git('commit', '-q', '--allow-empty', '-m', 'side work');
  f.git('checkout', '-q', 'main');
  fs.mkdirSync(path.join(f.repo, 'vendor'));
  const nested = (...args: string[]) => { const r = gitArgvIn(path.join(f.repo, 'vendor'), args, 20_000); if (r.status !== 0) throw new Error(r.stderr.toString()); };
  nested('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(f.repo, 'vendor', 'lib.c'), 'int one;\n');
  nested('add', '-A');
  nested('commit', '-q', '-m', 'vendor');
  const outside = scratch('gstack-finish-outside-');

  const changes: Array<[name: string, mutate: () => void]> = [
    ['a merge left in progress', () => f.git('merge', '--no-commit', '--no-ff', '-s', 'ours', 'side')],
    ['an Edit to a tracked file', () => f.write('src/app.ts', 'export const retries = 4;\n')],
    ['python3 -c rewriting a file with the same size and the same timestamps', () => {
      const file = path.join(f.repo, 'src/app.test.ts');
      const { atime, mtime } = fs.statSync(file);
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, text.replace(/\d/, d => String((Number(d) + 1) % 10)));
      fs.utimesSync(file, atime, mtime);
    }],
    ['node -e creating a new file', () => f.write('src/extra.ts', 'export {};\n')],
    ['mv renaming a file', () => fs.renameSync(path.join(f.repo, 'src/extra.ts'), path.join(f.repo, 'src/extra2.ts'))],
    ['rm deleting a tracked file', () => fs.rmSync(path.join(f.repo, 'run.sh'))],
    ['a write through a symlink that lives outside the checkout', () => {
      fs.symlinkSync(path.join(f.repo, 'src'), path.join(outside, 'elsewhere'));
      fs.writeFileSync(path.join(outside, 'elsewhere', 'app.ts'), 'export const retries = 9;\n');
    }],
    ['a tracked symlink pointed somewhere else', () => { fs.rmSync(path.join(f.repo, 'current')); fs.symlinkSync('src/extra2.ts', path.join(f.repo, 'current')); }],
    ['a file swapped for a symlink to an identical copy', () => {
      fs.copyFileSync(path.join(f.repo, 'src/app.ts'), path.join(outside, 'copy.ts'));
      fs.rmSync(path.join(f.repo, 'src/app.ts'));
      fs.symlinkSync(path.join(outside, 'copy.ts'), path.join(f.repo, 'src/app.ts'));
    }],
    ['a folder swapped for a symlink to an identical copy', () => {
      fs.cpSync(path.join(f.repo, 'src'), path.join(outside, 'src-copy'), { recursive: true, verbatimSymlinks: true });
      fs.rmSync(path.join(f.repo, 'src'), { recursive: true });
      fs.symlinkSync(path.join(outside, 'src-copy'), path.join(f.repo, 'src'));
    }],
    ['chmod +x', () => fs.chmodSync(path.join(f.repo, '.gitignore'), 0o755)],
    ['git commit', () => f.git('commit', '-q', '--allow-empty', '-m', 'later')],
    ['git switch to another branch at the same commit', () => f.git('checkout', '-q', '-b', 'elsewhere')],
    ['staged content that is neither HEAD nor the file on disk', () => {
      const file = path.join(f.repo, '.gitignore');
      const kept = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, kept + 'src/\n');
      f.git('add', '.gitignore');
      fs.writeFileSync(file, kept);
    }],
    ['an edit hidden behind git update-index --assume-unchanged', () => {
      f.git('add', '-A');
      f.git('update-index', '--assume-unchanged', '.gitignore');
      fs.appendFileSync(path.join(f.repo, '.gitignore'), 'build/\n');
    }],
    ['a new file hidden by .git/info/exclude', () => {
      fs.appendFileSync(path.join(f.repo, '.git', 'info', 'exclude'), 'hidden.ts\n');
      f.write('hidden.ts', 'export {};\n');
    }],
    ['an edit inside a nested repository', () => fs.writeFileSync(path.join(f.repo, 'vendor', 'lib.c'), 'int two;\n')],
    ['a commit inside a nested repository', () => { nested('add', '-A'); nested('commit', '-q', '-m', 'more'); }],
    ['a file made unreadable', () => fs.chmodSync(path.join(f.repo, 'vendor', 'lib.c'), 0o000)],
  ];

  test.each(changes)('%s', (_name, mutate) => {
    const token = crypto.randomUUID();
    expect(recordFinishProof({ token, skill: 'review', repo: f.repo, stateRoot: f.state })).toBeDefined();
    const lines = session(f, token, CLEAN);
    expect(check(lines, verifier(f)).missing).toEqual([]);
    mutate();
    expect(verifier(f)(token, f.repo)).toMatchObject({ state: 'changed' });
    const live = reviewReport(lines, verifier(f));
    expect(live.status).toBe('missing');
    expect(live.detail).toContain('changed after gstack-review-log --finish recorded the review');
    expect(reviewReport(lines).status).toBe('met');
  });
});

describe('a record is used only for the review and the checkout it belongs to', () => {
  test('a damaged record is refused; no record, a vanished checkout or a session that started elsewhere fall back to the transcript', () => {
    const f = fixture();
    const token = review(f);
    const lines = session(f, token, CLEAN);
    const verify = verifier(f);
    expect(verify(token, f.repo)).toEqual({ state: 'unchanged' });
    expect(verify(token, path.join(f.repo, 'src'))).toEqual({ state: 'unchanged' });
    expect(verify(token, path.dirname(f.repo))).toMatchObject({ state: 'unknown' });
    expect(verify(token, undefined)).toMatchObject({ state: 'unknown' });
    expect(verify(crypto.randomUUID(), f.repo)).toMatchObject({ state: 'unknown' });
    expect(verify('not-a-token', f.repo)).toMatchObject({ state: 'unknown' });

    const saved = fs.readFileSync(proofFile(f, token), 'utf8');
    const other = crypto.randomUUID();
    fs.writeFileSync(proofFile(f, other), saved);
    expect(verify(other, f.repo)).toMatchObject({ state: 'changed' });
    fs.writeFileSync(proofFile(f, other), JSON.stringify({ ...JSON.parse(saved), token: other, skill: 'edge-case-audit' }));
    expect(verify(other, f.repo)).toMatchObject({ state: 'changed' });
    fs.writeFileSync(proofFile(f, token), saved.slice(0, 40));
    expect(reviewReport(lines, verify).status).toBe('missing');

    fs.rmSync(proofFile(f, token));
    expect(reviewReport(lines, verify)).toMatchObject({ status: 'met' });
    expect(reviewReport(lines, verify).detail).toContain('no later detected repo mutations');
    expect(reviewReport(session(f, token, CLEAN, { after: [edit('e1', path.join(f.repo, 'src/app.ts'))] }), verify).status).toBe('missing');

    fs.writeFileSync(proofFile(f, token), JSON.stringify({ ...JSON.parse(saved), repo_root: path.join(f.repo, 'gone') }));
    expect(verify(token, f.repo)).toMatchObject({ state: 'unknown' });
  });

  test('only the start token this run printed is looked up', () => {
    const f = fixture();
    const token = review(f);
    const asked: string[] = [];
    const spy: FinishVerifier = (t, dir) => { asked.push(t); return verifier(f)(t, dir); };
    expect(check(session(f, token, CLEAN), spy).missing).toEqual([]);
    expect(asked).toEqual([token]);
    asked.length = 0;
    check(session(f, token, CLEAN, { startOutput: EC + '\n' }), spy);
    check(session(f, token, CLEAN, { startOutput: '' }), spy);
    expect(asked).toEqual([]);
  });
});

describe('mutants: each part of the check is load-bearing', () => {
  /** A copy of a lib module with one edit, importable from a temp folder. */
  async function mutant(file: string, from: string, to: string): Promise<any> {
    const source = fs.readFileSync(path.join(ROOT, 'lib', file), 'utf8');
    expect(source.split(from).length, 'the mutated text must appear exactly once in lib/' + file).toBe(2);
    const dir = scratch('gstack-finish-mutant-');
    const out = path.join(dir, file);
    fs.writeFileSync(out, source.replace(from, to).replace(/from '\.\//g, "from '" + path.join(ROOT, 'lib').split(path.sep).join('/') + '/'));
    return import(out);
  }
  const f = fixture();
  const token = review(f);
  f.write('src/app.ts', 'export const retries = 4;\n');
  const lines = session(f, token, CLEAN);

  test('without the fingerprint comparison a late edit is called unchanged', async () => {
    expect(verifier(f)(token, f.repo).state).toBe('changed');
    const m = await mutant('review-finish-proof.ts', 'return now.sha256 === proof.worktree_sha256 ?', 'return true ?');
    expect(m.verifyFinishProof({ token, skill: 'review', startedIn: f.repo, stateRoot: f.state }).state).toBe('unchanged');
  });

  test('without the changed-verdict check the Stop hook\'s reading accepts a late edit', async () => {
    expect(check(lines, verifier(f)).missing).toEqual(['review-report']);
    const m = await mutant('skill-contract.ts', "if (verdict?.state === 'changed') {", 'if (false) {');
    expect(m.checkContract(m.parseTranscript(lines.join('\n')), 'review', contract, { verifyFinish: verifier(f) }).missing).toEqual([]);
  });

  test('without hashing file bytes a same-size edit goes unseen', async () => {
    const before = print(f);
    f.write('src/app.ts', 'export const retries = 5;\n');
    expect(print(f)).not.toBe(before);
    const m = await mutant('worktree-fingerprint.ts', 'hash.update(chunk.subarray(0, n));', '');
    const a = m.worktreeFingerprint(f.repo);
    f.write('src/app.ts', 'export const retries = 6;\n');
    expect(m.worktreeFingerprint(f.repo).sha256).toBe(a.sha256);
  });
});

describe('the Stop hook itself uses the recorded fingerprint', () => {
  const REVIEW_ONLY = '---\nname: review\ndescription: Fixture copy for the fingerprint tests. (gstack)\ncontract: { version: 1, items: [ { id: review-report, kind: report_labels, heading: Pre-Landing Review, labels: [Gate edits] } ] }\n---\n# /review (fixture)\n';
  const stop = (f: Fixture, lines: string[], session_id: string) => {
    const skills = skillsDir([], { review: REVIEW_ONLY });
    made.push(skills);
    const file = path.join(scratch('gstack-finish-transcript-'), 'transcript.jsonl');
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return runHook(CONTRACT_HOOK, JSON.stringify({ session_id, transcript_path: file, hook_event_name: 'Stop', stop_hook_active: false, cwd: f.repo }), hookEnv(f.state, skills, { GSTACK_SKILL_CONTRACTS: 'on' }));
  };

  test('it lets a scratch-only session end and blocks one whose files changed with no command to show for it', () => {
    const f = fixture();
    const token = review(f);
    const scratchOnly = session(f, token, CLEAN, { after: [bash('p3', 'cd ' + MEMORY + "; cat > note.md <<'EOF'\n# note\nEOF\ncat MEMORY.md", '# Memory\n')] });
    const allowed = stop(f, scratchOnly, 'sess-finish-ok');
    expect([allowed.code, allowed.stdout, allowed.stderr]).toEqual([0, '', '']);

    f.write('src/app.ts', 'export const retries = 4;\n');
    const blocked = stop(f, session(f, token, CLEAN), 'sess-finish-late');
    expect(blocked.code).toBe(0);
    const out = JSON.parse(blocked.stdout);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('SKILL_CONTRACT_UNMET review');
    expect(out.reason).toContain('missing review-report');
  });
});
