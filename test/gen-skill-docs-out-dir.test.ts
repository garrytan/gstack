import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { discoverSectionTemplates, discoverTemplates } from '../scripts/discover-skills';

const ROOT = path.resolve(import.meta.dir, '..');

// Render the gbrain `:user` variant into a temp out-dir, forcing detection ON
// via a crafted GSTACK_HOME so the test is deterministic regardless of whether
// the dev machine actually has gbrain installed. Asserts the B2 contract:
//   (a) the worktree SKILL.md is byte-unchanged (source stays canonical),
//   (b) the out-dir SKILL.md gained the inline Brain Context Load block,
//   (c) its section refs point at the out-dir, not ~/.claude/skills/gstack,
//   (d) bin/ refs are left pointing at the global install,
//   (e) the out-dir section file gained the Save Results to Brain block.
describe('gen-skill-docs --out-dir (B2 render isolation)', () => {
  function hashFile(p: string): string {
    return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  }

  function porcelain(): string {
    const r = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf-8', timeout: 30_000 });
    return r.status === 0 ? r.stdout : '';
  }

  test('renders :user to out-dir, rewrites section paths, leaves worktree canonical', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-home-'));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-out-'));
    const worktreeSkill = path.join(ROOT, 'office-hours', 'SKILL.md');
    const beforeHash = hashFile(worktreeSkill);
    const beforePorcelain = porcelain();
    try {
      // Force gbrain detection ON for --respect-detection.
      fs.writeFileSync(
        path.join(tmpHome, 'gbrain-detection.json'),
        JSON.stringify({ gbrain_local_status: 'ok', gbrain_version: '9.9.9' }),
      );

      const res = spawnSync(
        'bun',
        ['run', 'scripts/gen-skill-docs.ts', '--respect-detection', '--host', 'claude', '--out-dir', outDir],
        { cwd: ROOT, encoding: 'utf-8', timeout: 120_000, env: { ...process.env, GSTACK_HOME: tmpHome } },
      );
      expect(res.status).toBe(0);

      const outSkill = path.join(outDir, 'office-hours', 'SKILL.md');
      const outSection = path.join(outDir, 'office-hours', 'sections', 'design-and-handoff.md');
      expect(fs.existsSync(outSkill)).toBe(true);
      const skillContent = fs.readFileSync(outSkill, 'utf-8');

      // (a) worktree byte-unchanged
      expect(hashFile(worktreeSkill)).toBe(beforeHash);

      // (a2, #2569) the render adds ZERO new dirt to the source checkout —
      // compared before/after rather than asserting empty, so a dev's own
      // unrelated dirty files can't false-fail the suite.
      expect(porcelain()).toBe(beforePorcelain);

      // (b) inline block present in the rendered SKILL.md
      expect(skillContent).toContain('Brain Context Load');

      // (c) section refs repointed to the out-dir; none left pointing at the install
      expect(skillContent).toContain(`${outDir}/office-hours/sections/`);
      expect(skillContent).not.toContain('~/.claude/skills/gstack/office-hours/sections/');

      // (d) bin refs are NOT rewritten — they still resolve to the global install
      expect(skillContent).toContain('~/.claude/skills/gstack/bin/');

      // (e) the SAVE block landed in the rendered section file
      expect(fs.existsSync(outSection)).toBe(true);
      expect(fs.readFileSync(outSection, 'utf-8')).toContain('Save Results to Brain');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  test('brain-writeback fixture survives render cleanup without changing any source artifacts', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-brain-fixture-'));
    const stateDir = path.join(base, 'state');
    const renderDir = path.join(base, 'render');
    const workDir = path.join(base, 'work');
    fs.mkdirSync(stateDir);
    fs.mkdirSync(workDir);
    const sourcePaths = [
      ...discoverTemplates(ROOT).map(template => template.output),
      ...discoverSectionTemplates(ROOT).map(template => template.output),
      'gstack/llms.txt', 'agents-digest/gstack-AGENTS.md',
    ];
    const snapshot = () => sourcePaths.map(relative => {
      const file = path.join(ROOT, relative);
      return [relative, fs.existsSync(file) ? [hashFile(file), fs.statSync(file).mtimeMs] : null];
    });
    const before = snapshot();
    try {
      fs.writeFileSync(path.join(stateDir, 'gbrain-detection.json'), JSON.stringify({ gbrain_local_status: 'ok' }));
      const result = spawnSync('bun', [
        'run', 'scripts/gen-skill-docs.ts', '--host', 'claude', '--respect-detection',
        '--out-dir', renderDir, '--link-root', workDir,
      ], { cwd: ROOT, encoding: 'utf-8', timeout: 120_000, env: { ...process.env, GSTACK_HOME: stateDir } });
      expect(result.status, result.stderr).toBe(0);
      fs.cpSync(path.join(renderDir, 'office-hours'), path.join(workDir, 'office-hours'), { recursive: true });
      fs.rmSync(renderDir, { recursive: true });

      const skill = fs.readFileSync(path.join(workDir, 'office-hours', 'SKILL.md'), 'utf-8');
      const sectionRefs = [...skill.matchAll(/Read `([^`]+\/office-hours\/sections\/[^`]+\.md)`/g)].map(match => match[1]);
      expect(sectionRefs.length).toBeGreaterThan(0);
      for (const file of sectionRefs) {
        expect(file.startsWith(workDir + '/office-hours/sections/')).toBe(true);
        expect(fs.existsSync(file)).toBe(true);
      }
      expect(skill).not.toContain(renderDir);
      expect(skill).toContain('~/.claude/skills/gstack/bin/');
      expect(fs.readFileSync(path.join(workDir, 'office-hours', 'sections', 'design-and-handoff.md'), 'utf-8'))
        .toContain('gbrain put "office-hours/');
      expect(snapshot()).toEqual(before);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  // #2692: the swap-in callers (setup, gstack-config gbrain-refresh) render
  // into claude.tmp.<pid> then RENAME it into place — so section refs must be
  // rewritten to the FINAL serving dir (--link-root), never the tmp out-dir,
  // or every rendered Read dies the moment the swap completes.
  test('--link-root repoints section refs at the FINAL dir, not the tmp out-dir (#2692)', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-home-'));
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-swap-'));
    // Mirror the real caller shape, including a `$`-bearing path segment so a
    // replacement-string regression ($& expansion) fails loudly.
    const finalDir = path.join(base, 'render$live', 'claude');
    const outDir = `${finalDir}.tmp.12345`;
    fs.mkdirSync(path.dirname(finalDir), { recursive: true });
    try {
      fs.writeFileSync(
        path.join(tmpHome, 'gbrain-detection.json'),
        JSON.stringify({ gbrain_local_status: 'ok', gbrain_version: '9.9.9' }),
      );
      const res = spawnSync(
        'bun',
        ['run', 'scripts/gen-skill-docs.ts', '--respect-detection', '--host', 'claude',
         '--out-dir', outDir, '--link-root', finalDir],
        { cwd: ROOT, encoding: 'utf-8', timeout: 120_000, env: { ...process.env, GSTACK_HOME: tmpHome } },
      );
      expect(res.status).toBe(0);
      const skillContent = fs.readFileSync(path.join(outDir, 'ship', 'SKILL.md'), 'utf-8');
      // Files land in the tmp out-dir; their CONTENT references the final dir.
      expect(skillContent).toContain(`${finalDir}/ship/sections/`);
      expect(skillContent).not.toContain(`${outDir}/ship/sections/`);
      expect(skillContent).not.toContain('~/.claude/skills/gstack/ship/sections/');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test('both swap-in callers pass --link-root with the final render dir (#2692 wiring)', () => {
    const setupSrc = fs.readFileSync(path.join(ROOT, 'setup'), 'utf-8');
    const configSrc = fs.readFileSync(path.join(ROOT, 'bin', 'gstack-config'), 'utf-8');
    expect(setupSrc).toContain('--out-dir "$_GSTACK_RENDER_TMP" --link-root "$_GSTACK_RENDER_DIR"');
    expect(configSrc).toContain('--out-dir "$RENDER_TMP" --link-root "$RENDER_DIR"');
  });

  test('retired global extras (proactive-suggestions.json) are not written anywhere', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-out-'));
    try {
      const res = spawnSync(
        'bun',
        ['run', 'scripts/gen-skill-docs.ts', '--host', 'claude', '--out-dir', outDir],
        { cwd: ROOT, encoding: 'utf-8', timeout: 120_000 },
      );
      expect(res.status).toBe(0);
      // The proactive-suggestions registry was removed (never had a consumer).
      // A gen run must not resurrect it in the out-dir or at the repo path.
      expect(fs.existsSync(path.join(outDir, 'scripts', 'proactive-suggestions.json'))).toBe(false);
      expect(fs.existsSync(path.join(ROOT, 'scripts', 'proactive-suggestions.json'))).toBe(false);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  // W7 regression contract: ./setup now passes --model <overlay> to every
  // Claude render, and the default overlay is `claude`. That is only safe if
  // `--model claude` renders exactly what the render without --model did.
  test('gen:skill-docs:user --host claude --model claude is byte-identical to the render without --model', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-home-'));
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-model-claude-'));
    const linkRoot = path.join(base, 'render', 'claude');
    const files = (dir: string): Map<string, string> => {
      const out = new Map<string, string>();
      const walk = (d: string) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, entry.name);
          if (entry.isDirectory()) walk(p);
          else out.set(path.relative(dir, p), hashFile(p));
        }
      };
      walk(dir);
      return out;
    };
    try {
      fs.writeFileSync(
        path.join(tmpHome, 'gbrain-detection.json'),
        JSON.stringify({ gbrain_local_status: 'ok', gbrain_version: '9.9.9' }),
      );
      const render = (out: string, extra: string[]) => spawnSync(
        'bun',
        ['run', 'gen:skill-docs:user', '--host', 'claude', '--out-dir', out, '--link-root', linkRoot, ...extra],
        { cwd: ROOT, encoding: 'utf-8', timeout: 120_000, env: { ...process.env, GSTACK_HOME: tmpHome } },
      );
      const plain = render(path.join(base, 'plain'), []);
      expect(plain.status, plain.stderr).toBe(0);
      const pinned = render(path.join(base, 'model-claude'), ['--model', 'claude']);
      expect(pinned.status, pinned.stderr).toBe(0);
      const a = files(path.join(base, 'plain'));
      const b = files(path.join(base, 'model-claude'));
      expect(a.size).toBeGreaterThan(50);
      expect([...b.keys()].sort()).toEqual([...a.keys()].sort());
      expect([...a].filter(([rel, hash]) => b.get(rel) !== hash).map(([rel]) => rel)).toEqual([]);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 240_000);

  // ── External-host out-dir cases ─────────────────────────────
  // The former tree-mutating tests read codex/factory artifacts from out-dir
  // renders. That is only sound if an out-dir external render is (a) clean —
  // zero tracked-tree dirt — and (b) byte-identical to what the in-place
  // render would have produced. Both halves are pinned here.

  test('--host codex --out-dir adds no tracked dirt and is byte-identical to the in-place render', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-out-codex-'));
    const inPlaceShip = path.join(ROOT, '.agents', 'skills', 'gstack-ship', 'SKILL.md');
    // Compared before/after rather than asserting empty, so a dev's own
    // unrelated dirty files can't false-fail the suite (#2569 pattern).
    const beforePorcelain = porcelain();
    try {
      // 1) Fresh IN-PLACE codex render — the existing behavior: it writes
      //    only the gitignored .agents/ tree (itself invisible to porcelain).
      const inPlace = spawnSync(
        'bun',
        ['run', 'scripts/gen-skill-docs.ts', '--host', 'codex'],
        { cwd: ROOT, encoding: 'utf-8', timeout: 120_000 },
      );
      expect(inPlace.status).toBe(0);
      expect(porcelain()).toBe(beforePorcelain);
      const inPlaceBytes = fs.readFileSync(inPlaceShip);

      // 2) Out-dir render: zero new dirt, same bytes.
      const res = spawnSync(
        'bun',
        ['run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', outDir],
        { cwd: ROOT, encoding: 'utf-8', timeout: 120_000 },
      );
      expect(res.status).toBe(0);
      expect(porcelain()).toBe(beforePorcelain);

      const outShip = path.join(outDir, '.agents', 'skills', 'gstack-ship', 'SKILL.md');
      expect(fs.existsSync(outShip)).toBe(true);
      expect(fs.readFileSync(outShip).equals(inPlaceBytes)).toBe(true);

      // Codex metadata (agents/openai.yaml) mirrors into the out-dir too.
      expect(fs.existsSync(path.join(outDir, '.agents', 'skills', 'gstack-ship', 'agents', 'openai.yaml'))).toBe(true);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  test('--host all --out-dir renders every host tree into the out-dir; tracked tree stays clean', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-out-all-'));
    const beforePorcelain = porcelain();
    try {
      const res = spawnSync(
        'bun',
        ['run', 'scripts/gen-skill-docs.ts', '--host', 'all', '--out-dir', outDir],
        { cwd: ROOT, encoding: 'utf-8', timeout: 300_000 },
      );
      expect(res.status).toBe(0);
      // Zero new dirt in the source checkout.
      expect(porcelain()).toBe(beforePorcelain);

      // Claude host + external hosts + openclaw docs + llms.txt all landed in the out-dir.
      for (const rel of [
        'ship/SKILL.md',
        '.agents/skills/gstack-ship/SKILL.md',
        '.factory/skills/gstack-ship/SKILL.md',
        'gstack/llms.txt',
        'openclaw/gstack-lite-CLAUDE.md',
      ]) {
        expect({ file: rel, exists: fs.existsSync(path.join(outDir, rel)) })
          .toEqual({ file: rel, exists: true });
      }
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 300_000);
});
