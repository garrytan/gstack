/**
 * /spec: the commands on the page do what the page says, run as they stand with
 * a fake `gh` and a state root of their own. No model, no network.
 */
import { afterAll, beforeAll, describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateSpecWorker } from '../scripts/resolvers/coordinator-contract';
import type { TemplateContext } from '../scripts/resolvers/types';
import { CAPY_LAUNCH_MARKERS } from '../scripts/lib/shard-engine';

const ROOT = path.resolve(import.meta.dir, '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'spec', 'SKILL.md'), 'utf-8');
const SECTION = fs.readFileSync(path.join(ROOT, 'spec', 'sections', 'gate-and-file.md'), 'utf-8');
const SEC_TMPL = fs.readFileSync(path.join(ROOT, 'spec', 'sections', 'gate-and-file.md.tmpl'), 'utf-8');

/** The one bash block that holds `marker`, with the installed path pointing at this checkout. */
function block(marker: string): string {
  const hits = [...`${PAGE}\n${SECTION}`.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]).filter(b => b.includes(marker));
  expect(hits, marker).toHaveLength(1);
  return hits[0].replaceAll('~/.claude/skills/gstack', ROOT);
}

test('every flag people may type is named on the page', () => {
  for (const flag of ['--dedupe', '--no-dedupe', '--no-gate', '--audit', '--execute', '--file-only', '--no-execute', '--plan-file', '--sync-archive']) {
    expect(PAGE, flag).toContain(flag);
  }
});

test('/spec stays outside the default core pack (zero core context overhead)', () => {
  const packs = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'packs', 'skill-packs.json'), 'utf-8'),
  ) as { packs: { core: { skills: string[] } } };
  expect(packs.packs.core.skills).not.toContain('spec');
});

describe.skipIf(process.platform === 'win32')('/spec commands', () => {
  // Built from parts so that this file holds no key.
  const KEY = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
  const MAIL = 'jan.peters@bluewidgetco.com';
  let tmp = '', repo = '', state = '', bin = '', ghLog = '';

  const sh = (script: string, env: Record<string, string> = {}) => {
    const ambient: NodeJS.ProcessEnv = { ...process.env };
    for (const name of [...CAPY_LAUNCH_MARKERS, 'GSTACK_CAPY', 'GH_REPO', 'WORKTREE_PARENT']) delete ambient[name];
    return spawnSync('bash', ['-c', script], {
      cwd: repo, encoding: 'utf-8', timeout: 60_000,
      env: {
        ...ambient, PATH: `${bin}${path.delimiter}${ambient.PATH}`, GH_LOG: ghLog, GSTACK_HOME: state, GSTACK_STATE_ROOT: state,
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...env,
      },
    });
  };
  const git = (...args: string[]) => {
    const r = sh(['git', ...args].map(a => `'${a}'`).join(' '));
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  /** Text files as the page has them made, filled the way an agent does. */
  const draft = (title: string, body: string) => {
    const r = sh(block('mktemp "${_GT:?}/title.XXXXXX"'));
    expect(r.status, r.stderr).toBe(0);
    const file = (key: string) => new RegExp(`^${key}: (\\S+)`, 'm').exec(r.stdout)![1];
    const files = { title: file('TITLE_FILE'), body: file('BODY_FILE'), approach: file('APPROACH_FILE') };
    fs.writeFileSync(files.title, `${title}\n`);
    fs.writeFileSync(files.body, `${body}\n`);
    fs.writeFileSync(files.approach, 'One endpoint, because clients only need totals.\n');
    return files;
  };
  type Draft = ReturnType<typeof draft>;
  const named = (script: string, d: Draft) => script
    .replaceAll('<body-file-name>', path.basename(d.body)).replaceAll('<title-file-name>', path.basename(d.title))
    .replaceAll('<approach-file-name>', path.basename(d.approach));
  const fileIt = (d: Draft, env = {}) => sh(named(block('gstack-post issue-create'), d), env);
  const save = (d: Draft, flags: { SYNC?: string; SCANNED?: string } = {}) => sh(named(block('ARCHIVE_NAME='), d)
    .replace('ISSUE_NUMBER=<issue-number>', 'ISSUE_NUMBER=42').replace('<url>', 'https://github.com/acme/widget/issues/42')
    .replace('SYNC=no; SCANNED=no', `SYNC=${flags.SYNC ?? 'no'}; SCANNED=${flags.SCANNED ?? 'no'}`));
  const created = () => fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf-8') : '';
  const copies = () => (fs.readdirSync(path.join(state, 'projects'), { recursive: true }) as string[]).filter(f => /\/specs\/.+\.md$/.test(f)).sort();

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spec-page-')));
    repo = path.join(tmp, 'repo'); state = path.join(tmp, 'state'); bin = path.join(tmp, 'bin'); ghLog = path.join(tmp, 'gh.log');
    for (const dir of [repo, path.join(state, 'projects'), bin]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env bash
case "$1 $2" in
  "repo view") echo "\${GH_VISIBILITY:-PRIVATE}" ;;
  "issue list") [ -n "\$GH_FAILS" ] && { echo "HTTP 403: rate limit" >&2; exit 1; }; [ -n "\$GH_NONE" ] && exit 0; echo '[{"number":7,"title":"Show totals"}]' | jq -r "\${@: -1}" ;;
  "issue create") printf '%s\\n' "\$*" >> "\$GH_LOG"; cat >> "\$GH_LOG"; echo "https://github.com/acme/widget/issues/42" ;;
esac
`, { mode: 0o755 });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'dev@example.com');
    git('config', 'user.name', 'Dev');
    git('remote', 'add', 'origin', 'https://github.com/acme/widget.git');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'committed\n');
    git('add', 'a.txt');
    git('commit', '-qm', 'first');
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('the search shows open issues, and tells finding none from not being able to look', () => {
    const search = (env = {}) => { const r = sh(block('gh issue list'), env); expect(r.status, r.stderr).toBe(0); return r.stdout; };
    expect(search()).toContain('#7 Show totals');
    expect(search({ GH_NONE: '1' })).toContain('(empty body)');
    const failed = search({ GH_FAILS: '1' });
    expect(failed.trim()).toBe('SEARCH FAILED');
  });

  test('a clean draft is filed once, with its number for /gstack-ship and its reason in the decision log', () => {
    fs.rmSync(ghLog, { force: true });
    const d = draft('Show totals; $(touch pwned)', '## Why\nSupport adds them up by hand.');
    const r = fileIt(d);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Filed: https://github.com/acme/widget/issues/42 (ISSUE_NUMBER: 42)');
    expect(created().match(/issue create/g)).toHaveLength(1);
    expect(created()).toContain('Support adds them up by hand.');
    expect(fs.existsSync(path.join(repo, 'pwned'))).toBe(false);
    expect(fs.existsSync(d.body)).toBe(true);
    const log = (fs.readdirSync(state, { recursive: true }) as string[]).find(f => f.endsWith('decisions.jsonl'))!;
    expect(fs.readFileSync(path.join(state, log), 'utf-8')).toContain('One endpoint, because clients only need totals.');
  });

  test('a key in the title or the text keeps the issue from being filed and from being saved', () => {
    fs.rmSync(ghLog, { force: true });
    const before = copies();
    for (const d of [draft('Rotate the token', `Use ${KEY} for now.`), draft(`Rotate ${KEY}`, 'It is old.')]) {
      const filed = fileIt(d);
      expect(filed.status).toBe(1);
      expect(filed.stderr).toContain('Not filed');
      const saved = save(d);
      expect(saved.status).toBe(3);
      expect(saved.stderr).toContain('Not saved');
      expect(filed.stdout + filed.stderr + saved.stdout + saved.stderr).not.toContain(KEY);
    }
    expect(created()).toBe('');
    expect(copies()).toEqual(before);
  });

  test('every spec gets its own copy, with the issue number at the top and the text files gone', () => {
    const before = copies().length;
    const [a, b] = [draft('Show totals', 'First text.'), draft('Show totals', 'Second text.')];
    const saved = [save(a), save(b)];
    for (const r of saved) expect(r.status, r.stderr).toBe(0);
    expect(copies()).toHaveLength(before + 2);
    const file = /Archived: (\S+)/.exec(saved[0].stdout)![1];
    const text = fs.readFileSync(file, 'utf-8');
    expect(text).toMatch(/^---\nspec_issue_number: 42\nspec_issue_url: https:\/\/github\.com\/acme\/widget\/issues\/42\n/);
    expect(text).toContain('\n# Show totals\n\nFirst text.\n');
    expect(fs.existsSync(a.body) || fs.existsSync(a.title)).toBe(false);
  });

  test('a copy leaves this machine only with --sync-archive, and personal details in it are asked about first', () => {
    const allow = path.join(state, '.brain-allowlist');
    fs.mkdirSync(path.join(state, '.git'), { recursive: true });
    fs.writeFileSync(path.join(state, 'config.yaml'), 'artifacts_sync_mode: artifacts-only\n');
    fs.writeFileSync(allow, 'projects/*/learnings.jsonl\n');
    const queued = () => { const q = path.join(state, '.brain-queue.d'); return fs.existsSync(q) ? fs.readdirSync(q).map(f => fs.readFileSync(path.join(q, f), 'utf-8')).filter(t => t.includes('/specs/')) : []; };

    const local = save(draft('Local copy', `Ask ${MAIL} about it.`));
    expect(local.status, local.stderr).toBe(0);
    expect(fs.readFileSync(allow, 'utf-8')).toBe('projects/*/learnings.jsonl\n');
    expect(queued()).toEqual([]);

    const d = draft('Shared copy', `Ask ${MAIL} about it.`);
    expect(save(d, { SYNC: 'yes' }).status).toBe(2);
    expect(queued()).toEqual([]);
    const shared = save(d, { SYNC: 'yes', SCANNED: 'yes' });
    expect(shared.status, shared.stderr).toBe(0);
    const line = fs.readFileSync(allow, 'utf-8').trim().split('\n').at(-1)!;
    expect(line).toMatch(/^projects\/[^/]+\/specs\/[^/]+-shared-copy\.md$/);
    expect(queued()).toHaveLength(1);
    expect(queued()[0]).toContain(line);

    fs.rmSync(allow);
    const unset = save(draft('Not set up', 'Plain text.'), { SYNC: 'yes' });
    expect(unset.status, unset.stderr).toBe(0);
    expect(unset.stdout).toContain("Not synced: artifact sync isn't set up");
  });

  test('the agent gets its own folder at the last commit, and without one nothing starts', () => {
    fs.writeFileSync(path.join(repo, 'a.txt'), 'not committed\n');
    const script = block('git worktree add').replace('<slug-title>', 'show-totals');
    const made = [sh(script), sh(script)];
    const paths = made.map(r => { expect(r.status, r.stderr).toBe(0); return /^SPAWN_PATH=(\S+) SPAWN_BRANCH=spec\/show-totals-\d+$/m.exec(r.stdout)![1]; });
    expect(new Set(paths).size).toBe(2);
    for (const p of paths) expect(fs.readFileSync(path.join(p, 'a.txt'), 'utf-8')).toBe('committed\n');

    fs.writeFileSync(path.join(tmp, 'blocked'), '');
    expect(sh(script, { WORKTREE_PARENT: path.join(tmp, 'blocked', 'x') }).status).toBe(1);

    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho STARTED\n', { mode: 0o755 });
    fs.writeFileSync(path.join(tmp, 'spec.md'), 'text\n');
    const start = block('claude -p').replace('<archive-path>', path.join(tmp, 'spec.md')).replace('<spawn-branch>', 'spec/x').replace('ISSUE_NUMBER=<issue-number>', 'ISSUE_NUMBER=42');
    for (const where of [path.join(tmp, 'nowhere'), tmp, path.join(repo, '.gstack')]) {
      const r = sh(`${start.replace('<spawn-path>', where)}\nwait`);
      expect(r.status, where).toBe(1);
      expect(r.stdout, where).not.toContain('STARTED');
    }
    const ok = sh(`${start.replace('<spawn-path>', paths[0])}\nwait`);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain('STARTED');
  });
});

describe.skipIf(process.platform === 'win32')('/spec --execute worker settings', () => {
  const spawnWorker = (host: 'claude' | 'codex') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-worker-'));
    try {
      fs.writeFileSync(path.join(dir, 'spec.md'), '# the spec\n');
      fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\n{ echo "ARGS: $*"; cat; } > "$0.out"\n', { mode: 0o755 });
      const start = SEC_TMPL.indexOf('CONTRACT=$(');
      const lines = SEC_TMPL.slice(start, SEC_TMPL.indexOf('```', start))
        .replace(/\{\{SPEC_WORKER:(\w+)\}\}/g, (_, part) => generateSpecWorker({ host } as TemplateContext, [part]))
        .replaceAll('~/.claude/skills/gstack', ROOT);
      const run = spawnSync('bash', ['-c', `${lines}\nwait`], {
        encoding: 'utf-8', timeout: 30_000,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ARCHIVE_PATH: path.join(dir, 'spec.md'), SPAWN_PATH: dir },
      });
      expect(run.status, run.stderr).toBe(0);
      return run.stdout + fs.readFileSync(path.join(dir, 'claude.out'), 'utf-8');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  test('started from Claude Code, the worker runs as before', () => {
    const out = spawnWorker('claude');
    expect(out).toContain('ARGS: -p\n# the spec\n\n\n## Coordinator contract');
    expect(out).not.toContain('settings');
  });

  test('started from another tool, the worker loads only the user settings and is told what that leaves out', () => {
    const out = spawnWorker('codex');
    expect(out).toContain('ARGS: -p --setting-sources user\n# the spec\n\n\n## Coordinator contract');
    expect(out).toContain('read CLAUDE.md and AGENTS.md in this folder');
    expect(out).toContain('Do not say or suggest that the work is done');
    expect(out).toContain('~/.claude/settings.json');
  });
});
