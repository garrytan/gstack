import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { GEMINI_REVIEW_LOCAL_REFS, runGeneration, type GeneratedArtifact, type GenerationResult } from '../scripts/gen-skill-docs';
import { includesSkill } from '../scripts/discover-skills';
import { getHostConfig, ALL_HOST_NAMES } from '../hosts/index';
import { checkGeneratedFreshness, validateGeneratedArtifact } from '../scripts/skill-check';

const ROOT = path.resolve(import.meta.dir, '..');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-check-contract-'));
const render = path.join(base, 'render');
let generated: GenerationResult;

/** Hashes AND mtimes catch rewriting identical files; directory entries catch
 * mkdir-only side effects. Do not follow symlinks back into the checkout. */
function inventory(root: string): unknown[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).sort().flatMap(name => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    return [[file, stat.mtimeMs, stat.isDirectory() ? 'directory'
      : stat.isSymbolicLink() ? fs.readlinkSync(file)
      : createHash('sha256').update(fs.readFileSync(file)).digest('hex')],
      ...(stat.isDirectory() ? inventory(file) : [])];
  });
}

beforeAll(async () => {
  generated = await runGeneration({ host: 'all', outputRoot: render, contentLinkRoot: null });
  expect(generated.exitCode, JSON.stringify(generated.diagnostics)).toBe(0);
}, 120_000);
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe('generator artifact and dry-run contract', () => {
  test('all host artifacts validate, with canonical links and host exclusions', () => {
    expect([...new Set(generated.artifacts.filter(a => a.host).map(a => a.host))].sort()).toEqual([...ALL_HOST_NAMES].sort());
    expect([...new Set(generated.artifacts.map(a => a.kind))].sort()).toEqual(['asset', 'context-bill', 'digest', 'doctor-components', 'index', 'metadata', 'openclaw', 'preamble', 'section', 'skill']);
    expect(generated.artifacts.some(a => a.relativePath === 'claude-code/SKILL.md')).toBe(false);
    expect(generated.artifacts.some(a => a.relativePath === '.agents/skills/gstack-claude-code/SKILL.md')).toBe(true);
    expect(generated.artifacts.some(a => a.relativePath === '.agents/skills/gstack-codex/SKILL.md')).toBe(false);
    expect(fs.readFileSync(path.join(render, 'ship/SKILL.md'), 'utf-8')).toContain('~/.claude/skills/gstack/ship/sections/');
    expect(generated.artifacts.flatMap(a => validateGeneratedArtifact(render, a))).toEqual([]);
    expect(generated.artifacts.filter(a => a.kind === 'asset').sort((a, b) => a.relativePath.localeCompare(b.relativePath))).toEqual([
      { relativePath: 'review/design-checklist.md', kind: 'asset' as const, host: 'claude' as const },
      { relativePath: 'lib/dom-dump.js', kind: 'asset' as const, host: 'claude' as const },
      { relativePath: 'autoplan/DRIVER.md', kind: 'asset' as const, host: 'claude' as const },
      { relativePath: 'ship/DRIVER.md', kind: 'asset' as const, host: 'claude' as const },
      { relativePath: 'references/preamble-full.md', kind: 'asset' as const, host: 'claude' as const },
      ...ALL_HOST_NAMES.filter(host => host !== 'claude').map(host => ({
        relativePath: `${getHostConfig(host).hostSubdir}/skills/gstack/references/preamble-full.md`,
        kind: 'asset' as const, host,
      })),
      { relativePath: 'packs/opt-in-manifest.json', kind: 'asset' as const, host: 'claude' as const },
      ...ALL_HOST_NAMES.filter(host => includesSkill(getHostConfig(host), 'qa')).map(host => ({
        relativePath: host === 'claude' ? 'qa/templates/functional-report-template.md'
          : `${getHostConfig(host).hostSubdir}/skills/gstack-qa/templates/functional-report-template.md`,
        kind: 'asset' as const, host,
      })),
      ...ALL_HOST_NAMES.filter(host => host !== 'claude' && includesSkill(getHostConfig(host), 'qa')).map(host => ({
        relativePath: `${getHostConfig(host).hostSubdir}/skills/gstack-qa/references/worst-case-values.md`,
        kind: 'asset' as const, host,
      })),
      ...ALL_HOST_NAMES.filter(host => host !== 'claude' && includesSkill(getHostConfig(host), 'review')).flatMap(host =>
        ['blocker-gate.md', 'secondary-flows.md', 'specialist-dispatch.md', ...(host === 'gemini' ? GEMINI_REVIEW_LOCAL_REFS : [])].map(file => ({
          relativePath: `${getHostConfig(host).hostSubdir}/skills/gstack-review/references/${file}`,
          kind: 'asset' as const, host,
        })),
      ),
      ...ALL_HOST_NAMES.filter(host => host !== 'claude' && includesSkill(getHostConfig(host), 'design-shotgun')).map(host => ({
        relativePath: `${getHostConfig(host).hostSubdir}/skills/gstack-design-shotgun/assets/variant-switcher.js`,
        kind: 'asset' as const, host,
      })),
    ].sort((a, b) => a.relativePath.localeCompare(b.relativePath)));
  });

  // Generated by /ship Step 7 coverage audit (GSTA-96).
  // Value: protects=on each host every tier 2+ SKILL.md pointer has a sections/preamble.md beside it, all byte-identical under one id that the pointer names;
  //   fails_when=a post-hash host rewrite or skill-dependent render gives two skills different shared files under one id, or a pointer or file is orphaned;
  //   why_new=the all-host validation above checks commands only; goldens pin ship's SKILL.md, never the shared files across skills;
  //   seam=none; no_claim=that installs copy the file (host-conformance checks installed pointers resolve)
  test('each host renders one canonical shared references/preamble.md named by every tier 2+ pointer id', () => {
    const pointerId = /^## Shared preamble \(load first\)\n\nThis skill follows gstack shared preamble `([0-9a-f]{12})`/m;
    const preambles = generated.artifacts.filter(a => a.kind === 'preamble');
    const skills = generated.artifacts.filter(a => a.kind === 'skill' && pointerId.test(fs.readFileSync(path.join(render, a.relativePath), 'utf-8')));
    expect(skills.length).toBeGreaterThan(40 * ALL_HOST_NAMES.length);
    const expectedPreambles = ALL_HOST_NAMES.map(host => (
      host === 'claude'
        ? 'claude:references/preamble.md'
        : `${host}:${getHostConfig(host).hostSubdir}/skills/gstack/references/preamble.md`
    )).sort();
    expect(preambles.map(a => `${a.host}:${a.relativePath}`).sort()).toEqual(expectedPreambles);
    expect(generated.artifacts.some(a => a.relativePath.endsWith('/sections/preamble.md'))).toBe(false);
    for (const host of ALL_HOST_NAMES) {
      const hostPreambles = preambles.filter(a => a.host === host);
      expect(hostPreambles.length, host).toBe(1);
      const body = fs.readFileSync(path.join(render, hostPreambles[0]!.relativePath), 'utf-8');
      const id = /^# gstack shared preamble ([0-9a-f]{12})$/m.exec(body)?.[1];
      expect(id, host).toBeDefined();
      const hostSkills = skills.filter(a => a.host === host);
      expect(hostSkills.length, host).toBeGreaterThan(40);
      for (const skill of hostSkills) {
        expect(pointerId.exec(fs.readFileSync(path.join(render, skill.relativePath), 'utf-8'))?.[1], skill.relativePath).toBe(id);
      }
    }
  });

  test('include-minus-skip semantics share one predicate', () => {
    const host = getHostConfig('claude');
    expect(includesSkill(host, 'claude-code')).toBe(false);
    expect(includesSkill(host, '.')).toBe(true);
    const filtered = { ...host, generation: { ...host.generation, includeSkills: ['ship', 'claude-code'] } };
    expect(includesSkill(filtered, 'ship')).toBe(true);
    expect(includesSkill(filtered, 'claude-code')).toBe(false);
    expect(includesSkill(filtered, 'review')).toBe(false);
  });

  test('fresh all-host dry run does not change bytes, mtimes, or directories', async () => {
    const before = inventory(render);
    const result = await runGeneration({ host: 'all', outputRoot: render, dryRun: true });
    expect(result.exitCode).toBe(0);
    expect(result.artifacts).toEqual(generated.artifacts);
    expect(inventory(render)).toEqual(before);
  });

  test('missing nested output root reports every artifact family without creating anything', async () => {
    const parent = fs.mkdtempSync(path.join(base, 'missing-'));
    const outputRoot = path.join(parent, 'not-created', 'nested');
    const before = inventory(parent);
    const result = await runGeneration({ host: 'all', outputRoot, dryRun: true });
    expect(result.exitCode).toBe(1);
    expect(result.diagnostics.filter(d => d.kind === 'stale')).toHaveLength(generated.artifacts.length);
    expect(result.diagnostics.filter(d => d.kind === 'error')).toEqual([]);
    expect(inventory(parent)).toEqual(before);
    expect(fs.existsSync(outputRoot)).toBe(false);
  });

  for (const relativePath of [
    'ship/SKILL.md', 'ship/sections/adversarial.md',
    '.agents/skills/gstack-ship/agents/openai.yaml',
    'openclaw/gstack-lite-CLAUDE.md', 'openclaw/gstack-full-CLAUDE.md', 'openclaw/gstack-plan-CLAUDE.md',
    'gstack/llms.txt', 'agents-digest/gstack-AGENTS.md',
    'review/design-checklist.md', 'lib/dom-dump.js',
  ]) {
    test(`changed ${relativePath} is stale and never repaired by dry-run`, async () => {
      const file = path.join(render, relativePath);
      const original = fs.readFileSync(file);
      try {
        fs.writeFileSync(file, 'deliberately stale\n');
        const before = inventory(render);
        const result = await runGeneration({ host: 'all', outputRoot: render, dryRun: true });
        expect(result.exitCode).toBe(1);
        expect(result.diagnostics.filter(d => d.kind === 'stale').map(d => d.relativePath)).toEqual([relativePath]);
        expect(inventory(render)).toEqual(before);
      } finally {
        fs.writeFileSync(file, original);
      }
    });
  }

  test('missing metadata directory is reported and remains absent', async () => {
    const dir = path.join(render, '.agents/skills/gstack-ship/agents');
    const file = path.join(dir, 'openai.yaml');
    const original = fs.readFileSync(file);
    try {
      fs.rmSync(dir, { recursive: true });
      const result = await runGeneration({ host: 'codex', outputRoot: render, dryRun: true });
      expect(result.exitCode).toBe(1);
      expect(result.diagnostics.some(d => d.kind === 'stale' && d.relativePath === '.agents/skills/gstack-ship/agents/openai.yaml')).toBe(true);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      fs.mkdirSync(dir);
      fs.writeFileSync(file, original);
    }
  });

  test('single-host filesystem errors reach the CLI exit code with actionable diagnostics', () => {
    const outputRoot = fs.mkdtempSync(path.join(base, 'not-dir-'));
    fs.writeFileSync(path.join(outputRoot, '.agents'), 'not a directory');
    const before = inventory(outputRoot);
    const result = spawnSync('bun', ['run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--dry-run', '--out-dir', outputRoot], { cwd: ROOT, encoding: 'utf-8', timeout: 120_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ERROR (codex)');
    expect(result.stderr).toContain('ENOTDIR');
    expect(inventory(outputRoot)).toEqual(before);
  });

  test('Windows ENOENT for a file ancestor remains an error instead of stale output', async () => {
    const outputRoot = fs.mkdtempSync(path.join(base, 'windows-not-dir-'));
    fs.writeFileSync(path.join(outputRoot, '.agents'), 'not a directory');
    const before = inventory(outputRoot), original = fs.readFileSync;
    const mock = spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: any[]) => {
      if (String(file).startsWith(path.join(outputRoot, '.agents') + path.sep)) {
        throw Object.assign(new Error('Windows: child cannot be found'), { code: 'ENOENT' });
      }
      return (original as any)(file, ...args);
    }) as typeof fs.readFileSync);
    let result: GenerationResult;
    try { result = await runGeneration({ host: 'codex', dryRun: true, outputRoot }); }
    finally { mock.mockRestore(); }
    expect(result!.exitCode).toBe(1);
    expect(result!.diagnostics).toContainEqual(expect.objectContaining({ kind: 'error', host: 'codex', message: expect.stringContaining('ENOTDIR') }));
    expect(inventory(outputRoot)).toEqual(before);
  });

  test('all-host generation reports a partial failure and still renders subsequent hosts', async () => {
    const outputRoot = fs.mkdtempSync(path.join(base, 'partial-host-error-'));
    fs.writeFileSync(path.join(outputRoot, '.agents'), 'blocks only the Codex output tree');
    const result = await runGeneration({ host: 'all', outputRoot });
    expect(result.exitCode).toBe(1);
    expect(result.diagnostics.filter(d => d.kind === 'error').map(d => d.host)).toEqual(['codex']);
    for (const relativePath of [
      'ship/SKILL.md', '.factory/skills/gstack-ship/SKILL.md', '.gbrain/skills/gstack-ship/SKILL.md',
      'openclaw/gstack-plan-CLAUDE.md', 'gstack/llms.txt', 'agents-digest/gstack-AGENTS.md',
    ]) {
      expect(result.artifacts.some(a => a.relativePath === relativePath)).toBe(true);
      expect(fs.readFileSync(path.join(outputRoot, relativePath)).length).toBeGreaterThan(0);
    }
    expect(fs.readFileSync(path.join(outputRoot, '.agents'), 'utf-8')).toBe('blocks only the Codex output tree');
  });

  for (const relativePath of ['gstack/llms.txt', 'agents-digest/gstack-AGENTS.md', 'review/design-checklist.md', 'lib/dom-dump.js']) {
    for (const dryRun of [true, false]) {
      test(`shared artifact failure is awaited: ${relativePath}, dryRun=${dryRun}`, async () => {
        const outputRoot = fs.mkdtempSync(path.join(base, 'shared-error-'));
        fs.mkdirSync(path.join(outputRoot, relativePath), { recursive: true });
        const result = await runGeneration({ host: 'claude', outputRoot, dryRun });
        expect(result.exitCode).toBe(1);
        expect(result.diagnostics.some(d => d.kind === 'error' && d.relativePath === relativePath)).toBe(true);
      });
    }
  }

  test.skipIf(process.platform === 'win32')('repo-root sidecar symlink skips skill and metadata without touching source, and falls back to per-skill host preamble', async () => {
    const outputRoot = fs.mkdtempSync(path.join(base, 'sidecar-'));
    const skills = path.join(outputRoot, '.agents/skills');
    fs.mkdirSync(skills, { recursive: true });
    fs.symlinkSync(ROOT, path.join(skills, 'gstack'), 'dir');
    const source = path.join(ROOT, 'SKILL.md');
    const sourcePreamble = path.join(ROOT, 'references/preamble.md');
    const before = fs.statSync(source).mtimeMs;
    const beforePreamble = fs.statSync(sourcePreamble).mtimeMs;
    const result = await runGeneration({ host: 'codex', outputRoot, model: 'gpt' });
    expect(result.exitCode).toBe(0);
    expect(result.diagnostics.some(d => d.kind === 'skipped' && d.relativePath === '.agents/skills/gstack/SKILL.md')).toBe(true);
    expect(result.artifacts.some(a => a.relativePath.startsWith('.agents/skills/gstack/'))).toBe(false);
    expect(fs.statSync(source).mtimeMs).toBe(before);
    expect(fs.statSync(sourcePreamble).mtimeMs).toBe(beforePreamble);
    // Dependent Codex skills must not dangle into the skipped Claude repo-root symlink
    const reviewSkill = fs.readFileSync(path.join(skills, 'gstack-review/SKILL.md'), 'utf-8');
    expect(reviewSkill).toContain('`sections/preamble.md` relative to this SKILL.md');
    expect(reviewSkill).not.toContain('../gstack/references/preamble.md');
    const reviewPreamblePath = path.join(skills, 'gstack-review/sections/preamble.md');
    expect(fs.existsSync(reviewPreamblePath)).toBe(true);
    const reviewPreamble = fs.readFileSync(reviewPreamblePath, 'utf-8');
    const pointerId = reviewSkill.match(/gstack shared preamble `([0-9a-f]{12})`/)?.[1];
    expect(pointerId).toBeTruthy();
    expect(reviewPreamble).toContain(`# gstack shared preamble ${pointerId}`);
    expect(reviewPreamble).toContain('## Model-Specific Behavioral Patch (gpt)');
    expect(reviewPreamble).not.toContain('.claude/skills/gstack');
  });

  test('explicit content link root preserves literal dollar signs', async () => {
    const outputRoot = path.join(base, 'link-render');
    const contentLinkRoot = path.join(base, 'live$&');
    expect((await runGeneration({ host: 'claude', outputRoot, contentLinkRoot })).exitCode).toBe(0);
    const content = fs.readFileSync(path.join(outputRoot, 'ship/SKILL.md'), 'utf-8');
    expect(content).toContain(`${contentLinkRoot}/ship/sections/`);
    expect(content).not.toContain(`${outputRoot}/ship/sections/`);
  });
});

describe('repository freshness without installed caches', () => {
  const repo = path.join(base, 'fixture-repo');
  function git(...args: string[]) {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf-8', timeout: 30_000 });
    expect(result.status, result.stderr).toBe(0);
  }
  beforeAll(() => {
    fs.mkdirSync(repo);
    fs.copyFileSync(path.join(ROOT, '.gitignore'), path.join(repo, '.gitignore'));
    for (const artifact of generated.artifacts.filter(a => !a.relativePath.startsWith('.'))) {
      const file = path.join(repo, artifact.relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(path.join(render, artifact.relativePath), file);
    }
    git('init', '--quiet');
    git('add', '--all');
  });

  test('clean checkout passes without external host caches', () => {
    expect(fs.existsSync(path.join(repo, '.agents'))).toBe(false);
    const result = checkGeneratedFreshness(repo, render, generated.artifacts);
    expect(result.diagnostics).toEqual([]);
    expect(result.checked).toBe(generated.artifacts.filter(a => !a.relativePath.startsWith('.')).length);
  });

  test('ignored stale caches and unrelated dirty files do not affect freshness', () => {
    fs.mkdirSync(path.join(repo, '.agents/skills/gstack-ship'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agents/skills/gstack-ship/SKILL.md'), 'stale cache');
    fs.writeFileSync(path.join(repo, 'unrelated-notes.txt'), 'unrelated work');
    const before = inventory(repo);
    expect(checkGeneratedFreshness(repo, render, generated.artifacts).diagnostics).toEqual([]);
    expect(inventory(repo)).toEqual(before);
  });

  test.skipIf(process.platform === 'win32')('ignored symlink cache leaves foreign files and freshness unchanged', () => {
    const foreign = fs.mkdtempSync(path.join(base, 'foreign-cache-'));
    const foreignSkill = path.join(foreign, 'skills/gstack-ship/SKILL.md');
    fs.mkdirSync(path.dirname(foreignSkill), { recursive: true });
    fs.writeFileSync(foreignSkill, 'foreign sentinel: must never be rewritten');
    const link = path.join(repo, '.factory');
    fs.symlinkSync(foreign, link, 'dir');
    try {
      const beforeForeign = inventory(foreign);
      const beforeRepo = inventory(repo);
      expect(checkGeneratedFreshness(repo, render, generated.artifacts).diagnostics).toEqual([]);
      expect(inventory(foreign)).toEqual(beforeForeign);
      expect(inventory(repo)).toEqual(beforeRepo);
      expect(fs.readlinkSync(link)).toBe(foreign);
    } finally {
      fs.unlinkSync(link);
    }
  });

  test('scratch ignore evaluation preserves nested ignore rules and exceptions', () => {
    const dir = path.join(repo, 'local-generated');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '.gitignore'), '*.md\n!required.md\n');
    const extra: GeneratedArtifact[] = [
      { relativePath: 'local-generated/ignored.md', kind: 'index' },
      { relativePath: 'local-generated/required.md', kind: 'index' },
    ];
    const result = checkGeneratedFreshness(repo, render, [...generated.artifacts, ...extra]);
    expect(result.diagnostics.map(d => [d.kind, d.relativePath])).toEqual([
      ['untracked', 'local-generated/required.md'],
    ]);
  });

  test('scratch ignore evaluation preserves configured excludes with a relative path', () => {
    const excludes = path.join(repo, '.git', 'task-excludes');
    fs.writeFileSync(excludes, 'global-generated/\n');
    git('config', '--local', 'core.excludesFile', '.git/task-excludes');
    try {
      git('check-ignore', 'global-generated/SKILL.md');
      const extra: GeneratedArtifact = { relativePath: 'global-generated/SKILL.md', kind: 'skill', host: 'claude' };
      expect(checkGeneratedFreshness(repo, render, [...generated.artifacts, extra]).diagnostics).toEqual([]);
    } finally {
      git('config', '--local', '--unset', 'core.excludesFile');
    }
  });

  test('missing tracked output fails without being recreated', () => {
    const file = path.join(repo, 'ship/SKILL.md');
    const original = fs.readFileSync(file);
    try {
      fs.unlinkSync(file);
      expect(checkGeneratedFreshness(repo, render, generated.artifacts).diagnostics).toContainEqual({ kind: 'stale', relativePath: 'ship/SKILL.md', message: 'generated or tracked output is missing' });
      expect(fs.existsSync(file)).toBe(false);
    } finally { fs.writeFileSync(file, original); }
  });

  test('new nonignored output must be tracked even when bytes match', () => {
    git('update-index', '--force-remove', '--', 'ship/SKILL.md');
    try {
      expect(checkGeneratedFreshness(repo, render, generated.artifacts).diagnostics.some(d => d.kind === 'untracked' && d.relativePath === 'ship/SKILL.md')).toBe(true);
    } finally { git('add', '--', 'ship/SKILL.md'); }
  });

  test('tracked ignored output is still freshness-checked', () => {
    const relativePath = '.agents/skills/gstack-ship/SKILL.md';
    git('add', '--force', '--', relativePath);
    try {
      expect(checkGeneratedFreshness(repo, render, generated.artifacts).diagnostics.some(d => d.kind === 'stale' && d.relativePath === relativePath)).toBe(true);
    } finally { git('update-index', '--force-remove', '--', relativePath); }
  });

  test('Git failures are errors rather than stale results', () => {
    const empty = fs.mkdtempSync(path.join(base, 'not-a-repo-'));
    const result = checkGeneratedFreshness(empty, render, generated.artifacts);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].kind).toBe('error');
    expect(result.diagnostics[0].message).toContain('git ls-files');
  });
});

describe('shared content validators', () => {
  const file = path.join(base, 'validation/SKILL.md');
  const artifact: GeneratedArtifact = { relativePath: 'validation/SKILL.md', host: 'codex', kind: 'skill' };
  const frontmatter = '---\nname: fixture\ndescription: fixture skill\n---\n';
  beforeAll(() => fs.mkdirSync(path.dirname(file)));

  for (const [content, message] of [
    ['body only', 'frontmatter'],
    ['---\nname: fixture\ndescription: broken: mapping\n---\nBody.', 'valid YAML'],
    ['---\nname: 123\ndescription: fixture skill\n---\nBody.', 'name must be a nonempty string'],
    ['---\nname: fixture\ndescription: [one, two]\n---\nBody.', 'description must be a nonempty string'],
    ['---\nname: fixture\ndescription: ""\n---\nBody.', 'description must be a nonempty string'],
    [frontmatter + '```bash\n$B nonexistent-command\n```', 'unknown command'],
    [frontmatter + '```bash\n$B snapshot --bogus\n```', 'Unknown snapshot flag'],
    [frontmatter + 'Read ~/.claude/skills/gstack/SKILL.md', 'outside a bash block'],
  ]) {
    test(`rejects ${message}`, () => {
      fs.writeFileSync(file, content);
      expect(validateGeneratedArtifact(base, artifact).some(d => d.message.includes(message))).toBe(true);
    });
  }

  test('legitimate fallback paths in bash examples pass', () => {
    fs.writeFileSync(file, frontmatter + '```bash\nROOT=~/.claude/skills/gstack\n$B snapshot -i\n```');
    expect(validateGeneratedArtifact(base, artifact)).toEqual([]);
  });

  test('quoted names and multiline descriptions remain valid for every host', () => {
    fs.writeFileSync(file, '---\nname: "custom-skill"\ndescription: |\n  A legitimate multiline\n  description: with a colon.\n---\nBody.');
    for (const host of ALL_HOST_NAMES) {
      expect(validateGeneratedArtifact(base, { ...artifact, host })).toEqual([]);
    }
  });

  // Generated by /ship Step 7 coverage audit (GSTA-96).
  // Value: protects=skill:check rejects an unknown $B command or snapshot flag in a generated sections/preamble.md;
  //   fails_when='preamble' is dropped from the artifact kinds whose commands validateGeneratedArtifact checks;
  //   why_new=the all-host run above only proves valid preamble files pass; the section row covers kind 'section' alone;
  //   seam=none; no_claim=none beyond protects
  test('the shared preamble validates commands without requiring frontmatter', () => {
    for (const [content, message] of [['```bash\n$B snapshot --bogus\n```', 'Unknown snapshot flag'], ['```bash\n$B nonexistent-command\n```', 'unknown command']]) {
      fs.writeFileSync(file, content);
      const diagnostics = validateGeneratedArtifact(base, { ...artifact, kind: 'preamble', host: 'claude' });
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].message).toContain(message);
    }
  });

  test('carved sections also validate commands without requiring frontmatter', () => {
    fs.writeFileSync(file, '```bash\n$B snapshot --bogus\n```');
    const diagnostics = validateGeneratedArtifact(base, { ...artifact, kind: 'section', host: 'claude' });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain('Unknown snapshot flag');
  });

  test('per-skill-preamble emits sections/preamble.md and default mode safely prunes only generated regular files', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-preamble-mode-'));
    try {
      const perSkill = await runGeneration({ host: 'codex', outputRoot: path.join(tmp, 'per-skill'), contentLinkRoot: null, perSkillSharedPreamble: true });
      expect(perSkill.exitCode, JSON.stringify(perSkill.diagnostics)).toBe(0);
      const perSkillReview = path.join(tmp, 'per-skill', '.agents/skills/gstack-review/SKILL.md');
      const perSkillPreamble = path.join(tmp, 'per-skill', '.agents/skills/gstack-review/sections/preamble.md');
      expect(fs.readFileSync(perSkillReview, 'utf8')).toContain('Read `sections/preamble.md`');
      expect(fs.existsSync(perSkillPreamble)).toBe(true);

      const cleanDir = path.join(tmp, 'clean');
      const staleFile = path.join(cleanDir, '.agents/skills/gstack-review/sections/preamble.md');
      fs.mkdirSync(path.dirname(staleFile), { recursive: true });
      fs.writeFileSync(staleFile, '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n# gstack shared preamble (codex)\n');

      const outside = path.join(tmp, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      const outsidePreamble = path.join(outside, 'preamble.md');
      fs.writeFileSync(outsidePreamble, '<!-- AUTO-GENERATED from SKILL.md.tmpl -->\n# gstack shared preamble (codex)\n');
      const symSections = path.join(cleanDir, '.agents/skills/gstack-qa/sections');
      fs.mkdirSync(path.dirname(symSections), { recursive: true });
      if (process.platform !== 'win32') fs.symlinkSync(outside, symSections);

      const canon = await runGeneration({ host: 'codex', outputRoot: cleanDir, contentLinkRoot: null });
      expect(canon.exitCode, JSON.stringify(canon.diagnostics)).toBe(0);
      expect(fs.existsSync(staleFile)).toBe(false);
      expect(fs.existsSync(path.join(cleanDir, '.agents/skills/gstack/references/preamble.md'))).toBe(true);
      expect(fs.existsSync(outsidePreamble)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});
