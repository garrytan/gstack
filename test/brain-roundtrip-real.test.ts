/**
 * bin/gstack-brain-roundtrip against a real gbrain, on the setup the Save
 * Results block runs in today: local PGLite brain without embeddings, the
 * repo registered as a federated code source and pinned by `.gbrain-source`,
 * the gstack memory source registered, and the page saved with the block's
 * own command (`gbrain put "<slug>" < "<page-file>"`) from the repo root.
 *
 * Today that page lands in the code source, so the round trip must report
 * wrong_source. This pins the real, current failure. --repair must then copy
 * it into the memory source, keep the original, and measure found.
 *
 * Value: protects=the round trip reports where a real gbrain put the page,
 * not where gstack hoped it went; fails_when=the bin reads its own write back
 * and claims success, or gbrain output parsing drifts; why_new=every other
 * test uses an injected exec; seam=none
 *
 * Skips when `gbrain` is not on PATH. Everything lives in a temp HOME and
 * GBRAIN_HOME; proxies point at a closed port; no embedding or model key is
 * passed, so no call leaves the machine.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..');
const BIN = join(ROOT, 'bin', 'gstack-brain-roundtrip');
const GBRAIN = Bun.which('gbrain');

const CODE = 'gstack-code-acme-app';
const MEM = 'gstack-artifacts-e2euser';
const SLUG = 'ceo-plans/roundtrip-real-billing-retries';
const STEP_MS = 180_000;

let sb = '';
let home = '';
let repo = '';
let env: NodeJS.ProcessEnv = {};

function sandboxEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(out)) {
    if (/(_API_KEY|_TOKEN)$/.test(key) || /^(DATABASE_URL|GBRAIN_DATABASE_URL|GBRAIN_SOURCE|GSTACK_BRAIN_SOURCE_ID|GSTACK_BRAIN_WORKTREE|GSTACK_RESPECT_ENV_DATABASE_URL)$/.test(key)) {
      delete out[key];
    }
  }
  const tmp = join(sb, 'tmp');
  return {
    ...out,
    HOME: home, USERPROFILE: home, GBRAIN_HOME: home,
    GSTACK_HOME: join(home, '.gstack'), GSTACK_STATE_ROOT: join(home, '.gstack'),
    TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9',
    http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', all_proxy: 'http://127.0.0.1:9',
    NO_PROXY: '', no_proxy: '', GBRAIN_TELEMETRY: 'off', GIT_TERMINAL_PROMPT: '0',
  };
}

function run(cmd: string, args: string[], cwd: string, input?: string) {
  const r = spawnSync(cmd, args, { cwd, env, input, encoding: 'utf-8', timeout: STEP_MS, shell: false });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}: ${r.stderr || r.error?.message}`);
  return r.stdout;
}

describe.skipIf(!GBRAIN)('gstack-brain-roundtrip with a real gbrain', () => {
  beforeAll(() => {
    sb = realpathSync(mkdtempSync(join(tmpdir(), 'brain-roundtrip-real-')));
    home = join(sb, 'home');
    repo = join(sb, 'acme-app');
    for (const dir of [home, join(home, '.gstack-brain-worktree'), repo, join(sb, 'tmp')]) mkdirSync(dir, { recursive: true });
    env = sandboxEnv();

    run(GBRAIN!, ['init', '--pglite', '--json', '--no-embedding'], sb);
    writeFileSync(join(repo, 'README.md'), '# acme-app\n');
    run('git', ['init', '-q'], repo);
    run('git', ['add', 'README.md'], repo);
    run('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '-q', '-m', 'init'], repo);
    run(GBRAIN!, ['sources', 'add', CODE, '--path', repo, '--federated'], sb);
    run(GBRAIN!, ['sources', 'add', MEM, '--path', join(home, '.gstack-brain-worktree'), '--federated'], sb);
    writeFileSync(join(repo, '.gbrain-source'), `${CODE}\n`);

    // The Save Results block: page file, then `gbrain put "<slug>" < "<page-file>"` from the repo root.
    const page = `---\ntitle: "CEO Plan: billing retries"\ntags: [ceo-plan, billing-retries]\n---\n\n# CEO Plan: billing retries\n\nRetries move to a durable queue.\n`;
    run(GBRAIN!, ['put', SLUG], repo, page);
  }, 600_000);

  afterAll(() => {
    if (sb) rmSync(sb, { recursive: true, force: true });
  });

  test('a put from the pinned repo root is reported as wrong_source', () => {
    const r = spawnSync(process.execPath, [BIN, '--slug', SLUG, '--json'], { cwd: repo, env, encoding: 'utf-8', timeout: STEP_MS });
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual({
      class: 'wrong_source',
      slug: SLUG,
      memorySource: MEM,
      foundIn: [CODE],
      repair: `Save it to the memory source: gbrain put "${SLUG}" --source ${MEM} < "<page-file>"`,
    });
    expect(r.status).toBe(1);
    // The check itself wrote nothing: the pin is untouched.
    expect(readFileSync(join(repo, '.gbrain-source'), 'utf-8')).toBe(`${CODE}\n`);
  }, STEP_MS);

  test('--repair copies it into the memory source, keeps the original, and logs the fix', () => {
    const r = spawnSync(process.execPath, [BIN, '--slug', SLUG, '--repair', '--json'], { cwd: repo, env, encoding: 'utf-8', timeout: STEP_MS });
    expect(r.stderr).toBe('');
    const out = JSON.parse(r.stdout);
    expect(out.before.class).toBe('wrong_source');
    expect(out.repair).toEqual({ action: 'copied', from: CODE, to: MEM, reason: `copied ${SLUG} from ${CODE} to ${MEM}` });
    expect(out.after.class).toBe('found');
    expect(out.after.foundIn.sort()).toEqual([CODE, MEM].sort());
    expect(r.status).toBe(0);

    // The copy is the same page; the original is still there; the pin is untouched.
    expect(run(GBRAIN!, ['get', SLUG, '--source', MEM], sb)).toContain('Retries move to a durable queue.');
    expect(run(GBRAIN!, ['get', SLUG, '--source', CODE], sb)).toContain('Retries move to a durable queue.');
    expect(readFileSync(join(repo, '.gbrain-source'), 'utf-8')).toBe(`${CODE}\n`);

    // Both checks are in the health log, and a recheck has nothing left to do.
    const log = readFileSync(join(home, '.gstack', 'brain-health.jsonl'), 'utf-8').trim().split('\n').map(l => JSON.parse(l));
    expect(log.map(e => [e.before, e.action, e.after])).toEqual([['wrong_source', 'none', 'wrong_source'], ['wrong_source', 'copied', 'found']]);
    const again = spawnSync(process.execPath, [BIN, '--recheck'], { cwd: sb, env, encoding: 'utf-8', timeout: STEP_MS });
    expect(again.stdout).toBe('recheck: no failing pages in the brain health log\n');
    expect(again.status).toBe(0);
  }, STEP_MS * 2);
});
