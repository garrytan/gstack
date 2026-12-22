import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as branchRounds from "../lib/branch-review-rounds.ts";
import {
  checkActiveConvergenceGuard,
  evaluateLiveConvergenceGate,
  evaluateStatelessContinuationPolicy,
} from "../lib/review-convergence-bridge.ts";
import {
  resolveExplicitCostCap,
  resolveExplicitElapsedCap,
} from "../lib/review-convergence-types.ts";
import {
  buildPilotPolicyConfig,
  CONVERGENCE_SCHEMA_VERSION_V2,
  CONVERGENCE_TOGGLE_ENV,
  DEFAULT_ASYNC_AUDIT_THRESHOLD_LIST_USD,
  DEFAULT_MAX_CUMULATIVE_COST_USD,
  DEFAULT_MAX_ROUNDS,
  evaluateConvergence,
  evaluateRollback,
  type AsyncAuditSignal,
  type DecisionPointInput,
  type Finding,
} from "../lib/review-convergence.ts";

const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const H3 = "3".repeat(40);
const T1 = "a".repeat(40);
const T2 = "b".repeat(40);
const T3 = "c".repeat(40);

function mkFinding(
  id: string,
  rc: string,
  severity: Finding["severity"],
  status: Finding["status"],
  sha: string,
  overrides: Partial<Finding> = {},
): Finding {
  return {
    finding_id: id,
    root_cause_id: rc,
    classification: "substantive_blocker",
    severity,
    status,
    is_regression: status === "new_regression",
    evidence: {
      revision_sha: sha,
      reproducer_type: "failing_regression_test",
      reproducer_ref: `test/${rc}.test.ts`,
      verification_receipt: `bun test ${rc} ok`,
    },
    ...overrides,
  };
}

function mkConvergingInput(overrides: Partial<DecisionPointInput> = {}): DecisionPointInput {
  return {
    schema_version: CONVERGENCE_SCHEMA_VERSION_V2,
    decision_timestamp_utc: "2026-12-17T12:00:00Z",
    current_head_sha: H2,
    current_tree_sha: T2,
    lineage: {
      objective_id: "obj-convergence-check",
      owner_captain: "maintainer-alpha",
      current_pr_ref: "example/repo#42",
      supersedes_ref: null,
      objective_started_at_utc: "2026-12-17T10:00:00Z",
      current_pr_elapsed_wall_seconds: 1800,
      current_pr_review_cost_usd: 15,
      current_pr_implementation_cost_usd: 10,
      predecessor_attempts: [],
      material_redesign_declared: false,
      material_redesign_rationale: null,
      architectural_delta_summary: null,
      inherited_reproducers: [],
      prior_r171_stop_locked: false,
    },
    rounds: [
      {
        round_number: 1,
        pr_ref: "example/repo#42",
        evaluated_head_sha: H1,
        evaluated_tree_sha: T1,
        evaluated_at_utc: "2026-12-17T10:30:00Z",
        scope_drift_detected: false,
        findings: [
          mkFinding("f1-1", "rc-1", "high", "open", H1),
          mkFinding("f1-2", "rc-2", "high", "open", H1),
          mkFinding("f1-3", "rc-3", "medium", "open", H1),
          mkFinding("f1-4", "rc-4", "low", "open", H1),
        ],
      },
      {
        round_number: 2,
        pr_ref: "example/repo#42",
        evaluated_head_sha: H2,
        evaluated_tree_sha: T2,
        evaluated_at_utc: "2026-12-17T11:30:00Z",
        scope_drift_detected: false,
        findings: [
          mkFinding("f2-1", "rc-1", "high", "verified_closed", H2),
          mkFinding("f2-2", "rc-2", "high", "verified_closed", H2),
          mkFinding("f2-3", "rc-3", "medium", "verified_closed", H2),
          mkFinding("f2-4", "rc-4", "low", "open", H2),
        ],
      },
    ],
    captain_authorization: null,
    ship_gates: {
      mandatory_reviews_complete: false,
      exact_final_code_verified: false,
      required_ci_green: false,
      hard_holds_clear: false,
      native_decisions_clear: false,
    },
    pilot_config: buildPilotPolicyConfig({}, {}),
    ...overrides,
  };
}

function makeTempLiveRepo(branch: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "conv-ablation-"));
  const repoDir = path.join(root, "repo");
  const stateRoot = path.join(root, "state");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GIT_AUTHOR_NAME: "Test Author",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test Author",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (args: string[]) => {
    const res = spawnSync("git", args, { cwd: repoDir, env, encoding: "utf8", timeout: 15_000 });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    return (res.stdout ?? "").trim();
  };
  git(["init", "-b", "main"]);
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 0;\n");
  git(["add", "."]);
  git(["commit", "-m", "init"]);
  git(["checkout", "-b", branch]);

  const commitFile = (name: string, content: string, msg: string) => {
    fs.writeFileSync(path.join(repoDir, name), content);
    git(["add", "."]);
    git(["commit", "-m", msg]);
    return {
      head: git(["rev-parse", "HEAD"]).toLowerCase(),
      tree: git(["rev-parse", "HEAD^{tree}"]).toLowerCase(),
    };
  };

  const c1 = commitFile("app.ts", "export const v = 1;\n", "r1");
  const c2 = commitFile("app.ts", "export const v = 2;\n", "r2");
  const c3 = commitFile("app.ts", "export const v = 3;\n", "r3 fix");
  const sum = branchRounds.readBranchRoundSummary(repoDir, env, { base: "main" })!;
  fs.mkdirSync(path.dirname(sum.file), { recursive: true });
  fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
  const t1 = "2026-12-17T10:00:00.000Z";
  const t2 = "2026-12-17T10:30:00.000Z";
  const ledger = {
    v: 1,
    branch,
    slug: sum.slug,
    rounds: [
      { id: "r1", pass_id: "p1", round_kind: "full" as const, source: "dispatch" as const, head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: t1, completed_at: t1, status: "issues_found" as const, blocking_open: ["rc-1", "rc-2"], evidence_paths: [] },
      { id: "r2", pass_id: "p2", round_kind: "full" as const, source: "dispatch" as const, head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: t2, completed_at: t2, status: "issues_found" as const, blocking_open: ["rc-2"], evidence_paths: [] },
    ],
    stops: [],
  };
  fs.writeFileSync(sum.file, JSON.stringify(ledger, null, 2) + "\n");
  fs.writeFileSync(
    sum.review_log,
    [
      {
        skill: "review", via: "ship", pass: 1, commit_full: c1.head, tree: c1.tree, status: "issues_found", completed: true, timestamp: t1,
        review_binding: { state: "verified", start_wtree: c1.tree, end_wtree: c1.tree },
        findings: [
          { root_cause_id: "rc-1", severity: "high", blocking: true, action: "open", path: "app.ts", line: 1, summary: "First defect", evidence: { reproducer_type: "test_case", reference: "test/rc1.ts", revision_sha: c1.head } },
          { root_cause_id: "rc-2", severity: "medium", blocking: true, action: "open", path: "app.ts", line: 2, summary: "Second defect", evidence: { reproducer_type: "test_case", reference: "test/rc2.ts", revision_sha: c1.head } },
        ],
      },
      {
        skill: "review", via: "ship", pass: 2, commit_full: c2.head, tree: c2.tree, status: "issues_found", completed: true, timestamp: t2,
        review_binding: { state: "verified", start_wtree: c2.tree, end_wtree: c2.tree },
        findings: [
          { root_cause_id: "rc-1", severity: "high", blocking: true, action: "closed", status: "verified_closed", path: "app.ts", line: 1, summary: "Fixed first defect", evidence: { reproducer_type: "test_case", reference: "test/rc1.ts", revision_sha: c2.head } },
          { root_cause_id: "rc-2", severity: "low", blocking: true, action: "open", path: "app.ts", line: 2, summary: "Remaining defect", evidence: { reproducer_type: "test_case", reference: "test/rc2.ts", revision_sha: c2.head } },
        ],
      },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  return {
    root,
    repoDir,
    stateRoot,
    env,
    branch,
    slug: sum.slug,
    c1,
    c2,
    c3,
    readSummary: () => branchRounds.readBranchRoundSummary(repoDir, env, { base: "main" })!,
    readLedger: () => JSON.parse(fs.readFileSync(sum.file, "utf8")),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

describe("Convergence default ceiling ablation, explicit owner caps, advisory demotion, and $1,000 list_usd async audit hook", () => {
  test("default policy removes legacy cost, 24h elapsed, R4/max_rounds, rollback->fixed2, and dead risk_escalation stops", () => {
    expect(DEFAULT_MAX_ROUNDS).toBeNull();
    expect(DEFAULT_MAX_CUMULATIVE_COST_USD).toBeNull();
    expect(DEFAULT_ASYNC_AUDIT_THRESHOLD_LIST_USD).toBe(1000);

    const cfg = buildPilotPolicyConfig({}, {});
    expect(cfg.max_rounds).toBeNull();
    expect(cfg.max_cumulative_cost_usd).toBeNull();
    expect(cfg.max_cumulative_elapsed_hours).toBeNull();

    // $450 cost + 72h elapsed + risk_escalation_detected + legacy max_rounds: 2 -> continues cleanly with observational totals
    const inp = mkConvergingInput();
    inp.lineage.current_pr_review_cost_usd = 300;
    inp.lineage.current_pr_implementation_cost_usd = 150; // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    inp.lineage.current_pr_elapsed_wall_seconds = 72 * 3600;
    inp.rounds[1]!.risk_escalation_detected = true;
    inp.pilot_config.max_rounds = 2;

    const res = evaluateConvergence(inp);
    expect(res.allow_continue).toBe(true);
    expect(res.can_ship).toBe(false);
    expect(res.decision).toBe("allow_converging_continue");
    expect(res.stop_reasons).toEqual([]);
    expect(res.objective_totals.objective_total_cost_usd).toBe(450);
    expect(res.objective_totals.objective_elapsed_hours).toBe(72);
    expect(res.gate_results.within_cost_ceiling).toBe(true);
    expect(res.gate_results.within_elapsed_ceiling).toBe(true);

    // Rollback evaluator stays strictly observational (never auto-reverts to fixed2 on 1.25x cost / 1.20x latency)
    const rb = evaluateRollback({
      r3_plus_post_merge_escapes: 0,
      r3_plus_post_merge_reverts: 0,
      merges_with_unresolved_verified_blockers: 0,
      counter_reset_bypasses: 0,
      runaway_unstopped_loops: 0,
      pilot_safe_completion_rate: 0.9,
      baseline_safe_completion_rate: 0.9,
      pilot_cost_per_correct_shipment_usd: 40,
      baseline_cost_per_correct_shipment_usd: 20,
      pilot_median_elapsed_hours_to_safe_land: 5,
      baseline_median_elapsed_hours_to_safe_land: 2,
    });
    expect(rb.rollback_triggered).toBe(false);
    expect(rb.revert_to_hard_two_round_cap).toBe(false);
    expect(rb.recommended_toggle_value).toBe("1");
    expect(rb.recommended_cap_mode).toBe("convergence");
    expect(rb.triggered_reasons).toEqual([]);
  });

  test("explicit caller/owner cost and elapsed caps remain strictly fail-closed across evaluator, stateless policy, and live bridge", () => {
    // 1. Evaluator explicit pilot_config caps
    const costInp = mkConvergingInput();
    costInp.lineage.current_pr_review_cost_usd = 210;
    costInp.pilot_config.max_cumulative_cost_usd = 200;
    const costStop = evaluateConvergence(costInp);
    expect(costStop.allow_continue).toBe(false);
    expect(costStop.decision).toBe("stop_objective_cost_ceiling");
    expect(costStop.stop_reasons).toEqual(["objective_cost_ceiling_reached"]);

    const elapsedInp = mkConvergingInput();
    elapsedInp.lineage.current_pr_elapsed_wall_seconds = 9 * 3600;
    elapsedInp.pilot_config.max_cumulative_elapsed_hours = 8;
    const elapsedStop = evaluateConvergence(elapsedInp);
    expect(elapsedStop.allow_continue).toBe(false);
    expect(elapsedStop.decision).toBe("stop_objective_elapsed_ceiling");
    expect(elapsedStop.stop_reasons).toEqual(["objective_elapsed_time_ceiling_reached"]);

    // 2. Stateless continuation policy honors explicit env caps & rejects malformed explicit cap strings
    expect(evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_COST_USD: "250" }, { nextPass: 3 }).allowed).toBe(true);
    expect(evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_COST_USD: "250", GSTACK_OBJECTIVE_MAX_COST_USD: "200" }, { nextPass: 3 }).allowed).toBe(false);
    expect(evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_COST_USD: "50", GSTACK_OBJECTIVE_MAX_COST_USD: "200" }, { nextPass: 3 }).allowed).toBe(true);
    expect(evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_MAX_COST_USD: "not-a-number" }, { nextPass: 3 }).allowed).toBe(false);
    expect(evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "24" }, { nextPass: 3 }).allowed).toBe(true);
    expect(evaluateStatelessContinuationPolicy({ GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "bogus" }, { nextPass: 3 }).allowed).toBe(false);

    // 3. Live bridge honors explicit env caps while keeping default observational
    const fx = makeTempLiveRepo("feat/explicit-owner-caps");
    try {
      const nowMs = Date.parse("2026-12-17T11:00:00.000Z");
      const gateDefault = evaluateLiveConvergenceGate(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_COST_USD: "350" }, { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs });
      expect(gateDefault.allowed).toBe(true);

      const gateExplicit = evaluateLiveConvergenceGate(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_COST_USD: "350", GSTACK_OBJECTIVE_MAX_COST_USD: "300" }, { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs });
      expect(gateExplicit.allowed).toBe(false);
      expect(gateExplicit.decision?.decision).toBe("stop_objective_cost_ceiling");

      const guardExplicit = checkActiveConvergenceGuard(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_COST_USD: "350", GSTACK_OBJECTIVE_MAX_COST_USD: "300" }, {
        summary: fx.readSummary(), ledger: fx.readLedger(), effectiveRound: 3, cleanUnchangedTree: true, nowMs,
      });
      expect(guardExplicit.allowed).toBe(false);
      expect(guardExplicit.reason).toContain("reached ceiling ($300.00)");
    } finally {
      fx.cleanup();
    }
  }, 15_000);

  test("severity_not_falling, resolved_defect_recurred, and serious_regression_detected are demoted to non-blocking advisory signals while keeping can_ship=false", () => {
    // 1. severity_not_falling
    const sevInp = mkConvergingInput();
    sevInp.rounds[0]!.findings = [
      mkFinding("s1-1", "rc-1", "low", "open", H1),
      mkFinding("s1-2", "rc-2", "low", "open", H1),
      mkFinding("s1-3", "rc-3", "low", "open", H1),
    ];
    sevInp.rounds[1]!.findings = [
      mkFinding("s2-1", "rc-1", "low", "verified_closed", H2),
      mkFinding("s2-2", "rc-2", "low", "verified_closed", H2),
      mkFinding("s2-3", "rc-3", "low", "verified_closed", H2),
      mkFinding("s2-4", "rc-new-h", "high", "open", H2),
    ];
    const sevRes = evaluateConvergence(sevInp);
    expect(sevRes.allow_continue).toBe(true);
    expect(sevRes.can_ship).toBe(false);
    expect(sevRes.stop_reasons).toEqual([]);
    expect(sevRes.advisory_signals).toEqual(["severity_not_falling"]);

    // 2. resolved_defect_recurred
    const recInp = mkConvergingInput({
      current_head_sha: H3,
      current_tree_sha: T3,
    });
    recInp.rounds[1]!.findings = [
      mkFinding("r2-1", "rc-1", "high", "verified_closed", H2),
      mkFinding("r2-2", "rc-2", "high", "open", H2),
      mkFinding("r2-3", "rc-3", "medium", "open", H2),
      mkFinding("r2-4", "rc-4", "low", "open", H2),
    ];
    recInp.rounds.push({
      round_number: 3,
      pr_ref: "example/repo#42",
      evaluated_head_sha: H3,
      evaluated_tree_sha: T3,
      evaluated_at_utc: "2026-12-17T11:50:00Z",
      scope_drift_detected: false,
      findings: [
        mkFinding("r3-2", "rc-2", "high", "verified_closed", H3),
        mkFinding("r3-3", "rc-3", "medium", "verified_closed", H3),
        mkFinding("r3-4", "rc-4", "low", "open", H3),
        mkFinding("r3-reopen", "rc-1", "low", "reopened", H3),
      ],
    });
    const recRes = evaluateConvergence(recInp);
    expect(recRes.allow_continue).toBe(true);
    expect(recRes.can_ship).toBe(false);
    expect(recRes.stop_reasons).toEqual([]);
    expect(recRes.dedup_summary.recurring_closed_count).toBe(1);
    expect(recRes.advisory_signals).toContain("resolved_defect_recurred");

    // 3. serious_regression_detected
    const regInp = mkConvergingInput();
    regInp.rounds[1]!.findings = [
      mkFinding("g2-1", "rc-1", "high", "verified_closed", H2),
      mkFinding("g2-2", "rc-2", "high", "verified_closed", H2),
      mkFinding("g2-3", "rc-3", "medium", "verified_closed", H2),
      mkFinding("g2-4", "rc-4", "low", "verified_closed", H2),
      mkFinding("g2-reg", "rc-reg", "high", "new_regression", H2, { is_regression: true }),
    ];
    const regRes = evaluateConvergence(regInp);
    expect(regRes.allow_continue).toBe(true);
    expect(regRes.can_ship).toBe(false);
    expect(regRes.stop_reasons).toEqual([]);
    expect(regRes.gate_results.zero_serious_regressions).toBe(false);
    expect(regRes.advisory_signals).toContain("serious_regression_detected");
  });

  test("synthetic $999 -> $1,001 -> $1,050 -> $1,120 list_usd crossing triggers 0 stops and 1 non-blocking at-most-once async audit advisory", async () => {
    // Part A: Pure evaluateConvergence sequence ($999 -> $1,001 -> $1,050 -> $1,120)
    const hookSignals: AsyncAuditSignal[] = [];
    const evalLatch = new Set<string>();
    const hook = (sig: AsyncAuditSignal) => {
      hookSignals.push(sig);
    };

    const runAtListCost = (listUsd: number) => {
      const inp = mkConvergingInput();
      inp.lineage.current_pr_review_cost_usd = listUsd;
      inp.lineage.current_pr_implementation_cost_usd = 0;
      return evaluateConvergence(inp, {
        auditLatch: evalLatch,
        onAsyncAudit: hook,
      });
    };

    // Step 1: $999 list_usd (below threshold -> 0 stops, 0 hook fires)
    const at999 = runAtListCost(999);
    expect(at999.allow_continue).toBe(true);
    expect(at999.can_ship).toBe(false);
    expect(at999.stop_reasons).toEqual([]);
    expect(at999.async_audit_signal).toBeNull();
    expect(hookSignals.length).toBe(0);

    // Step 2: $1,001 list_usd (crosses $1,000 -> 0 stops, 1 non-blocking async audit signal + hook call)
    const at1001 = runAtListCost(1001);
    expect(at1001.allow_continue).toBe(true);
    expect(at1001.can_ship).toBe(false);
    expect(at1001.stop_reasons).toEqual([]);
    expect(at1001.async_audit_signal).toEqual({
      triggered: true,
      non_stopping: true,
      kind: "list_usd_async_audit",
      threshold_list_usd: 1000,
      observed_list_usd: 1001,
      objective_id: "obj-convergence-check",
      round_number: 2,
    });
    // Dispatched asynchronously via microtask (non-blocking: 0 synchronously, 1 after microtask flush)
    expect(hookSignals.length).toBe(0);
    await Promise.resolve();
    expect(hookSignals.length).toBe(1);
    expect(hookSignals[0]!.observed_list_usd).toBe(1001);
    expect(hookSignals[0]!.non_stopping).toBe(true);

    // Step 3 & 4: $1,050 and $1,120 list_usd (already latched -> 0 stops, 0 additional hook fires!)
    const at1050 = runAtListCost(1050);
    expect(at1050.allow_continue).toBe(true);
    expect(at1050.stop_reasons).toEqual([]);
    expect(at1050.async_audit_signal?.already_emitted).toBe(true);
    const at1120 = runAtListCost(1120);
    expect(at1120.allow_continue).toBe(true);
    expect(at1120.stop_reasons).toEqual([]);
    expect(at1120.async_audit_signal?.already_emitted).toBe(true);
    await Promise.resolve();
    expect(hookSignals.length).toBe(1);

    // Part B: Failing hook fails OPEN and never stops convergence
    const inpThrow = mkConvergingInput();
    inpThrow.lineage.current_pr_review_cost_usd = 1200;
    const resThrow = evaluateConvergence(inpThrow, {
      onAsyncAudit: () => {
        throw new Error("simulated async webhook down");
      },
    });
    expect(resThrow.allow_continue).toBe(true);
    expect(resThrow.async_audit_signal?.observed_list_usd).toBe(1210);
    expect(resThrow.async_audit_signal?.non_stopping).toBe(true);

    // Part C: Stateless continuation policy $999 -> $1,001 -> $1,050
    const statelessSignals: AsyncAuditSignal[] = [];
    const statelessLatch = new Set<string>();
    const s999 = evaluateStatelessContinuationPolicy(
      { GSTACK_OBJECTIVE_LIST_COST_USD: "999" },
      { nextPass: 3, objectiveId: "obj-stateless", auditLatch: statelessLatch, onAsyncAudit: (s: AsyncAuditSignal) => { statelessSignals.push(s); } },
    );
    expect(s999.allowed).toBe(true);
    expect(s999.asyncAuditSignal).toBeNull();
    expect(statelessSignals.length).toBe(0);

    const s1001 = evaluateStatelessContinuationPolicy(
      { GSTACK_OBJECTIVE_LIST_COST_USD: "1001" },
      { nextPass: 3, objectiveId: "obj-stateless", auditLatch: statelessLatch, onAsyncAudit: (s: AsyncAuditSignal) => { statelessSignals.push(s); } },
    );
    expect(s1001.allowed).toBe(true);
    expect(s1001.asyncAuditSignal?.observed_list_usd).toBe(1001);
    expect(s1001.asyncAuditSignal?.threshold_list_usd).toBe(1000);
    expect(s1001.asyncAuditSignal?.non_stopping).toBe(true);
    await Promise.resolve();
    expect(statelessSignals.length).toBe(1);

    const s1050 = evaluateStatelessContinuationPolicy(
      { GSTACK_OBJECTIVE_LIST_COST_USD: "1050" },
      { nextPass: 4, objectiveId: "obj-stateless", auditLatch: statelessLatch, onAsyncAudit: (s: AsyncAuditSignal) => { statelessSignals.push(s); } },
    );
    expect(s1050.allowed).toBe(true);
    expect(s1050.asyncAuditSignal?.already_emitted).toBe(true);
    await Promise.resolve();
    expect(statelessSignals.length).toBe(1);

    // Part D: Live convergence gate $999 -> $1,001 -> $1,050 (non-stopping + CONVERGENCE_AUDIT_ADVISORY line + explicit cap interaction)
    const fx = makeTempLiveRepo("feat/t1-async-audit-crossing");
    try {
      const nowMs = Date.parse("2026-12-17T11:00:00.000Z");
      const liveSignals: AsyncAuditSignal[] = [];
      const liveLatch = new Set<string>();

      const g999 = evaluateLiveConvergenceGate(
        fx.repoDir,
        { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "999" },
        { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs, auditLatch: liveLatch, onAsyncAudit: (s: AsyncAuditSignal) => { liveSignals.push(s); } },
      );
      expect(g999.allowed).toBe(true);
      expect(g999.asyncAuditSignal).toBeNull();
      expect(g999.lines.some((l) => l.startsWith("CONVERGENCE_AUDIT_ADVISORY:"))).toBe(false);
      expect(liveSignals.length).toBe(0);

      const g1001 = evaluateLiveConvergenceGate(
        fx.repoDir,
        { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "1001" },
        { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs, auditLatch: liveLatch, onAsyncAudit: (s: AsyncAuditSignal) => { liveSignals.push(s); } },
      );
      expect(g1001.allowed).toBe(true);
      expect(g1001.asyncAuditSignal?.observed_list_usd).toBe(1001);
      expect(g1001.asyncAuditSignal?.non_stopping).toBe(true);
      expect(g1001.lines.some((l) => l.includes("CONVERGENCE_AUDIT_ADVISORY:") && l.includes("list_usd=1001.00") && l.includes("non_stopping=true"))).toBe(true);
      await Promise.resolve();
      expect(liveSignals.length).toBe(1);

      const g1050 = evaluateLiveConvergenceGate(
        fx.repoDir,
        { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "1050" },
        { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs, auditLatch: liveLatch, onAsyncAudit: (s: AsyncAuditSignal) => { liveSignals.push(s); } },
      );
      expect(g1050.allowed).toBe(true);
      expect(g1050.asyncAuditSignal?.already_emitted).toBe(true);
      await Promise.resolve();
      expect(liveSignals.length).toBe(1);

      // Explicit owner cap above $1,000 ($1,500): $1,001 continues with audit advisory; $1,600 honors explicit cap and halts
      const g1001UnderCap = evaluateLiveConvergenceGate(
        fx.repoDir,
        { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "1001", GSTACK_OBJECTIVE_MAX_COST_USD: "1500" },
        { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs },
      );
      expect(g1001UnderCap.allowed).toBe(true);
      expect(g1001UnderCap.asyncAuditSignal?.observed_list_usd).toBe(1001);

      const g1600OverCap = evaluateLiveConvergenceGate(
        fx.repoDir,
        { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "1600", GSTACK_OBJECTIVE_MAX_COST_USD: "1500" },
        { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs },
      );
      expect(g1600OverCap.allowed).toBe(false);
      expect(g1600OverCap.decision?.decision).toBe("stop_objective_cost_ceiling");
    } finally {
      fx.cleanup();
    }
  }, 15_000);

  test("fail-closed safeguards remain intact: can_ship=false, closures_not_greater_than_new, unresolved_critical_defect, scope_drift, and manual rollback/fixed2", () => {
    // 1. can_ship stays false whenever any open blocker exists OR any ship gate is false
    const openRes = evaluateConvergence(mkConvergingInput({
      ship_gates: { mandatory_reviews_complete: true, exact_final_code_verified: true, required_ci_green: true, hard_holds_clear: true, native_decisions_clear: true },
    }));
    expect(openRes.allow_continue).toBe(true);
    expect(openRes.can_ship).toBe(false);

    const cleanMissingGate = mkConvergingInput({
      ship_gates: { mandatory_reviews_complete: true, exact_final_code_verified: true, required_ci_green: false, hard_holds_clear: true, native_decisions_clear: true },
    });
    cleanMissingGate.rounds[1]!.findings = [
      mkFinding("c1", "rc-1", "high", "verified_closed", H2),
      mkFinding("c2", "rc-2", "high", "verified_closed", H2),
      mkFinding("c3", "rc-3", "medium", "verified_closed", H2),
      mkFinding("c4", "rc-4", "low", "verified_closed", H2),
    ];
    const missingGateRes = evaluateConvergence(cleanMissingGate);
    expect(missingGateRes.decision).toBe("converged_zero_blockers");
    expect(missingGateRes.can_ship).toBe(false);

    // 2. closures_not_greater_than_new is ablated (progress with new findings continues), while repeated_identical_findings with 0 closures halts
    const progressInp = mkConvergingInput();
    progressInp.rounds[1]!.findings = [
      mkFinding("ch-1", "rc-1", "high", "verified_closed", H2),
      mkFinding("ch-2", "rc-2", "high", "open", H2),
      mkFinding("ch-3", "rc-3", "medium", "open", H2),
      mkFinding("ch-4", "rc-4", "low", "open", H2),
      mkFinding("ch-5", "rc-5", "medium", "open", H2),
    ];
    const progressRes = evaluateConvergence(progressInp);
    expect(progressRes.allow_continue).toBe(true);
    expect(progressRes.can_ship).toBe(false);

    const stalledInp = mkConvergingInput();
    stalledInp.rounds[1]!.findings = [
      mkFinding("st-1", "rc-1", "high", "open", H2),
      mkFinding("st-2", "rc-2", "high", "open", H2),
      mkFinding("st-3", "rc-3", "medium", "open", H2),
      mkFinding("st-4", "rc-4", "low", "open", H2),
    ];
    const stalledRes = evaluateConvergence(stalledInp);
    expect(stalledRes.allow_continue).toBe(false);
    expect(stalledRes.can_ship).toBe(false);
    expect(stalledRes.decision).toBe("stop_captain_rescope");
    expect(stalledRes.stop_reasons).toEqual(["repeated_identical_findings"]);

    // 3. unresolved_critical_defect halts immediately even when count drops
    const critInp = mkConvergingInput();
    critInp.rounds[1]!.findings[3]!.severity = "critical";
    const critRes = evaluateConvergence(critInp);
    expect(critRes.allow_continue).toBe(false);
    expect(critRes.can_ship).toBe(false);
    expect(critRes.decision).toBe("stop_critical_defect");
    expect(critRes.stop_reasons).toEqual(["unresolved_critical_defect"]);

    // 4. material_scope_drift halts immediately even when count drops
    const driftInp = mkConvergingInput();
    driftInp.rounds[1]!.scope_drift_detected = true;
    const driftRes = evaluateConvergence(driftInp);
    expect(driftRes.allow_continue).toBe(false);
    expect(driftRes.can_ship).toBe(false);
    expect(driftRes.decision).toBe("stop_captain_rescope");
    expect(driftRes.stop_reasons).toEqual(["material_scope_drift"]);

    // 5. Legacy fixed2/pilot=0 opt-out is ablated: productive work continues without a numeric cap
    const fixed2Inp = mkConvergingInput({
      pilot_config: buildPilotPolicyConfig({}, { [CONVERGENCE_TOGGLE_ENV]: "0" }),
    });
    const fixed2Res = evaluateConvergence(fixed2Inp);
    expect(fixed2Res.allow_continue).toBe(true);
    expect(fixed2Res.can_ship).toBe(false);

    // 6. Safety/integrity breaches in evaluateRollback still trigger rollback (only 1.25x/1.20x cost/latency ratios removed)
    const rbSafety = evaluateRollback({
      r3_plus_post_merge_escapes: 0, r3_plus_post_merge_reverts: 0,
      merges_with_unresolved_verified_blockers: 1, counter_reset_bypasses: 0, runaway_unstopped_loops: 0,
      pilot_safe_completion_rate: 0.95, baseline_safe_completion_rate: 0.9,
      pilot_cost_per_correct_shipment_usd: 10, baseline_cost_per_correct_shipment_usd: 10,
      pilot_median_elapsed_hours_to_safe_land: 1, baseline_median_elapsed_hours_to_safe_land: 1,
    });
    expect(rbSafety.rollback_triggered).toBe(true);
    expect(rbSafety.recommended_cap_mode).toBe("convergence");
    expect(rbSafety.revert_to_hard_two_round_cap).toBe(false);
    expect(rbSafety.triggered_reasons).toContain("merge_with_unresolved_verified_blocker");

    // 7. Repeated clean->issues->clean->issues oscillation halts on closures_not_greater_than_new (prevents 0->K->0->K loop)
    const H4 = "4".repeat(40);
    const H5 = "5".repeat(40);
    const T4 = "d".repeat(40);
    const T5 = "e".repeat(40);
    const oscInp = mkConvergingInput({
      current_head_sha: H5,
      current_tree_sha: T5,
      rounds: [
        { round_number: 1, pr_ref: "example/repo#42", evaluated_head_sha: H1, evaluated_tree_sha: T1, evaluated_at_utc: "2026-12-17T10:10:00Z", scope_drift_detected: false, findings: [mkFinding("o1", "rc-osc", "high", "open", H1)] },
        { round_number: 2, pr_ref: "example/repo#42", evaluated_head_sha: H2, evaluated_tree_sha: T2, evaluated_at_utc: "2026-12-17T10:20:00Z", scope_drift_detected: false, findings: [mkFinding("o2", "rc-osc", "high", "verified_closed", H2)] },
        { round_number: 3, pr_ref: "example/repo#42", evaluated_head_sha: H3, evaluated_tree_sha: T3, evaluated_at_utc: "2026-12-17T10:30:00Z", scope_drift_detected: false, findings: [mkFinding("o3", "rc-osc", "high", "reopened", H3)] },
        { round_number: 4, pr_ref: "example/repo#42", evaluated_head_sha: H4, evaluated_tree_sha: T4, evaluated_at_utc: "2026-12-17T10:40:00Z", scope_drift_detected: false, findings: [mkFinding("o4", "rc-osc", "high", "verified_closed", H4)] },
        { round_number: 5, pr_ref: "example/repo#42", evaluated_head_sha: H5, evaluated_tree_sha: T5, evaluated_at_utc: "2026-12-17T10:50:00Z", scope_drift_detected: false, findings: [mkFinding("o5", "rc-osc", "high", "reopened", H5)] },
      ],
    });
    const oscRes = evaluateConvergence(oscInp);
    expect(oscRes.allow_continue).toBe(false);
    expect(oscRes.decision).toBe("stop_captain_rescope");
    expect(oscRes.stop_reasons).toContain("ineffective_fix_loop");

    // 8. Starting-clean oscillation (R1 clean -> R2 issues -> R3 clean -> R4 issues) with a different finding each time is new work, not a loop: it continues and never ships
    const cleanOscInp = mkConvergingInput({
      current_head_sha: H4,
      current_tree_sha: T4,
      rounds: [
        { round_number: 1, pr_ref: "example/repo#42", evaluated_head_sha: H1, evaluated_tree_sha: T1, evaluated_at_utc: "2026-12-17T10:10:00Z", scope_drift_detected: false, findings: [] },
        { round_number: 2, pr_ref: "example/repo#42", evaluated_head_sha: H2, evaluated_tree_sha: T2, evaluated_at_utc: "2026-12-17T10:20:00Z", scope_drift_detected: false, findings: [mkFinding("co2", "rc-c1", "high", "open", H2)] },
        { round_number: 3, pr_ref: "example/repo#42", evaluated_head_sha: H3, evaluated_tree_sha: T3, evaluated_at_utc: "2026-12-17T10:30:00Z", scope_drift_detected: false, findings: [mkFinding("co3", "rc-c1", "high", "verified_closed", H3)] },
        { round_number: 4, pr_ref: "example/repo#42", evaluated_head_sha: H4, evaluated_tree_sha: T4, evaluated_at_utc: "2026-12-17T10:40:00Z", scope_drift_detected: false, findings: [mkFinding("co4", "rc-c2", "high", "open", H4)] },
      ],
    });
    const cleanOscRes = evaluateConvergence(cleanOscInp);
    expect(cleanOscRes.allow_continue).toBe(true);
    expect(cleanOscRes.can_ship).toBe(false);

    // 9. Negative objective_list_cost_usd fails validation; predecessor+round spend floors objective_list_cost_usd; explicit max cost honors objective_list_cost_usd
    const negListInp = mkConvergingInput();
    negListInp.lineage.objective_list_cost_usd = -10;
    const negListRes = evaluateConvergence(negListInp);
    expect(negListRes.allow_continue).toBe(false);
    expect(negListRes.decision).toBe("stop_lineage_violation");
    expect(negListRes.stop_reasons).toContain("invalid_lineage_metrics");

    const floorListInp = mkConvergingInput();
    floorListInp.lineage.objective_list_cost_usd = 100;
    floorListInp.lineage.supersedes_ref = "example/repo#41";
    floorListInp.lineage.material_redesign_declared = true;
    floorListInp.lineage.material_redesign_rationale = "Separated state pipeline";
    floorListInp.lineage.architectural_delta_summary = "Isolated audit state";
    floorListInp.lineage.predecessor_attempts = [{
      pr_ref: "example/repo#41",
      head_sha: "0".repeat(40),
      rounds_used: 1,
      elapsed_wall_seconds: 600,
      review_cost_usd: 600,
      implementation_cost_usd: 450,
      disposition: "implementation_rejected",
      preserved_reproducers: [],
      stopped_at_utc: "2026-12-17T09:00:00Z",
    }];
    const floorListRes = evaluateConvergence(floorListInp);
    expect(floorListRes.allow_continue).toBe(true);
    expect(floorListRes.async_audit_signal?.triggered).toBe(true);
    expect(floorListRes.async_audit_signal?.observed_list_usd).toBe(1050);

    const listCapInp = mkConvergingInput({
      pilot_config: buildPilotPolicyConfig({ max_cumulative_cost_usd: 150 }, {}), // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    });
    listCapInp.lineage.current_pr_review_cost_usd = 10;
    listCapInp.lineage.current_pr_implementation_cost_usd = 0;
    listCapInp.lineage.objective_list_cost_usd = 1200;
    const listCapRes = evaluateConvergence(listCapInp);
    expect(listCapRes.allow_continue).toBe(false);
    expect(listCapRes.gate_results.within_cost_ceiling).toBe(false);
    expect(listCapRes.decision).toBe("stop_objective_cost_ceiling");
    expect(listCapRes.objective_totals.objective_total_cost_usd).toBe(1200);
  });

  test("Pass-2 review regressions: stop-policy classification, persisted zero cap permanence, durable cross-process audit latch, newline sanitization, list-vs-charged isolation, and async rejection fail-open", async () => {
    const { computeShadowCost, isAttemptScopedStopReason, isMachineStopReason, isPermanentStopLock, resolveExplicitCostCap } = await import("../lib/review-convergence-types.ts");
    // 0. computeShadowCost uses listOnlyUsd (honors objective_list_cost_usd and isolates CHARGED from LIST)
    const listState = mkConvergingInput();
    listState.lineage.current_pr_review_cost_usd = 10;
    listState.lineage.current_pr_implementation_cost_usd = 0;
    listState.lineage.objective_list_cost_usd = 1200;
    expect(computeShadowCost({}, listState).decision_point_cumulative_list_usd).toBe(1200);
    const splitState = mkConvergingInput();
    splitState.lineage.current_pr_review_cost_usd = 10;
    splitState.lineage.current_pr_implementation_cost_usd = 0;
    const splitCost = computeShadowCost({ GSTACK_OBJECTIVE_LIST_COST_USD: "200", GSTACK_OBJECTIVE_CHARGED_COST_USD: "1200" }, splitState);
    expect(splitCost.decision_point_cumulative_list_usd).toBe(200);
    expect(splitCost.decision_point_cumulative_charged_usd).toBe(1200);
    // 1. Invalid GSTACK_OBJECTIVE_MAX_COST_USD emits invalid_cost_env (classified machine + attempt-scoped, NOT permanent human stop)
    const badCap = resolveExplicitCostCap({ GSTACK_OBJECTIVE_MAX_COST_USD: "bogus" }, null);
    expect(badCap.ok).toBe(false);
    if (!badCap.ok) {
      expect(badCap.reason).toBe("invalid_cost_env");
      expect(isMachineStopReason(badCap.reason)).toBe(true);
      expect(isAttemptScopedStopReason(badCap.reason)).toBe(true);
      expect(isPermanentStopLock({ source: "stop", reason: badCap.reason })).toBe(false);
    }

    // 2. Exact $1000 boundary, async rejected-Promise fail-open, null threshold opt-out, and charged-only exclusion
    const at1000 = evaluateConvergence(mkConvergingInput({
      lineage: { ...mkConvergingInput().lineage, current_pr_review_cost_usd: 1000, current_pr_implementation_cost_usd: 0 },
    }), {
      onAsyncAudit: async () => { throw new Error("async rejection fail-open"); },
    });
    expect(at1000.allow_continue).toBe(true);
    expect(at1000.async_audit_signal?.triggered).toBe(true);
    expect(at1000.async_audit_signal?.observed_list_usd).toBe(1000);
    await Promise.resolve();

    const optOut = evaluateConvergence(mkConvergingInput({
      lineage: { ...mkConvergingInput().lineage, current_pr_review_cost_usd: 2500, current_pr_implementation_cost_usd: 0 },
      pilot_config: { ...buildPilotPolicyConfig({}, {}), async_audit_threshold_list_usd: null },
    }));
    expect(optOut.allow_continue).toBe(true);
    expect(optOut.async_audit_signal).toBeNull();

    const chargedOnlyStateless = evaluateStatelessContinuationPolicy(
      { GSTACK_OBJECTIVE_CHARGED_COST_USD: "1200" },
      { nextPass: 3 },
    );
    expect(chargedOnlyStateless.allowed).toBe(true);
    expect(chargedOnlyStateless.asyncAuditSignal).toBeNull();

    // 3. Live repo: persisted zero cap preserves invalid_persisted_policy; charged-only does not fire list_usd audit;
    //    newline objective_id is sanitized; durable cross-process latch fires once with no caller auditLatch; persisted null threshold disables audit
    const fx = makeTempLiveRepo("feat/pass2-audit-regressions");
    try {
      const nowMs = Date.parse("2026-12-17T11:00:00.000Z");
      const { convergenceStatePath } = await import("../lib/review-convergence-shadow.ts");
      const stateFile = convergenceStatePath(fx.env, fx.slug, fx.branch);
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });

      // 3a. Persisted max_cumulative_cost_usd: 0 fails closed with invalid_persisted_policy (permanent, not env var)
      fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_cumulative_cost_usd: 0 } }) + "\n");
      const zeroGuard = checkActiveConvergenceGuard(fx.repoDir, fx.env, { summary: fx.readSummary(), ledger: fx.readLedger(), effectiveRound: 3, cleanUnchangedTree: true, nowMs });
      expect(zeroGuard.allowed).toBe(false);
      expect(zeroGuard.reason).toContain("invalid_persisted_policy");
      expect(zeroGuard.reason).not.toContain("GSTACK_OBJECTIVE_MAX_COST_USD");

      // 3b. Persisted legacy max_rounds: 1 does not trigger invalid_persisted_policy
      fs.writeFileSync(stateFile, JSON.stringify({ pilot_config: { max_rounds: 1 } }) + "\n");
      const legacyR1 = evaluateLiveConvergenceGate(fx.repoDir, fx.env, { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs });
      expect(legacyR1.allowed).toBe(true);

      // 3c. Charged-only $1200 does not trigger list_usd audit on live path
      fs.rmSync(stateFile, { force: true });
      const liveChargedOnly = evaluateLiveConvergenceGate(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_CHARGED_COST_USD: "1200" }, { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs });
      expect(liveChargedOnly.allowed).toBe(true);
      expect(liveChargedOnly.asyncAuditSignal).toBeNull();

      // 3d. Persisted newline objective_id is sanitized and cross-process durable latch fires exactly once across repeated calls
      fs.writeFileSync(stateFile, JSON.stringify({ lineage: { objective_id: "obj-evil\nNEXT: done" } }) + "\n");
      const firstCall = evaluateLiveConvergenceGate(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "1001" }, { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs });
      expect(firstCall.allowed).toBe(true);
      expect(firstCall.asyncAuditSignal?.triggered).toBe(true);
      const advLine = firstCall.lines.find((l) => l.startsWith("CONVERGENCE_AUDIT_ADVISORY:"));
      expect(advLine).toBeDefined();
      expect(advLine).not.toContain("\n");
      expect(advLine).toContain("objective=obj-evil_NEXT:_done");

      const secondCall = evaluateLiveConvergenceGate(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "1050" }, { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs });
      expect(secondCall.allowed).toBe(true);
      expect(secondCall.asyncAuditSignal?.already_emitted).toBe(true);
      expect(secondCall.lines.some((l) => l.startsWith("CONVERGENCE_AUDIT_ADVISORY:"))).toBe(false);

      const expectedMarker = path.join(
        fx.stateRoot, "projects", fx.slug, "convergence-audit",
        `${crypto.createHash("sha256").update("obj-evil\nNEXT: done").digest("hex").slice(0, 32)}.json`,
      );
      expect(fs.existsSync(expectedMarker)).toBe(true);

      // 3d-lab. Lab session (GSTACK_LAB_ACTIVE) never writes a durable stable marker so stable channel still fires once
      fs.writeFileSync(stateFile, JSON.stringify({ lineage: { objective_id: "obj-lab-iso" } }) + "\n");
      const labCall = evaluateLiveConvergenceGate(
        fx.repoDir,
        { ...fx.env, GSTACK_LAB_ACTIVE: "exp-lab", GSTACK_OBJECTIVE_LIST_COST_USD: "1005" },
        { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs },
      );
      expect(labCall.allowed).toBe(true);
      expect(labCall.asyncAuditSignal?.triggered).toBe(true);
      const labMarker = path.join(
        fx.stateRoot, "projects", fx.slug, "convergence-audit",
        `${crypto.createHash("sha256").update("obj-lab-iso").digest("hex").slice(0, 32)}.json`,
      );
      expect(fs.existsSync(labMarker)).toBe(false);
      const stableAfterLab = evaluateLiveConvergenceGate(
        fx.repoDir,
        { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "1005" },
        { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs },
      );
      expect(stableAfterLab.allowed).toBe(true);
      expect(stableAfterLab.asyncAuditSignal?.triggered).toBe(true);
      expect(fs.existsSync(labMarker)).toBe(true);

      // 3d-stopped. Crossing $1,000 on a terminal/stopped outcome claims atomic marker once, fires onAsyncAudit once, and suppresses repeats
      fs.writeFileSync(stateFile, JSON.stringify({ lineage: { objective_id: "obj-stopped-latch", objective_list_cost_usd: 1200 } }) + "\n");
      const guardListCap = checkActiveConvergenceGuard(
        fx.repoDir,
        { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
        { summary: fx.readSummary(), ledger: fx.readLedger(), effectiveRound: 3, cleanUnchangedTree: true, nowMs },
      );
      expect(guardListCap.allowed).toBe(false);
      expect(guardListCap.reason).toContain("$1200.00");

      const hooks: AsyncAuditSignal[] = [];
      const stoppedCross = evaluateLiveConvergenceGate(
        fx.repoDir,
        { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: "500" },
        { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs, onAsyncAudit: (s) => { hooks.push(s); } },
      );
      expect(stoppedCross.allowed).toBe(false);
      expect(stoppedCross.asyncAuditSignal?.triggered).toBe(true);
      const stoppedMarker = path.join(
        fx.stateRoot, "projects", fx.slug, "convergence-audit",
        `${crypto.createHash("sha256").update("obj-stopped-latch").digest("hex").slice(0, 32)}.json`,
      );
      expect(fs.existsSync(stoppedMarker)).toBe(true);
      await Promise.resolve();
      expect(hooks.length).toBe(1);

      const repeatAfterStopped = evaluateLiveConvergenceGate(
        fx.repoDir,
        fx.env,
        { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs, onAsyncAudit: (s) => { hooks.push(s); } },
      );
      expect(repeatAfterStopped.allowed).toBe(true);
      expect(repeatAfterStopped.asyncAuditSignal?.triggered).toBe(false);
      expect(repeatAfterStopped.asyncAuditSignal?.already_emitted).toBe(true);
      expect(repeatAfterStopped.lines.some((l) => l.startsWith("CONVERGENCE_AUDIT_ADVISORY:"))).toBe(false);
      await Promise.resolve();
      expect(hooks.length).toBe(1);

      // 3e. Persisted async_audit_threshold_list_usd: null disables audit cleanly on live path
      fs.writeFileSync(stateFile, JSON.stringify({ lineage: { objective_id: "obj-disabled" }, pilot_config: { async_audit_threshold_list_usd: null } }) + "\n");
      const disabledCall = evaluateLiveConvergenceGate(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "5000" }, { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs });
      expect(disabledCall.allowed).toBe(true);
      expect(disabledCall.asyncAuditSignal).toBeNull();

      // 3f. Dual-cap tightening (Math.min of env & persisted) and non-positive persisted elapsed fail closed
      expect(resolveExplicitCostCap({ GSTACK_OBJECTIVE_MAX_COST_USD: "500" }, 200)).toEqual({ ok: true, maxCostUsd: 200 });
      expect(resolveExplicitCostCap({ GSTACK_OBJECTIVE_MAX_COST_USD: "100" }, 200)).toEqual({ ok: true, maxCostUsd: 100 });
      expect(resolveExplicitElapsedCap({ GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "12" }, 4)).toEqual({ ok: true, maxHours: 4, enforceRawWallClock: true });
      expect(resolveExplicitElapsedCap({ GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "2" }, 8)).toEqual({ ok: true, maxHours: 2, enforceRawWallClock: true });
      expect(resolveExplicitElapsedCap({}, 0)).toEqual({ ok: false, reason: "invalid_persisted_policy" });
      expect(resolveExplicitElapsedCap({}, -1)).toEqual({ ok: false, reason: "invalid_persisted_policy" });

      // 3g. Symlinked convergence-audit dir or marker path never follows/overwrites outside target
      const auditDir = path.join(fx.stateRoot, "projects", fx.slug, "convergence-audit");
      const outsideTarget = path.join(fx.root, "outside-audit-dir");
      fs.mkdirSync(outsideTarget, { recursive: true });
      fs.rmSync(auditDir, { recursive: true, force: true });
      fs.symlinkSync(outsideTarget, auditDir);
      fs.writeFileSync(stateFile, JSON.stringify({ lineage: { objective_id: "obj-symlink-dir" } }) + "\n");
      const symlinkDirCall = evaluateLiveConvergenceGate(
        fx.repoDir,
        { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "1050" },
        { summary: fx.readSummary(), ledger: fx.readLedger(), nowMs },
      );
      expect(symlinkDirCall.allowed).toBe(true);
      expect(fs.readdirSync(outsideTarget)).toEqual([]);
      fs.unlinkSync(auditDir);
    } finally {
      fx.cleanup();
    }
  }, 15_000);
});
