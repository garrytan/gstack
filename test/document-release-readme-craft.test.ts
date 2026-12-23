import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runGeneration } from '../scripts/gen-skill-docs';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let generated: string;

beforeAll(async () => {
  generated = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-release-readme-craft-'));
  for (const host of ['claude', 'codex', 'factory'] as const) {
    const res = await runGeneration({ host, outputRoot: generated, contentLinkRoot: null, log: () => {} });
    expect(res.exitCode).toBe(0);
  }
});

afterAll(() => fs.rmSync(generated, { recursive: true, force: true }));

describe('/document-release conditional readme-craft check', () => {
  test('lives in audit-scope (lazy section), keeping SKILL.md skeleton free of always-on tax', () => {
    const skillTmpl = read('document-release/SKILL.md.tmpl');
    const skillMd = read('document-release/SKILL.md');
    expect(skillTmpl).not.toContain('readme-lint.mjs');
    expect(skillMd).not.toContain('readme-lint.mjs');
    expect(skillMd).not.toContain('## README quality check');

    const auditScope = read('document-release/sections/audit-scope.md');
    expect(auditScope).toContain('## README quality check (conditional on README.md edits)');
  });

  test('gates strictly on README.md edits at Step 6 and Step 9 (including post-Step-6 first edits)', () => {
    const scope = read('document-release/sections/audit-scope.md');
    const section = scope.slice(scope.indexOf('## README quality check'));
    expect(section).toContain('Run ONLY when `README.md` is modified');
    expect(section).toContain('edited by Steps 3–6');
    expect(section).toContain('When `README.md` is untouched, skip this entire section');
    expect(section).toContain('never run external lint scripts or extra checks on non-README runs');
    expect(section).toContain('in ship-owned');
    expect(section).toContain('skip in ship-owned mode');

    const releaseBody = read('document-release/sections/release-body.md');
    const step2 = releaseBody.slice(releaseBody.indexOf('## Step 2:'), releaseBody.indexOf('## Step 3:'));
    const step6 = releaseBody.slice(releaseBody.indexOf('## Step 6:'), releaseBody.indexOf('## Step 7:'));
    const step9 = releaseBody.slice(releaseBody.indexOf('## Step 9:'));
    expect(step2).not.toContain('conditional README quality check');
    expect(step6).toContain('Conditional README quality check');
    expect(step6).toContain('Steps 3–6, including item 5 above');
    expect(step6.replace(/\s+/g, ' ')).toContain('on the final `README.md` bytes');
    expect(step6).toContain('Skip completely when `README.md`');
    expect(step9).toContain('**README check before staging:**');
    expect(step9.replace(/\s+/g, ' ')).toContain('made the first edit');
    expect(step9.indexOf('**README check before staging:**')).toBeLessThan(step9.indexOf('**Commit:**'));
  });

  test('documents Stage 1 trusted-path readme-lint.mjs (never repo-local) plus graceful 4-point inline fallback', () => {
    const scope = read('document-release/sections/audit-scope.md');
    const section = scope.slice(scope.indexOf('## README quality check'));
    expect(section).toContain('readme-lint.mjs');
    expect(section).toContain('outside** the audited');
    expect(section).toContain('never** execute a');
    expect(section).toContain('repo-local script from the audited checkout');
    expect(section).not.toContain('or `skills/readme-craft/scripts/readme-lint.mjs`');
    expect(section).toContain('when `readme-lint.mjs` or `node` is unavailable');
    expect(section).toContain('Graceful fallback');
    expect(section).toContain('Links & commands');
    expect(section).toContain('Fork badges & URLs');
    expect(section).toContain('Secret & private-path leaks');
    expect(section).toContain('Prose & scannability (skip fenced code blocks and inline code)');
    expect(section).toContain('>80 words');
    expect(section).toContain('>3,000 words');
  });

  test('documents Stage 2 pre-send gstack-redact gate, host-resolved consent check, and advisory 4-axis rubric', () => {
    const scope = read('document-release/sections/audit-scope.md');
    const section = scope.slice(scope.indexOf('## README quality check'));
    expect(section).toContain('Stage 2 — Cross-family cold-developer gate');
    expect(section).toContain('Pre-send leak gate (mandatory)');
    expect(section).toContain('/bin/gstack-redact --from-file README.md --json');
    expect(section).toContain('never sent to external judges');
    expect(section).toContain('local leak scanner unavailable');
    expect(section).toContain('/bin/gstack-config get --stored codex_reviews');
    expect(section).not.toContain('`gstack-config get --stored codex_reviews`');
    expect(section).toContain('GSTACK_NO_VOICE');
    expect(section).toContain('CODEX_MODE=disabled');
    expect(section).toContain('docs/privacy.md');
    expect(section).toContain('Stage 2: unavailable');
    expect(section).toContain('Above-the-Fold Clarity');
    expect(section).toContain('Setup & First Win');
    expect(section).toContain('Verified Accuracy & Honest Limits');
    expect(section).toContain('Zero Slop & Scannability');
    expect(section).toContain('`>=7/10`');
    expect(section).toContain('until a pass has none');
    expect(section).toContain('advisory quality bar, never a');
  });

  test('preserves the hard blocking floor and keeps secret leaks always blocking in ship-owned mode', () => {
    const scope = read('document-release/sections/audit-scope.md');
    const floor = scope.slice(scope.indexOf('3. **Blocking floor:**'));
    expect(floor).toContain('Hard-block **only** on secret or private-path leaks');
    expect(floor).toContain('broken relative');
    expect(floor).toContain('nonexistent commands/flags');
    expect(floor).toContain('unverified/fabricated numbers');
    expect(floor).toContain('secret or private-path leaks are always `blockers`');
    expect(floor).toContain('to defects introduced or touched');
    expect(floor).toContain('as `decisions`');
    expect(floor).toContain('never stall a release over style');
  });

  test('renders across Claude, Codex, and Factory hosts with host-resolved helper paths and zero internal codes', () => {
    // Claude carves audit-scope into sections/; Codex and Factory inline it into SKILL.md.
    const outputs = [
      { file: path.join(generated, 'document-release/sections/audit-scope.md'), prefix: '~/.claude/skills/gstack/bin/' },
      { file: path.join(generated, '.agents/skills/gstack-document-release/SKILL.md'), prefix: '$GSTACK_ROOT/bin/' },
      { file: path.join(generated, '.factory/skills/gstack-document-release/SKILL.md'), prefix: '$GSTACK_ROOT/bin/' },
    ];
    for (const { file, prefix } of outputs) {
      expect(fs.existsSync(file)).toBe(true);
      const body = fs.readFileSync(file, 'utf8');
      expect(body).toContain('## README quality check (conditional on README.md edits)');
      expect(body).toContain(`${prefix}gstack-config get --stored codex_reviews`);
      expect(body).toContain(`${prefix}gstack-redact --from-file README.md --json`);
      expect(body).not.toMatch(/\b(?:GST|GSTA|GBRA|GEVA|FOUN|HARN|ALPH)-\d+\b/);
      expect(body).not.toMatch(/\bR(?:[1-9]\d?|1[0-5]\d)\b/);
      expect(body).not.toMatch(/\/data\/|\/home\/user\//);
    }
  });
});
