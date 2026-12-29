import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ALL_HOST_CONFIGS } from '../hosts';
import { discoverTemplates } from '../scripts/discover-skills';

const ROOT = resolve(import.meta.dir, '..');
let output: string;

function rendered(host: (typeof ALL_HOST_CONFIGS)[number], skill: string): string {
  const dir = host.name === 'claude' ? join(output, skill)
    : join(output, host.hostSubdir, 'skills', `gstack-${skill}`);
  const sections = join(dir, 'sections');
  return readFileSync(join(dir, 'SKILL.md'), 'utf8') + (existsSync(sections)
    ? readdirSync(sections).filter(f => f.endsWith('.md')).sort()
      .map(f => '\n' + readFileSync(join(sections, f), 'utf8')).join('') : '');
}

describe('shared-code skill distribution', () => {
  beforeAll(() => {
    output = mkdtempSync(join(tmpdir(), 'gstack-shared-libs-render-'));
    const result = spawnSync('bun', ['run', 'scripts/gen-skill-docs.ts', '--host', 'all', '--out-dir', output],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
    expect(result.status, result.stderr).toBe(0);
  }, 120_000);
  afterAll(() => { if (output) rmSync(output, { recursive: true, force: true }); });

  test('the new authored template is discovered without a hand-maintained installer list', () => {
    expect(discoverTemplates(ROOT)).toContainEqual({
      tmpl: 'deslop-shared-libs/SKILL.md.tmpl', output: 'deslop-shared-libs/SKILL.md',
    });
    expect(readFileSync(join(output, 'gstack/llms.txt'), 'utf8')).toContain('deslop-shared-libs');
    expect(readFileSync(join(output, 'SKILL.md'), 'utf8')).toContain('invoke `/deslop-shared-libs`');
  });

  for (const host of ALL_HOST_CONFIGS) {
    test(`${host.name}: the audit carries the evaluation criteria`, () => {
      const standalone = rendered(host, 'deslop-shared-libs');
      expect(rendered(host, 'review')).not.toContain('### Shared-code evaluation rubric');
      expect(standalone.match(/### Shared-code evaluation rubric/g)?.length).toBe(1);
      expect(standalone).toContain('at least two verified, first-party authored source');
      expect(standalone).toContain('Count moved code on both sides');
      expect(standalone).not.toContain('{{SHARED_LIBS_RUBRIC}}');
      expect(standalone).not.toContain('gstack-skill-start');
      expect(standalone).not.toContain('gstack-skill-end');
      expect(standalone).not.toContain('## Preamble');
      expect(standalone).toContain('five metadata pages and fifty');
      expect(standalone).toContain('including repeated page numbers');
      expect(standalone).toContain('temporary files and files outside the repository');
      expect(standalone).toContain('Keep API responses and intermediate data on stdout or in memory');
      // Git safety is the installed helper from the trusted global runtime, not a retyped prefix.
      const safeGit = `~/${host.globalRoot}/bin/gstack-safe-git`;
      expect(standalone).toContain(`${safeGit} -C <repo> rev-parse --is-inside-work-tree`);
      expect(standalone).toContain(`${safeGit} ls-files --cached --others --exclude-standard -z`);
      expect(standalone).toContain('never bare `git`');
      expect(standalone).not.toContain('git --no-pager');
      expect(standalone).not.toContain('$GSTACK_ROOT');
      expect(standalone).not.toContain('{{SAFE_GIT}}');
      expect(standalone).toContain('python3 -I -S');
      expect(standalone).toContain('two explicit committed object IDs');
      expect(standalone).toContain('same Git tree');
      expect(standalone).toContain('Do not invoke Git');
      expect(standalone).toContain('transports, including `ls-remote`');
      expect(standalone).toContain('including by decoding loose');
    });
  }

  test('Codex /review starts no specialists and carries no shared-code pass', () => {
    const review = rendered(ALL_HOST_CONFIGS.find(host => host.name === 'codex')!, 'review');
    expect(review).not.toContain('### Dispatch specialists');
    expect(review).not.toContain('sharedLibsFingerprint');
  });

  test('every rendered recommendation names a concrete risk, never "none"', () => {
    // C3: shared-libs-opportunity-judgment reds 37193478719 t3 and 37195203538 t1 wrote
    // "Main risk: none found inside the repo" / "none in behavior" for the top recommendation.
    for (const host of ALL_HOST_CONFIGS) {
      const text = rendered(host, 'deslop-shared-libs').replace(/\s+/g, ' ');
      expect(text, host.name).toContain('name the main risk or uncertainty: a concrete behavior that could differ after migration, or the shared-failure blast radius, never "none".');
    }
  });

  // Concise report-only description with duplicated-utility scope + when-to-use clause, well under the 160-char and 260-byte catalog caps.
  test('standalone catalog entry stays exact and within catalog budget', () => {
    const skill = readFileSync(join(output, 'deslop-shared-libs/SKILL.md'), 'utf8');
    const description = skill.match(/^description: (.+)$/m)?.[1];
    expect(description).toBe('"Find duplicated utilities and deduplicate shared code in recent work (report-only). Use for: find code worth sharing. (gstack)"');
    expect(Buffer.byteLength('deslop-shared-libs') + Buffer.byteLength(description!)).toBe(146);
  });
});
