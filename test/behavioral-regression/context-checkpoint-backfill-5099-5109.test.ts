import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveRegressionRoot } from './root';

const ROOT = resolveRegressionRoot();
const HELPER = path.join(ROOT, 'bin', 'gstack-context-checkpoint');
const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function makeEnv(name: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ckpt-reg-${name}-`)));
  tmpDirs.push(root);
  const state = path.join(root, 'state');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    GSTACK_STATE_ROOT: state,
    GSTACK_HOME: state,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  delete env.GSTACK_STATE_DIR;
  delete env.CLAUDE_PROJECT_DIR;
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', `https://github.com/acme/${name}.git`);
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1;\n');
  git('add', 'app.ts');
  git('commit', '-q', '-m', 'init');

  const run = (args: string[], opts: { input?: string; extraEnv?: Record<string, string> } = {}) =>
    spawnSync('bash', [HELPER, ...args], {
      cwd: repo,
      env: { ...env, ...opts.extraEnv },
      input: opts.input,
      encoding: 'utf8',
      timeout: 30_000,
    });
  return { root, repo, state, env, git, run };
}

describe('Behavioral regression contract: context checkpoint decision preservation and restore backfill (#5099 -> #5109)', () => {
  test('non-code Q&A placeholders carry forward prior decisions/reversals/promises without keeping placeholder text, while substantive lines stay verbatim', () => {
    const ctx = makeEnv('qa-stubs');
    const s1 = ctx.run(['save'], {
      input: [
        '## Working on: Schema work',
        '',
        '### Active Decisions',
        '- Wrap output at adapter layer.',
        '',
        '### Reversals / Do-Not-Repeat',
        '- ~~Mutate caller AST directly~~ -> Wrap adapter output',
        '',
        '### Open Promises / Next Step',
        '1. Open. Add malformed payload tests',
        '',
      ].join('\n'),
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261201-090000' },
    });
    expect(s1.status, s1.stderr).toBe(0);

    fs.writeFileSync(path.join(ctx.repo, 'app.ts'), 'export const v = 2;\n');
    const s2 = ctx.run(['save'], {
      input: [
        '## Working on: Rollout Q&A',
        '',
        '### Active Decisions',
        '- No code changes (Q&A only).',
        '',
        '### Reversals / Do-Not-Repeat',
        '- None.',
        '',
        '### Open Promises / Next Step',
        '- None.',
        '',
      ].join('\n'),
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261202-090000' },
    });
    expect(s2.status, s2.stderr).toBe(0);
    const s2File = s2.stdout.match(/^FILE=(.+)$/m)![1]!;
    const s2Body = fs.readFileSync(s2File, 'utf8');
    expect(s2Body).toContain('Wrap output at adapter layer.');
    expect(s2Body).toContain('~~Mutate caller AST directly~~ -> Wrap adapter output');
    expect(s2Body).toContain('Add malformed payload tests');
    expect(s2Body).not.toContain('No code changes (Q&A only).');
    ctx.git('checkout', '--', 'app.ts');

    const s3 = ctx.run(['save'], {
      input: [
        '## Working on: Legacy freeze',
        '',
        '### Active Decisions',
        '- No code changes allowed in legacy/ module.',
        '',
        '### Reversals / Do-Not-Repeat',
        '- None.',
        '',
      ].join('\n'),
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261203-090000' },
    });
    expect(s3.status, s3.stderr).toBe(0);
    const s3File = s3.stdout.match(/^FILE=(.+)$/m)![1]!;
    expect(fs.readFileSync(s3File, 'utf8')).toContain('No code changes allowed in legacy/ module.');
  }, 30_000);

  test('--replace isolates older pre-replace history while seeding its own decisions/reversals/promises for later stub saves', () => {
    const ctx = makeEnv('replace-seed');
    expect(
      ctx.run(['save'], {
        input:
          '## Working on: Old\n\n### Active Decisions\n- OLD_PRE_REPLACE_DECISION\n\n### Open Promises / Next Step\n1. Open. OLD_PRE_REPLACE_PROMISE\n',
        extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261201-090000' },
      }).status,
    ).toBe(0);

    const rep = ctx.run(['save', '--replace'], {
      input:
        '## Working on: Fresh\n\n### Active Decisions\n- FRESH_REPLACE_DECISION\n\n### Reversals / Do-Not-Repeat\n- ~~OLD_WAY~~ -> NEW_WAY\n\n### Open Promises / Next Step\n1. Open. FRESH_REPLACE_PROMISE\n',
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261202-090000' },
    });
    expect(rep.status, rep.stderr).toBe(0);

    const stub = ctx.run(['save'], {
      input:
        '## Working on: Follow-up Q&A\n\n### Active Decisions\n- None.\n\n### Reversals / Do-Not-Repeat\n- None.\n\n### Open Promises / Next Step\n- None.\n',
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261203-090000' },
    });
    expect(stub.status, stub.stderr).toBe(0);
    const stubBody = fs.readFileSync(stub.stdout.match(/^FILE=(.+)$/m)![1]!, 'utf8');
    expect(stubBody).toContain('FRESH_REPLACE_DECISION');
    expect(stubBody).toContain('~~OLD_WAY~~ -> NEW_WAY');
    expect(stubBody).toContain('FRESH_REPLACE_PROMISE');
    expect(stubBody).not.toContain('OLD_PRE_REPLACE_DECISION');
    expect(stubBody).not.toContain('OLD_PRE_REPLACE_PROMISE');
  }, 30_000);

  test('re-reversing a decision prunes the contradicted opposite reversal while keeping unrelated reversals', () => {
    const ctx = makeEnv('rereverse');
    expect(
      ctx.run(['save'], {
        input:
          '## Working on: Transport\n\n### Active Decisions\n- Use polling for status updates.\n\n### Reversals / Do-Not-Repeat\n- ~~Long-lived TCP socket~~ -> HTTP endpoint\n',
        extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261201-090000' },
      }).status,
    ).toBe(0);
    expect(
      ctx.run(['save'], {
        input:
          '## Working on: Switch to SSE\n\n### Active Decisions\n- Use SSE for status updates.\n\n### Reversals / Do-Not-Repeat\n- ~~Use polling for status updates~~ -> Use SSE\n',
        extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261202-090000' },
      }).status,
    ).toBe(0);
    const revBack = ctx.run(['save'], {
      input:
        '## Working on: Revert to polling\n\n### Active Decisions\n- Use polling for status updates.\n\n### Reversals / Do-Not-Repeat\n- ~~Use SSE~~ -> Use polling (corporate proxy buffers SSE)\n',
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261203-090000' },
    });
    expect(revBack.status, revBack.stderr).toBe(0);
    const body = fs.readFileSync(revBack.stdout.match(/^FILE=(.+)$/m)![1]!, 'utf8');
    expect(body).toContain('- Use polling for status updates.');
    expect(body).not.toContain('- Use SSE for status updates.');
    expect(body).toContain('~~Use SSE~~ -> Use polling (corporate proxy buffers SSE)');
    expect(body).not.toContain('~~Use polling for status updates~~ -> Use SSE');
    expect(body).toContain('~~Long-lived TCP socket~~ -> HTTP endpoint');
  }, 30_000);

  test('dirty-checkout explicit Open Promises: None is respected on save and immediate restore, and same-second --clear wins restore', () => {
    const ctx = makeEnv('dirty-and-seq');
    expect(
      ctx.run(['save'], {
        input:
          '## Working on: Auth\n\n### Active Decisions\n- Keep auth strict.\n\n### Open Promises / Next Step\n1. Open. Implement auth middleware in app.ts\n',
        extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261201-090000' },
      }).status,
    ).toBe(0);

    fs.writeFileSync(path.join(ctx.repo, 'app.ts'), 'export const v = 9;\n');
    const dirtySave = ctx.run(['save'], {
      input:
        '## Working on: Auth done\n\n### Active Decisions\n- Keep auth strict.\n\n### Open Promises / Next Step\n- None.\n',
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261202-090000' },
    });
    expect(dirtySave.status, dirtySave.stderr).toBe(0);
    const dirtyFile = dirtySave.stdout.match(/^FILE=(.+)$/m)![1]!;
    expect(fs.readFileSync(dirtyFile, 'utf8')).not.toContain('Implement auth middleware in app.ts');
    const restored = ctx.run(['restore']);
    expect(restored.status, restored.stderr).toBe(0);
    expect(restored.stdout).toContain(`SELECTED_FILE: ${dirtyFile}`);
    expect(restored.stdout).not.toContain('Implement auth middleware in app.ts');
    ctx.git('checkout', '--', 'app.ts');

    const zOld = ctx.run(['save', '--title', 'z-old'], {
      input: '## Working on: z-old\n\n### Active Decisions\n- STALE_Z_OLD_DECISION\n',
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261205-120000' },
    });
    expect(zOld.status, zOld.stderr).toBe(0);
    const aReset = ctx.run(['save', '--clear', '--title', 'a-reset'], {
      input: '## Working on: a-reset\n\n### Active Decisions\n- FRESH_A_RESET_DECISION\n',
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261205-120000' },
    });
    expect(aReset.status, aReset.stderr).toBe(0);
    const aResetFile = aReset.stdout.match(/^FILE=(.+)$/m)![1]!;
    const immRestore = ctx.run(['restore']);
    expect(immRestore.status, immRestore.stderr).toBe(0);
    expect(immRestore.stdout).toContain(`SELECTED_FILE: ${aResetFile}`);
    expect(immRestore.stdout).not.toContain('STALE_Z_OLD_DECISION');
  }, 30_000);

  test('multi-hop restore backfill accumulates intermediate reversals so older reversed decisions do not resurrect', () => {
    const ctx = makeEnv('multihop');
    const s1 = ctx.run(['save'], {
      input:
        '## Working on: Import\n\n### Active Decisions\n- Run the nightly CSV import.\n\n### Open Promises / Next Step\n1. Open. Execute nightly CSV import\n',
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261201-090000' },
    });
    expect(s1.status, s1.stderr).toBe(0);
    const s1File = s1.stdout.match(/^FILE=(.+)$/m)![1]!;
    const ckptDir = path.dirname(s1File);
    const head = ctx.git('rev-parse', 'HEAD');

    const s2 = ctx.run(['save'], {
      input:
        '## Working on: Cancel import\n\n### Active Decisions\n- Canceled nightly CSV import outright.\n\n### Reversals / Do-Not-Repeat\n- ~~Run the nightly CSV import~~ -> Canceled nightly CSV import outright\n\n### Open Promises / Next Step\n- None.\n',
      extraEnv: { GSTACK_CHECKPOINT_TIMESTAMP: '20261202-090000' },
    });
    expect(s2.status, s2.stderr).toBe(0);

    const s3Stub = path.join(ckptDir, '20261203-090000-sparse.md');
    fs.writeFileSync(
      s3Stub,
      [
        '---',
        'status: in-progress',
        'branch: main',
        `head: ${head}`,
        `project_root: ${ctx.repo}`,
        fs.readFileSync(s1File, 'utf8').match(/^remote:.+$/m)![0]!,
        '---',
        '## Working on: Quick note',
        '',
      ].join('\n'),
    );
    const restored = ctx.run(['restore']);
    expect(restored.status, restored.stderr).toBe(0);
    expect(restored.stdout).toContain(`SELECTED_FILE: ${s3Stub}`);
    expect(restored.stdout).toContain('Canceled nightly CSV import outright.');
    expect(restored.stdout).not.toContain('Run the nightly CSV import.');
    expect(restored.stdout).not.toContain('Execute nightly CSV import');
  }, 30_000);
});
