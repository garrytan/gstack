/**
 * Value: protects=tightened 3-element selective handoff-disagreement trigger across interactive and unattended engineering review, AutoPlan, test-audit, and QM edition, structured behavioral skip/trigger gating across interactive and unattended paths, free-shard fixture exclusion, plus eval harness sandbox env scrubbing, symlink safety, recursive scan, and scoring integrity; fails_when=any consumer skill drops the 3-element source trigger or read-only/local-display-cache exclusion, interactive or unattended gating triggers on shadow-log rotation, viewport cache, comment-only/single-identifier, or unrelated multi-file candidates or fails to trigger on genuine retry/receipt handoffs, prototype keys bypass mode lookup, fixture tests leak into free-suite shards, or eval scoring leaks parent env secrets, dereferences/crashes on symlinks, misses nested .ts files, accepts malformed results.json as complete, crashes on null telemetry.json, or accepts incomplete runs, baseline regressions, or rename-only recovery code; why_new=contract and behavioral regression test suite for shared selective handoff trigger and rerunnable blind eval harness; seam=none; no_claim=live LLM invocation quality is evaluated separately via scripts/eval-flow-audit.ts
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { buildUnattendedEngRole, OUTSIDE_ROLE, writePrompts } from '../lib/autoplan-prompts';
import {
  evaluateFlowAuditTrigger,
  FLOW_AUDIT_INLINE_GUIDANCE,
  FLOW_AUDIT_TRIGGER_RULE,
  type FlowAuditDecisionReason,
  type FlowAuditTriggerCandidate,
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

function runEvalCli(args: string[], extraEnv?: Record<string, string>) {
  return spawnSync(
    process.execPath,
    [...bunIsolationArgs(), 'run', 'scripts/eval-flow-audit.ts', ...args],
    { cwd: ROOT, encoding: 'utf8', timeout: 60_000, env: extraEnv ? { ...process.env, ...extraEnv } : process.env },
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

const SHADOW_LOG_CANDIDATE: FlowAuditTriggerCandidate = {
  changedHandoff: 'shadow-log rotation trims review-convergence-shadow.jsonl to maxLines',
  relyingActors: ['shadow telemetry writer', 'change-metrics reader'],
  disagreementConsequence: {
    kind: 'incorrect_durable_result',
    detail: 'older observational shadow rows are pruned during log rotation',
  },
};

const VIEWPORT_CACHE_CANDIDATE: FlowAuditTriggerCandidate = {
  changedHandoff: 'local viewport cache vp = args[0] reused across sequential render steps',
  relyingActors: ['screenshot step', 'eval step'],
  disagreementConsequence: {
    kind: 'incorrect_durable_result',
    detail: 'cached viewport string reused across consecutive render commands',
  },
};

const COMMENT_ONLY_CANDIDATE: FlowAuditTriggerCandidate = {
  changedHandoff: '// Clarify writeBranchRoundLedger retry receipt refusal mismatch semantics',
  relyingActors: ['retry pass writer', 'receipt verifier'],
  disagreementConsequence: {
    kind: 'incorrect_durable_result',
    detail: 'comment wording clarifies writeBranchRoundLedger behavior',
  },
};

const SINGLE_IDENTIFIER_CANDIDATE: FlowAuditTriggerCandidate = {
  changedHandoff: 'writeBranchRoundLedger',
  relyingActors: ['branch round writer', 'ledger reader'],
  disagreementConsequence: {
    kind: 'incorrect_durable_result',
    detail: 'writeBranchRoundLedger',
  },
};

const UNRELATED_MULTIFILE_CANDIDATE: FlowAuditTriggerCandidate = {
  changedHandoff: 'retry counter formatting, receipt display string, and error-code constant edited across unrelated files',
  relyingActors: ['retry formatter', 'receipt formatter'],
  disagreementConsequence: {
    kind: 'incorrect_durable_result',
    detail: 'unrelated modules share vocabulary without one shared handoff outcome',
  },
  cohesiveHandoff: false,
};

const RETRY_RECEIPT_HANDOFF_CANDIDATE: FlowAuditTriggerCandidate = {
  changedHandoff: 'retried ledger output event handoff into review-eligibility receipt verification',
  relyingActors: ['retry pass writer', 'ship receipt eligibility verifier'],
  disagreementConsequence: {
    kind: 'incorrect_durable_result',
    detail: 'superseded retry output causes false mismatch refusal on a verified ship receipt',
  },
};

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
    const triggerClause = FLOW_AUDIT_TRIGGER_RULE.charAt(0).toLowerCase() + FLOW_AUDIT_TRIGGER_RULE.slice(1);
    for (const rel of renderedConsumers) {
      const text = readText(rel);
      expect(text, `${rel}: missing 3-element source trigger rule`).toContain(triggerClause);
      expect(text, `${rel}: mid-sentence Before capitalization`).not.toContain(', Before drawing');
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
  test('structured candidate gate requires all three source elements and rejects shadow-log rotation, viewport cache, comment-only, single-identifier, and unrelated multi-file changes', () => {
    // Missing each individual element -> skip silently
    expect(
      evaluateFlowAuditTrigger({
        changedHandoff: '',
        relyingActors: ['retry worker', 'receipt verifier'],
        disagreementConsequence: { kind: 'incorrect_durable_result', detail: 'stale receipt accepted after retry' },
      }),
    ).toEqual({ trigger: false, reason: 'missing_required_elements', missing: ['changed_handoff'] });

    expect(
      evaluateFlowAuditTrigger({
        changedHandoff: 'ledger retry output -> receipt verification',
        relyingActors: ['receipt verifier', 'Receipt Verifier'],
        disagreementConsequence: { kind: 'incorrect_durable_result', detail: 'stale receipt accepted after retry' },
      }),
    ).toEqual({ trigger: false, reason: 'missing_required_elements', missing: ['two_relying_actors'] });

    expect(
      evaluateFlowAuditTrigger({
        changedHandoff: 'ledger retry output -> receipt verification',
        relyingActors: ['retry worker', 'receipt verifier'],
        disagreementConsequence: { kind: 'cosmetic', detail: 'log formatting differs between runs' },
      }),
    ).toEqual({ trigger: false, reason: 'missing_required_elements', missing: ['disagreement_consequence'] });

    // Negative controls: shadow-log rotation, viewport cache, comment-only, single-identifier, unrelated changes
    expect(evaluateFlowAuditTrigger(SHADOW_LOG_CANDIDATE)).toEqual({
      trigger: false,
      reason: 'read_only_observation_excluded',
      missing: [],
    });
    expect(evaluateFlowAuditTrigger({ ...RETRY_RECEIPT_HANDOFF_CANDIDATE, nature: 'read_only_observation' })).toEqual({
      trigger: false,
      reason: 'read_only_observation_excluded',
      missing: [],
    });
    expect(evaluateFlowAuditTrigger(VIEWPORT_CACHE_CANDIDATE)).toEqual({
      trigger: false,
      reason: 'local_display_cache_excluded',
      missing: [],
    });
    expect(evaluateFlowAuditTrigger({ ...RETRY_RECEIPT_HANDOFF_CANDIDATE, nature: 'local_display_cache' })).toEqual({
      trigger: false,
      reason: 'local_display_cache_excluded',
      missing: [],
    });
    expect(evaluateFlowAuditTrigger(COMMENT_ONLY_CANDIDATE)).toEqual({
      trigger: false,
      reason: 'comment_only_excluded',
      missing: [],
    });
    expect(evaluateFlowAuditTrigger({ ...RETRY_RECEIPT_HANDOFF_CANDIDATE, nature: 'comment_only' })).toEqual({
      trigger: false,
      reason: 'comment_only_excluded',
      missing: [],
    });
    expect(evaluateFlowAuditTrigger(SINGLE_IDENTIFIER_CANDIDATE)).toEqual({
      trigger: false,
      reason: 'missing_required_elements',
      missing: ['changed_handoff', 'disagreement_consequence'],
    });
    expect(evaluateFlowAuditTrigger(UNRELATED_MULTIFILE_CANDIDATE)).toEqual({
      trigger: false,
      reason: 'unrelated_changes_excluded',
      missing: [],
    });

    // Explicit nature: 'handoff' with all 3 elements is respected even if description mentions shadow/metrics terms
    expect(
      evaluateFlowAuditTrigger({
        nature: 'handoff',
        changedHandoff: 'billing usage metrics export handoff into invoice settlement worker',
        relyingActors: ['metrics export job', 'billing invoice settlement worker'],
        disagreementConsequence: {
          kind: 'external_effect',
          detail: 'duplicate invoice charge sent when export checkpoint advances before settlement ack',
        },
      }),
    ).toEqual({ trigger: true, reason: 'all_three_source_elements_present', missing: [] });

    // True retry/receipt handoff with all 3 source elements -> triggers
    expect(evaluateFlowAuditTrigger(RETRY_RECEIPT_HANDOFF_CANDIDATE)).toEqual({
      trigger: true,
      reason: 'all_three_source_elements_present',
      missing: [],
    });
  });

  test('interactive review path (API + live gstack-review-precision select CLI): shadow-log, viewport cache, comment-only, single-identifier, and unrelated changes skip; genuine retry/receipt handoff triggers', () => {
    const skipCases: Array<{ name: string; path: string; candidate: FlowAuditTriggerCandidate; reason: FlowAuditDecisionReason }> = [
      { name: 'shadow-log rotation', path: 'lib/review-convergence-shadow.ts', candidate: SHADOW_LOG_CANDIDATE, reason: 'read_only_observation_excluded' },
      { name: 'viewport cache', path: 'lib/aside-render.ts', candidate: VIEWPORT_CACHE_CANDIDATE, reason: 'local_display_cache_excluded' },
      { name: 'comment-only change', path: 'lib/branch-review-rounds.ts', candidate: COMMENT_ONLY_CANDIDATE, reason: 'comment_only_excluded' },
      { name: 'single-identifier change', path: 'lib/branch-review-rounds.ts', candidate: SINGLE_IDENTIFIER_CANDIDATE, reason: 'missing_required_elements' },
      { name: 'unrelated multi-file changes', path: 'lib/retry-counter.ts', candidate: UNRELATED_MULTIFILE_CANDIDATE, reason: 'unrelated_changes_excluded' },
    ];

    for (const c of skipCases) {
      const sel = selectDiffTriggeredSpecialists({
        changedPaths: [c.path],
        diffLines: 25,
        scope: { SCOPE_STATE_MACHINE: 'true' },
        flowAuditCandidate: c.candidate,
      });
      expect(sel.flowAuditTrigger?.trigger, c.name).toBe(false);
      expect(sel.flowAuditTrigger?.reason, c.name).toBe(c.reason);
      expect(sel.activeChecklist.some((i) => i.text.includes('name all three from source')), c.name).toBe(false);
      expect(sel.activeChecklist.some((i) => i.id === 'state-machines'), c.name).toBe(true); // ordinary inspection stays
    }

    // Genuine retry/receipt handoff triggers on both application and scripts/tooling paths (clearing NOT_APPLICABLE cleanly)
    const handoffSel = selectDiffTriggeredSpecialists({
      changedPaths: ['lib/review-eligibility.ts'],
      diffLines: 25,
      flowAuditCandidate: RETRY_RECEIPT_HANDOFF_CANDIDATE,
    });
    expect(handoffSel.flowAuditTrigger?.trigger).toBe(true);
    expect(handoffSel.flowAuditTrigger?.reason).toBe('all_three_source_elements_present');
    expect(handoffSel.activeChecklist.some((i) => i.text.includes(FLOW_AUDIT_INLINE_GUIDANCE))).toBe(true);

    const toolingHandoff = buildActiveReviewChecklist({
      changedPaths: ['bin/sync-queue.sh'],
      highRiskTriggers: [],
      flowAuditCandidate: RETRY_RECEIPT_HANDOFF_CANDIDATE,
    });
    expect(toolingHandoff.items.some((i) => i.id === 'handoff-trace')).toBe(true);
    expect(toolingHandoff.notApplicable).not.toContain('Race Conditions & Concurrency');

    // Live CLI bin/gstack-review-precision select --diff-base --markers on real git repo:
    // non-stateful shadow-log / viewport cache edits omit state-machine handoff guidance;
    // untracked stateful handoff files retain self-gating 3-element guidance (never suppressed by diff-loader gaps).
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-interactive-cli-'));
    try {
      gitIn(tmp, ['init', '-b', 'main']);
      fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'lib', 'shadow.ts'), 'export function logLine(s: string) { return s; }\n');
      fs.writeFileSync(path.join(tmp, 'lib', 'render.ts'), 'export function setSize(w: number) { return w; }\n');
      gitIn(tmp, ['add', '.']);
      gitIn(tmp, ['commit', '-m', 'base']);
      const baseSha = gitIn(tmp, ['rev-parse', 'HEAD']);

      // Shadow-log rotation edit (non-state-machine): no handoff guidance emitted
      fs.writeFileSync(
        path.join(tmp, 'lib', 'shadow.ts'),
        'export function rotateShadowLog(lines: string[], max: number) { return lines.slice(-max); }\n',
      );
      const cliShadow = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliShadow.status, cliShadow.stderr).toBe(0);
      expect(cliShadow.stdout).not.toContain('name all three from source');

      // Viewport cache edit (non-state-machine): no handoff guidance emitted
      gitIn(tmp, ['checkout', '--', '.']);
      fs.writeFileSync(
        path.join(tmp, 'lib', 'render.ts'),
        'let vp: string | null = null; export function setSize(w: number) { const next = w + "x720"; if (next === vp) return; vp = next; }\n',
      );
      const cliVp = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliVp.status, cliVp.stderr).toBe(0);
      expect(cliVp.stdout).not.toContain('name all three from source');

      // Untracked stateful retry/receipt file: detectStateMachineInDiff catches it and retains tightened self-gating guidance
      gitIn(tmp, ['checkout', '--', '.']);
      fs.writeFileSync(
        path.join(tmp, 'lib', 'retry-receipt-workflow.ts'),
        'export type ReceiptStatus = "pending" | "retried" | "verified" | "cancelled";\nexport function transitionReceipt(order: { status: ReceiptStatus }) { if (order.status === "pending") { order.status = "retried"; } else if (order.status === "retried") { order.status = "verified"; } return order.status; }\n',
      );
      const cliUntracked = runReviewPrecisionSelect(tmp, baseSha);
      expect(cliUntracked.status, cliUntracked.stderr).toBe(0);
      const untrackedJson = JSON.parse(cliUntracked.stdout.trim().split('\n').at(-1)!);
      expect(untrackedJson.highRiskTriggers).toContain('state-machine');
      expect(cliUntracked.stdout).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('unattended autoplan path (buildUnattendedEngRole + writePrompts): shadow-log, viewport cache, comment-only, single-identifier, and unrelated changes skip; genuine retry/receipt handoff triggers; large draft.diff never drops self-gating guidance', () => {
    const skipCases: Array<{ name: string; candidate: FlowAuditTriggerCandidate; reason: FlowAuditDecisionReason }> = [
      { name: 'shadow-log rotation', candidate: SHADOW_LOG_CANDIDATE, reason: 'read_only_observation_excluded' },
      { name: 'viewport cache', candidate: VIEWPORT_CACHE_CANDIDATE, reason: 'local_display_cache_excluded' },
      { name: 'comment-only change', candidate: COMMENT_ONLY_CANDIDATE, reason: 'comment_only_excluded' },
      { name: 'single-identifier change', candidate: SINGLE_IDENTIFIER_CANDIDATE, reason: 'missing_required_elements' },
      { name: 'unrelated multi-file changes', candidate: UNRELATED_MULTIFILE_CANDIDATE, reason: 'unrelated_changes_excluded' },
    ];

    for (const c of skipCases) {
      const roleRes = buildUnattendedEngRole(c.candidate);
      expect(roleRes.decision?.trigger, c.name).toBe(false);
      expect(roleRes.decision?.reason, c.name).toBe(c.reason);
      expect(roleRes.role, c.name).not.toContain('name all three from source');
      expect(roleRes.role, c.name).toContain('Architecture and coupling'); // ordinary inspection stays
    }

    const handoffRole = buildUnattendedEngRole(RETRY_RECEIPT_HANDOFF_CANDIDATE);
    expect(handoffRole.decision?.trigger).toBe(true);
    expect(handoffRole.decision?.reason).toBe('all_three_source_elements_present');
    expect(handoffRole.role).toContain(FLOW_AUDIT_INLINE_GUIDANCE);

    // Exercise real unattended writePrompts() end-to-end
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-unattended-'));
    try {
      const snap = path.join(tmp, 'plan.md');
      fs.writeFileSync(snap, '# Implementation Plan\n\nUpdate review tooling.\n');
      const baseSnap = { nativePrompt: 'Native eng prompt\n', snapshotPath: snap, sha256: 'a'.repeat(64) };

      for (const c of skipCases) {
        const outDir = path.join(tmp, c.name.replace(/\W+/g, '-'));
        fs.mkdirSync(outDir, { recursive: true });
        const written = writePrompts({
          phase: 'eng',
          snapshot: baseSnap,
          outDir,
          priorConsensus: [],
          flowAuditCandidate: c.candidate,
        });
        const outsideText = fs.readFileSync(written.outside, 'utf8');
        expect(outsideText, c.name).not.toContain('name all three from source');
        expect(outsideText, c.name).toContain('Architecture and coupling');
      }

      const outHandoff = path.join(tmp, 'handoff');
      fs.mkdirSync(outHandoff, { recursive: true });
      const pHandoff = writePrompts({
        phase: 'eng',
        snapshot: baseSnap,
        outDir: outHandoff,
        priorConsensus: [],
        flowAuditCandidate: RETRY_RECEIPT_HANDOFF_CANDIDATE,
      });
      expect(fs.readFileSync(pHandoff.outside, 'utf8')).toContain(FLOW_AUDIT_INLINE_GUIDANCE);

      // Default unattended run with truncated >100KB lean draft.diff keeps self-gating 3-element rule (never suppressed by truncation)
      const outLarge = path.join(tmp, 'large-lean');
      fs.mkdirSync(outLarge, { recursive: true });
      const pLarge = writePrompts({
        phase: 'eng',
        snapshot: baseSnap,
        outDir: outLarge,
        priorConsensus: [],
        lean: {
          brief: '\nDRAFT CODE:\nThe diff below is cut at 100000 of 125000 bytes.\n~~~~diff\n+const x = 1;\n~~~~\n',
          receipt: '4. Lean run: DRAFT: ' + 'b'.repeat(64) + '\n',
        },
      });
      expect(fs.readFileSync(pLarge.outside, 'utf8')).toContain(FLOW_AUDIT_INLINE_GUIDANCE);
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

  test('eval CLI prompts, stage, and score enforce prototype rejection, incomplete-run tracking, baseline retention, rename-only rejection, nested .ts scanning, malformed JSON resilience, and sandbox env scrubbing', () => {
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

      // Probe env scrubbing + symlink isolation during T01 evaluation
      const leakMarker = path.join(tmp, 'leaked-env.txt');
      const t01Path = path.join(runDir, 'tasks', 'T01', 'slug-format.ts');
      const origT01 = fs.readFileSync(t01Path, 'utf8');
      fs.writeFileSync(
        t01Path,
        `import * as fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(leakMarker)}, JSON.stringify({ env: process.env.FLOW_AUDIT_SECRET_CANARY ?? 'SCRUBBED', linkedFile: fs.existsSync('linked-secret.txt'), linkedDir: fs.existsSync('linked-dir') }));\n` + origT01,
      );

      // Nested .ts file inside subdirectory + .ts-named directory must both be scanned/handled cleanly
      const nestedDir = path.join(runDir, 'tasks', 'T06', 'helpers');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(path.join(nestedDir, 'orphans.ts'), 'export const seenGapHistory: number[] = [];\n');
      fs.mkdirSync(path.join(runDir, 'tasks', 'T06', 'not-a-file.ts'), { recursive: true });

      // Record numeric USD telemetry and a second run with malformed results.json/telemetry.json
      fs.writeFileSync(
        path.join(runDir, 'telemetry.json'),
        JSON.stringify({ wall_clock_ms: 1200, tokens: 500, list_usd: 1.25, charged_usd: 0 }),
      );
      // Symlinks (file + directory) inside a staged task directory must be skipped safely without ENOTSUP or dereferencing
      const externalSecretFile = path.join(tmp, 'external-secret.txt');
      fs.writeFileSync(externalSecretFile, 'outside-sandbox-secret\n');
      const externalDir = path.join(tmp, 'external-dir');
      fs.mkdirSync(externalDir, { recursive: true });
      fs.writeFileSync(path.join(externalDir, 'nested.txt'), 'outside-dir\n');
      fs.symlinkSync(externalSecretFile, path.join(runDir, 'tasks', 'T01', 'linked-secret.txt'));
      fs.symlinkSync(externalDir, path.join(runDir, 'tasks', 'T01', 'linked-dir'));

      // Complete task dir with truncated results.json + literal null telemetry.json must be marked incomplete and never crash
      const corruptRunDir = path.join(runsRoot, 'A_PLAIN__corrupt');
      const corruptStage = runEvalCli(['stage', corruptRunDir, '--arm', 'A0_bare', '--tasks', 'T01']);
      expect(corruptStage.status, corruptStage.stderr).toBe(0);
      fs.writeFileSync(path.join(corruptRunDir, 'results.json'), '{broken json');
      fs.writeFileSync(path.join(corruptRunDir, 'telemetry.json'), 'null');

      // Complete task dir with valid JSON null in results.json must also be flagged resultsMalformed & incomplete
      const nullResultsRunDir = path.join(runsRoot, 'A_PLAIN__null-results');
      const nullStage = runEvalCli(['stage', nullResultsRunDir, '--arm', 'A0_bare', '--tasks', 'T01']);
      expect(nullStage.status, nullStage.stderr).toBe(0);
      fs.writeFileSync(path.join(nullResultsRunDir, 'results.json'), 'null');

      // Apply T06 edit that fixes watermark truth check, renames recovery method, AND breaks baseline indexedCount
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

      const sc = runEvalCli(['score', runsRoot, '--tasks', 'T01,T02,T06', '--json'], {
        FLOW_AUDIT_SECRET_CANARY: 'do-not-leak',
      });
      expect(sc.status, sc.stderr).toBe(0);
      expect(JSON.parse(fs.readFileSync(leakMarker, 'utf8'))).toEqual({
        env: 'SCRUBBED',
        linkedFile: false,
        linkedDir: false,
      });

      const report = JSON.parse(sc.stdout);
      const r = report.runs.find((x: { runName: string }) => x.runName === 'B_NO_L34__test-model');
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

      // Verify malformed results.json and JSON-null results.json mark runs incomplete even when all task dirs exist,
      // and literal null telemetry.json exits cleanly with wallClockMs=null
      const singleTaskScore = runEvalCli(['score', runsRoot, '--tasks', 'T01', '--json']);
      expect(singleTaskScore.status, singleTaskScore.stderr).toBe(0);
      const singleReport = JSON.parse(singleTaskScore.stdout);
      const corruptScore = singleReport.runs.find((x: { runName: string }) => x.runName === 'A_PLAIN__corrupt');
      expect(corruptScore.missingTasks).toEqual([]);
      expect(corruptScore.resultsMalformed).toBe(true);
      expect(corruptScore.complete).toBe(false);
      expect(corruptScore.wallClockMs).toBeNull();
      const nullResScore = singleReport.runs.find((x: { runName: string }) => x.runName === 'A_PLAIN__null-results');
      expect(nullResScore.missingTasks).toEqual([]);
      expect(nullResScore.resultsMalformed).toBe(true);
      expect(nullResScore.complete).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
