/**
 * Keyless unit tests for the Particle-gated calibrated BM25F lexical skill router.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ADVISORY_HINT_FRAMING,
  DEFAULT_BM25_ROUTER_CONFIG,
  appendAdvisoryTailHint,
  buildBm25Index,
  clearBm25IndexCache,
  evaluateSkillRoute,
  formatAdvisoryTailHint,
  isParticleModel,
  loadDefaultBm25Index,
  loadSkillCatalog,
  parseSkillFrontmatter,
  routeSkillBm25,
  stemWord,
  tokenizeLexical,
} from '../lib/skill-router-bm25';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const LIVE_INDEX = loadDefaultBm25Index(REPO_ROOT);
const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  clearBm25IndexCache();
  for (const dir of TEMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('strict Particle model gating', () => {
  test.each([
    'particle',
    'particle-1',
    'particle/particle-1',
    'particle-ai/particle-1',
    'openrouter/particle-1',
    'openrouter/particle-ai/particle-1',
    'PARTICLE/PARTICLE-1[1m]',
    'particle-1-20261201',
    'particle-1-latest',
    '  particle-ai/particle-1  ',
  ])('isParticleModel accepts %s', (modelId) => {
    expect(isParticleModel(modelId)).toBe(true);
  });

  test.each([
    'claude-opus-5-5',
    'anthropic/claude-opus-5-5',
    'anthropic/claude-fable-5-2',
    'google/gemini-4-neon',
    'gemini-4-neon',
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    'openai/particle-1',
    'anthropic/particle-1',
    'particle-2',
    'particle-1-beta',
    'particles',
    'my-particle-1',
    '',
    '   ',
    null,
    undefined,
  ])('isParticleModel rejects %s', (modelId) => {
    expect(isParticleModel(modelId)).toBe(false);
  });

  test('non-Particle models and omitted modelId fail closed and return null even on explicit /review', () => {
    const prompts = [
      '/review',
      'Please review my diff before this PR lands and check for bugs.',
      'Audit the test suite and find low-value or duplicate tests.',
    ];
    for (const modelId of ['claude-opus-5-5', 'google/gemini-4-neon', 'gpt-6.2-astra', '', null, undefined]) {
      for (const prompt of prompts) {
        expect(routeSkillBm25(LIVE_INDEX, prompt, { modelId })).toBeNull();
        const ev = evaluateSkillRoute(LIVE_INDEX, prompt, { modelId });
        expect(ev.match).toBeNull();
        expect(ev.gatedOutByModel).toBe(true);
        expect(ev.rejectedReason).toBe('non_particle_model');
      }
    }
    expect(routeSkillBm25(LIVE_INDEX, '/review')).toBeNull();
  });

  test('allowNonParticle explicitly opts in for non-Particle models in tests', () => {
    const match = routeSkillBm25(
      LIVE_INDEX,
      'Please review my diff before this PR lands and check for bugs.',
      { modelId: 'claude-opus-5-5', allowNonParticle: true },
    );
    expect(match).not.toBeNull();
    expect(match?.skill).toBe('review');
    expect(match?.explicit).toBe(false);
  });
});

describe('calibrated defaults, tail framing, and gate thresholds', () => {
  test('exports exact calibrated defaults and advisory tail framing', () => {
    expect(DEFAULT_BM25_ROUTER_CONFIG).toEqual({
      minScore: 0.56,
      minMetaTerms: 2,
      minIdf: 6.6,
      minMargin: 1.22,
      k1: 1.2,
    });
    expect(ADVISORY_HINT_FRAMING).toBe('verify fit; ignore if unrelated');
    expect(formatAdvisoryTailHint('review', 0.842)).toBe(
      '[skill-hint] candidate=/review (score=0.84) - verify fit; ignore if unrelated',
    );
  });

  test('appendAdvisoryTailHint appends only at the tail and leaves unmatched prompts byte-identical', () => {
    const prompt = 'Please review my diff before this PR lands.';
    expect(appendAdvisoryTailHint(prompt, null)).toBe(prompt);

    const match = routeSkillBm25(LIVE_INDEX, prompt, { modelId: 'particle-1' });
    expect(match).not.toBeNull();
    const augmented = appendAdvisoryTailHint(prompt, match);
    expect(augmented.startsWith(prompt)).toBe(true);
    expect(augmented.endsWith(match!.hint)).toBe(true);
    expect(augmented).toContain(ADVISORY_HINT_FRAMING);
    expect(appendAdvisoryTailHint('   ', match)).toBe(match!.hint);
  });

  test('enforces minMetaTerms, minIdf, minScore, and minMargin gates independently', () => {
    const prompt = 'Please review my diff before this PR lands and check for bugs.';

    const belowMeta = evaluateSkillRoute(LIVE_INDEX, 'careful', { modelId: 'particle-1' });
    expect(belowMeta.match).toBeNull();
    expect(belowMeta.rejectedReason).toBe('below_meta_terms');

    const belowIdf = evaluateSkillRoute(LIVE_INDEX, prompt, {
      modelId: 'particle-1',
      config: { minIdf: 99 },
    });
    expect(belowIdf.match).toBeNull();
    expect(belowIdf.rejectedReason).toBe('below_idf');

    const belowScore = evaluateSkillRoute(LIVE_INDEX, prompt, {
      modelId: 'particle-1',
      config: { minScore: 0.99 },
    });
    expect(belowScore.match).toBeNull();
    expect(belowScore.rejectedReason).toBe('below_score');

    const belowMargin = evaluateSkillRoute(LIVE_INDEX, prompt, {
      modelId: 'particle-1',
      config: { minMargin: 10 },
    });
    expect(belowMargin.match).toBeNull();
    expect(belowMargin.rejectedReason).toBe('below_margin');
  });

  test('handles empty queries, empty indexes, and invalid config overrides safely', () => {
    expect(evaluateSkillRoute(LIVE_INDEX, '   ', { modelId: 'particle-1' }).rejectedReason).toBe('empty_query');
    expect(evaluateSkillRoute(LIVE_INDEX, 'please can you do this for me', { modelId: 'particle-1' }).rejectedReason).toBe('empty_query');

    const emptyIndex = buildBm25Index([]);
    expect(evaluateSkillRoute(emptyIndex, 'review my diff', { modelId: 'particle-1' }).rejectedReason).toBe('no_candidates');

    const match = routeSkillBm25(LIVE_INDEX, 'Please review my diff before this PR lands.', {
      modelId: 'particle-1',
      config: { minScore: Number.NaN, minMetaTerms: -5, minIdf: Number.POSITIVE_INFINITY, minMargin: -1, k1: 0 },
    });
    expect(match?.skill).toBe('review');
  });
});

describe('catalog loading and YAML frontmatter parsing', () => {
  test('loads live unique catalog skills including block-scalar descriptions and disable-model-invocation flags', () => {
    const catalog = loadSkillCatalog(REPO_ROOT);
    expect(catalog.length).toBeGreaterThanOrEqual(64);
    expect(LIVE_INDEX.size).toBe(catalog.length);

    for (const skill of ['design-taste', 'eval-plan', 'port', 'review', 'gstack-ship']) {
      const found = catalog.find(entry => entry.name === skill);
      expect(found).toBeDefined();
      expect(found!.description.length).toBeGreaterThan(20);
    }

    const dmiSkills = catalog.filter(entry => entry.disableModelInvocation).map(entry => entry.name);
    expect(dmiSkills).toContain('land-and-deploy');
    expect(dmiSkills).toContain('modernize');

    const browser = catalog.find(entry => entry.name === 'open-gstack-browser');
    expect(browser?.dir).toBe('open-gstack-browser');
    expect(browser?.aliases).toContain('connect-chrome');
  });

  test('parses CRLF, quoted scalars, folded/literal blocks, and deduplicates aliases in isolated fixtures', () => {
    const parsed = parseSkillFrontmatter(
      [
        '---',
        'name: "custom-audit"',
        'description: >-',
        '  Inspect custom billing pipelines',
        '  for duplicate charges.',
        'triggers:',
        '  - "audit billing pipeline"',
        "  - 'find duplicate charges'",
        'disable-model-invocation: true',
        '---',
        '<!-- comment -->',
        '## Shared preamble',
        '## Billing Checklist',
        '```ts',
        'const ignored = "/review";',
        '```',
        'Check idempotency keys on retries.',
      ].join('\r\n'),
      'fallback',
    );
    expect(parsed.name).toBe('custom-audit');
    expect(parsed.description).toBe('Inspect custom billing pipelines for duplicate charges.');
    expect(parsed.triggers).toEqual(['audit billing pipeline', 'find duplicate charges']);
    expect(parsed.disableModelInvocation).toBe(true);
    expect(parsed.headings).toBe('Billing Checklist');
    expect(parsed.body).toContain('idempotency keys');
    expect(parsed.body).not.toContain('const ignored');

    const tmpRoot = makeTempDir('gstack-bm25-fixture-');
    fs.mkdirSync(path.join(tmpRoot, 'alpha'));
    fs.mkdirSync(path.join(tmpRoot, 'alpha-alias'));
    const skillDoc = [
      '---',
      'name: alpha',
      'description: "Verify alpha widget metrics."',
      'triggers:',
      '  - verify alpha widget',
      '---',
      'Body text.',
    ].join('\n');
    fs.writeFileSync(path.join(tmpRoot, 'alpha', 'SKILL.md'), skillDoc);
    fs.writeFileSync(path.join(tmpRoot, 'alpha-alias', 'SKILL.md'), skillDoc);

    const fixtureIndex = loadDefaultBm25Index(tmpRoot);
    expect(fixtureIndex.size).toBe(1);
    expect(routeSkillBm25(fixtureIndex, '/alpha-alias', { modelId: 'particle-1' })?.skill).toBe('alpha');
    expect(loadSkillCatalog(path.join(tmpRoot, 'does-not-exist'))).toEqual([]);
  });

  test('stemWord and tokenizeLexical normalize plurals, preserve slash compounds, and drop paths/URLs/fences', () => {
    expect(stemWord('queries')).toBe('query');
    expect(stemWord('reviews')).toBe('review');
    expect(stemWord('running')).toBe('run');
    const toks = tokenizeLexical(
      'Check pull requests for CI/CD and frontend/backend at https://example.com/review, ./review/index.ts, and src/review/foo.js\n```\n/land-and-deploy\n```',
    );
    expect(toks).toContain('pr');
    expect(toks).toContain('ci');
    expect(toks).toContain('cd');
    expect(toks).toContain('frontend');
    expect(toks).toContain('backend');
    expect(toks).not.toContain('review');
    expect(toks).not.toContain('deploy');
  });

  test('fixed-fixture catalog tests gate conditions and prevents body-only boilerplate from getting max BM25 IDF', () => {
    const entries = Array.from({ length: 12 }, (_, i) => ({
      name: `skill-${i}`,
      dir: `skill-${i}`,
      file: `skill-${i}/SKILL.md`,
      aliases: [],
      description: i === 0
        ? 'Audit invoice ledgers and reconcile payment webhooks.'
        : i === 1
          ? 'Inspect schema migrations and rollback plans.'
          : `General utility helper number ${i}.`,
      triggers: i === 0
        ? ['audit invoice ledgers', 'reconcile payment webhooks']
        : i === 1
          ? ['inspect schema migrations']
          : [`run utility ${i}`],
      headings: 'Workflow Steps',
      body: 'Shared boilerplate guidance repeated across every skill body document.',
      disableModelInvocation: false,
    }));
    const idx = buildBm25Index(entries);

    const boilerplateIdf = idx.bm25Idf.get('boilerplate') ?? Number.POSITIVE_INFINITY;
    const invoiceIdf = idx.bm25Idf.get('invoice') ?? 0;
    expect(boilerplateIdf).toBeLessThan(invoiceIdf);
    expect(boilerplateIdf).toBeLessThan(1);

    const hit = routeSkillBm25(idx, 'Please audit invoice ledgers and reconcile payment webhooks', { modelId: 'particle-1' });
    expect(hit?.skill).toBe('skill-0');

    const oneTerm = evaluateSkillRoute(idx, 'invoice', { modelId: 'particle-1' });
    expect(oneTerm.rejectedReason).toBe('below_meta_terms');

    const tied = evaluateSkillRoute(idx, 'audit invoice ledgers and inspect schema migrations', { modelId: 'particle-1', config: { minIdf: 5.2 } });
    expect(tied.match).toBeNull();
    expect(tied.rejectedReason).toBe('below_margin');
  });
});

describe('explicit slash routing, disable-model-invocation, and path safety', () => {
  test.each([
    ['/review', 'review'],
    ['Please run /review on this branch.', 'review'],
    ['Can we use /test-audit?', 'test-audit'],
    ['Run `/deslop-shared-libs` on my diff', 'deslop-shared-libs'],
    ['/gstack-ship', 'gstack-ship'],
    ['/ship', 'gstack-ship'],
    ['/gstack-review', 'review'],
    ['/land-and-deploy', 'land-and-deploy'],
    ['Please run /modernize on this old PR', 'modernize'],
  ])('explicit prompt %s routes to %s', (prompt, expectedSkill) => {
    const match = routeSkillBm25(LIVE_INDEX, prompt, { modelId: 'particle-1' });
    expect(match).not.toBeNull();
    expect(match?.skill).toBe(expectedSkill);
    expect(match?.explicit).toBe(true);
    expect(match?.score).toBe(1);
    expect(match?.hint).toContain(`candidate=/${expectedSkill}`);
    expect(match?.hint).toContain(ADVISORY_HINT_FRAMING);
  });

  test('disable-model-invocation skills never fire on implicit prompts', () => {
    for (const prompt of [
      'Merge and deploy this PR to production right now.',
      'Land the PR and ship to production.',
      'Modernize this aging PR onto current main and decide whether to rework or close.',
    ]) {
      const match = routeSkillBm25(LIVE_INDEX, prompt, { modelId: 'particle-1' });
      expect(match?.skill).not.toBe('land-and-deploy');
      expect(match?.skill).not.toBe('modernize');
    }
  });

  test.each([
    'Inspect src/review/foo.js and fix the broken regex on line 42.',
    'Open /review/checklist.md and read the second paragraph.',
    'Look at ./review/index.ts for the helper signature.',
    'Check https://example.com/review for the status page.',
    'Compare /usr/local/review with the local copy.',
    'Here is a snippet:\n```sh\necho /review\necho /land-and-deploy\n```\nFix the typo in README.',
  ])('path or fenced slash in %s never triggers explicit routing', (prompt) => {
    const match = routeSkillBm25(LIVE_INDEX, prompt, { modelId: 'particle-1' });
    expect(match).toBeNull();
  });
});

describe('implicit, contextual, and negative-control routing over live catalog', () => {
  test.each([
    ['review', 'Please review my diff before this PR lands and check for bugs.'],
    ['review', 'Look over my local changes in the webhook handler for any regressions.'],
    ['review', 'Do a pre-landing code review on this branch before merging.'],
    [
      'review',
      'I finished updating the HMAC signature check in src/webhook.ts and the parser tests. Before we merge this branch, please review my changes and look over my diff for security or contract regressions.',
    ],
    ['test-audit', 'Audit the test suite and find low-value or duplicate tests we can prune.'],
    ['deslop-shared-libs', 'Find duplicated utilities across our shared libraries in recent commits.'],
    ['make-pdf', 'Generate a clean PDF document from this markdown report.'],
    ['diagram', 'Turn this architecture flow into a diagram with an editable excalidraw file.'],
    ['eval-plan', 'Help me preregister an eval with bars, arms, decoys, and a priced pilot.'],
    ['freeze', 'Freeze edits to the src/auth directory for the rest of this session.'],
    ['careful', 'Turn on careful mode to warn me before running destructive commands.'],
    ['canary', 'Run a post-deploy canary check to monitor the app after deploy.'],
    ['benchmark', 'Run a web performance benchmark and check page speed regressions.'],
    ['retro', 'Generate our weekly engineering retro of what we shipped this week.'],
    ['context-save', 'Save my working context and progress before I switch branches.'],
    ['context-restore', 'Restore context and resume where I left off yesterday.'],
    ['ci-audit', 'Audit our GitHub Actions CI speed, critical path, and runner cache spend.'],
    ['digital-twin', 'Create a digital twin to mock external Stripe webhooks and OAuth without live keys.'],
    ['office-hours', 'Let us do YC office hours to validate product demand for this startup idea.'],
    ['plan-eng-review', 'Review this engineering plan to lock in architecture, data flow, and edge cases.'],
    ['autoplan', 'Run the auto-review pipeline across CEO, design, eng, and DX on this feature RFC.'],
    ['gstack-ship', 'Ship it: merge main, run tests, bump version and changelog, and open the PR.'],
  ])('routes implicit/contextual prompt to %s: %s', (expectedSkill, prompt) => {
    const match = routeSkillBm25(LIVE_INDEX, prompt, { modelId: 'particle-ai/particle-1' });
    expect(match).not.toBeNull();
    expect(match?.skill).toBe(expectedSkill);
    expect(match?.explicit).toBe(false);
    expect(match?.score).toBeGreaterThanOrEqual(DEFAULT_BM25_ROUTER_CONFIG.minScore);
    expect(match?.matchedMetaTerms).toBeGreaterThanOrEqual(DEFAULT_BM25_ROUTER_CONFIG.minMetaTerms);
    expect(match?.idfMass).toBeGreaterThanOrEqual(DEFAULT_BM25_ROUTER_CONFIG.minIdf);
    expect(match?.margin).toBeGreaterThanOrEqual(DEFAULT_BM25_ROUTER_CONFIG.minMargin);
    expect(match?.hint).toContain(ADVISORY_HINT_FRAMING);
  });

  test('routes requests at the tail of long >5000-char prompts via head+tail windowing', () => {
    const padding = 'log entry ok 200\n'.repeat(400);
    const prompt = `${padding}\nPlease review my diff before this PR lands and check for bugs.`;
    const match = routeSkillBm25(LIVE_INDEX, prompt, { modelId: 'particle-1' });
    expect(match?.skill).toBe('review');
  });

  test('strips fenced code blocks before windowing so a long fence never leaks explicit slashes', () => {
    const head = 'Fix the typo in README.\n' + 'context line\n'.repeat(250);
    const fencedMiddle = '```sh\n' + 'output ok\n'.repeat(350) + '$ /review\n$ /land-and-deploy\n```\n';
    const prompt = head + fencedMiddle + 'Done.';
    expect(prompt.length).toBeGreaterThan(6000);
    expect(routeSkillBm25(LIVE_INDEX, prompt, { modelId: 'particle-1' })).toBeNull();
  });

  test.each([
    'Please be careful with off-by-one errors when fixing parseRange in src/range.ts.',
    'Add unit tests for the date formatter and fix the failing case in tests/date.test.js.',
    'Fix the null pointer bug in src/parser.ts and run the unit test.',
    'Refactor parseHeaders so it trims whitespace and preserves duplicate keys.',
    'Freeze the default options object using Object.freeze so callers cannot mutate it.',
    'Add JSDoc comments explaining the return value of normalizePath.',
    'Let us brainstorm clearer variable names for this helper function.',
    'Write a small helper function that formats bytes into KB and MB.',
    'Inspect src/review/foo.js and fix the broken regex on line 42.',
    'Update the README to fix a typo in the installation example.',
    'Check why the webpack bundle includes lodash twice.',
    'Rename the local timeout constant from 500 to 1000 milliseconds.',
  ])('negative control returns null (0 FP): %s', (prompt) => {
    const match = routeSkillBm25(LIVE_INDEX, prompt, { modelId: 'particle-1' });
    expect(match).toBeNull();
  });
});

describe('warm-path latency sanity', () => {
  test('warm queries stay well under the 15ms lexical router budget', () => {
    const samples = [
      'Please review my diff before this PR lands and check for bugs.',
      'Audit the test suite and find low-value or duplicate tests.',
      'Please be careful with off-by-one errors when fixing parseRange.',
      'Add unit tests for the date formatter and fix the failing case.',
      '/review',
    ];
    for (const s of samples) routeSkillBm25(LIVE_INDEX, s, { modelId: 'particle-1' });

    const iterations = 200;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      routeSkillBm25(LIVE_INDEX, samples[i % samples.length], { modelId: 'particle-1' });
    }
    const meanMs = (performance.now() - t0) / iterations;
    // gstack-timing-ok: verifies <15ms warm-path lexical router latency budget (actual mean ~0.2ms, >50x headroom on CI)
    expect(meanMs).toBeLessThan(15);
  });
});
