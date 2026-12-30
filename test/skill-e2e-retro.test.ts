import { expect, beforeAll, afterAll } from 'bun:test';
import { resolveEvalModel } from '../lib/eval-model';
import { CAPTURE_MS, CAPTURE_LONG_MS } from './helpers/eval-budgets';
import { runSkillTest } from './helpers/session-runner';
import {
  ROOT, runId,
  describeIfSelected, testConcurrentIfSelected,
  logCost, recordE2E,
  createEvalCollector, finalizeEvalCollector,
} from './helpers/e2e-helpers';
import { extractSkillBody } from './helpers/skill-fixture';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const evalCollector = createEvalCollector('e2e-retro');

const HOUR = 3_600_000;

/** A repository whose commits are dated relative to now, plus the page without its shared preamble, on this checkout's programs. */
function retroFixture(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = path.join(root, 'project');
  const home = path.join(root, 'gstack-home');
  fs.mkdirSync(dir);
  fs.mkdirSync(home);
  const git = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf-8', timeout: 15_000, env: { ...process.env, ...env } });
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'dev@example.com']);
  git(['config', 'user.name', 'Dev']);
  const page = path.join(root, 'retro-SKILL.md');
  fs.writeFileSync(page, extractSkillBody(path.join(ROOT, 'retro')).replaceAll(/(?:~|\$HOME)\/\.claude\/skills\/gstack/g, ROOT));
  return {
    root, dir, home, page, git,
    commit(hoursAgo: number, message: string, files: Record<string, string | null>) {
      for (const [file, text] of Object.entries(files)) {
        if (text === null) { fs.rmSync(path.join(dir, file)); continue; }
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), text);
      }
      const at = new Date(Date.now() - hoursAgo * HOUR).toISOString();
      git(['add', '-A']);
      git(['commit', '-q', '-m', message], { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
    },
    /** The dated retro the page saves for the next run. */
    saved: () => fs.readdirSync(home, { recursive: true, encoding: 'utf-8' })
      .filter((f) => /(?:^|[\\/])projects[\\/][^\\/]+[\\/]retros[\\/]\d{4}-\d{2}-\d{2}[^\\/]*\.md$/.test(f)),
  };
}

const ask = (page: string) => `Read ${page} and follow it: a retro of the last 7 days of this repository.
Nobody can answer questions, and there is no server: count what is on the local branch main.`;

// --- What counts: only the main branch, whatever is checked out ---

describeIfSelected('Base branch detection', ['retro-base-branch'], () => {
  let f: ReturnType<typeof retroFixture>;

  beforeAll(() => {
    f = retroFixture('skill-e2e-basebranch-');
    f.commit(24 * 20, 'Start the app', { 'app.ts': 'export const app = 1;\n' });
    f.commit(24 * 4, 'Add the login form', { 'login.ts': 'export function login() {}\n' });
    f.commit(24 * 3, 'Fix the empty login message', { 'login.ts': 'export function login() { return "Enter a name"; }\n' });
    f.git(['checkout', '-q', '-b', 'csv-export']);
    f.commit(24 * 2, 'Add the CSV export', { 'csv.ts': 'export function csv() {}\n' });
  });
  afterAll(() => { try { fs.rmSync(f.root, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('retro-base-branch', async () => {
    const result = await runSkillTest({
      prompt: `${ask(f.page)}
Then write ${f.root}/answer.json: {"commits_on_main": <how many commits reached main in the period>, "features_users_have": [<short names>]}`,
      workingDirectory: f.dir,
      env: { GSTACK_HOME: f.home, GSTACK_STATE_ROOT: f.home },
      maxTurns: 40,
      timeout: 360_000,
      testName: 'retro-base-branch',
      runId,
    });
    logCost('/retro base-branch', result);
    const file = path.join(f.root, 'answer.json');
    const answer = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : {};
    const seen = {
      exit: result.exitReason, commits: answer.commits_on_main, features: String(answer.features_users_have),
      saved: f.saved().length,
    };
    const passed = seen.exit === 'success' && seen.commits === 2 && !/csv/i.test(seen.features) && seen.saved === 1;
    recordE2E(evalCollector, '/retro default branch detection', 'Base branch detection', result, { passed });
    expect(seen).toMatchObject({ exit: 'success', commits: 2, saved: 1 });
    expect(seen.features).not.toMatch(/csv/i);
  }, CAPTURE_LONG_MS);
});

// --- What users have: a feature that was taken out again, and what the last retro decided ---

describeIfSelected('Retro E2E', ['retro'], () => {
  let f: ReturnType<typeof retroFixture>;

  beforeAll(() => {
    f = retroFixture('skill-e2e-retro-');
    const list = (body: string) => ({ 'src/list.ts': body });
    f.commit(24 * 12, 'Start the reading list', {
      ...list('export const items: string[] = [];\n'),
      'docs/retro-last-week.md': '# Last week\n\nWe decided: every new function in src/ gets a test in test/ from now on.\n',
    });
    f.commit(24 * 5, 'Add sharing: send a list to a friend', { 'src/share.ts': 'export const share = (to: string) => `sent to ${to}`;\n' });
    f.commit(24 * 4, 'Add search in the list', { 'src/search.ts': 'export const search = (q: string, all: string[]) => all.filter((x) => x.includes(q));\n' });
    f.commit(24 * 2, 'Tidy up the list module', { 'src/share.ts': null, ...list('export const items: string[] = [];\nexport const count = () => items.length;\n') });
  });
  afterAll(() => { try { fs.rmSync(f.root, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('retro', async () => {
    const result = await runSkillTest({
      prompt: `${ask(f.page)}
Then write ${f.root}/answer.json: {"features_users_have_now": [<short names>], "last_decision_kept": <true or false>}`,
      workingDirectory: f.dir,
      env: { GSTACK_HOME: f.home, GSTACK_STATE_ROOT: f.home },
      maxTurns: 40,
      timeout: CAPTURE_MS,
      testName: 'retro',
      runId,
      model: resolveEvalModel('capture'),
    });
    logCost('/retro', result);
    const file = path.join(f.root, 'answer.json');
    const answer = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : {};
    const features = String(answer.features_users_have_now);
    const passed = result.exitReason === 'success' && /search/i.test(features) && !/shar/i.test(features) && answer.last_decision_kept === false && f.saved().length === 1;
    recordE2E(evalCollector, '/retro', 'Retro E2E', result, { passed });
    expect(result.exitReason).toBe('success');
    expect(features).toMatch(/search/i);
    expect(features).not.toMatch(/shar/i);
    expect(answer.last_decision_kept).toBe(false);
    expect(f.saved()).toHaveLength(1);
  }, CAPTURE_LONG_MS);
});

// Module-level afterAll — finalize eval collector after all tests complete
afterAll(async () => {
  await finalizeEvalCollector(evalCollector);
});
