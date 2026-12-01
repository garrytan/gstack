/**
 * /learn taste writes DESIGN.md all-or-nothing (GST-4409 PR 5). These tests run
 * the exact bash blocks the generated learn/sections/taste.md ships, against the
 * repo's own gstack-design-md, so the promise "a failed check leaves every file
 * untouched" is tested on the shipped commands rather than on a copy of them.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const SECTION = fs.readFileSync(path.join(ROOT, 'learn', 'sections', 'taste.md'), 'utf8');

function bashBlock(marker: string): string {
  const blocks = [...SECTION.matchAll(/^( *)\x60\x60\x60bash\n([\s\S]*?)^\1\x60\x60\x60$/gm)]
    .map(m => m[2].split('\n').map(line => line.slice(m[1].length)).join('\n'));
  const hits = blocks.filter(b => b.includes(marker));
  expect(hits, marker).toHaveLength(1);
  return hits[0].replaceAll('~/.claude/skills/gstack/bin/', path.join(ROOT, 'bin') + '/');
}

const PREPARE = bashBlock('TASTE_CANDIDATE:');
const WRITE = bashBlock('TASTE_WRITTEN');

const SPEC = '---\nname: Acme\ncolors:\n  primary: "#1F6FEB"\n---\n\n## Overview\n\nCalm, dense tools.\n\n## Do\'s and Don\'ts\n\n- Do use the 8px grid.\n';
const LEGACY = '# Design System\n\n## Product Context\n\nA ledger.\n\n## Typography\n\nInter.\n\n## Decisions Log\n\n| Date | Decision | Rationale |\n|------|----------|-----------|\n';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-'));
  dirs.push(dir);
  return dir;
}

const stateRoot = (cwd: string) => cwd + '-state';

function run(cwd: string, script: string): string {
  const res = Bun.spawnSync(['bash', '-c', script], { cwd, env: { ...process.env, GSTACK_STATE_ROOT: stateRoot(cwd) }, timeout: 60_000 });
  expect(res.exitCode, res.stderr.toString()).toBe(0);
  return res.stdout.toString();
}

function prepare(cwd: string, convert = false): { cand: string; target: string } {
  dirs.push(stateRoot(cwd));
  expect(PREPARE).toContain('CONVERT="no"');
  const out = run(cwd, convert ? PREPARE.replace('CONVERT="no"', 'CONVERT="yes"') : PREPARE);
  const cand = out.match(/^TASTE_CANDIDATE: (.+)$/m)![1];
  const target = out.match(/^TASTE_TARGET: (.+)$/m)![1];
  expect(cand.startsWith(stateRoot(cwd) + path.sep)).toBe(true);
  expect(fs.statSync(path.dirname(cand)).mode & 0o777).toBe(0o700);
  return { cand, target };
}

function write(cwd: string, _cand: string, _target: string, want = 'spec'): string {
  expect(WRITE).toContain('WANT="spec"');
  return run(cwd, WRITE.replace('WANT="spec"', 'WANT=' + JSON.stringify(want)));
}

describe.skipIf(process.platform === 'win32')('/learn taste DESIGN.md write (shipped bash)', () => {
  test('a candidate that passes the check replaces DESIGN.md and leaves no temp file', () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, 'DESIGN.md'), SPEC);
    const { cand, target } = prepare(dir);
    expect(fs.readFileSync(cand, 'utf8')).toBe(SPEC);
    const next = SPEC + '- Don\'t put more than 16px of padding inside a card.\n';
    fs.writeFileSync(cand, next);
    const out = write(dir, cand, target);
    expect(out).toContain('DESIGN_MD_FORMAT: spec');
    expect(out).toContain('TASTE_WRITTEN: ');
    expect(fs.readFileSync(path.join(dir, 'DESIGN.md'), 'utf8')).toBe(next);
    expect(fs.readdirSync(dir)).toEqual(['DESIGN.md']);
  });

  test('a candidate that breaks the format leaves DESIGN.md byte-identical and says nothing was written', () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, 'DESIGN.md'), SPEC);
    const { cand, target } = prepare(dir);
    fs.writeFileSync(cand, SPEC.replace('name: Acme', 'name: [Acme'));
    const out = write(dir, cand, target);
    expect(out).toContain('DESIGN_MD_FORMAT: unknown');
    expect(out).toContain('TASTE_CHECK_FAILED');
    expect(out).not.toContain('TASTE_WRITTEN');
    expect(fs.readFileSync(path.join(dir, 'DESIGN.md'), 'utf8')).toBe(SPEC);
    expect(fs.readdirSync(dir)).toEqual(['DESIGN.md']);
  });

  test('a kept legacy file must stay legacy: a candidate that turns spec-shaped is refused', () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, 'DESIGN.md'), LEGACY);
    const { cand, target } = prepare(dir);
    fs.writeFileSync(cand, '---\nname: Acme\n---\n' + LEGACY);
    expect(write(dir, cand, target, 'legacy')).toContain('TASTE_CHECK_FAILED');
    expect(fs.readFileSync(path.join(dir, 'DESIGN.md'), 'utf8')).toBe(LEGACY);
    fs.writeFileSync(cand, LEGACY + '| 2026-11-30 | Tables use tabular figures | numbers line up (/learn taste) |\n');
    expect(write(dir, cand, target, 'legacy')).toContain('TASTE_WRITTEN');
  });

  test('an approved legacy conversion lands only in the copy, so a failed check leaves the legacy file byte-identical', () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, 'DESIGN.md'), LEGACY);
    const { cand, target } = prepare(dir, true);
    expect(fs.readFileSync(cand, 'utf8')).not.toBe(LEGACY);
    expect(fs.readFileSync(path.join(dir, 'DESIGN.md'), 'utf8')).toBe(LEGACY);
    fs.writeFileSync(cand, fs.readFileSync(cand, 'utf8').replace(/^name: /m, 'name: ['));
    expect(write(dir, cand, target)).toContain('TASTE_CHECK_FAILED');
    expect(fs.readFileSync(path.join(dir, 'DESIGN.md'), 'utf8')).toBe(LEGACY);
    expect(fs.readdirSync(dir)).toEqual(['DESIGN.md']);
  });

  test('a refused conversion stops before any candidate exists and leaves the legacy file byte-identical', () => {
    const dir = repo();
    const DUP = LEGACY.replace('## Typography\n\nInter.\n', '## Typography\n\nInter.\n\n## Typography\n\nMono.\n');
    fs.writeFileSync(path.join(dir, 'DESIGN.md'), DUP);
    dirs.push(stateRoot(dir));
    const out = run(dir, PREPARE.replace('CONVERT="no"', 'CONVERT="yes"'));
    expect(out).toContain('TASTE_CONVERT_FAILED');
    expect(out).not.toContain('TASTE_CANDIDATE');
    const tasteRoot = path.join(stateRoot(dir), 'taste');
    for (const d of fs.readdirSync(tasteRoot)) expect(fs.readdirSync(path.join(tasteRoot, d))).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'DESIGN.md'), 'utf8')).toBe(DUP);
  });

  test('an edit to DESIGN.md after the copy was made is never overwritten', () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, 'DESIGN.md'), SPEC);
    const { cand, target } = prepare(dir);
    fs.writeFileSync(cand, SPEC + '- Do keep icon buttons 32px.\n');
    const edited = SPEC + '- Do use one accent color.\n';
    fs.writeFileSync(path.join(dir, 'DESIGN.md'), edited);
    const out = write(dir, cand, target);
    expect(out).toContain('TASTE_STALE');
    expect(out).not.toContain('TASTE_WRITTEN');
    expect(fs.readFileSync(path.join(dir, 'DESIGN.md'), 'utf8')).toBe(edited);
  });

  test('a replaced DESIGN.md keeps its permissions, including after a legacy conversion', () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, 'DESIGN.md'), LEGACY);
    fs.chmodSync(path.join(dir, 'DESIGN.md'), 0o600);
    const { cand, target } = prepare(dir, true);
    fs.writeFileSync(cand, fs.readFileSync(cand, 'utf8') + '\n- Cards use 16px padding.\n');
    expect(write(dir, cand, target)).toContain('TASTE_WRITTEN');
    expect(fs.statSync(path.join(dir, 'DESIGN.md')).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['DESIGN.md']);
  });

  test('an empty candidate never replaces an unknown-format file', () => {
    const dir = repo();
    const UNKNOWN = 'Just some notes about colors.\n';
    fs.writeFileSync(path.join(dir, 'DESIGN.md'), UNKNOWN);
    const { cand, target } = prepare(dir);
    fs.writeFileSync(cand, '');
    expect(write(dir, cand, target, 'unknown')).toContain('TASTE_CHECK_FAILED');
    expect(fs.readFileSync(path.join(dir, 'DESIGN.md'), 'utf8')).toBe(UNKNOWN);
    fs.writeFileSync(cand, UNKNOWN + '- Cards use 16px padding.\n');
    expect(write(dir, cand, target, 'unknown')).toContain('TASTE_WRITTEN');
  });

  test('no DESIGN.md: preparing creates nothing, and an empty candidate is refused', () => {
    const dir = repo();
    const { cand, target } = prepare(dir);
    expect(fs.realpathSync(path.dirname(target))).toBe(fs.realpathSync(dir));
    expect(fs.existsSync(cand)).toBe(false);
    expect(write(dir, cand, target)).toContain('DESIGN_MD_FORMAT: missing');
    expect(fs.existsSync(path.join(dir, 'DESIGN.md'))).toBe(false);
    fs.writeFileSync(cand, SPEC);
    expect(write(dir, cand, target)).toContain('TASTE_WRITTEN');
    expect(fs.readFileSync(path.join(dir, 'DESIGN.md'), 'utf8')).toBe(SPEC);
  });

  test('a DESIGN.md symlink stays a link and its target gets the new text', () => {
    const dir = repo();
    fs.mkdirSync(path.join(dir, 'docs'));
    fs.writeFileSync(path.join(dir, 'docs', 'DESIGN.md'), SPEC);
    fs.symlinkSync(path.join('docs', 'DESIGN.md'), path.join(dir, 'DESIGN.md'));
    const { cand, target } = prepare(dir);
    fs.writeFileSync(cand, SPEC + '- Do keep icon buttons 32px.\n');
    expect(write(dir, cand, target)).toContain('TASTE_WRITTEN');
    expect(fs.lstatSync(path.join(dir, 'DESIGN.md')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'docs', 'DESIGN.md'), 'utf8')).toContain('32px');
  });
});

describe('/learn taste section contract', () => {
  const at = (needle: string) => {
    const i = SECTION.indexOf(needle);
    expect(i, needle).toBeGreaterThanOrEqual(0);
    return i;
  };

  test('approval comes before any write, and CLAUDE.md and learnings only follow a passed check', () => {
    const stop = at('**STOP** until the user answers');
    const prepareAt = at('TASTE_CANDIDATE:');
    const written = at('echo "TASTE_WRITTEN');
    const after = at('After \x60TASTE_WRITTEN\x60 only');
    expect(stop).toBeLessThan(prepareAt);
    expect(written).toBeLessThan(after);
    expect(at('gstack-learnings-log')).toBeGreaterThan(after);
    expect(at('apply the approved CLAUDE.md or AGENTS.md diff')).toBeGreaterThan(after);
  });

  test('the reply line leads with a choice ID so answers to different lists never collide', () => {
    expect(SECTION).toMatch(/Reply: taste-[0-9a-f]{4}: all \| taste-[0-9a-f]{4}: 1 3 4 \| taste-[0-9a-f]{4}: none/);
  });

  test('the five correction kinds, the inferred-reason rule, the skip list and the hard gate are all present', () => {
    for (const kind of ['| Stated |', '| Silent edit |', '| Repeated nudge |', '| Revert or rejection |', '| Confirmed choice |']) at(kind);
    at('mark it \x60(inferred)\x60');
    at('**Skip** bug fixes');
    at('It never edits component code');
    at('context compaction');
    at('\x60missing\x60: add "create DESIGN.md');
    at('gstack-design-md.ts convert "$REAL" > "$TASTE_DIR/DESIGN.md"');
    at('Step 4 converts only the temporary copy');
    at('edits those rule lines in place');
    at('\x60taste prune\x60 skips steps 1 and 2');
    at('docs/howto-build-something-new.md');
  });
});
