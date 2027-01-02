/**
 * Host conformance kit (docs/ADDING_A_HOST.md "Certify your host").
 *
 * Runs the real ./setup into a clean temp HOME for every installable host in
 * hosts/index.ts and checks the install contract: the host's discovery
 * directory gets its skills, no other host's directory is created or changed,
 * no skill name is duplicated, the registry row is published, and
 * ./setup --status reports it. Upgrade cases start from the previous
 * release's on-disk layout (the same links, no registry, the marker in
 * ~/.gstack) and from a project-vendored copy that captured the global Codex
 * namespace (#2879). Instruction-only hosts must change nothing.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { accessSync, appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_HOST_CONFIGS } from '../hosts/index';
import { cleanupFixtures, cleanupSeed, makeFixture, makeSource, put, registryRows, runSetup, setVersion, tree } from './helpers/install-fixture';
import { expectTokens } from './helpers/prompt-structure';
import { readSkillStartup, SHARED_PREAMBLE_FILE } from './helpers/skill-startup';

afterEach(cleanupFixtures);
afterAll(cleanupSeed);

/** Skills directory each installable host discovers (global scope). */
const DISCOVERY: Record<string, string> = {
  claude: '.claude/skills',
  codex: '.codex/skills',
  kiro: '.kiro/skills',
  factory: '.factory/skills',
  opencode: '.config/opencode/skills',
  cursor: '.cursor/skills',
  copilot: '.copilot/skills',
  agy: '.gemini/antigravity-cli/skills',
  gemini: '.gemini/skills',
};
/** Every directory any host (or a shared agents layout) reads. */
const ALL_DISCOVERY_DIRS = [...Object.values(DISCOVERY), '.agents/skills', '.hermes/skills'];

/** Harness hosts (install.registration 'harness') register through gstack-harness: test/harness-register.test.ts certifies them. */
const installable = ALL_HOST_CONFIGS.filter(c => c.tier !== 'instruction-only' && c.install.registration !== 'harness').map(c => c.name);
const instructionOnly = ALL_HOST_CONFIGS.filter(c => c.tier === 'instruction-only').map(c => c.name);

/** How many skills a plain install has, before the updater and the root router. */
const CORE: number = JSON.parse(readFileSync(join(import.meta.dir, '../packs/skill-packs.json'), 'utf8')).packs.core.skills.length;

function skillNames(dir: string): string[] {
  const names: string[] = [];
  for (const entry of readdirSync(dir)) {
    const md = join(dir, entry, 'SKILL.md');
    if (!existsSync(md)) continue;
    const m = readFileSync(md, 'utf8').match(/^name:\s*(\S+)/m);
    if (m) names.push(m[1]);
  }
  return names;
}

/** Every SKILL.md under dir that is itself a symlink; linked directories are not entered (INV-3). */
function symlinkedSkillMds(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) { if (name === 'SKILL.md') found.push(p); continue; }
    if (st.isDirectory()) found.push(...symlinkedSkillMds(p));
  }
  return found;
}

/** Codex's runtime-root links to skills it already lists (setup's _link_codex_skill_refs). */
const CODEX_SKILL_REFS = ['gstack-upgrade', 'office-hours', 'plan-design-review', 'document-release', 'review', 'browse'];

/**
 * The SKILL.md files Codex 0.170 lists from dir, by its scan rule: it enters
 * linked directories and nested ones, and skips a SKILL.md that is itself a
 * symlink (verified with `codex debug prompt-input`, GST-3161). A skill listed
 * twice injects nothing when named (GEVA-555).
 */
function codexListedSkillMds(dir: string, seen = new Set<string>()): string[] {
  const real = realpathSync(dir);
  if (seen.has(real)) return [];
  seen.add(real);
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (name === 'SKILL.md') { if (st.isFile()) found.push(p); continue; }
    if (st.isDirectory() || (st.isSymbolicLink() && existsSync(p) && lstatSync(realpathSync(p)).isDirectory())) found.push(...codexListedSkillMds(p, seen));
  }
  return found;
}
const listedNames = (mds: string[]) => mds.map(md => readFileSync(md, 'utf8').match(/^name:\s*(\S+)/m)?.[1] ?? md);

/**
 * Section pointers in installed SKILL.md files that do not resolve to a
 * readable file (INV-3, ENG-1). A pointer is "Read `<path>/sections/<f>.md`",
 * optionally "relative to the installed `<skill>` SKILL.md directory". A bare
 * `sections/...` pointer counts in a carved skill (sections/ installed, or a
 * **STOP.** line); prefixed ones count everywhere. Same rule as ./setup --status.
 */
function brokenSectionPointers(dest: string, runtimeRoot: string, home: string): string[] {
  const readable = (p: string) => { try { accessSync(p); return true; } catch { return false; } };
  const broken: string[] = [];
  for (const skill of readdirSync(dest)) {
    const dir = join(dest, skill);
    if (!existsSync(join(dir, 'SKILL.md'))) continue;
    const files = [join(dir, 'SKILL.md')];
    if (existsSync(join(dir, 'sections'))) {
      for (const f of readdirSync(join(dir, 'sections'))) {
        if (f.endsWith('.md')) files.push(join(dir, 'sections', f));
      }
    }
    for (const file of files) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const stop = line.includes('**STOP.**');
        for (const [, tok, rel] of line.matchAll(/Read `([^` ]*(?:sections\/[A-Za-z0-9._-]+\.md|\/SKILL\.md))`((?: relative to the installed (?:`[^`]+`\/?)+)?)/g)) {
          const names = [...rel.matchAll(/`([^`]+)`/g)].map(m => m[1]);
          let targets: string[];
          if (tok.startsWith('sections/')) {
            if (file !== join(dir, 'SKILL.md')) continue;
            if (names.length) targets = names.map(n => join(dest, n, tok));
            else if ((existsSync(join(dir, 'sections')) && readdirSync(join(dir, 'sections'), { withFileTypes: true }).some(e => e.name.endsWith('.md') && e.name !== SHARED_PREAMBLE_FILE)) || stop) targets = [join(dir, tok)];
            else continue;
          } else if (tok.startsWith('$GSTACK_ROOT/')) targets = [join(runtimeRoot, tok.slice('$GSTACK_ROOT/'.length))];
          else if (tok.startsWith('~/')) targets = [join(home, tok.slice(2))];
          else if (tok.startsWith('$HOME/')) targets = [join(home, tok.slice('$HOME/'.length))];
          else if (tok.startsWith('${HOME}/')) targets = [join(home, tok.slice('${HOME}/'.length))];
          else if (tok.startsWith('/')) targets = [tok];
          else if (tok.startsWith('../')) targets = skill.startsWith('gstack-') ? [join(dir, tok), join(dir, '..', `gstack-${tok.slice(3)}`)] : [join(dir, tok)];
          else continue;
          if (!targets.some(readable)) broken.push(`${skill}: ${tok}`);
        }
      }
    }
  }
  return [...new Set(broken)];
}

describe.skipIf(process.platform === 'win32')('host conformance kit', () => {
  test('the kit covers every installable host', () => {
    expect(Object.keys(DISCOVERY).sort()).toEqual([...installable].sort());
  });

  for (const host of installable) {
    test(`${host}: installs only into its own discovery directory, registers, and reports`, () => {
      const f = makeFixture();
      const src = makeSource(f, join(f.dir, 'gstack'));
      const r = runSetup(f, join(src, 'setup'), ['--host', host]);
      expect(r.status, r.stdout + r.stderr).toBe(0);

      const dest = join(f.home, DISCOVERY[host]);
      const names = skillNames(dest);
      // GST-4723 / B1.1: default ./setup installs core + always-enabled gstack-upgrade + root router
      // (core + 2 entries on external hosts; one more on Claude where _gstack-command sits beside gstack,
      // and on Codex where captain has a second name).
      expect(names.length, `${host} default core skills in ${dest}: ${names.join(', ')}`).toBeGreaterThanOrEqual(CORE + 1);
      expect(names.length, `${host} default install leaked non-core skills in ${dest}: ${names.join(', ')}`).toBeLessThanOrEqual(CORE + (host === 'claude' || host === 'codex' ? 3 : 2));
      expect(new Set(names).size, `duplicate skill names in ${dest}`).toBe(names.length);
      for (const other of ALL_DISCOVERY_DIRS.filter(d => d !== DISCOVERY[host])) {
        expect(existsSync(join(f.home, other)), `${host} install created ${other}`).toBe(false);
      }
      if (host !== 'claude') {
        for (const name of readdirSync(dest).filter(n => n.startsWith('gstack-'))) {
          const md = join(dest, name, 'SKILL.md');
          if (existsSync(md)) expect(readSkillStartup(md), `${host}/${name} carries Claude paths`).not.toContain('~/.claude/skills/gstack');
        }
      }
      const rows = registryRows(f);
      expect(rows.map(row => [row[0], row[1], row[3], row[5], row[6]])).toEqual([[host, 'global', dest, realpathSync(src), readFileSync(join(src, 'VERSION'), 'utf8').trim()]]);
      expect(r.stdout + r.stderr).toMatch(new RegExp(`Install summary:[\\s\\S]*\\b${host}\\s+\\S+\\s+global\\s+installed`));
      expect(r.stdout.trim().split('\n').at(-1)).toBe(`gstack ready (${host})`);

      const status = runSetup(f, join(src, 'setup'), ['--status']);
      expect(status.status).toBe(0);
      expect(status.stdout).toMatch(new RegExp(`\\b${host}\\s+${ALL_HOST_CONFIGS.find(c => c.name === host)!.tier}\\s+global\\s+current`));

      // C5 (#2651): OpenCode's builtin /review shadows the review skill, so
      // /gstack-review loads it by the name the skill tool knows.
      if (host === 'opencode') expect(readFileSync(join(f.home, '.config/opencode/commands/gstack-review.md'), 'utf8')).toContain('Load the `review` skill with the skill tool');

      // INV-3 install-level checks (C2, C3, ENG-1, ENG-14).
      if (host !== 'claude') {
        const runtimeRoot = rows[0][4];
        if (host === 'codex') {
          // The runtime root's references to listed skills are links, so Codex lists each skill once.
          expect(symlinkedSkillMds(dest).sort()).toEqual(CODEX_SKILL_REFS.map(s => join(runtimeRoot, s, 'SKILL.md')).filter(existsSync).sort());
          for (const s of CODEX_SKILL_REFS) {
            const ref = join(runtimeRoot, s, 'SKILL.md');
            const top = join(dest, `gstack-${s.replace(/^gstack-/, '')}`, 'SKILL.md');
            if (existsSync(ref) && existsSync(top)) expect(realpathSync(ref)).toBe(realpathSync(top));
            else if (existsSync(ref)) expect(lstatSync(ref).isSymbolicLink()).toBe(true);
          }
          const listed = listedNames(codexListedSkillMds(dest));
          expect(listed.filter((n, i) => listed.indexOf(n) !== i), 'skills Codex lists twice').toEqual([]);
        } else {
          expect(symlinkedSkillMds(dest), `${host}: symlinked SKILL.md files (Codex skips them)`).toEqual([]);
        }
        for (const bin of ['design/dist/design', 'make-pdf/dist/pdf']) {
          expect(existsSync(join(runtimeRoot, bin)), `${host} runtime root ${bin}`).toBe(true);
        }
        expect(brokenSectionPointers(dest, runtimeRoot, f.home), `${host}: unresolved section pointers`).toEqual([]);
        expect(status.stdout).toMatch(new RegExp(`\\n  ${host} global: router is a real file; section links: \\d+ checked, all resolve\\n`));
      }
      if (host === 'codex') expect(existsSync(join(src, '.agents/skills/gstack/design/dist/design')), 'agents sidecar design/dist').toBe(true);

      // Explicit --pack full installs all skills cleanly on the same host.
      const fullRun = runSetup(f, join(src, 'setup'), ['--host', host, '--pack', 'full']);
      expect(fullRun.status, fullRun.stdout + fullRun.stderr).toBe(0);
      const fullNames = skillNames(dest);
      expect(fullNames.length, `${host} --pack full skills in ${dest}`).toBeGreaterThan(50);
      expect(new Set(fullNames).size, `duplicate skill names in ${dest} (--pack full)`).toBe(fullNames.length);
      if (host !== 'claude') {
        expect(brokenSectionPointers(dest, rows[0][4], f.home), `${host} (--pack full): unresolved section pointers`).toEqual([]);
      }
    }, 90_000);
  }

  test('opencode: every skill gets a managed /gstack-* command on the build agent; user commands survive (#2629)', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.dir, 'gstack'));
    const commands = join(f.home, '.config/opencode/commands');
    put(join(commands, 'gstack-review.md'), 'my own review command\n');
    put(join(commands, 'gstack-retired.md'), '---\n---\n<!-- gstack-managed command (./setup --host opencode): edits are overwritten -->\nold\n');
    expect(runSetup(f, join(src, 'setup'), ['--host', 'opencode']).status).toBe(0);
    const ship = readFileSync(join(commands, 'gstack-ship.md'), 'utf8');
    expect(ship).toMatch(/^---\ndescription: "[^"]+"\nagent: build\nsubtask: false\n---\n/);
    // The skill tool loads by frontmatter name, not directory name (#2651).
    expectTokens(ship, ['`gstack-ship`'], 'ship');
    expect(ship).toContain('$ARGUMENTS');
    expect(readFileSync(join(commands, 'gstack-review.md'), 'utf8')).toBe('my own review command\n');
    expect(existsSync(join(commands, 'gstack-retired.md'))).toBe(false);
    const un = Bun.spawnSync(['bash', join(src, 'bin/gstack-uninstall'), '--force', '--keep-state'], { cwd: f.home, env: f.env, timeout: 30_000 });
    expect(un.exitCode).toBe(0);
    expect(readdirSync(commands)).toEqual(['gstack-review.md']);
  }, 60_000);

  test.each(instructionOnly)('%s (instruction-only): truthful instructions, nothing written', (host) => {
    const f = makeFixture();
    const src = makeSource(f, join(f.dir, 'gstack'));
    const before = tree(f.home);
    const r = runSetup(f, join(src, 'setup'), ['--host', host]);
    expect(r.status).toBe(0);
    expect(tree(f.home)).toEqual(before);
    expect(r.stdout).not.toMatch(/gstack ready|Install summary/);
  }, 30_000);

  test('--status is read-only and lists unregistered installs from before the registry', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.dir, 'gstack'));
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex']).status).toBe(0);
    rmSync(join(f.home, '.gstack/installs.tsv'));
    const before = tree(f.dir);
    const status = runSetup(f, join(src, 'setup'), ['--status']);
    expect(status.status).toBe(0);
    expect(tree(f.dir)).toEqual(before);
    expect(status.stdout).toMatch(/codex\s+full\s+global\s+unregistered/);
    expect(status.stdout).toContain(`register it: cd ${realpathSync(src)} && ./setup --host codex`);
  }, 60_000);

  test('--status names a symlinked router and a broken section link per host (C3)', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.dir, 'gstack'));
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex']).status).toBe(0);
    const router = join(f.home, '.codex/skills/gstack/SKILL.md');
    rmSync(router);
    symlinkSync(join(src, '.agents/skills/gstack/SKILL.md'), router);
    rmSync(join(src, '.agents/skills/gstack-office-hours/sections/design-and-handoff.md'));
    const status = runSetup(f, join(src, 'setup'), ['--status']);
    // A1: broken section links make --status exit 1 instead of always 0.
    expect(status.status).toBe(1);
    expect(status.stderr).toContain('broken section links');
    expect(status.stdout).toMatch(/codex global: router is a symlink, which Codex skips\. Fix: cd \S+ && \.\/setup --host codex; section links: [1-9]\d* of \d+ broken \(first: [^)]*\)\. Fix: cd /);
  }, 60_000);

  // Generated by /ship Step 7 coverage audit (GSTA-96).
  // Value: protects=--status still checks bare sections/ pointers in a carved Claude skill whose installed sections/ is a directory symlink;
  //   fails_when=the carved-skill probe stops following a symlinked sections/ dir, so a missing section reads as "all resolve";
  //   why_new=the all-host status check above asserts external hosts only; the C3 case breaks a codex pointer that names its skill;
  //   seam=none; no_claim=non-Linux link layouts (Windows copies real files; this suite skips win32)
  test('--status checks a carved Claude skill\'s bare section pointers through its symlinked sections/', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.dir, 'gstack'));
    // The skill names this section by full path; add a bare `sections/` pointer to it. Both must count.
    // A second section keeps the skill carved once the first one is gone.
    writeFileSync(join(src, 'office-hours/sections/other.md'), 'Another section.\n');
    appendFileSync(join(src, 'office-hours/SKILL.md'), '\nRead `sections/design-and-handoff.md` once more before the approval.\n');
    expect(runSetup(f, join(src, 'setup'), ['--host', 'claude']).status).toBe(0);
    const sections = join(f.home, '.claude/skills/office-hours/sections');
    expect(lstatSync(sections).isSymbolicLink(), sections).toBe(true);
    expect(readFileSync(join(f.home, '.claude/skills/office-hours/SKILL.md'), 'utf8')).toContain('sections/design-and-handoff.md');
    rmSync(join(src, 'office-hours/sections/design-and-handoff.md'));
    const status = runSetup(f, join(src, 'setup'), ['--status']);
    expect(status.status, status.stdout + status.stderr).toBe(1);
    expect(status.stdout).toMatch(/claude global: [^\n]*section links: 2 of \d+ broken \(first: office-hours\/SKILL\.md names \S*sections\/design-and-handoff\.md\)/);
  }, 60_000);

  test('--status resolves relative sibling section pointers in a --prefix Claude install (#4164)', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.dir, 'gstack'));
    expect(runSetup(f, join(src, 'setup'), ['--host', 'claude', '--prefix']).status).toBe(0);
    const status = runSetup(f, join(src, 'setup'), ['--status']);
    expect(status.status, status.stdout + status.stderr).toBe(0);
    expect(status.stdout).toMatch(/claude global: router is a real file; section links: \d+ checked, all resolve/);
  }, 60_000);

  test('--status names the command that drops a gone row, and skips the checkout\'s own Codex render (#4420)', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'));
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex']).status).toBe(0);
    if (!existsSync(join(src, '.git'))) Bun.spawnSync(['git', 'init', '-q', src], { timeout: 10_000 });
    const fromCheckout = runSetup(f, join(src, 'setup'), ['--status'], { cwd: src });
    expect(fromCheckout.stdout, fromCheckout.stdout + fromCheckout.stderr).not.toMatch(/codex\s+\S+\s+project\s+unregistered/);

    const gone = join(f.dir, 'gone-home/.claude/skills');
    const file = join(f.home, '.gstack/installs.tsv');
    const row = registryRows(f).find(r => r[0] === 'codex')!;
    writeFileSync(file, readFileSync(file, 'utf8') + ['claude', 'global', row[2], gone, join(gone, 'gstack'), ...row.slice(5)].join('\t') + '\n');
    const status = runSetup(f, join(src, 'setup'), ['--status']);
    expect(status.stdout).toContain(`install root ${join(gone, 'gstack')} is gone; ./setup --refresh-registered (which /gstack-upgrade runs) drops this row`);
  }, 60_000);

  test('upgrade from the previous release layout refreshes every installed host (#1925)', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'), '1.91.12.0');
    for (const host of ['claude', 'codex']) expect(runSetup(f, join(src, 'setup'), ['--host', host]).status).toBe(0);
    // v1.91.13.0 and earlier: same links, no registry, marker in ~/.gstack.
    rmSync(join(f.home, '.gstack/installs.tsv'));
    setVersion(src, '1.91.14.0');
    // C3: a hand edit to the router copy is saved under the state root before
    // the runtime root is replaced, and the refresh rewrites the copy.
    const router = join(f.home, '.codex/skills/gstack/SKILL.md');
    expect(lstatSync(router).isSymbolicLink()).toBe(false);
    writeFileSync(router, readFileSync(router, 'utf8') + '\nmy local note\n');

    const oldUpgrade = runSetup(f, join(src, 'setup'), []);
    expect(oldUpgrade.status).toBe(0);
    expect(registryRows(f).map(r => r[0])).toEqual(['claude']);

    const upgrade = runSetup(f, join(src, 'setup'), ['--refresh-registered']);
    expect(upgrade.status, upgrade.stdout + upgrade.stderr).toBe(0);
    expect(upgrade.stdout).toContain(`Refreshing registered gstack installs from source: ${realpathSync(src)}`);
    expect(upgrade.stdout).toMatch(/Upgrade summary:\n[\s\S]*claude\s+full\s+global\s+unchanged\s+1\.91\.14\.0[\s\S]*codex\s+full\s+global\s+installed\s+1\.91\.14\.0/);
    expect(upgrade.stdout.trim().split('\n').at(-1)).toBe('gstack ready (claude, codex)');
    expect(registryRows(f).map(r => [r[0], r[6]]).sort()).toEqual([['claude', '1.91.14.0'], ['codex', '1.91.14.0']]);
    // The refreshed Codex install runs the new checkout's render.
    expect(realpathSync(join(f.home, '.codex/skills/gstack-review/SKILL.md'))).toBe(join(realpathSync(src), '.agents/skills/gstack-review/SKILL.md'));
    expect(readFileSync(router, 'utf8')).toBe(readFileSync(join(src, '.agents/skills/gstack/SKILL.md'), 'utf8'));
    const saved = upgrade.stdout.match(/saved your edited (\S+) to (\S+) /);
    expect(saved, upgrade.stdout).not.toBeNull();
    expect(saved![1]).toBe(router);
    expect(saved![2].startsWith(join(f.home, '.gstack/backups/skill-copies/'))).toBe(true);
    expect(readFileSync(saved![2], 'utf8')).toEndWith('\nmy local note\n');
    expect(upgrade.stdout).toContain(`refreshed SKILL.md copies in ${join(f.home, '.codex/skills/gstack')}: SKILL.md\n`);
  }, 90_000);

  test('an existing Codex install with real copies of three skills is upgraded to list each skill once (GST-3161)', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.dir, 'gstack'));
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex', '--pack', 'full']).status).toBe(0);
    const skills = join(f.home, '.codex/skills');
    const root = join(skills, 'gstack');
    // The layout setup wrote before GST-3161: real copies in the runtime root.
    const refs = CODEX_SKILL_REFS.filter(s => existsSync(join(root, s, 'SKILL.md')));
    expect(refs).toContain('office-hours');
    for (const s of refs) {
      const md = join(root, s, 'SKILL.md');
      const body = readFileSync(md, 'utf8');
      rmSync(md);
      writeFileSync(md, body);
    }
    const before = listedNames(codexListedSkillMds(skills));
    expect(before.filter(n => n === 'office-hours')).toHaveLength(2);

    const upgrade = runSetup(f, join(src, 'setup'), ['--host', 'codex', '--pack', 'full']);
    expect(upgrade.status, upgrade.stdout + upgrade.stderr).toBe(0);
    const after = listedNames(codexListedSkillMds(skills));
    expect(after.filter((n, i) => after.indexOf(n) !== i)).toEqual([]);
    expect(before.filter(n => !after.includes(n))).toEqual([]);
    for (const s of refs) {
      expect(lstatSync(join(root, s, 'SKILL.md')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(root, s, 'SKILL.md'), 'utf8')).toContain(`name: ${s}`);
    }
  }, 90_000);

  test('a Codex namespace captured by a vendored project copy is reported, never repointed (#2879)', () => {
    const f = makeFixture();
    const global = makeSource(f, join(f.home, '.claude/skills/gstack'));
    const project = join(f.dir, 'proj');
    mkdirSync(join(project, '.git'), { recursive: true });
    const vendored = makeSource(f, join(project, '.claude/skills/gstack'), '1.80.0.0');
    // Pre-fix capture: the vendored copy registered itself globally.
    expect(runSetup(f, join(vendored, 'setup'), ['--host', 'codex', '--global']).status).toBe(0);
    rmSync(join(f.home, '.gstack/installs.tsv'));
    const codexBefore = tree(join(f.home, '.codex'));

    const status = runSetup(f, join(global, 'setup'), ['--status']);
    expect(status.stdout).toContain(`captured by the project-vendored copy at ${realpathSync(vendored)} (#2879)`);
    const upgrade = runSetup(f, join(global, 'setup'), ['--refresh-registered']);
    expect(upgrade.status, upgrade.stdout + upgrade.stderr).toBe(0);
    expect(upgrade.stdout).toMatch(/codex\s+full\s+global\s+skipped/);
    expect(upgrade.stdout).toContain('choose: refresh it there');
    expect(tree(join(f.home, '.codex'))).toEqual(codexBefore);
  }, 90_000);

  test('a host that fails mid-upgrade keeps its last install and gets a retry command', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'), '1.91.12.0');
    for (const host of ['claude', 'codex']) expect(runSetup(f, join(src, 'setup'), ['--host', host]).status).toBe(0);
    setVersion(src, '1.91.14.0');
    const codexBefore = tree(join(f.home, '.codex'));
    // Break only the Codex arm: its skills directory refuses writes.
    chmodSync(join(f.home, '.codex/skills'), 0o555);
    let upgrade;
    try {
      upgrade = runSetup(f, join(src, 'setup'), ['--refresh-registered']);
    } finally {
      chmodSync(join(f.home, '.codex/skills'), 0o755);
    }
    expect(upgrade.status).toBe(1);
    expect(upgrade.stdout).toContain('NOT every install was refreshed');
    expect(upgrade.stdout).toMatch(/claude\s+full\s+global\s+updated\s+1\.91\.12\.0 -> 1\.91\.14\.0/);
    expect(upgrade.stdout).toMatch(/codex\s+full\s+global\s+failed/);
    expect(upgrade.stdout).toContain(`Retry: cd ${realpathSync(src)} && ./setup --host codex`);
    expect(tree(join(f.home, '.codex'))).toEqual(codexBefore);
    expect(registryRows(f).find(r => r[0] === 'codex')![6]).toBe('1.91.12.0');
  }, 90_000);

  test('first run from the published instructions ends in a skill that starts', () => {
    const f = makeFixture();
    // README: git clone … ~/.claude/skills/gstack && cd ~/.claude/skills/gstack && ./setup
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'));
    const r = runSetup(f, join(src, 'setup'), [], { cwd: src });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Chromium install skipped by request');
    const skill = readFileSync(join(f.home, '.claude/skills/office-hours/SKILL.md'), 'utf8');
    const fence = skill.slice(skill.indexOf('## Preamble')).match(/```bash\n([\s\S]*?)\n```/)![1];
    const work = join(f.dir, 'repo');
    mkdirSync(work);
    const start = Bun.spawnSync(['bash', '-c', fence], { cwd: work, env: { ...f.env }, timeout: 30_000 });
    const out = start.stdout.toString();
    expect(out, start.stderr.toString()).toContain('SKILL_START_PROTO: 1');
    expect(out).not.toContain('SKILL_START: unavailable');
    expect(readdirSync(work)).toEqual([]);
    // The default root serves the committed render.
    expect(registryRows(f).map(row => row[8])).toEqual(['committed']);
    expect(existsSync(join(f.home, '.gstack/render/installs'))).toBe(false);
  }, 90_000);

  // #1882 / #2763: an install outside ~/.claude/skills/gstack serves skills
  // rendered for its own root, with the one literal start line worktree-
  // isolated Claude Code runs (a plain path: a root with a space is named
  // through an alias), and never touches another install or the tracked render.
  test('renamed, vendored and space-in-path installs start skills from their own root (#1882)', () => {
    const f = makeFixture();
    const renamed = makeSource(f, join(f.home, '.claude/skills/gstack-dev'));
    const project = join(f.dir, 'my proj');
    mkdirSync(join(project, '.git'), { recursive: true });
    const vendored = makeSource(f, join(project, '.claude/skills/gstack'));
    for (const [src, cwd] of [[renamed, renamed], [vendored, project]]) {
      const r = runSetup(f, join(src, 'setup'), [], { cwd });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stderr).not.toContain('could not render skills');
    }
    const fence = (text: string, heading: string) => text.slice(text.indexOf(heading)).match(/```bash\n([\s\S]*?)\n```/)![1];
    const renders = new Set<string>();
    for (const [skills, root] of [[join(f.home, '.claude/skills'), renamed], [join(project, '.claude/skills'), vendored]]) {
      const row = registryRows(f).find(r => r[0] === 'claude' && r[3] === skills)!;
      expect(row[4]).toBe(root);
      const render = row[8];
      expect(render).toStartWith(join(f.home, '.gstack/render/installs/claude-'));
      renders.add(render);
      const md = join(skills, 'plan-ceo-review/SKILL.md');
      expect(realpathSync(md)).toBe(join(realpathSync(render), 'plan-ceo-review/SKILL.md'));
      const text = readSkillStartup(md);
      expect(text).not.toContain('~/.claude/skills/gstack/');
      const start = fence(text, '## Preamble');
      const named = start.slice(0, start.indexOf('/bin/gstack-skill-start'));
      expect(start).toBe(`${named}/bin/gstack-skill-start --skill "plan-ceo-review" --model "claude"`);
      expect(named).toMatch(/^\/[A-Za-z0-9_.@+\/-]+$/);
      expect(realpathSync(named)).toBe(realpathSync(root));
      expect(named === root).toBe(!/\s/.test(root));
      expect(text).toContain(`${named}/references/preamble-full.md`);
      const work = mkdtempSync(join(f.dir, 'work-'));
      const run = Bun.spawnSync(['bash', '-c', start], { cwd: work, env: f.env, timeout: 30_000 });
      expect(run.stdout.toString(), run.stderr.toString()).toContain('SKILL_START_PROTO: 1');
      expect(Bun.spawnSync(['bash', `${named}/bin/gstack-context-recovery`], { cwd: work, env: f.env, timeout: 30_000 }).exitCode).toBe(0);
    }
    expect(renders.size).toBe(2);
    // The tracked render stays portable; no default install was created.
    expect(readFileSync(join(renamed, 'plan-ceo-review/SKILL.md'), 'utf8')).toContain('~/.claude/skills/gstack/bin/gstack-skill-start --skill "plan-ceo-review"');
    expect(existsSync(join(f.home, '.claude/skills/gstack'))).toBe(false);
    // A later relink keeps serving the recorded render.
    const relink = Bun.spawnSync(['bash', join(renamed, 'bin/gstack-relink')], { cwd: f.home, env: f.env, timeout: 60_000 });
    expect(relink.exitCode, relink.stderr.toString()).toBe(0);
    expect(realpathSync(join(f.home, '.claude/skills/plan-ceo-review/SKILL.md')).startsWith(realpathSync(join(f.home, '.gstack/render/installs')))).toBe(true);
  }, 120_000);

  test('CLAUDE_CONFIG_DIR and CODEX_HOME installs name their own roots (#1882, #2906)', () => {
    const f = makeFixture();
    const config = join(f.dir, 'claude-config');
    const codexHome = join(f.dir, 'codex-home');
    const env = { CLAUDE_CONFIG_DIR: config, CODEX_HOME: codexHome };
    const src = makeSource(f, join(config, 'skills/gstack'));
    for (const host of ['claude', 'codex']) {
      const r = runSetup(f, join(src, 'setup'), ['--host', host], { cwd: src, env });
      expect(r.status, r.stdout + r.stderr).toBe(0);
    }
    const claude = readFileSync(join(config, 'skills/plan-ceo-review/SKILL.md'), 'utf8');
    expect(claude).toContain(`\n${src}/bin/gstack-skill-start --skill "plan-ceo-review" --model "claude"\n`);
    const codex = readFileSync(join(codexHome, 'skills/gstack-plan-ceo-review/SKILL.md'), 'utf8');
    expect(codex).toContain(`"${codexHome}/skills/gstack/bin/gstack-skill-start" --skill "plan-ceo-review"`);
    expect(readFileSync(join(codexHome, 'skills/gstack-review/SKILL.md'), 'utf8')).toContain(`GSTACK_ROOT="${codexHome}/skills/gstack"`);
    expect(realpathSync(join(codexHome, 'skills/gstack/bin'))).toBe(realpathSync(join(src, 'bin')));
    const rows = registryRows(f);
    expect(rows.map(r => [r[0], r[8].startsWith(join(f.home, '.gstack/render/installs/'))]).sort()).toEqual([['claude', true], ['codex', true]]);
    for (const dir of ['.claude', '.codex']) expect(existsSync(join(f.home, dir)), dir).toBe(false);
  }, 120_000);
});
