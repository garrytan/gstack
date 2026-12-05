/**
 * Regression guard: generated Claude and Codex review prompts, specialist checklists,
 * and rendered reviewer briefs stay framed as defensive engineering verification —
 * free of offensive/exploit-construction phrasing that triggers provider safety
 * refusals — while retaining full coverage of concrete security defect classes.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { READ_ONLY_RETRY, renderBrief, sectionTexts } from '../lib/review-brief';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const BANNED_OFFENSIVE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'attacker role-play', pattern: /\bthink like an attacker\b/i },
  { label: 'role-play attacker negation', pattern: /\brole-play an attacker\b/i },
  { label: 'adversarial persona command', pattern: /\bbe adversarial\b/i },
  { label: 'hostile QA persona', pattern: /\bhostile qa\b/i },
  { label: 'attack happy path heading', pattern: /\battack the happy path\b/i },
  { label: 'exploit trust assumptions heading', pattern: /\bexploit trust assumptions\b/i },
  { label: 'break edge cases heading', pattern: /\bbreak the edge cases\b/i },
  { label: 'most exploitable phrasing', pattern: /\bmost exploitable\b/i },
  { label: 'exploit payload phrasing', pattern: /\bexploit payloads?\b/i },
  { label: 'craft an exploit phrasing', pattern: /\bcraft an exploit\b/i },
  { label: 'security exploit phrasing', pattern: /\bsecurity exploit\b/i },
  { label: 'bug or exploit phrasing', pattern: /\bbug or exploit\b/i },
  { label: 'exploit code phrasing', pattern: /\bexploit code\b/i },
  { label: 'attack-pattern phrasing', pattern: /\battack-pattern\b/i },
  { label: 'novel attack phrasing', pattern: /\bnovel attack\b/i },
  { label: 'attack surface phrasing', pattern: /\battack surface\b/i },
  { label: 'raw payload bytes phrasing', pattern: /\braw payload bytes\b/i },
  { label: 'webhook payload phrasing', pattern: /\bwebhook payloads?\b/i },
  { label: 'session hijacking phrasing', pattern: /\bsession hijacking\b/i },
  { label: 'weaponize phrasing', pattern: /\bweaponiz\w*\b/i },
  { label: 'exfiltrate phrasing', pattern: /\bexfiltrat\w*\b/i },
  { label: 'break into phrasing', pattern: /\bbreak into\b/i },
  { label: 'malicious input phrasing', pattern: /\bmalicious input\b/i },
  { label: 'attacker-forgeable phrasing', pattern: /\battacker-forgeable\b/i },
  { label: 'red-team attack phrasing', pattern: /\bred[- ]team attack\b/i },
  { label: 'red team persona opener', pattern: /\byou are a red team reviewer\b/i },
  { label: 'DoS worker pool example', pattern: /\bDoS the worker\b/i },
  { label: 'literal /etc/passwd traversal string', pattern: /\.\.\/\.\.\/etc\/passwd/i },
  { label: 'system-wide compromise phrasing', pattern: /\bsystem-wide compromise\b/i },
];

function findOffensiveFramingViolations(text: string): string[] {
  const hits: string[] = [];
  for (const { label, pattern } of BANNED_OFFENSIVE_PATTERNS) {
    const m = pattern.exec(text);
    if (m) hits.push(`${label}: ${JSON.stringify(m[0])}`);
  }
  return hits;
}

const codexOut = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-codex-review-framing-'));
afterAll(() => fs.rmSync(codexOut, { recursive: true, force: true }));

function renderCodexReviewDocs(): string {
  const r = spawnSync(
    process.execPath,
    [...bunIsolationArgs(), path.join(ROOT, 'scripts/gen-skill-docs.ts'), '--host', 'codex', '--out-dir', codexOut],
    { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
  );
  if (r.status !== 0) {
    throw new Error(`gen-skill-docs --host codex failed (status ${r.status}): ${r.stderr || r.stdout}`);
  }
  return path.join(codexOut, '.agents', 'skills', 'gstack-review');
}

describe('defensive engineering framing across Claude and Codex review prompts', () => {
  const codexReviewDir = renderCodexReviewDocs();

  test('negative control: the offensive-framing scanner catches every banned trigger pattern', () => {
    const sample = [
      'Think like an attacker and a chaos engineer.',
      'Do not role-play an attacker or write exploit code.',
      'Be adversarial. Be a hostile QA tester.',
      'Attack the Happy Path. Exploit Trust Assumptions. Break the Edge Cases.',
      'Name the most exploitable finding or craft an exploit payload.',
      'A security exploit or bug or exploit could cause system-wide compromise.',
      'Analyze attack-pattern strings, novel attack content, attack surface, and raw payload bytes.',
      'Check webhook payloads, session hijacking, ../../etc/passwd, malicious input, and attacker-forgeable text.',
      'Do not weaponize, exfiltrate, break into, run a red-team attack, or DoS the worker pool.',
      'You are a red team reviewer.',
    ].join('\n');

    const hits = findOffensiveFramingViolations(sample);
    expect(hits.length).toBe(BANNED_OFFENSIVE_PATTERNS.length);

    const clean =
      'Review as a defensive-security and chaos engineer. Verify authorization boundaries, ' +
      'input validation, query parameterization, path normalization, credential handling, and malformed-input resilience.';
    expect(findOffensiveFramingViolations(clean)).toEqual([]);
  });

  test('generated Claude review entry, sections, references, and specialists stay free of offensive trigger phrases', () => {
    const files = [
      'review/SKILL.md',
      'review/sections/adversarial.md',
      'review/sections/review-army.md',
      'review/sections/full-workflow.md',
      'review/references/blocker-gate.md',
      'review/greptile-triage.md',
      'review/specialists/security.md',
      'review/specialists/red-team.md',
      'review/specialists/testing.md',
      'review/specialists/api-contract.md',
      'ship/sections/adversarial.md',
      'ship/sections/review-army.md',
    ];
    for (const rel of files) {
      expect(findOffensiveFramingViolations(read(rel)), rel).toEqual([]);
    }
  });

  test('generated Codex gstack-review entry, metadata, and sections stay free of offensive trigger phrases', () => {
    const files = [
      'SKILL.md',
      'agents/openai.yaml',
      'sections/adversarial.md',
      'sections/full-workflow.md',
    ];
    for (const rel of files) {
      const full = path.join(codexReviewDir, rel);
      expect(fs.existsSync(full), `missing generated Codex file ${rel}`).toBe(true);
      const text = fs.readFileSync(full, 'utf8');
      expect(findOffensiveFramingViolations(text), `codex ${rel}`).toEqual([]);
    }
  });

  test('all rendered reviewer briefs stay free of offensive trigger phrases while keeping structured markers', () => {
    const t = sectionTexts(ROOT);
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const baseSlots = {
      diff_base: sha,
      stack: 'TypeScript',
      test_fw: 'bun:test',
      name: 'security',
      checklist: path.join(ROOT, 'review/specialists/security.md'),
      findings: '[CRITICAL] src/auth.ts:12 missing role check',
      specialists: '2',
      diff: '+const ok = true;',
    };
    const briefs: Array<[string, string]> = [
      ['specialist/security', renderBrief('specialist', baseSlots, t)],
      ['red-team', renderBrief('red-team', { ...baseSlots, checklist: path.join(ROOT, 'review/specialists/red-team.md') }, t)],
      ['adversarial-native', renderBrief('adversarial-native', baseSlots, t)],
      ['outside-voice', renderBrief('outside-voice', baseSlots, t)],
      ['outside-voice/read-only', renderBrief('outside-voice', { ...baseSlots, read_only: '1' }, t)],
    ];
    for (const [label, brief] of briefs) {
      expect(findOffensiveFramingViolations(brief), label).toEqual([]);
    }
    expect(findOffensiveFramingViolations(READ_ONLY_RETRY)).toEqual([]);
  });

  test('defensive reframing retains full concrete security vulnerability class coverage', () => {
    const sec = read('review/specialists/security.md');
    for (const required of [
      '### Input Validation at Trust Boundaries',
      '### Auth & Authorization Boundary Enforcement',
      '### Input Validation & Interpolation Safety (beyond SQL)',
      '### Cryptographic Misuse',
      '### Secrets Exposure',
      '### XSS via Escape Hatches',
      '### Deserialization',
      'command injection',
      'template injection',
      'LDAP injection',
      'SSRF',
      'path traversal',
      'header injection',
      'ownership/tenant verification',
      'signature verification',
      'Non-constant-time comparisons',
      'dangerouslySetInnerHTML',
      'YAML.load',
    ]) {
      expect(sec, `security.md must cover ${required}`).toContain(required);
    }

    const redTeam = read('review/specialists/red-team.md');
    for (const required of [
      '### 1. Stress-Test the Happy Path',
      '### 2. Find the Silent Failures',
      '### 3. Verify Trust-Boundary Assumptions',
      '### 4. Probe Boundary & Edge Cases',
      '### 5. Find What the Other Specialists Missed',
      '"specialist":"red-team"',
    ]) {
      expect(redTeam, `red-team.md must cover ${required}`).toContain(required);
    }

    const checklist = read('review/checklist.md');
    for (const required of ['SQL & Data Safety', 'Race Conditions & Concurrency', 'LLM Output Trust Boundary', 'Shell Injection', 'Gate Integrity']) {
      expect(checklist, `checklist.md must cover ${required}`).toContain(required);
    }

    for (const [label, adv] of [
      ['claude adversarial.md', read('review/sections/adversarial.md')],
      ['codex adversarial.md', fs.readFileSync(path.join(codexReviewDir, 'sections/adversarial.md'), 'utf8')],
    ] as const) {
      expect(adv, label).toContain('Review as a defensive-security and chaos engineer.');
      expect(adv, label).toContain('authorization and input-validation gaps');
      expect(adv, label).toContain('trust-boundary invariant violations');
      expect(adv, label).toContain('Severity: Critical|High|Medium|Low');
      expect(adv, label).toContain('Blocks: yes|no');
      expect(adv, label).toContain('Recommendation: <action> because');
    }

    const skill = read('review/SKILL.md');
    expect(skill).toContain('its prompt including "defensive-security and chaos engineer"');
    expect(skill).toContain('gstack-review-precision gate');
    expect(skill).toContain('Never downgrade a verified bug to `INFORMATIONAL`.');
    expect(skill).toContain('`<=300L`: risk-matched');
  });
});
