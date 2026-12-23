/**
 * Prospective proof tests for Phase 0.25 prior-art grounding in /autoplan:
 * 1. UI-less / DX-less high-risk backend plans emit PRIOR_ART: required=yes tier=deep
 *    and inject Deep reviewer grounding checks regardless of UI/DX scope.
 * 2. 2-file bulk/mechanical renames, 2-file plain renames, and --kind fix skip cleanly
 *    with zero searches.
 * 3. Executable dual-ceiling research budget tracker counts failed/retried fetches
 *    (404/504) toward tool-call ceilings (<=10 standard / <=20 deep) and terminates on
 *    wall-clock/source ceilings, routing unresolved forks to Phase 4 d<n>.
 * 4. Q4 honest attribution validator enforces Origin enum, Unchanged (justified) on
 *    confirming-only rows, headline == table external shift parity, and overlay disclosure.
 * 5. Live-status verification validator blocks unfetched snippets, closed/unmerged/draft
 *    PRs cited as specs, wrong-branch or missing default_branch license reads, and failed
 *    fetches masquerading as verified_live while keeping failures visibly surfaced.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  DECISION_ORIGINS,
  PRIOR_ART_CEILINGS,
  PriorArtBudgetTracker,
  classifyPriorArtNeed,
  validateAttributionTable,
  validateVerificationRecords,
  type AttributionRow,
  type VerificationRecord,
} from '../lib/autoplan-prior-art';
import { planCrossfire } from '../lib/autoplan-crossfire';
import { inspectPlanPriorArt } from '../lib/autoplan-prior-art-cli';
import { buildGate } from '../lib/autoplan-gate';
import { detectDxScope } from '../bin/gstack-autoplan-snapshot';
import { detectScope } from '../lib/autoplan-prompts';
import { initRun } from '../lib/autoplan-run';

const ROOT = path.resolve(import.meta.dir, '..');
const AUTOPLAN_BIN = path.join(ROOT, 'bin', 'gstack-autoplan');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-prior-art-'));

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function runAutoplan(args: string[], extraEnv: Record<string, string> = {}, cwd = ROOT) {
  return spawnSync('bun', [...bunIsolationArgs(), AUTOPLAN_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, GSTACK_OFFLINE: '1', ...extraEnv },
  });
}

function writePlan(name: string, body: string): string {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, body);
  return file;
}

describe('Phase 0.25 prior-art grounding (prospective live proofs)', () => {
  test('1. UI-less / DX-less high-risk backend plan emits live PRIOR_ART: required=yes tier=deep and injects Deep reviewer check', () => {
    const planFile = writePlan(
      'backend-auth-revocation.md',
      [
        '# Session Revocation Engine',
        '',
        '## Implementation plan',
        'Add a backend session revocation engine that rotates OAuth refresh tokens, enforces',
        'signing-key expiry across PostgreSQL auth tables, and purges revoked credentials on',
        'security events. Touches src/auth/revocation-worker.ts and src/db/migrations/042_revocations.sql.',
        'No UI surfaces and no developer-facing CLI changes.',
      ].join('\n'),
    );

    for (const [args, first] of [[[], 'REVIEW: none;'], [['--full'], 'CROSSFIRE_PLAN:']] as const) {
      const clsText = runAutoplan(['classify', '--plan', planFile, ...args]);
      expect(clsText.status, clsText.stderr).toBe(0);
      expect(clsText.stdout).toStartWith(first);
      expect(clsText.stdout).toContain(
        'PRIOR_ART: required=yes tier=deep sources<=12 calls<=20 searches<=5 wall_min<=10 ceremony=full reason=high_risk_irreversible',
      );
    }

    const clsJson = runAutoplan(['classify', '--plan', planFile, '--json']);
    expect(clsJson.status, clsJson.stderr).toBe(0);
    const parsed = JSON.parse(clsJson.stdout);
    expect(parsed.prior_art).toMatchObject({
      required: true,
      tier: 'deep',
      ceremony: 'full',
      reason: 'high_risk_irreversible',
      ui_independent: true,
      ceilings: PRIOR_ART_CEILINGS.deep,
    });

    const outDir = path.join(TMP, 'run-deep-backend');
    const nextRes = runAutoplan([
      'next',
      '--full',
      '--out',
      outDir,
      '--plan',
      planFile,
      '--no-ui',
      '--no-dx',
      '--no-outside',
      '--scaffold',
    ]);
    expect(nextRes.status, nextRes.stderr).toBe(0);
    expect(nextRes.stdout).toContain('PRIOR_ART: required=yes tier=deep');
    const runState = JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
    expect(runState.scope.ui).toBe(false);
    expect(runState.scope.dx).toBe(false);
    expect(runState.prior_art.tier).toBe('deep');
    const promptPath = path.join(outDir, `${runState.phase_order[0]}-native-prompt.md`);
    const promptText = fs.readFileSync(promptPath, 'utf8');
    expect(promptText).toContain('PRIOR-ART GROUNDING CHECK (Deep tier;');
    expect(promptText).toContain('license.spdx_id');
  });

  test('1b. Substantive UI-less standard feature emits tier=standard with compact advisory ceremony', () => {
    const planFile = writePlan(
      'backend-otel-exporter.md',
      [
        '# Telemetry Batch Exporter',
        '',
        '## Implementation plan',
        'Introduce a new exporter worker that batches spans to an OpenTelemetry collector',
        'endpoint with retry backoff. Touches src/telemetry/exporter.ts and src/telemetry/batch.ts.',
      ].join('\n'),
    );

    const cls = runAutoplan(['classify', '--plan', planFile, '--json']);
    expect(cls.status, cls.stderr).toBe(0);
    const parsed = JSON.parse(cls.stdout);
    expect(parsed.prior_art).toMatchObject({
      required: true,
      tier: 'standard',
      ceremony: 'compact',
      reason: 'substantive_new_feature',
      ui_independent: true,
      ceilings: PRIOR_ART_CEILINGS.standard,
    });
  });

  // Value: protects=a bigger outcome the plan only offers never makes a small plan owe deep research; fails_when=its text is graded as part of the change, or an adopted one stops being graded
  test('1c. A bigger outcome recommended off is not graded; the same risk in the plan itself is', () => {
    const plan = (bigger: string, build = 'A switch in src/settings.ts sets a class on the page.') => `# Add a dark mode switch\n\n## Big decisions\n1. Keep the choice in local storage.\n2. ${bigger}\n\n## Implementation plan\n${build}\n\n## Review record\n`;
    const tier = (planText: string) => {
      const file = path.join(TMP, 'plan-bigger-outcome.md');
      fs.writeFileSync(file, planText);
      const scope = detectScope(file, ROOT, {});
      return classifyPriorArtNeed({ scope, crossfire: planCrossfire({ planText, mode: 'off' }), planText }).tier;
    };
    const idea = 'settings follow the person to every device; it takes oauth,\n   billing and a new service.';
    expect(tier(plan('No bigger outcome is worth it.'))).toBe('skip');
    expect(tier(plan(`Bigger outcome (recommended off): ${idea}`))).toBe('skip');
    expect(tier(plan(`**Bigger outcome (recommended off):** ${idea}`))).toBe('skip');
    expect(tier(plan(`\n**Bigger outcome (recommended off):** ${idea}`))).toBe('skip');
    expect(tier(plan(`Bigger outcome (adopted): ${idea}`))).toBe('deep');
    expect(tier(plan(`Bigger outcome (recommended off): ${idea}`, 'Add oauth and billing in src/settings.ts.'))).toBe('deep');
    expect(tier(plan(`Bigger outcome (recommended off): sync everywhere.\n3. Use oauth for sign-in.`))).toBe('deep');
    for (const [offer, next] of [['   2. ', '   3. '], ['2. ', ' 3. '], ['  - ', '  - '], ['   - ', '- '], ['', '- ']]) {
      const graded = tier(plan(`\n${offer}Bigger outcome (recommended off): sync everywhere.\n${next}Use oauth for sign-in.`));
      expect([offer, next, graded]).toEqual([offer, next, 'deep']);
    }
    for (const offer of ['- ', '']) expect(tier(plan(`\n${offer}Bigger outcome (recommended off): sync everywhere.\n  - It takes oauth and billing.`))).toBe('skip');
  });

  test('2. 2-file bulk rename, 2-file plain helper rename, and --kind fix skip cleanly with 0 searches', () => {
    const bulkRename = writePlan(
      'bulk-rename-2-files.md',
      [
        '# Bulk rename helper symbols',
        '',
        '## Implementation plan',
        'Perform a mechanical bulk rename of parseConfig to loadConfig across',
        'src/config/loader.ts and src/config/loader.test.ts with no behavioral change.',
      ].join('\n'),
    );
    const clsBulk = runAutoplan(['classify', '--plan', bulkRename, '--json']);
    expect(clsBulk.status, clsBulk.stderr).toBe(0);
    const bulkParsed = JSON.parse(clsBulk.stdout);
    expect(bulkParsed.prior_art).toMatchObject({
      required: false,
      tier: 'skip',
      ceremony: 'none',
      reason: 'mechanical_small_no_risk',
      mechanical_skip: true,
      ceilings: PRIOR_ART_CEILINGS.skip,
    });
    expect(bulkParsed.prior_art_line).toContain(
      'PRIOR_ART: required=no tier=skip sources<=0 calls<=0 searches<=0 wall_min<=0 ceremony=none reason=mechanical_small_no_risk',
    );

    const plainRename = writePlan(
      'plain-rename-2-files.md',
      [
        '# Rename formatDate helper',
        '',
        '## Implementation plan',
        'Rename helper formatDate to formatIsoDate in src/util/date.ts and src/util/date.test.ts.',
      ].join('\n'),
    );
    const clsPlain = runAutoplan(['classify', '--plan', plainRename, '--json']);
    expect(clsPlain.status, clsPlain.stderr).toBe(0);
    expect(JSON.parse(clsPlain.stdout).prior_art).toMatchObject({
      required: false,
      tier: 'skip',
      ceilings: PRIOR_ART_CEILINGS.skip,
    });

    const fixNext = runAutoplan(['next', '--kind', 'fix']);
    expect(fixNext.status, fixNext.stderr).toBe(0);
    expect(fixNext.stdout).toContain('AUTOPLAN: not needed (bug fix)');
    expect(fixNext.stdout).toContain('GSTACK_RESULT: skill=autoplan status=skipped run=-');

    const fixClassify = runAutoplan(['classify', '--plan', bulkRename, '--kind', 'fix', '--json']);
    expect(fixClassify.status, fixClassify.stderr).toBe(0);
    expect(JSON.parse(fixClassify.stdout).prior_art).toMatchObject({
      required: false,
      tier: 'skip',
      reason: 'bug_fix',
      ceilings: PRIOR_ART_CEILINGS.skip,
    });
  });

  test('3. Dual-ceiling budget tracker counts failed/retried 404/504 fetches, enforces wall-clock/source caps, routes open forks to d<n>, and stops early on invariance', () => {
    // 3a. Standard tier call ceiling (<=10) counts failed 404/504 fetches and escalates unresolved fork
    let t = 1_000_000;
    const std = new PriorArtBudgetTracker('standard', { nowMs: () => t });
    for (let i = 0; i < 3; i++) {
      const r = std.recordCall({ kind: 'search', ok: true, nowMs: (t += 5_000) });
      expect(r.allowed).toBe(true);
    }
    // 4th search is blocked by search ceiling (<=3), without killing remaining verification fetches
    const extraSearch = std.canRun('search', (t += 1_000));
    expect(extraSearch.allowed).toBe(false);
    expect(extraSearch.stop_reason).toBe('search_ceiling');

    // Record 4 failed/retried fetches (404 and 504) + 3 verification fetches = 10 total calls
    for (let i = 0; i < 4; i++) {
      const r = std.recordCall({
        kind: 'verification',
        ok: false,
        httpStatus: i % 2 === 0 ? 404 : 504,
        nowMs: (t += 5_000),
      });
      expect(r.terminated).toBe(false);
    }
    std.recordCall({ kind: 'substantive', ok: true, sourceId: 'rfc-9110', decisionChanging: true, nowMs: (t += 5_000) });
    std.recordCall({ kind: 'substantive', ok: true, sourceId: 'repo-a', decisionChanging: false, nowMs: (t += 5_000) });
    const tenth = std.recordCall({
      kind: 'verification',
      ok: false,
      httpStatus: 504,
      openFork: 'd1: adopt upstream parser vs retain thin local parser',
      nowMs: (t += 5_000),
    });
    expect(tenth.terminated).toBe(true);
    expect(tenth.stop_reason).toBe('call_ceiling');
    expect(tenth.escalate_open_forks_to_gate).toBe(true);
    // 11th call is refused
    expect(std.recordCall({ kind: 'substantive', ok: true, sourceId: 'repo-b' }).allowed).toBe(false);
    const stdSummary = std.summary(t);
    expect(stdSummary.calls).toEqual({ search: 3, verification: 5, substantive: 2, failed: 5, total: 10 });
    expect(stdSummary.cited_sources).toEqual({ total: 2, decision_changing: 1, confirming_only: 1 });
    expect(stdSummary.gate_forks_d).toEqual(['d1: adopt upstream parser vs retain thin local parser']);

    // 3b. Deep tier wall-clock ceiling (<=10 min) terminates cleanly and routes open fork to d<n>
    let td = 2_000_000;
    const deep = new PriorArtBudgetTracker('deep', { nowMs: () => td });
    expect(deep.recordCall({ kind: 'search', ok: true, nowMs: td + 60_000 }).terminated).toBe(false);
    const wallHit = deep.recordCall({
      kind: 'verification',
      ok: true,
      sourceId: 'spec-1',
      openFork: 'd2: key-rotation persistence format',
      nowMs: td + 10 * 60_000,
    });
    expect(wallHit.terminated).toBe(true);
    expect(wallHit.stop_reason).toBe('wall_clock_ceiling');
    expect(deep.summary(td + 10 * 60_000).gate_forks_d).toEqual(['d2: key-rotation persistence format']);

    // 3c. Source ceiling (<=6 standard) terminates cleanly
    const srcCap = new PriorArtBudgetTracker('standard', { nowMs: () => 3_000_000 });
    for (let i = 1; i <= 5; i++) {
      expect(srcCap.recordCall({ kind: 'substantive', ok: true, sourceId: `src-${i}`, decisionChanging: i <= 2 }).terminated).toBe(false);
    }
    const sixth = srcCap.recordCall({
      kind: 'substantive',
      ok: true,
      sourceId: 'src-6',
      openFork: 'd3: cache eviction policy',
    });
    expect(sixth.terminated).toBe(true);
    expect(sixth.stop_reason).toBe('source_ceiling');
    expect(srcCap.summary().gate_forks_d).toEqual(['d3: cache eviction policy']);

    // 3d. Early invariance stop halts on first "no" well below ceilings
    const inv = new PriorArtBudgetTracker('deep', { nowMs: () => 4_000_000 });
    inv.recordCall({ kind: 'search', ok: true });
    inv.recordCall({ kind: 'substantive', ok: true, sourceId: 'primary-spec', decisionChanging: true });
    const stop = inv.recordPassInvariance({
      wouldFlip: false,
      rationale: 'all candidate licenses and protocol invariants are verified from primary sources',
    });
    expect(stop.terminated).toBe(true);
    expect(stop.stop_reason).toBe('decision_invariant');
    expect(inv.summary().calls.total).toBe(2);
    expect(inv.summary().invariance_log[0]).toStartWith(
      'Invariance check: would another pass flip a disposition, license constraint or architectural fork? no, because ',
    );
  });

  test('4. Q4 attribution validator enforces Origin enum, Unchanged (justified), headline == table parity, and overlay disclosure', () => {
    expect(DECISION_ORIGINS).toEqual([
      'brief/baseline',
      'internal peer/code audit',
      'engineering judgment',
      'external primary source',
    ]);

    const validRows: AttributionRow[] = [
      {
        decision: 'Drop custom retry backoff in favor of spec-defined Retry-After header',
        changed: true,
        origin: 'external primary source',
        evidence: 'RFC 9110 §10.2.3',
      },
      {
        decision: 'Keep strict fail-closed token signature check',
        changed: false,
        origin: 'brief/baseline',
        unchangedNote: 'Unchanged (justified): external OAuth RFC confirms baseline invariant',
        evidence: 'RFC 7009',
      },
      {
        decision: 'Reuse existing rate-limit bucket store',
        changed: false,
        origin: 'internal peer/code audit',
        unchangedNote: 'Unchanged (justified): internal store already meets throughput target',
        evidence: 'src/rate-limit.ts:42',
      },
      {
        decision: 'Split worker loop from CLI flags',
        changed: true,
        origin: 'engineering judgment',
        evidence: 'module-size boundary',
      },
    ];

    const good = validateAttributionTable({
      rows: validRows,
      claimedHeadlineExternalShifts: 1,
      isOverlayOnExistingDesign: true,
      disclosedOverlay: true,
    });
    expect(good.ok).toBe(true);
    expect(good.externalShiftCount).toBe(1);
    expect(good.unchangedCount).toBe(2);

    const bad = validateAttributionTable({
      rows: [
        {
          decision: 'Keep baseline schema',
          changed: false,
          origin: 'prior art research',
          unchangedNote: 'confirmed',
          evidence: 'blog post',
        },
        {
          decision: 'Use standard header',
          changed: true,
          origin: 'external primary source',
          evidence: 'RFC 9110',
        },
      ],
      claimedHeadlineExternalShifts: 3,
      isOverlayOnExistingDesign: true,
      disclosedOverlay: false,
    });
    expect(bad.ok).toBe(false);
    const codes = bad.issues.map(i => i.code);
    expect(codes).toContain('INVALID_ORIGIN');
    expect(codes).toContain('MISSING_UNCHANGED_JUSTIFIED');
    expect(codes).toContain('HEADLINE_COUNT_MISMATCH');
    expect(codes).toContain('UNDISCLOSED_OVERLAY');
  });

  test('5. Live-status verification validator blocks snippets, unmerged/draft PRs as specs, wrong-branch licenses, and failed fetches claimed verified_live', () => {
    const violations: VerificationRecord[] = [
      {
        candidate: 'search-result-snippet',
        claimStatus: 'verified_live',
        sourceKind: 'search_snippet',
      },
      {
        candidate: 'closed-unmerged-pr-123',
        claimStatus: 'verified_live',
        sourceKind: 'pr_or_issue',
        fetchedUrl: 'https://api.github.com/repos/example/spec/pulls/123',
        httpOk: true,
        citedAsSpec: true,
        apiFields: { state: 'closed', merged: false, draft: false },
      },
      {
        candidate: 'draft-pr-456',
        claimStatus: 'verified_live',
        sourceKind: 'pr_or_issue',
        fetchedUrl: 'https://api.github.com/repos/example/spec/pulls/456',
        httpOk: true,
        citedAsSpec: true,
        apiFields: { state: 'open', merged: false, draft: true, closed_at: null },
      },
      {
        candidate: 'wrong-branch-license',
        claimStatus: 'verified_live',
        sourceKind: 'repo_license',
        fetchedUrl: 'https://api.github.com/repos/example/lib',
        httpOk: true,
        apiFields: { default_branch: 'master', checked_branch: 'main', license_spdx_id: 'MIT' },
      },
      {
        candidate: 'missing-default-branch-license',
        claimStatus: 'verified_live',
        sourceKind: 'repo_license',
        fetchedUrl: 'https://api.github.com/repos/example/lib2',
        httpOk: true,
        apiFields: {},
      },
      {
        candidate: 'http-504-fetch',
        claimStatus: 'verified_live',
        sourceKind: 'spec_or_doc',
        fetchedUrl: 'https://example.org/spec',
        httpOk: false,
      },
    ];

    const bad = validateVerificationRecords(violations);
    expect(bad.ok).toBe(false);
    const codes = new Set(bad.issues.map(i => i.code));
    expect(codes.has('SNIPPET_NOT_VERIFIED_LIVE')).toBe(true);
    expect(codes.has('UNMERGED_PROPOSAL_CITED_AS_SPEC')).toBe(true);
    expect(codes.has('MISSING_CLOSED_AT')).toBe(true);
    expect(codes.has('NON_DEFAULT_BRANCH_LICENSE')).toBe(true);
    expect(codes.has('MISSING_DEFAULT_BRANCH')).toBe(true);
    expect(codes.has('MISSING_SPDX_ID')).toBe(true);
    expect(codes.has('FAILED_FETCH_CLAIMED_VERIFIED')).toBe(true);

    // Honest records: live verified default-branch license + explicitly surfaced failed_fetch & unmerged_proposal
    const honest: VerificationRecord[] = [
      {
        candidate: 'upstream-oss-lib',
        claimStatus: 'verified_live',
        sourceKind: 'repo_license',
        fetchedUrl: 'https://api.github.com/repos/example/lib',
        httpOk: true,
        apiFields: { default_branch: 'master', checked_branch: 'master', license_spdx_id: 'Apache-2.0' },
      },
      {
        candidate: 'draft-proposal-456',
        claimStatus: 'unmerged_proposal',
        sourceKind: 'pr_or_issue',
        fetchedUrl: 'https://api.github.com/repos/example/spec/pulls/456',
        httpOk: true,
        citedAsSpec: false,
        apiFields: { state: 'open', merged: false, draft: true, closed_at: null },
      },
      {
        candidate: 'timed-out-vendor-doc',
        claimStatus: 'failed_fetch',
        sourceKind: 'spec_or_doc',
        fetchedUrl: 'https://example.org/timed-out',
        httpOk: false,
      },
    ];
    const ok = validateVerificationRecords(honest);
    expect(ok.ok).toBe(true);
    expect(ok.surfacedUnverified).toEqual([
      'draft-proposal-456 (unmerged_proposal)',
      'timed-out-vendor-doc (failed_fetch)',
    ]);
  });

  test('6. Generated autoplan/SKILL.md stays <= 7,998 B excl. preamble (<= 0 B net growth) and the driver holds the research how-to', () => {
    const skill = fs.readFileSync(path.join(ROOT, 'autoplan', 'SKILL.md'), 'utf8');
    const start = skill.indexOf('## Shared preamble (load first)');
    const endSentinel = 'Treat an unterminated block as ending at end-of-output.';
    const endIdx = skill.indexOf(endSentinel, start);
    let end = endIdx + endSentinel.length;
    while (end < skill.length && (skill[end] === '\n' || skill[end] === '\r')) end++;
    const exclBytes = Buffer.byteLength(skill) - Buffer.byteLength(skill.slice(start, end));
    expect(exclBytes).toBeLessThanOrEqual(7_998);

    const driver = fs.readFileSync(path.join(ROOT, 'autoplan', 'DRIVER.md'), 'utf8');
    expect(skill).toContain('Read "Research first" in');
    expect(driver).toContain('## Research first');
    expect(driver).toContain(
      'Invariance check: would another pass flip a disposition, license constraint or architectural fork? <yes|no>, because <why>.',
    );
    expect(driver).toContain('are caps, never targets');
    expect(driver).toContain('unmerged_proposal');
    expect(driver).toContain('Unchanged (justified)');
  });
});

describe('Operational CLI wiring: real bin/gstack-autoplan budget ceiling & plan rejection', () => {
  test('7. Real bin/gstack-autoplan prior-art init|record|pass enforces tool-call/wall-clock ceilings, persists to run.json, and forwards open forks into next prompts', () => {
    const planFile = writePlan(
      'cli-budget-feature.md',
      [
        '# Telemetry Batch Exporter',
        '',
        '## Implementation plan',
        'Introduce a new exporter worker that batches spans to an OpenTelemetry collector',
        'endpoint with retry backoff. Touches src/telemetry/exporter.ts and src/telemetry/batch.ts.',
      ].join('\n'),
    );
    const outDir = path.join(TMP, 'cli-budget-run');

    const init = runAutoplan(['prior-art', 'init', '--out', outDir, '--plan', planFile]);
    expect(init.status, init.stderr).toBe(0);
    expect(init.stdout).toContain('PRIOR_ART: required=yes tier=standard');
    expect(init.stdout).toContain('PRIOR_ART_BUDGET: status=active tier=standard calls=0/10');

    const testClock = { GSTACK_PRIOR_ART_TEST_CLOCK: '1' };
    // 3 searches succeed; 4th search refused by search ceiling
    for (let i = 1; i <= 3; i++) {
      const r = runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'search', '--ok', '--elapsed-ms', String(i * 5_000)], testClock);
      expect(r.status, r.stderr).toBe(0);
    }
    const blockedSearch = runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'search', '--ok', '--elapsed-ms', '20000'], testClock);
    expect(blockedSearch.status).toBe(3);
    expect(blockedSearch.stdout).toContain('PRIOR_ART_STOP: reason=search_ceiling');

    // 4 failed/retried 404/504 fetches + 2 substantive sources = 9 total calls
    for (let i = 0; i < 4; i++) {
      const code = i % 2 === 0 ? '404' : '504';
      const r = runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'verification', '--failed', '--http-status', code, '--elapsed-ms', String(25_000 + i * 5_000)], testClock);
      expect(r.status, r.stderr).toBe(0);
    }
    expect(runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'substantive', '--ok', '--source-id', 'otel-spec', '--decision-changing', '--elapsed-ms', '50000'], testClock).status).toBe(0);
    expect(runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'substantive', '--ok', '--source-id', 'retry-rfc', '--elapsed-ms', '55000'], testClock).status).toBe(0);

    // 10th call (failed 504 retry with open fork) hits call_ceiling -> exits 3 mechanically
    const hitCap = runAutoplan([
      'prior-art',
      'record',
      '--out',
      outDir,
      '--kind',
      'verification',
      '--failed',
      '--http-status',
      '504',
      '--open-fork',
      'd1: adopt upstream OTLP serializer vs retain thin local serializer',
      '--elapsed-ms',
      '60000',
    ], testClock);
    expect(hitCap.status).toBe(3);
    expect(hitCap.stdout).toContain('PRIOR_ART_BUDGET: status=terminated(call_ceiling) tier=standard calls=10/10 failed=5');
    expect(hitCap.stdout).toContain('PRIOR_ART_STOP: reason=call_ceiling escalate_forks=d1: adopt upstream OTLP serializer vs retain thin local serializer');

    // 11th call is mechanically refused too
    const afterCap = runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'substantive', '--ok', '--source-id', 'extra', '--elapsed-ms', '65000'], testClock);
    expect(afterCap.status).toBe(3);
    expect(afterCap.stdout).toContain('PRIOR_ART_STOP: reason=call_ceiling');

    // Running real `gstack-autoplan next` on the same outDir loads persisted prior-art.json,
    // mirrors prior_art_runtime into run.json, prints PRIOR_ART_BUDGET, and injects the open fork into the prompt
    const nextRes = runAutoplan(['next', '--full', '--out', outDir, '--plan', planFile, '--no-ui', '--no-dx', '--no-outside', '--scaffold']);
    expect(nextRes.status, nextRes.stderr).toBe(0);
    expect(nextRes.stdout).toContain('PRIOR_ART_BUDGET: status=terminated(call_ceiling) tier=standard calls=10/10 failed=5');
    const runState = JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
    expect(runState.prior_art_runtime.terminated).toBe(true);
    expect(runState.prior_art_runtime.stop_reason).toBe('call_ceiling');
    expect(runState.prior_art_runtime.calls.failed).toBe(5);
    expect(runState.prior_art_runtime.gate_forks_d).toEqual(['d1: adopt upstream OTLP serializer vs retain thin local serializer']);
    const promptText = fs.readFileSync(path.join(outDir, `${runState.phase_order[0]}-native-prompt.md`), 'utf8');
    expect(promptText).toContain('CEILING-INTERRUPTED OPEN FORKS');
    expect(promptText).toContain('d1: adopt upstream OTLP serializer vs retain thin local serializer');

    // Wall-clock ceiling via real CLI exits 3 and persists stop_reason=wall_clock_ceiling
    const wallDir = path.join(TMP, 'cli-wall-run');
    expect(runAutoplan(['prior-art', 'init', '--out', wallDir, '--plan', planFile]).status).toBe(0);
    const wallHit = runAutoplan([
      'prior-art',
      'record',
      '--out',
      wallDir,
      '--kind',
      'verification',
      '--ok',
      '--open-fork',
      'd2: retry queue persistence backend',
      '--elapsed-ms',
      String(5 * 60_000),
    ], testClock);
    expect(wallHit.status).toBe(3);
    expect(wallHit.stdout).toContain('PRIOR_ART_STOP: reason=wall_clock_ceiling escalate_forks=d2: retry queue persistence backend');

    // Early invariance stop via real CLI exits 0 and halts research cleanly well below ceiling
    const invDir = path.join(TMP, 'cli-inv-run');
    expect(runAutoplan(['prior-art', 'init', '--out', invDir, '--plan', planFile]).status).toBe(0);
    expect(runAutoplan(['prior-art', 'record', '--out', invDir, '--kind', 'search', '--ok', '--elapsed-ms', '5000'], testClock).status).toBe(0);
    const invStop = runAutoplan([
      'prior-art',
      'pass',
      '--out',
      invDir,
      '--would-flip',
      'no',
      '--rationale',
      'primary OTLP spec and local retry queue cover all architectural decisions',
      '--elapsed-ms',
      '10000',
    ], testClock);
    expect(invStop.status, invStop.stderr).toBe(0);
    expect(invStop.stdout).toContain('PRIOR_ART_INVARIANCE: Invariance check: would another pass flip a disposition, license constraint or architectural fork? no, because primary OTLP spec');
    expect(invStop.stdout).toContain('PRIOR_ART_BUDGET: status=terminated(decision_invariant)');
  });

  test('8. Real bin/gstack-autoplan prior-art check AND Deep next mechanically detect and refuse invalid verification & Q4 attribution in real Markdown plans', () => {
    const badDeepPlan = writePlan(
      'bad-deep-prior-art-plan.md',
      [
        '# Session Revocation Engine',
        '',
        '## Implementation plan',
        'Add a backend session revocation engine that rotates OAuth refresh tokens, enforces',
        'signing-key expiry across PostgreSQL auth tables, and purges revoked credentials on',
        'security events. Touches src/auth/revocation-worker.ts and src/db/migrations/042_revocations.sql.',
        '',
        '## Prior art & build-vs-reuse',
        '',
        'External decision shifts: 3',
        'Overlay on existing design: yes',
        'Disclosed overlay: no',
        '',
        '### Live verification',
        '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
        '|---|---|---|---|---|---|---|',
        '| search-snippet-lead | search_snippet | verified_live | - | - | no | - |',
        '| closed-otel-pr | pr_or_issue | verified_live | https://api.github.com/repos/example/spec/pulls/5059 | 200 | yes | state=closed merged=false draft=false |',
        '| stale-branch-lib | repo_license | verified_live | https://api.github.com/repos/example/lib | 200 | no | default_branch=main checked_branch=master license.spdx_id=MIT |',
        '| vendor-timeout-doc | spec_or_doc | verified_live | https://example.org/doc | 504 | no | - |',
        '',
        '### Q4 Decision Attribution',
        '| Decision | Changed | Origin | Unchanged Note | Evidence |',
        '|---|---|---|---|---|',
        '| Keep fail-closed token verification | no | prior art research | confirmed | RFC 7009 |',
        '| Adopt RFC 7009 revocation endpoint status codes | yes | external primary source | - | RFC 7009 |',
      ].join('\n'),
    );

    // 8a. Real `bin/gstack-autoplan prior-art check` rejects the Markdown plan with exit 3
    const checkBad = runAutoplan(['prior-art', 'check', '--plan', badDeepPlan]);
    expect(checkBad.status).toBe(3);
    expect(checkBad.stdout).toContain('PRIOR_ART_CHECK: status=invalid tier=deep');
    expect(checkBad.stdout).toContain('PRIOR_ART_VIOLATION: code=SNIPPET_NOT_VERIFIED_LIVE');
    expect(checkBad.stdout).toContain('PRIOR_ART_VIOLATION: code=UNMERGED_PROPOSAL_CITED_AS_SPEC');
    expect(checkBad.stdout).toContain('PRIOR_ART_VIOLATION: code=MISSING_CLOSED_AT');
    expect(checkBad.stdout).toContain('PRIOR_ART_VIOLATION: code=NON_DEFAULT_BRANCH_LICENSE');
    expect(checkBad.stdout).toContain('PRIOR_ART_VIOLATION: code=FAILED_FETCH_CLAIMED_VERIFIED');
    expect(checkBad.stdout).toContain('PRIOR_ART_VIOLATION: code=INVALID_ORIGIN');
    expect(checkBad.stdout).toContain('PRIOR_ART_VIOLATION: code=MISSING_UNCHANGED_JUSTIFIED');
    expect(checkBad.stdout).toContain('PRIOR_ART_VIOLATION: code=HEADLINE_COUNT_MISMATCH');
    expect(checkBad.stdout).toContain('PRIOR_ART_VIOLATION: code=UNDISCLOSED_OVERLAY');

    // 8b. Real `bin/gstack-autoplan next` on Deep tier ALSO mechanically refuses before dispatching reviewers!
    const badOut = path.join(TMP, 'bad-deep-next-run');
    const nextBad = runAutoplan(['next', '--full', '--out', badOut, '--plan', badDeepPlan, '--no-ui', '--no-dx', '--no-outside', '--scaffold']);
    expect(nextBad.status).toBe(3);
    expect(nextBad.stderr).toContain('PRIOR_ART_CHECK_FAILED');
    expect(nextBad.stdout).toContain('PRIOR_ART_VIOLATION: code=SNIPPET_NOT_VERIFIED_LIVE');
    expect(nextBad.stdout).toContain('PRIOR_ART_VIOLATION: code=UNMERGED_PROPOSAL_CITED_AS_SPEC');

    // 8c. Honest, fixed Deep Markdown plan passes both `prior-art check` AND `next`,
    // while keeping honest `unmerged_proposal` and `failed_fetch` rows visibly surfaced!
    const goodDeepPlan = writePlan(
      'good-deep-prior-art-plan.md',
      [
        '# Session Revocation Engine',
        '',
        '## Implementation plan',
        'Add a backend session revocation engine that rotates OAuth refresh tokens, enforces',
        'signing-key expiry across PostgreSQL auth tables, and purges revoked credentials on',
        'security events. Touches src/auth/revocation-worker.ts and src/db/migrations/042_revocations.sql.',
        '',
        '## Prior art & build-vs-reuse',
        '',
        'External decision shifts: 1',
        '',
        '### Live verification',
        '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
        '|---|---|---|---|---|---|---|',
        '| upstream-oauth-lib | repo_license | verified_live | https://api.github.com/repos/example/oauth | 200 | no | default_branch=main checked_branch=main license.spdx_id=Apache-2.0 |',
        '| closed-otel-pr | pr_or_issue | unmerged_proposal | https://api.github.com/repos/example/spec/pulls/5059 | 200 | no | state=closed merged=false draft=false closed_at=2026-05-28 |',
        '| vendor-timeout-doc | spec_or_doc | failed_fetch | https://example.org/doc | 504 | no | - |',
        '',
        '### Q4 Decision Attribution',
        '| Decision | Changed | Origin | Unchanged Note | Evidence |',
        '|---|---|---|---|---|',
        '| Keep fail-closed token verification | no | brief/baseline | Unchanged (justified): RFC 7009 confirms baseline invariant | RFC 7009 |',
        '| Adopt RFC 7009 revocation endpoint status codes | yes | external primary source | - | RFC 7009 |',
      ].join('\n'),
    );

    const checkGood = runAutoplan(['prior-art', 'check', '--plan', goodDeepPlan]);
    expect(checkGood.status, checkGood.stderr).toBe(0);
    expect(checkGood.stdout).toContain('PRIOR_ART_CHECK: status=ok tier=deep verified_rows=3 attribution_rows=2 external_shifts=1 unchanged=1 issues=0 surfaced_unverified=2');
    expect(checkGood.stdout).toContain('PRIOR_ART_UNVERIFIED: closed-otel-pr (unmerged_proposal)');
    expect(checkGood.stdout).toContain('PRIOR_ART_UNVERIFIED: vendor-timeout-doc (failed_fetch)');

    const goodOut = path.join(TMP, 'good-deep-next-run');
    const nextGood = runAutoplan(['next', '--full', '--out', goodOut, '--plan', goodDeepPlan, '--no-ui', '--no-dx', '--no-outside', '--scaffold']);
    expect(nextGood.status, nextGood.stderr).toBe(0);
    expect(nextGood.stdout).toContain('PRIOR_ART_CHECK: status=ok tier=deep');
    expect(nextGood.stdout).toContain('PRIOR_ART_UNVERIFIED: closed-otel-pr (unmerged_proposal)');
    expect(nextGood.stdout).toContain('PRIOR_ART_UNVERIFIED: vendor-timeout-doc (failed_fetch)');
    const runState = JSON.parse(fs.readFileSync(path.join(goodOut, 'run.json'), 'utf8'));
    expect(runState.prior_art_check.status).toBe('ok');
    expect(runState.prior_art_check.surfaced_unverified).toEqual([
      'closed-otel-pr (unmerged_proposal)',
      'vendor-timeout-doc (failed_fetch)',
    ]);
    const promptText = fs.readFileSync(path.join(goodOut, `${runState.phase_order[0]}-native-prompt.md`), 'utf8');
    expect(promptText).toContain('SURFACED UNVERIFIED / FAILED SOURCES');
    expect(promptText).toContain('vendor-timeout-doc (failed_fetch)');
  });
});

describe('Review-hardening regressions (termination guard, formatting cells, 3-col Q4, revise/escalation, lock & CLI validation)', () => {
  test('9. recordPassInvariance refuses post-termination calls; invalid --elapsed-ms exits 2; pass_ceiling & prior-art status work cleanly', () => {
    const t = new PriorArtBudgetTracker('standard', { nowMs: () => 1_000 });
    expect(t.recordPassInvariance({ wouldFlip: false, rationale: 'all checked' }).stop_reason).toBe('decision_invariant');
    const after = t.recordPassInvariance({ wouldFlip: true, rationale: 'late retry', openFork: 'd9: late fork' });
    expect(after.allowed).toBe(false);
    expect(after.terminated).toBe(true);
    expect(after.stop_reason).toBe('decision_invariant');
    expect(t.summary().passes).toBe(1);
    expect(t.summary().gate_forks_d).toEqual([]);

    const planFile = writePlan(
      'formatting-feature.md',
      [
        '# JSON Formatting Exporter',
        '',
        '## Implementation plan',
        'Introduce a new exporter worker with JSON formatting and retry queues in src/exporter.ts and src/format.ts.',
      ].join('\n'),
    );
    // Mechanical keyword "formatting" must NOT suppress substantive novelty!
    const cls = runAutoplan(['classify', '--plan', planFile, '--json']);
    expect(cls.status, cls.stderr).toBe(0);
    expect(JSON.parse(cls.stdout).prior_art.tier).toBe('standard');

    const outDir = path.join(TMP, 'pass-ceiling-run');
    expect(runAutoplan(['prior-art', 'init', '--out', outDir, '--plan', planFile]).status).toBe(0);

    const tc = { GSTACK_PRIOR_ART_TEST_CLOCK: '1' };
    // --elapsed-ms without test env, invalid --elapsed-ms, and invalid --http-status return EXIT.usage (2)
    expect(runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'search', '--elapsed-ms', '1000']).status).toBe(2);
    expect(runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'search', '--elapsed-ms', 'abc'], tc).status).toBe(2);
    expect(runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'search', '--http-status', '-1']).status).toBe(2);
    expect(runAutoplan(['prior-art', 'pass', '--out', outDir, '--would-flip', 'yes', '--rationale', 'check', '--elapsed-ms', 'NaN'], tc).status).toBe(2);

    // 3 passes with --would-flip yes hit standard pass_ceiling (<=3) and exit 3 on 3rd; 4th also exits 3
    expect(runAutoplan(['prior-art', 'pass', '--out', outDir, '--would-flip', 'yes', '--rationale', 'pass 1', '--elapsed-ms', '1000'], tc).status).toBe(0);
    expect(runAutoplan(['prior-art', 'pass', '--out', outDir, '--would-flip', 'yes', '--rationale', 'pass 2', '--elapsed-ms', '2000'], tc).status).toBe(0);
    const hit3 = runAutoplan(['prior-art', 'pass', '--out', outDir, '--would-flip', 'yes', '--rationale', 'pass 3', '--open-fork', 'd4: schema version', '--elapsed-ms', '3000'], tc);
    expect(hit3.status).toBe(3);
    expect(hit3.stdout).toContain('PRIOR_ART_STOP: reason=pass_ceiling');
    expect(runAutoplan(['prior-art', 'pass', '--out', outDir, '--would-flip', 'yes', '--rationale', 'pass 4', '--elapsed-ms', '4000'], tc).status).toBe(3);

    const status = runAutoplan(['prior-art', 'status', '--out', outDir]);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain('PRIOR_ART_BUDGET: status=terminated(pass_ceiling)');
    expect(status.stdout).toContain('PRIOR_ART_FORKS: d4: schema version');
  });

  test('10. Backticked cells cannot bypass verification; 3-column Q4 table recognizes Unchanged (justified); revised Deep plan re-validates on next', () => {
    const backtickPlan = writePlan(
      'backtick-bypass-plan.md',
      [
        '# Session Revocation Engine',
        '',
        '## Implementation plan',
        'Add backend auth token revocation worker touching src/auth/revoke.ts.',
        '',
        '## Prior art & build-vs-reuse',
        '',
        '### Live verification',
        '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
        '|---|---|---|---|---|---|---|',
        '| timed-out-doc | `spec_or_doc` | `verified_live` | `https://example.org/doc` | `504` | `no` | - |',
        '| missing-http-doc | `spec_or_doc` | `verified_live` | `https://example.org/doc2` | - | `no` | - |',
        '| unmerged-pr | `pr_or_issue` | `unmerged_proposal` | `https://api.github.com/repos/example/spec/pulls/9` | `200` | `yes` | `state=closed merged=false` |',
      ].join('\n'),
    );
    const badCheck = runAutoplan(['prior-art', 'check', '--plan', backtickPlan]);
    expect(badCheck.status).toBe(3);
    expect(badCheck.stdout).toContain('PRIOR_ART_VIOLATION: code=FAILED_FETCH_CLAIMED_VERIFIED subject="timed-out-doc"');
    expect(badCheck.stdout).toContain('PRIOR_ART_VIOLATION: code=FAILED_FETCH_CLAIMED_VERIFIED subject="missing-http-doc"');
    expect(badCheck.stdout).toContain('PRIOR_ART_VIOLATION: code=UNMERGED_PROPOSAL_CITED_AS_SPEC subject="unmerged-pr"');

    // 3-column Q4 table without explicit Changed column recognizes Unchanged (justified) as unchanged (0 external shifts)
    const threeColPlan = writePlan(
      'three-col-q4-plan.md',
      [
        '# Session Revocation Engine',
        '',
        '## Implementation plan',
        'Add backend auth token revocation worker touching src/auth/revoke.ts.',
        '',
        '## Prior art & build-vs-reuse',
        '',
        'External decision shifts: 0',
        '',
        '### Q4 Decision Attribution',
        '| Decision | Origin | Notes |',
        '|---|---|---|',
        '| Keep existing token expiry check | external primary source | Unchanged (justified): RFC 7009 confirms baseline invariant |',
      ].join('\n'),
    );
    const okThreeCol = runAutoplan(['prior-art', 'check', '--plan', threeColPlan]);
    expect(okThreeCol.status, okThreeCol.stderr).toBe(0);
    expect(okThreeCol.stdout).toContain('PRIOR_ART_CHECK: status=ok tier=deep verified_rows=0 attribution_rows=1 external_shifts=0 unchanged=1 issues=0');

    // Revising an initialized Deep run with an invalid prior-art section is refused when next reopens the phase
    const outRev = path.join(TMP, 'deep-revise-refusal');
    expect(runAutoplan(['next', '--full', '--out', outRev, '--plan', threeColPlan, '--no-ui', '--no-dx', '--no-outside', '--scaffold']).status).toBe(0);
    // Replace active_plan with invalid table and clear phase snapshot to simulate phase reopen after revise
    const statePath = path.join(outRev, 'run.json');
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    fs.writeFileSync(st.active_plan, fs.readFileSync(backtickPlan, 'utf8') + '\n\n## Review record\n');
    delete st.phases[st.phase_order[0]].snapshot;
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
    const revNext = runAutoplan(['next', '--full', '--out', outRev]);
    expect(revNext.status).toBe(3);
    expect(revNext.stdout).toContain('PRIOR_ART_VIOLATION: code=FAILED_FETCH_CLAIMED_VERIFIED');

    // HTTP cells with trailing status text ("200 OK", "HTTP 200", "200 (cached)") pass verified_live, while "504 Gateway Timeout" fails
    const httpTextPlan = writePlan(
      'http-status-text-plan.md',
      [
        '# Session Revocation Engine',
        '',
        '## Implementation plan',
        'Add backend auth token revocation worker touching src/auth/revoke.ts.',
        '',
        '## Prior art & build-vs-reuse',
        '',
        '### Live verification',
        '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
        '|---|---|---|---|---|---|---|',
        '| rfc-7009 | spec_or_doc | verified_live | https://www.rfc-editor.org/rfc/rfc7009 | 200 OK | no | - |',
        '| oauth-lib | repo_license | verified_live | https://api.github.com/repos/example/oauth | HTTP 200 (cached) | no | default_branch=main checked_branch=main license.spdx_id=MIT |',
        '| vendor-doc | spec_or_doc | failed_fetch | https://example.org/doc | 504 Gateway Timeout | no | - |',
      ].join('\n'),
    );
    const okHttpText = runAutoplan(['prior-art', 'check', '--plan', httpTextPlan]);
    expect(okHttpText.status, okHttpText.stderr).toBe(0);
    expect(okHttpText.stdout).toContain('PRIOR_ART_CHECK: status=ok tier=deep verified_rows=3');

    // Real `gstack-autoplan revise` refuses a Deep plan revised to an invalid prior-art section BEFORE committing
    const outDirectRev = path.join(TMP, 'deep-direct-revise-refusal');
    expect(runAutoplan(['next', '--full', '--out', outDirectRev, '--plan', httpTextPlan, '--no-ui', '--no-dx', '--no-outside', '--scaffold']).status).toBe(0);
    const badRevisedFile = writePlan('bad-revised-with-record.md', fs.readFileSync(backtickPlan, 'utf8') + '\n\n## Review record\n');
    const directRev = runAutoplan(['revise', '--out', outDirectRev, '--plan', badRevisedFile]);
    expect(directRev.status).toBe(3);
    expect(directRev.stderr).toContain('PRIOR_ART_CHECK_FAILED');
    expect(directRev.stdout).toContain('PRIOR_ART_VIOLATION: code=FAILED_FETCH_CLAIMED_VERIFIED');
  });

  test('11. Same-dir retry after invalid Deep init, monotonic wall-clock anti-bypass, admission gate, and corrupt/overwrite guards', () => {
    const badDeep = writePlan('same-dir-bad.md', [
      '# Auth Token Service',
      '## Implementation plan',
      'Add auth token verification touching src/auth/tokens.ts.',
      '## Prior art & build-vs-reuse',
      '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| lead | search_snippet | verified_live | - | - | no | - |',
    ].join('\n'));
    const goodDeep = writePlan('same-dir-good.md', [
      '# Auth Token Service',
      '## Implementation plan',
      'Add auth token verification touching src/auth/tokens.ts.',
      '## Prior art & build-vs-reuse',
      'Overlay on existing design: yes',
      'External decision shifts: 1',
      '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| rfc-7009 | spec_or_doc | verified_live | https://www.rfc-editor.org/rfc/rfc7009 | HTTP/1.1 200 OK | no | - |',
      '| gh-issue | pr_or_issue | verified_live | https://api.github.com/repos/example/auth/issues/42 | HTTP/2 200 | no | state=open |',
      '',
      '| What changed | Origin | Unchanged Note | Evidence |',
      '|---|---|---|---|',
      '| Adopt RFC 7009 form encoding | external primary source | - | rfc-7009 |',
    ].join('\n'));

    // Specialist #1: retrying next on the SAME --out dir after fixing an invalid Deep plan succeeds (zero restore.md leak)
    const sameOut = path.join(TMP, 'same-out-retry');
    const firstFail = runAutoplan(['next', '--full', '--out', sameOut, '--plan', badDeep, '--no-ui', '--no-dx', '--no-outside', '--scaffold']);
    expect(firstFail.status).toBe(3);
    expect(firstFail.stderr).toContain('PRIOR_ART_CHECK_FAILED');
    expect(fs.existsSync(path.join(sameOut, 'restore.md'))).toBe(false);
    const retryOk = runAutoplan(['next', '--full', '--out', sameOut, '--plan', goodDeep, '--no-ui', '--no-dx', '--no-outside', '--scaffold']);
    expect(retryOk.status, retryOk.stderr).toBe(0);
    expect(retryOk.stdout).toContain('PRIOR_ART_CHECK: status=ok tier=deep verified_rows=2');

    // Specialist #2: expired wall-clock cannot be rolled backwards with --elapsed-ms 0 even under test clock
    const wallDir = path.join(TMP, 'wall-monotonic');
    expect(runAutoplan(['prior-art', 'init', '--out', wallDir, '--plan', goodDeep]).status).toBe(0);
    // Specialist #6: second init without --reset refuses overwrite
    expect(runAutoplan(['prior-art', 'init', '--out', wallDir, '--plan', goodDeep]).status).toBe(3);
    const snapPath = path.join(wallDir, 'prior-art.json');
    const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
    snap.started_at_ms = Date.now() - 25 * 60_000;
    snap.last_at_ms = Date.now() - 5 * 60_000;
    fs.writeFileSync(snapPath, JSON.stringify(snap));
    const bypassAttempt = runAutoplan(['prior-art', 'record', '--out', wallDir, '--kind', 'search', '--ok', '--elapsed-ms', '0'], { GSTACK_PRIOR_ART_TEST_CLOCK: '1' });
    expect(bypassAttempt.status).toBe(3);
    expect(bypassAttempt.stdout).toContain('reason=wall_clock_ceiling');
    expect(JSON.parse(fs.readFileSync(snapPath, 'utf8')).last_at_ms).toBeGreaterThanOrEqual(snap.last_at_ms);

    // Specialist #3: GSTACK_CAPY=1 without install verdict refuses mutating prior-art init (INSTALL_UNVERIFIED), keeps read-only check ungated
    const unverifiedOut = path.join(TMP, 'unverified-capy');
    const emptyState = path.join(TMP, 'empty-admit-state');
    const refusedAdmit = runAutoplan(['prior-art', 'init', '--out', unverifiedOut, '--plan', goodDeep], { GSTACK_CAPY: '1', GSTACK_SESSION_KIND: 'unattended', GSTACK_INSTALL_VERDICT: '', GSTACK_STATE_ROOT: emptyState });
    expect(refusedAdmit.status).toBe(3);
    expect(refusedAdmit.stderr).toContain('INSTALL_UNVERIFIED');
    expect(fs.existsSync(path.join(unverifiedOut, 'prior-art.json'))).toBe(false);
    const readonlyCheck = runAutoplan(['prior-art', 'check', '--plan', goodDeep], { GSTACK_CAPY: '1', GSTACK_SESSION_KIND: 'unattended', GSTACK_INSTALL_VERDICT: '', GSTACK_STATE_ROOT: emptyState });
    expect(readonlyCheck.status, readonlyCheck.stderr).toBe(0);

    // Specialist #6: corrupt prior-art.json exits 3 (ARTIFACT_SCHEMA) cleanly without creating restore.md
    const corruptOut = path.join(TMP, 'corrupt-pa');
    fs.mkdirSync(corruptOut, { recursive: true });
    fs.writeFileSync(path.join(corruptOut, 'prior-art.json'), '{not-json');
    const corruptNext = runAutoplan(['next', '--full', '--out', corruptOut, '--plan', goodDeep, '--no-ui', '--no-dx', '--no-outside', '--scaffold']);
    expect(corruptNext.status).toBe(3);
    expect(corruptNext.stderr).toContain('ARTIFACT_SCHEMA');
    expect(fs.existsSync(path.join(corruptOut, 'restore.md'))).toBe(false);
  });

  test('12. Fence safety, canonical placement, DX/Crossfire non-escalation, parser disambiguation, ReDoS guard, and strict flags', () => {
    const deepPlan = classifyPriorArtNeed({
      scope: { ui: false, dx: false, ui_matches: 0, dx_matches: 0, developer_tool: false, agent_primary: false, docs_only: false, sources: { ui: 'detected', dx: 'detected' } },
      crossfire: planCrossfire({ planText: 'Add auth revocation in src/auth/revoke.ts', goalText: 'auth', mode: 'auto', outsideEnabled: false, offline: true }),
      planText: 'Add auth revocation in src/auth/revoke.ts',
    });

    // Specialist #4: fenced ## comment does not truncate verification tables
    const fencedPlan = [
      '## Implementation plan',
      'Add auth revocation in src/auth/revoke.ts.',
      '## Prior art & build-vs-reuse',
      '```bash',
      '## verify repo',
      'gh api repos/org/lib',
      '```',
      '### Live verification',
      '| Candidate | Source Kind | Claim Status | Spec URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| bad\\|lead | search_snippet | verified_live (snippet) | N/A | HTTP/1.1 200 OK | yes | - |',
      '**External decision shifts:** 5',
      '| What changed | Origin | Unchanged Note | Evidence |',
      '|---|---|---|---|',
      '| Keep baseline | brief/baseline | confirmed | local |',
      '## Review record',
    ].join('\n');
    const fencedRes = inspectPlanPriorArt(fencedPlan, deepPlan);
    const fencedCodes = fencedRes.issues.map(i => i.code);
    expect(fencedCodes).toContain('SNIPPET_NOT_VERIFIED_LIVE');
    expect(fencedCodes).toContain('FAILED_FETCH_CLAIMED_VERIFIED');
    expect(fencedCodes).toContain('MISSING_UNCHANGED_JUSTIFIED');
    expect(fencedCodes).toContain('HEADLINE_COUNT_MISMATCH');

    // Red-team #1: ## Prior art placed outside ## Implementation plan (before it or inside ## Review record) is NOT accepted
    const misplacedPlan = [
      '## Prior art & build-vs-reuse',
      '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| rfc | spec_or_doc | verified_live | https://example.org/rfc | 200 | no | - |',
      '## Implementation plan',
      'Add auth revocation in src/auth/revoke.ts.',
      '## Review record',
    ].join('\n');
    expect(inspectPlanPriorArt(misplacedPlan, deepPlan).status).toBe('missing');

    // Red-team #1: ## Prior art inside ## Implementation plan does NOT self-escalate DX or Crossfire high_risk_irreversible
    const nonDxWorkerPlan = writePlan('non-dx-with-prior-art.md', [
      '## Implementation plan',
      'Add a background queue retry counter for worker jobs in src/worker/retry.ts.',
      '## Prior art & build-vs-reuse',
      '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| stripe-sdk-library-package | spec_or_doc | verified_live | https://example.org/doc | 200 | no | - |',
      'Q3 contrary risk: skipped stripe integration due to data loss risk in external package.',
      '## Review record',
    ].join('\n'));
    const dxRes = detectDxScope(nonDxWorkerPlan);
    expect(dxRes.dxRequired).toBe(false);
    const cfNonDx = planCrossfire({ planText: fs.readFileSync(nonDxWorkerPlan, 'utf8'), goalText: 'retry counter', mode: 'auto', outsideEnabled: false, offline: true });
    expect(cfNonDx.size_risk).not.toBe('high_risk_irreversible');

    // Red-team #5: Deep plan claiming verified_live in a natural table missing Kind triggers UNPARSEABLE_VERIFICATION_TABLE
    const naturalQ2 = [
      '## Implementation plan',
      'Add auth revocation in src/auth/revoke.ts.',
      '## Prior art & build-vs-reuse',
      '| Candidate | Disposition | License | Claim Status | Notes |',
      '|---|---|---|---|---|',
      '| upstream-auth | reuse | MIT | verified_live | checked |',
      '## Review record',
    ].join('\n');
    expect(inspectPlanPriorArt(naturalQ2, deepPlan).issues.map(i => i.code)).toContain('UNPARSEABLE_VERIFICATION_TABLE');

    // Specialist #7: 50,000-space line in parseGfmTables completes in <50ms (no ReDoS)
    const redosPlan = '## Implementation plan\n## Prior art & build-vs-reuse\n| a | b |\n' + ' '.repeat(50_000) + 'x\n## Review record\n';
    const t0 = performance.now();
    inspectPlanPriorArt(redosPlan, deepPlan);
    expect(performance.now() - t0).toBeLessThan(200);

    // Specialist #7 + Red-team #6: strict flags reject unknown flags before creating --out; --open-fork --failed does not flip failed=1
    const unusedOut = path.join(TMP, 'never-created-dir');
    expect(runAutoplan(['prior-art', 'init', '--out', unusedOut, '--plan', nonDxWorkerPlan, '--kind', 'bogus']).status).toBe(2);
    expect(fs.existsSync(unusedOut)).toBe(false);
    const flagDir = path.join(TMP, 'flag-collision');
    expect(runAutoplan(['prior-art', 'init', '--out', flagDir, '--plan', nonDxWorkerPlan]).status).toBe(0);
    const forkFlagRes = runAutoplan(['prior-art', 'record', '--out', flagDir, '--kind', 'search', '--ok', '--open-fork', '--failed']);
    expect(forkFlagRes.status, forkFlagRes.stderr).toBe(0);
    expect(forkFlagRes.stdout).toContain('failed=0');
  });

  test('13. File-count union (extractFileCount), HTTP 504 auto-fail, persistent openFork -> buildGate d<n>, finalized run.json guard, and classify branches', () => {
    // Red-team #3: >5 plan paths + 1 modified git file stays >= 8 files (never downgraded to skip)
    const eightFilesPlan = 'Update files: a/f1.ts a/f2.ts a/f3.ts a/f4.ts a/f5.ts a/f6.ts a/f7.ts a/f8.ts.';
    const cf8 = planCrossfire({ planText: eightFilesPlan, goalText: 'update', changedFiles: ['PLAN.md'], mode: 'auto', outsideEnabled: false, offline: true });
    const pa8 = classifyPriorArtNeed({
      scope: { ui: false, dx: false, ui_matches: 0, dx_matches: 0, developer_tool: false, agent_primary: false, docs_only: false, sources: { ui: 'detected', dx: 'detected' } },
      crossfire: cf8,
      planText: eightFilesPlan,
      filesCount: 1,
    });
    expect(pa8.tier).toBe('standard');
    expect(pa8.reason).toBe('multi_file_feature');

    // Red-team #7: negation awareness + remaining classifyPriorArtNeed branches + MISSING_LIVE_PR_FIELDS
    const negatedMechanical = 'Mechanical rename of helper across a/b.ts; not a public API redesign and no third-party library or new feature.';
    const cfNeg = planCrossfire({ planText: negatedMechanical, goalText: 'rename', mode: 'auto', outsideEnabled: false, offline: true });
    expect(classifyPriorArtNeed({
      scope: { ui: false, dx: false, ui_matches: 0, dx_matches: 0, developer_tool: false, agent_primary: false, docs_only: false, sources: { ui: 'detected', dx: 'detected' } },
      crossfire: cfNeg,
      planText: negatedMechanical,
    }).tier).toBe('skip');
    expect(classifyPriorArtNeed({
      scope: { ui: false, dx: false, ui_matches: 0, dx_matches: 0, developer_tool: false, agent_primary: false, docs_only: true, sources: { ui: 'detected', dx: 'detected' } },
      crossfire: cfNeg,
      planText: 'Update docs/guide.md',
    }).reason).toBe('docs_only');
    expect(validateVerificationRecords([{ candidate: 'pr-1', claimStatus: 'verified_live', sourceKind: 'pr_or_issue', fetchedUrl: 'https://api.github.com/repos/o/r/pulls/1', httpOk: true }]).issues.map(i => i.code)).toContain('MISSING_LIVE_PR_FIELDS');

    // Red-team #4: HTTP 504 without --failed counts as failed & excluded from cited_sources; --ok --http-status 504 exits 2;
    // non-terminal openFork on call 1 persists to call_ceiling and buildGate emits deterministic d<n> item
    const fkPlan = writePlan('fork-gate-plan.md', '## Implementation plan\nAdd a new webhook exporter in src/hook.ts.\n## Review record\n');
    const fkOut = path.join(TMP, 'fork-gate-run');
    expect(runAutoplan(['prior-art', 'init', '--out', fkOut, '--plan', fkPlan]).status).toBe(0);
    expect(runAutoplan(['prior-art', 'record', '--out', fkOut, '--kind', 'verification', '--ok', '--http-status', '504']).status).toBe(2);
    const fail504 = runAutoplan(['prior-art', 'record', '--out', fkOut, '--kind', 'verification', '--http-status', '504', '--source-id', 'down-url', '--open-fork', 'd9: webhook signing format']);
    expect(fail504.status, fail504.stderr).toBe(0);
    expect(fail504.stdout).toContain('failed=1');
    expect(fail504.stdout).toContain('sources=0/6');
    for (let i = 0; i < 8; i++) expect(runAutoplan(['prior-art', 'record', '--out', fkOut, '--kind', 'verification', '--ok']).status).toBe(0);
    const hit10 = runAutoplan(['prior-art', 'record', '--out', fkOut, '--kind', 'verification', '--ok']);
    expect(hit10.status).toBe(3);
    expect(hit10.stdout).toContain('escalate_forks=d9: webhook signing format');

    // Init run + verify buildGate emits d<n> for state.prior_art_runtime.gate_forks_d
    expect(runAutoplan(['next', '--full', '--out', fkOut, '--plan', fkPlan, '--no-ui', '--no-dx', '--no-outside']).status).toBe(0);
    const fkState = JSON.parse(fs.readFileSync(path.join(fkOut, 'run.json'), 'utf8'));
    const gate = buildGate(fkState, 1);
    const forkItem = gate.items.find(i => i.title.includes('d9: webhook signing format'));
    expect(forkItem?.id).toMatch(/^d\d+$/);

    // Red-team #6: syncRunState refuses finalized run.json AND refuses prior-art check --out with unrelated --plan
    const otherPlan = writePlan('unrelated.md', '## Implementation plan\nAdd feature X.\n## Review record\n');
    const mismatchCheck = runAutoplan(['prior-art', 'check', '--out', fkOut, '--plan', otherPlan]);
    expect(mismatchCheck.status).toBe(3);
    fkState.status = 'complete';
    fs.writeFileSync(path.join(fkOut, 'run.json'), JSON.stringify(fkState, null, 2));
    const finalizedCheck = runAutoplan(['prior-art', 'check', '--out', fkOut, '--plan', fkPlan]);
    expect(finalizedCheck.status).toBe(3);
    expect(finalizedCheck.stderr).toContain('PHASE_NOT_AWAITING');

    // Specialist #9 + Red-team #7: escalation-only revise (cannot downgrade deep->standard) and no leaked crossfire_escalated journal on refusal
    const deepSubPlan = writePlan('deep-sub-ok.md', [
      '## Implementation plan',
      'Design a new storage engine for event streams in src/storage/engine.ts.',
      '## Prior art & build-vs-reuse',
      '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| wal-spec | spec_or_doc | verified_live | https://example.org/wal | 200 | no | - |',
      '## Review record',
    ].join('\n'));
    const revSubOut = path.join(TMP, 'deep-no-downgrade');
    expect(runAutoplan(['next', '--full', '--out', revSubOut, '--plan', deepSubPlan, '--no-ui', '--no-dx', '--no-outside']).status).toBe(0);
    const rewordedBad = writePlan('deep-sub-reworded-bad.md', [
      '## Implementation plan',
      'Design a new storage layer for event streams in src/storage/engine.ts.',
      '## Prior art & build-vs-reuse',
      '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| bad | search_snippet | verified_live | - | - | no | - |',
      '## Review record',
    ].join('\n'));
    const refusedDowngrade = runAutoplan(['revise', '--out', revSubOut, '--plan', rewordedBad]);
    expect(refusedDowngrade.status).toBe(3);
    expect(refusedDowngrade.stderr).toContain('PRIOR_ART_CHECK_FAILED');
  });

  test('14. Step 11 cross-family regressions: prior-art H2 boundary safety, finalized-run atomicity, fork carry-forward, initRun ENOENT, GFM links/Q4/KV/unparseable, symlinks, schema & CLI flags', () => {
    const deepPlan = { required: true, tier: 'deep' as const, ceremony: 'full' as const, reason: 'high_risk_irreversible', ceilings: PRIOR_ART_CEILINGS.deep, novelty_signals: [], mechanical_skip: false, ui_independent: true as const };

    // 1. Reproduced [P1]: ## Prior art inside ## Implementation plan must NEVER hide later ### implementation steps
    const destructiveWithPriorArt = [
      '## Implementation plan',
      '## Prior art & build-vs-reuse',
      'Nothing reusable.',
      '### Step 2: Drop legacy auth_tokens table (irreversible)',
      'Runs DROP TABLE auth_tokens as an irreversible schema migration.',
      '## Review record',
    ].join('\n');
    const cfDrop = planCrossfire({ planText: destructiveWithPriorArt, outsideEnabled: true, offline: false });
    expect(cfDrop.size_risk).toBe('high_risk_irreversible');
    expect(cfDrop.planned_seats).toBe(3);
    expect(cfDrop.risk_signals.some(s => s.includes('drop_or_truncate'))).toBe(true);

    // UI/DX scope after ## Prior art
    const uiDxAfterPriorArt = writePlan('ui-dx-after-prior-art.md', [
      '## Implementation plan',
      '## Prior art & build-vs-reuse',
      'Nothing reusable.',
      '### Step 2: Add CLI command flag and REST API endpoint',
      'Build a React checkout modal button with responsive layout.',
      '## Review record',
    ].join('\n'));
    const snapScope = detectDxScope(uiDxAfterPriorArt);
    expect(snapScope.dxRequired).toBe(true);
    expect(snapScope.uiRequired).toBe(true);

    // Emphasis + hyphenated heading + multiple prior-art subsections cannot bypass extraction; docs-only stays docs_only
    const multiPriorArt = [
      '## Implementation plan',
      'Add auth revocation in src/auth/revoke.ts.',
      '### Prior art summary',
      'Short intro.',
      '## **Prior-art & build-vs-reuse**',
      '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| lead | search_snippet | verified_live | - | - | no | - |',
      '## Review record',
    ].join('\n');
    expect(inspectPlanPriorArt(multiPriorArt, deepPlan).issues.map(i => i.code)).toContain('SNIPPET_NOT_VERIFIED_LIVE');

    const docsOnlyWithPriorArt = writePlan('docs-only-prior-art.md', [
      '## Implementation plan',
      'Clarify onboarding prose in docs/guide.md without changing code.',
      '### Prior art & build-vs-reuse',
      'Checked brief/baseline and license.spdx_id over HTTP/1.1.',
      '## Review record',
    ].join('\n'));
    expect(detectScope(docsOnlyWithPriorArt, ROOT, {}).docs_only).toBe(true);

    // 2. Finalized / gate_pending runs refuse prior-art init|record|pass BEFORE touching prior-art.json, and init checks --plan
    const atomPlan = writePlan('atomic-finalized.md', '## Implementation plan\nAdd a webhook queue in src/queue.ts.\n## Review record\n');
    const atomOther = writePlan('atomic-other.md', '## Implementation plan\nAdd another feature in src/other.ts.\n## Review record\n');
    const atomOut = path.join(TMP, 'atomic-finalized-run');
    expect(runAutoplan(['prior-art', 'init', '--out', atomOut, '--plan', atomPlan]).status).toBe(0);
    expect(runAutoplan(['prior-art', 'record', '--out', atomOut, '--kind', 'search', '--ok']).status).toBe(0);
    expect(runAutoplan(['next', '--full', '--out', atomOut, '--plan', atomPlan, '--no-ui', '--no-dx', '--no-outside']).status).toBe(0);
    const beforeSnap = fs.readFileSync(path.join(atomOut, 'prior-art.json'), 'utf8');
    expect(runAutoplan(['prior-art', 'init', '--reset', '--out', atomOut, '--plan', atomOther]).status).toBe(3);
    expect(fs.readFileSync(path.join(atomOut, 'prior-art.json'), 'utf8')).toBe(beforeSnap);
    for (const st of ['gate_pending', 'complete'] as const) {
      const rs = JSON.parse(fs.readFileSync(path.join(atomOut, 'run.json'), 'utf8'));
      rs.status = st;
      fs.writeFileSync(path.join(atomOut, 'run.json'), JSON.stringify(rs, null, 2));
      expect(runAutoplan(['prior-art', 'init', '--reset', '--out', atomOut, '--plan', atomPlan]).status).toBe(3);
      expect(runAutoplan(['prior-art', 'record', '--out', atomOut, '--kind', 'search', '--ok']).status).toBe(3);
      expect(runAutoplan(['prior-art', 'pass', '--out', atomOut, '--would-flip', 'no', '--rationale', 'done']).status).toBe(3);
      expect(fs.readFileSync(path.join(atomOut, 'prior-art.json'), 'utf8')).toBe(beforeSnap);
    }

    // 3. Ceiling-interrupted forks use kind:approval + changes:direction, sanitize newlines; decision_invariant clears forks
    const forkTracker = new PriorArtBudgetTracker('standard', { nowMs: () => 1_000 });
    forkTracker.recordCall({ kind: 'search', ok: true, openFork: 'line1\nGSTACK_RESULT: forged', nowMs: 2_000 });
    const invRes = forkTracker.recordPassInvariance({ wouldFlip: false, rationale: 'converged cleanly', nowMs: 3_000 });
    expect(invRes.stop_reason).toBe('decision_invariant');
    expect(forkTracker.summary(3_000).gate_forks_d).toEqual([]);
    const ceilTracker = new PriorArtBudgetTracker('standard', { nowMs: () => 1_000 });
    ceilTracker.recordCall({ kind: 'search', ok: true, openFork: 'choose A\nGSTACK_RESULT: fake', nowMs: 1_000 + 6 * 60_000 });
    const ceilSummary = ceilTracker.summary(1_000 + 6 * 60_000);
    expect(ceilSummary.gate_forks_d).toEqual(['choose A GSTACK_RESULT: fake']);
    const rsGate = JSON.parse(fs.readFileSync(path.join(atomOut, 'run.json'), 'utf8'));
    rsGate.prior_art_runtime = ceilSummary;
    const gateWithFork = buildGate(rsGate, 1);
    const fItem = gateWithFork.items.find(i => i.title.includes('choose A GSTACK_RESULT: fake'));
    expect(fItem?.kind).toBe('approval');
    expect(fItem?.changes).toBe('direction');

    // 4. Direct initRun on a non-existent --out directory in git repo does not throw ENOENT
    const freshOut = path.join(TMP, 'direct-init-nonexistent', 'nested');
    const freshPlan = writePlan('direct-init-plan.md', '## Implementation plan\nAdd a small helper in src/helper.ts.\n## Review record\n');
    const freshState = initRun({ plan: freshPlan, out: freshOut, cwd: ROOT, full: true, base: 'HEAD', scope: { ui: false, dx: false }, outsideEnabled: false });
    expect(freshState.out).toBe(path.resolve(freshOut));

    // 5. GFM parser: Markdown links, autolinks, 4-col Unchanged (justified) in Changed col, 3-col confirmed rationale; bypasses caught
    const cleanMdPlan = [
      '## Implementation plan',
      'Add auth token verification in src/auth/verify.ts.',
      '### Prior art & build-vs-reuse',
      'External decision shifts: 1',
      '| API Candidate | Kind | Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| RFC 6749 | spec_or_doc | verified_live | [RFC 6749](https://datatracker.ietf.org/doc/html/rfc6749) | 200 | no | - |',
      '| RFC 7636 | spec_or_doc | verified_live | <https://datatracker.ietf.org/doc/html/rfc7636> | 200 | no | - |',
      '| merged-pr | pr_or_issue | verified_live | https://api.github.com/repos/o/r/pulls/7 | 200 | yes | state="closed" merged="true" draft="false" closed_at="2026-01-01" |',
      '',
      '| Decision | Changed | Origin | Evidence |',
      '|---|---|---|---|',
      '| Use PKCE | Unchanged (justified): already in brief | brief/baseline | RFC 7636 |',
      '| Adopt RFC 6749 | yes | external primary source | RFC 6749 |',
      '',
      '| What changed | Origin | Rationale |',
      '|---|---|---|',
      '| Keep backoff | engineering judgment | Confirmed via GitHub spec; kept existing retry backoff |',
      '## Review record',
    ].join('\n');
    const cleanMdRes = inspectPlanPriorArt(cleanMdPlan, deepPlan);
    expect(cleanMdRes.status).toBe('ok');
    expect(cleanMdRes.verification_records).toBe(3);
    expect(cleanMdRes.external_shift_count).toBe(1);

    const dashChangedPlan = [
      '## Implementation plan',
      '### Prior art & build-vs-reuse',
      'External decision shifts: 0',
      '| Decision | Changed | Origin | Note |',
      '|---|---|---|---|',
      '| Idle note | - | external primary source | Unchanged (justified): no shift |',
      '## Review record',
    ].join('\n');
    expect(inspectPlanPriorArt(dashChangedPlan, deepPlan).status).toBe('ok');

    const bypassPlan = [
      '## Implementation plan',
      'Add auth token verification in src/auth/verify.ts.',
      '### Prior art & build-vs-reuse',
      '| Candidate | Kind | Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| closed-pr | pr_or_issue | verified_live | https://api.github.com/repos/o/r/pulls/8 | 200 | yes (primary spec) | state="closed" merged="false" draft="false" |',
      '| bad-pr | pr_or_issue | verified_live | https://api.github.com/repos/o/r/pulls/9 | 200 | no | state="open" merged="true" |',
      '| bad-lic | repo_license | verified_live | https://api.github.com/repos/o/r | 200 | no | default_branch=null license.spdx_id=null |',
      '',
      '| Library | Disposition | Verification | Notes |',
      '|---|---|---|---|',
      '| upstream | reuse | verified live | ok |',
      '## Review record',
    ].join('\n');
    const bypassCodes = inspectPlanPriorArt(bypassPlan, deepPlan).issues.map(i => i.code);
    expect(bypassCodes).toContain('UNMERGED_PROPOSAL_CITED_AS_SPEC');
    expect(bypassCodes).toContain('MISSING_CLOSED_AT');
    expect(bypassCodes).toContain('MISSING_LIVE_PR_FIELDS');
    expect(bypassCodes).toContain('MISSING_DEFAULT_BRANCH');
    expect(bypassCodes).toContain('MISSING_SPDX_ID');
    expect(bypassCodes).toContain('UNPARSEABLE_VERIFICATION_TABLE');

    // 6. Symlink path matching, invalid --base refusal, malformed snapshot ARTIFACT_SCHEMA, pre-pass wall clock, CLI flags & external_dependency precision
    const symPlan = path.join(TMP, 'symlink-plan.md');
    fs.symlinkSync(freshPlan, symPlan);
    const symCheck = runAutoplan(['prior-art', 'check', '--out', freshOut, '--plan', symPlan]);
    expect(symCheck.status, symCheck.stderr).toBe(0);
    expect(runAutoplan(['prior-art', 'check', '--plan', freshPlan, '--base', 'nonexistent-ref-xyz-12345']).status).toBe(3);

    const corruptDir = path.join(TMP, 'corrupt-elements');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'prior-art.json'), JSON.stringify({
      schema_version: 1, tier: 'standard', ceilings: PRIOR_ART_CEILINGS.standard,
      started_at_ms: 1, last_at_ms: 1, passes: 0,
      calls: { search: 0, verification: 0, substantive: 0, failed: 0, total: 0 },
      cited_sources: [1], terminated: false, invariance_log: [], open_forks: [],
    }));
    const badSnap = runAutoplan(['prior-art', 'status', '--out', corruptDir]);
    expect(badSnap.status).toBe(3);
    expect(badSnap.stderr).toContain('ARTIFACT_SCHEMA');

    const wallPass = new PriorArtBudgetTracker('standard', { nowMs: () => 1_000 });
    const wallPassRes = wallPass.recordPassInvariance({ wouldFlip: false, rationale: 'late', nowMs: 1_000 + 6 * 60_000 });
    expect(wallPassRes.stop_reason).toBe('wall_clock_ceiling');

    const flagOut = path.join(TMP, 'flag-hygiene');
    expect(runAutoplan(['prior-art', 'init', '--out', flagOut, '--plan', atomPlan]).status).toBe(0);
    const forkJson = runAutoplan(['prior-art', 'record', '--out', flagOut, '--kind', 'search', '--ok', '--open-fork', '--json']);
    expect(forkJson.status).toBe(0);
    expect(forkJson.stdout).toContain('PRIOR_ART_BUDGET:');
    expect(runAutoplan(['prior-art', 'record', '--out', flagOut, '--kind', 'verification', '--http-status', '']).status).toBe(2);
    expect(runAutoplan(['prior-art', 'record', '--out', flagOut, '--kind', 'verification', '--elapsed-ms', ''], { GSTACK_PRIOR_ART_TEST_CLOCK: '1' }).status).toBe(2);

    const trivialPlan = 'Update the error message string in lib/foo.ts and its spec in test/foo.test.ts so the package name is shown.';
    const cfTriv = planCrossfire({ planText: trivialPlan, outsideEnabled: false, offline: true });
    const paTriv = classifyPriorArtNeed({
      scope: { ui: false, dx: false, ui_matches: 0, dx_matches: 0, developer_tool: false, agent_primary: false, docs_only: false, sources: { ui: 'detected', dx: 'detected' } },
      crossfire: cfTriv,
      planText: trivialPlan,
    });
    expect(paTriv.tier).toBe('skip');

    // 7. Round 5 + Opus 5.5 r2 regressions: #### child heading stays inside ## Prior art, H2 ## Prior art does not truncate detectDocsOnly,
    //    bare ### Verification is not stripped from risk checks, search_ceiling surfaces open forks, and Unchanged=no counts as changed
    const h4InsidePriorArt = [
      '## Implementation plan',
      'Add auth revocation in src/auth/revoke.ts.',
      '## Prior art & build-vs-reuse',
      '### Q1 Local reuse',
      '#### Notes on existing library',
      '### Live verification',
      '| Candidate | Kind | Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| bad-lead | search_snippet | verified_live | - | - | no | - |',
      '## Review record',
    ].join('\n');
    expect(inspectPlanPriorArt(h4InsidePriorArt, deepPlan).issues.map(i => i.code)).toContain('SNIPPET_NOT_VERIFIED_LIVE');

    const h2DocsCodePlan = writePlan('h2-docs-then-code.md', [
      '## Implementation plan',
      'Clarify onboarding prose in docs/guide.md.',
      '## Prior art & build-vs-reuse',
      'Nothing reusable.',
      '### Step 2: Rewrite token revocation',
      'Edit src/auth/revoke.ts and lib/session.ts.',
      '## Review record',
    ].join('\n'));
    expect(detectScope(h2DocsCodePlan, ROOT, {}).docs_only).toBe(false);

    const h3VerifDestructive = [
      '## Implementation plan',
      'Small tweak in lib/a.ts.',
      '## Prior art & build-vs-reuse',
      'Nothing reusable.',
      '### Verification',
      'Run DROP TABLE auth_tokens on prod after irreversible schema migration.',
      '## Review record',
    ].join('\n');
    expect(planCrossfire({ planText: h3VerifDestructive, outsideEnabled: true, offline: false }).size_risk).toBe('high_risk_irreversible');

    const scTracker = new PriorArtBudgetTracker('standard', { nowMs: () => 1_000 });
    scTracker.recordCall({ kind: 'search', ok: true, openFork: 'd7: search cap fork', nowMs: 2_000 });
    scTracker.recordCall({ kind: 'search', ok: true, nowMs: 3_000 });
    scTracker.recordCall({ kind: 'search', ok: true, nowMs: 4_000 });
    const sc4 = scTracker.recordCall({ kind: 'search', ok: true, nowMs: 5_000 });
    expect(sc4.allowed).toBe(false);
    expect(sc4.stop_reason).toBe('search_ceiling');
    expect(scTracker.summary(5_000).gate_forks_d).toEqual(['d7: search cap fork']);

    const unchangedNoPlan = [
      '## Implementation plan',
      '### Prior art & build-vs-reuse',
      'External decision shifts: 1',
      '| Decision | Origin | Unchanged | Evidence |',
      '|---|---|---|---|',
      '| Switch to lib X | external primary source | no | RFC 1 |',
      '## Review record',
    ].join('\n');
    expect(inspectPlanPriorArt(unchangedNoPlan, deepPlan).status).toBe('ok');

    // 8. Step 11 r4 regressions: --base HEAD on clean tree exits 0, ## Review record schema does not truncate detectDocsOnly, canRun post-invariance does not record/escalate forks
    expect(runAutoplan(['prior-art', 'check', '--plan', freshPlan, '--base', 'HEAD']).status).toBe(0);
    const revRecSchemaPlan = writePlan('review-record-schema.md', [
      '## Implementation plan',
      'Update docs/guide.md.',
      '## Review record schema',
      'Edit lib/review-schema.ts.',
      '## Review record',
    ].join('\n'));
    expect(detectScope(revRecSchemaPlan, ROOT, {}).docs_only).toBe(false);
    const lateCallAfterInv = forkTracker.recordCall({ kind: 'search', ok: true, openFork: 'late fork after invariance', nowMs: 4_000 });
    expect(lateCallAfterInv.allowed).toBe(false);
    expect(lateCallAfterInv.escalate_open_forks_to_gate).toBe(false);
    expect(forkTracker.toSnapshot(4_000).open_forks).toEqual([]);
  });

  const makeDraftEscalationFixtures = () => {
    const emptyGitConfig = path.join(TMP, 'rt2-empty-gitconfig');
    if (!fs.existsSync(emptyGitConfig)) fs.writeFileSync(emptyGitConfig, '');
    const gitIsoEnv = { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync(
        'git',
        ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args],
        { cwd, encoding: 'utf8', timeout: 30_000, env: gitIsoEnv },
      );
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    const initStandaloneRepo = (name: string): string => {
      const repoDir = path.join(TMP, name, 'repo');
      fs.mkdirSync(path.join(repoDir, 'lib'), { recursive: true });
      git(repoDir, 'init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(repoDir, 'lib', 'worker.ts'), 'export const retry = () => 1;\n');
      git(repoDir, 'add', '.');
      git(repoDir, 'commit', '-q', '-m', 'seed');
      git(repoDir, 'checkout', '-q', '-b', 'feature');
      return repoDir;
    };
    const writeHighRiskDraft = (repoDir: string): string => {
      const mig = path.join(repoDir, 'src', 'db', 'migrate.sql');
      fs.mkdirSync(path.dirname(mig), { recursive: true });
      fs.writeFileSync(mig, 'DROP TABLE auth_tokens;\n');
      return mig;
    };
    const disclosures = ['## Alternatives', 'Poll.', '## Trade-offs', 'One more worker.', "## What can't be undone", 'Nothing: a revert removes the worker.', "## What's still uncertain", 'The best batch size.'];
    const listSnapshotDirs = (dir: string): string[] =>
      fs.existsSync(dir) ? fs.readdirSync(dir).filter(e => /^autoplan-(ceo|eng)-/.test(e)).sort() : [];
    const badPlan = [
      '## Implementation plan',
      'Introduce a new exporter worker that batches spans with retry backoff in lib/worker.ts and lib/backoff.ts.',
      '## Prior art & build-vs-reuse',
      '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| snippet-lead | search_snippet | verified_live | - | - | no | - |',
      ...disclosures,
      '## Review record',
    ].join('\n');
    const goodPlan = [
      '## Implementation plan',
      'Introduce a new exporter worker that batches spans with retry backoff in lib/worker.ts and lib/backoff.ts.',
      '## Prior art & build-vs-reuse',
      '| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |',
      '|---|---|---|---|---|---|---|',
      '| backoff-spec | spec_or_doc | verified_live | https://example.org/backoff-spec | 200 | no | - |',
      ...disclosures,
      '## Review record',
    ].join('\n');
    return { initStandaloneRepo, writeHighRiskDraft, listSnapshotDirs, badPlan, goodPlan };
  };

  test('15a. A fresh default run refuses a false claim when the draft makes the plan high risk, leaves no folder, journal entry or state, and the same command works once fixed', () => {
    const { initStandaloneRepo, writeHighRiskDraft, listSnapshotDirs, badPlan, goodPlan } = makeDraftEscalationFixtures();
    const repoA = initStandaloneRepo('rt2-fresh');
    writeHighRiskDraft(repoA);
    const planA = writePlan('rt2-fresh-plan.md', badPlan);
    const freshOut = path.join(TMP, 'rt2-fresh', 'out');
    const freshCmd = ['next', '--kind', 'feature', '--out', freshOut, '--plan', planA, '--base', 'main', '--no-ui', '--no-dx', '--no-outside'];

    const freshFail = runAutoplan(freshCmd, {}, repoA);
    expect(freshFail.status).toBe(3);
    expect(listSnapshotDirs(freshOut)).toEqual([]);
    expect(fs.existsSync(path.join(freshOut, 'attempts.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(freshOut, 'run.json'))).toBe(false);
    expect(freshFail.stderr).toContain('PRIOR_ART_CHECK_FAILED');
    expect(freshFail.stderr).not.toContain('PLAN_SECTIONS_INVALID');

    fs.writeFileSync(planA, goodPlan);
    const freshRetry = runAutoplan(freshCmd, {}, repoA);
    expect(freshRetry.status, freshRetry.stderr).toBe(0);
    const freshState = JSON.parse(fs.readFileSync(path.join(freshOut, 'run.json'), 'utf8'));
    expect(freshState.prior_art.tier).toBe('deep');
    expect(freshState.prior_art.reason).toBe('high_risk_irreversible');
    expect([freshState.status, freshState.phase_order, freshState.crossfire]).toEqual(['gate_pending', [], undefined]);
  }, 30_000);

  test('15b. An existing run refuses a high-risk edit with a false claim, on revise and when a reviewer phase opens, changes nothing, and the same command works once fixed', () => {
    const { initStandaloneRepo, listSnapshotDirs, badPlan, goodPlan } = makeDraftEscalationFixtures();
    const risky = (text: string) => text.replace('## Prior art', 'Drop the auth_tokens table in src/db/migrations/042_auth.sql.\n## Prior art');
    const repoB = initStandaloneRepo('rt2-openphase');
    const planB = writePlan('rt2-openphase-plan.md', badPlan);
    const openOut = path.join(TMP, 'rt2-openphase', 'out');
    const initState = initRun({ plan: planB, out: openOut, cwd: repoB, full: true, scope: { ui: false, dx: false }, outsideEnabled: false });
    expect(initState.prior_art?.tier).toBe('standard');
    expect(initState.phases.eng?.snapshot).toBeUndefined();
    const contents = (out = openOut) => [fs.readdirSync(out).sort(), ...['run.json', 'attempts.jsonl'].map(f => fs.readFileSync(path.join(out, f), 'utf8'))];
    const before = contents();

    fs.writeFileSync(planB, risky(badPlan));
    const badRevise = runAutoplan(['revise', '--out', openOut, '--plan', planB], {}, repoB);
    expect(badRevise.status).toBe(3);
    expect(badRevise.stderr).toContain('PRIOR_ART_CHECK_FAILED');
    expect(contents()).toEqual(before);

    fs.writeFileSync(planB, risky(goodPlan));
    const goodRevise = runAutoplan(['revise', '--out', openOut, '--plan', planB], {}, repoB);
    expect(goodRevise.status, goodRevise.stderr).toBe(0);
    const opened = runAutoplan(['next', '--out', openOut], {}, repoB);
    expect(opened.status, opened.stderr).toBe(0);
    const after = JSON.parse(fs.readFileSync(path.join(openOut, 'run.json'), 'utf8'));
    expect(after.prior_art.tier).toBe('deep');
    expect(after.crossfire.size_risk).toBe('high_risk_irreversible');
    expect(after.phases.ceo?.snapshot).toBeTruthy();

    // The check at phase open is the last one before a reviewer reads the plan, so it holds on its own.
    const lateOut = path.join(TMP, 'rt2-openphase', 'late');
    initRun({ plan: planB, out: lateOut, cwd: repoB, full: true, scope: { ui: false, dx: false }, outsideEnabled: false });
    const active = path.join(lateOut, 'plan-active.md');
    const sound = fs.readFileSync(active, 'utf8');
    const lateBefore = contents(lateOut);
    fs.writeFileSync(active, sound.replace('| 200 | no |', '| 404 | no |'));
    const openFail = runAutoplan(['next', '--out', lateOut], {}, repoB);
    expect(openFail.status).toBe(3);
    expect(openFail.stderr).toContain('PRIOR_ART_CHECK_FAILED');
    expect(listSnapshotDirs(lateOut)).toEqual([]);
    expect(contents(lateOut)).toEqual(lateBefore);
    fs.writeFileSync(active, sound);
    const openRetry = runAutoplan(['next', '--out', lateOut], {}, repoB);
    expect(openRetry.status, openRetry.stderr).toBe(0);
  }, 30_000);
});
