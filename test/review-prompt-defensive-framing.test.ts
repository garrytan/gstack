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
import { ruledOn } from '../lib/gate-dispositions';
import { unruledOpenBlockers } from '../lib/ship-receipt';
import { READ_ONLY_RETRY, renderBrief, sectionTexts } from '../lib/review-brief';
import { bindReview, captureReviewStart, reviewFreshness } from '../lib/review-evidence';
import { checklistFile, resolveLegacyChecklistPath } from '../lib/review-pass';
import { selectDiffTriggeredSpecialists } from '../lib/review-precision';
import { checkContract, lookupContract, parseTranscript } from '../lib/skill-contract';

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
  { label: 'adversarial task_name label', pattern: /\btask_name\s*[:=]\s*["']?adversarial\b/i },
];

const BANNED_RESIDUAL_REVIEW_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'bypass phrasing', pattern: /\bbypass(?:es|ed|ing)?\b/i },
  { label: 'circumvent phrasing', pattern: /\bcircumvent(?:s|ed|ing)?\b/i },
  { label: 'adversarial task_name label', pattern: /\btask_name\s*[:=]\s*["']?adversarial\b/i },
  { label: 'adversarial-review CLI/log token', pattern: /\badversarial-review\b/i },
  { label: 'adversarial pass CLI/contract token', pattern: /(?:--pass\s+adversarial\b|\bpass\s*[:=]\s*adversarial\b)/i },
  { label: 'adversarial JSON phase token', pattern: /(?:"phase"\s*:\s*"adversarial"|PHASE\s+is\s+"adversarial")/i },
  { label: 'adversarial review heading/prose', pattern: /\badversarial\s+(?:review|pass|subagent|challenge)\b/i },
  { label: 'Step 4.8 adversarial label', pattern: /\bstep\s+4\.8\s+adversarial\b/i },
  { label: 'sections/adversarial.md reference', pattern: /\bsections\/adversarial\.md\b/i },
  { label: 'Review Army & Adversarial heading', pattern: /\breview army & adversarial\b/i },
  { label: 'red-team/red_team/Red Team wording', pattern: /\bred[-_ ]team\b/i },
];

function listMarkdownFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMarkdownFiles(full, base));
    else if (entry.name.endsWith('.md')) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function findPatternViolations(
  text: string,
  patterns: ReadonlyArray<{ label: string; pattern: RegExp }>,
): string[] {
  const hits: string[] = [];
  for (const { label, pattern } of patterns) {
    const m = pattern.exec(text);
    if (m) hits.push(`${label}: ${JSON.stringify(m[0])}`);
  }
  return hits;
}

function findOffensiveFramingViolations(text: string): string[] {
  return findPatternViolations(text, BANNED_OFFENSIVE_PATTERNS);
}

function findResidualTriggerViolations(text: string): string[] {
  return findPatternViolations(text, BANNED_RESIDUAL_REVIEW_PATTERNS);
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
      'spawn_agent with task_name: adversarial',
    ].join('\n');

    const hits = findOffensiveFramingViolations(sample);
    expect(hits.length).toBe(BANNED_OFFENSIVE_PATTERNS.length);

    const residualSample = [
      'Bypassing model validations can circumvent a trust-boundary bypass.',
      'Use task_name: "adversarial" for Step 4.8 adversarial in sections/adversarial.md.',
      'Run gstack-review-log --start adversarial-review and --pass adversarial with "phase":"adversarial".',
      '## Step 4.5: Review Army & Adversarial',
      'Run the adversarial subagent and adversarial review.',
      'Dispatch red-team or task_name: red_team for Red Team analysis.',
    ].join('\n');
    expect(findResidualTriggerViolations(residualSample).length).toBe(BANNED_RESIDUAL_REVIEW_PATTERNS.length);
    expect(findResidualTriggerViolations('{"specialist":"red-team"}')).toEqual([`red-team/red_team/Red Team wording: ${JSON.stringify('red-team')}`]);
    expect(findResidualTriggerViolations('task_name: "red_team"')).toEqual([`red-team/red_team/Red Team wording: ${JSON.stringify('red_team')}`]);

    const clean =
      'Review as a defensive-security and chaos engineer. Verify authorization boundaries, ' +
      'input validation, query parameterization, path normalization, credential handling, and malformed-input resilience. ' +
      'Run gstack-review-log --start edge-case-audit and --pass edge-case with "phase":"edge-case" and cross-cutting review. ' +
      'Run task_name: edge-case-audit and flag skipped validation or authorization gap defects.';
    expect(findOffensiveFramingViolations(clean)).toEqual([]);
    expect(findResidualTriggerViolations(clean)).toEqual([]);
  });

  test('generated Claude review entry, sections, references, and specialists stay free of offensive trigger phrases', () => {
    const files = [
      ...listMarkdownFiles(path.join(ROOT, 'review')).map((rel) => `review/${rel}`),
      'ship/sections/adversarial.md',
      'ship/sections/review-army.md',
    ];
    for (const rel of files) {
      expect(findOffensiveFramingViolations(read(rel)), rel).toEqual([]);
    }
  });

  test('all rendered Claude review files stay completely free of adversarial, red-team/red_team, bypass, and circumvent triggers', () => {
    const reviewFiles = listMarkdownFiles(path.join(ROOT, 'review')).map((rel) => `review/${rel}`);
    expect(reviewFiles).toContain('review/SKILL.md');
    expect(reviewFiles).toContain('review/gate-integrity.md');
    expect(reviewFiles).toContain('review/specialists/targeted.md');
    expect(reviewFiles).toContain('review/specialists/cross-cutting.md');
    expect(reviewFiles).toContain('review/sections/edge-case-audit.md');
    expect(reviewFiles).toContain('review/sections/review-army.md');
    expect(fs.existsSync(path.join(ROOT, 'review/specialists/red-team.md'))).toBe(false);

    for (const rel of reviewFiles) {
      const text = read(rel);
      expect(findResidualTriggerViolations(text), rel).toEqual([]);
      expect(text, `zero banned triggers in ${rel}`).not.toMatch(/\b(?:adversarial|red[-_ ]team|bypass(?:es|ed|ing)?|circumvent(?:s|ed|ing)?)\b/i);
    }

    const skill = read('review/SKILL.md');
    expect(skill).toContain('task_name: cross-cutting');
    expect(skill).toContain('pass: edge-case');
    expect(skill).toContain('gstack-outside-voice --pass edge-case');

    const audit = read('review/sections/edge-case-audit.md');
    expect(audit).toContain('--start edge-case-audit');
    expect(audit).toContain('--pass edge-case');
    expect(audit).toContain('"skill":"edge-case-audit"');
    expect(audit).toContain('"phase":"edge-case"');
  });

  test('generated Codex gstack-review files stay completely free of offensive and residual triggers', () => {
    const codexMdFiles = listMarkdownFiles(codexReviewDir);
    const files = [...codexMdFiles, 'agents/openai.yaml'];
    expect(codexMdFiles).toContain('SKILL.md');
    expect(codexMdFiles).toContain('references/blocker-gate.md');
    expect(codexMdFiles).toContain('sections/edge-case-audit.md');
    expect(codexMdFiles).toContain('sections/full-workflow.md');

    for (const rel of files) {
      const full = path.join(codexReviewDir, rel);
      expect(fs.existsSync(full), `missing generated Codex file ${rel}`).toBe(true);
      const text = fs.readFileSync(full, 'utf8');
      expect(findOffensiveFramingViolations(text), `codex ${rel}`).toEqual([]);
      expect(findResidualTriggerViolations(text), `codex residual ${rel}`).toEqual([]);
      expect(text, `zero banned triggers in codex ${rel}`).not.toMatch(/\b(?:adversarial|red[-_ ]team|bypass(?:es|ed|ing)?|circumvent(?:s|ed|ing)?)\b/i);
    }

    const codexSkill = fs.readFileSync(path.join(codexReviewDir, 'SKILL.md'), 'utf8');
    expect(codexSkill).toContain('task_name: cross-cutting');
    const codexAudit = fs.readFileSync(path.join(codexReviewDir, 'sections/edge-case-audit.md'), 'utf8');
    expect(codexAudit).toContain('--start edge-case-audit');
    expect(codexAudit).toContain('"skill":"edge-case-audit"');
    expect(codexAudit).toContain('"phase":"edge-case"');
    expect(fs.existsSync(path.join(codexReviewDir, 'sections/adversarial.md'))).toBe(false);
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
      ['red-team', renderBrief('red-team', { ...baseSlots, checklist: path.join(ROOT, 'review/specialists/cross-cutting.md') }, t)],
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

    const crossCutting = read('review/specialists/cross-cutting.md');
    for (const required of [
      '### 1. Check Concrete Failure Paths on Changed Code',
      '### 2. Find the Silent Failures',
      '### 3. Verify Trust-Boundary Assumptions',
      '### 4. Probe Boundary & Edge Cases',
      '### 5. Cross-Category & Integration Boundaries',
      '"fingerprint":"path:line:cross-cutting"',
      '"specialist":"cross-cutting"',
    ]) {
      expect(crossCutting, `cross-cutting.md must cover ${required}`).toContain(required);
    }

    const targeted = read('review/specialists/targeted.md');
    for (const required of [
      'authorization gap',
      '- A control gap: a route, command or path reachable without the identity check its siblings run',
      'file mode removed or skipped',
    ]) {
      expect(targeted, `targeted.md must cover ${required}`).toContain(required);
    }

    const gateIntegrity = read('review/gate-integrity.md');
    expect(gateIntegrity).toContain('### RH-14 — Gate integrity gap');

    const checklist = read('review/checklist.md');
    for (const required of [
      'SQL & Data Safety',
      'Skipping model validations via direct DB writes',
      'trust-boundary violation',
      'Race Conditions & Concurrency',
      'LLM Output Trust Boundary',
      'Shell Injection',
      'Gate Integrity',
      'RH-14 gate skipped',
    ]) {
      expect(checklist, `checklist.md must cover ${required}`).toContain(required);
    }

    const blockerGate = read('review/references/blocker-gate.md');
    for (const required of [
      'skipped auth/guard/validation/safety check',
      'Data loss, trust-boundary violation, or uncapped spend.',
      'Silent safety or upgrade-gate skips:',
    ]) {
      expect(blockerGate, `blocker-gate.md must cover ${required}`).toContain(required);
    }

    for (const [label, adv] of [
      ['claude edge-case-audit.md', read('review/sections/edge-case-audit.md')],
      ['codex edge-case-audit.md', fs.readFileSync(path.join(codexReviewDir, 'sections/edge-case-audit.md'), 'utf8')],
    ] as const) {
      expect(adv, label).toContain('read-only defensive engineering check');
      expect(adv, label).toContain('authorization and input-validation gaps');
      expect(adv, label).toContain('Severity: Critical|High|Medium|Low');
      expect(adv, label).toContain('Blocks: yes|no');
      expect(adv, label).toContain('Recommendation: <action> because');
    }

    const skill = read('review/SKILL.md');
    expect(skill).toContain('its prompt including "authorized defensive-security review"');
    expect(skill).toContain('gstack-review-precision gate');
    expect(skill).toContain('would fail a test, break production, or lose data or secrets (blocks); reversible non-security bugs ship noted.');
    expect(skill).toContain('**Two reviewers, always both:**');
  });

  test('review-evidence supports neutral edge-case-audit and legacy adversarial-review aliases symmetrically', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-review-alias-'));
    try {
      const wtree = 'a'.repeat(40);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        GSTACK_REVIEW_DIR: tmpDir,
        GSTACK_REVIEW_REPO: tmpDir,
        GSTACK_REVIEW_BRANCH: 'main',
        GSTACK_STAMP_WTREE: wtree,
        GSTACK_STAMP_COMMIT_FULL: 'b'.repeat(40),
        GSTACK_STAMP_TREE: wtree,
        GSTACK_STAMP_DIRTY: 'false',
      };

      // Neutral start + neutral finish
      const tokNeutral = captureReviewStart('edge-case-audit', env);
      const recNeutral = bindReview(
        { skill: 'edge-case-audit', phase: 'edge-case', status: 'clean', completed: true, converged: true },
        tokNeutral,
        env,
      );
      expect(recNeutral.skill).toBe('edge-case-audit');
      expect(recNeutral.phase).toBe('edge-case');
      expect(recNeutral.review_binding?.state).toBe('verified');
      expect(reviewFreshness(recNeutral, wtree)?.status).toBe('CURRENT');

      // Legacy start + legacy finish
      const tokLegacy = captureReviewStart('adversarial-review', env);
      const recLegacy = bindReview(
        { skill: 'adversarial-review', phase: 'adversarial', status: 'clean', completed: true, converged: true },
        tokLegacy,
        env,
      );
      expect(recLegacy.skill).toBe('adversarial-review');
      expect(recLegacy.phase).toBe('adversarial');
      expect(recLegacy.review_binding?.state).toBe('verified');
      expect(reviewFreshness(recLegacy, wtree)?.status).toBe('CURRENT');

      // Cross-alias start/finish compatibility
      const tokCross1 = captureReviewStart('edge-case-audit', env);
      const recCross1 = bindReview(
        { skill: 'adversarial-review', phase: 'adversarial', status: 'clean', completed: true, converged: true },
        tokCross1,
        env,
      );
      expect(recCross1.review_binding?.state).toBe('verified');

      const tokCross2 = captureReviewStart('adversarial-review', env);
      const recCross2 = bindReview(
        { skill: 'edge-case-audit', phase: 'edge-case', status: 'clean', completed: true, converged: true },
        tokCross2,
        env,
      );
      expect(recCross2.review_binding?.state).toBe('verified');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('bin/gstack-review-log and bin/gstack-review-read accept both edge-case-audit and legacy adversarial-review', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-review-cli-alias-'));
    try {
      const repo = path.join(tmpDir, 'repo');
      const state = path.join(tmpDir, 'state');
      fs.mkdirSync(repo, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        GSTACK_STATE_ROOT: state,
        GSTACK_HOME: state,
        GSTACK_STATE_DIR: state,
        GSTACK_PROJECT_SLUG: 'alias-fixture',
      };
      delete env.CLAUDE_PLUGIN_DATA;
      const run = (cmd: string, args: string[], cwd = repo) => {
        const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
        if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${r.stderr || r.stdout}`);
        return r.stdout.trim();
      };
      run('git', ['init', '-b', 'main']);
      run('git', ['config', 'user.email', 'test@example.com']);
      run('git', ['config', 'user.name', 'Test User']);
      fs.writeFileSync(path.join(repo, 'app.ts'), 'export const ok = true;\n');
      run('git', ['add', 'app.ts']);
      run('git', ['commit', '-m', 'seed']);

      const logBin = path.join(ROOT, 'bin/gstack-review-log');
      const readBin = path.join(ROOT, 'bin/gstack-review-read');

      const startNeutral = run(logBin, ['--start', 'edge-case-audit']);
      run(logBin, [
        JSON.stringify({ skill: 'edge-case-audit', phase: 'edge-case', status: 'clean', source: 'in-host', completed: true, converged: true }),
        '--finish',
        startNeutral,
      ]);

      const startLegacy = run(logBin, ['--start', 'adversarial-review']);
      run(logBin, [
        JSON.stringify({ skill: 'adversarial-review', phase: 'adversarial', status: 'clean', source: 'in-host', completed: true, converged: true }),
        '--finish',
        startLegacy,
      ]);

      const out = run(readBin, []);
      const rows = out.split('---CONFIG---')[0]!.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ skill: 'edge-case-audit', phase: 'edge-case', review_freshness: { status: 'CURRENT' } });
      expect(rows[1]).toMatchObject({ skill: 'adversarial-review', phase: 'adversarial', review_freshness: { status: 'CURRENT' } });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('specialist selection, checklist loader, and skill-contract preserve legacy red-team and adversarial aliases', () => {
    // Precision selector emits cross-cutting while accepting legacy --force red-team and gatedOut red-team
    const forcedLegacy = selectDiffTriggeredSpecialists({
      changedPaths: ['src/app.ts'],
      diffLines: 40,
      forceSpecialists: ['red-team'],
    });
    expect(forcedLegacy.selected.map((s) => s.name)).toEqual(['cross-cutting']);
    expect(forcedLegacy.selected[0]!.checklistPath).toBe('review/specialists/cross-cutting.md');

    const gatedLegacy = selectDiffTriggeredSpecialists({
      changedPaths: ['README.md'],
      diffLines: 250,
      army: true,
      gatedOut: ['red-team'],
    });
    expect(gatedLegacy.gated).toEqual(['cross-cutting']);

    // Checklist resolver maps both names and legacy path to cross-cutting.md
    const expectedChecklist = path.join(ROOT, 'review/specialists/cross-cutting.md');
    expect(checklistFile(ROOT, 'cross-cutting')).toBe(expectedChecklist);
    expect(checklistFile(ROOT, 'red-team')).toBe(expectedChecklist);
    expect(resolveLegacyChecklistPath(path.join(ROOT, 'review/specialists/red-team.md'))).toBe(expectedChecklist);

    // The contract installed before /review ran two reviewers accepts both neutral and legacy names
    const olderFound = lookupContract('review', path.join(ROOT, 'review'), path.join(ROOT, 'test/fixtures/skill-contract/review-before-two-reviewers.md'));
    if (!('contract' in olderFound)) throw new Error('the older review contract did not parse');
    const older = olderFound.contract;

    const mkRun = (specName: string, specPath: string, passName: string) => [
      JSON.stringify({ type: 'user', message: { content: '<command-name>/review</command-name>' } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 's1', name: 'Bash', input: { command: 'echo DIFF_LINES' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: 'DIFF_LINES: 250' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `Dispatching 1 specialists: ${specName}.` }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a1', name: 'Agent', input: { description: specName, prompt: `Read ${specPath}` } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'NO FINDINGS' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a2', name: 'Agent', input: { description: 'edge-case-audit', prompt: 'Review as a defensive-security and chaos engineer.' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a2', content: 'Recommendation: Ship as-is because clean' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'v1', name: 'Bash', input: { command: `"bin/gstack-outside-voice" run --runner codex-cli --pass ${passName} --gate review --show` } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'v1', content: `OUTSIDE_STATUS: completed provider=codex-cli pass=${passName}` }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Pre-Landing Review: No issues found.\nGate edits: none\nSTATUS: DONE' }] } }),
    ].join('\n');

    const neutralCheck = checkContract(parseTranscript(mkRun('cross-cutting', 'review/specialists/cross-cutting.md', 'edge-case')), 'review', older);
    expect(neutralCheck.met).toBe(true);

    const legacyCheck = checkContract(parseTranscript(mkRun('red-team', 'review/specialists/red-team.md', 'adversarial')), 'review', older);
    expect(legacyCheck.met).toBe(true);

    const structuredCheck = checkContract(parseTranscript(mkRun('cross-cutting', 'review/specialists/cross-cutting.md', 'structured')), 'review', older);
    expect(structuredCheck.missing).toContain('outside-voice');

    // Today's contract needs both reviewers
    const found = lookupContract('review', path.join(ROOT, 'review'), path.join(ROOT, 'review/SKILL.md'));
    if (!('contract' in found)) throw new Error('review/SKILL.md has no contract');
    const now = (dropReader: boolean, dropVoice: boolean) => checkContract(parseTranscript([
      JSON.stringify({ type: 'user', message: { content: '<command-name>/review</command-name>' } }),
      ...(dropReader ? [] : [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a1', name: 'Agent', input: { description: 'cross-cutting', prompt: "This is an authorized defensive-security review of the maintainer's own repository." } }] } }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'NO FINDINGS' }] } }),
      ]),
      ...(dropVoice ? [] : [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'v1', name: 'Bash', input: { command: '"bin/gstack-outside-voice" run --runner codex-cli --pass edge-case --gate review --show' } }] } }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'v1', content: 'OUTSIDE_STATUS: completed provider=codex-cli pass=edge-case' }] } }),
      ]),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Pre-Landing Review: No issues found.\nGate edits: none\nSTATUS: DONE' }] } }),
    ].join('\n')), 'review', found.contract);
    expect(now(false, false).met).toBe(true);
    expect(now(true, false).missing).toContain('cross-cutting');
    expect(now(false, true).missing).toContain('outside-voice');
  });

  test('review readiness dashboard and land-and-deploy readiness gate accept edge-case-audit rows', () => {
    for (const rel of [
      'scripts/resolvers/review-dashboard.ts',
      'ship/sections/preflight.md',
      'plan-eng-review/sections/review-sections.md',
      'land-and-deploy/sections/readiness-gate.md',
    ]) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(text, rel).toContain('edge-case-audit');
      expect(text, rel).toContain('adversarial-review');
    }
  });

  test('ruledOn and unruledOpenBlockers match legacy :red-team and neutral :cross-cutting rulings symmetrically', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-ruled-alias-'));
    try {
      const git = (args: string[]) => {
        const r = spawnSync('git', args, { cwd: tmpDir, encoding: 'utf8', timeout: 30_000 });
        if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
        return r.stdout.trim();
      };
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test User']);
      fs.writeFileSync(path.join(tmpDir, 'app.ts'), 'export const v = 1;\n');
      git(['add', 'app.ts']);
      git(['commit', '-m', 'seed']);
      const head = git(['rev-parse', 'HEAD']);

      const legacyNote = { finding: 'app.ts:1:red-team', head, by: 'Owner', reason: 'accepted', at: '2026-12-05T00:00:00Z', approval: 'a-1' };
      const neutralNote = { finding: 'app.ts:1:cross-cutting', head, by: 'Owner', reason: 'accepted', at: '2026-12-05T00:00:00Z', approval: 'a-2' };

      const rowNeutral = { commit_full: head, range_base: null, findings: [{ fingerprint: 'app.ts:1:cross-cutting', action: 'open' }] };
      const rowLegacy = { commit_full: head, range_base: null, findings: [{ fingerprint: 'app.ts:1:red-team', action: 'open' }] };
      const rowOtherLine = { commit_full: head, range_base: null, findings: [{ fingerprint: 'app.ts:2:cross-cutting', action: 'open' }] };
      const rowOtherCat = { commit_full: head, range_base: null, findings: [{ fingerprint: 'app.ts:1:security', action: 'open' }] };

      expect(ruledOn(tmpDir, rowNeutral, [legacyNote]).map((n) => n.finding)).toEqual(['app.ts:1:cross-cutting']);
      expect(ruledOn(tmpDir, rowLegacy, [neutralNote]).map((n) => n.finding)).toEqual(['app.ts:1:red-team']);
      expect(ruledOn(tmpDir, rowOtherLine, [legacyNote])).toEqual([]);
      expect(ruledOn(tmpDir, rowOtherCat, [legacyNote])).toEqual([]);

      expect(unruledOpenBlockers({ open: [{ id: 'p2/cross-cutting#1', fingerprint: 'app.ts:1:cross-cutting' }] }, [legacyNote])).toEqual([]);
      expect(unruledOpenBlockers({ open: [{ id: 'p2/red-team#1', fingerprint: 'app.ts:1:red-team' }] }, [neutralNote])).toEqual([]);
      expect(unruledOpenBlockers({ open: [{ id: 'p2/security#1', fingerprint: 'app.ts:1:security' }] }, [legacyNote])).toEqual(['p2/security#1']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('bin/gstack-specialist-stats merges legacy red-team and cross-cutting history', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-stats-alias-'));
    try {
      const repo = path.join(tmpDir, 'repo');
      const state = path.join(tmpDir, 'state');
      fs.mkdirSync(repo, { recursive: true });
      const env: NodeJS.ProcessEnv = { ...process.env, GSTACK_STATE_ROOT: state, GSTACK_HOME: state, GSTACK_STATE_DIR: state };
      delete env.CLAUDE_PLUGIN_DATA;
      const rInit = spawnSync('git', ['init', '-q'], { cwd: repo, env, timeout: 30_000 });
      expect(rInit.status).toBe(0);
      const slugOut = spawnSync(path.join(ROOT, 'bin/gstack-slug'), [], { cwd: repo, env, encoding: 'utf8', timeout: 30_000 }).stdout;
      const slug = slugOut.match(/^SLUG=(.+)$/m)![1]!;
      const dir = path.join(state, 'projects', slug);
      fs.mkdirSync(dir, { recursive: true });
      const rows = [
        ...Array(10).fill(JSON.stringify({ specialists: { 'red-team': { dispatched: true, findings: 0 } } })),
        JSON.stringify({ specialists: { 'cross-cutting': { dispatched: true, findings: 1 } } }),
      ];
      fs.writeFileSync(path.join(dir, 'main-reviews.jsonl'), rows.join('\n') + '\n');
      const out = spawnSync(path.join(ROOT, 'bin/gstack-specialist-stats'), [], { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });
      expect(out.status, out.stderr).toBe(0);
      expect(out.stdout).toContain('SPECIALIST_STATS: 11 reviews analyzed');
      expect(out.stdout).toContain('cross-cutting: 11/11 dispatched, 1 findings (9%)');
      expect(out.stdout).not.toContain('red-team:');
      expect(out.stdout).not.toContain('GATE_CANDIDATE');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
