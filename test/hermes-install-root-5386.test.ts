/**
 * Regression tests for #5386: preserve absolute installRoot across host rewrites
 * when rendering external hosts (such as Hermes or Codex) from a checkout inside
 * ~/.claude/skills/gstack, including trailing slashes, Windows separators,
 * path boundaries, and placeholder collision safety.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getHostConfig } from '../hosts/index';
import { applyHostRewrites, runGeneration } from '../scripts/gen-skill-docs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-5386-'));
const hermesPosixDir = path.join(tmp, 'hermes-posix');
const hermesTrailingDir = path.join(tmp, 'hermes-trailing');
const hermesWinForwardDir = path.join(tmp, 'hermes-win-forward');
const hermesWinBackslashDir = path.join(tmp, 'hermes-win-backslash');
const codexPosixDir = path.join(tmp, 'codex-posix');

const POSIX_ROOT = '/home/user/.claude/skills/gstack';
const TRAILING_ROOT = '/Users/foo/.claude/skills/gstack';
const WIN_FORWARD_ROOT = 'C:/Users/foo/.claude/skills/gstack';
const WIN_BACKSLASH_ROOT = 'C:\\Users\\foo\\.claude\\skills\\gstack';

function walkMd(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory()
      ? walkMd(path.join(dir, entry.name))
      : entry.name.endsWith('.md')
        ? [path.join(dir, entry.name)]
        : [],
  );
}

beforeAll(async () => {
  const runs = [
    { host: 'hermes' as const, outputRoot: hermesPosixDir, installRoot: POSIX_ROOT },
    { host: 'hermes' as const, outputRoot: hermesTrailingDir, installRoot: `${TRAILING_ROOT}///` },
    { host: 'hermes' as const, outputRoot: hermesWinForwardDir, installRoot: `${WIN_FORWARD_ROOT}/` },
    { host: 'hermes' as const, outputRoot: hermesWinBackslashDir, installRoot: `${WIN_BACKSLASH_ROOT}\\` },
    { host: 'codex' as const, outputRoot: codexPosixDir, installRoot: TRAILING_ROOT },
  ];
  for (const run of runs) {
    const res = await runGeneration({ ...run, log: () => {} });
    if (res.exitCode !== 0) {
      throw new Error(res.diagnostics.filter(d => d.kind === 'error').map(d => d.message).join('\n'));
    }
  }
}, 120_000);

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('#5386: Hermes and external host renders under a .claude/skills/gstack installRoot', () => {
  test('Hermes render preserves absolute installRoot across all skills, sections, preambles, and skillify', () => {
    const hermesBase = path.join(hermesPosixDir, '.hermes', 'skills');
    const files = walkMd(hermesBase);
    expect(files.length).toBeGreaterThan(50);

    const corrupted: string[] = [];
    const leftoverSymbolicClaude: string[] = [];
    let intactSkillStart = 0;
    let intactGstackRoot = 0;

    for (const file of files) {
      const rel = path.relative(hermesBase, file);
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\/home\/user\/\.hermes\/skills[^\s"`'\)]*/g)) {
        corrupted.push(`${rel}: ${m[0]}`);
      }
      for (const m of text.matchAll(/(?:\$HOME|\$\{HOME\}|~)\/\.claude\/skills\/gstack[^\s"`'\)]*/g)) {
        leftoverSymbolicClaude.push(`${rel}: ${m[0]}`);
      }
      intactSkillStart += text.split(`${POSIX_ROOT}/bin/gstack-skill-start`).length - 1;
      for (const m of text.matchAll(/GSTACK_ROOT="(\/home\/user\/[^"]*)"/g)) {
        expect(m[1], rel).toBe(POSIX_ROOT);
        intactGstackRoot += 1;
      }
    }

    expect(corrupted).toEqual([]);
    expect(leftoverSymbolicClaude).toEqual([]);
    expect(intactSkillStart).toBeGreaterThan(50);
    expect(intactGstackRoot).toBeGreaterThan(0);

    const reviewSkill = fs.readFileSync(path.join(hermesBase, 'gstack-review', 'SKILL.md'), 'utf8');
    expect(reviewSkill).toContain(`"${POSIX_ROOT}/bin/gstack-skill-start"`);
    expect(reviewSkill).not.toContain('/home/user/.hermes/skills/gstack');

    expect(reviewSkill).toContain('../gstack/references/preamble.md');
    const reviewPreamble = fs.readFileSync(path.join(hermesBase, 'gstack', 'references', 'preamble.md'), 'utf8');
    expect(reviewPreamble).toContain(`GSTACK_ROOT="${POSIX_ROOT}"`);
    expect(reviewPreamble).not.toContain('/home/user/.hermes/skills/gstack');

    const fullPreamble = fs.readFileSync(path.join(hermesBase, 'gstack', 'references', 'preamble-full.md'), 'utf8');
    expect(fullPreamble).toContain(`GSTACK_ROOT="${POSIX_ROOT}"`);
    expect(fullPreamble).not.toContain('/home/user/.hermes/skills/gstack');

    const skillify = fs.readFileSync(path.join(hermesBase, 'gstack-skillify', 'SKILL.md'), 'utf8');
    expect(skillify).toContain("`" + POSIX_ROOT + "/`");
    expect(skillify).toContain(`'${POSIX_ROOT}/browse/src/browse-client.ts'`);
    expect(skillify).not.toContain('/home/user/.hermes/skills/gstack');

    // Non-installRoot host rewrites still run cleanly on the same rendered files.
    const shotgun = fs.readFileSync(path.join(hermesBase, 'gstack-design-shotgun', 'SKILL.md'), 'utf8');
    expect(shotgun).toContain('.hermes/skills/impeccable/**');
    expect(shotgun).not.toContain('.claude/skills/impeccable/**');

    const rootRouter = fs.readFileSync(path.join(hermesBase, 'gstack', 'SKILL.md'), 'utf8');
    expect(rootRouter).not.toContain('CLAUDE.md');
  });

  test('Hermes render normalizes trailing slashes on installRoot without double slashes or rewrites', () => {
    const hermesBase = path.join(hermesTrailingDir, '.hermes', 'skills');
    const files = walkMd(hermesBase);
    expect(files.length).toBeGreaterThan(50);

    const broken: string[] = [];
    let intact = 0;
    for (const file of files) {
      const rel = path.relative(hermesBase, file);
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes('/Users/foo/.hermes/skills')) broken.push(`${rel}: rewritten to .hermes`);
      if (text.includes(`${TRAILING_ROOT}//`)) broken.push(`${rel}: double slash`);
      intact += text.split(`${TRAILING_ROOT}/bin/gstack-skill-start`).length - 1;
    }
    expect(broken).toEqual([]);
    expect(intact).toBeGreaterThan(50);
  });

  test('Hermes render preserves Windows forward-slash and backslash installRoot values with trailing separators', () => {
    const forwardBase = path.join(hermesWinForwardDir, '.hermes', 'skills');
    let forwardIntact = 0;
    for (const file of walkMd(forwardBase)) {
      const rel = path.relative(forwardBase, file);
      const text = fs.readFileSync(file, 'utf8');
      expect(text, rel).not.toContain('C:/Users/foo/.hermes');
      expect(text, rel).not.toContain(`${WIN_FORWARD_ROOT}//`);
      forwardIntact += text.split(`${WIN_FORWARD_ROOT}/bin/gstack-skill-start`).length - 1;
    }
    expect(forwardIntact).toBeGreaterThan(50);

    const backslashBase = path.join(hermesWinBackslashDir, '.hermes', 'skills');
    let backslashIntact = 0;
    for (const file of walkMd(backslashBase)) {
      const rel = path.relative(backslashBase, file);
      const text = fs.readFileSync(file, 'utf8');
      expect(text, rel).not.toContain('C:\\Users\\foo\\.hermes');
      expect(text, rel).not.toContain('C:/Users/foo/.hermes');
      expect(text, rel).not.toContain(`GSTACK_ROOT="${WIN_BACKSLASH_ROOT}\\"`);
      backslashIntact += text.split(`${WIN_BACKSLASH_ROOT}/bin/gstack-skill-start`).length - 1;
    }
    expect(backslashIntact).toBeGreaterThan(50);
  });

  test('Codex render also preserves a .claude/skills/gstack installRoot', () => {
    const codexBase = path.join(codexPosixDir, '.agents', 'skills');
    const reviewSkill = fs.readFileSync(path.join(codexBase, 'gstack-review', 'SKILL.md'), 'utf8');
    expect(reviewSkill).toContain(`"${TRAILING_ROOT}/bin/gstack-skill-start"`);
    expect(reviewSkill).not.toContain('/Users/foo/.agents/skills/gstack');
  });
});

describe('#5386: applyHostRewrites unit behavior', () => {
  const hermesConfig = getHostConfig('hermes');
  const codexConfig = getHostConfig('codex');

  test('preserves POSIX installRoot while still applying pathRewrites and toolRewrites outside it', () => {
    const input = [
      `[ -x "${TRAILING_ROOT}/bin/gstack-skill-start" ] && "${TRAILING_ROOT}/bin/gstack-skill-start"`,
      'Read ~/.claude/skills/gstack/review/SKILL.md and $HOME/.claude/skills/gstack/ETHOS.md and ${HOME}/.claude/skills/gstack/VERSION.',
      'Check repo-local .claude/skills/gstack and .claude/skills/impeccable and CLAUDE.md; use the Bash tool.',
    ].join('\n');

    const out = applyHostRewrites(input, hermesConfig, TRAILING_ROOT);
    expect(out).toContain(`"${TRAILING_ROOT}/bin/gstack-skill-start"`);
    expect(out).not.toContain('/Users/foo/.hermes/skills/gstack');
    expect(out).toContain('~/.hermes/skills/gstack/review/SKILL.md');
    expect(out).toContain('$HOME/.hermes/skills/gstack/ETHOS.md');
    expect(out).toContain('${HOME}/.hermes/skills/gstack/VERSION');
    expect(out).toContain('repo-local .hermes/skills/gstack');
    expect(out).toContain('.hermes/skills/impeccable');
    expect(out).toContain('AGENTS.md');
    expect(out).toContain('use the terminal tool');
  });

  test('normalizes trailing forward slashes and backslashes', () => {
    const posixInput = `"${TRAILING_ROOT}/bin/gstack-skill-start" and ${TRAILING_ROOT}/ and .claude/skills/gstack`;
    const posixOut = applyHostRewrites(posixInput, hermesConfig, `${TRAILING_ROOT}///`);
    expect(posixOut).toBe(`"${TRAILING_ROOT}/bin/gstack-skill-start" and ${TRAILING_ROOT}/ and .hermes/skills/gstack`);

    const winInput = `"${WIN_BACKSLASH_ROOT}\\bin\\gstack-skill-start" and "${WIN_FORWARD_ROOT}/bin/gstack-skill-start" and .claude/skills/gstack`;
    const winOut = applyHostRewrites(winInput, hermesConfig, `${WIN_BACKSLASH_ROOT}\\\\`);
    expect(winOut).toBe(`"${WIN_BACKSLASH_ROOT}\\bin\\gstack-skill-start" and "${WIN_FORWARD_ROOT}/bin/gstack-skill-start" and .hermes/skills/gstack`);
  });

  test('preserves Windows backslash, forward-slash, mixed-separator, and UNC installRoot forms', () => {
    const mixed = 'C:\\Users\\foo/.claude/skills/gstack';
    const input = [
      `"${WIN_BACKSLASH_ROOT}\\bin\\start"`,
      `"${WIN_FORWARD_ROOT}/bin/start"`,
      `"${mixed}/bin/start"`,
      'Relative .claude/skills/gstack still rewrites.',
    ].join('\n');

    const outFromBackslash = applyHostRewrites(input, hermesConfig, WIN_BACKSLASH_ROOT);
    expect(outFromBackslash).toContain(`"${WIN_BACKSLASH_ROOT}\\bin\\start"`);
    expect(outFromBackslash).toContain(`"${WIN_FORWARD_ROOT}/bin/start"`);
    expect(outFromBackslash).toContain(`"${mixed}/bin/start"`);
    expect(outFromBackslash).toContain('Relative .hermes/skills/gstack still rewrites.');

    const outFromForward = applyHostRewrites(input, hermesConfig, WIN_FORWARD_ROOT);
    expect(outFromForward).toBe(outFromBackslash);

    const uncRoot = '\\\\server\\share\\.claude\\skills\\gstack';
    const uncForward = '//server/share/.claude/skills/gstack';
    const uncOut = applyHostRewrites(`"${uncRoot}" "${uncForward}/bin/x" .claude/skills/gstack`, hermesConfig, uncRoot);
    expect(uncOut).toBe(`"${uncRoot}" "${uncForward}/bin/x" .hermes/skills/gstack`);
  });

  test('placeholder strategy never collides with template content, including NUL markers and PUA characters', () => {
    const allPua = Array.from({ length: 0xF8FF - 0xE000 + 1 }, (_, i) => String.fromCharCode(0xE000 + i)).join('');
    const sentinel = '\u0000GSTACK_INSTALL_ROOT\u0000';
    const puaProbe = '\uE000\uE002\uE001';

    const input1 = `${sentinel} ${puaProbe} "${TRAILING_ROOT}/bin/gstack-skill-start" ~/.claude/skills/gstack`;
    const out1 = applyHostRewrites(input1, hermesConfig, TRAILING_ROOT);
    expect(out1).toBe(`${sentinel} ${puaProbe} "${TRAILING_ROOT}/bin/gstack-skill-start" ~/.hermes/skills/gstack`);

    // Even when every BMP Private Use Area code point is present in the content, fallback stays collision-free.
    const input2 = `${allPua} "${TRAILING_ROOT}/bin/gstack-skill-start" .claude/skills/gstack`;
    const out2 = applyHostRewrites(input2, hermesConfig, TRAILING_ROOT);
    expect(out2).toBe(`${allPua} "${TRAILING_ROOT}/bin/gstack-skill-start" .hermes/skills/gstack`);
  });

  test('respects path boundaries and literal dollar characters, and treats bare root or null as no-op mask', () => {
    // Short root '/.claude/skills/gstack' must not block ~/.claude/skills/gstack, $HOME/..., ${HOME}/..., or $(...)/...
    const shortInput = [
      '"/.claude/skills/gstack/bin/gstack-skill-start"',
      '~/.claude/skills/gstack/a',
      '$HOME/.claude/skills/gstack/b',
      '${HOME}/.claude/skills/gstack/c',
      '$(git rev-parse --show-toplevel)/.claude/skills/gstack/d',
    ].join('\n');
    const shortOut = applyHostRewrites(shortInput, codexConfig, '/.claude/skills/gstack');
    expect(shortOut).toBe([
      '"/.claude/skills/gstack/bin/gstack-skill-start"',
      '$GSTACK_ROOT/a',
      '$GSTACK_ROOT/b',
      '$GSTACK_ROOT/c',
      '$(git rev-parse --show-toplevel)/.agents/skills/gstack/d',
    ].join('\n'));

    // Sibling directory sharing installRoot prefix is not masked.
    const siblingOut = applyHostRewrites(
      `"${TRAILING_ROOT}/bin/a" "${TRAILING_ROOT}-old/bin/b"`,
      hermesConfig,
      TRAILING_ROOT,
    );
    expect(siblingOut).toBe(`"${TRAILING_ROOT}/bin/a" "/Users/foo/.hermes/skills/gstack-old/bin/b"`);

    // Literal $& / $$ sequences in installRoot survive restoration verbatim.
    const dollarRoot = '/Users/foo$&bar$$/.claude/skills/gstack';
    const dollarOut = applyHostRewrites(`"${dollarRoot}/bin/a" .claude/skills/gstack`, hermesConfig, dollarRoot);
    expect(dollarOut).toBe(`"${dollarRoot}/bin/a" .hermes/skills/gstack`);

    // Bare root, bare drive root, and null do not break normal host rewrites.
    for (const noopRoot of [null, '', '/', '///', 'C:\\', 'C:/']) {
      expect(applyHostRewrites('.claude/skills/gstack CLAUDE.md', hermesConfig, noopRoot)).toBe('.hermes/skills/gstack AGENTS.md');
    }
  });
});
