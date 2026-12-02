import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { loadSkillPacks, resolveSkillPacks } from '../lib/skill-packs';

const ROOT = path.resolve(import.meta.dir, '..');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mktemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function measureExclPreambleBytes(content: string): { totalBytes: number; exclPreambleBytes: number; estTokens: number } {
  const start = content.indexOf('## Preamble (run first)');
  expect(start).toBeGreaterThan(-1);
  const bodyIdx = content.indexOf('\n# /digital-twin', start);
  expect(bodyIdx).toBeGreaterThan(start);
  const totalBytes = Buffer.byteLength(content);
  const preambleBytes = Buffer.byteLength(content.slice(start, bodyIdx + 1));
  const exclPreambleBytes = totalBytes - preambleBytes;
  return { totalBytes, exclPreambleBytes, estTokens: Math.ceil(exclPreambleBytes / 4) };
}

describe('/digital-twin skill budget, opt-in placement, and public cleanliness', () => {
  test('stays uncarved (no sections/) and within <=7,000 B excl. preamble (<=1,750 est. core tokens)', () => {
    expect(fs.existsSync(path.join(ROOT, 'digital-twin', 'sections'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'digital-twin', 'sections', 'manifest.json'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'digital-twin', 'references', 'tool-recipes.md'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'digital-twin', 'references', 'contract-honesty.md'))).toBe(true);

    const tmpl = fs.readFileSync(path.join(ROOT, 'digital-twin', 'SKILL.md.tmpl'), 'utf8');
    const rendered = fs.readFileSync(path.join(ROOT, 'digital-twin', 'SKILL.md'), 'utf8');
    expect(Buffer.byteLength(tmpl)).toBeLessThanOrEqual(7_000);
    const { exclPreambleBytes, estTokens } = measureExclPreambleBytes(rendered);
    expect(exclPreambleBytes).toBeLessThanOrEqual(7_000);
    expect(estTokens).toBeLessThanOrEqual(1_750);

    // Mandatory spike field catches must stay present in the skill body.
    expect(rendered).toContain('loopback');
    expect(rendered).toContain('Retry-After');
    expect(rendered).toContain('application/problem+json');
    expect(rendered).toContain('E2E_TWIN_UNUSED');
  });

  test('is opt-in under dev-tools pack with +0 B added to default Core-10 installs', () => {
    const registry = loadSkillPacks(ROOT);
    expect(registry.packs.core?.skills).not.toContain('digital-twin');
    expect(registry.packs['dev-tools']?.skills).toContain('digital-twin');
    expect(resolveSkillPacks({ packs: 'core', registry }).enabledSkills.has('digital-twin')).toBe(false);
    expect(resolveSkillPacks({ packs: 'core', includes: 'digital-twin', registry }).enabledSkills.has('digital-twin')).toBe(true);
    expect(resolveSkillPacks({ packs: 'dev-tools', registry }).enabledSkills.has('digital-twin')).toBe(true);
  });

  test('renders cleanly for Codex under gstack-digital-twin without sections/', () => {
    const outDir = mktemp('gstack-dt-codex-');
    const res = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', outDir],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    expect(res.status, res.stderr || res.stdout).toBe(0);
    const codexSkill = path.join(outDir, '.agents', 'skills', 'gstack-digital-twin', 'SKILL.md');
    expect(fs.existsSync(codexSkill)).toBe(true);
    expect(fs.existsSync(path.join(outDir, '.agents', 'skills', 'gstack-digital-twin', 'sections'))).toBe(false);
    const content = fs.readFileSync(codexSkill, 'utf8');
    expect(content).toContain('name: digital-twin');
    expect(content).toContain('$GSTACK_ROOT/bin/gstack-e2e-receipt');
  });

  test('new public skill, docs, CLI, and demo files contain no internal codes or private references', () => {
    const publicFiles = [
      'digital-twin/SKILL.md.tmpl',
      'digital-twin/SKILL.md',
      'digital-twin/references/tool-recipes.md',
      'digital-twin/references/contract-honesty.md',
      'docs/digital-twin.md',
      'lib/e2e-receipt.ts',
      'lib/e2e-receipt-cli.ts',
      'lib/result-codes-e2e.ts',
      'test/fixtures/digital-twin/stripe-webhook/stripe-twin.ts',
      'test/fixtures/digital-twin/stripe-webhook/app-driver.ts',
    ];
    const forbidden = [
      /\b(?:GST|GSTA|FOUN|GBRA|GBEV|ALPH)-\d+\b/,
      /\bWintermute\b/i,
      /\bgbrain\b/i,
      /\bdtu-v1\b/i,
      /\bR(?:1[0-4]\d|[1-9]\d?)\b/,
    ];
    for (const rel of publicFiles) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const re of forbidden) {
        expect(re.test(content), `forbidden pattern ${re} in ${rel}`).toBe(false);
      }
    }
  });
});
