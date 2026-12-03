/**
 * The README and docs/why-gstack.md are gstack's front door. Both once kept
 * advertising skills after they were cut (`/cso`'s "security officer" line
 * outlived the skill by days). Every `/<skill>` they name must be a skill that
 * ships: the `name:` of a top-level SKILL.md.tmpl. A cut skill may still be
 * named on a line that says it was removed, deleted or cut.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const DOCS = ['README.md', 'docs/why-gstack.md'];
const EXTERNAL = new Set(['impeccable', 'plugin']);
const REMOVED_LINE = /\b(removed|deleted|cut)\b/i;

export function slashCommands(text: string): { name: string; line: number; removed: boolean }[] {
  const out: { name: string; line: number; removed: boolean }[] = [];
  text.split('\n').forEach((l, i) => {
    for (const m of l.matchAll(/(?:^|[\s(\[`'"])\/([a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?)(?![\w/-]|:[a-z]|\.\w)/g)) out.push({ name: m[1]!, line: i + 1, removed: REMOVED_LINE.test(l) });
  });
  return out;
}

export function driftedCommands(text: string, shipped: Set<string>): string[] {
  return slashCommands(text).filter(c => !shipped.has(c.name) && !EXTERNAL.has(c.name) && !c.removed).map(c => `${c.line}: /${c.name}`);
}

function shippedSkills(): Set<string> {
  const names = new Set<string>();
  for (const dir of fs.readdirSync(ROOT, { withFileTypes: true })) {
    const file = path.join(ROOT, dir.name, 'SKILL.md.tmpl');
    if (!dir.isDirectory() || !fs.existsSync(file)) continue;
    const name = /^name:\s*(\S+)/m.exec(fs.readFileSync(file, 'utf8'))?.[1];
    if (name) names.add(name);
  }
  const pluginsDir = path.join(ROOT, 'plugins');
  if (fs.existsSync(pluginsDir)) {
    for (const pdir of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!pdir.isDirectory()) continue;
      const cmdsDir = path.join(pluginsDir, pdir.name, 'commands');
      if (!fs.existsSync(cmdsDir)) continue;
      for (const f of fs.readdirSync(cmdsDir, { withFileTypes: true })) {
        if (f.isFile() && f.name.endsWith('.md')) names.add(`${pdir.name}:${f.name.slice(0, -3)}`);
      }
    }
  }
  return names;
}

describe('front-door docs name only shipped skills', () => {
  const shipped = shippedSkills();

  // Value: protects=the detector catches an advertised cut skill and ignores paths, URLs and marked removals;
  //   fails_when=the pattern misses a backticked or bare command, or flags a file path; why_new=README sold /cso after it was cut;
  //   seam=none; no_claim=which skills ship
  test('the detector flags a cut skill, and skips paths, URLs and lines that mark it removed (controls)', () => {
    const known = new Set(['review', 'qa', 'browse']);
    expect(driftedCommands('A security officer: run `/cso` for an audit.', known)).toEqual(['1: /cso']);
    expect(driftedCommands('Then /investigate the bug.\nUse /browse.', known)).toEqual(['1: /investigate']);
    expect(driftedCommands('`/cso` was removed after a plain prompt won.', known)).toEqual([]);
    expect(driftedCommands('See docs/skills.md, ~/.claude/skills/gstack, https://x.com/garrytan and /usr/local/bin/bun or /tmp/a.txt.', known)).toEqual([]);
    expect(driftedCommands('Run `/review`, then (/qa).', known)).toEqual([]);
    expect(driftedCommands('Install with `/plugin marketplace add garrytan/gstack`.', known)).toEqual([]);
    const withPlugin = new Set([...known, 'gstack:gstack-setup']);
    expect(driftedCommands('Run `/gstack:gstack-setup` inside Claude Code.', withPlugin)).toEqual([]);
    expect(driftedCommands('Run `/gstack:missing-cmd` inside Claude Code.', withPlugin)).toEqual(['1: /gstack:missing-cmd']);
    expect(driftedCommands('Use /cso: the security officer.', known)).toEqual(['1: /cso']);
  });

  // Value: protects=README and why-gstack never advertise a skill that no longer ships;
  //   fails_when=a skill directory is deleted or renamed while a front-door doc still names it; why_new=no test read these two docs for skill names;
  //   seam=none; no_claim=deep-dive pages in docs/skills.md
  test('every /<skill> in README.md and docs/why-gstack.md ships', () => {
    expect(shipped.has('review') && shipped.has('gstack-ship') && shipped.has('office-hours')).toBe(true);
    expect(shipped.has('cso') || shipped.has('investigate')).toBe(false);
    for (const doc of DOCS) {
      const text = fs.readFileSync(path.join(ROOT, doc), 'utf8');
      expect(slashCommands(text).length, doc).toBeGreaterThan(5);
      expect({ doc, drifted: driftedCommands(text, shipped) }).toEqual({ doc, drifted: [] });
    }
  });
});
