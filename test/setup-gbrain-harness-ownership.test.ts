/**
 * HARN-204: /setup-gbrain and /sync-gbrain against gbrain 0.60.
 *
 * 1. `gbrain embed --stale` without `--yes` stops at confirmation_required in
 *    an unattended run and embeds nothing, so every explicit backfill the
 *    skills run carries `--yes`.
 * 2. Codex reads AGENTS.md and its own MCP config, not CLAUDE.md or
 *    ~/.claude.json: setup registers gbrain for Codex and both skills persist
 *    their blocks to AGENTS.md too.
 * 3. An entry written by `claude mcp add` is not gbrain's, so a later
 *    `gbrain setup claude-code --capture` refused it (setup_owner_conflict,
 *    unowned_entry). Setup now lets `gbrain setup <harness> --no-hooks` write
 *    the entry and replaces an old unowned one once.
 *
 * The fences run under bash with stub uname, gbrain, claude and codex on PATH
 * and a temp HOME. The stub gbrain answers like gbrain 0.60.787.0 did in a
 * live run: exit 1 with setup_owner_conflict JSON for an unowned entry.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');
const SETUP = read('setup-gbrain/SKILL.md');
const PERSIST = read('setup-gbrain/sections/claude-md-persist.md');
const LOCAL_MCP = fs.existsSync(path.join(ROOT, 'setup-gbrain/sections/local-mcp.md')) ? read('setup-gbrain/sections/local-mcp.md') : '';
const SYNC = read('sync-gbrain/SKILL.md');

function fenceAfter(doc: string, marker: string): string {
  const at = doc.indexOf(marker);
  expect(at).toBeGreaterThan(-1);
  const start = doc.indexOf('```bash\n', at) + '```bash\n'.length;
  return doc.slice(start, doc.indexOf('\n```', start));
}

const HELP = 'gbrain setup <harness>\n\nUsage: gbrain setup claude-code [flags]\n       gbrain setup codex [flags]\n\nFlags:\n  --no-hooks           Register MCP only\n';
const UNOWNED = '{"error":{"code":"setup_owner_conflict","reason":"unowned_entry"}}';
const LIVE = '{"error":{"code":"setup_owner_conflict","reason":"live_serve","user_message":"quit the session"}}';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-gbrain-own-'));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

interface Case { help?: string; first?: string; second?: string; agents?: string[]; env?: Record<string, string> }

function run(fence: string, c: Case) {
  const dir = fs.mkdtempSync(path.join(base, 'case-'));
  const home = path.join(dir, 'home');
  const stubs = path.join(dir, 'stubs');
  const log = path.join(dir, 'calls');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(stubs, { recursive: true });
  fs.writeFileSync(log, '');
  const stub = (name: string, body: string) => fs.writeFileSync(path.join(stubs, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  stub('uname', 'echo Linux');
  fs.writeFileSync(path.join(dir, 'help'), c.help ?? HELP);
  fs.writeFileSync(path.join(dir, 'first'), c.first ?? '');
  fs.writeFileSync(path.join(dir, 'second'), c.second ?? '');
  for (const tool of ['cat', 'grep']) fs.symlinkSync(Bun.which(tool)!, path.join(stubs, tool));
  stub('gbrain', [
    `if [ "$1 $2" = "setup --help" ]; then cat "${dir}/help"; [ -s "${dir}/help" ]; exit; fi`,
    `echo "gbrain $*" >> "${log}"`,
    `for f in first second; do if [ -s "${dir}/$f" ]; then cat "${dir}/$f"; : > "${dir}/$f"; exit 1; fi; done`,
    `echo '{"ok":true}'`,
  ].join('\n'));
  for (const agent of c.agents ?? ['claude', 'codex']) {
    stub(agent, `echo "${agent} $*" >> "${log}"\n[ "$2" = list ] && echo 'gbrain: stub'\nexit 0`);
  }
  const r = spawnSync(Bun.which('bash')!, ['-c', fence], {
    env: { PATH: stubs, HOME: home, GBRAIN_MCP_TOKEN: 'tok-secret-value', MCP_URL: 'https://brain.example/mcp', ...c.env },
    encoding: 'utf-8',
    timeout: 20_000,
  });
  expect(r.status).toBe(0);
  const calls = fs.readFileSync(log, 'utf-8').trim().split('\n').filter(Boolean);
  return { calls, stdout: r.stdout, gbrain: path.join(stubs, 'gbrain') };
}

const claudeLocal = () => fenceAfter(LOCAL_MCP, '### Paths 1, 2a, 2b, 3 (Local stdio)\n\nRegister at **user scope**');
const codexLocal = () => fenceAfter(LOCAL_MCP, '**Codex (local stdio):**');
const codexRemote = () => fenceAfter(SETUP, '**Codex (remote):**');

describe('embed backfills carry --yes (item 1)', () => {
  test('every gbrain embed backfill in the gbrain skills and helpers passes --yes', () => {
    const files = [
      'setup-gbrain/SKILL.md', 'sync-gbrain/SKILL.md',
      ...fs.readdirSync(path.join(ROOT, 'setup-gbrain/sections')).map((f) => `setup-gbrain/sections/${f}`),
      ...fs.readdirSync(path.join(ROOT, 'bin')).filter((f) => f.startsWith('gstack-gbrain-')).map((f) => `bin/${f}`),
    ];
    const backfills = files.flatMap((f) => (read(f).match(/gbrain embed\b[^`\n]*/g) ?? []).map((cmd) => ({ f, cmd })))
      .filter(({ cmd }) => /--(stale|all|catch-up)\b/.test(cmd));
    expect(backfills.length).toBeGreaterThan(0);
    expect(backfills.filter(({ cmd }) => !/--yes\b/.test(cmd))).toEqual([]);
  });
});

describe('the repo backfill starts after Step 9\'s smoke test (PGLite has one write lock)', () => {
  test('Step 6 syncs via the federated code source (never bare gbrain import into default); the backfill starts after gbrain put, before Step 9.5', () => {
    const step6 = SETUP.slice(SETUP.indexOf('## Step 6:'), SETUP.indexOf('## Step 7:'));
    expect(step6).toContain('gstack-gbrain-sync.ts --code-only');
    expect(step6).not.toContain('import this repo: `gbrain import "$(pwd)" --no-embed`');
    expect(step6).toContain('(`--repo` ends here, so it runs\n  `gbrain embed --stale --yes &` now)');
    const put = SETUP.indexOf('gbrain put "$SLUG"');
    const backfill = SETUP.indexOf('gbrain embed --stale --yes &', SETUP.indexOf('## Step 9: Smoke test'));
    expect(put).toBeGreaterThan(SETUP.indexOf('## Step 9: Smoke test'));
    expect(backfill).toBeGreaterThan(put);
    expect(backfill).toBeLessThan(SETUP.indexOf('## Step 9.5'));
  });

  test('/sync-gbrain is not promised a wait; Step 10 recommends Later while the PGLite backfill runs', () => {
    expect(SETUP).not.toContain('`/sync-gbrain` waits');
    const next = SETUP.slice(SETUP.indexOf('### Next: `/sync-gbrain`'));
    expect(next).toContain("On PGLite, while\n`pgrep -f 'gbrain embed'` finds the backfill, recommend B, or wait for it to end.");
  });
});

describe('Claude Code local stdio registration belongs to gbrain setup (item 3)', () => {
  test('gbrain setup writes the entry; nothing else touches ~/.claude.json', () => {
    const { calls } = run(claudeLocal(), {});
    expect(calls).toEqual(['gbrain setup claude-code --no-hooks --json', 'claude mcp list']);
  });

  test('an unowned entry from an older /setup-gbrain is removed once, then gbrain setup writes its own', () => {
    const { calls } = run(claudeLocal(), { first: UNOWNED });
    expect(calls).toEqual([
      'gbrain setup claude-code --no-hooks --json',
      'claude mcp remove gbrain -s user',
      'claude mcp remove gbrain',
      'gbrain setup claude-code --no-hooks --json',
      'claude mcp list',
    ]);
  });

  test('a live serve keeps the existing entry and surfaces gbrain\'s message', () => {
    const { calls, stdout } = run(claudeLocal(), { first: LIVE });
    expect(calls).toEqual(['gbrain setup claude-code --no-hooks --json', 'claude mcp list']);
    expect(stdout).toContain('live_serve');
  });

  test('a failed retry after removing the old entry registers the claude mcp add form again', () => {
    const { calls, stdout, gbrain } = run(claudeLocal(), { first: UNOWNED, second: LIVE });
    expect(calls).toEqual([
      'gbrain setup claude-code --no-hooks --json',
      'claude mcp remove gbrain -s user',
      'claude mcp remove gbrain',
      'gbrain setup claude-code --no-hooks --json',
      `claude mcp add --scope user gbrain -- ${gbrain} serve`,
      'claude mcp list',
    ]);
    expect(stdout).toContain('live_serve');
  });

  test('a gbrain without setup keeps the claude mcp add form', () => {
    const { calls, gbrain } = run(claudeLocal(), { help: '' });
    expect(calls).toContain(`claude mcp add --scope user gbrain -- ${gbrain} serve`);
    expect(calls.some((c) => c.startsWith('gbrain setup'))).toBe(false);
  });
});

describe('Codex registration (item 2)', () => {
  test('local stdio: gbrain setup codex --no-hooks, replacing an unowned entry once', () => {
    expect(run(codexLocal(), {}).calls).toEqual(['gbrain setup codex --no-hooks --json', 'codex mcp list']);
    expect(run(codexLocal(), { first: UNOWNED }).calls).toEqual([
      'gbrain setup codex --no-hooks --json',
      'codex mcp remove gbrain',
      'gbrain setup codex --no-hooks --json',
      'codex mcp list',
    ]);
  });

  test('local stdio: older gbrain falls back to codex mcp add; no codex means nothing runs', () => {
    const { calls, gbrain } = run(codexLocal(), { help: '' });
    expect(calls).toEqual(['codex mcp remove gbrain', `codex mcp add gbrain -- ${gbrain} serve`, 'codex mcp list']);
    expect(run(codexLocal(), { agents: ['claude'] }).calls).toEqual([]);
    const retry = run(codexLocal(), { first: UNOWNED, second: LIVE });
    expect(retry.calls).toEqual([
      'gbrain setup codex --no-hooks --json',
      'codex mcp remove gbrain',
      'gbrain setup codex --no-hooks --json',
      `codex mcp add gbrain -- ${retry.gbrain} serve`,
      'codex mcp list',
    ]);
  });

  test('remote: Codex stores the variable name, never the bearer', () => {
    const { calls } = run(codexRemote(), {});
    expect(calls).toEqual([
      'codex mcp remove gbrain',
      'codex mcp add gbrain --url https://brain.example/mcp --bearer-token-env-var GBRAIN_MCP_TOKEN',
      'codex mcp list',
    ]);
    expect(calls.join('\n')).not.toContain('tok-secret-value');
  });

  test('/setup-gbrain Step 8 persists the configuration block to AGENTS.md through the resolved file', () => {
    expect(SETUP).toContain('## Step 8: Persist `## GBrain Configuration` in CLAUDE.md and AGENTS.md');
    expect(PERSIST).toContain('and to AGENTS.md (Codex reads\nAGENTS.md, not CLAUDE.md) when AGENTS.md already exists or Step 5a registered\nCodex');
    expect(PERSIST).toContain('`realpath`');
    expect(PERSIST).toContain('`<resolved>.setup-gbrain.tmp`');
    expect(PERSIST).toContain('never written to CLAUDE.md or AGENTS.md');
    expect(PERSIST).toContain('`git rev-parse --show-toplevel`');
    expect(PERSIST).toContain('`cp -p <resolved> <tmp>`');
    expect(PERSIST).not.toContain('chmod --reference');
    expect(PERSIST).toContain('A file\nthat does not exist yet skips `realpath` and `cp -p`');
  });

  test('/sync-gbrain Step 4 refreshes the search guidance in AGENTS.md too', () => {
    const step4 = SYNC.slice(SYNC.indexOf('## Step 4:'), SYNC.indexOf('## Step 5:'));
    expect(step4).toContain('plus AGENTS.md (Codex reads AGENTS.md, not\nCLAUDE.md) when AGENTS.md exists or you are running in Codex');
    expect(step4).toContain('`realpath`');
    expect(step4).toContain('`<resolved>.sync-gbrain.tmp`');
    expect(step4).toContain('`git rev-parse --show-toplevel`');
    expect(step4).toContain('`cp -p <resolved> <tmp>`');
    expect(step4).not.toContain('chmod --reference');
    expect(step4).toContain('a file that does not exist yet skips `realpath` and\n`cp -p`');
    expect(step4).toContain('Do NOT crash if CLAUDE.md or AGENTS.md is missing or unwritable');
  });
});
