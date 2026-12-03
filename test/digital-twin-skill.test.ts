import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { loadSkillPacks, resolveSkillPacks } from '../lib/skill-packs';
import { ROUTED_SKILLS, routePrompt, scanInstalledSkills } from '../lib/skill-route';

const ROOT = path.resolve(import.meta.dir, '..');
const E2E_CLI = path.join(ROOT, 'bin', 'gstack-e2e-receipt');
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

function extractClaudeDescription(content: string): string {
  const m = content.match(/^description:\s*(.+)$/m);
  expect(m).toBeTruthy();
  return m![1]!.trim();
}

describe('/digital-twin skill budget, trigger coverage, receipt gate, and public cleanliness', () => {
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

    // Non-optional gstack-e2e-receipt completion gate and zero-.gstack/e2e.json invocation must be prominent.
    expect(rendered).toContain('Required Completion Gate');
    expect(rendered).toContain('~/.claude/skills/gstack/bin/gstack-e2e-receipt run');
    expect(rendered).toContain('without `.gstack/e2e.json`');
    expect(rendered).toContain('twins>=1');
    expect(rendered).toContain('Never treat `--advisory` exit 0 as a pass');
    expect(rendered).toContain('RECEIPT_PATH=$(printf');
    expect(rendered).toContain('--advisory');
    expect(rendered).toContain('E2E_RECEIPT:');
    expect(rendered).toContain('RECEIPT_PATH');
    expect(rendered).toContain('twin_meta');
    expect(rendered).toContain('twin_request');
    expect(rendered).toContain('run_meta');
    expect(rendered).toContain('no_claim');
    // Template must never hand-roll GSTACK_ROOT resolution (runtime-root.ts owns env-var preludes).
    expect(tmpl).not.toContain('GSTACK_ROOT=');
  });

  test('frontmatter description covers realistic multi-service/webhook/API/worker E2E triggers on Claude and manifest', () => {
    const rendered = fs.readFileSync(path.join(ROOT, 'digital-twin', 'SKILL.md'), 'utf8');
    const desc = extractClaudeDescription(rendered);
    expect(desc).toMatch(/Use when testing or verifying/i);
    for (const kw of ['external APIs', 'webhooks', 'OAuth', 'billing', 'email', 'workers', 'multi-service', 'without live keys or mocks']) {
      expect(desc).toContain(kw);
    }
    expect(desc).toContain('Use for:');

    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'packs', 'opt-in-manifest.json'), 'utf8')) as {
      skills: Array<{ name: string; description: string }>;
    };
    const entry = manifest.skills.find((s) => s.name === 'digital-twin');
    expect(entry).toBeDefined();
    expect(entry!.description).toContain('Use when testing or verifying external APIs, webhooks');
  });

  test('is opt-in under dev-tools pack with +0 B added to default Core-10 installs', () => {
    const registry = loadSkillPacks(ROOT);
    expect(registry.packs.core?.skills).not.toContain('digital-twin');
    expect(registry.packs['dev-tools']?.skills).toContain('digital-twin');
    expect(resolveSkillPacks({ packs: 'core', registry }).enabledSkills.has('digital-twin')).toBe(false);
    expect(resolveSkillPacks({ packs: 'core', includes: 'digital-twin', registry }).enabledSkills.has('digital-twin')).toBe(true);
    expect(resolveSkillPacks({ packs: 'dev-tools', registry }).enabledSkills.has('digital-twin')).toBe(true);
  });

  test('renders cleanly for Codex under gstack-digital-twin with full triggers, negative boundary, and GSTACK_ROOT prelude', () => {
    const outDir = mktemp('gstack-dt-codex-');
    const res = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', outDir],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    expect(res.status, res.stderr || res.stdout).toBe(0);
    const codexSkill = path.join(outDir, '.agents', 'skills', 'gstack-digital-twin', 'SKILL.md');
    const codexMeta = path.join(outDir, '.agents', 'skills', 'gstack-digital-twin', 'agents', 'openai.yaml');
    expect(fs.existsSync(codexSkill)).toBe(true);
    expect(fs.existsSync(codexMeta)).toBe(true);
    expect(fs.existsSync(path.join(outDir, '.agents', 'skills', 'gstack-digital-twin', 'sections'))).toBe(false);

    const content = fs.readFileSync(codexSkill, 'utf8');
    expect(content).toContain('name: digital-twin');
    expect(content).toContain('Use when testing or verifying external APIs, webhooks, OAuth, billing, email');
    expect(content).toContain('Skip for pure unit/algorithm tests');
    expect(content).toContain('GSTACK_ROOT=$_r');
    expect(content).toContain('$GSTACK_ROOT/bin/gstack-e2e-receipt run --suite e2e-twins');
    expect(content).not.toContain('~/.claude/skills/gstack');

    const meta = fs.readFileSync(codexMeta, 'utf8');
    expect(meta).toContain('Use when testing or verifying external APIs, webhooks');
    expect(meta).toContain('gstack-e2e-receipt');
  });

  test('routePrompt routes webhook/API/twin E2E prompts to digital-twin when installed without hijacking unit tests or Core-10', () => {
    expect(ROUTED_SKILLS).toContain('digital-twin');
    const allRouted = scanInstalledSkills(ROOT).skills.filter((s) => ROUTED_SKILLS.includes(s.name));
    const coreOnly = allRouted.filter((s) => s.name !== 'digital-twin');

    const positivePrompts = [
      'Write headless e2e tests for our GitHub and Slack API integration without live credentials.',
      'Build e2e tests for our Stripe webhook handler without live keys.',
      'Write end-to-end tests for our external billing API without live keys.',
      'Write end-to-end tests for our billing worker without live keys.',
      'Build an E2E test for OAuth login without live keys.',
      'Write E2E tests for our email notification worker without live keys.',
      'Can you test our webhook delivery end-to-end against a local fake?',
      'Please use a digital twin to verify third-party API contract drift.',
      'Add an e2e test for webhook delivery from Stripe.',
      'Test our Stripe billing integration without live keys.',
    ];
    for (const p of positivePrompts) {
      expect(routePrompt(p, allRouted).route?.skill, p).toBe('digital-twin');
      // Default Core-10 installs omit digital-twin, so Core-10 never routes to it.
      expect(routePrompt(p, coreOnly).route?.skill, `core-only: ${p}`).not.toBe('digital-twin');
    }

    const negativePrompts = [
      'build an end-to-end pipeline for API data ingestion',
      'the e2e for the api is broken, can you fix it',
      'Document end-to-end encryption for the API',
      'add a unit test for the webhook parser',
      'Please add a unit test for the webhook parser.',
      'write a test for the webhook',
      'Please write a test for the webhook.',
      'mock an external api for my unit tests',
      'Please mock an external api for my unit tests.',
      'write unit tests for the external API client',
      'Please write unit tests for the external API client.',
      'Write unit tests for the URL parser and date formatter.',
      'Add unit tests for the sorting algorithm and edge cases.',
      'Fix the failing unit test in utils/math.test.ts.',
      'Fix the failing webhook signature test.',
      'Fix the broken end-to-end test in tests/e2e/login.spec.ts.',
      'Fix the broken webhook e2e test in tests/stripe.test.ts.',
      'Update the CSS padding and button color on the settings page.',
      'Add a webhook that posts to Slack when a deploy finishes.',
      'Run the unit tests for our API client.',
      'Call the external api to fetch user profiles.',
      'Use a digital clock widget in the header.',
      'Write a browser e2e test for our signup page UI.',
      'Please document how Azure Digital Twins ingests IoT sensor telemetry.',
      'Please run without a live key.',
    ];
    for (const p of negativePrompts) {
      expect(routePrompt(p, allRouted).route?.skill, `negative: ${p}`).not.toBe('digital-twin');
    }
  });

  test('bin/gstack-e2e-receipt run works without .gstack/e2e.json on clean and uncommitted (--advisory) repos', () => {
    const repo = fs.realpathSync(mktemp('gstack-dt-no-cfg-'));
    const outDir = fs.realpathSync(mktemp('gstack-dt-out-'));
    // Strip caller GIT_* selectors and CI/GITHUB_ACTIONS so the fixture stays isolated and deterministic.
    const cleanEnv: Record<string, string | undefined> = { ...process.env };
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith('GIT_') || key === 'CI' || key === 'GITHUB_ACTIONS') delete cleanEnv[key];
    }
    const localEnv = { ...cleanEnv, GIT_OPTIONAL_LOCKS: '0' };
    const gitEnv = {
      ...localEnv,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 't@example.test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 't@example.test',
    };
    expect(spawnSync('git', ['init', '-q'], { cwd: repo, env: gitEnv, timeout: 10_000 }).status).toBe(0);
    const topRes = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: repo, env: gitEnv, encoding: 'utf8', timeout: 10_000 });
    expect(topRes.status).toBe(0);
    expect(fs.realpathSync(topRes.stdout.trim())).toBe(repo);
    const idxRes = spawnSync('git', ['rev-parse', '--git-path', 'index'], { cwd: repo, env: gitEnv, encoding: 'utf8', timeout: 10_000 });
    expect(idxRes.status).toBe(0);
    const resolvedIdx = path.resolve(repo, idxRes.stdout.trim());
    expect(resolvedIdx.startsWith(repo + path.sep), `index path ${resolvedIdx} must stay inside ${repo}`).toBe(true);
    fs.mkdirSync(path.join(repo, 'tests', 'contracts', 'billing'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tests', 'contracts', 'billing', 'charge.json'), '{"type":"object"}\n');
    const driver = path.join(repo, 'tests', 'run-e2e.ts');
    fs.writeFileSync(
      driver,
      [
        'import * as fs from "node:fs";',
        'import * as path from "node:path";',
        'const dir = process.env.GSTACK_E2E_OBS_DIR;',
        'if (dir) {',
        '  fs.appendFileSync(path.join(dir, "billing.ndjson"), JSON.stringify({',
        '    type: "twin_meta", service: "billing", engine: "custom-http", base_url_env: "BILLING_API_BASE",',
        '    base_url: "http://127.0.0.1:41234", expected_requests: ">=1", strict_contract_validation: true,',
        '    contract_manifest: [{ kind: "json-schema", path: "tests/contracts/billing/charge.json", sha256: "" }],',
        '    contract_parity: { status: "local-only", operations_verified: [] }',
        '  }) + "\\n");',
        '  fs.appendFileSync(path.join(dir, "billing.ndjson"), JSON.stringify({ type: "twin_request", service: "billing", method: "POST", route: "/v1/charges", status: 200 }) + "\\n");',
        '  fs.appendFileSync(path.join(dir, "scenarios.ndjson"), JSON.stringify({ type: "scenario", id: "charge-and-webhook", status: "pass", assertions_passed: 2, assertions_failed: 0 }) + "\\n");',
        '  fs.appendFileSync(path.join(dir, "scenarios.ndjson"), JSON.stringify({ type: "run_meta", no_claim: "Does not exercise live provider TLS or fraud scoring.", live_smoke: { source: "none" } }) + "\\n");',
        '}',
      ].join('\n') + '\n',
    );
    expect(fs.existsSync(path.join(repo, '.gstack', 'e2e.json'))).toBe(false);

    // Uncommitted tree with --advisory still emits observed receipt and exits 0.
    const dirtyRes = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), E2E_CLI, 'run', '--suite', 'e2e-twins', '--out', outDir, '--advisory', '--', process.execPath, driver],
      { cwd: repo, env: localEnv, encoding: 'utf8', timeout: 30_000 },
    );
    expect(dirtyRes.status, dirtyRes.stderr || dirtyRes.stdout).toBe(0);
    expect(dirtyRes.stdout).toContain('E2E_RECEIPT: inconclusive mode=observed');
    expect(dirtyRes.stdout).toContain('reason=E2E_TREE_DIRTY');
    expect(dirtyRes.stdout).toContain('RECEIPT_PATH:');

    // Committed clean tree without --advisory exits 0 with E2E_RECEIPT: pass and passes verify --head HEAD.
    expect(spawnSync('git', ['add', '.'], { cwd: repo, env: gitEnv, timeout: 10_000 }).status).toBe(0);
    expect(spawnSync('git', ['commit', '-qm', 'seed'], { cwd: repo, env: gitEnv, timeout: 10_000 }).status).toBe(0);
    const cleanRes = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), E2E_CLI, 'run', '--suite', 'e2e-twins', '--out', outDir, '--', process.execPath, driver],
      { cwd: repo, env: localEnv, encoding: 'utf8', timeout: 30_000 },
    );
    expect(cleanRes.status, cleanRes.stderr || cleanRes.stdout).toBe(0);
    expect(cleanRes.stdout).toContain('E2E_RECEIPT: pass mode=observed');
    const receiptMatch = cleanRes.stdout.match(/^RECEIPT_PATH:\s*(.+)$/m);
    expect(receiptMatch).toBeTruthy();

    const verifyRes = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), E2E_CLI, 'verify', receiptMatch![1]!.trim(), '--head', 'HEAD'],
      { cwd: repo, env: localEnv, encoding: 'utf8', timeout: 30_000 },
    );
    expect(verifyRes.status, verifyRes.stderr || verifyRes.stdout).toBe(0);
    expect(verifyRes.stdout).toContain('E2E_RECEIPT: pass mode=observed');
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
      /\b(?:GST|GSTA|GEVA|FOUN|GBRA|GBEV|ALPH)-\d+\b/,
      /\bWintermute\b/i,
      /\bgbrain\b/i,
      /\bdtu-v1\b/i,
      /\bdev-0\d\b/i,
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
