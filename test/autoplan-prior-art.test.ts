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
  validateAttributionTable,
  validateVerificationRecords,
  type AttributionRow,
  type VerificationRecord,
} from '../lib/autoplan-prior-art';

const ROOT = path.resolve(import.meta.dir, '..');
const AUTOPLAN_BIN = path.join(ROOT, 'bin', 'gstack-autoplan');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-prior-art-'));

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function runAutoplan(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync('bun', [...bunIsolationArgs(), AUTOPLAN_BIN, ...args], {
    cwd: ROOT,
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

    const clsText = runAutoplan(['classify', '--plan', planFile]);
    expect(clsText.status, clsText.stderr).toBe(0);
    expect(clsText.stdout).toContain('CROSSFIRE_PLAN:');
    expect(clsText.stdout).toContain(
      'PRIOR_ART: required=yes tier=deep sources<=12 calls<=20 searches<=5 wall_min<=10 ceremony=full reason=high_risk_irreversible',
    );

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
    expect(fixNext.stdout).toContain('AUTOPLAN: not needed (bug fix; R65)');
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

  test('6. Generated autoplan/SKILL.md stays <= 7,998 B excl. preamble (<= 0 B net growth) and lazy intake holds Phase 0.25', () => {
    const skill = fs.readFileSync(path.join(ROOT, 'autoplan', 'SKILL.md'), 'utf8');
    const start = skill.indexOf('## Shared preamble (load first)');
    const endSentinel = 'Treat an unterminated block as ending at end-of-output.';
    const endIdx = skill.indexOf(endSentinel, start);
    let end = endIdx + endSentinel.length;
    while (end < skill.length && (skill[end] === '\n' || skill[end] === '\r')) end++;
    const exclBytes = Buffer.byteLength(skill) - Buffer.byteLength(skill.slice(start, end));
    expect(exclBytes).toBeLessThanOrEqual(7_998);

    const intake = fs.readFileSync(path.join(ROOT, 'autoplan', 'sections', 'intake-and-preflight.md'), 'utf8');
    expect(intake).toContain('## Phase 0.25: Prior-Art & Reuse Grounding');
    expect(intake).toContain(
      'Invariance check: would another pass flip a disposition, license constraint or architectural fork? <yes/no>, because <1 line>.',
    );
    expect(intake).toContain('Ceilings are caps, never targets');
    expect(intake).toContain('unmerged_proposal');
    expect(intake).toContain('Unchanged (justified)');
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

    // 3 searches succeed; 4th search refused by search ceiling
    for (let i = 1; i <= 3; i++) {
      const r = runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'search', '--ok', '--elapsed-ms', String(i * 5_000)]);
      expect(r.status, r.stderr).toBe(0);
    }
    const blockedSearch = runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'search', '--ok', '--elapsed-ms', '20000']);
    expect(blockedSearch.status).toBe(3);
    expect(blockedSearch.stdout).toContain('PRIOR_ART_STOP: reason=search_ceiling');

    // 4 failed/retried 404/504 fetches + 2 substantive sources = 9 total calls
    for (let i = 0; i < 4; i++) {
      const code = i % 2 === 0 ? '404' : '504';
      const r = runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'verification', '--failed', '--http-status', code, '--elapsed-ms', String(25_000 + i * 5_000)]);
      expect(r.status, r.stderr).toBe(0);
    }
    expect(runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'substantive', '--ok', '--source-id', 'otel-spec', '--decision-changing', '--elapsed-ms', '50000']).status).toBe(0);
    expect(runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'substantive', '--ok', '--source-id', 'retry-rfc', '--elapsed-ms', '55000']).status).toBe(0);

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
    ]);
    expect(hitCap.status).toBe(3);
    expect(hitCap.stdout).toContain('PRIOR_ART_BUDGET: status=terminated(call_ceiling) tier=standard calls=10/10 failed=5');
    expect(hitCap.stdout).toContain('PRIOR_ART_STOP: reason=call_ceiling escalate_forks=d1: adopt upstream OTLP serializer vs retain thin local serializer');

    // 11th call is mechanically refused too
    const afterCap = runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'substantive', '--ok', '--source-id', 'extra', '--elapsed-ms', '65000']);
    expect(afterCap.status).toBe(3);
    expect(afterCap.stdout).toContain('PRIOR_ART_STOP: reason=call_ceiling');

    // Running real `gstack-autoplan next` on the same outDir loads persisted prior-art.json,
    // mirrors prior_art_runtime into run.json, prints PRIOR_ART_BUDGET, and injects the open fork into the prompt
    const nextRes = runAutoplan(['next', '--out', outDir, '--plan', planFile, '--no-ui', '--no-dx', '--no-outside', '--scaffold']);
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
    ]);
    expect(wallHit.status).toBe(3);
    expect(wallHit.stdout).toContain('PRIOR_ART_STOP: reason=wall_clock_ceiling escalate_forks=d2: retry queue persistence backend');

    // Early invariance stop via real CLI exits 0 and halts research cleanly well below ceiling
    const invDir = path.join(TMP, 'cli-inv-run');
    expect(runAutoplan(['prior-art', 'init', '--out', invDir, '--plan', planFile]).status).toBe(0);
    expect(runAutoplan(['prior-art', 'record', '--out', invDir, '--kind', 'search', '--ok', '--elapsed-ms', '5000']).status).toBe(0);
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
    ]);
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
    const nextBad = runAutoplan(['next', '--out', badOut, '--plan', badDeepPlan, '--no-ui', '--no-dx', '--no-outside', '--scaffold']);
    expect(nextBad.status).toBe(3);
    expect(nextBad.stderr).toContain('PLAN_SECTIONS_INVALID');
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
    const nextGood = runAutoplan(['next', '--out', goodOut, '--plan', goodDeepPlan, '--no-ui', '--no-dx', '--no-outside', '--scaffold']);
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
    expect(t.summary().gate_forks_d).toEqual(['d9: late fork']);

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

    // Invalid --elapsed-ms and --http-status return EXIT.usage (2)
    expect(runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'search', '--elapsed-ms', 'abc']).status).toBe(2);
    expect(runAutoplan(['prior-art', 'record', '--out', outDir, '--kind', 'search', '--http-status', '-1']).status).toBe(2);
    expect(runAutoplan(['prior-art', 'pass', '--out', outDir, '--would-flip', 'yes', '--rationale', 'check', '--elapsed-ms', 'NaN']).status).toBe(2);

    // 3 passes with --would-flip yes hit standard pass_ceiling (<=3) and exit 3 on 3rd; 4th also exits 3
    expect(runAutoplan(['prior-art', 'pass', '--out', outDir, '--would-flip', 'yes', '--rationale', 'pass 1', '--elapsed-ms', '1000']).status).toBe(0);
    expect(runAutoplan(['prior-art', 'pass', '--out', outDir, '--would-flip', 'yes', '--rationale', 'pass 2', '--elapsed-ms', '2000']).status).toBe(0);
    const hit3 = runAutoplan(['prior-art', 'pass', '--out', outDir, '--would-flip', 'yes', '--rationale', 'pass 3', '--open-fork', 'd4: schema version', '--elapsed-ms', '3000']);
    expect(hit3.status).toBe(3);
    expect(hit3.stdout).toContain('PRIOR_ART_STOP: reason=pass_ceiling');
    expect(runAutoplan(['prior-art', 'pass', '--out', outDir, '--would-flip', 'yes', '--rationale', 'pass 4', '--elapsed-ms', '4000']).status).toBe(3);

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
    expect(runAutoplan(['next', '--out', outRev, '--plan', threeColPlan, '--no-ui', '--no-dx', '--no-outside', '--scaffold']).status).toBe(0);
    // Replace active_plan with invalid table and clear phase snapshot to simulate phase reopen after revise
    const statePath = path.join(outRev, 'run.json');
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    fs.writeFileSync(st.active_plan, fs.readFileSync(backtickPlan, 'utf8') + '\n\n## Review record\n');
    delete st.phases[st.phase_order[0]].snapshot;
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
    const revNext = runAutoplan(['next', '--out', outRev]);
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
    expect(runAutoplan(['next', '--out', outDirectRev, '--plan', httpTextPlan, '--no-ui', '--no-dx', '--no-outside', '--scaffold']).status).toBe(0);
    const badRevisedFile = writePlan('bad-revised-with-record.md', fs.readFileSync(backtickPlan, 'utf8') + '\n\n## Review record\n');
    const directRev = runAutoplan(['revise', '--out', outDirectRev, '--plan', badRevisedFile]);
    expect(directRev.status).toBe(3);
    expect(directRev.stderr).toContain('PLAN_SECTIONS_INVALID');
    expect(directRev.stdout).toContain('PRIOR_ART_VIOLATION: code=FAILED_FETCH_CLAIMED_VERIFIED');
  });
});
