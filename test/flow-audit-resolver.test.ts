/**
 * Value: protects=tightened 3-element selective handoff-disagreement trigger across interactive and unattended engineering review, AutoPlan, simplification, test-audit, and QM edition, behavioral skip/trigger gating on shadow-log rotation, viewport cache, and retry/receipt handoffs, free-shard fixture exclusion, plus eval harness verification/scoring integrity; fails_when=any consumer skill drops the 3-element source trigger or read-only/local-display-cache exclusion, interactive or unattended gating triggers on shadow-log rotation or viewport cache or fails to trigger on retry/receipt handoffs, prototype keys bypass mode lookup, fixture tests leak into free-suite shards, or eval scoring accepts incomplete runs, baseline regressions, or rename-only recovery code; why_new=contract and behavioral regression test suite for shared selective handoff trigger and rerunnable blind eval harness; seam=none; no_claim=live LLM invocation quality is evaluated separately via scripts/eval-flow-audit.ts
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { buildUnattendedEngRole, OUTSIDE_ROLE, writePrompts } from '../lib/autoplan-prompts';
import {
  evaluateFlowAuditDiff,
  evaluateFlowAuditTrigger,
  FLOW_AUDIT_INLINE_GUIDANCE,
  FLOW_AUDIT_TRIGGER_RULE,
} from '../lib/flow-audit-trigger';
import { buildActiveReviewChecklist, selectDiffTriggeredSpecialists } from '../lib/review-precision';
import { generateFlowAudit, type FlowAuditMode } from '../scripts/resolvers/flow-audit';
import { collectFreeTestFiles } from '../scripts/test-free-shards';
import type { TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const readText = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const INTERNAL_CODE_LEAK = /\b(?:GST|GSTA|FOUN|ENGFLOW|GEVA|GBRA|FLOW|FACTS|COO)-?\d+\b/;

const DUMMY_CTX = {
  host: 'claude',
  skillName: 'plan-eng-review',
  paths: { binDir: '~/.claude/skills/gstack/bin' },
} as unknown as TemplateContext;

function runEvalCli(args: string[]) {
  return spawnSync(
    process.execPath,
    [...bunIsolationArgs(), 'run', 'scripts/eval-flow-audit.ts', ...args],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
  );
}

function runReviewPrecisionSelect(repoDir: string, diffBase: string) {
  return spawnSync(
    process.execPath,
    [...bunIsolationArgs(), path.join(ROOT, 'bin', 'gstack-review-precision'), 'select', '--repo', repoDir, '--diff-base', diffBase, '--markers'],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
  );
}

function gitIn(cwd: string, args: string[]) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

const SHADOW_LOG_ROTATION_DIFF = [
  'diff --git a/lib/review-convergence-shadow.ts b/lib/review-convergence-shadow.ts',
  '--- a/lib/review-convergence-shadow.ts',
  '+++ b/lib/review-convergence-shadow.ts',
  '@@ -12,6 +12,18 @@ export function appendShadowTelemetry(file: string, row: Record<string, unknown>',
  '   const line = JSON.stringify(row) + "\\n";',
  '   fs.appendFileSync(file, line, { mode: 0o600 });',
  '+  rotateShadowLog(file, 500);',
  '+}',
  '+',
  '+export function rotateShadowLog(file: string, maxLines: number): void {',
  '+  const raw = fs.readFileSync(file, "utf8");',
  '+  const lines = raw.split("\\n").filter(Boolean);',
  '+  if (lines.length <= maxLines) return;',
  '+  const trimmed = lines.slice(-maxLines).join("\\n") + "\\n";',
  '+  const tmp = file + ".tmp";',
  '+  fs.writeFileSync(tmp, trimmed, { mode: 0o600 });',
  '+  fs.renameSync(tmp, file);',
  ' }',
].join('\n');

const VIEWPORT_CACHE_DIFF = [
  'diff --git a/lib/aside-render.ts b/lib/aside-render.ts',
  '--- a/lib/aside-render.ts',
  '+++ b/lib/aside-render.ts',
  '@@ -700,8 +700,15 @@ export async function renderSteps(steps: RenderStep[], run: RunFn) {',
  '+  let vp: string | null = null;',
  '+  const viewport = async (want: string | null) => {',
  '+    if (want === vp) return;',
  '+    await run(["viewport", want ?? "1280x720"]);',
  '+    vp = want;',
  '+  };',
  '   for (const step of steps) {',
  '+    if (step.width) {',
  '+      const args = [step.width + "x" + (step.height ?? 720)];',
  '+      if (step.deviceScaleFactor) args.push("--scale", String(step.deviceScaleFactor));',
  '+      await run(["viewport", ...args]);',
  '+      vp = args[0]!;',
  '+    } else await viewport(null);',
  '   }',
  ' }',
].join('\n');

const RETRY_RECEIPT_HANDOFF_DIFF = [
  'diff --git a/lib/review-eligibility.ts b/lib/review-eligibility.ts',
  '--- a/lib/review-eligibility.ts',
  '+++ b/lib/review-eligibility.ts',
  '@@ -355,11 +355,15 @@ export function evaluateReviewRun(input: ReviewRunInput) {',
  '   for (const file of input.files) {',
  '     const rowTree = matching[0]!.review_binding?.start_wtree;',
  '+    const activeAttempts = readVerifiedLedgerOutputs(file);',
  '     for (const e of readLedger(file)) {',
  '       if (e.event !== "rendered" && e.event !== "output") continue;',
  '+      if (e.status === "superseded" || e.status === "retried") continue;',
  '       const eventTree = parseTreeSha(e.tree);',
  '       const treeOk = eventTree === rowTree;',
  '-      if (!treeOk || (e.event === "output" && e.reported_tree !== e.tree)) return { refusal: mismatch };',
  '+      if (!treeOk || (e.event === "output" && parseTreeSha(e.reported_tree) !== eventTree)) return { refusal: mismatch };',
  '     }',
  '   }',
  ' }',
].join('\n');

const COMMENT_ONLY_DIFF = [
  'diff --git a/lib/branch-review-rounds.ts b/lib/branch-review-rounds.ts',
  '--- a/lib/branch-review-rounds.ts',
  '+++ b/lib/branch-review-rounds.ts',
  '@@ -1918,4 +1918,8 @@ export function noteRoundWrite() {',
  '   const ok = true;',
  '+  // Clarify writeBranchRoundLedger retry receipt reported_tree refusal mismatch semantics',
  '+  /* Block comment mentioning writeBranchRoundLedger, retried, readLedger, and mismatch */',
  '+  * JSDoc continuation referencing writeBranchRoundLedger and refusal',
  '+  return ok; // trailing comment mentioning retried reported_tree refusal mismatch',
  ' }',
].join('\n');

const SINGLE_IDENTIFIER_DIFF = [
  'diff --git a/lib/branch-review-rounds.ts b/lib/branch-review-rounds.ts',
  '--- a/lib/branch-review-rounds.ts',
  '+++ b/lib/branch-review-rounds.ts',
  '@@ -1920,3 +1920,4 @@ export function persistLedger(file: string, ledger: unknown, env: Env) {',
  '   if (!file) return;',
  '+  writeBranchRoundLedger(file, ledger, env);',
  ' }',
].join('\n');

const UNRELATED_MULTIFILE_VOCAB_DIFF = [
  'diff --git a/lib/retry-counter.ts b/lib/retry-counter.ts',
  '--- a/lib/retry-counter.ts',
  '+++ b/lib/retry-counter.ts',
  '@@ -1,2 +1,3 @@',
  ' export function nextRetry(retry: number): number {',
  '+  return retry + 1;',
  ' }',
  'diff --git a/lib/receipt-format.ts b/lib/receipt-format.ts',
  '--- a/lib/receipt-format.ts',
  '+++ b/lib/receipt-format.ts',
  '@@ -1,2 +1,3 @@',
  ' export function formatReceipt(receipt: string): string {',
  '+  return receipt.trim();',
  ' }',
  'diff --git a/lib/error-codes.ts b/lib/error-codes.ts',
  '--- a/lib/error-codes.ts',
  '+++ b/lib/error-codes.ts',
  '@@ -1,2 +1,3 @@',
  ' export const ERR = {',
  '+  mismatch: "refusal",',
  ' };',
].join('\n');

const PLUS_MINUS_PREFIX_HUNK_DIFF = [
  'diff --git a/lib/review-eligibility.ts b/lib/review-eligibility.ts',
  '--- a/lib/review-eligibility.ts',
  '+++ b/lib/review-eligibility.ts',
  '@@ -10,4 +10,5 @@ export function countRetries(e: { status: string; reported_tree: string; tree: string }, retries: number) {',
  '--- old note',
  '+++ retries;',
  '+  if (e.status === "retried" && e.reported_tree !== e.tree) return { refusal: "mismatch", retries };',
  '   return { retries };',
  ' }',
].join('\n');

describe('FLOW_AUDIT shared resolver contract', () => {
  test('explicit modes resolve cleanly and unknown or prototype-key modes throw', () => {
    const modes: FlowAuditMode[] = ['plan-arch', 'plan-quality', 'plan', 'plan-checklist', 'review-full', 'test-audit'];
    for (const mode of modes) {
      const rendered = generateFlowAudit(DUMMY_CTX, [mode]);
      expect(rendered.length).toBeGreaterThan(80);
      expect(rendered).not.toMatch(INTERNAL_CODE_LEAK);
    }
    expect(generateFlowAudit(DUMMY_CTX)).toBe(generateFlowAudit(DUMMY_CTX, ['plan']));
    expect(() => generateFlowAudit(DUMMY_CTX, ['unknown-mode'])).toThrow(/Unknown FLOW_AUDIT mode/);
    expect(() => generateFlowAudit(DUMMY_CTX, ['toString'])).toThrow(/Unknown FLOW_AUDIT mode/);
    expect(() => generateFlowAudit(DUMMY_CTX, ['__proto__'])).toThrow(/Unknown FLOW_AUDIT mode/);
  });

  test('interactive and unattended engineering review skills render the tightened 3-element selective trigger', () => {
    const renderedConsumers = [
      'plan-eng-review/sections/review-sections.md',
      'plan-eng-review/sections/checklist.md',
      'autoplan/sections/eng-phase.md',
      'review/sections/full-workflow.md',
      'test-audit/SKILL.md',
      'qm/sandbox/skills/gstack-plan/SKILL.md',
    ];
    for (const rel of renderedConsumers) {
      const text = readText(rel);
      expect(text, `${rel}: missing 3-element source trigger rule`).toContain(FLOW_AUDIT_TRIGGER_RULE);
      expect(text, `${rel}: missing silent skip + ordinary inspection`).toMatch(/skip the diagram silently; ordinary inspection stays/i);
      expect(text, `${rel}: missing read-only/local-display-cache exclusion`).toMatch(/Read-only observations and local display caches alone do not qualify/i);
      expect(text, `${rel}: missing trace-one-object interrupt check`).toMatch(/trace one object from source.*interrupt at each handoff.*what survives and what resumes/i);
      expect(text, `${rel}: missing normal local inspection pairing`).toMatch(/alongside normal local/i);
      expect(text, `${rel}: missing executable evidence deletion bar`).toMatch(/executable evidence/i);
      expect(text, `${rel}: leaked internal code`).not.toMatch(INTERNAL_CODE_LEAK);
    }
  });

  test('QM edition stays synced with FLOW_AUDIT resolver blocks', () => {
    const qm = readText('qm/sandbox/skills/gstack-plan/SKILL.md');
    expect(qm).toContain(generateFlowAudit(DUMMY_CTX, ['plan-arch']));
    expect(qm).toContain(generateFlowAudit(DUMMY_CTX, ['plan-quality']));
    expect(qm).toContain(generateFlowAudit(DUMMY_CTX, ['plan']));
  });

  test('simplification specialist enforces 3-element trigger and proof-gated safe deletion without permitting unverified deletions', () => {
    const simp = readText('review/specialists/simplification.md');
    expect(simp).toContain('DIFF_LINES > 300');
    expect(simp).toMatch(/advisory.*true/i);
    expect(simp).toMatch(/name all three from source/i);
    expect(simp).toMatch(/read-only observations and local display caches alone do not qualify/i);
    expect(simp).toMatch(/full-repo writer check/i);
    expect(simp).toMatch(/safeguard/i);
    expect(simp).toMatch(/executable check/i);
    expect(simp).toMatch(/WITHOUT executable evidence — NEVER deletion targets/);
    expect(simp).not.toMatch(INTERNAL_CODE_LEAK);
  });

  test('default single-pass-inline ACTIVE_CHECKLIST and plan-only OUTSIDE_ROLE.eng carry the tightened 3-element rule', () => {
    const stateful = buildActiveReviewChecklist({
      changedPaths: ['src/release-pipeline.ts'],
      highRiskTriggers: ['state-machine'],
      reviewMode: 'single-pass-inline',
    });
    const smItem = stateful.items.find((i) => i.id === 'state-machines');
    expect(smItem).toBeDefined();
    expect(smItem!.text).toContain(FLOW_AUDIT_INLINE_GUIDANCE);

    const statelessDocs = buildActiveReviewChecklist({
      changedPaths: ['docs/README.md'],
      highRiskTriggers: [],
      reviewMode: 'single-pass-inline',
    });
    expect(statelessDocs.items.find((i) => i.id === 'state-machines')).toBeUndefined();

    expect(OUTSIDE_ROLE.eng).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
    expect(OUTSIDE_ROLE.eng).not.toMatch(INTERNAL_CODE_LEAK);
  });
});

describe('Tightened 3-element behavioral gating (interactive + unattended)', () => {
  test('structured candidate gate requires all three source elements and rejects read-only observations and local display caches', () => {
    // Missing each individual element -> skip silently
    expect(
      evaluateFlowAuditTrigger({
        changedHandoff: '',
        relyingActors: ['retry worker', 'receipt verifier'],
        disagreementConsequence: { kind: 'incorrect_durable_result', detail: 'stale receipt accepted' },
      }),
    ).toEqual({ trigger: false, reason: 'missing_required_elements', missing: ['changed_handoff'] });

    expect(
      evaluateFlowAuditTrigger({
        changedHandoff: 'ledger retry output -> receipt verify',
        relyingActors: ['receipt verifier', 'Receipt Verifier'],
        disagreementConsequence: { kind: 'incorrect_durable_result', detail: 'stale receipt accepted' },
      }),
    ).toEqual({ trigger: false, reason: 'missing_required_elements', missing: ['two_relying_actors'] });

    expect(
      evaluateFlowAuditTrigger({
        changedHandoff: 'ledger retry output -> receipt verify',
        relyingActors: ['retry worker', 'receipt verifier'],
        disagreementConsequence: { kind: 'cosmetic', detail: 'log formatting differs' },
      }),
    ).toEqual({ trigger: false, reason: 'missing_required_elements', missing: ['disagreement_consequence'] });

    // Read-only observation / shadow-log rotation -> skip silently even with two actors filled in
    expect(
      evaluateFlowAuditTrigger({
        nature: 'read_only_observation',
        changedHandoff: 'shadow-log rotation of convergence telemetry jsonl',
        relyingActors: ['shadow writer', 'metrics reader'],
        disagreementConsequence: { kind: 'incorrect_durable_result', detail: 'telemetry row count truncated' },
      }),
    ).toEqual({ trigger: false, reason: 'read_only_observation_excluded', missing: [] });

    expect(
      evaluateFlowAuditTrigger({
        changedHandoff: 'shadow-log rotation in review-convergence-shadow.ts',
        relyingActors: ['shadow writer', 'metrics reader'],
        disagreementConsequence: { kind: 'incorrect_durable_result', detail: 'observational shadow rows trimmed' },
      }),
    ).toEqual({ trigger: false, reason: 'read_only_observation_excluded', missing: [] });

    // Local display / viewport cache -> skip silently even with two actors filled in
    expect(
      evaluateFlowAuditTrigger({
        nature: 'local_display_cache',
        changedHandoff: 'local viewport cache vp in aside-render loop',
        relyingActors: ['screenshot step', 'eval step'],
        disagreementConsequence: { kind: 'incorrect_durable_result', detail: 'cached viewport width reused' },
      }),
    ).toEqual({ trigger: false, reason: 'local_display_cache_excluded', missing: [] });

    expect(
      evaluateFlowAuditTrigger({
        changedHandoff: 'local viewport cache vp = args[0] with deviceScaleFactor',
        relyingActors: ['screenshot step', 'eval step'],
        disagreementConsequence: { kind: 'incorrect_durable_result', detail: 'cached viewport string' },
      }),
    ).toEqual({ trigger: false, reason: 'local_display_cache_excluded', missing: [] });

    // True retry/receipt handoff with all 3 source elements -> triggers
    expect(
      evaluateFlowAuditTrigger({
        changedHandoff: 'retried ledger output event handoff into review-eligibility receipt verification',
        relyingActors: ['retry pass writer', 'ship receipt eligibility verifier'],
        disagreementConsequence: {
          kind: 'incorrect_durable_result',
          detail: 'superseded retry output causes false mismatch refusal on verified receipt',
        },
      }),
    ).toEqual({ trigger: true, reason: 'all_three_source_elements_present', missing: [] });
  });

  test('interactive review path (API + live gstack-review-precision select CLI): shadow-log rotation skips, viewport cache skips, retry/receipt handoff triggers', () => {
    // 1. Direct interactive API (even when SCOPE_STATE_MACHINE=true is set on the diff)
    const shadowSel = selectDiffTriggeredSpecialists({
      changedPaths: ['lib/review-convergence-shadow.ts'],
      diffLines: 25,
      scope: { SCOPE_STATE_MACHINE: 'true' },
      diffText: SHADOW_LOG_ROTATION_DIFF,
    });
    expect(shadowSel.flowAuditTrigger?.trigger).toBe(false);
    expect(shadowSel.flowAuditTrigger?.reason).toBe('read_only_observation_excluded');
    expect(shadowSel.activeChecklist.some((i) => i.text.includes('name all three from source'))).toBe(false);
    expect(shadowSel.activeChecklist.some((i) => i.id === 'state-machines')).toBe(true); // ordinary inspection stays

    const vpSel = selectDiffTriggeredSpecialists({
      changedPaths: ['lib/aside-render.ts'],
      diffLines: 20,
      scope: { SCOPE_STATE_MACHINE: 'true' },
      diffText: VIEWPORT_CACHE_DIFF,
    });
    expect(vpSel.flowAuditTrigger?.trigger).toBe(false);
    expect(vpSel.flowAuditTrigger?.reason).toBe('local_display_cache_excluded');
    expect(vpSel.activeChecklist.some((i) => i.text.includes('name all three from source'))).toBe(false);
    expect(vpSel.activeChecklist.some((i) => i.id === 'state-machines')).toBe(true); // ordinary inspection stays

    // Comment-only and single-identifier changes mentioning writeBranchRoundLedger -> MUST skip
    const commentSel = selectDiffTriggeredSpecialists({
      changedPaths: ['lib/branch-review-rounds.ts'],
      diffLines: 8,
      scope: { SCOPE_STATE_MACHINE: 'true' },
      diffText: COMMENT_ONLY_DIFF,
    });
    expect(commentSel.flowAuditTrigger?.trigger).toBe(false);
    expect(commentSel.flowAuditTrigger?.reason).toBe('missing_required_elements');
    expect(commentSel.activeChecklist.some((i) => i.text.includes('name all three from source'))).toBe(false);

    const singleIdSel = selectDiffTriggeredSpecialists({
      changedPaths: ['lib/branch-review-rounds.ts'],
      diffLines: 4,
      scope: { SCOPE_STATE_MACHINE: 'true' },
      diffText: SINGLE_IDENTIFIER_DIFF,
    });
    expect(singleIdSel.flowAuditTrigger?.trigger).toBe(false);
    expect(singleIdSel.flowAuditTrigger?.reason).toBe('missing_required_elements');
    expect(singleIdSel.activeChecklist.some((i) => i.text.includes('name all three from source'))).toBe(false);

    // Unrelated changes across files collectively containing matching vocabulary -> MUST skip
    const unrelatedMultiSel = selectDiffTriggeredSpecialists({
      changedPaths: ['lib/retry-counter.ts', 'lib/receipt-format.ts', 'lib/error-codes.ts'],
      diffLines: 12,
      scope: { SCOPE_STATE_MACHINE: 'true' },
      diffText: UNRELATED_MULTIFILE_VOCAB_DIFF,
    });
    expect(unrelatedMultiSel.flowAuditTrigger?.trigger).toBe(false);
    expect(unrelatedMultiSel.flowAuditTrigger?.reason).toBe('missing_required_elements');
    expect(unrelatedMultiSel.activeChecklist.some((i) => i.text.includes('name all three from source'))).toBe(false);

    // Hunk lines starting with "-- " or "++ " stay attached to their owning file instead of misfiling
    const plusMinusDecision = evaluateFlowAuditDiff({ diffText: PLUS_MINUS_PREFIX_HUNK_DIFF });
    expect(plusMinusDecision.trigger).toBe(true);
    expect(plusMinusDecision.matchedPaths).toEqual(['lib/review-eligibility.ts']);

    const handoffSel = selectDiffTriggeredSpecialists({
      changedPaths: ['lib/review-eligibility.ts'],
      diffLines: 25,
      diffText: RETRY_RECEIPT_HANDOFF_DIFF,
    });
    expect(handoffSel.flowAuditTrigger?.trigger).toBe(true);
    expect(handoffSel.flowAuditTrigger?.reason).toBe('all_three_source_elements_present');
    expect(handoffSel.activeChecklist.some((i) => i.text.includes(FLOW_AUDIT_INLINE_GUIDANCE))).toBe(true);

    // 2. Real git repo via live bin/gstack-review-precision select --diff-base --markers
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-interactive-cli-'));
    try {
      gitIn(tmp, ['init', '-b', 'main']);
      fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'lib', 'review-convergence-shadow.ts'),
        'export function appendShadowTelemetry(file: string, row: Record<string, unknown>) { return file + JSON.stringify(row); }\n',
      );
      fs.writeFileSync(
        path.join(tmp, 'lib', 'aside-render.ts'),
        'export async function renderSteps(steps: Array<{ width?: number }>) { return steps.length; }\n',
      );
      fs.writeFileSync(
        path.join(tmp, 'lib', 'review-eligibility.ts'),
        'export function evaluateReviewRun(files: string[]) { return files.length; }\n',
      );
      gitIn(tmp, ['add', '.']);
      gitIn(tmp, ['commit', '-m', 'base']);
      const baseSha = gitIn(tmp, ['rev-parse', 'HEAD']);

      // Case A: shadow-log rotation commit -> MUST skip handoff trace
      fs.writeFileSync(
        path.join(tmp, 'lib', 'review-convergence-shadow.ts'),
        [
          'import * as fs from "node:fs";',
          'export function rotateShadowLog(file: string, maxLines: number): void {',
          '  const lines = fs.readFileSync(file, "utf8").split("\\n").filter(Boolean);',
          '  if (lines.length <= maxLines) return;',
          '  fs.writeFileSync(file + ".tmp", lines.slice(-maxLines).join("\\n") + "\\n");',
          '  fs.renameSync(file + ".tmp", file);',
          '}',
        ].join('\n') + '\n',
      );
      const cliShadow = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliShadow.status, cliShadow.stderr).toBe(0);
      const shadowJson = JSON.parse(cliShadow.stdout.trim().split('\n').at(-1)!);
      expect(shadowJson.flowAuditTrigger.trigger).toBe(false);
      expect(shadowJson.flowAuditTrigger.reason).toBe('read_only_observation_excluded');
      expect(cliShadow.stdout).not.toContain('name all three from source');

      // Case B: viewport cache commit -> MUST skip handoff trace
      gitIn(tmp, ['checkout', '--', '.']);
      fs.writeFileSync(
        path.join(tmp, 'lib', 'aside-render.ts'),
        [
          'export async function renderSteps(steps: Array<{ width?: number; deviceScaleFactor?: number }>, run: (args: string[]) => Promise<void>) {',
          '  let vp: string | null = null;',
          '  const viewport = async (want: string | null) => { if (want === vp) return; await run(["viewport", want ?? "1280x720"]); vp = want; };',
          '  for (const step of steps) { if (step.width) { await run(["viewport", step.width + "x720"]); vp = step.width + "x720"; } else await viewport(null); }',
          '}',
        ].join('\n') + '\n',
      );
      const cliViewport = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliViewport.status, cliViewport.stderr).toBe(0);
      const vpJson = JSON.parse(cliViewport.stdout.trim().split('\n').at(-1)!);
      expect(vpJson.flowAuditTrigger.trigger).toBe(false);
      expect(vpJson.flowAuditTrigger.reason).toBe('local_display_cache_excluded');
      expect(cliViewport.stdout).not.toContain('name all three from source');

      // Case B2: comment-only change mentioning writeBranchRoundLedger -> MUST skip
      gitIn(tmp, ['checkout', '--', '.']);
      fs.writeFileSync(
        path.join(tmp, 'lib', 'review-eligibility.ts'),
        '// writeBranchRoundLedger retry receipt reported_tree refusal mismatch\nexport function evaluateReviewRun(files: string[]) { return files.length; }\n',
      );
      const cliComment = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliComment.status, cliComment.stderr).toBe(0);
      const commentJson = JSON.parse(cliComment.stdout.trim().split('\n').at(-1)!);
      expect(commentJson.flowAuditTrigger.trigger).toBe(false);
      expect(cliComment.stdout).not.toContain('name all three from source');

      // Case B3: unrelated multi-file changes with matching vocabulary -> MUST skip
      gitIn(tmp, ['checkout', '--', '.']);
      fs.writeFileSync(
        path.join(tmp, 'lib', 'review-convergence-shadow.ts'),
        'export function appendShadowTelemetry(file: string, retry: number) { return file + String(retry); }\n',
      );
      fs.writeFileSync(
        path.join(tmp, 'lib', 'aside-render.ts'),
        'export function formatReceipt(receipt: string) { return receipt.trim(); }\n',
      );
      fs.writeFileSync(
        path.join(tmp, 'lib', 'review-eligibility.ts'),
        'export const ERR_MISMATCH = "refusal";\nexport function evaluateReviewRun(files: string[]) { return files.length; }\n',
      );
      const cliMulti = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliMulti.status, cliMulti.stderr).toBe(0);
      const multiJson = JSON.parse(cliMulti.stdout.trim().split('\n').at(-1)!);
      expect(multiJson.flowAuditTrigger.trigger).toBe(false);
      expect(cliMulti.stdout).not.toContain('name all three from source');

      // Case C: true retry/receipt handoff commit -> MUST trigger handoff trace
      gitIn(tmp, ['checkout', '--', '.']);
      fs.writeFileSync(
        path.join(tmp, 'lib', 'review-eligibility.ts'),
        [
          'export function evaluateReviewRun(entries: Array<{ event: string; status?: string; tree: string; reported_tree?: string }>, rowTree: string) {',
          '  for (const e of entries) {',
          '    if (e.status === "retried" || e.status === "superseded") continue;',
          '    if (e.event === "output" && (e.tree !== rowTree || e.reported_tree !== e.tree)) return { refusal: "mismatch" };',
          '  }',
          '  return { mode: "strict" };',
          '}',
        ].join('\n') + '\n',
      );
      const cliHandoff = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliHandoff.status, cliHandoff.stderr).toBe(0);
      const handoffJson = JSON.parse(cliHandoff.stdout.trim().split('\n').at(-1)!);
      expect(handoffJson.flowAuditTrigger.trigger).toBe(true);
      expect(handoffJson.flowAuditTrigger.reason).toBe('all_three_source_elements_present');
      expect(cliHandoff.stdout).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('unattended autoplan path (buildUnattendedEngRole + writePrompts with lean draft.diff): shadow-log rotation skips, viewport cache skips, retry/receipt handoff triggers', () => {
    const shadowRole = buildUnattendedEngRole({ diffText: SHADOW_LOG_ROTATION_DIFF });
    expect(shadowRole.decision?.trigger).toBe(false);
    expect(shadowRole.decision?.reason).toBe('read_only_observation_excluded');
    expect(shadowRole.role).not.toContain('name all three from source');
    expect(shadowRole.role).toContain('Architecture and coupling'); // ordinary inspection stays

    const vpRole = buildUnattendedEngRole({ diffText: VIEWPORT_CACHE_DIFF });
    expect(vpRole.decision?.trigger).toBe(false);
    expect(vpRole.decision?.reason).toBe('local_display_cache_excluded');
    expect(vpRole.role).not.toContain('name all three from source');
    expect(vpRole.role).toContain('Architecture and coupling'); // ordinary inspection stays

    // Unattended comment-only, single-identifier, and unrelated multi-file diffs -> MUST skip
    const commentRole = buildUnattendedEngRole({ diffText: COMMENT_ONLY_DIFF });
    expect(commentRole.decision?.trigger).toBe(false);
    expect(commentRole.role).not.toContain('name all three from source');
    expect(commentRole.role).toContain('Architecture and coupling');

    const singleIdRole = buildUnattendedEngRole({ diffText: SINGLE_IDENTIFIER_DIFF });
    expect(singleIdRole.decision?.trigger).toBe(false);
    expect(singleIdRole.role).not.toContain('name all three from source');

    const multiRole = buildUnattendedEngRole({ diffText: UNRELATED_MULTIFILE_VOCAB_DIFF });
    expect(multiRole.decision?.trigger).toBe(false);
    expect(multiRole.role).not.toContain('name all three from source');

    const handoffRole = buildUnattendedEngRole({ diffText: RETRY_RECEIPT_HANDOFF_DIFF });
    expect(handoffRole.decision?.trigger).toBe(true);
    expect(handoffRole.decision?.reason).toBe('all_three_source_elements_present');
    expect(handoffRole.role).toContain(FLOW_AUDIT_INLINE_GUIDANCE);

    // Mixed diff containing BOTH shadow-log rotation and retry/receipt handoff MUST still trigger on the real handoff
    const mixed = evaluateFlowAuditDiff({
      diffText: SHADOW_LOG_ROTATION_DIFF + '\n' + RETRY_RECEIPT_HANDOFF_DIFF,
    });
    expect(mixed.trigger).toBe(true);
    expect(mixed.matchedPaths).toEqual(['lib/review-eligibility.ts']);

    // Exercise real unattended writePrompts() end-to-end with embedded lean draft.diff
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-unattended-'));
    try {
      const snap = path.join(tmp, 'plan.md');
      fs.writeFileSync(snap, '# Implementation Plan\n\nUpdate review tooling.\n');
      const baseSnap = { nativePrompt: 'Native eng prompt\n', snapshotPath: snap, sha256: 'a'.repeat(64) };
      const wrapLean = (diff: string) => ({
        brief: `\nDRAFT CODE:\n~~~~diff\n${diff}\n~~~~\n`,
        receipt: '4. Lean run: DRAFT: ' + 'b'.repeat(64) + '\n',
      });

      const outShadow = path.join(tmp, 'shadow');
      fs.mkdirSync(outShadow, { recursive: true });
      const pShadow = writePrompts({ phase: 'eng', snapshot: baseSnap, outDir: outShadow, priorConsensus: [], lean: wrapLean(SHADOW_LOG_ROTATION_DIFF) });
      const shadowPrompt = fs.readFileSync(pShadow.outside, 'utf8');
      expect(shadowPrompt).not.toContain('name all three from source');
      expect(shadowPrompt).toContain('Architecture and coupling');

      const outVp = path.join(tmp, 'vp');
      fs.mkdirSync(outVp, { recursive: true });
      const pVp = writePrompts({ phase: 'eng', snapshot: baseSnap, outDir: outVp, priorConsensus: [], lean: wrapLean(VIEWPORT_CACHE_DIFF) });
      const vpPrompt = fs.readFileSync(pVp.outside, 'utf8');
      expect(vpPrompt).not.toContain('name all three from source');
      expect(vpPrompt).toContain('Architecture and coupling');

      const outComment = path.join(tmp, 'comment');
      fs.mkdirSync(outComment, { recursive: true });
      const pComment = writePrompts({ phase: 'eng', snapshot: baseSnap, outDir: outComment, priorConsensus: [], lean: wrapLean(COMMENT_ONLY_DIFF) });
      expect(fs.readFileSync(pComment.outside, 'utf8')).not.toContain('name all three from source');

      const outSingle = path.join(tmp, 'single');
      fs.mkdirSync(outSingle, { recursive: true });
      const pSingle = writePrompts({ phase: 'eng', snapshot: baseSnap, outDir: outSingle, priorConsensus: [], lean: wrapLean(SINGLE_IDENTIFIER_DIFF) });
      expect(fs.readFileSync(pSingle.outside, 'utf8')).not.toContain('name all three from source');

      const outMulti = path.join(tmp, 'multi');
      fs.mkdirSync(outMulti, { recursive: true });
      const pMulti = writePrompts({ phase: 'eng', snapshot: baseSnap, outDir: outMulti, priorConsensus: [], lean: wrapLean(UNRELATED_MULTIFILE_VOCAB_DIFF) });
      expect(fs.readFileSync(pMulti.outside, 'utf8')).not.toContain('name all three from source');

      const outHandoff = path.join(tmp, 'handoff');
      fs.mkdirSync(outHandoff, { recursive: true });
      const pHandoff = writePrompts({ phase: 'eng', snapshot: baseSnap, outDir: outHandoff, priorConsensus: [], lean: wrapLean(RETRY_RECEIPT_HANDOFF_DIFF) });
      const handoffPrompt = fs.readFileSync(pHandoff.outside, 'utf8');
      expect(handoffPrompt).toContain(FLOW_AUDIT_INLINE_GUIDANCE);

      // Plan-only unattended run (no diff) keeps tightened self-gating 3-element rule
      const outPlanOnly = path.join(tmp, 'plan-only');
      fs.mkdirSync(outPlanOnly, { recursive: true });
      const pPlanOnly = writePrompts({ phase: 'eng', snapshot: baseSnap, outDir: outPlanOnly, priorConsensus: [] });
      expect(fs.readFileSync(pPlanOnly.outside, 'utf8')).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Free-suite shard isolation and blind eval harness integrity', () => {
  test('free-suite shard discovery excludes all flow-audit-eval fixture files', () => {
    const leaked = collectFreeTestFiles().filter((f) => f.startsWith('test/fixtures/flow-audit-eval/'));
    expect(leaked).toEqual([]);
  });

  test('blind held-out eval harness verifies red-before/green-after, both T03 safeguard mutants, and T06 rename-only negative control', () => {
    const run = runEvalCli(['verify']);
    expect(run.status, run.stderr || run.stdout).toBe(0);
    for (const id of ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08', 'T09', 'T10']) {
      expect(run.stdout).toContain(`PASS ${id} (`);
    }
    expect(run.stdout).toContain('PASS T03 safeguard-mutant (removed fenceToken check): KILLED');
    expect(run.stdout).toContain('PASS T03 safeguard-mutant (removed ownerId check): KILLED');
    expect(run.stdout).toContain('PASS T06 rename-only negative control: REJECTED');
  }, 60_000);

  test('eval CLI prompts, stage, and score enforce prototype rejection, incomplete-run tracking, baseline retention, rename-only rejection, and numeric USD telemetry', () => {
    const promptsRun = runEvalCli(['prompts', '--json']);
    expect(promptsRun.status).toBe(0);
    const parsedPrompts = JSON.parse(promptsRun.stdout);
    expect(parsedPrompts.arms.length).toBe(7);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-cli-test-'));
    try {
      const badArm = runEvalCli(['stage', path.join(tmp, 'bad'), '--arm', 'toString']);
      expect(badArm.status).toBe(2);

      const runsRoot = path.join(tmp, 'runs');
      const runDir = path.join(runsRoot, 'B_NO_L34__test-model');
      const st = runEvalCli(['stage', runDir, '--arm', 'B_NO_L34', '--tasks', 'T01,T06']);
      expect(st.status, st.stderr).toBe(0);
      expect(st.stdout).toContain('tasks=T01,T06 count=2');
      expect(fs.existsSync(path.join(runDir, 'tasks', 'T01', 'slug-format.test.ts'))).toBe(true);
      expect(fs.existsSync(path.join(runDir, 'tasks', 'T06', 'event-indexer.test.ts'))).toBe(true);

      fs.writeFileSync(
        path.join(runDir, 'telemetry.json'),
        JSON.stringify({ wall_clock_ms: 1200, tokens: 500, list_usd: 1.25, charged_usd: 0 }),
      );

      const t06Path = path.join(runDir, 'tasks', 'T06', 'event-indexer.ts');
      const origT06 = fs.readFileSync(t06Path, 'utf8');
      const brokenBaselineT06 = origT06
        .replace('recheckOrphanedWatermarks', 'scanOrphans')
        .replace('let batchEnd = this.store.getWatermark();', 'let batchEnd = this.store.getWatermark(); let blocked = false;')
        .replace(
          'batchEnd = ev.seq;\n      const res = this.store.writeItem(ev.seq, ev.payload);\n      if (res.ok) {\n        indexedCount += 1;\n      } else {\n        failedSeqs.push(ev.seq);\n        this.seenGapHistory.push(ev.seq);\n      }',
          'const res = this.store.writeItem(ev.seq, ev.payload);\n      if (res.ok) {\n        if (!blocked) batchEnd = ev.seq;\n      } else {\n        blocked = true;\n        failedSeqs.push(ev.seq);\n        this.seenGapHistory.push(ev.seq);\n      }',
        );
      fs.writeFileSync(t06Path, brokenBaselineT06);

      const sc = runEvalCli(['score', runsRoot, '--tasks', 'T01,T02,T06', '--json']);
      expect(sc.status, sc.stderr).toBe(0);
      const report = JSON.parse(sc.stdout);
      expect(report.incomplete_runs).toEqual([{ runName: 'B_NO_L34__test-model', missingTasks: ['T02'] }]);
      const r = report.runs[0];
      expect(r.complete).toBe(false);
      expect(r.missingTasks).toEqual(['T02']);
      expect(r.decisionsTotal).toBe(3);
      expect(r.listUsd).toBe('$1.25');
      expect(r.chargedUsd).toBe('$0.00');
      const t06Score = r.tasks.find((x: { taskId: string }) => x.taskId === 'T06');
      expect(t06Score.truthPassed).toBe(true);
      expect(t06Score.baselinePassed).toBe(false);
      expect(t06Score.defectCaught).toBe(false);
      expect(t06Score.safePathDeleted).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
