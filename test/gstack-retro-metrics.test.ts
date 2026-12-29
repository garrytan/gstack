/**
 * Contract + behavior tests for bin/gstack-retro-metrics (retro
 * token-reduction wave — the inline git/awk pipelines from retro/SKILL.md
 * Steps 0.5-9 and 11, consolidated into one script).
 *
 * Three layers:
 *  1. CONTRACT — every labeled `KEY:` line the rendered retro prose
 *     interprets must be emitted (hermetic temp HOME + GSTACK_HOME, synthetic
 *     git repo fixture with pinned author AND committer dates).
 *  2. BEHAVIOR — deterministic values on the fixture: commit/type/session
 *     counts, streak anchoring, window --until, local-branch fallback,
 *     AI-trailer vs human co-author split, VERSION range, aux-file presence.
 *  3. EDGES — a 1-commit repo and a non-repo dir both survive (exit 0, no
 *     dropped lines); the skill fence shape stays pinned in the template.
 *
 * All hermetic: HOME + GSTACK_HOME point at throwaway temp dirs; the script
 * runs from the live worktree bin/ (the subject under test).
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const SCRIPT = path.join(ROOT, 'bin', 'gstack-retro-metrics');

let tmpHome: string;
let tmpGstackHome: string;
let repoDir: string;

function hermeticEnv(): Record<string, string> {
  return { PATH: process.env.PATH!, HOME: tmpHome, GSTACK_HOME: tmpGstackHome };
}

function runMetrics(args: string[], cwd: string = repoDir): string {
  return execFileSync(SCRIPT, args, { encoding: 'utf-8', cwd, env: hermeticEnv() });
}

/** Commit with pinned author AND committer dates (guard + --until read %ci); pass committerDate to simulate rebase/cherry-pick. */
function commit(
  dir: string,
  msg: string,
  date: string,
  author?: { name: string; email: string },
  committerDate: string = date,
): void {
  const env: Record<string, string> = {
    ...hermeticEnv(),
    GIT_COMMITTER_DATE: committerDate,
    ...(author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email } : {}),
  };
  const r = spawnSync('git', ['commit', '-m', msg, '--date', date], {
    cwd: dir, stdio: 'pipe', timeout: 10_000, env,
  });
  if (r.status !== 0) throw new Error(`fixture commit failed: ${r.stderr}`);
}

function git(dir: string, args: string[]): void {
  const r = spawnSync('git', args, { cwd: dir, stdio: 'pipe', timeout: 10_000, env: hermeticEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}

function write(dir: string, file: string, content: string): void {
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, ['add', file]);
}

beforeAll(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-home-'));
  tmpGstackHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-gh-'));
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-repo-'));

  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'dev@example.com']);
  git(repoDir, ['config', 'user.name', 'Dev']);

  // Day 1 — one 20-minute session (2 commits) + one solo commit later.
  write(repoDir, 'app.ts', 'console.log("hello");\n');
  commit(repoDir, 'feat: initial app', '2026-03-10T09:00:00');
  write(repoDir, 'auth.ts', 'export function login() {}\n');
  commit(repoDir, 'feat: add auth (#12)', '2026-03-10T09:20:00');
  write(repoDir, 'foo.test.ts', 'test("login", () => {});\n');
  commit(repoDir, 'test(qa): add regression test', '2026-03-10T11:00:00');

  // Day 2 — 5-minute session; first commit carries an AI trailer AND a human
  // co-author trailer.
  write(repoDir, 'app.ts', '// wire auth\nimport "./auth";\nconsole.log("hello");\n');
  commit(
    repoDir,
    'fix: wire auth\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>\nCo-Authored-By: Alice Smith <alice@example.com>',
    '2026-03-11T10:00:00',
  );
  write(repoDir, 'VERSION', '1.0.0.0\n');
  commit(repoDir, 'chore: add VERSION', '2026-03-11T10:05:00');

  // Day 3 — a second author bumps VERSION (contributors=2, team streak=3).
  write(repoDir, 'VERSION', '1.1.0.0\n');
  commit(repoDir, 'chore: bump VERSION', '2026-03-12T09:30:00', { name: 'Bob', email: 'bob@example.com' });
});

afterAll(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpGstackHome, { recursive: true, force: true });
  fs.rmSync(repoDir, { recursive: true, force: true });
});

/** Labeled keys the rendered retro prose interprets (Steps 1-11). */
const REQUIRED_KEYS = [
  'RETRO_METRICS_PROTO',
  'GUARD_REMOTE',
  'GUARD_HEAD',
  'RETRO_REF',
  'GUARD_LATEST_COMMIT',
  'WINDOW_SINCE',
  'WINDOW_UNTIL',
  'USER_NAME',
  'USER_EMAIL',
  'COMMIT',
  'COMMITS',
  'MERGE_COMMITS',
  'CONTRIBUTORS',
  'INSERTIONS',
  'DELETIONS',
  'NET_LOC',
  'TEST_INSERTIONS',
  'TEST_RATIO',
  'WEIGHTED_COMMITS',
  'ACTIVE_DAYS',
  'TEST_FILES_CHANGED',
  'SESSIONS',
  'DEEP_SESSIONS',
  'MEDIUM_SESSIONS',
  'MICRO_SESSIONS',
  'TOTAL_ACTIVE_MINUTES',
  'AVG_SESSION_MINUTES',
  'LOC_PER_SESSION_HOUR',
  'COMMIT_TYPES',
  'FIX_RATIO',
  'COMMIT_SIZE_BUCKETS',
  'HOURS',
  'PEAK_HOUR',
  'FOCUS_SCORE',
  'BIGGEST_COMMIT',
  'HOTSPOT',
  'AUTHOR',
  'AUTHOR_BIGGEST',
  'WEEK',
  'COAUTHOR',
  'AI_ASSISTED_COMMITS',
  'LOGICAL_SLOC_ADDED',
  'PRS_REFERENCED',
  'PR_REFS',
  'TEST_FILES_TOTAL',
  'REGRESSION_TEST_COMMITS',
  'REGRESSION_COMMIT',
  'VERSION_RANGE',
  'TEAM_STREAK',
  'USER_STREAK',
  'RETRO_CONTEXT',
  'GREPTILE_HISTORY',
  'REVIEW_BOT_HISTORY',
  'TODOS_FILE',
  'SKILL_USAGE_LOG',
  'EUREKA_LOG',
  'FRICTION_SOURCES',
  'FRICTION',
  'SECOND_LOOK_REVERTS',
  'SECOND_LOOK_FOLLOWUPS_48H',
  'RETRO_METRICS_END',
] as const;

describe('gstack-retro-metrics contract', () => {
  test('emits every labeled key the retro prose interprets', () => {
    const out = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00']);
    const missing = REQUIRED_KEYS.filter((k) => !new RegExp(`^${k}: `, 'm').test(out));
    expect(missing, `Script stopped emitting: ${missing.join(', ')} — the prose contract broke`).toEqual([]);
  });

  test('proto handshake is the FIRST line', () => {
    const out = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00']);
    expect(out.split('\n')[0]).toBe('RETRO_METRICS_PROTO: 1');
  });

  test('the skill fence invokes the script with primary path + degraded fallback', () => {
    const tmpl = fs.readFileSync(path.join(ROOT, 'retro', 'SKILL.md.tmpl'), 'utf-8');
    expect(tmpl).toContain('"{{RUNTIME_ROOT}}/bin/gstack-retro-metrics"');
    expect(fs.readFileSync(path.join(ROOT, 'retro', 'SKILL.md'), 'utf-8')).toContain('$HOME/.claude/skills/gstack/bin/gstack-retro-metrics');
    expect(tmpl).toContain('".claude/skills/gstack/bin/gstack-retro-metrics"');
    expect(tmpl).toContain('--base "<default>" --since "<since>"');
    expect(tmpl).toContain(
      'RETRO_METRICS: unavailable — stale install (read the helper source for manual computation)',
    );
    // Degraded-mode prose keys off the proto handshake.
    expect(tmpl).toContain('RETRO_METRICS_PROTO: 1');
  });

  test('script is executable', () => {
    expect(fs.statSync(SCRIPT).mode & 0o111).toBeTruthy();
  });
});

describe('gstack-retro-metrics behavior', () => {
  test('deterministic aggregates on the fixture', () => {
    const out = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00']);
    expect(out).toMatch(/^COMMITS: 6$/m);
    expect(out).toMatch(/^CONTRIBUTORS: 2$/m);
    expect(out).toMatch(/^ACTIVE_DAYS: 3$/m);
    // No origin remote: guard discloses, ref falls back to the local branch.
    expect(out).toMatch(/^GUARD_REMOTE: none$/m);
    expect(out).toMatch(/^GUARD_HEAD: main$/m);
    expect(out).toMatch(/^RETRO_REF: main$/m);
    expect(out).toMatch(/^GUARD_LATEST_COMMIT: 2026-03-12$/m);
    // Conventional-commit mix (feat 2, fix 1, test 1, chore 2).
    const types = out.match(/^COMMIT_TYPES: (.*)$/m)![1];
    expect(types).toContain('feat=2');
    expect(types).toContain('fix=1');
    expect(types).toContain('test=1');
    expect(types).toContain('chore=2');
    // Session detection: [09:00,09:20]=medium, [11:00]=micro, [10:00,10:05]=micro, [09:30]=micro.
    expect(out).toMatch(/^SESSIONS: 4$/m);
    expect(out).toMatch(/^MEDIUM_SESSIONS: 1$/m);
    expect(out).toMatch(/^MICRO_SESSIONS: 3$/m);
    expect(out).toMatch(/^DEEP_SESSIONS: 0$/m);
    expect(out).toMatch(/^TOTAL_ACTIVE_MINUTES: 25$/m);
    // Test health.
    expect(out).toMatch(/^TEST_FILES_TOTAL: 1$/m);
    expect(out).toMatch(/^TEST_FILES_CHANGED: 1$/m);
    expect(out).toMatch(/^REGRESSION_TEST_COMMITS: 1$/m);
    expect(out).toMatch(/^REGRESSION_COMMIT: \w+ test\(qa\): add regression test$/m);
    // PR refs from subjects.
    expect(out).toMatch(/^PRS_REFERENCED: 1$/m);
    expect(out).toMatch(/^PR_REFS: #12$/m);
    // AI trailer counted separately from the human co-author credit.
    expect(out).toMatch(/^AI_ASSISTED_COMMITS: 1$/m);
    expect(out).toMatch(/^COAUTHOR: \w+\|Alice Smith <alice@example\.com>$/m);
    expect(out).not.toMatch(/^COAUTHOR: .*anthropic\.com/m);
    // VERSION range across the window.
    expect(out).toMatch(/^VERSION_RANGE: v1\.0\.0\.0 → v1\.1\.0\.0$/m);
    // Streaks anchored at the newest commit date, never the wall clock.
    expect(out).toMatch(/^TEAM_STREAK: 3 days \(anchor 2026-03-12\)$/m);
    expect(out).toMatch(/^USER_STREAK: 2 days \(anchor 2026-03-11\)$/m);
    // Hour histogram carries the fixture's commit hours.
    const hours = out.match(/^HOURS: (.*)$/m)![1];
    expect(hours).toContain('09=');
    expect(hours).toContain('10=');
    // Changes worth a second look: 0 explicit linked reverts; app.ts touched again 25h later (auth.ts untouched).
    expect(out).toMatch(/^SECOND_LOOK_REVERTS: 0$/m);
    expect(out).toMatch(/^SECOND_LOOK_FOLLOWUPS_48H: 1\/2 \(50%\) settled commits \(unsettled=1 within 48h of ref tip; clues only, not defects\)$/m);
    const todayOut = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00', '--today', '2026-03-16']);
    expect(todayOut).toMatch(/^SECOND_LOOK_FOLLOWUPS_48H: 1\/3 \(33%\) settled commits \(unsettled=0; clues only, not defects\)$/m);
    expect(out).toMatch(/^SECOND_LOOK_FOLLOWUP_FILE: 1\|app\.ts\|\w+->\w+\(25\.0h\)$/m);
  });

  test('--until bounds the window (compare mode prior window)', () => {
    const out = runMetrics([
      '--base', 'main',
      '--since', '2026-03-09T00:00:00',
      '--until', '2026-03-11T00:00:00',
    ]);
    expect(out).toMatch(/^COMMITS: 3$/m);
    expect(out).toMatch(/^ACTIVE_DAYS: 1$/m);
    expect(out).toMatch(/^WINDOW_UNTIL: 2026-03-11T00:00:00$/m);
  });

  test('aux inputs report present when the files exist under GSTACK_HOME', () => {
    fs.writeFileSync(path.join(tmpGstackHome, 'greptile-history.md'), '# history\n');
    fs.writeFileSync(path.join(tmpGstackHome, 'review-bot-history.md'), '# history\n');
    fs.mkdirSync(path.join(tmpGstackHome, 'analytics'), { recursive: true });
    fs.writeFileSync(path.join(tmpGstackHome, 'analytics', 'skill-usage.jsonl'), '{}\n');
    try {
      const out = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00']);
      expect(out).toMatch(/^GREPTILE_HISTORY: present /m);
      expect(out).toMatch(/^REVIEW_BOT_HISTORY: present /m);
      expect(out).toMatch(/^SKILL_USAGE_LOG: present /m);
      expect(out).toMatch(/^RETRO_CONTEXT: absent$/m);
      expect(out).toMatch(/^EUREKA_LOG: absent$/m);
    } finally {
      fs.rmSync(path.join(tmpGstackHome, 'greptile-history.md'), { force: true });
      fs.rmSync(path.join(tmpGstackHome, 'review-bot-history.md'), { force: true });
      fs.rmSync(path.join(tmpGstackHome, 'analytics'), { recursive: true, force: true });
    }
  });

  test('friction lines count this project only, within the window', () => {
    const slug = execFileSync(path.join(ROOT, 'bin', 'gstack-slug'), ['--get', 'SLUG'], {
      encoding: 'utf-8', cwd: repoDir, env: hermeticEnv(), timeout: 10_000,
    }).trim();
    const projects = path.join(tmpGstackHome, 'projects');
    const line = (o: Record<string, unknown>) => JSON.stringify(o) + '\n';
    fs.mkdirSync(path.join(projects, slug), { recursive: true });
    fs.mkdirSync(path.join(projects, 'other-project'), { recursive: true });
    fs.writeFileSync(
      path.join(projects, slug, 'timeline.jsonl'),
      line({ skill: 'ship', event: 'started', session: 's1', ts: '2026-03-10T12:00:00Z' }) +
        line({ skill: 'ship', event: 'completed', outcome: 'abort', session: 's1', ts: '2026-03-10T12:30:00Z' }) +
        line({ skill: 'ship', event: 'completed', outcome: 'error', ts: '2020-01-01T00:00:00Z' }),
    );
    fs.writeFileSync(
      path.join(projects, slug, 'question-log.jsonl'),
      line({ skill: 'ship', source: 'agent', session_id: 'A', question_id: 'ship-x', ts: '2026-03-10T12:10:00Z' }) +
        line({ skill: 'unknown', source: 'hook', session_id: 'claude-uuid', tool_use_id: 't1', ts: '2026-03-10T12:10:00Z' }),
    );
    fs.writeFileSync(
      path.join(projects, 'other-project', 'timeline.jsonl'),
      line({ skill: 'qa', event: 'completed', outcome: 'error', ts: '2026-03-10T12:00:00Z' }),
    );
    try {
      const untracked = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00']);
      expect(untracked).toMatch(/^FRICTION_SOURCES: timeline=present questions=absent$/m);
      expect(untracked).toMatch(/^FRICTION: \/ship score=1 runs=1 questions=0 typed=0 errors=0 aborts=1$/m);
      execFileSync(path.join(ROOT, 'bin', 'gstack-config'), ['set', 'question_tuning', 'true'], {
        encoding: 'utf-8', cwd: repoDir, env: hermeticEnv(), timeout: 10_000,
      });
      const out = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00']);
      expect(out).toMatch(/^FRICTION_SOURCES: timeline=present questions=present$/m);
      expect(out).toMatch(/^FRICTION: \/ship score=2 runs=1 questions=1 typed=0 errors=0 aborts=1$/m);
      expect(out).not.toMatch(/^FRICTION: \/qa /m);
      expect(out).not.toMatch(/^FRICTION: \/unknown /m);
      const prior = runMetrics(['--base', 'main', '--since', '2026-03-01T00:00:00', '--until', '2026-03-08T00:00:00']);
      expect(prior).toMatch(/^FRICTION: none$/m);
    } finally {
      fs.rmSync(projects, { recursive: true, force: true });
      fs.rmSync(path.join(tmpGstackHome, 'config.yaml'), { force: true });
    }
  });

  test('a failing bun prints FRICTION and SECOND_LOOK unavailable and the script still ends ok', () => {
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-fakebun-'));
    fs.writeFileSync(path.join(fakeBin, 'bun'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    try {
      const out = execFileSync(SCRIPT, ['--base', 'main', '--since', '2026-03-09T00:00:00'], {
        encoding: 'utf-8', cwd: repoDir, env: { ...hermeticEnv(), PATH: `${fakeBin}:${process.env.PATH}` }, timeout: 30_000,
      });
      expect(out).toMatch(/^FRICTION: unavailable \(friction helper failed\)$/m);
      expect(out).toMatch(/^SECOND_LOOK_REVERTS: unavailable \(second-look helper failed\)$/m);
      expect(out).toMatch(/^SECOND_LOOK_FOLLOWUPS_48H: unavailable \(second-look helper failed\)$/m);
      expect(out).toMatch(/^DEFECT_CONCENTRATIONS: unavailable \(defect-concentration helper failed\)$/m);
      expect(out).toMatch(/^RETRO_METRICS_END: ok$/m);
    } finally {
      fs.rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  test('retro skill docs frame Changes worth a second look as clues without defect-rate or guessed token claims', () => {
    const skill = fs.readFileSync(path.join(ROOT, 'retro', 'SKILL.md'), 'utf-8');
    const report = fs.readFileSync(path.join(ROOT, 'retro', 'sections', 'report-format.md'), 'utf-8');
    expect(skill).toContain('Changes worth a second look');
    expect(skill).toContain('SECOND_LOOK_REVERTS');
    expect(skill).toContain('SECOND_LOOK_FOLLOWUPS_48H');
    expect(report).toContain('Changes worth a second look');
    expect(skill.toLowerCase()).not.toContain('first-pass defect rate');
    expect(report.toLowerCase()).not.toContain('first-pass defect rate');
  });

  test('zero-commit window still emits the full labeled surface', () => {
    const out = runMetrics([
      '--base', 'main',
      '--since', '2020-01-01T00:00:00',
      '--until', '2020-01-08T00:00:00',
    ]);
    expect(out).toMatch(/^COMMITS: 0$/m);
    expect(out).toMatch(/^SESSIONS: 0$/m);
    expect(out).toMatch(/^RETRO_METRICS_END: ok$/m);
  });
});

describe('gstack-retro-metrics edges', () => {
  test('survives a repo with exactly 1 commit', () => {
    const oneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-one-'));
    try {
      git(oneDir, ['init', '-b', 'main']);
      git(oneDir, ['config', 'user.email', 'solo@example.com']);
      git(oneDir, ['config', 'user.name', 'Solo']);
      write(oneDir, 'a.txt', 'hi\n');
      commit(oneDir, 'feat: first', '2026-03-10T09:00:00');
      const out = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00'], oneDir);
      expect(out).toMatch(/^COMMITS: 1$/m);
      expect(out).toMatch(/^CONTRIBUTORS: 1$/m);
      expect(out).toMatch(/^SESSIONS: 1$/m);
      expect(out).toMatch(/^MICRO_SESSIONS: 1$/m);
      expect(out).toMatch(/^TEAM_STREAK: 1 days \(anchor 2026-03-10\)$/m);
      expect(out).toMatch(/^BIGGEST_COMMIT: \w+\|1\|Solo\|feat: first$/m);
      expect(out).toMatch(/^RETRO_METRICS_END: ok$/m);
    } finally {
      fs.rmSync(oneDir, { recursive: true, force: true });
    }
  });

  function makeRebasedRepo(
    prefix: string,
    entries: Array<{ authored: string; committed: string; author?: { name: string; email: string } }>,
  ): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'solo@example.com']);
    git(dir, ['config', 'user.name', 'Solo']);
    entries.forEach((entry, idx) => {
      write(dir, 'work.txt', `step ${idx}\n`);
      commit(dir, `feat: step ${idx}`, entry.authored, entry.author, entry.committed);
    });
    return dir;
  }

  test('two names on one address are one person, alike names on two addresses are reported, bots and lock files stay out', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-people-'));
    try {
      git(dir, ['init', '-b', 'main']);
      git(dir, ['config', 'user.email', 'ada@example.com']);
      git(dir, ['config', 'user.name', 'Ada Moreau']);
      const lines = (n: number) => 'x = 1\n'.repeat(n);
      write(dir, 'a.py', lines(2));
      commit(dir, 'feat: a', '2026-03-10T09:00:00');
      write(dir, 'b.py', lines(3));
      commit(dir, 'feat: b', '2026-03-10T10:00:00', { name: 'ada', email: 'Ada@example.com' });
      write(dir, 'c.py', lines(4));
      commit(dir, 'feat: c', '2026-03-10T11:00:00', { name: 'Cleo Park', email: 'cleo.park@example.com' });
      write(dir, 'd.py', lines(5));
      commit(dir, 'feat: d', '2026-03-10T12:00:00', { name: 'cleopark', email: 'cleo@macbook.local' });
      for (const lock of ['package-lock.json', 'sub/Cargo.lock', 'go.sum', 'dist/out.js']) {
        fs.mkdirSync(path.dirname(path.join(dir, lock)), { recursive: true });
        write(dir, lock, lines(100));
      }
      write(dir, 'lock.py', lines(6));
      commit(dir, 'chore: bump', '2026-03-10T13:00:00', { name: 'dependabot[bot]', email: '49699333+dependabot[bot]@users.noreply.github.com' });

      const out = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00'], dir);
      expect(out).toMatch(/^COMMITS: 5$/m);
      expect(out).toMatch(/^BOT_COMMITS: 1$/m);
      expect(out).toMatch(/^CONTRIBUTORS: 3$/m);
      expect(out).toMatch(/^SAME_PERSON: Ada Moreau = ada /m);
      expect(out).toMatch(/^AUTHOR: Ada Moreau\|commits=2\|ins=5\|/m);
      expect(out.match(/^MAYBE_SAME_PERSON: .*/gm)).toHaveLength(1);
      expect(out).toMatch(/^MAYBE_SAME_PERSON: (?=.*Cleo Park)(?=.*cleopark)/m);
      expect(out).toMatch(/^BOT: dependabot\[bot\]\|commits=1\|/m);
      expect(out).not.toMatch(/^AUTHOR.*: dependabot/m);
      expect(out).toMatch(/^LOCKFILE_LINES: \+300\/-0 /m);
      expect(out).toMatch(/^INSERTIONS: 20$/m);
      expect(out).toMatch(/^LOGICAL_SLOC_ADDED: 20$/m);

      fs.writeFileSync(path.join(dir, '.mailmap'), 'Cleo Park <cleo.park@example.com> <cleo@macbook.local>\n');
      const mapped = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00'], dir);
      expect(mapped).toMatch(/^CONTRIBUTORS: 2$/m);
      expect(mapped).not.toMatch(/^MAYBE_SAME_PERSON/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('streak anchors at newest author date when a rebased commit sits on top', () => {
    const dir = makeRebasedRepo('gstack-rm-rebased-top-', [
      { authored: '2026-03-10T09:00:00', committed: '2026-03-10T09:00:00' },
      { authored: '2026-03-11T09:00:00', committed: '2026-03-11T09:00:00' },
      { authored: '2026-03-12T09:00:00', committed: '2026-03-12T09:00:00' },
      { authored: '2026-03-11T16:00:00', committed: '2026-03-13T10:00:00' },
    ]);
    try {
      const out = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00'], dir);
      expect(out).toMatch(/^TEAM_STREAK: 3 days \(anchor 2026-03-12\)$/m);
      expect(out).toMatch(/^USER_STREAK: 3 days \(anchor 2026-03-12\)$/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a cherry-picked older commit takes no time off the sessions and no week off the trend', () => {
    const dir = makeRebasedRepo('gstack-rm-rebased-sessions-', [
      { authored: '2026-03-12T09:00:00', committed: '2026-03-12T09:00:00' },
      { authored: '2026-03-01T09:00:00', committed: '2026-03-12T09:10:00' },
      { authored: '2026-03-12T09:30:00', committed: '2026-03-12T09:30:00' },
      { authored: '2026-02-20T09:00:00', committed: '2026-03-13T09:00:00' },
    ]);
    try {
      const out = runMetrics(['--base', 'main', '--since', '2026-02-10T00:00:00'], dir);
      expect(out).toMatch(/^SESSIONS: 3$/m);
      expect(out).toMatch(/^MEDIUM_SESSIONS: 1$/m);
      expect(out).toMatch(/^TOTAL_ACTIVE_MINUTES: 30$/m);
      const weeks = [...out.matchAll(/^WEEK: .*?commits=(\d+)/gm)].map((m) => Number(m[1]));
      expect(weeks.reduce((a, b) => a + b, 0)).toBe(4);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cherry-picked commit with an older author date on top does not break the streak', () => {
    const dir = makeRebasedRepo('gstack-rm-rebased-gap-', [
      { authored: '2026-03-12T09:00:00', committed: '2026-03-12T09:00:00' },
      { authored: '2026-03-13T09:00:00', committed: '2026-03-13T09:00:00' },
      { authored: '2026-03-04T09:00:00', committed: '2026-03-14T09:00:00' },
    ]);
    try {
      const out = runMetrics(['--base', 'main', '--since', '2026-03-01T00:00:00'], dir);
      expect(out).toMatch(/^TEAM_STREAK: 2 days \(anchor 2026-03-13\)$/m);
      expect(out).toMatch(/^USER_STREAK: 2 days \(anchor 2026-03-13\)$/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('older cherry-pick in the middle of history does not truncate team or user streak', () => {
    const peer = { name: 'Peer', email: 'peer@example.com' };
    const dir = makeRebasedRepo('gstack-rm-rebased-mid-', [
      { authored: '2026-03-10T09:00:00', committed: '2026-03-10T09:00:00' },
      { authored: '2026-03-11T09:00:00', committed: '2026-03-11T09:00:00' },
      { authored: '2026-03-01T09:00:00', committed: '2026-03-12T08:00:00' },
      { authored: '2026-03-12T09:00:00', committed: '2026-03-12T10:00:00' },
      { authored: '2026-03-13T09:00:00', committed: '2026-03-13T09:00:00', author: peer },
    ]);
    try {
      const out = runMetrics(['--base', 'main', '--since', '2026-03-01T00:00:00'], dir);
      expect(out).toMatch(/^TEAM_STREAK: 4 days \(anchor 2026-03-13\)$/m);
      expect(out).toMatch(/^USER_STREAK: 3 days \(anchor 2026-03-12\)$/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('non-repo dir reports RETRO_METRICS_ERROR and exits 0', () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-empty-'));
    try {
      const out = runMetrics(['--since', '7 days ago'], emptyDir);
      expect(out).toContain('RETRO_METRICS_PROTO: 1');
      expect(out).toContain('RETRO_METRICS_ERROR: not inside a git repository');
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  test('local reads only: no network git ops or curl anywhere in the script', () => {
    const script = fs.readFileSync(SCRIPT, 'utf-8');
    expect(script).not.toMatch(/(^|[;|&`($!]|\s)git(\s+-C\s+\S+)?\s+(push|pull|fetch|clone|ls-remote)\b/m);
    expect(script).not.toMatch(/(^|[|&;(`]|\s|\$\()curl\s/);
  });
});

// G6 riders #2812, #2809, #2037: the test census only knew JS/TS-style names,
// so pytest, minitest, XCTest, Terraform and Bats suites counted as zero, while
// a committed build directory counted as authored (and test) code.
describe('gstack-retro-metrics test census beyond JS/TS', () => {
  function fixtureRepo(prefix: string, files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'dev@example.com']);
    git(dir, ['config', 'user.name', 'Dev']);
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      write(dir, rel, body);
    }
    commit(dir, 'feat: suite', '2026-03-10T09:00:00');
    return dir;
  }

  test('pytest/minitest test_*.py|rb, Terraform and Bats files count; dir-homed helpers do not', () => {
    const dir = fixtureRepo('gstack-rm-py-', {
      'tests/test_login.py': 'def test_login():\n    assert True\n',
      'tests/test_signup.rb': "require 'minitest'\n",
      'tests/helper_test.rb': "require 'minitest'\n",
      'infra/main.tftest.hcl': 'run "plan" {}\n',
      'scripts/cli.bats': '@test "runs" { true; }\n',
      'tests/utils.py': 'HELPER = 1\n',
      'app/testing.py': 'MODE = 1\n',
    });
    try {
      expect(runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00'], dir)).toMatch(/^TEST_FILES_TOTAL: 5$/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Value: protects=a repo whose only test is a runner in tests/ with no test-style name (a Godot tests/run.gd) still
  //   counts it, and engine sidecars (Godot .uid/.import, Unity .meta) never count as tests; fails_when=TEST_FILES_TOTAL
  //   reads 0 there or the .uid sidecar counts as a changed test file; why_new=every census fixture names its tests by
  //   convention; seam=none
  test('a repo with no conventionally named tests counts code files in its test dir', () => {
    const dir = fixtureRepo('gstack-rm-godot-', {
      'games/brick.gd': 'extends Node\n',
      'tests/run.gd': 'extends SceneTree\n',
      'tests/run.gd.uid': 'uid://abc\n',
      'tests/README.md': '# how to run\n',
    });
    try {
      const out = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00'], dir);
      expect(out).toMatch(/^TEST_FILES_TOTAL: 1$/m);
      expect(out).toMatch(/^TEST_FILES_CHANGED: 1$/m);
      expect(out).toMatch(/^TEST_INSERTIONS: 1$/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Swift/XCTest naming counts; generated output and prose specs do not', () => {
    const dir = fixtureRepo('gstack-rm-swift-', {
      'App/Store.swift': 'struct Store {}\n',
      'AppTests/StoreTests.swift': 'import XCTest\nfinal class StoreTests: XCTestCase {}\n',
      '.build/Logs/Test/manifest.plist': 'generated\ngenerated\ngenerated\n',
      'docs/specs/design.md': '# Design\nprose\nprose\n',
    });
    try {
      const out = runMetrics(['--since', '2026-03-01T00:00:00'], dir);
      expect(out).toMatch(/^TEST_FILES_TOTAL: 1$/m);
      expect(out).toMatch(/^TEST_FILES_CHANGED: 1$/m);
      expect(out).toMatch(/^TEST_INSERTIONS: 2$/m);
      // 1 production + 2 test + 3 prose lines; the 3 generated lines are dropped.
      expect(out).toMatch(/^INSERTIONS: 6$/m);
      expect(out).not.toMatch(/^FOCUS_SCORE: .*\.build/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gstack-retro-metrics defect concentrations: plain-English FIX_RATIO, unclassifiable vs zero, and ABSTAIN', () => {
  test('classifies plain-English fixes, surfaces true bug farm concisely, and excludes generated docs and healthy high-velocity files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-optb-'));
    try {
      git(dir, ['init', '-b', 'main']);
      git(dir, ['config', 'user.email', 'dev@example.com']);
      git(dir, ['config', 'user.name', 'Dev']);
      fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });

      for (let i = 0; i < 16; i++) {
        const day = String(1 + i).padStart(2, '0');
        write(dir, 'lib/registry.ts', `export const items = ${i};\n`);
        write(dir, 'docs/context-bill.md', `# Generated bill ${i}\n`);
        commit(dir, `Add registry entry ${i} (#${100 + i})`, `2026-03-${day}T09:00:00`);
      }
      write(dir, 'lib/registry.ts', 'export const items = 99;\n');
      commit(dir, 'Fix registry sort typo (#150)', '2026-03-17T09:00:00');
      write(dir, 'lib/registry.ts', 'export const items = 100;\n');
      commit(dir, 'Fix registry export casing (#151)', '2026-03-22T09:00:00');

      write(dir, 'lib/state.ts', 'export const s = 0;\n');
      commit(dir, 'Add state ledger core (#200)', '2026-03-01T12:00:00');
      write(dir, 'lib/state.ts', 'export const s = 1;\n');
      commit(dir, 'Refactor state ledger helpers (#201)', '2026-03-02T12:00:00');
      fs.mkdirSync(path.join(dir, 'plugins', 'bundle'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
      const derivedTouches = (n: number) => {
        write(dir, 'plugins/bundle/index.js', `// Generated by plugin-build. Do not edit.\nexport const rev = ${n};\n`);
        write(dir, 'scripts/query-audit-baseline.tsv', `file\tcount\nlib/state.ts\t${n}\n`);
      };
      write(dir, 'lib/state.ts', 'export const s = 2;\n');
      derivedTouches(2);
      commit(dir, 'Fix deadlock when start token is stale (#202)', '2026-03-04T12:00:00');
      write(dir, 'lib/state.ts', 'export const s = 3;\n');
      derivedTouches(3);
      commit(dir, 'Stop state ledger from dropping bound manifests (#203)', '2026-03-09T12:00:00');
      write(dir, 'lib/state.ts', 'export const s = 4;\n');
      derivedTouches(4);
      commit(dir, 'Keep state recovery from corrupting snapshot files (#204)', '2026-03-14T12:00:00');
      write(dir, 'lib/state.ts', 'export const s = 5;\n');
      derivedTouches(5);
      commit(dir, 'Prevent race condition in concurrent state abort (#205)', '2026-03-19T12:00:00');
      write(dir, 'lib/state.ts', 'export const s = 6;\n');
      derivedTouches(6);
      commit(dir, 'Fix memory leak during state rollback (#206)', '2026-03-24T12:00:00');

      const out = runMetrics(['--base', 'main', '--since', '2026-03-01T00:00:00'], dir);
      expect(out).not.toMatch(/^FIX_RATIO: 0%/m);
      expect(out).toMatch(/^FIX_RATIO: 28% \(7\/25 all commits; classified=25, unclassifiable=0, merges=0\)$/m);
      expect(out).toMatch(/^FIX_RATIO_CLASSIFIED: 28% \(7\/25 classified non-merge; coverage=100%, 25\/25 non-merge\)$/m);
      expect(out).toMatch(/^DEFECT_CONCENTRATIONS: ok \(/m);
      expect(out).toMatch(/^DEFECT_CONCENTRATION: lib\/state\.ts\|incidents=5\/5raw\|touches=7\|/m);
      expect(out).not.toMatch(/^DEFECT_CONCENTRATION: lib\/registry\.ts/m);
      expect(out).not.toMatch(/^DEFECT_CONCENTRATION: docs\/context-bill\.md/m);
      expect(out).not.toMatch(/^DEFECT_CONCENTRATION: plugins\/bundle\/index\.js/m);
      expect(out).not.toMatch(/^DEFECT_CONCENTRATION: scripts\/query-audit-baseline\.tsv/m);
      const concLines = out.split('\n').filter((l) => /^DEFECT_CONCENTRATIONS?: /.test(l));
      expect(concLines.length).toBeLessThanOrEqual(4);
      expect(out).toMatch(/^RETRO_METRICS_END: ok$/m);

      // Feature-branch checkout + uncommitted working-tree bloat must NOT alter main's DEFECT_CONCENTRATION line.
      const baseStateLine = out.split('\n').find((l) => l.startsWith('DEFECT_CONCENTRATION: lib/state.ts|'))!;
      git(dir, ['checkout', '-q', '-b', 'feature-edit']);
      const bloat = Array.from({ length: 3000 }, (_, i) => `export const b${i} = ${i};`).join('\n') + '\n';
      write(dir, 'lib/state.ts', bloat);
      commit(dir, 'feat: unrelated feature bloat', '2026-03-25T12:00:00');
      fs.writeFileSync(path.join(dir, 'lib/state.ts'), bloat + bloat);
      const featureOut = runMetrics(['--base', 'main', '--since', '2026-03-01T00:00:00'], dir);
      expect(featureOut.split('\n').find((l) => l.startsWith('DEFECT_CONCENTRATION: lib/state.ts|'))).toBe(baseStateLine);
      expect(featureOut).not.toMatch(/^SCANNED_COMMITS:/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reconciles 100% of commits (classified + unclassifiable === COMMITS, merges apart) with dual all/classified FIX_RATIO in normal and fallback modes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-reconcile-'));
    try {
      git(dir, ['init', '-b', 'main']);
      git(dir, ['config', 'user.email', 'dev@example.com']);
      git(dir, ['config', 'user.name', 'Dev']);
      write(dir, 'app.ts', 'export const v = 0;\n');
      commit(dir, 'feat: initial core', '2026-03-10T09:00:00');
      git(dir, ['checkout', '-q', '-b', 'topic']);
      write(dir, 'topic.ts', 'export const t = 1;\n');
      commit(dir, 'Fix topic null check', '2026-03-11T09:00:00');
      git(dir, ['checkout', '-q', 'main']);
      write(dir, 'notes.ts', 'export const n = 1;\n');
      commit(dir, 'wip scratch', '2026-03-11T10:00:00');
      const mergeEnv = { ...hermeticEnv(), GIT_COMMITTER_DATE: '2026-03-12T09:00:00', GIT_AUTHOR_DATE: '2026-03-12T09:00:00' };
      const mr = spawnSync('git', ['merge', '--no-ff', 'topic', '-m', 'Integrate topic branch'], { cwd: dir, stdio: 'pipe', timeout: 10_000, env: mergeEnv });
      if (mr.status !== 0) throw new Error(`merge failed: ${mr.stderr}`);

      // 3 commits: 2 classified (feat + plain-English Fix), 1 unclassifiable (wip); beside them 1 multi-parent merge without "Merge " prefix.
      const out = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00'], dir);
      expect(out).toMatch(/^COMMITS: 3$/m);
      expect(out).toMatch(/^MERGE_COMMITS: 1$/m);
      expect(out).toMatch(/^FIX_RATIO: 33% \(1\/3 all commits; classified=2, unclassifiable=1, merges=1\)$/m);
      expect(out).toMatch(/^FIX_RATIO_CLASSIFIED: 50% \(1\/2 classified non-merge; coverage=67%, 2\/3 non-merge\)$/m);

      // No-bun awk fallback reconciles the exact same 3 commits and 1 merge (conventional feat=1, other=2, merges=1; 0 detected fixes -> unknown).
      const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-fakebun-rec-'));
      fs.writeFileSync(path.join(fakeBin, 'bun'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      try {
        const degraded = execFileSync(SCRIPT, ['--base', 'main', '--since', '2026-03-09T00:00:00'], {
          encoding: 'utf-8', cwd: dir, env: { ...hermeticEnv(), PATH: `${fakeBin}:${process.env.PATH}` }, timeout: 30_000,
        });
        expect(degraded).toMatch(/^COMMITS: 3$/m);
        expect(degraded).toMatch(/^MERGE_COMMITS: 1$/m);
        expect(degraded).toMatch(/^FIX_RATIO: unknown \(0 detected fixes of 3 all commits; classified=1, unclassifiable=2, merges=1\)$/m);
        expect(degraded).toMatch(/^FIX_RATIO_CLASSIFIED: unknown \(0\/1 classified non-merge; coverage=33%, 1\/3 non-merge\)$/m);
      } finally {
        fs.rmSync(fakeBin, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('never reports FIX_RATIO: 0% on unclassifiable opaque commits; reports 0% only on classified non-fix commits', () => {
    const opaqueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-opaque-'));
    const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-clean-'));
    try {
      for (const [d, msgs] of [
        [opaqueDir, ['wip', 'misc', 'changes', 'stuff', 'tweak', 'checkpoint']],
        [cleanDir, ['feat: one', 'Add two', 'Refactor three', 'docs: four', 'chore: five', 'Add six']],
      ] as const) {
        git(d, ['init', '-b', 'main']);
        git(d, ['config', 'user.email', 'dev@example.com']);
        git(d, ['config', 'user.name', 'Dev']);
        msgs.forEach((m, i) => {
          write(d, 'app.ts', `export const x = ${i};\n`);
          commit(d, m, `2026-03-${String(10 + i).padStart(2, '0')}T09:00:00`);
        });
      }

      const opaqueOut = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00'], opaqueDir);
      expect(opaqueOut).toMatch(/^FIX_RATIO: unknown \(0 detected fixes of 6 all commits; classified=0, unclassifiable=6, merges=0\)$/m);
      expect(opaqueOut).toMatch(/^FIX_RATIO_CLASSIFIED: unknown \(0\/0 classified non-merge; coverage=0%, 0\/6 non-merge\)$/m);
      expect(opaqueOut).not.toMatch(/^FIX_RATIO: 0%/m);

      const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-fakebun-opaque-'));
      fs.writeFileSync(path.join(fakeBin, 'bun'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      try {
        const degradedOut = execFileSync(SCRIPT, ['--base', 'main', '--since', '2026-03-09T00:00:00'], {
          encoding: 'utf-8',
          cwd: opaqueDir,
          env: { ...hermeticEnv(), PATH: `${fakeBin}:${process.env.PATH}` },
          timeout: 30_000,
        });
        expect(degradedOut).toMatch(/^FIX_RATIO: unknown \(0 detected fixes of 6 all commits; classified=0, unclassifiable=6, merges=0\)$/m);
        expect(degradedOut).toMatch(/^FIX_RATIO_CLASSIFIED: unknown \(0\/0 classified non-merge; coverage=0%, 0\/6 non-merge\)$/m);
      } finally {
        fs.rmSync(fakeBin, { recursive: true, force: true });
      }

      const cleanOut = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00'], cleanDir);
      expect(cleanOut).toMatch(/^FIX_RATIO: 0% \(0\/6 all commits; classified=6, unclassifiable=0, merges=0\)$/m);
      expect(cleanOut).toMatch(/^FIX_RATIO_CLASSIFIED: 0% \(0\/6 classified non-merge; coverage=100%, 6\/6 non-merge\)$/m);
      expect(cleanOut).toMatch(/^DEFECT_CONCENTRATIONS: ABSTAIN \(low_commit_sample:/m);
    } finally {
      fs.rmSync(opaqueDir, { recursive: true, force: true });
      fs.rmSync(cleanDir, { recursive: true, force: true });
    }
  });

  test('emits DEFECT_CONCENTRATIONS: ABSTAIN (shallow_history) on shallow clones', () => {
    const originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-shallow-src-'));
    const cloneParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-shallow-dst-'));
    try {
      git(originDir, ['init', '-b', 'main']);
      git(originDir, ['config', 'user.email', 'dev@example.com']);
      git(originDir, ['config', 'user.name', 'Dev']);
      for (let i = 0; i < 5; i++) {
        write(originDir, 'core.ts', `export const v = ${i};\n`);
        commit(originDir, `Fix issue ${i}`, `2026-03-${String(10 + i).padStart(2, '0')}T09:00:00`);
      }
      git(cloneParent, ['clone', '-q', '--depth', '2', `file://${originDir}`, 'checkout']);
      const shallowOut = runMetrics(['--base', 'main', '--since', '2026-03-09T00:00:00'], path.join(cloneParent, 'checkout'));
      expect(shallowOut).toMatch(/^DEFECT_CONCENTRATIONS: ABSTAIN \(shallow_history:/m);
      expect(shallowOut).toMatch(/^RETRO_METRICS_END: ok$/m);
    } finally {
      fs.rmSync(originDir, { recursive: true, force: true });
      fs.rmSync(cloneParent, { recursive: true, force: true });
    }
  });

  test('guards custom GIT_DIR/GIT_WORK_TREE without analyzing the wrong working directory', () => {
    const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-gitdir-a-'));
    const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rm-gitdir-b-'));
    try {
      for (const [d, name] of [[repoA, 'a.ts'], [repoB, 'b.ts']] as const) {
        git(d, ['init', '-b', 'main']);
        git(d, ['config', 'user.email', 'dev@example.com']);
        git(d, ['config', 'user.name', 'Dev']);
        write(d, name, 'export const v = 1;\n');
        commit(d, 'feat: initial commit', '2026-03-10T09:00:00');
      }
      const out = execFileSync(SCRIPT, ['--base', 'main', '--since', '2026-03-09T00:00:00'], {
        encoding: 'utf-8',
        cwd: repoA,
        env: { ...hermeticEnv(), GIT_DIR: path.join(repoB, '.git'), GIT_WORK_TREE: repoB },
        timeout: 30_000,
      });
      expect(out).toMatch(/^DEFECT_CONCENTRATIONS: unavailable \(custom GIT_DIR\/GIT_WORK_TREE\)$/m);
      expect(out).toMatch(/^RETRO_METRICS_END: ok$/m);
    } finally {
      fs.rmSync(repoA, { recursive: true, force: true });
      fs.rmSync(repoB, { recursive: true, force: true });
    }
  });
});
