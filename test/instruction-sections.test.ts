/**
 * bin/gstack-instructions rewrites files that belong to the user. It may replace
 * only text gstack wrote; every other line has to come out byte for byte.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DESIGN_SECTION, GBRAIN_LINE } from '../lib/instruction-sections';

const ROOT = path.resolve(import.meta.dir, '..');
const TOOL = path.join(ROOT, 'bin/gstack-instructions');
const old = (name: string) => fs.readFileSync(path.join(ROOT, 'test/fixtures/old-instruction-sections', `${name}.md`), 'utf8');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-instr-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

let count = 0;
function project(files: Record<string, string>): string {
  const dir = path.join(temp, `p${count++}`);
  fs.mkdirSync(dir);
  spawnSync('git', ['init', '-q'], { cwd: dir, timeout: 10_000 });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}
function run(dir: string, ...args: string[]) {
  const r = spawnSync(TOOL, args, { cwd: dir, encoding: 'utf8', timeout: 30_000 });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}
const text = (dir: string, name = 'CLAUDE.md') => fs.readFileSync(path.join(dir, name), 'utf8');
const team = (mode: string) => spawnSync('bash', [path.join(ROOT, 'bin/gstack-team-init'), 'section', mode], { encoding: 'utf8', timeout: 10_000 }).stdout;

const TOP = '# My app\n\nMy rule:   keep  these   spaces.\n\n';
const REST = '\n## Mine\n\n- never deploy on Friday\n';

describe('gstack-instructions refresh', () => {
  // Value: protects=an upgrade shortens gstack's own old sections and returns every line around them unchanged;
  //   fails_when=a written version is no longer recognised or a neighbouring line changes;
  //   why_new=the command is new; seam=real binary on real files; no_claim=versions other than the saved ones
  test('replaces each old section and keeps the lines around it byte for byte', () => {
    for (const [name, short] of [
      ['gbrain-search', GBRAIN_LINE + '\n'],
      ['routing', ''],
      ['design', DESIGN_SECTION + '\n'],
      ['team-required', team('required')],
      ['team-recommended', team('optional')],
    ] as const) {
      const dir = project({ 'CLAUDE.md': TOP + old(name) + REST });
      run(dir, 'refresh');
      expect(text(dir), name).toBe(TOP + short + (short ? REST : REST.trimStart()));
      const once = text(dir);
      expect(run(dir, 'refresh'), name).not.toMatch(/SHORTENED|REMOVED|KEPT/);
      expect(text(dir), name).toBe(once);
    }
  });

  test('removes the filled-in GBrain Configuration, and keeps one with a line of its own', () => {
    const config = `## GBrain Configuration (configured by /setup-gbrain)
- Mode: remote-http
- MCP URL: https://brain.example/mcp
- Server version: gbrain v0.42.1  (from Step 4c verify)
- Setup date: 2026-09-01
- MCP registered: Claude Code and Codex (user scope)
- Token: Claude Code keeps it in ~/.claude.json; Codex reads GBRAIN_MCP_TOKEN at launch (do not commit; never written to CLAUDE.md or AGENTS.md)
- Artifacts repo: none
- Artifacts sync: off
- Current repo policy: read-only
`;
    const dir = project({ 'CLAUDE.md': TOP + config + REST });
    run(dir, 'refresh');
    expect(text(dir)).toBe(TOP + REST.trimStart());

    const own = TOP + config.replace('- Artifacts sync', '- Ask Kim for access\n- Artifacts sync') + REST;
    const kept = project({ 'CLAUDE.md': own });
    expect(run(kept, 'refresh')).toContain('KEPT:');
    expect(text(kept)).toBe(own);
  });

  test('leaves an edited section as it is and says so', () => {
    const search = old('gbrain-search');
    for (const [name, section] of [
      ['a changed word', search.replace('pinned', 'chosen')],
      ['a line added inside', search.replace('<!-- gstack-gbrain-search-guidance:end -->', '- ask Kim first\n<!-- gstack-gbrain-search-guidance:end -->')],
      ['a line added at the end of the list', old('routing').trimEnd() + '\n- Billing → ask Kim\n'],
    ] as const) {
      const before = TOP + section + REST;
      const dir = project({ 'CLAUDE.md': before });
      expect(run(dir, 'refresh'), name).toContain('KEPT: CLAUDE.md:5');
      expect(text(dir), name).toBe(before);
    }
  });

  test('without the end marker it takes only the lines gstack wrote', () => {
    const noEnd = old('gbrain-search').replace('<!-- gstack-gbrain-search-guidance:end -->\n', '').trimEnd() + '\n';
    const dir = project({ 'CLAUDE.md': TOP + noEnd + '\nMy own paragraph right after it.\n' + REST });
    run(dir, 'refresh');
    expect(text(dir)).toBe(TOP + GBRAIN_LINE + '\n\nMy own paragraph right after it.\n' + REST);
  });

  test('keeps CRLF, a quoted section in a code block, and the file mode', () => {
    const crlf = (s: string) => s.replace(/\n/g, '\r\n');
    const quoted = '```md\n' + old('routing') + '```\n\n';
    const dir = project({ 'CLAUDE.md': crlf(TOP + quoted + old('gbrain-search') + REST) });
    fs.chmodSync(path.join(dir, 'CLAUDE.md'), 0o600);
    run(dir, 'refresh');
    expect(text(dir)).toBe(crlf(TOP + quoted + GBRAIN_LINE + '\n' + REST));
    expect(fs.statSync(path.join(dir, 'CLAUDE.md')).mode & 0o777).toBe(0o600);
  });

  test('a link stays a link, and a file outside the repository is never written', () => {
    const linked = project({ 'AGENTS.md': TOP + old('routing') + REST });
    fs.symlinkSync('AGENTS.md', path.join(linked, 'CLAUDE.md'));
    run(linked, 'refresh');
    expect(fs.lstatSync(path.join(linked, 'CLAUDE.md')).isSymbolicLink()).toBe(true);
    expect(text(linked, 'AGENTS.md')).toBe(TOP + REST.trimStart());

    const outside = path.join(temp, 'shared.md');
    fs.writeFileSync(outside, old('routing'));
    const dir = project({});
    fs.symlinkSync(outside, path.join(dir, 'CLAUDE.md'));
    expect(run(dir, 'refresh')).toContain('SKIPPED: CLAUDE.md is a link to a file outside this repository');
    expect(fs.readFileSync(outside, 'utf8')).toBe(old('routing'));
  });

  test('--check writes nothing', () => {
    const dir = project({ 'AGENTS.md': old('routing') });
    expect(run(dir, 'refresh', '--check')).toContain('CAN_SHORTEN: AGENTS.md:1');
    expect(text(dir, 'AGENTS.md')).toBe(old('routing'));
  });
});

describe('gstack-instructions gbrain', () => {
  test('adds the line once, and not where the file already explains gbrain search', () => {
    const dir = project({ 'CLAUDE.md': TOP, 'AGENTS.md': 'Use `gbrain search` first.\n' });
    run(dir, 'gbrain');
    run(dir, 'gbrain');
    expect(text(dir)).toBe(TOP + '\n' + GBRAIN_LINE + '\n');
    expect(text(dir, 'AGENTS.md')).toBe('Use `gbrain search` first.\n');
  });
});

describe('the upgrade', () => {
  test('its migration shortens the project it runs in, and skill start names the command elsewhere without editing', () => {
    const home = path.join(temp, 'home');
    fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
    fs.symlinkSync(ROOT, path.join(home, '.claude/skills/gstack'));
    const env = { PATH: process.env.PATH!, HOME: home, GSTACK_HOME: path.join(home, '.gstack'), GSTACK_LEASE_DIR: path.join(home, '.gstack/leases') };
    const dir = project({ 'CLAUDE.md': TOP + old('routing') + REST });
    const start = () => spawnSync(path.join(ROOT, 'bin/gstack-skill-start'), ['--skill', 'testskill'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 })
      .stdout.split('\n').filter(l => l.startsWith('OLD_SECTIONS:'));

    expect(start()).toEqual([expect.stringContaining('gstack-instructions refresh')]);
    expect(text(dir)).toBe(TOP + old('routing') + REST);

    const migration = fs.readdirSync(path.join(ROOT, 'gstack-upgrade/migrations')).find(f => fs.readFileSync(path.join(ROOT, 'gstack-upgrade/migrations', f), 'utf8').includes('gstack-instructions" refresh'))!;
    const r = spawnSync('bash', [path.join(ROOT, 'gstack-upgrade/migrations', migration)], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(text(dir)).toBe(TOP + REST.trimStart());
    expect(start()).toEqual([]);
  }, 60_000);
});
