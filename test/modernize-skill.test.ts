/**
 * /modernize: the push can't overwrite somebody else's work, no pull request
 * is closed by the skill, and the skill is listed where every skill is listed.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tmpl = read('modernize/SKILL.md.tmpl');
const skill = read('modernize/SKILL.md');

describe('/modernize skill', () => {
  test('frontmatter: tier 2, sensitive, a Codex default prompt and the four triggers', () => {
    expect(tmpl.startsWith('---\nname: modernize\npreamble-tier: 2\n')).toBe(true);
    expect(tmpl).toMatch(/^sensitive: true$/m);
    expect(tmpl).toMatch(/^codex_default_prompt: "Use \$modernize to /m);
    for (const t of ['modernize this pr', 'rebase this old pr', 'revive this branch', 'is this pr still worth landing']) {
      expect(tmpl, t).toContain('  - ' + t + '\n');
    }
    expect(skill.slice(0, skill.indexOf('\n---', 4))).not.toContain('codex_default_prompt');
  });

  test('nobody else\'s push is lost: the push is pinned to the head it started from, and --force alone never appears', () => {
    expect(skill).toMatch(/--force-with-lease=/);
    expect(skill).not.toMatch(/git push (-f|--force)(?!-with-lease)/);
  });

  test('it never closes a pull request by itself', () => {
    expect(skill).not.toMatch(/gh pr close/);
  });

  test('/careful already rates the lease push MEDIUM, so no new HIGH pattern was added', () => {
    expect(read('careful/SKILL.md.tmpl')).toContain('`--force-with-lease` is never HIGH');
  });

  test('is listed where every skill is listed', () => {
    expect(read('docs/skills.md')).toMatch(/^\| \*\*Maintainer\*\* \|.*`\/modernize`/m);
    expect(read('docs/skills.md')).toMatch(/^\| \[`\/modernize`\]\(#modernize\) \| /m);
    expect(read('docs/skills.md')).toContain('## `/modernize`');
    expect(read('SKILL.md.tmpl')).toContain('type `/modernize`');
    expect(read('gstack/llms.txt')).toContain('[/modernize](modernize/SKILL.md)');
    expect(read('docs/PROJECT_STRUCTURE.md')).toMatch(/^├── modernize\//m);
    expect(read('lib/doctor-components.ts')).toMatch(/^  modernize: CLAUDE_ONLY,$/m);
  });
});
