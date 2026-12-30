import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createSnapshot, prepareMethodology } from '../bin/gstack-autoplan-snapshot';
import { writePrompts } from '../lib/autoplan-prompts';
import { DX_ERROR_COMPACT, DX_ERROR_CONTRACT, DX_ERROR_ITEMS } from '../lib/dx-error-contract';

const ROOT = resolve(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const owned: string[] = [];
afterEach(() => { for (const dir of owned.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('agent-ready error contract reaches every DX reviewer', () => {
  test('the contract names all eight items, both caps and the failure-class rule', () => {
    for (const item of DX_ERROR_ITEMS) {
      expect(DX_ERROR_CONTRACT).toContain(`**${item}**`);
      expect(DX_ERROR_COMPACT).toContain(`${item} (`);
    }
    for (const text of [DX_ERROR_CONTRACT, DX_ERROR_COMPACT]) {
      expect(text).toContain('CAP4:<path>:<item>');
      expect(text).toContain('CAP6:<path>:<item>');
      expect(text).toContain('CAP4:<path>:<item> <what fails>');
      expect(text).toContain('CAP6:<path>:<item> <what fails>');
      expect(text).toContain('4/10');
      expect(text).toContain('6/10');
      expect(text).toMatch(/[Uu]sage (and|or) validation error/);
      expect(text).toMatch(/unexpected failures only/i);
    }
  });

  test('the snapshot literal equals the compact form, and the built native DX prompt carries it', () => {
    const snapshotSource = read('bin/gstack-autoplan-snapshot.ts');
    expect(snapshotSource).toContain(`3. Error handling: ${DX_ERROR_COMPACT}`);
    const dir = mkdtempSync(join(tmpdir(), 'gstack-dx-contract-')); owned.push(dir);
    const active = join(dir, 'active.md');
    const restore = join(dir, 'restore.md');
    writeFileSync(active, '# Plan\n\n## Implementation plan\nShip a CLI.\n## Review record\n');
    writeFileSync(restore, 'Ship a CLI.\n');
    const method = prepareMethodology('dx', join(ROOT, 'plan-devex-review/SKILL.md'), restore);
    const snapshot = createSnapshot('dx', active, restore, method.methodologyPath);
    expect(snapshot.nativePrompt).toContain(DX_ERROR_COMPACT);
    const prompts = writePrompts({ phase: 'dx', snapshot, outDir: dir, priorConsensus: [] });
    expect(readFileSync(prompts.native, 'utf8')).toContain(DX_ERROR_COMPACT);
    expect(readFileSync(prompts.outside, 'utf8')).toContain(DX_ERROR_COMPACT);
  });

  test('the public doc is generated from the contract', () => {
    const body = DX_ERROR_CONTRACT.slice(DX_ERROR_CONTRACT.indexOf('| Item |'));
    expect(read('docs/agent-ready-errors.md')).toContain(body);
  });
});
