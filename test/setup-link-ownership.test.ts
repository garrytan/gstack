/**
 * setup never links over, copies over, or deletes a skill it does not own
 * (#2119). The relink gate alone was not enough: link_claude_skill_dirs runs
 * BEFORE relink on every ./setup, and on Linux `ln -snf` replaces a user's
 * real SKILL.md with a symlink into gstack (on Windows: rm -rf + cp, then a
 * marker that makes the user's dir "ours" on the next flip). The reverse
 * mode-flip cleanup (cleanup_prefixed_claude_symlinks) kept a bare name-match
 * deletion and a `*gstack*` substring match. Same anchor-sliced convention as
 * test/setup-cleanup-orphans.test.ts.
 */
import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { runBashScript } from './helpers/bash-script';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const SETUP_SRC = fs.readFileSync(path.join(ROOT, 'setup'), 'utf-8');

function extractFn(name: string): string {
  const start = SETUP_SRC.indexOf(`${name}() {`);
  const end = SETUP_SRC.indexOf('\n}\n', start);
  if (start < 0 || end < 0) throw new Error(`function not found: ${name}`);
  return SETUP_SRC.slice(start, end + 2);
}
const HELPERS = [
  '_FOREIGN_SKIPPED_ENTRIES=()',
  '_link_skill_runtime_assets() { :; }',
  '_print_windows_copy_note_once() { :; }',
  extractFn('_link_or_copy'),
  `. "${path.join(ROOT, 'bin/gstack-skill-name.sh')}"`,
  extractFn('_gstack_link_target_abs'),
  extractFn('_gstack_target_is_ours'),
  extractFn('_claude_entry_is_ours'),
  extractFn('_claude_entry_is_foreign'),
  extractFn('_write_owned_marker'),
  extractFn('_gstack_generated_header'),
  extractFn('_claude_entry_owned_strongly'),
  extractFn('_backup_skill_md'),
  extractFn('_cleanup_weak_dir'),
  extractFn('_gstack_dir_only_links'),
  extractFn('_cleanup_linked_dir'),
  '_BACKED_UP_SKILL_MDS=()',
  '_SKILL_BACKUP_ROOT="$HOME/.gstack/backups/skills/test"',
].join('\n');

const FOREIGN = '---\nname: qa\ndescription: mine\n---\n# not gstack\n';
const GENERATED = (name: string) => `---\nname: ${name}\n---\n<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->\n<!-- Regenerate: bun run gen:skill-docs -->\n# ${name}\n`;

function mkTree(): { tmp: string; skills: string; payload: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-link-own-'));
  const skills = path.join(tmp, 'skills');
  const payload = path.join(skills, 'gstack');
  fs.mkdirSync(payload, { recursive: true });
  return { tmp, skills, payload };
}
function bash(lines: string[], tmp: string) {
  const r = runBashScript(lines.join('\n'), { timeout: 10_000, env: { PATH: process.env.PATH ?? '', HOME: tmp, GSTACK_USER_RENDER_DIR: path.join(tmp, 'no-render') } });
  // An extracted function calling a helper this harness forgot to extract must
  // fail loudly, not degrade into "foreign, skipped".
  if (/command not found/.test(r.stderr ?? '')) throw new Error(`harness drift (missing extracted helper):\n${r.stderr}`);
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe.skipIf(process.platform === 'win32')('setup: link_claude_skill_dirs never links over a foreign skill (#2119)', () => {
  for (const isWindows of ['0', '1'] as const) {
    test(`IS_WINDOWS=${isWindows}: a foreign real SKILL.md survives byte-identical, gets no marker, and gstack's goes to gstack-qa`, () => {
      const t = mkTree();
      try {
        fs.mkdirSync(path.join(t.payload, 'qa'));
        fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
        fs.mkdirSync(path.join(t.payload, 'ship'));
        fs.writeFileSync(path.join(t.payload, 'ship', 'SKILL.md'), GENERATED('ship'));
        fs.mkdirSync(path.join(t.skills, 'qa'));
        fs.writeFileSync(path.join(t.skills, 'qa', 'SKILL.md'), FOREIGN);
        const r = bash(['set -e', `IS_WINDOWS=${isWindows}`, 'SKILL_PREFIX=0', HELPERS,
          extractFn('link_claude_skill_dirs'),
          `link_claude_skill_dirs "${t.payload}" "${t.skills}"`,
          'echo "FOREIGN=${_FOREIGN_SKIPPED_ENTRIES[*]:-}"', 'echo "RENAMED=${_RENAMED_CLAUDE[*]:-}"'], t.tmp);
        expect(r.status).toBe(0);
        const md = path.join(t.skills, 'qa', 'SKILL.md');
        expect(fs.lstatSync(md).isSymbolicLink()).toBe(false);
        expect(fs.readFileSync(md, 'utf-8')).toBe(FOREIGN);
        expect(fs.existsSync(path.join(t.skills, 'qa', '.gstack-owned'))).toBe(false);
        expect(r.stdout).toContain('FOREIGN=\n');
        expect(r.stdout).toContain('RENAMED=gstack-qa\n');
        expect(fs.readFileSync(path.join(t.skills, 'gstack-qa', 'SKILL.md'), 'utf-8')).toBe(GENERATED('qa').replace('name: qa', 'name: gstack-qa'));
        // The other skill still links normally.
        expect(fs.existsSync(path.join(t.skills, 'ship', 'SKILL.md'))).toBe(true);
        expect(r.stdout).toContain('linked skills: gstack-qa ship');
      } finally {
        fs.rmSync(t.tmp, { recursive: true, force: true });
      }
    });
  }

  test('our own previous entry (symlink into the payload) is refreshed, not skipped', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'qa'));
      fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
      fs.mkdirSync(path.join(t.skills, 'qa'));
      fs.symlinkSync(path.join(t.payload, 'qa', 'SKILL.md'), path.join(t.skills, 'qa', 'SKILL.md'));
      const r = bash(['set -e', 'IS_WINDOWS=0', 'SKILL_PREFIX=0', HELPERS, extractFn('link_claude_skill_dirs'),
        `link_claude_skill_dirs "${t.payload}" "${t.skills}"`, 'echo "FOREIGN=${_FOREIGN_SKIPPED_ENTRIES[*]:-}"'], t.tmp);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('FOREIGN=\n');
      expect(fs.lstatSync(path.join(t.skills, 'qa', 'SKILL.md')).isSymbolicLink()).toBe(true);
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });

  test('the Windows marker records the owning payload path and a marked copy is ours on the next run', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'qa'));
      fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
      const first = bash(['set -e', 'IS_WINDOWS=1', 'SKILL_PREFIX=0', HELPERS, extractFn('link_claude_skill_dirs'),
        `link_claude_skill_dirs "${t.payload}" "${t.skills}"`], t.tmp);
      expect(first.status).toBe(0);
      const marker = path.join(t.skills, 'qa', '.gstack-owned');
      expect(fs.readFileSync(marker, 'utf-8').trim()).toBe(fs.realpathSync(t.payload));
      // Second run over our own copy: refreshed, not reported.
      const second = bash(['set -e', 'IS_WINDOWS=1', 'SKILL_PREFIX=0', HELPERS, extractFn('link_claude_skill_dirs'),
        `link_claude_skill_dirs "${t.payload}" "${t.skills}"`, 'echo "FOREIGN=${_FOREIGN_SKIPPED_ENTRIES[*]:-}"'], t.tmp);
      expect(second.stdout).toContain('FOREIGN=\n');
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === 'win32')('setup: _install_alias_skill_md never overwrites a foreign alias-named skill (#2119)', () => {
  test('a user skill named connect-chrome survives; a generated alias copy is refreshed', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'open-gstack-browser'));
      fs.writeFileSync(path.join(t.payload, 'open-gstack-browser', 'SKILL.md'), GENERATED('open-gstack-browser'));
      fs.mkdirSync(path.join(t.skills, 'connect-chrome'));
      fs.writeFileSync(path.join(t.skills, 'connect-chrome', 'SKILL.md'), FOREIGN);
      fs.mkdirSync(path.join(t.skills, 'gstack-connect-chrome'));
      fs.writeFileSync(path.join(t.skills, 'gstack-connect-chrome', 'SKILL.md'), GENERATED('gstack-connect-chrome').replace('# gstack-connect-chrome', '# old alias copy'));
      const r = bash(['set -e', 'IS_WINDOWS=0', `SOURCE_GSTACK_DIR="${t.payload}"`, HELPERS, extractFn('_install_alias_skill_md'),
        `_install_alias_skill_md "${t.payload}/open-gstack-browser/SKILL.md" "${t.skills}/connect-chrome" connect-chrome`,
        `_install_alias_skill_md "${t.payload}/open-gstack-browser/SKILL.md" "${t.skills}/gstack-connect-chrome" gstack-connect-chrome`,
        'echo "FOREIGN=${_FOREIGN_SKIPPED_ENTRIES[*]:-}"'], t.tmp);
      expect(r.status).toBe(0);
      expect(fs.readFileSync(path.join(t.skills, 'connect-chrome', 'SKILL.md'), 'utf-8')).toBe(FOREIGN);
      expect(r.stdout).toContain('FOREIGN=connect-chrome');
      expect(fs.readFileSync(path.join(t.skills, 'gstack-connect-chrome', 'SKILL.md'), 'utf-8')).toContain('name: gstack-connect-chrome');
      expect(fs.readFileSync(path.join(t.skills, 'gstack-connect-chrome', 'SKILL.md'), 'utf-8')).not.toContain('old alias copy');
      // A pre-existing alias directory is never stamped (we did not create it); a created one is.
      expect(fs.existsSync(path.join(t.skills, 'gstack-connect-chrome', '.gstack-owned'))).toBe(false);
      expect(fs.existsSync(path.join(t.skills, 'connect-chrome', '.gstack-owned'))).toBe(false);
      const created = bash(['set -e', 'IS_WINDOWS=0', `SOURCE_GSTACK_DIR="${t.payload}"`, HELPERS, extractFn('_install_alias_skill_md'),
        `_install_alias_skill_md "${t.payload}/open-gstack-browser/SKILL.md" "${t.skills}/fresh-alias" fresh-alias`], t.tmp);
      expect(created.status).toBe(0);
      expect(fs.readFileSync(path.join(t.skills, 'fresh-alias', '.gstack-owned'), 'utf-8').trim()).toBe(fs.realpathSync(t.payload));
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === 'win32')('setup: cleanup_prefixed_claude_symlinks proves provenance (#2119)', () => {
  function runFlip(isWindows: '0' | '1', plant: (skills: string, payload: string) => void) {
    const t = mkTree();
    fs.mkdirSync(path.join(t.payload, 'qa'));
    fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
    plant(t.skills, t.payload);
    const r = bash(['set -e', `IS_WINDOWS=${isWindows}`, extractFn('_gstack_link_target_abs'), extractFn('_gstack_target_is_ours'), extractFn('_gstack_dir_only_links'), extractFn('_cleanup_linked_dir'), extractFn('_gstack_generated_header'), extractFn('_claude_entry_owned_strongly'), extractFn('_claude_entry_is_ours'), extractFn('_claude_entry_is_foreign'), extractFn('_cleanup_weak_dir'), extractFn('_backup_skill_md'), `. "${path.join(ROOT, 'bin/gstack-skill-name.sh')}"`, '_BACKED_UP_SKILL_MDS=()', '_SKILL_BACKUP_ROOT="$HOME/.gstack/backups/skills/test"', extractFn('cleanup_prefixed_claude_symlinks'),
      `cleanup_prefixed_claude_symlinks "${t.payload}" "${t.skills}"`], t.tmp);
    const names = fs.readdirSync(t.skills).sort();
    fs.rmSync(t.tmp, { recursive: true, force: true });
    return { ...r, names };
  }

  test('Windows: a user-owned gstack-qa (no marker, not identical, no header) survives the prefix→flat flip', () => {
    const r = runFlip('1', (skills) => {
      fs.mkdirSync(path.join(skills, 'gstack-qa'));
      fs.writeFileSync(path.join(skills, 'gstack-qa', 'SKILL.md'), '---\nname: gstack-qa\n---\n# user-owned\n');
    });
    expect(r.status).toBe(0);
    expect(r.names).toEqual(['gstack', 'gstack-qa']);
    expect(r.stdout).toBe('');
  });

  test('Windows: marker, byte-identical, and generated-header copies are reaped', () => {
    const r = runFlip('1', (skills, payload) => {
      fs.mkdirSync(path.join(skills, 'gstack-qa'));
      fs.copyFileSync(path.join(payload, 'qa', 'SKILL.md'), path.join(skills, 'gstack-qa', 'SKILL.md'));
    });
    expect(r.names).toEqual(['gstack']);
    const m = runFlip('1', (skills) => {
      fs.mkdirSync(path.join(skills, 'gstack-qa'));
      fs.writeFileSync(path.join(skills, 'gstack-qa', 'SKILL.md'), '---\nname: gstack-qa\n---\n# stale\n');
      fs.writeFileSync(path.join(skills, 'gstack-qa', '.gstack-owned'), '');
    });
    expect(m.names).toEqual(['gstack']);
    const h = runFlip('1', (skills) => {
      fs.mkdirSync(path.join(skills, 'gstack-qa'));
      fs.writeFileSync(path.join(skills, 'gstack-qa', 'SKILL.md'), GENERATED('gstack-qa').replace('# gstack-qa', '# older render'));
    });
    expect(h.names).toEqual(['gstack']);
  });

  test('Windows: weak proof (banner, no marker) removes only SKILL.md; the user\'s other files and the directory survive', () => {
    const r = runFlip('1', (skills) => {
      fs.mkdirSync(path.join(skills, 'gstack-qa', 'my-templates'), { recursive: true });
      fs.writeFileSync(path.join(skills, 'gstack-qa', 'SKILL.md'), GENERATED('gstack-qa').replace('# gstack-qa', '# started from gstack, then customized'));
      fs.writeFileSync(path.join(skills, 'gstack-qa', 'my-templates', 'checklist.md'), '- mine\n');
    });
    expect(r.status).toBe(0);
    expect(r.names).toEqual(['gstack', 'gstack-qa']);
    expect(r.stdout).toContain('cleaned gstack-qa/SKILL.md');
    // Strong proof (marker) still removes the directory we created.
    const m = runFlip('1', (skills) => {
      fs.mkdirSync(path.join(skills, 'gstack-qa', 'sections'), { recursive: true });
      fs.writeFileSync(path.join(skills, 'gstack-qa', 'SKILL.md'), '# stale\n');
      fs.writeFileSync(path.join(skills, 'gstack-qa', 'sections', 'x.md'), 'x\n');
      fs.writeFileSync(path.join(skills, 'gstack-qa', '.gstack-owned'), '/payload\n');
    });
    expect(m.names).toEqual(['gstack']);
  });

  test('Windows: a ONE-line AUTO-GENERATED substring from another generator is not provenance — the entry survives', () => {
    const r = runFlip('1', (skills) => {
      fs.mkdirSync(path.join(skills, 'gstack-qa'));
      fs.writeFileSync(path.join(skills, 'gstack-qa', 'SKILL.md'), '---\nname: gstack-qa\n---\n<!-- AUTO-GENERATED from my-skill-builder -->\n# theirs\n');
    });
    expect(r.status).toBe(0);
    expect(r.names).toEqual(['gstack', 'gstack-qa']);
  });

  test('a SKILL.md symlink whose target merely CONTAINS the substring gstack is not reaped; an anchored gstack/ segment is', () => {
    const keep = runFlip('0', (skills) => {
      fs.mkdirSync(path.join(skills, 'gstack-qa'));
      fs.symlinkSync('../../archive/my-gstack-backup/SKILL.md', path.join(skills, 'gstack-qa', 'SKILL.md'));
    });
    expect(keep.names).toEqual(['gstack', 'gstack-qa']);
    const reap = runFlip('0', (skills) => {
      fs.mkdirSync(path.join(skills, 'gstack-qa'));
      fs.symlinkSync('../gstack/qa/SKILL.md', path.join(skills, 'gstack-qa', 'SKILL.md'));
    });
    expect(reap.names).toEqual(['gstack']);
    expect(reap.stdout).toContain('cleaned up prefixed entries: gstack-qa');
  });
});

describe.skipIf(process.platform === 'win32')('setup: weakly-proven files are moved aside, never overwritten (#2119 review)', () => {
  test('Linux linker: a customized banner copy is moved to the backup root before the symlink lands; an identical copy is not', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'qa'));
      fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
      fs.mkdirSync(path.join(t.payload, 'ship'));
      fs.writeFileSync(path.join(t.payload, 'ship', 'SKILL.md'), GENERATED('ship'));
      const custom = GENERATED('qa').replace('# qa', '# my qa, started from gstack');
      fs.mkdirSync(path.join(t.skills, 'qa'));
      fs.writeFileSync(path.join(t.skills, 'qa', 'SKILL.md'), custom);
      fs.mkdirSync(path.join(t.skills, 'ship'));
      fs.copyFileSync(path.join(t.payload, 'ship', 'SKILL.md'), path.join(t.skills, 'ship', 'SKILL.md'));
      const r = bash(['set -e', 'IS_WINDOWS=0', 'SKILL_PREFIX=0', HELPERS, extractFn('link_claude_skill_dirs'),
        `link_claude_skill_dirs "${t.payload}" "${t.skills}"`,
        'echo "BACKED=${_BACKED_UP_SKILL_MDS[*]:-}"'], t.tmp);
      expect(r.status).toBe(0);
      expect(fs.lstatSync(path.join(t.skills, 'qa', 'SKILL.md')).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(path.join(t.skills, 'ship', 'SKILL.md')).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(t.tmp, '.gstack', 'backups', 'skills', 'test', 'qa', 'SKILL.md'), 'utf-8')).toBe(custom);
      // Weakly-proven, pre-existing: no marker (it must never become deletable whole). Created dirs do get one.
      expect(fs.existsSync(path.join(t.skills, 'qa', '.gstack-owned'))).toBe(false);
      expect(fs.existsSync(path.join(t.tmp, '.gstack', 'backups', 'skills', 'test', 'ship'))).toBe(false);
      expect(r.stdout).toContain('BACKED=qa\n');
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });

  test('Windows flip: weak proof leaves the user\'s files in place', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'qa'));
      fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
      fs.mkdirSync(path.join(t.skills, 'gstack-qa', 'my-templates'), { recursive: true });
      fs.writeFileSync(path.join(t.skills, 'gstack-qa', 'SKILL.md'), GENERATED('gstack-qa'));
      fs.writeFileSync(path.join(t.skills, 'gstack-qa', 'my-templates', 'checklist.md'), '- mine\n');
      const r = bash(['set -e', 'IS_WINDOWS=1', extractFn('_gstack_link_target_abs'), extractFn('_gstack_target_is_ours'), extractFn('_gstack_dir_only_links'), extractFn('_cleanup_linked_dir'), extractFn('_gstack_generated_header'), extractFn('_claude_entry_owned_strongly'), extractFn('_claude_entry_is_ours'), extractFn('_claude_entry_is_foreign'), extractFn('_cleanup_weak_dir'), extractFn('_backup_skill_md'), `. "${path.join(ROOT, 'bin/gstack-skill-name.sh')}"`, '_BACKED_UP_SKILL_MDS=()', '_SKILL_BACKUP_ROOT="$HOME/.gstack/backups/skills/test"', extractFn('cleanup_prefixed_claude_symlinks'),
        `cleanup_prefixed_claude_symlinks "${t.payload}" "${t.skills}"`], t.tmp);
      expect(r.status).toBe(0);
      expect(fs.existsSync(path.join(t.skills, 'gstack-qa', 'SKILL.md'))).toBe(false);
      expect(fs.readFileSync(path.join(t.skills, 'gstack-qa', 'my-templates', 'checklist.md'), 'utf-8')).toBe('- mine\n');
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });

  test('_run_relink_quiet forwards relink\'s skipped and moved lines once, deduped against setup\'s own report', () => {
    const t = mkTree();
    try {
      const fake = path.join(t.tmp, 'fake-relink');
      fs.writeFileSync(fake, '#!/usr/bin/env bash\necho "linked 3 skills"\necho "  skipped qa: existing entry is not gstack-managed (foreign skill with the same name) — left untouched" >&2\necho "  skipped ship: existing entry is not gstack-managed (foreign skill with the same name) — left untouched" >&2\necho "Moved 1 pre-existing SKILL.md file(s) to /x before linking gstack\'s: review"\n');
      fs.chmodSync(fake, 0o755);
      const r = bash(['set -e', '_FOREIGN_SKIPPED_ENTRIES=(qa)', `GSTACK_RELINK="${fake}"`, 'INSTALL_SKILLS_DIR=/dev/null', 'SOURCE_GSTACK_DIR=/dev/null',
        extractFn('_run_relink_quiet'), '_run_relink_quiet', 'echo "FOREIGN=${_FOREIGN_SKIPPED_ENTRIES[*]:-}"'], t.tmp);
      expect(r.status).toBe(0);
      expect(r.stderr.match(/skipped ship/g)?.length).toBe(1);
      expect(r.stderr).not.toContain('skipped qa');
      expect(r.stderr).toContain('Moved 1 pre-existing');
      expect(r.stderr).not.toContain('linked 3 skills');
      expect(r.stdout).toContain('FOREIGN=qa ship\n');
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === 'win32')('setup: banner census, checkout naming, legacy linked dirs, markers (#2119 review)', () => {
  test('every generated SKILL.md in this tree passes _gstack_generated_header (four carry the banner past line 40)', () => {
    const files = fs.readdirSync(ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(ROOT, d.name, 'SKILL.md'))
      .concat([path.join(ROOT, 'SKILL.md')])
      .filter((f) => fs.existsSync(f) && fs.readFileSync(f, 'utf-8').includes('<!-- AUTO-GENERATED from'));
    expect(files.length).toBeGreaterThan(30);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-banner-census-'));
    try {
      const r = bash(['set -e', extractFn('_gstack_generated_header'),
        `for f in ${files.map((f) => `"${f}"`).join(' ')}; do _gstack_generated_header "$f" || echo "MISS $f"; done`], tmp);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('a link into a checkout named without a gstack segment is ours when the tree carries setup + VERSION + bin/', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'qa'));
      fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
      const other = path.join(t.tmp, 'gs-feature');
      fs.mkdirSync(path.join(other, 'qa'), { recursive: true });
      fs.mkdirSync(path.join(other, 'bin'));
      fs.writeFileSync(path.join(other, 'VERSION'), '1.0.0.0\n');
      fs.writeFileSync(path.join(other, 'setup'), '#!/bin/bash\n');
      fs.writeFileSync(path.join(other, 'bin', 'gstack-relink'), '#!/bin/bash\n');
      fs.writeFileSync(path.join(other, 'qa', 'SKILL.md'), GENERATED('qa'));
      fs.mkdirSync(path.join(t.skills, 'qa'));
      fs.symlinkSync(path.join(other, 'qa', 'SKILL.md'), path.join(t.skills, 'qa', 'SKILL.md'));
      // A hand-written skill repo that happens to carry VERSION + setup + bin/ is NOT a gstack tree.
      const mine = path.join(t.tmp, 'myskills');
      fs.mkdirSync(path.join(mine, 'ship'), { recursive: true });
      fs.mkdirSync(path.join(mine, 'bin'));
      fs.writeFileSync(path.join(mine, 'VERSION'), '0.1\n');
      fs.writeFileSync(path.join(mine, 'setup'), '#!/bin/bash\n');
      fs.writeFileSync(path.join(mine, 'ship', 'SKILL.md'), FOREIGN);
      fs.mkdirSync(path.join(t.payload, 'ship'));
      fs.writeFileSync(path.join(t.payload, 'ship', 'SKILL.md'), GENERATED('ship'));
      fs.mkdirSync(path.join(t.skills, 'ship'));
      fs.symlinkSync(path.join(mine, 'ship', 'SKILL.md'), path.join(t.skills, 'ship', 'SKILL.md'));
      const r = bash(['set -e', 'IS_WINDOWS=0', 'SKILL_PREFIX=0', HELPERS, extractFn('link_claude_skill_dirs'),
        `link_claude_skill_dirs "${t.payload}" "${t.skills}"`, 'echo "RENAMED=${_RENAMED_CLAUDE[*]:-}"'], t.tmp);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('RENAMED=gstack-ship\n');
      expect(fs.readlinkSync(path.join(t.skills, 'ship', 'SKILL.md'))).toBe(path.join(mine, 'ship', 'SKILL.md'));
      expect(fs.readlinkSync(path.join(t.skills, 'qa', 'SKILL.md'))).toBe(path.join(t.payload, 'qa', 'SKILL.md'));
      // Re-pointed, but the directory pre-existed: no marker (only directories we create get one).
      expect(fs.existsSync(path.join(t.skills, 'qa', '.gstack-owned'))).toBe(false);
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });

  test('Linux linker: a created directory gets the marker; a pre-existing unclaimed directory (user files, no SKILL.md) is linked into without one', () => {
    const t = mkTree();
    try {
      for (const n of ['qa', 'ship']) { fs.mkdirSync(path.join(t.payload, n)); fs.writeFileSync(path.join(t.payload, n, 'SKILL.md'), GENERATED(n)); }
      fs.mkdirSync(path.join(t.skills, 'ship'));
      fs.writeFileSync(path.join(t.skills, 'ship', 'notes.md'), 'mine\n');
      const r = bash(['set -e', 'IS_WINDOWS=0', 'SKILL_PREFIX=0', HELPERS, extractFn('link_claude_skill_dirs'),
        `link_claude_skill_dirs "${t.payload}" "${t.skills}"`, 'echo "FOREIGN=${_FOREIGN_SKIPPED_ENTRIES[*]:-}"'], t.tmp);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('FOREIGN=\n');
      expect(fs.existsSync(path.join(t.skills, 'qa', '.gstack-owned'))).toBe(true);
      expect(fs.lstatSync(path.join(t.skills, 'ship', 'SKILL.md')).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(t.skills, 'ship', '.gstack-owned'))).toBe(false);
      expect(fs.readFileSync(path.join(t.skills, 'ship', 'notes.md'), 'utf-8')).toBe('mine\n');
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });

  test('flip on a legacy linked dir (no marker): all-links dir removed whole; a dir with a user file keeps the file, loses our links', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'qa', 'sections'), { recursive: true });
      fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
      fs.mkdirSync(path.join(t.payload, 'ship'));
      fs.writeFileSync(path.join(t.payload, 'ship', 'SKILL.md'), GENERATED('ship'));
      for (const [name, src] of [['gstack-qa', 'qa'], ['gstack-ship', 'ship']] as const) {
        fs.mkdirSync(path.join(t.skills, name));
        fs.symlinkSync(path.join(t.payload, src, 'SKILL.md'), path.join(t.skills, name, 'SKILL.md'));
        fs.symlinkSync(path.join(t.payload, 'qa', 'sections'), path.join(t.skills, name, 'sections'));
      }
      fs.writeFileSync(path.join(t.skills, 'gstack-ship', 'my-notes.md'), 'keep\n');
      const r = bash(['set -e', 'IS_WINDOWS=0', extractFn('_gstack_link_target_abs'), extractFn('_gstack_target_is_ours'), extractFn('_gstack_dir_only_links'), extractFn('_cleanup_linked_dir'), extractFn('_gstack_generated_header'), extractFn('_claude_entry_owned_strongly'), extractFn('_claude_entry_is_ours'), extractFn('_claude_entry_is_foreign'), extractFn('_cleanup_weak_dir'), extractFn('_backup_skill_md'), `. "${path.join(ROOT, 'bin/gstack-skill-name.sh')}"`, '_BACKED_UP_SKILL_MDS=()', '_SKILL_BACKUP_ROOT="$HOME/.gstack/backups/skills/test"', extractFn('cleanup_prefixed_claude_symlinks'),
        `cleanup_prefixed_claude_symlinks "${t.payload}" "${t.skills}"`], t.tmp);
      expect(r.status).toBe(0);
      expect(fs.existsSync(path.join(t.skills, 'gstack-qa'))).toBe(false);
      expect(fs.existsSync(path.join(t.skills, 'gstack-ship', 'SKILL.md'))).toBe(false);
      expect(fs.existsSync(path.join(t.skills, 'gstack-ship', 'sections'))).toBe(false);
      expect(fs.readFileSync(path.join(t.skills, 'gstack-ship', 'my-notes.md'), 'utf-8')).toBe('keep\n');
      expect(r.stdout).toContain('cleaned gstack-ship/SKILL.md');
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === 'win32')('setup: cycle-3 hardening — assets, foreign dir links, failed backups, flip backups (#2119 review)', () => {
  const REAL_ASSETS = extractFn('_link_skill_runtime_assets');

  test('an unclaimed or weakly-owned directory keeps the user\'s same-named real assets; a created directory gets ours', () => {
    const t = mkTree();
    try {
      for (const n of ['qa', 'ship', 'review']) {
        fs.mkdirSync(path.join(t.payload, n, 'templates'), { recursive: true });
        fs.writeFileSync(path.join(t.payload, n, 'SKILL.md'), GENERATED(n));
        fs.writeFileSync(path.join(t.payload, n, 'templates', 'ours.md'), 'ours\n');
        fs.writeFileSync(path.join(t.payload, n, 'checklist.md'), 'ours\n');
      }
      // qa: unclaimed (no SKILL.md) with the user's templates/ and checklist.md
      fs.mkdirSync(path.join(t.skills, 'qa', 'templates'), { recursive: true });
      fs.writeFileSync(path.join(t.skills, 'qa', 'templates', 'mine.md'), 'mine\n');
      fs.writeFileSync(path.join(t.skills, 'qa', 'checklist.md'), 'my checklist\n');
      // ship: weakly owned (customized banner copy) with the user's templates/
      fs.mkdirSync(path.join(t.skills, 'ship', 'templates'), { recursive: true });
      fs.writeFileSync(path.join(t.skills, 'ship', 'SKILL.md'), GENERATED('ship').replace('# ship', '# customized'));
      fs.writeFileSync(path.join(t.skills, 'ship', 'templates', 'mine.md'), 'mine\n');
      const r = bash(['set -e', 'IS_WINDOWS=0', 'SKILL_PREFIX=0', HELPERS, REAL_ASSETS, extractFn('link_claude_skill_dirs'),
        `link_claude_skill_dirs "${t.payload}" "${t.skills}"`], t.tmp);
      expect(r.status).toBe(0);
      expect(fs.readFileSync(path.join(t.skills, 'qa', 'templates', 'mine.md'), 'utf-8')).toBe('mine\n');
      expect(fs.readFileSync(path.join(t.skills, 'qa', 'checklist.md'), 'utf-8')).toBe('my checklist\n');
      expect(fs.lstatSync(path.join(t.skills, 'qa', 'checklist.md')).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(t.skills, 'ship', 'templates', 'mine.md'), 'utf-8')).toBe('mine\n');
      expect(r.stderr).toContain('kept qa/templates');
      expect(r.stderr).toContain('kept qa/checklist.md');
      expect(r.stderr).toContain('kept ship/templates');
      // review: created by us → assets linked
      expect(fs.lstatSync(path.join(t.skills, 'review', 'templates')).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(path.join(t.skills, 'review', 'checklist.md')).isSymbolicLink()).toBe(true);
      // ship's customized SKILL.md was backed up, its assets kept, its checklist (absent before) linked
      expect(fs.existsSync(path.join(t.tmp, '.gstack', 'backups', 'skills', 'test', 'ship', 'SKILL.md'))).toBe(true);
      expect(fs.lstatSync(path.join(t.skills, 'ship', 'checklist.md')).isSymbolicLink()).toBe(true);
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });

  test('a foreign DIRECTORY symlink (target has no SKILL.md) is foreign, not unclaimed: the user\'s link survives', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'qa'));
      fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
      const userdir = path.join(t.tmp, 'userdir');
      fs.mkdirSync(userdir);
      fs.writeFileSync(path.join(userdir, 'notes.md'), 'mine\n');
      fs.symlinkSync(userdir, path.join(t.skills, 'qa'));
      const r = bash(['set -e', 'IS_WINDOWS=0', 'SKILL_PREFIX=0', HELPERS, extractFn('link_claude_skill_dirs'),
        `link_claude_skill_dirs "${t.payload}" "${t.skills}"`, 'echo "RENAMED=${_RENAMED_CLAUDE[*]:-}"'], t.tmp);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('RENAMED=gstack-qa\n');
      expect(fs.lstatSync(path.join(t.skills, 'qa')).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(path.join(t.skills, 'qa'))).toBe(userdir);
      expect(fs.existsSync(path.join(userdir, 'SKILL.md'))).toBe(false);
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });

  test('when the backup cannot be written, the customized file is left untouched and the entry is reported, never overwritten', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'qa'));
      fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
      const custom = GENERATED('qa').replace('# qa', '# customized');
      fs.mkdirSync(path.join(t.skills, 'qa'));
      fs.writeFileSync(path.join(t.skills, 'qa', 'SKILL.md'), custom);
      fs.writeFileSync(path.join(t.tmp, 'not-a-dir'), 'x');
      const r = bash(['set -e', 'IS_WINDOWS=0', 'SKILL_PREFIX=0', HELPERS, `_SKILL_BACKUP_ROOT="${t.tmp}/not-a-dir/backups"`, extractFn('link_claude_skill_dirs'),
        `link_claude_skill_dirs "${t.payload}" "${t.skills}"`, 'echo "FOREIGN=${_FOREIGN_SKIPPED_ENTRIES[*]:-}"'], t.tmp);
      expect(r.status).toBe(0);
      expect(fs.lstatSync(path.join(t.skills, 'qa', 'SKILL.md')).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(t.skills, 'qa', 'SKILL.md'), 'utf-8')).toBe(custom);
      expect(r.stderr).toContain('could not back up');
      expect(r.stdout).toContain('FOREIGN=qa\n');
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });

  test('Windows flip: a customized banner copy is moved to the backup root, not deleted; an alias-shaped copy (only name: differs) is just removed', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'qa'));
      fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
      fs.mkdirSync(path.join(t.payload, 'ship'));
      fs.writeFileSync(path.join(t.payload, 'ship', 'SKILL.md'), GENERATED('ship'));
      const custom = GENERATED('gstack-qa').replace('# gstack-qa', '# customized on windows');
      fs.mkdirSync(path.join(t.skills, 'gstack-qa'));
      fs.writeFileSync(path.join(t.skills, 'gstack-qa', 'SKILL.md'), custom);
      fs.mkdirSync(path.join(t.skills, 'gstack-ship'));
      fs.writeFileSync(path.join(t.skills, 'gstack-ship', 'SKILL.md'), GENERATED('ship').replace('name: ship', 'name: gstack-ship'));
      const r = bash(['set -e', 'IS_WINDOWS=1', HELPERS, extractFn('cleanup_prefixed_claude_symlinks'),
        `cleanup_prefixed_claude_symlinks "${t.payload}" "${t.skills}"`], t.tmp);
      expect(r.status).toBe(0);
      expect(fs.existsSync(path.join(t.skills, 'gstack-qa'))).toBe(false);
      expect(fs.readFileSync(path.join(t.tmp, '.gstack', 'backups', 'skills', 'test', 'gstack-qa', 'SKILL.md'), 'utf-8')).toBe(custom);
      expect(fs.existsSync(path.join(t.skills, 'gstack-ship'))).toBe(false);
      expect(fs.existsSync(path.join(t.tmp, '.gstack', 'backups', 'skills', 'test', 'gstack-ship'))).toBe(false);
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });

  test('a legacy linked dir holding the user\'s OWN symlink is mixed: our links go, theirs stays, the dir stays', () => {
    const t = mkTree();
    try {
      fs.mkdirSync(path.join(t.payload, 'qa', 'sections'), { recursive: true });
      fs.writeFileSync(path.join(t.payload, 'qa', 'SKILL.md'), GENERATED('qa'));
      fs.mkdirSync(path.join(t.skills, 'gstack-qa'));
      fs.symlinkSync(path.join(t.payload, 'qa', 'SKILL.md'), path.join(t.skills, 'gstack-qa', 'SKILL.md'));
      fs.symlinkSync(path.join(t.payload, 'qa', 'sections'), path.join(t.skills, 'gstack-qa', 'sections'));
      fs.writeFileSync(path.join(t.tmp, 'my-notes.md'), 'mine\n');
      fs.symlinkSync(path.join(t.tmp, 'my-notes.md'), path.join(t.skills, 'gstack-qa', 'notes.md'));
      const r = bash(['set -e', 'IS_WINDOWS=0', HELPERS, extractFn('cleanup_prefixed_claude_symlinks'),
        `cleanup_prefixed_claude_symlinks "${t.payload}" "${t.skills}"`], t.tmp);
      expect(r.status).toBe(0);
      expect(fs.existsSync(path.join(t.skills, 'gstack-qa', 'SKILL.md'))).toBe(false);
      expect(fs.existsSync(path.join(t.skills, 'gstack-qa', 'sections'))).toBe(false);
      expect(fs.readlinkSync(path.join(t.skills, 'gstack-qa', 'notes.md'))).toBe(path.join(t.tmp, 'my-notes.md'));
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });
});

// Value: protects=an upgrade leaves no link to a file the new release no longer ships (gstack-ship/DRIVER.md, design-html/vendor) and touches nothing a person put beside it;
//   fails_when=a dead gstack link stays in a skill folder or a host runtime root, or a person's file, dead link or folder is removed;
//   why_new=the other cases remove whole retired skills, not one file of a skill that stays; seam=none; no_claim=real copies on Windows
describe.skipIf(process.platform === 'win32')('setup: links to files this release no longer has are removed', () => {
  const gone = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false }) === undefined;

  test('in a skill folder: gstack-ship/DRIVER.md goes, a render section goes with its emptied folder, a person\'s own links stay', () => {
    const t = mkTree();
    try {
      const src = path.join(t.payload, 'ship');
      const dst = path.join(t.skills, 'gstack-ship');
      const render = path.join(t.tmp, 'render', 'ship');
      for (const d of [path.join(src, 'references'), path.join(dst, 'sections'), path.join(dst, 'mine'), render]) fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(src, 'SKILL.md'), GENERATED('gstack-ship'));
      fs.writeFileSync(path.join(src, 'references', 'a.md'), 'a\n');
      fs.symlinkSync(path.join(src, 'SKILL.md'), path.join(dst, 'SKILL.md'));
      fs.symlinkSync(path.join(src, 'DRIVER.md'), path.join(dst, 'DRIVER.md'));
      fs.symlinkSync(path.join(render, 'sections', 'old.md'), path.join(dst, 'sections', 'old.md'));
      fs.symlinkSync(path.join(t.tmp, 'unmounted', 'notes.md'), path.join(dst, 'notes.md'));
      fs.symlinkSync(path.join(src, 'DRIVER.md'), path.join(dst, 'mine', 'driver-link.md'));
      const r = bash(['set -e', 'IS_WINDOWS=0', extractFn('_link_or_copy'), extractFn('_link_skill_runtime_assets'),
        `_link_skill_runtime_assets "${src}" "${dst}" 1 "${render}"`], t.tmp);
      expect(r.status, r.stderr).toBe(0);
      expect(gone(path.join(dst, 'DRIVER.md'))).toBe(true);
      expect(gone(path.join(dst, 'sections'))).toBe(true);
      expect(gone(path.join(dst, 'notes.md'))).toBe(false);
      expect(gone(path.join(dst, 'mine', 'driver-link.md'))).toBe(false);
      expect(fs.readFileSync(path.join(dst, 'references', 'a.md'), 'utf8')).toBe('a\n');
      expect(fs.existsSync(path.join(dst, 'SKILL.md'))).toBe(true);
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });

  test('in a host runtime root: design-html/vendor and a removed skill\'s file go, a folder with a person\'s file stays', () => {
    const t = mkTree();
    try {
      const root = path.join(t.tmp, 'host', 'gstack');
      for (const d of ['design-html', 'old-skill']) fs.mkdirSync(path.join(root, d), { recursive: true });
      fs.writeFileSync(path.join(t.payload, 'VERSION'), '9.9.9.9\n');
      fs.symlinkSync(path.join(t.payload, 'design-html', 'vendor'), path.join(root, 'design-html', 'vendor'));
      fs.symlinkSync(path.join(t.payload, 'old-skill', 'list.md'), path.join(root, 'old-skill', 'list.md'));
      fs.writeFileSync(path.join(root, 'old-skill', 'notes.md'), 'mine\n');
      fs.symlinkSync(path.join(t.tmp, 'unmounted'), path.join(root, 'elsewhere'));
      const r = bash(['set -e', 'IS_WINDOWS=0', extractFn('_link_or_copy'), extractFn('_link_runtime_dists'),
        `_link_runtime_dists "${t.payload}" "${root}"`], t.tmp);
      expect(r.status, r.stderr).toBe(0);
      expect(gone(path.join(root, 'design-html'))).toBe(true);
      expect(fs.readdirSync(path.join(root, 'old-skill'))).toEqual(['notes.md']);
      expect(gone(path.join(root, 'elsewhere'))).toBe(false);
      expect(fs.readFileSync(path.join(root, 'VERSION'), 'utf8')).toBe('9.9.9.9\n');
    } finally {
      fs.rmSync(t.tmp, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === 'win32')('setup --status: ignores non-gstack skills and placeholder tokens while failing closed on owned broken links (#5624)', () => {
  interface StatusFixture {
    tmp: string;
    home: string;
    state: string;
    src: string;
    claudeDest: string;
    claudeRoot: string;
    codexDest: string;
    codexRoot: string;
  }

  function mkStatusFixture(): StatusFixture {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-status-own-'));
    const home = path.join(tmp, 'home');
    const state = path.join(tmp, 'state');
    const src = path.join(tmp, 'checkout');
    const claudeDest = path.join(home, '.claude', 'skills');
    const claudeRoot = path.join(claudeDest, 'gstack');
    const codexDest = path.join(home, '.codex', 'skills');
    const codexRoot = path.join(codexDest, 'gstack');

    fs.mkdirSync(path.join(src, 'qa', 'sections'), { recursive: true });
    fs.mkdirSync(path.join(src, '.agents', 'skills', 'gstack-qa', 'sections'), { recursive: true });
    fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(src, 'VERSION'), '1.113.0.0\n');
    fs.writeFileSync(path.join(src, 'setup'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(src, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(src, 'SKILL.md'), GENERATED('gstack'));
    fs.writeFileSync(path.join(src, 'qa', 'SKILL.md'), GENERATED('qa') + '**STOP.** Read `sections/scope.md` before continuing.\n');
    fs.writeFileSync(path.join(src, 'qa', 'sections', 'scope.md'), '# scope\n');
    fs.writeFileSync(path.join(src, '.agents', 'skills', 'gstack-qa', 'SKILL.md'), GENERATED('gstack-qa') + '**STOP.** Read `sections/scope.md` before continuing.\n');
    fs.writeFileSync(path.join(src, '.agents', 'skills', 'gstack-qa', 'sections', 'scope.md'), '# codex scope\n');

    // Claude install: router is a real file at claudeRoot/SKILL.md; owned skill qa has symlinked SKILL.md + sections + .gstack-owned.
    fs.mkdirSync(claudeRoot, { recursive: true });
    fs.writeFileSync(path.join(claudeRoot, 'SKILL.md'), GENERATED('gstack'));
    fs.mkdirSync(path.join(claudeDest, 'qa'), { recursive: true });
    fs.symlinkSync(path.join(src, 'qa', 'SKILL.md'), path.join(claudeDest, 'qa', 'SKILL.md'));
    fs.symlinkSync(path.join(src, 'qa', 'sections'), path.join(claudeDest, 'qa', 'sections'));
    fs.writeFileSync(path.join(claudeDest, 'qa', '.gstack-owned'), fs.realpathSync(src) + '\n');

    // Codex install: router is a real file at codexRoot/SKILL.md; owned skill gstack-qa is a dir symlink (with trailing slash like setup creates).
    fs.mkdirSync(codexRoot, { recursive: true });
    fs.writeFileSync(path.join(codexRoot, 'SKILL.md'), GENERATED('gstack'));
    fs.symlinkSync(path.join(src, '.agents', 'skills', 'gstack-qa') + '/', path.join(codexDest, 'gstack-qa'));

    fs.mkdirSync(state, { recursive: true });
    const rows = [
      ['claude', 'global', '-', claudeDest, claudeRoot, src, '1.113.0.0', 'false', 'committed', '2026-12-18T00:00:00Z'].join('\t'),
      ['codex', 'global', '-', codexDest, codexRoot, src, '1.113.0.0', 'true', 'committed', '2026-12-18T00:00:00Z'].join('\t'),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(state, 'installs.tsv'), rows);

    return { tmp, home, state, src, claudeDest, claudeRoot, codexDest, codexRoot };
  }

  function runStatus(f: StatusFixture, extraEnv: Record<string, string> = {}) {
    const r = spawnSync('bash', [path.join(ROOT, 'setup'), '--status'], {
      cwd: f.home,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: f.home,
        GSTACK_STATE_ROOT: f.state,
        CLAUDE_CONFIG_DIR: path.join(f.home, '.claude'),
        CODEX_HOME: path.join(f.home, '.codex'),
        ...extraEnv,
      },
    });
    return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  test('non-gstack user skills (plain, colliding gstack-* name, symlinked outside gstack, or foreign single-line AUTO-GENERATED) with placeholder or broken links do not fail --status', () => {
    const f = mkStatusFixture();
    try {
      // Exact #5624 repro: user skills in Claude and Codex dirs with placeholder tokens and broken paths.
      fs.mkdirSync(path.join(f.claudeDest, 'my-gemini-helper'), { recursive: true });
      fs.writeFileSync(
        path.join(f.claudeDest, 'my-gemini-helper', 'SKILL.md'),
        '---\nname: my-gemini-helper\n---\nRead `~/.gemini/config/skills/gstack-<name>/SKILL.md` with `read_file`, follow it\nRead `~/.nonexistent/other/SKILL.md`\n',
      );
      fs.mkdirSync(path.join(f.codexDest, 'gstack-my-custom'), { recursive: true });
      fs.writeFileSync(
        path.join(f.codexDest, 'gstack-my-custom', 'SKILL.md'),
        '---\nname: gstack-my-custom\n---\n<!-- AUTO-GENERATED from my-skill-builder -->\nRead `~/.gemini/config/skills/gstack-<name>/SKILL.md` with `read_file`\n**STOP.** Read `sections/does-not-exist.md`\n',
      );
      // Symlinked user skill pointing outside gstack (even if its body carries a broken link).
      const externalSkill = path.join(f.tmp, 'dotfiles', 'ext-skill');
      fs.mkdirSync(externalSkill, { recursive: true });
      fs.writeFileSync(
        path.join(externalSkill, 'SKILL.md'),
        '---\nname: ext-skill\n---\nRead `/definitely/missing/SKILL.md`\n',
      );
      fs.symlinkSync(externalSkill, path.join(f.codexDest, 'ext-skill'));
      fs.mkdirSync(path.join(f.claudeDest, 'ext-file-skill'), { recursive: true });
      fs.symlinkSync(path.join(externalSkill, 'SKILL.md'), path.join(f.claudeDest, 'ext-file-skill', 'SKILL.md'));

      const r = runStatus(f);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stderr).not.toContain('broken section links');
      expect(r.stdout).toContain('claude global: router is a real file; section links: 1 checked, all resolve');
      expect(r.stdout).toContain('codex global: router is a real file; section links: 1 checked, all resolve');
    } finally {
      fs.rmSync(f.tmp, { recursive: true, force: true });
    }
  });

  test('prose placeholder tokens containing < or > inside gstack-owned skills are skipped while real links still resolve', () => {
    const f = mkStatusFixture();
    try {
      fs.writeFileSync(
        path.join(f.src, 'qa', 'SKILL.md'),
        GENERATED('qa')
          + '**STOP.** Read `sections/scope.md` before continuing.\n'
          + 'Example: Read `~/.gemini/config/skills/gstack-<name>/SKILL.md` with `read_file`.\n'
          + 'Template: Read `$GSTACK_ROOT/<skill>/SKILL.md` or Read `<dir>/sections/foo.md`.\n'
          + 'Relative template: Read `sections/foo.md` relative to the installed `<skill>` SKILL.md directory.\n',
      );
      const r = runStatus(f);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain('claude global: router is a real file; section links: 1 checked, all resolve');
    } finally {
      fs.rmSync(f.tmp, { recursive: true, force: true });
    }
  });

  test('fail-closed: real broken section links and $GSTACK_ROOT links inside gstack-owned skills (symlinked, copied, harness, router) still fail with exit 1', () => {
    // 1. Owned Claude skill with both a placeholder and a real broken $GSTACK_ROOT link on the same line.
    const f1 = mkStatusFixture();
    try {
      fs.writeFileSync(
        path.join(f1.src, 'qa', 'SKILL.md'),
        GENERATED('qa')
          + '**STOP.** Read `sections/scope.md` before continuing.\n'
          + 'Read `~/.gemini/config/skills/gstack-<name>/SKILL.md` then Read `$GSTACK_ROOT/missing-skill/SKILL.md`\n',
      );
      const r = runStatus(f1);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('broken section links');
      expect(r.stdout).toContain('section links: 1 of 2 broken (first: qa/SKILL.md names $GSTACK_ROOT/missing-skill/SKILL.md)');
    } finally {
      fs.rmSync(f1.tmp, { recursive: true, force: true });
    }

    // 2. Owned Codex symlinked skill with a broken link in sections/*.md.
    const f2 = mkStatusFixture();
    try {
      fs.writeFileSync(
        path.join(f2.src, '.agents', 'skills', 'gstack-qa', 'sections', 'scope.md'),
        'Read `$GSTACK_ROOT/missing-doc/SKILL.md`\n',
      );
      const r = runStatus(f2);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('gstack-qa/sections/scope.md names $GSTACK_ROOT/missing-doc/SKILL.md');
    } finally {
      fs.rmSync(f2.tmp, { recursive: true, force: true });
    }

    // 3. Owned real-file copies (Windows/Kiro gen-skill-docs banner and OpenClaw/Hermes harness banner) still fail closed.
    const f3 = mkStatusFixture();
    try {
      fs.mkdirSync(path.join(f3.claudeDest, 'gstack-copied'), { recursive: true });
      fs.writeFileSync(
        path.join(f3.claudeDest, 'gstack-copied', 'SKILL.md'),
        GENERATED('gstack-copied') + 'Read `$GSTACK_ROOT/absent/SKILL.md`\n',
      );
      fs.mkdirSync(path.join(f3.codexDest, 'gstack-harness-entry'), { recursive: true });
      fs.writeFileSync(
        path.join(f3.codexDest, 'gstack-harness-entry', 'SKILL.md'),
        '---\nname: gstack-harness-entry\n---\n<!-- AUTO-GENERATED by gstack-harness register: rerun it instead of editing -->\nRead `/no/such/full/SKILL.md`\n',
      );
      const r = runStatus(f3);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('gstack-copied/SKILL.md names $GSTACK_ROOT/absent/SKILL.md');
      expect(r.stdout).toContain('gstack-harness-entry/SKILL.md names /no/such/full/SKILL.md');
    } finally {
      fs.rmSync(f3.tmp, { recursive: true, force: true });
    }

    // 4. Registered install root router ($root/SKILL.md) still fails closed on a broken link.
    const f4 = mkStatusFixture();
    try {
      fs.writeFileSync(
        path.join(f4.claudeRoot, 'SKILL.md'),
        '---\nname: gstack\n---\nRead `$GSTACK_ROOT/missing-router-target/SKILL.md`\n',
      );
      const r = runStatus(f4);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('gstack/SKILL.md names $GSTACK_ROOT/missing-router-target/SKILL.md');
    } finally {
      fs.rmSync(f4.tmp, { recursive: true, force: true });
    }
  });

  test('relative SKILL.md symlinks without .gstack-owned, symlinked skills dir, CDPATH, and dangling .. traversal resolve physically', () => {
    const f = mkStatusFixture();
    try {
      // Remove .gstack-owned so ownership relies strictly on the relative SKILL.md symlink.
      fs.unlinkSync(path.join(f.claudeDest, 'qa', '.gstack-owned'));
      fs.unlinkSync(path.join(f.claudeDest, 'qa', 'SKILL.md'));
      fs.symlinkSync(path.relative(path.join(f.claudeDest, 'qa'), path.join(f.src, 'qa', 'SKILL.md')), path.join(f.claudeDest, 'qa', 'SKILL.md'));

      // External skill via relative symlink and sibling-prefix dir (${src}-other/ext) must be skipped.
      const siblingExt = `${f.src}-other/ext`;
      fs.mkdirSync(siblingExt, { recursive: true });
      fs.writeFileSync(path.join(siblingExt, 'SKILL.md'), '---\nname: ext\n---\nRead `/no/such/sibling/SKILL.md`\n');
      fs.mkdirSync(path.join(f.claudeDest, 'ext-rel'), { recursive: true });
      fs.symlinkSync(path.relative(path.join(f.claudeDest, 'ext-rel'), path.join(siblingExt, 'SKILL.md')), path.join(f.claudeDest, 'ext-rel', 'SKILL.md'));

      // External dir symlink whose target contains a stale/copied .gstack-owned must still be skipped (-L before -f).
      const copiedOwned = path.join(f.tmp, 'dotfiles', 'stale-owned');
      fs.mkdirSync(copiedOwned, { recursive: true });
      fs.writeFileSync(path.join(copiedOwned, '.gstack-owned'), f.src + '\n');
      fs.writeFileSync(path.join(copiedOwned, 'SKILL.md'), '---\nname: stale-owned\n---\nRead `/missing/foreign/SKILL.md`\n');
      fs.symlinkSync(copiedOwned, path.join(f.claudeDest, 'stale-owned'));

      // Dangling SKILL.md symlink with .. traversal under $src must not claim external sections/*.md.
      fs.mkdirSync(path.join(f.claudeDest, 'dangling-ext', 'sections'), { recursive: true });
      fs.symlinkSync(path.join(f.src, 'nonexistent', '..', '..', 'dotfiles', 'ext', 'SKILL.md'), path.join(f.claudeDest, 'dangling-ext', 'SKILL.md'));
      fs.writeFileSync(path.join(f.claudeDest, 'dangling-ext', 'sections', 'helper.md'), 'Read `/missing/dangling/SKILL.md`\n');

      // Healthy owned qa + all foreign cases pass cleanly.
      const ok = runStatus(f, { CDPATH: `:${f.tmp}` });
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      expect(ok.stdout).toContain('claude global: router is a real file; section links: 1 checked, all resolve');

      // Symlinked skills directory (~/.claude/skills -> dotfiles/claude/skills) with a relative symlink
      // where the logical path (~/gstack/...) also exists must resolve physically via cd -P.
      const physSkills = path.join(f.tmp, 'dotfiles', 'claude', 'skills');
      fs.mkdirSync(path.join(physSkills, 'gstack'), { recursive: true });
      fs.writeFileSync(path.join(physSkills, 'gstack', 'SKILL.md'), GENERATED('gstack'));
      fs.mkdirSync(path.join(physSkills, 'qa'), { recursive: true });
      const physCheckout = path.join(f.tmp, 'dotfiles', 'gstack');
      fs.mkdirSync(path.join(physCheckout, 'qa'), { recursive: true });
      fs.writeFileSync(path.join(physCheckout, 'qa', 'SKILL.md'), '---\nname: qa\n---\nRead `$GSTACK_ROOT/broken-phys-rel/SKILL.md`\n');
      fs.symlinkSync('../../../gstack/qa/SKILL.md', path.join(physSkills, 'qa', 'SKILL.md'));
      // Decoy directory at the logical '..' resolution path so logical cd would hit the wrong place.
      fs.mkdirSync(path.join(f.home, 'gstack', 'qa'), { recursive: true });
      const symDest = path.join(f.home, '.claude', 'sym-skills');
      fs.symlinkSync(physSkills, symDest);
      const symRows = [
        ['claude', 'global', '-', symDest, path.join(symDest, 'gstack'), physCheckout, '1.113.0.0', 'false', 'committed', '2026-12-18T00:00:00Z'].join('\t'),
      ].join('\n') + '\n';
      const origTsv = fs.readFileSync(path.join(f.state, 'installs.tsv'), 'utf8');
      fs.writeFileSync(path.join(f.state, 'installs.tsv'), symRows);
      const symRes = runStatus(f, { CDPATH: `:${f.tmp}` });
      expect(symRes.status).toBe(1);
      expect(symRes.stdout).toContain('qa/SKILL.md names $GSTACK_ROOT/broken-phys-rel/SKILL.md');
      fs.writeFileSync(path.join(f.state, 'installs.tsv'), origTsv);

      // Breaking the owned relative-symlinked qa skill fails closed.
      fs.writeFileSync(
        path.join(f.src, 'qa', 'SKILL.md'),
        GENERATED('qa') + 'Read `$GSTACK_ROOT/broken-rel-owned/SKILL.md`\n',
      );
      const broken = runStatus(f, { CDPATH: `:${f.tmp}` });
      expect(broken.status).toBe(1);
      expect(broken.stdout).toContain('qa/SKILL.md names $GSTACK_ROOT/broken-rel-owned/SKILL.md');
    } finally {
      fs.rmSync(f.tmp, { recursive: true, force: true });
    }
  });

  test('render-dir, GSTACK_USER_RENDER_DIR, project-vendored checkout, and legacy whole-dir Claude symlink fail closed on broken links', () => {
    const f = mkStatusFixture();
    try {
      // 1. Column-9 render dir and GSTACK_USER_RENDER_DIR skills fail closed.
      const col9Render = path.join(f.tmp, 'render-col9');
      const userRender = path.join(f.tmp, 'render-user');
      fs.mkdirSync(path.join(col9Render, 'review'), { recursive: true });
      fs.mkdirSync(path.join(userRender, 'ship'), { recursive: true });
      fs.writeFileSync(path.join(col9Render, 'review', 'SKILL.md'), '---\nname: review\n---\nRead `$GSTACK_ROOT/broken-col9/SKILL.md`\n');
      fs.writeFileSync(path.join(userRender, 'ship', 'SKILL.md'), '---\nname: ship\n---\nRead `$GSTACK_ROOT/broken-user-render/SKILL.md`\n');
      fs.mkdirSync(path.join(f.claudeDest, 'review'), { recursive: true });
      fs.symlinkSync(path.join(col9Render, 'review', 'SKILL.md'), path.join(f.claudeDest, 'review', 'SKILL.md'));
      fs.mkdirSync(path.join(f.claudeDest, 'ship'), { recursive: true });
      fs.symlinkSync(path.join(userRender, 'ship', 'SKILL.md'), path.join(f.claudeDest, 'ship', 'SKILL.md'));

      // 2. Project-vendored checkout (<proj>/.agents/skills/gstack/.agents/skills/gstack-vendored) with different registry src.
      const vendoredRoot = path.join(f.tmp, 'proj', '.agents', 'skills', 'gstack');
      fs.mkdirSync(path.join(vendoredRoot, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(vendoredRoot, '.agents', 'skills', 'gstack-vendored'), { recursive: true });
      fs.writeFileSync(path.join(vendoredRoot, 'VERSION'), '1.113.0.0\n');
      fs.writeFileSync(path.join(vendoredRoot, 'setup'), '#!/usr/bin/env bash\n');
      fs.writeFileSync(path.join(vendoredRoot, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
      fs.writeFileSync(
        path.join(vendoredRoot, '.agents', 'skills', 'gstack-vendored', 'SKILL.md'),
        '---\nname: gstack-vendored\n---\nRead `$GSTACK_ROOT/broken-vendored/SKILL.md`\n',
      );
      fs.symlinkSync(path.join(vendoredRoot, '.agents', 'skills', 'gstack-vendored'), path.join(f.codexDest, 'gstack-vendored'));

      // 3. Legacy whole-directory Claude symlink pointing into an alternate gstack checkout.
      const altCheckout = path.join(f.tmp, 'alt-checkout');
      fs.mkdirSync(path.join(altCheckout, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(altCheckout, 'legacy-qa'), { recursive: true });
      fs.writeFileSync(path.join(altCheckout, 'VERSION'), '1.113.0.0\n');
      fs.writeFileSync(path.join(altCheckout, 'setup'), '#!/usr/bin/env bash\n');
      fs.writeFileSync(path.join(altCheckout, 'bin', 'gstack-relink'), '#!/usr/bin/env bash\n');
      fs.writeFileSync(
        path.join(altCheckout, 'legacy-qa', 'SKILL.md'),
        '---\nname: legacy-qa\n---\nRead `$GSTACK_ROOT/broken-legacy-dir/SKILL.md`\n',
      );
      fs.symlinkSync(path.join(altCheckout, 'legacy-qa'), path.join(f.claudeDest, 'legacy-qa'));

      // Update Claude registry row to include column-9 render dir.
      const rows = [
        ['claude', 'global', '-', f.claudeDest, f.claudeRoot, f.src, '1.113.0.0', 'false', col9Render, '2026-12-18T00:00:00Z'].join('\t'),
        ['codex', 'global', '-', f.codexDest, f.codexRoot, f.src, '1.113.0.0', 'true', 'committed', '2026-12-18T00:00:00Z'].join('\t'),
      ].join('\n') + '\n';
      fs.writeFileSync(path.join(f.state, 'installs.tsv'), rows);

      const r = runStatus(f, { GSTACK_USER_RENDER_DIR: userRender });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('claude global: router is a real file; section links: 3 of 4 broken');
      expect(r.stdout).toContain('codex global: router is a real file; section links: 1 of 2 broken (first: gstack-vendored/SKILL.md names $GSTACK_ROOT/broken-vendored/SKILL.md)');
    } finally {
      fs.rmSync(f.tmp, { recursive: true, force: true });
    }
  });
});

