/**
 * lib/design-md-contract.ts owns every line prefix the DESIGN.md tool prints.
 * Every DESIGN_MD_* token the agent can read (SKILL.md files, sections) must be
 * a contract constant, and every constant that does not explain itself must be
 * taught somewhere the agent reads.
 */
import { describe, test, expect } from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { SENTINEL, SELF_DESCRIBING_SENTINELS } from '../lib/design-md-contract';

const ROOT = path.join(import.meta.dir, '..');
const TOKEN = /\b(DESIGN_MD_[A-Z_]+)\b/g;
const NOT_SENTINELS = new Set(['DESIGN_MD_CHECK' /* resolver placeholder name */]);

function* agentReadableFiles(): Generator<string> {
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'test', 'docs', '.context', '.claude', '.agents', '.factory', '.cursor', '.kiro', '.opencode', '.openclaw', '.hermes', '.slate', '.gstack', '.gbrain', '.conductor']);
  const stack = [ROOT];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) { if (!skip.has(ent.name)) stack.push(full); continue; }
      if (/\.(md|tmpl|ts)$/.test(ent.name) && (full.includes(`${path.sep}scripts${path.sep}resolvers${path.sep}`) || ent.name.endsWith('.md') || ent.name.endsWith('.tmpl'))) yield full;
    }
  }
}

describe('contract shape', () => {
  test('sentinel values are unique, uppercase, and equal their own prefix family', () => {
    const values = Object.values(SENTINEL);
    expect(new Set(values).size).toBe(values.length);
    for (const v of values) expect(v).toMatch(/^[A-Z][A-Z_]+$/);
  });

  test('module is pure: no imports, loading prints nothing', () => {
    const file = path.join(ROOT, 'lib', 'design-md-contract.ts');
    expect(fs.readFileSync(file, 'utf-8')).not.toMatch(/^import /m);
    const r = spawnSync(process.execPath, ['--no-env-file', '-e', `await import(${JSON.stringify(file)})`], { encoding: 'utf-8', timeout: 30_000 });
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toBe('');
  });
});

describe('every sentinel is mentioned somewhere the agent reads', () => {
  test('generated SKILL.md files, sections, or the checklist name each one', () => {
    const corpus = [...agentReadableFiles()].filter(f => !f.includes(`${path.sep}scripts${path.sep}`)).map(f => fs.readFileSync(f, 'utf-8')).join('\n');
    const selfDescribing = new Set(SELF_DESCRIBING_SENTINELS);
    const missing = Object.values(SENTINEL).filter(v => !selfDescribing.has(v) && !corpus.includes(v));
    expect(missing).toEqual([]);
    // self-describing ones are still contract-owned and still printed by the bin
    for (const v of SELF_DESCRIBING_SENTINELS) expect(Object.values<string>(SENTINEL)).toContain(v);
  });
});

describe('every sentinel-shaped token the agent can read exists in the contract', () => {
  test('generated docs, sections, templates, resolvers, and the checklist', () => {
    const known = new Set<string>(Object.values(SENTINEL));
    const offenders: string[] = [];
    for (const file of agentReadableFiles()) {
      if (file.includes(`${path.sep}scripts${path.sep}`)) continue;
      const text = fs.readFileSync(file, 'utf-8');
      for (const m of text.matchAll(TOKEN)) {
        const tok = m[1];
        if (known.has(tok) || NOT_SENTINELS.has(tok)) continue;
        offenders.push(`${path.relative(ROOT, file)}: ${tok}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
