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
import { bindReview, captureReviewStart, reviewFreshness } from '../lib/review-evidence';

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

/** The boundaries and the CRITICAL line stay word for word as they were tested, so their own wording is exempt. */
const TESTED_LINE = /^(?:1\. \*\*Read-only \/ non-mutating|2\. \*\*Secrets, credentials|3\. \*\*Hard-block security|4\. \*\*Non-author independence|5\. \*\*Owner and outbound|- \*\*`CRITICAL` \(blocking\):)/;
const outsideTestedLines = (text: string) => text.split('\n').filter(line => !TESTED_LINE.test(line)).join('\n');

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
    ];
    for (const rel of files) {
      expect(findOffensiveFramingViolations(outsideTestedLines(read(rel))), rel).toEqual([]);
    }
  });

  test('all rendered Claude review files stay completely free of adversarial, red-team/red_team, bypass, and circumvent triggers', () => {
    const reviewFiles = listMarkdownFiles(path.join(ROOT, 'review')).map((rel) => `review/${rel}`);
    expect(reviewFiles).toContain('review/SKILL.md');
    expect(reviewFiles).toContain('review/gate-integrity.md');
    expect(reviewFiles).toContain('review/specialists/cross-cutting.md');
    expect(reviewFiles).toContain('review/sections/edge-case-audit.md');
    expect(reviewFiles).toContain('review/sections/review-army.md');
    expect(fs.existsSync(path.join(ROOT, 'review/specialists/red-team.md'))).toBe(false);

    for (const rel of reviewFiles) {
      const text = outsideTestedLines(read(rel));
      expect(findResidualTriggerViolations(text), rel).toEqual([]);
      expect(text, `zero banned triggers in ${rel}`).not.toMatch(/\b(?:adversarial|red[-_ ]team|bypass(?:es|ed|ing)?|circumvent(?:s|ed|ing)?)\b/i);
    }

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
    expect(codexMdFiles).toContain('sections/edge-case-audit.md');
    expect(codexMdFiles).toContain('sections/review-army.md');

    for (const rel of files) {
      const full = path.join(codexReviewDir, rel);
      expect(fs.existsSync(full), `missing generated Codex file ${rel}`).toBe(true);
      const text = outsideTestedLines(fs.readFileSync(full, 'utf8'));
      expect(findOffensiveFramingViolations(text), `codex ${rel}`).toEqual([]);
      expect(findResidualTriggerViolations(text), `codex residual ${rel}`).toEqual([]);
      expect(text, `zero banned triggers in codex ${rel}`).not.toMatch(/\b(?:adversarial|red[-_ ]team|bypass(?:es|ed|ing)?|circumvent(?:s|ed|ing)?)\b/i);
    }

    const codexAudit = fs.readFileSync(path.join(codexReviewDir, 'sections/edge-case-audit.md'), 'utf8');
    expect(codexAudit).toContain('--start edge-case-audit');
    expect(codexAudit).toContain('"skill":"edge-case-audit"');
    expect(codexAudit).toContain('"phase":"edge-case"');
    expect(fs.existsSync(path.join(codexReviewDir, 'sections/adversarial.md'))).toBe(false);
  });

  test('defensive reframing keeps both readers on security', () => {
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

    const gateIntegrity = read('review/gate-integrity.md');
    expect(gateIntegrity).toContain('### RH-14 — Gate integrity gap');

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
    expect(read('review/sections/review-army.md')).toContain('authorized defensive-security review');
    expect(skill).toContain('gstack-review-precision gate');
    expect(skill).toContain('would fail a test, break production, lose data or secrets, introduce intrusion or auth/privacy/authority bypasses');
    expect(skill).toContain('## Step 4: Two more readers, for harm that can\'t be undone or when asked');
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

  test('review readiness dashboard accepts edge-case-audit rows', () => {
    for (const rel of [
      'scripts/resolvers/review-dashboard.ts',
      'ship/sections/preflight.md',
      'plan-eng-review/sections/review-sections.md',
    ]) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(text, rel).toContain('edge-case-audit');
      expect(text, rel).toContain('adversarial-review');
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
