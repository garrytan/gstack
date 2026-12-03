import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runBashScript } from './helpers/bash-script';
import { between, expectTokens } from './helpers/prompt-structure';

// Value: protects=each /landing-report run writes its queue JSON to its own private temp dir;
//   fails_when=Step 3 goes back to fixed shared /tmp paths, so concurrent runs in sibling
//   worktrees read each other's queue (or files another user planted);
//   why_new=no test ran the Step 3 block; seam=none;
//   no_claim=a fake gstack-next-version stands in for the real queue query
const SKILL = fs.readFileSync(path.resolve(import.meta.dir, '../landing-report/SKILL.md'), 'utf8');
const step3 = between(SKILL, '## Step 3:', '## Step 4:');
const block = step3.match(/```bash\n([\s\S]*?)\n```/)?.[1] ?? '';
const LEVELS = ['micro', 'patch', 'minor', 'major'];

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-landing-test-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const home = path.join(root, 'home');
const tmpdir = path.join(root, 'tmp');
const bin = path.join(home, '.claude/skills/gstack/bin');
fs.mkdirSync(bin, { recursive: true });
fs.mkdirSync(tmpdir);
fs.writeFileSync(
  path.join(bin, 'gstack-next-version'),
  "const bump = process.argv[process.argv.indexOf('--bump') + 1];\n" +
    'console.log(JSON.stringify({ marker: process.env.RUN_MARKER, bump }));\n',
  { mode: 0o755 },
);

function run(marker: string): string {
  const env = { ...process.env, HOME: home, TMPDIR: tmpdir, RUN_MARKER: marker, BASE_BRANCH: 'main', BASE_VERSION: '1.0.0.0' };
  const r = runBashScript(block, { env, cwd: root, timeout: 60_000 });
  expect(r.status, r.stderr).toBe(0);
  const dir = r.stdout.match(/^LANDING_DIR: (.+)$/m)?.[1]?.trim();
  expect(dir, `no LANDING_DIR line in: ${r.stdout}`).toBeTruthy();
  return dir!;
}

describe('landing-report Step 3 temp files', () => {
  test('each run writes its four JSON files to its own private dir under TMPDIR', () => {
    // Git Bash prints MSYS paths (/tmp/..., /c/...), so locate each dir by name inside TMPDIR.
    const dirs = ['run-a', 'run-b'].map(marker => ({ marker, name: path.basename(run(marker)) }));
    expect(dirs[0].name).not.toBe(dirs[1].name);
    for (const { marker, name } of dirs) {
      const dir = path.join(tmpdir, name);
      expect(fs.statSync(dir).isDirectory()).toBe(true);
      if (process.platform !== 'win32') expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      for (const level of LEVELS) {
        const json = JSON.parse(fs.readFileSync(path.join(dir, `${level}.json`), 'utf8'));
        expect(json).toEqual({ marker, bump: level });
      }
    }
  });

  test('Step 4 reads the files from the LANDING_DIR Step 3 printed', () => {
    expectTokens(between(SKILL, '## Step 4:', '\n## '), ['LANDING_DIR'], 'landing-report Step 4');
  });
});
