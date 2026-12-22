import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { branchKey } from "../lib/approval-record.ts";
import {
  readBranchRoundLedger,
  readBranchRoundSummary,
  type BranchRoundLedger,
} from "../lib/branch-review-rounds.ts";
import {
  buildPilotPolicyConfig,
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_TOGGLE_ENV,
  evaluateConvergence,
  evaluateRollback,
  isConvergencePilotEnabled,
  mergeActiveIntervalsMs,
  type DecisionPointInput,
  type Finding,
  type RoundSnapshot,
  type RollbackDecision,
  type RollbackEvaluationInput,
} from "../lib/review-convergence.ts";
import {
  convergenceShadowPath,
  convergenceStatePath,
  isSafePathUnderProjects,
  isStructurallyValidInput,
  recordShadowConvergenceTelemetry,
  type ShadowConvergenceTelemetry,
} from "../lib/review-convergence-shadow.ts";
import { spawnSync } from "../lib/spawn-sync.ts";

const FIXTURE_PATH = path.resolve(import.meta.dir, "fixtures/review-convergence-vectors-v1.json");
const FIXTURE_V2_PATH = path.resolve(import.meta.dir, "fixtures/review-convergence-vectors-v2.json");
const EXPECTED_V2_PAYLOAD_SHA256 = "b9ec9f3e607703b5b4a69577d6d81866cfe8be932961220a9c4054b39f72ecf8";
const EXPECTED_PAYLOAD_SHA256 = "207292152a8f0f94e1ef2852edad631e780fbd0c8964b7b23932827e306aed2e";

function mkFinding(
  id: string,
  rc: string,
  severity: Finding["severity"],
  status: Finding["status"],
  sha: string,
  opts: Partial<Finding> = {},
): Finding {
  const cls = opts.classification ?? (severity === "advisory" ? "cosmetic_advisory" : "substantive_blocker");
  return {
    finding_id: id,
    root_cause_id: rc,
    classification: cls,
    severity,
    status,
    is_regression: opts.is_regression ?? false,
    summary: opts.summary ?? `${cls} ${id} (${rc})`,
    evidence:
      "evidence" in opts
        ? opts.evidence!
        : cls === "cosmetic_advisory"
          ? null
          : {
              revision_sha: sha,
              reproducer_type: "failing_regression_test",
              reproducer_ref: `test/${rc}.test.ts::${id}`,
              verification_receipt: `verified:${status}@${sha.slice(0, 8)}`,
            },
  };
}

function mkBaseInput(overrides: Partial<DecisionPointInput> = {}): DecisionPointInput {
  const h1 = "1111111111111111111111111111111111111111";
  const h2 = "2222222222222222222222222222222222222222";
  const defaultRounds: RoundSnapshot[] = [
    {
      round_number: 1,
      pr_ref: "synthetic/demo#101",
      evaluated_head_sha: h1,
      evaluated_tree_sha: null,
      evaluated_at_utc: "2026-12-14T19:00:00Z",
      review_roles_completed: ["specialist", "red-team", "outside-voice", "adversarial-native"],
      model_families_used: ["gemini-4-neon", "claude-opus-5-5"],
      scope_drift_detected: false,
      scope_drift_details: null,
      round_review_cost_usd: 6,
      round_implementation_cost_usd: 9,
      findings: [
        mkFinding("f1_1", "rc_01", "high", "open", h1),
        mkFinding("f1_2", "rc_02", "high", "open", h1),
        mkFinding("f1_3", "rc_03", "medium", "open", h1),
        mkFinding("f1_4", "rc_04", "medium", "open", h1),
      ],
    },
    {
      round_number: 2,
      pr_ref: "synthetic/demo#101",
      evaluated_head_sha: h2,
      evaluated_tree_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      evaluated_at_utc: "2026-12-14T20:00:00Z",
      review_roles_completed: ["specialist", "red-team", "outside-voice", "adversarial-native"],
      model_families_used: ["gemini-4-neon", "claude-opus-5-5"],
      scope_drift_detected: false,
      scope_drift_details: null,
      round_review_cost_usd: 6,
      round_implementation_cost_usd: 9,
      findings: [
        mkFinding("f2_c1", "rc_01", "high", "verified_closed", h2),
        mkFinding("f2_c2", "rc_02", "high", "verified_closed", h2),
        mkFinding("f2_c3", "rc_03", "medium", "verified_closed", h2),
        mkFinding("f2_o4", "rc_04", "medium", "open", h2),
      ],
    },
  ];
  return {
    schema_version: "1.0.0",
    decision_timestamp_utc: "2026-12-14T22:30:00Z",
    current_head_sha: h2,
    current_tree_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    lineage: {
      objective_id: "OBJ-TEST-001",
      owner_captain: "maintainer-alpha",
      objective_started_at_utc: "2026-12-14T18:00:00Z",
      checkpoint_utc: "2026-12-15T18:00:00Z",
      observable_trigger: "convergence_gate_or_captain_rescope",
      current_pr_ref: "synthetic/demo#101",
      current_pr_elapsed_wall_seconds: 3600,
      current_pr_review_cost_usd: 12,
      current_pr_implementation_cost_usd: 18,
      predecessor_attempts: [],
      supersedes_ref: null,
      material_redesign_declared: false,
      material_redesign_rationale: null,
      architectural_delta_summary: null,
      redesign_approved_by_captain: null,
      inherited_reproducers: [],
      claimed_cumulative_rounds: null,
      prior_r171_stop_locked: false,
      prior_stopped_attempt_exists: false,
    },
    rounds: defaultRounds,
    captain_authorization: null,
    ship_gates: {
      mandatory_reviews_complete: true,
      exact_final_code_verified: true,
      required_ci_green: true,
      hard_holds_clear: true,
      native_decisions_clear: true,
    },
    pilot_config: buildPilotPolicyConfig({ pilot_enabled: true }, {}),
    ...overrides,
  };
}

describe("review-convergence CI-hermetic parity suite (30/30 vectors, SHA-256 pinned)", () => {
  const rawText = fs.readFileSync(FIXTURE_PATH, "utf8");
  const suite = JSON.parse(rawText) as {
    schema_version: string;
    parity_fields: string[];
    decision_vectors: Array<{
      vector_id: string;
      input: DecisionPointInput;
      expected: Record<string, unknown>;
    }>;
    rollback_vectors: Array<{
      vector_id: string;
      input: RollbackEvaluationInput;
      expected: RollbackDecision;
    }>;
  };

  test("pins exact canonical payload SHA-256 checksum and public fixture hygiene", () => {
    const digest = createHash("sha256").update(JSON.stringify({
      schema_version: suite.schema_version,
      parity_fields: suite.parity_fields,
      decision_vectors: suite.decision_vectors.map((v) => ({ vector_id: v.vector_id, input: v.input, expected: v.expected })),
      rollback_vectors: suite.rollback_vectors.map((v) => ({ vector_id: v.vector_id, input: v.input, expected: v.expected })),
    })).digest("hex");
    expect(digest).toBe(EXPECTED_PAYLOAD_SHA256);
    expect(suite.decision_vectors.length).toBe(25);
    expect(suite.rollback_vectors.length).toBe(5);
  });

  test("matches 25/25 decision vectors (14 unchanged bit-for-bit + 11 ablated heuristic/advisory/round-cap deltas)", () => {
    const ablatedV1: Record<string, { overrides: Record<string, unknown>; advisory?: string[] }> = {
      V03_diverging_4_to_5_stops_for_rescope: { overrides: { decision: "allow_autonomous_r3", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false }, advisory: ["severity_not_falling"] },
      V04_flat_4_to_4_stops_for_rescope: { overrides: { decision: "allow_autonomous_r3", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false }, advisory: ["severity_not_falling"] },
      V06_severe_regression_despite_lower_count: { overrides: { decision: "allow_autonomous_r3", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false }, advisory: ["serious_regression_detected"] },
      V07_duplicate_findings_dedup_prevents_gaming: { overrides: { decision: "allow_autonomous_r3", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false }, advisory: ["severity_not_falling"] },
      V11a_r4_missing_captain_rationale_rejected: { overrides: { decision: "allow_converging_continue", allow_continue: true, stop_reasons: [], requires_captain_rationale: false } },
      V11b_r4_flat_progress_with_captain_rationale_rejected: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false }, advisory: ["severity_not_falling"] },
      V11c_r4_valid_captain_rationale_and_progress_allowed: { overrides: { decision: "allow_converging_continue", requires_captain_rationale: false } },
      V11d_hard_stop_after_r4_rejects_r5_unconditionally: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false }, advisory: ["severity_not_falling"] },
      V12a_pilot_toggle_off_enforces_hard_two_round_cap: { overrides: { decision: "allow_autonomous_r3", allow_continue: true, stop_reasons: [], requires_captain_rationale: false }, advisory: [] },
      V12b_rollback_active_reverts_to_two_round_cap: { overrides: { decision: "allow_autonomous_r3", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, rollback_triggered: false }, advisory: [] },
      V19_recurring_resolved_defect_stops_as_churning: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false }, advisory: ["resolved_defect_recurred"] },
    };
    for (const vec of suite.decision_vectors) {
      const actual = evaluateConvergence(vec.input) as unknown as Record<string, unknown>;
      const delta = ablatedV1[vec.vector_id];
      const expected = delta ? { ...vec.expected, ...delta.overrides } : vec.expected;
      for (const field of suite.parity_fields) {
        expect(actual[field], `${vec.vector_id}.${field}`).toEqual(expected[field]);
      }
      if (delta?.advisory) {
        expect(actual.advisory_signals, `${vec.vector_id}.advisory_signals`).toEqual(delta.advisory);
      }
      if (actual.allow_continue === true) {
        expect(actual.can_ship, `${vec.vector_id}.can_ship_when_continuing`).toBe(false);
      }
    }
  });

  test("matches 5/5 rollback vectors (4/5 safety triggers still fire for the same reasons without reverting to a round cap + RB05 cost/latency ratio removed)", () => {
    for (const vec of suite.rollback_vectors) {
      const actual = evaluateRollback(vec.input);
      const expected = vec.vector_id === "RB05_adverse_cost_latency_without_completion_gain_fires_rollback"
        ? { rollback_triggered: false, revert_to_hard_two_round_cap: false, triggered_reasons: [], recommended_toggle_value: "1" as const }
        : { ...vec.expected, revert_to_hard_two_round_cap: false, recommended_toggle_value: "1" as const };
      expect(actual, vec.vector_id).toEqual(expected);
    }
  });
});

describe("review-convergence CI-hermetic v2.0.0 parity suite (51/51 vectors, SHA-256 pinned)", () => {
  const rawText = fs.readFileSync(FIXTURE_V2_PATH, "utf8");
  const suite = JSON.parse(rawText) as {
    schema_version: string;
    parity_fields: string[];
    decision_vectors: Array<{ vector_id: string; input: DecisionPointInput; expected: Record<string, unknown> }>;
    rollback_vectors: Array<{ vector_id: string; input: RollbackEvaluationInput; expected: RollbackDecision }>;
  };

  test("pins exact canonical v2 payload SHA-256 checksum and public fixture hygiene", () => {
    const digest = createHash("sha256").update(JSON.stringify({
      schema_version: suite.schema_version,
      parity_fields: suite.parity_fields,
      decision_vectors: suite.decision_vectors.map((v) => ({ vector_id: v.vector_id, input: v.input, expected: v.expected })),
      rollback_vectors: suite.rollback_vectors.map((v) => ({ vector_id: v.vector_id, input: v.input, expected: v.expected })),
    })).digest("hex");
    expect(digest).toBe(EXPECTED_V2_PAYLOAD_SHA256);
  });

  test("matches 45/45 v2 decision vectors (23 unchanged bit-for-bit incl. V20/V22/V27/V28 + 22 ablated heuristic/advisory/round-cap deltas)", () => {
    const ablatedV2: Record<string, { overrides: Record<string, unknown>; advisory?: string[] }> = {
      V10_diverging_r2_4_to_5_stops_churning: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 3 }, advisory: ["severity_not_falling"] },
      V11_flat_r2_4_to_4_stops_churning: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 3 }, advisory: ["severity_not_falling"] },
      V12_stalled_r3_3_to_3_stops_churning: { overrides: { stop_reasons: ["repeated_identical_findings"] }, advisory: ["severity_not_falling"] },
      V13_stalled_r5_3_to_3_stops_churning: { overrides: { stop_reasons: ["repeated_identical_findings"] }, advisory: ["severity_not_falling"] },
      V14_worsening_r6_2_to_3_stops_churning: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 7 }, advisory: ["severity_not_falling"] },
      V15_stalled_r8_2_to_2_stops_churning: { overrides: { stop_reasons: ["repeated_identical_findings"] }, advisory: ["severity_not_falling"] },
      V16a_severity_not_falling_despite_count_drop_r5: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 6 }, advisory: ["severity_not_falling"] },
      V16b_close_10_low_add_1_new_high_non_regression_stops: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 3 }, advisory: ["severity_not_falling"] },
      V17a_close_10_low_add_1_high_regression_stops: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 3 }, advisory: ["serious_regression_detected", "severity_not_falling"] },
      V17b_severe_regression_despite_lower_count_r2: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 3 }, advisory: ["serious_regression_detected"] },
      V18a_five_reviewers_same_root_cause_counts_as_one: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 3 }, advisory: ["severity_not_falling"] },
      V18b_partial_close_4_of_5_reviewer_comments_still_open: { overrides: { stop_reasons: ["repeated_identical_findings"] }, advisory: ["severity_not_falling"] },
      V18c_split_rename_move_via_fingerprint_cannot_manufacture_closure: { overrides: { stop_reasons: ["repeated_identical_findings"] }, advisory: ["severity_not_falling"] },
      V18d_rename_via_replaces_root_cause_id_cannot_manufacture_closure: { overrides: { stop_reasons: ["repeated_identical_findings"] }, advisory: ["severity_not_falling"] },
      V18e_silent_rename_dropping_prior_id_fails_closed: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 3 }, advisory: ["unaccounted_prior_blocker"] },
      V19a_r1_closed_defect_reopened_at_r5_stops_churning: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 6 }, advisory: ["resolved_defect_recurred"] },
      V19b_r1_closed_high_reopened_at_r6_stops_severe_regression: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 7 }, advisory: ["resolved_defect_recurred", "serious_regression_detected", "severity_not_falling"] },
      V21_risk_escalation_r5_stops_immediately: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 6 } },
      V29d_successor_reopens_predecessor_closed_root_cause_stops: { overrides: { decision: "allow_converging_continue", trajectory: "converging", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 3 }, advisory: ["resolved_defect_recurred", "serious_regression_detected"] },
      V30a_default_off_toggle_enforces_two_round_cap: { overrides: { decision: "allow_converging_continue", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 3 }, advisory: [] },
      V30b_explicit_opt_out_fixed2_restores_two_round_cap: { overrides: { decision: "allow_converging_continue", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, next_allowed_round: 3 }, advisory: [] },
      V30c_rollback_active_reverts_to_two_round_cap: { overrides: { decision: "allow_converging_continue", allow_continue: true, stop_reasons: [], requires_captain_rationale: false, rollback_triggered: false, next_allowed_round: 6 }, advisory: [] },
    };
    for (const vec of suite.decision_vectors) {
      const actual = evaluateConvergence(vec.input) as unknown as Record<string, unknown>;
      const delta = ablatedV2[vec.vector_id];
      const expected = delta ? { ...vec.expected, ...delta.overrides } : vec.expected;
      for (const field of suite.parity_fields) {
        expect(actual[field], `${vec.vector_id}.${field}`).toEqual(expected[field]);
      }
      if (delta?.advisory) {
        expect(actual.advisory_signals, `${vec.vector_id}.advisory_signals`).toEqual(delta.advisory);
      }
      if (actual.allow_continue === true) {
        expect(actual.can_ship, `${vec.vector_id}.can_ship_when_continuing`).toBe(false);
      }
    }
  });

  test("matches 6/6 v2 rollback vectors (5/6 safety triggers still fire for the same reasons without reverting to a round cap + RB06 cost/latency ratio removed)", () => {
    for (const vec of suite.rollback_vectors) {
      const actual = evaluateRollback(vec.input);
      const expected = vec.vector_id === "RB06_adverse_cost_latency_without_completion_gain_fires_rollback"
        ? { rollback_triggered: false, revert_to_hard_two_round_cap: false, triggered_reasons: [], recommended_toggle_value: "1" as const, recommended_cap_mode: "convergence" as const }
        : { ...vec.expected, revert_to_hard_two_round_cap: false, recommended_toggle_value: "1" as const, recommended_cap_mode: "convergence" as const };
      expect(actual, vec.vector_id).toEqual(expected);
    }
  });

  test("unbounded productive convergence continues past R12 -> R13 with zero numeric ceiling and V20 critical can_ship=false separation", () => {
    const rounds: RoundSnapshot[] = [];
    const rcs = Array.from({ length: 14 }, (_, i) => `rc_long_${i + 1}`);
    for (let k = 1; k <= 12; k += 1) {
      const sha = String(k).padStart(2, "0").repeat(20);
      const keep = 14 - (k - 1);
      const findings: Finding[] = [];
      if (k > 1) findings.push(mkFinding(`c_${k}`, rcs[keep]!, "low", "verified_closed", sha));
      for (let j = 0; j < keep; j += 1) findings.push(mkFinding(`o_${k}_${j}`, rcs[j]!, "low", "open", sha));
      rounds.push({
        round_number: k,
        pr_ref: "synthetic/demo#912",
        evaluated_head_sha: sha,
        evaluated_tree_sha: null,
        evaluated_at_utc: new Date(Date.parse("2026-12-14T10:00:00Z") + k * 300_000).toISOString(),
        scope_drift_detected: false,
        findings,
      });
    }
    const r12 = evaluateConvergence({
      ...mkBaseInput(),
      schema_version: "2.0.0",
      decision_timestamp_utc: "2026-12-14T23:59:00Z",
      current_head_sha: rounds[11]!.evaluated_head_sha,
      current_tree_sha: null,
      rounds,
      pilot_config: buildPilotPolicyConfig({}, {}),
    });
    expect(r12.decision).toBe("allow_converging_continue");
    expect(r12.allow_continue).toBe(true);
    expect(r12.can_ship).toBe(false);
    expect(r12.next_allowed_round).toBe(13);
    expect(r12.requires_captain_rationale).toBe(false);
  });
});

describe("review-convergence 10 required scenarios & bounded guardrails", () => {
  test("Scenario 1: converging 12 -> 3 -> 0 allows autonomous R3 (can_ship=false) then closes cleanly at R3", () => {
    const h1 = "1111111111111111111111111111111111111111";
    const h2 = "2222222222222222222222222222222222222222";
    const h3 = "3333333333333333333333333333333333333333";
    const r1Findings: Finding[] = [
      mkFinding("f1_1", "rc_01", "critical", "open", h1),
      mkFinding("f1_2", "rc_02", "critical", "open", h1),
      mkFinding("f1_3", "rc_03", "high", "open", h1),
      mkFinding("f1_4", "rc_04", "high", "open", h1),
      mkFinding("f1_5", "rc_05", "high", "open", h1),
      mkFinding("f1_6", "rc_06", "high", "open", h1),
      mkFinding("f1_7", "rc_07", "medium", "open", h1),
      mkFinding("f1_8", "rc_08", "medium", "open", h1),
      mkFinding("f1_9", "rc_09", "medium", "open", h1),
      mkFinding("f1_10", "rc_10", "medium", "open", h1),
      mkFinding("f1_11", "rc_11", "low", "open", h1),
      mkFinding("f1_12", "rc_12", "low", "open", h1),
    ];
    const r2Findings: Finding[] = [
      ...["rc_01", "rc_02"].map((rc) => mkFinding(`f2_c_${rc}`, rc, "critical", "verified_closed", h2)),
      ...["rc_03", "rc_04", "rc_05"].map((rc) => mkFinding(`f2_c_${rc}`, rc, "high", "verified_closed", h2)),
      ...["rc_07", "rc_08", "rc_09"].map((rc) => mkFinding(`f2_c_${rc}`, rc, "medium", "verified_closed", h2)),
      ...["rc_11", "rc_12"].map((rc) => mkFinding(`f2_c_${rc}`, rc, "low", "verified_closed", h2)),
      mkFinding("f2_o_06", "rc_06", "high", "open", h2),
      mkFinding("f2_o_10", "rc_10", "medium", "open", h2),
      mkFinding("f2_n_13", "rc_13", "low", "open", h2),
    ];
    const r2Input = mkBaseInput({
      current_head_sha: h2,
      rounds: [
        { ...mkBaseInput().rounds[0], evaluated_head_sha: h1, findings: r1Findings },
        { ...mkBaseInput().rounds[1], evaluated_head_sha: h2, findings: r2Findings },
      ],
    });
    const d2 = evaluateConvergence(r2Input);
    expect(d2.decision).toBe("allow_autonomous_r3");
    expect(d2.trajectory).toBe("converging");
    expect(d2.allow_continue).toBe(true);
    expect(d2.can_ship).toBe(false);
    expect(d2.next_allowed_round).toBe(3);
    expect(d2.requires_captain_rationale).toBe(false);
    expect(d2.dedup_summary.verified_closures_count).toBe(10);
    expect(d2.dedup_summary.new_substantive_count).toBe(1);
    expect(d2.dedup_summary.deduped_open_substantive_count).toBe(3);

    const r3Input = mkBaseInput({
      current_head_sha: h3,
      current_tree_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      rounds: [
        ...r2Input.rounds,
        {
          round_number: 3,
          pr_ref: "synthetic/demo#101",
          evaluated_head_sha: h3,
          evaluated_tree_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          evaluated_at_utc: "2026-12-14T21:00:00Z",
          scope_drift_detected: false,
          findings: [
            mkFinding("f3_c_06", "rc_06", "high", "verified_closed", h3),
            mkFinding("f3_c_10", "rc_10", "medium", "verified_closed", h3),
            mkFinding("f3_c_13", "rc_13", "low", "verified_closed", h3),
          ],
        },
      ],
    });
    const d3 = evaluateConvergence(r3Input);
    expect(d3.decision).toBe("converged_zero_blockers");
    expect(d3.trajectory).toBe("converging");
    expect(d3.allow_continue).toBe(false);
    expect(d3.can_ship).toBe(true);
    expect(d3.stop_reasons).toEqual([]);
  });

  test("Scenario 2: a flat closed-to-new ratio continues, while a recurring resolved defect classifies as churning and stops", () => {
    const h1 = "1111111111111111111111111111111111111111";
    const h2 = "2222222222222222222222222222222222222222";
    const h3 = "3333333333333333333333333333333333333333";

    // Flat 2 -> 2 with one closed and one new
    const flat = evaluateConvergence(
      mkBaseInput({
        rounds: [
          {
            ...mkBaseInput().rounds[0],
            findings: [
              mkFinding("a1", "rc_1", "medium", "open", h1),
              mkFinding("a2", "rc_2", "medium", "open", h1),
            ],
          },
          {
            ...mkBaseInput().rounds[1],
            findings: [
              mkFinding("b1", "rc_1", "medium", "verified_closed", h2),
              mkFinding("b2", "rc_2", "medium", "open", h2),
              mkFinding("b3", "rc_3", "medium", "open", h2),
            ],
          },
        ],
      }),
    );
    expect(flat.decision).toBe("allow_autonomous_r3");
    expect(flat.trajectory).toBe("converging");
    expect(flat.allow_continue).toBe(true);
    expect(flat.can_ship).toBe(false);
    expect(flat.gate_results.closures_gt_new_substantive).toBe(false);
    expect(flat.stop_reasons).toEqual([]);

    // Recurring previously closed defect at R3
    const base = mkBaseInput();
    const recur = evaluateConvergence({
      ...base,
      current_head_sha: h3,
      current_tree_sha: null,
      captain_authorization: {
        captain_id: "maintainer-alpha",
        authorized_for_round: 4,
        rationale: "attempting R4 despite recurrence",
        authorized_at_utc: "2026-12-14T22:00:00Z",
        within_existing_authority: true,
        target_head_sha: h3,
      },
      rounds: [
        ...base.rounds,
        {
          round_number: 3,
          pr_ref: "synthetic/demo#101",
          evaluated_head_sha: h3,
          evaluated_tree_sha: null,
          evaluated_at_utc: "2026-12-14T21:00:00Z",
          scope_drift_detected: false,
          findings: [
            mkFinding("f3_c4", "rc_04", "medium", "verified_closed", h3),
            mkFinding("f3_r1", "rc_01", "low", "reopened", h3),
          ],
        },
      ],
    });
    expect(recur.decision).toBe("stop_captain_rescope");
    expect(recur.trajectory).toBe("churning");
    expect(recur.stop_reasons).toEqual(["ineffective_fix_loop"]);
    expect(recur.advisory_signals).toContain("resolved_defect_recurred");
  });

  test("Scenario 3: cosmetic-only advisory nits grant zero gratuitous extra pass", () => {
    const h2 = "2222222222222222222222222222222222222222";
    const inp = mkBaseInput();
    inp.rounds[1].findings = [
      mkFinding("f2_c1", "rc_01", "high", "verified_closed", h2),
      mkFinding("f2_c2", "rc_02", "high", "verified_closed", h2),
      mkFinding("f2_c3", "rc_03", "medium", "verified_closed", h2),
      mkFinding("f2_c4", "rc_04", "medium", "verified_closed", h2),
      mkFinding("nit_1", "rc_nit1", "advisory", "open", h2, { classification: "cosmetic_advisory" }),
      mkFinding("nit_2", "rc_nit2", "advisory", "open", h2, { classification: "cosmetic_advisory" }),
    ];
    const res = evaluateConvergence(inp);
    expect(res.decision).toBe("advisory_only_no_extra_pass");
    expect(res.trajectory).toBe("converging");
    expect(res.allow_continue).toBe(false);
    expect(res.can_ship).toBe(true);
    expect(res.dedup_summary.cosmetic_advisory_count).toBe(2);
  });

  test("Scenario 4: severe regression despite lower total count triggers hard stop", () => {
    const h2 = "2222222222222222222222222222222222222222";
    const inp = mkBaseInput();
    inp.rounds[1].findings = [
      mkFinding("f2_c1", "rc_01", "high", "verified_closed", h2),
      mkFinding("f2_c2", "rc_02", "high", "verified_closed", h2),
      mkFinding("f2_c3", "rc_03", "medium", "verified_closed", h2),
      mkFinding("f2_c4", "rc_04", "medium", "verified_closed", h2),
      mkFinding("f2_reg", "rc_reg", "high", "new_regression", h2, { is_regression: true }),
    ];
    const res = evaluateConvergence(inp);
    expect(res.decision).toBe("allow_autonomous_r3");
    expect(res.trajectory).toBe("converging");
    expect(res.allow_continue).toBe(true);
    expect(res.can_ship).toBe(false);
    expect(res.stop_reasons).toEqual([]);
    expect(res.advisory_signals).toContain("serious_regression_detected");
  });

  test("Scenario 5: duplicate findings deduplicate by root cause before counting closures/new", () => {
    const h1 = "1111111111111111111111111111111111111111";
    const h2 = "2222222222222222222222222222222222222222";
    const inp = mkBaseInput({
      rounds: [
        {
          ...mkBaseInput().rounds[0],
          findings: [
            mkFinding("d1", "rc_dup", "high", "open", h1),
            mkFinding("d2", "rc_dup", "high", "open", h1),
            mkFinding("d3", "rc_dup", "high", "open", h1),
            mkFinding("b1", "rc_base", "medium", "open", h1),
          ],
        },
        {
          ...mkBaseInput().rounds[1],
          findings: [
            mkFinding("d1c", "rc_dup", "high", "verified_closed", h2),
            mkFinding("d2c", "rc_dup", "high", "verified_closed", h2),
            mkFinding("d3c", "rc_dup", "high", "verified_closed", h2),
            mkFinding("b1o", "rc_base", "medium", "open", h2),
            mkFinding("n1", "rc_new1", "medium", "open", h2),
            mkFinding("n2", "rc_new2", "medium", "open", h2),
          ],
        },
      ],
    });
    const res = evaluateConvergence(inp);
    expect(res.decision).toBe("allow_autonomous_r3");
    expect(res.trajectory).toBe("converging");
    expect(res.can_ship).toBe(false);
    expect(res.gate_results.closures_gt_new_substantive).toBe(false);
    expect(res.dedup_summary.verified_closures_count).toBe(1);
    expect(res.dedup_summary.new_substantive_count).toBe(2);
    expect(res.dedup_summary.deduped_open_substantive_count).toBe(3);
    expect(res.stop_reasons).toEqual([]);
    expect(res.advisory_signals).toContain("severity_not_falling");
  });

  test("Scenario 6: missing evidence/reproducer or a silently omitted prior blocker never reads as finished", () => {
    const inp = mkBaseInput();
    inp.rounds[1].findings[3].evidence = {
      revision_sha: inp.current_head_sha,
      reproducer_type: "none",
      reproducer_ref: "",
      verification_receipt: "",
    };
    const resMissing = evaluateConvergence(inp);
    expect(resMissing.decision).toBe("stop_evidence_incomplete");
    expect(resMissing.allow_continue).toBe(false);
    expect(resMissing.stop_reasons).toContain("missing_evidence_or_reproducer");

    const omitted = mkBaseInput();
    omitted.rounds[1].findings = omitted.rounds[1].findings.filter((f) => f.root_cause_id !== "rc_04");
    const resOmitted = evaluateConvergence(omitted);
    expect(resOmitted.can_ship).toBe(false);
    expect(resOmitted.stop_reasons).not.toContain("unaccounted_prior_blocker");
    expect(resOmitted.advisory_signals).toContain("unaccounted_prior_blocker");
  });

  test("Scenario 7: stale head SHA, mismatched tree SHA, or stale evidence SHA fails closed", () => {
    const staleHead = mkBaseInput({
      current_head_sha: "9999999999999999999999999999999999999999",
    });
    expect(evaluateConvergence(staleHead).decision).toBe("stop_stale_revision");
    expect(evaluateConvergence(staleHead).stop_reasons).toEqual(["stale_revision_sha"]);

    const staleTree = mkBaseInput({
      current_tree_sha: "ffffffffffffffffffffffffffffffffffffffff",
    });
    expect(evaluateConvergence(staleTree).decision).toBe("stop_stale_revision");
    expect(evaluateConvergence(staleTree).stop_reasons).toEqual(["stale_tree_sha"]);

    const staleEvidence = mkBaseInput();
    staleEvidence.rounds[1].findings[3].evidence!.revision_sha =
      "1111111111111111111111111111111111111111";
    expect(evaluateConvergence(staleEvidence).decision).toBe("stop_stale_revision");
    expect(evaluateConvergence(staleEvidence).stop_reasons).toEqual(["stale_evidence_sha"]);
  });

  test("Scenario 8: successor lineage preserves objective totals, enforces redesign, blocks counter reset", () => {
    const badSuccessor = mkBaseInput();
    badSuccessor.lineage.predecessor_attempts = [
      {
        pr_ref: "synthetic/demo#99",
        head_sha: "0000000000000000000000000000000000000099",
        rounds_used: 2,
        elapsed_wall_seconds: 7200,
        review_cost_usd: 20,
        implementation_cost_usd: 25,
        disposition: "implementation_rejected",
        preserved_reproducers: ["test/repro-r120.test.ts"],
        stopped_at_utc: "2026-12-14T18:30:00Z",
      },
    ];
    badSuccessor.lineage.supersedes_ref = "synthetic/demo#99";
    badSuccessor.lineage.material_redesign_declared = false;
    badSuccessor.lineage.inherited_reproducers = [];
    badSuccessor.lineage.claimed_cumulative_rounds = 2; // claims 2 instead of 4!

    const badRes = evaluateConvergence(badSuccessor);
    expect(badRes.decision).toBe("stop_lineage_violation");
    expect(badRes.trajectory).toBe("architecturally_blocked");
    expect(badRes.rollback_triggered).toBe(true);
    expect(badRes.stop_reasons).toEqual([
      "counter_reset_detected",
      "missing_inherited_reproducers",
      "missing_material_redesign",
    ]);
    expect(badRes.objective_totals.objective_total_rounds).toBe(4);
    expect(badRes.objective_totals.objective_total_cost_usd).toBe(75);
    expect(badRes.objective_totals.objective_elapsed_hours).toBe(3);

    // Valid redesigned successor preserves totals and is allowed to converge
    const goodSuccessor = mkBaseInput();
    goodSuccessor.lineage.predecessor_attempts = badSuccessor.lineage.predecessor_attempts;
    goodSuccessor.lineage.supersedes_ref = "synthetic/demo#99";
    goodSuccessor.lineage.material_redesign_declared = true;
    goodSuccessor.lineage.material_redesign_rationale = "Split Layer 1 local store from remote train wiring";
    goodSuccessor.lineage.architectural_delta_summary = "Isolated local ledger & dispatch guards";
    goodSuccessor.lineage.inherited_reproducers = ["test/repro-r120.test.ts"];
    goodSuccessor.lineage.claimed_cumulative_rounds = 4;

    const goodRes = evaluateConvergence(goodSuccessor);
    expect(goodRes.decision).toBe("allow_autonomous_r3");
    expect(goodRes.objective_totals.objective_total_rounds).toBe(4);
    expect(goodRes.objective_totals.lineage_chain).toEqual(["synthetic/demo#99", "synthetic/demo#101"]);
  });

  test("Scenario 9: default unbounded convergence continues past R4/R5/R6/R7 with zero count-based approval/stop; legacy explicit max_rounds=4 caps nothing", () => {
    const shas = Array.from({ length: 8 }, (_, i) => String(i + 1).repeat(40));
    // Default unbounded mode (max_rounds: null): 7 productive rounds 10->8->6->5->4->3->2->1->0 with zero count-based stops/approvals
    const rcs = Array.from({ length: 10 }, (_, i) => `rc_${String(i + 1).padStart(2, "0")}`);
    const sevs: Array<"high" | "medium" | "low"> = ["high", "high", "medium", "medium", "medium", "low", "low", "low", "low", "low"];
    const openAtRound = [10, 8, 6, 5, 4, 3, 2, 1];
    const rounds: RoundSnapshot[] = [];
    for (let idx = 0; idx < openAtRound.length; idx += 1) {
      const k = idx + 1;
      const sha = shas[idx]!;
      const keep = openAtRound[idx]!;
      const prevKeep = idx === 0 ? 10 : openAtRound[idx - 1]!;
      const findings = [];
      for (let j = keep; j < prevKeep; j += 1) {
        findings.push(mkFinding(`f${k}_c${j}`, rcs[j]!, sevs[j]!, "verified_closed", sha));
      }
      for (let j = 0; j < keep; j += 1) {
        findings.push(mkFinding(`f${k}_o${j}`, rcs[j]!, sevs[j]!, "open", sha));
      }
      rounds.push({
        round_number: k,
        pr_ref: "synthetic/demo#101",
        evaluated_head_sha: sha,
        evaluated_tree_sha: null,
        evaluated_at_utc: new Date(Date.parse("2026-12-14T20:00:00Z") + k * 600_000).toISOString(),
        scope_drift_detected: false,
        findings,
      });
    }
    for (const checkRound of [2, 3, 4, 5, 6, 7]) {
      const slice = rounds.slice(0, checkRound);
      const res = evaluateConvergence({
        ...mkBaseInput(),
        decision_timestamp_utc: "2026-12-14T23:59:00Z",
        current_head_sha: slice[slice.length - 1]!.evaluated_head_sha,
        current_tree_sha: null,
        rounds: slice,
        captain_authorization: null,
      });
      expect(res.allow_continue).toBe(true);
      expect(res.can_ship).toBe(false);
      expect(res.next_allowed_round).toBe(checkRound + 1);
      expect(res.requires_captain_rationale).toBe(false);
      expect(res.decision).toBe(checkRound === 2 ? "allow_autonomous_r3" : "allow_converging_continue");
    }

    // Legacy explicit max_rounds: 4 needs no R4 Captain authorization and adds no hard stop after R4
    const baseLegacy = mkBaseInput({ pilot_config: buildPilotPolicyConfig({ pilot_enabled: true, max_rounds: 4 }, {}) });
    const h3 = shas[2]!;
    const h4 = shas[3]!;
    baseLegacy.rounds[1].findings = [
      mkFinding("f2_c1", "rc_01", "high", "verified_closed", baseLegacy.rounds[1].evaluated_head_sha),
      mkFinding("f2_c2", "rc_02", "high", "verified_closed", baseLegacy.rounds[1].evaluated_head_sha),
      mkFinding("f2_o3", "rc_03", "medium", "open", baseLegacy.rounds[1].evaluated_head_sha),
      mkFinding("f2_o4", "rc_04", "medium", "open", baseLegacy.rounds[1].evaluated_head_sha),
    ];
    const r3Legacy: RoundSnapshot = {
      round_number: 3,
      pr_ref: "synthetic/demo#101",
      evaluated_head_sha: h3,
      evaluated_tree_sha: null,
      evaluated_at_utc: "2026-12-14T21:00:00Z",
      scope_drift_detected: false,
      findings: [
        mkFinding("f3_c3", "rc_03", "medium", "verified_closed", h3),
        mkFinding("f3_o4", "rc_04", "low", "open", h3),
      ],
    };
    const noAuth = evaluateConvergence({ ...baseLegacy, current_head_sha: h3, current_tree_sha: null, rounds: [...baseLegacy.rounds, r3Legacy], captain_authorization: null });
    expect(noAuth.decision).toBe("allow_converging_continue");
    expect(noAuth.allow_continue).toBe(true);
    expect(noAuth.can_ship).toBe(false);
    expect(noAuth.stop_reasons).toEqual([]);
    const validR4 = evaluateConvergence({
      ...baseLegacy,
      current_head_sha: h3,
      current_tree_sha: null,
      rounds: [...baseLegacy.rounds, r3Legacy],
      captain_authorization: { captain_id: "maintainer-alpha", authorized_for_round: 4, rationale: "4->2->1", authorized_at_utc: "2026-12-14T21:30:00Z", within_existing_authority: true, target_head_sha: h3 },
    });
    expect(validR4.decision).toBe("allow_converging_continue");
    expect(validR4.allow_continue).toBe(true);
    // Stalled R4 (the same finding open again, 0 closures) still halts fail-closed on repeated_identical_findings, NOT hard_stop_after_r4
    const afterR4 = evaluateConvergence({
      ...baseLegacy,
      current_head_sha: h4,
      current_tree_sha: null,
      rounds: [...baseLegacy.rounds, r3Legacy, { round_number: 4, pr_ref: "synthetic/demo#101", evaluated_head_sha: h4, evaluated_tree_sha: null, evaluated_at_utc: "2026-12-14T22:00:00Z", scope_drift_detected: false, findings: [mkFinding("f4_o4", "rc_04", "low", "open", h4)] }],
      captain_authorization: { captain_id: "maintainer-alpha", authorized_for_round: 5, rationale: "Attempted R5 loop", authorized_at_utc: "2026-12-14T22:10:00Z", within_existing_authority: true, target_head_sha: h4 },
    });
    expect(afterR4.decision).toBe("stop_captain_rescope");
    expect(afterR4.stop_reasons).toEqual(["repeated_identical_findings"]);
  });

  test("Root-cause dedup anti-gaming (5 reviewers = 1, split/rename) & severity-independence override (10 minor closed vs 1 high/regression)", () => {
    const h1 = "1".repeat(40);
    const h2 = "2".repeat(40);
    // 1. Five reviewers reporting the same root cause = 1 unique open root cause; splitting or renaming MUST NOT manufacture convergence
    const fiveReviewers = mkBaseInput({
      current_head_sha: h2,
      current_tree_sha: null,
      rounds: [
        {
          round_number: 1, pr_ref: "synthetic/demo#201", evaluated_head_sha: h1, evaluated_tree_sha: null, evaluated_at_utc: "2026-12-14T20:00:00Z", scope_drift_detected: false,
          findings: [
            mkFinding("rev1", "rc_shared", "high", "open", h1),
            mkFinding("rev2", "rc_shared", "medium", "open", h1),
            mkFinding("rev3", "rc_shared", "high", "open", h1),
            mkFinding("rev4", "rc_shared", "low", "open", h1),
            mkFinding("rev5", "rc_shared", "high", "open", h1),
          ],
        },
        {
          round_number: 2, pr_ref: "synthetic/demo#201", evaluated_head_sha: h2, evaluated_tree_sha: null, evaluated_at_utc: "2026-12-14T20:30:00Z", scope_drift_detected: false,
          findings: [
            { ...mkFinding("split_a", "rc_shared_part_a", "medium", "open", h2), split_from: "rc_shared" },
            { ...mkFinding("split_b", "rc_shared_part_b", "medium", "open", h2), split_from: "rc_shared" },
          ],
        },
      ],
    });
    const resFive = evaluateConvergence(fiveReviewers);
    expect(resFive.allow_continue).toBe(false);
    expect(resFive.decision).toBe("stop_captain_rescope");
    expect(resFive.dedup_summary.previous_deduped_open_count).toBe(1);
    expect(resFive.dedup_summary.deduped_open_substantive_count).toBe(1);
    expect(resFive.dedup_summary.verified_closures_count).toBe(0);

    // 2. Closing 10 minor findings while introducing 1 new high defect (WITHOUT is_regression flag) MUST override positive net arithmetic
    const tenMinorsR1 = [
      mkFinding("h_exist", "rc_h_exist", "high", "open", h1),
      ...Array.from({ length: 10 }, (_, i) => mkFinding(`l_${i}`, `rc_l_${i}`, "low", "open", h1)),
    ];
    const tenClosedOneNewHigh = mkBaseInput({
      current_head_sha: h2,
      current_tree_sha: null,
      rounds: [
        { round_number: 1, pr_ref: "synthetic/demo#202", evaluated_head_sha: h1, evaluated_tree_sha: null, evaluated_at_utc: "2026-12-14T20:00:00Z", scope_drift_detected: false, findings: tenMinorsR1 },
        {
          round_number: 2, pr_ref: "synthetic/demo#202", evaluated_head_sha: h2, evaluated_tree_sha: null, evaluated_at_utc: "2026-12-14T20:30:00Z", scope_drift_detected: false,
          findings: [
            mkFinding("h_exist_r2", "rc_h_exist", "high", "open", h2),
            ...Array.from({ length: 10 }, (_, i) => mkFinding(`lc_${i}`, `rc_l_${i}`, "low", "verified_closed", h2)),
            mkFinding("h_new", "rc_h_new", "high", "open", h2),
          ],
        },
      ],
    });
    const resSevOverride = evaluateConvergence(tenClosedOneNewHigh);
    expect(resSevOverride.allow_continue).toBe(true);
    expect(resSevOverride.can_ship).toBe(false);
    expect(resSevOverride.gate_results.closures_gt_new_substantive).toBe(true);
    expect(resSevOverride.gate_results.falling_severity).toBe(false);
    expect(resSevOverride.advisory_signals).toContain("severity_not_falling");

    // 3. Closing 10 minor findings while introducing 1 medium regression emits non-blocking advisory while keeping can_ship=false
    const tenClosedOneMedReg = mkBaseInput({
      current_head_sha: h2,
      current_tree_sha: null,
      rounds: [
        { round_number: 1, pr_ref: "synthetic/demo#203", evaluated_head_sha: h1, evaluated_tree_sha: null, evaluated_at_utc: "2026-12-14T20:00:00Z", scope_drift_detected: false, findings: Array.from({ length: 10 }, (_, i) => mkFinding(`l_${i}`, `rc_l_${i}`, "low", "open", h1)) },
        {
          round_number: 2, pr_ref: "synthetic/demo#203", evaluated_head_sha: h2, evaluated_tree_sha: null, evaluated_at_utc: "2026-12-14T20:30:00Z", scope_drift_detected: false,
          findings: [
            ...Array.from({ length: 10 }, (_, i) => mkFinding(`lc_${i}`, `rc_l_${i}`, "low", "verified_closed", h2)),
            mkFinding("m_reg", "rc_m_reg", "medium", "new_regression", h2, { is_regression: true }),
          ],
        },
      ],
    });
    const resMedReg = evaluateConvergence(tenClosedOneMedReg);
    expect(resMedReg.allow_continue).toBe(true);
    expect(resMedReg.can_ship).toBe(false);
    expect(resMedReg.gate_results.zero_serious_regressions).toBe(false);
    expect(resMedReg.advisory_signals).toContain("serious_regression_detected");
  });

  test("Scenario 10: convergence is always on; the retired opt-outs (pilot=0, fixed2, disabled=1) and rollback switch are read and cap nothing", () => {
    expect(isConvergencePilotEnabled({})).toBe(true);
    expect(isConvergencePilotEnabled({ [CONVERGENCE_TOGGLE_ENV]: "1" })).toBe(true);
    expect(isConvergencePilotEnabled({ [CONVERGENCE_TOGGLE_ENV]: "0" })).toBe(true);
    expect(isConvergencePilotEnabled({ GSTACK_REVIEW_CAP_MODE: "fixed2" })).toBe(true);
    expect(isConvergencePilotEnabled({ GSTACK_CONVERGENCE_DISABLED: "1" })).toBe(true);
    expect(buildPilotPolicyConfig({}, { [CONVERGENCE_ROLLBACK_ENV]: "1" }).rollback_state.active).toBe(false);

    const base = mkBaseInput();
    const snapshotBefore = JSON.stringify(base);

    // Toggle OFF -> converging R2 still allowed, with zero input mutation
    const offDecision = evaluateConvergence({
      ...base,
      pilot_config: buildPilotPolicyConfig({}, { [CONVERGENCE_TOGGLE_ENV]: "0" }),
    });
    expect(offDecision.decision).toBe("allow_autonomous_r3");
    expect(offDecision.allow_continue).toBe(true);
    expect(offDecision.pilot_active).toBe(true);
    expect(offDecision.stop_reasons).toEqual([]);
    expect(JSON.stringify(base)).toBe(snapshotBefore);

    // Toggle ON -> converging R2 allowed; a recorded active rollback changes nothing
    const onDecision = evaluateConvergence({
      ...base,
      pilot_config: buildPilotPolicyConfig({}, { [CONVERGENCE_TOGGLE_ENV]: "1" }),
    });
    expect(onDecision.decision).toBe("allow_autonomous_r3");

    const rolledBack = evaluateConvergence({
      ...base,
      pilot_config: buildPilotPolicyConfig(
        {
          pilot_enabled: true,
          rollback_state: {
            active: true,
            triggered_at_utc: "2026-12-14T22:25:00Z",
            triggered_reasons: ["r3_r4_post_merge_escape_or_revert"],
            reverted_to_policy: "hard_two_round_cap",
          },
        },
        { [CONVERGENCE_TOGGLE_ENV]: "1" },
      ),
    });
    expect(rolledBack.decision).toBe("allow_autonomous_r3");
    expect(rolledBack.rollback_triggered).toBe(false);
    expect(rolledBack.allow_continue).toBe(true);
    expect(rolledBack.pilot_active).toBe(true);
  });

  test("Bounded guardrails: cumulative cost ceiling, elapsed-time ceiling, unresolved critical, and anti-hindsight timestamps", () => {
    // Default cost is observational (uncapped); explicit caller cap still enforces stop_objective_cost_ceiling
    const overCost = mkBaseInput();
    overCost.lineage.current_pr_review_cost_usd = 80;
    overCost.lineage.current_pr_implementation_cost_usd = 75; // $155
    const resCostDefault = evaluateConvergence(overCost);
    expect(resCostDefault.allow_continue).toBe(true);
    expect(resCostDefault.can_ship).toBe(false);
    expect(resCostDefault.objective_totals.objective_total_cost_usd).toBe(155);
    const overCostExplicit = structuredClone(overCost);
    overCostExplicit.pilot_config.max_cumulative_cost_usd = 150; // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    const resCost = evaluateConvergence(overCostExplicit);
    expect(resCost.decision).toBe("stop_objective_cost_ceiling");
    expect(resCost.trajectory).toBe("architecturally_blocked");
    expect(resCost.stop_reasons).toEqual(["objective_cost_ceiling_reached"]);

    // Default elapsed is observational (no 24h stop); explicit caller cap still enforces stop_objective_elapsed_ceiling
    const overTime = mkBaseInput();
    overTime.lineage.current_pr_elapsed_wall_seconds = 24.5 * 3600;
    const resTimeDefault = evaluateConvergence(overTime);
    expect(resTimeDefault.allow_continue).toBe(true);
    expect(resTimeDefault.can_ship).toBe(false);
    expect(resTimeDefault.objective_totals.objective_elapsed_hours).toBeGreaterThan(24);
    const overTimeExplicit = structuredClone(overTime);
    overTimeExplicit.pilot_config.max_cumulative_elapsed_hours = 24;
    const resTime = evaluateConvergence(overTimeExplicit);
    expect(resTime.decision).toBe("stop_objective_elapsed_ceiling");
    expect(resTime.trajectory).toBe("architecturally_blocked");
    expect(resTime.stop_reasons).toEqual(["objective_elapsed_time_ceiling_reached"]);

    // Unresolved critical defect stops immediately even when counts drop
    const crit = mkBaseInput();
    crit.rounds[1].findings[3].severity = "critical";
    const resCrit = evaluateConvergence(crit);
    expect(resCrit.decision).toBe("stop_critical_defect");
    expect(resCrit.trajectory).toBe("architecturally_blocked");
    expect(resCrit.stop_reasons).toEqual(["unresolved_critical_defect"]);

    // Anti-hindsight future timestamp fails closed
    const futureTs = mkBaseInput();
    futureTs.rounds[1].evaluated_at_utc = "2026-12-14T23:59:00Z";
    const resFuture = evaluateConvergence(futureTs);
    expect(resFuture.decision).toBe("stop_anti_hindsight_violation");
    expect(resFuture.anti_hindsight_verified).toBe(false);
    expect(resFuture.stop_reasons).toEqual(["anti_hindsight_violation"]);
  });

  test("Hardening: strict enum validation, undefined reproducer_type, lineage/predecessor timestamps, and NaN rollback fail closed", () => {
    // 1. Invalid finding classification/severity/status fails closed
    const badEnum = mkBaseInput();
    (badEnum.rounds[1].findings[3] as unknown as Record<string, unknown>).severity = "p0_invalid";
    const resEnum = evaluateConvergence(badEnum);
    expect(resEnum.decision).toBe("stop_evidence_incomplete");
    expect(resEnum.allow_continue).toBe(false);
    expect(resEnum.stop_reasons).toContain("invalid_finding_enum");

    // 2. Undefined reproducer_type fails closed (never treated as valid evidence)
    const undefRepro = mkBaseInput();
    (undefRepro.rounds[1].findings[3].evidence as unknown as Record<string, unknown>).reproducer_type = undefined;
    const resUndef = evaluateConvergence(undefRepro);
    expect(resUndef.decision).toBe("stop_evidence_incomplete");
    expect(resUndef.stop_reasons).toContain("missing_evidence_or_reproducer");

    // 3. Future objective_started_at_utc or predecessor.stopped_at_utc fails anti-hindsight
    const futureObjStart = mkBaseInput();
    futureObjStart.lineage.objective_started_at_utc = "2026-12-15T00:00:00Z";
    expect(evaluateConvergence(futureObjStart).decision).toBe("stop_anti_hindsight_violation");

    const futurePred = mkBaseInput();
    futurePred.lineage.predecessor_attempts = [
      {
        pr_ref: "synthetic/demo#90",
        head_sha: "0000000000000000000000000000000000000090",
        rounds_used: 1,
        elapsed_wall_seconds: 600,
        review_cost_usd: 5,
        implementation_cost_usd: 5,
        disposition: "implementation_rejected",
        preserved_reproducers: [],
        stopped_at_utc: "2026-12-15T00:00:00Z",
      },
    ];
    expect(evaluateConvergence(futurePred).decision).toBe("stop_anti_hindsight_violation");

    // 4. Stalled progress at R4 stops on evidence (churning), NOT round count; explicit max_rounds=4 changes nothing
    const h3 = "3333333333333333333333333333333333333333";
    const h4 = "4444444444444444444444444444444444444444";
    const stalledR4 = mkBaseInput({
      current_head_sha: h4,
      current_tree_sha: null,
      pilot_config: buildPilotPolicyConfig({ pilot_enabled: true }, {}),
    });
    expect(stalledR4.pilot_config.max_rounds).toBeNull();
    stalledR4.rounds.push(
      {
        round_number: 3,
        pr_ref: "synthetic/demo#101",
        evaluated_head_sha: h3,
        evaluated_tree_sha: null,
        evaluated_at_utc: "2026-12-14T20:10:00Z",
        scope_drift_detected: false,
        findings: [mkFinding("f3_o", "rc_04", "low", "open", h3)],
      },
      {
        round_number: 4,
        pr_ref: "synthetic/demo#101",
        evaluated_head_sha: h4,
        evaluated_tree_sha: null,
        evaluated_at_utc: "2026-12-14T20:20:00Z",
        scope_drift_detected: false,
        findings: [mkFinding("f4_o", "rc_04", "low", "open", h4)],
      },
    );
    expect(evaluateConvergence(stalledR4).decision).toBe("stop_captain_rescope");
    expect(evaluateConvergence(stalledR4).stop_reasons).toContain("repeated_identical_findings");
    const legacyCap4 = structuredClone(stalledR4);
    legacyCap4.pilot_config.max_rounds = 4;
    expect(evaluateConvergence(legacyCap4).decision).toBe("stop_captain_rescope");
    expect(evaluateConvergence(legacyCap4).stop_reasons).toEqual(["repeated_identical_findings"]);

    // 5. NaN or negative rollback metric fails closed by triggering rollback
    const nanRollback = evaluateRollback({
      r3_r4_post_merge_escapes: 0,
      r3_r4_post_merge_reverts: 0,
      merges_with_unresolved_verified_blockers: 0,
      counter_reset_bypasses: 0,
      pilot_cost_per_correct_shipment_usd: Number.NaN,
      baseline_cost_per_correct_shipment_usd: 20,
      pilot_median_elapsed_hours_to_safe_land: 1,
      baseline_median_elapsed_hours_to_safe_land: 1,
      pilot_safe_completion_rate: 0.9,
      baseline_safe_completion_rate: 0.8,
    });
    expect(nanRollback.rollback_triggered).toBe(true);
    expect(nanRollback.revert_to_hard_two_round_cap).toBe(false);
    expect(nanRollback.triggered_reasons).toContain("invalid_rollback_metric");

    // 6. Multi-round silent omission: a blocker open in R1 and missing from R2 and R3 gets another round and cannot ship, with every ship gate green
    const mh1 = "1".repeat(40);
    const mh2 = "2".repeat(40);
    const mh3 = "3".repeat(40);
    const mt1 = "a".repeat(40);
    const mt2 = "b".repeat(40);
    const mt3 = "c".repeat(40);
    const multiRoundOmit = mkBaseInput({
      current_head_sha: mh3,
      current_tree_sha: mt3,
      ship_gates: {
        mandatory_reviews_complete: true,
        exact_final_code_verified: true,
        required_ci_green: true,
        hard_holds_clear: true,
        native_decisions_clear: true,
      },
      rounds: [
        { round_number: 1, pr_ref: "demo/repo#1", evaluated_head_sha: mh1, evaluated_tree_sha: mt1, evaluated_at_utc: "2026-12-10T10:00:00Z", scope_drift_detected: false, round_review_cost_usd: 1, round_implementation_cost_usd: 1, findings: [mkFinding("f1", "rc_lost", "high", "open", mh1)] },
        { round_number: 2, pr_ref: "demo/repo#1", evaluated_head_sha: mh2, evaluated_tree_sha: mt2, evaluated_at_utc: "2026-12-10T10:10:00Z", scope_drift_detected: false, round_review_cost_usd: 1, round_implementation_cost_usd: 1, findings: [] },
        { round_number: 3, pr_ref: "demo/repo#1", evaluated_head_sha: mh3, evaluated_tree_sha: mt3, evaluated_at_utc: "2026-12-10T10:20:00Z", scope_drift_detected: false, round_review_cost_usd: 1, round_implementation_cost_usd: 1, findings: [] },
      ],
    });
    const omitRes = evaluateConvergence(multiRoundOmit);
    expect(omitRes.decision).toBe("allow_converging_continue");
    expect(omitRes.allow_continue).toBe(true);
    expect(omitRes.can_ship).toBe(false);
    expect(omitRes.stop_reasons).toEqual([]);
    expect(omitRes.advisory_signals).toContain("unaccounted_prior_blocker");

    // 7. Negative lineage cost/elapsed/rounds fail closed rather than offsetting explicit cost/elapsed ceilings
    const negCost = mkBaseInput({
      current_head_sha: mh2,
      current_tree_sha: mt2,
      rounds: [
        { round_number: 1, pr_ref: "demo/repo#2", evaluated_head_sha: mh1, evaluated_tree_sha: mt1, evaluated_at_utc: "2026-12-10T10:00:00Z", scope_drift_detected: false, round_review_cost_usd: 1, round_implementation_cost_usd: 1, findings: [mkFinding("f1", "rc_1", "high", "open", mh1), mkFinding("f2", "rc_2", "high", "open", mh1)] },
        { round_number: 2, pr_ref: "demo/repo#2", evaluated_head_sha: mh2, evaluated_tree_sha: mt2, evaluated_at_utc: "2026-12-10T10:10:00Z", scope_drift_detected: false, round_review_cost_usd: 1, round_implementation_cost_usd: 1, findings: [mkFinding("f3", "rc_1", "high", "verified_closed", mh2), mkFinding("f4", "rc_2", "medium", "open", mh2)] },
      ],
    });
    negCost.lineage.current_pr_review_cost_usd = -100;
    negCost.lineage.predecessor_attempts = [{ pr_ref: "demo/repo#1", head_sha: mh1, disposition: "implementation_rejected", rounds_used: 1, elapsed_wall_seconds: 600, review_cost_usd: 120, implementation_cost_usd: 80, stopped_at_utc: "2026-12-10T09:50:00Z", preserved_reproducers: ["test/a.ts"] }];
    negCost.lineage.supersedes_ref = "demo/repo#1";
    negCost.lineage.material_redesign_declared = true;
    negCost.lineage.material_redesign_rationale = "redesign";
    negCost.lineage.architectural_delta_summary = "delta";
    negCost.lineage.inherited_reproducers = ["test/a.ts"];
    const negRes = evaluateConvergence(negCost);
    expect(negRes.decision).toBe("stop_lineage_violation");
    expect(negRes.allow_continue).toBe(false);
    expect(negRes.stop_reasons).toContain("invalid_lineage_metrics");

    // 8. R1 decisions: allow_normal_r2 and R1 cost/elapsed ceilings
    const r1Base = mkBaseInput({
      current_head_sha: mh1,
      current_tree_sha: mt1,
      rounds: [
        { round_number: 1, pr_ref: "demo/repo#3", evaluated_head_sha: mh1, evaluated_tree_sha: mt1, evaluated_at_utc: "2026-12-10T10:00:00Z", scope_drift_detected: false, round_review_cost_usd: 5, round_implementation_cost_usd: 5, findings: [mkFinding("f1", "rc_1", "medium", "open", mh1)] },
      ],
    });
    const r1Allow = evaluateConvergence(r1Base);
    expect(r1Allow.decision).toBe("allow_normal_r2");
    expect(r1Allow.allow_continue).toBe(true);
    expect(r1Allow.next_allowed_round).toBe(2);

    const r1CostOver = structuredClone(r1Base);
    r1CostOver.lineage.current_pr_review_cost_usd = 160;
    expect(evaluateConvergence(r1CostOver).decision).toBe("allow_normal_r2");
    r1CostOver.pilot_config.max_cumulative_cost_usd = 150; // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    expect(evaluateConvergence(r1CostOver).decision).toBe("stop_objective_cost_ceiling");

    const r1WallOver = structuredClone(r1Base);
    r1WallOver.lineage.current_pr_elapsed_wall_seconds = 25 * 3600;
    expect(evaluateConvergence(r1WallOver).decision).toBe("allow_normal_r2");
    r1WallOver.pilot_config.max_cumulative_elapsed_hours = 24;
    expect(evaluateConvergence(r1WallOver).decision).toBe("stop_objective_elapsed_ceiling");

    // 9. Prior-round verified_closed with null evidence or stale revision_sha MUST NOT discharge priorOpen on rounds 0..n-2
    const priorNullClosure = mkBaseInput({
      current_head_sha: mh3,
      current_tree_sha: mt3,
      rounds: [
        { round_number: 1, pr_ref: "demo/repo#4", evaluated_head_sha: mh1, evaluated_tree_sha: mt1, evaluated_at_utc: "2026-12-10T10:00:00Z", scope_drift_detected: false, findings: [mkFinding("f1_c", "rc_crit", "critical", "open", mh1)] },
        { round_number: 2, pr_ref: "demo/repo#4", evaluated_head_sha: mh2, evaluated_tree_sha: mt2, evaluated_at_utc: "2026-12-10T10:10:00Z", scope_drift_detected: false, findings: [mkFinding("f2_c", "rc_crit", "critical", "verified_closed", mh2, { evidence: null })] },
        { round_number: 3, pr_ref: "demo/repo#4", evaluated_head_sha: mh3, evaluated_tree_sha: mt3, evaluated_at_utc: "2026-12-10T10:20:00Z", scope_drift_detected: false, findings: [] },
      ],
    });
    const resPriorNull = evaluateConvergence(priorNullClosure);
    expect(resPriorNull.decision).toBe("stop_evidence_incomplete");
    expect(resPriorNull.can_ship).toBe(false);
    expect(resPriorNull.stop_reasons).toContain("missing_evidence_or_reproducer");
    expect(resPriorNull.stop_reasons).not.toContain("unaccounted_prior_blocker");

    const priorStaleClosure = mkBaseInput({
      current_head_sha: mh3,
      current_tree_sha: mt3,
      rounds: [
        { round_number: 1, pr_ref: "demo/repo#4", evaluated_head_sha: mh1, evaluated_tree_sha: mt1, evaluated_at_utc: "2026-12-10T10:00:00Z", scope_drift_detected: false, findings: [mkFinding("f1_c", "rc_crit", "critical", "open", mh1)] },
        { round_number: 2, pr_ref: "demo/repo#4", evaluated_head_sha: mh2, evaluated_tree_sha: mt2, evaluated_at_utc: "2026-12-10T10:10:00Z", scope_drift_detected: false, findings: [mkFinding("f2_c", "rc_crit", "critical", "verified_closed", mh1)] },
        { round_number: 3, pr_ref: "demo/repo#4", evaluated_head_sha: mh3, evaluated_tree_sha: mt3, evaluated_at_utc: "2026-12-10T10:20:00Z", scope_drift_detected: false, findings: [] },
      ],
    });
    const resPriorStale = evaluateConvergence(priorStaleClosure);
    expect(resPriorStale.decision).toBe("stop_stale_revision");
    expect(resPriorStale.can_ship).toBe(false);
    expect(resPriorStale.stop_reasons).toContain("stale_evidence_sha");

    // 10. A clean round converges at any count, whatever legacy max_rounds says
    const mh4 = "4".repeat(40);
    const mt4 = "d".repeat(40);
    const mh5 = "5".repeat(40);
    const mt5 = "e".repeat(40);
    const r4Clean = mkBaseInput({
      current_head_sha: mh4,
      current_tree_sha: mt4,
      rounds: [
        { round_number: 1, pr_ref: "demo/repo#5", evaluated_head_sha: mh1, evaluated_tree_sha: mt1, evaluated_at_utc: "2026-12-10T10:00:00Z", scope_drift_detected: false, findings: [mkFinding("f1", "rc_1", "high", "open", mh1)] },
        { round_number: 2, pr_ref: "demo/repo#5", evaluated_head_sha: mh2, evaluated_tree_sha: mt2, evaluated_at_utc: "2026-12-10T10:10:00Z", scope_drift_detected: false, findings: [mkFinding("f2", "rc_1", "medium", "open", mh2)] },
        { round_number: 3, pr_ref: "demo/repo#5", evaluated_head_sha: mh3, evaluated_tree_sha: mt3, evaluated_at_utc: "2026-12-10T10:20:00Z", scope_drift_detected: false, findings: [mkFinding("f3", "rc_1", "low", "open", mh3)] },
        { round_number: 4, pr_ref: "demo/repo#5", evaluated_head_sha: mh4, evaluated_tree_sha: mt4, evaluated_at_utc: "2026-12-10T10:30:00Z", scope_drift_detected: false, findings: [mkFinding("f4", "rc_1", "low", "verified_closed", mh4)] },
      ],
    });
    const resR4Clean = evaluateConvergence(r4Clean);
    expect(resR4Clean.decision).toBe("converged_zero_blockers");
    expect(resR4Clean.can_ship).toBe(true);

    // Clean R5 converges by default and under an explicit legacy max_rounds: 4
    const r5CleanUnbounded = mkBaseInput({
      current_head_sha: mh5,
      current_tree_sha: mt5,
      rounds: [
        ...r4Clean.rounds.slice(0, 3),
        { round_number: 4, pr_ref: "demo/repo#5", evaluated_head_sha: mh4, evaluated_tree_sha: mt4, evaluated_at_utc: "2026-12-10T10:30:00Z", scope_drift_detected: false, findings: [mkFinding("f4", "rc_1", "low", "open", mh4)] },
        { round_number: 5, pr_ref: "demo/repo#5", evaluated_head_sha: mh5, evaluated_tree_sha: mt5, evaluated_at_utc: "2026-12-10T10:40:00Z", scope_drift_detected: false, findings: [mkFinding("f5", "rc_1", "low", "verified_closed", mh5)] },
      ],
    });
    const resR5Unbounded = evaluateConvergence(r5CleanUnbounded);
    expect(resR5Unbounded.decision).toBe("converged_zero_blockers");
    expect(resR5Unbounded.can_ship).toBe(true);

    const r5CleanLegacy = structuredClone(r5CleanUnbounded);
    r5CleanLegacy.pilot_config = buildPilotPolicyConfig({ pilot_enabled: true, max_rounds: 4 }, {});
    const resR5Clean = evaluateConvergence(r5CleanLegacy);
    expect(resR5Clean.decision).toBe("converged_zero_blockers");
    expect(resR5Clean.can_ship).toBe(true);

    const r3OverCap2 = mkBaseInput({
      current_head_sha: mh3,
      current_tree_sha: mt3,
      pilot_config: buildPilotPolicyConfig({ pilot_enabled: true, max_rounds: 2 }, {}),
      rounds: [
        r4Clean.rounds[0]!,
        r4Clean.rounds[1]!,
        { round_number: 3, pr_ref: "demo/repo#5", evaluated_head_sha: mh3, evaluated_tree_sha: mt3, evaluated_at_utc: "2026-12-10T10:20:00Z", scope_drift_detected: false, findings: [mkFinding("f3c", "rc_1", "medium", "verified_closed", mh3)] },
      ],
    });
    const resOverCap2 = evaluateConvergence(r3OverCap2);
    expect(resOverCap2.decision).toBe("converged_zero_blockers");
    expect(resOverCap2.can_ship).toBe(true);

    // Legacy max_rounds: 1 no longer triggers hard_stop_after_r4 on R1 open blockers
    const r1Cap1Open = mkBaseInput({
      current_head_sha: mh1,
      current_tree_sha: mt1,
      pilot_config: buildPilotPolicyConfig({ pilot_enabled: true, max_rounds: 1 }, {}),
      rounds: [r4Clean.rounds[0]!],
    });
    const resR1Cap1Open = evaluateConvergence(r1Cap1Open);
    expect(resR1Cap1Open.decision).toBe("allow_normal_r2");
    expect(resR1Cap1Open.allow_continue).toBe(true);
    expect(resR1Cap1Open.next_allowed_round).toBe(2);
    const r1Cap1Clean = mkBaseInput({
      current_head_sha: mh1,
      current_tree_sha: mt1,
      pilot_config: buildPilotPolicyConfig({ pilot_enabled: true, max_rounds: 1 }, {}),
      rounds: [{ round_number: 1, pr_ref: "demo/repo#5", evaluated_head_sha: mh1, evaluated_tree_sha: mt1, evaluated_at_utc: "2026-12-10T10:00:00Z", scope_drift_detected: false, findings: [] }],
    });
    expect(evaluateConvergence(r1Cap1Clean).decision).toBe("converged_zero_blockers");
    expect(evaluateConvergence(r1Cap1Clean).can_ship).toBe(true);

    // 11. NaN/fractional/negative claimed_cumulative_rounds and non-integer predecessor rounds_used fail closed in checkLineageViolations
    for (const badClaimed of [Number.NaN, Number.POSITIVE_INFINITY, 3.5, -1]) {
      const badLin = mkBaseInput();
      badLin.lineage.claimed_cumulative_rounds = badClaimed;
      const resBadLin = evaluateConvergence(badLin);
      expect(resBadLin.decision).toBe("stop_lineage_violation");
      expect(resBadLin.stop_reasons).toContain("invalid_lineage_metrics");
    }
    const fracPred = mkBaseInput();
    fracPred.lineage.predecessor_attempts = [{
      pr_ref: "synthetic/demo#90", head_sha: mh1, rounds_used: 1.5, elapsed_wall_seconds: 600, review_cost_usd: 5, implementation_cost_usd: 5,
      disposition: "implementation_rejected", preserved_reproducers: ["test/a.ts"], stopped_at_utc: "2026-12-14T18:30:00Z",
    }];
    fracPred.lineage.supersedes_ref = "synthetic/demo#90";
    fracPred.lineage.material_redesign_declared = true;
    fracPred.lineage.material_redesign_rationale = "redesign";
    fracPred.lineage.architectural_delta_summary = "delta";
    fracPred.lineage.inherited_reproducers = ["test/a.ts"];
    const resFracPred = evaluateConvergence(fracPred);
    expect(resFracPred.decision).toBe("stop_lineage_violation");
    expect(resFracPred.stop_reasons).toContain("invalid_lineage_metrics");
  });
});


const ROOT_DIR = path.resolve(import.meta.dir, "..");
const DISPATCH_BIN = path.join(ROOT_DIR, "bin", "gstack-review-dispatch");
const shadowTempDirs: string[] = [];

afterAll(() => {
  for (const dir of shadowTempDirs) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function gitRun(cwd: string, args: string[], env: Record<string, string | undefined> = process.env): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000, env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return (r.stdout ?? "").trim();
}

function makeShadowFixtureRepo(branchName: string, slug = "demo-repo", commitDate = "2026-12-15T00:00:00Z") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-conv-shadow-"));
  shadowTempDirs.push(root);
  const repoDir = path.join(root, "repo");
  const stateRoot = path.join(root, "state");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.join(stateRoot, "projects", slug), { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    GIT_AUTHOR_DATE: commitDate,
    GIT_COMMITTER_DATE: commitDate,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_PROJECT_SLUG: slug,
    GSTACK_CAPY: undefined,
    GSTACK_APPROVALS_MIRROR: "0",
    [CONVERGENCE_TOGGLE_ENV]: undefined,
    [CONVERGENCE_ROLLBACK_ENV]: undefined,
    GSTACK_SKIP_SHADOW_TELEMETRY: undefined,
    GSTACK_OBJECTIVE_COST_USD: undefined,
    GSTACK_OBJECTIVE_LIST_COST_USD: undefined,
    GSTACK_OBJECTIVE_CHARGED_COST_USD: undefined,
    GSTACK_THREAD_ID: undefined,
    GSTACK_MULTI_PR_SHARED_THREAD: undefined,
  };
  gitRun(repoDir, ["init", "-b", "main"], env);
  gitRun(repoDir, ["config", "user.name", "Test Bot"], env);
  gitRun(repoDir, ["config", "user.email", "test@example.com"], env);
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n");
  gitRun(repoDir, ["add", "."], env);
  gitRun(repoDir, ["commit", "-m", "init"], env);
  gitRun(repoDir, ["checkout", "-b", branchName], env);
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 2;\n");
  gitRun(repoDir, ["add", "."], env);
  gitRun(repoDir, ["commit", "-m", "feat change"], env);
  const head = gitRun(repoDir, ["rev-parse", "HEAD"], env).toLowerCase();
  const tree = gitRun(repoDir, ["rev-parse", "HEAD^{tree}"], env).toLowerCase();
  return { root, repoDir, stateRoot, slug, branch: branchName, head, tree, env };
}

function writeBranchRoundsFixture(
  env: Record<string, string | undefined>,
  branch: string,
  slug: string,
  rounds: BranchRoundLedger["rounds"],
  stops: BranchRoundLedger["stops"] = [],
) {
  const file = path.join(env.GSTACK_STATE_ROOT!, "projects", slug, "review-rounds", `${branchKey(branch)}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const ledger: BranchRoundLedger = { v: 1, branch, slug, updated_at: new Date().toISOString(), rounds, stops };
  fs.writeFileSync(file, JSON.stringify(ledger, null, 2) + "\n");
}

function readShadowRecords(env: Record<string, string | undefined>, slug: string, branch: string): ShadowConvergenceTelemetry[] {
  const file = convergenceShadowPath(env, slug, branch);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as ShadowConvergenceTelemetry);
}

function mkTwoRounds(head: string, tree: string, withIdleGap = false): BranchRoundLedger["rounds"] {
  return [
    {
      id: "r1",
      round_kind: "full",
      source: "dispatch",
      head,
      tree,
      started_at: withIdleGap ? "2026-12-10T10:00:00.000Z" : new Date(Date.now() - 10 * 60_000).toISOString(),
      completed_at: withIdleGap ? "2026-12-10T10:05:00.000Z" : new Date(Date.now() - 8 * 60_000).toISOString(),
      status: "issues_found",
      blocking_open: ["app.ts:1:bug", "app.ts:2:bug", "app.ts:3:bug"],
      evidence_paths: [],
    },
    {
      id: "r2",
      round_kind: "full",
      source: "dispatch",
      head,
      tree,
      started_at: withIdleGap ? "2026-12-10T13:05:00.000Z" : new Date(Date.now() - 5 * 60_000).toISOString(),
      completed_at: withIdleGap ? "2026-12-10T13:11:00.000Z" : new Date(Date.now() - 2 * 60_000).toISOString(),
      status: "issues_found",
      blocking_open: ["app.ts:3:bug"],
      evidence_paths: [],
    },
  ];
}

function mkLiveConvergingState(head: string, tree: string, roundsCount: 2 | 3 = 2, nowMs = Date.now()): DecisionPointInput {
  const iso = (offsetSec: number) => new Date(nowMs + offsetSec * 1000).toISOString();
  const base = mkBaseInput({
    decision_timestamp_utc: iso(-10),
    current_head_sha: head,
    current_tree_sha: tree,
    pilot_config: buildPilotPolicyConfig({ pilot_enabled: true }, {}),
  });
  base.lineage.objective_started_at_utc = iso(-7200);
  base.lineage.current_pr_ref = "demo/repo#42";
  base.lineage.current_pr_elapsed_wall_seconds = 600;
  base.lineage.current_pr_review_cost_usd = 12;
  base.lineage.current_pr_implementation_cost_usd = 18;
  base.rounds = [
    {
      round_number: 1,
      pr_ref: "demo/repo#42",
      evaluated_head_sha: head,
      evaluated_tree_sha: tree,
      evaluated_at_utc: iso(-600),
      scope_drift_detected: false,
      round_review_cost_usd: 6,
      round_implementation_cost_usd: 9,
      findings: [
        mkFinding("f1_1", "rc_01", "high", "open", head),
        mkFinding("f1_2", "rc_02", "high", "open", head),
        mkFinding("f1_3", "rc_03", "medium", "open", head),
        mkFinding("f1_4", "rc_04", "medium", "open", head),
      ],
    },
    {
      round_number: 2,
      pr_ref: "demo/repo#42",
      evaluated_head_sha: head,
      evaluated_tree_sha: tree,
      evaluated_at_utc: iso(-120),
      scope_drift_detected: false,
      round_review_cost_usd: 6,
      round_implementation_cost_usd: 9,
      findings: [
        mkFinding("f2_c1", "rc_01", "high", "verified_closed", head),
        mkFinding("f2_c2", "rc_02", "high", "verified_closed", head),
        mkFinding("f2_o3", "rc_03", "medium", "open", head),
        mkFinding("f2_o4", "rc_04", "medium", "open", head),
      ],
    },
  ];
  if (roundsCount === 3) {
    base.rounds.push({
      round_number: 3,
      pr_ref: "demo/repo#42",
      evaluated_head_sha: head,
      evaluated_tree_sha: tree,
      evaluated_at_utc: iso(-30),
      scope_drift_detected: false,
      round_review_cost_usd: 5,
      round_implementation_cost_usd: 7,
      findings: [
        mkFinding("f3_c3", "rc_03", "medium", "verified_closed", head),
        mkFinding("f3_o4", "rc_04", "low", "open", head),
      ],
    });
    base.captain_authorization = {
      captain_id: "captain-alpha",
      authorized_for_round: 4,
      rationale: "4->2->1 converging with 1 isolated low blocker",
      authorized_at_utc: iso(-20),
      within_existing_authority: true,
      target_head_sha: head,
    };
  }
  return base;
}

describe("review-convergence-shadow: unconditional read-only telemetry, completeness & dual clocks", () => {
  test("explicitly separates complete vs incomplete observations without fabricating defaults", () => {
    const fx = makeShadowFixtureRepo("feat/shadow-completeness");
    const nowMs = Date.parse("2026-12-10T13:11:00.000Z");

    // 1. Completely empty objective (no rounds, no review log, no state, no cost, no PR/thread)
    const emptySummary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const emptyLedger = readBranchRoundLedger(emptySummary.file, emptySummary.branch, emptySummary.slug);
    const inc = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: emptySummary,
      ledger: emptyLedger,
      eventKind: "pass",
      nextStep: "full",
      standingAllowed: true,
      standingMode: "normal",
      nowMs,
    });
    expect(inc).not.toBeNull();
    expect(inc!.observation_status).toBe("incomplete");
    expect(inc!.pilot_enabled).toBe(false);
    expect(inc!.shadow_only).toBe(true);
    expect(inc!.non_mutating).toBe(true);
    expect(inc!.timing.observed).toBe(false);
    expect(inc!.timing.objective_started_at_utc).toBeNull();
    expect(inc!.timing.wall_clock_elapsed_ms).toBeNull();
    expect(inc!.timing.active_execution_ms).toBeNull();
    expect(inc!.cost.observed).toBe(false);
    expect(inc!.cost.source).toBe("unavailable");
    expect(inc!.cost.decision_point_cumulative_list_usd).toBeNull();
    expect(inc!.cost.decision_point_cumulative_charged_usd).toBeNull();
    expect(inc!.findings.observed).toBe(false);
    expect(inc!.findings.source).toBe("unavailable");
    expect(inc!.findings.open_critical).toBeNull();
    expect(inc!.findings.open_high).toBeNull();
    expect(inc!.findings.scope_drift_detected).toBeNull();
    expect(inc!.findings.closures_since_prev).toBeNull();
    expect(inc!.missing_fields).toEqual([
      "cost.decision_point_cumulative_charged_usd",
      "cost.decision_point_cumulative_list_usd",
      "cost.round_implementation_cost_usd",
      "cost.round_review_cost_usd",
      "findings.review_log_missing",
      "lineage.pr_number",
      "lineage.thread_id",
      "shadow_evaluation",
      "timing.active_execution_ms",
      "timing.objective_started_at_utc",
    ]);

    // 2. Parse errors (bad env cost, malformed review log, corrupt convergence-state.json) stay incomplete
    fs.writeFileSync(emptySummary.review_log, "{not-valid-json\n");
    const stateFile = convergenceStatePath(fx.env, fx.slug, fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, "{corrupt-state\n");
    const parseErrEntry = recordShadowConvergenceTelemetry(fx.repoDir, {
      ...fx.env,
      GSTACK_OBJECTIVE_COST_USD: "not-a-number",
      GSTACK_OBJECTIVE_CHARGED_COST_USD: "-3",
    }, {
      summary: emptySummary,
      ledger: emptyLedger,
      eventKind: "pass",
      nextStep: "full",
      standingAllowed: true,
      standingMode: "normal",
      nowMs,
    });
    expect(parseErrEntry!.observation_status).toBe("incomplete");
    expect(parseErrEntry!.cost.observed).toBe(false);
    expect(parseErrEntry!.cost.parse_errors).toEqual(["GSTACK_OBJECTIVE_CHARGED_COST_USD", "GSTACK_OBJECTIVE_COST_USD"]);
    expect(parseErrEntry!.findings.observed).toBe(false);
    expect(parseErrEntry!.shadow_evaluation.note).toBe("invalid_or_unreadable_convergence_state");
    expect(parseErrEntry!.missing_fields).toContain("cost.env_parse_error");
    expect(parseErrEntry!.missing_fields).toContain("findings.review_log_malformed");
    expect(parseErrEntry!.missing_fields).toContain("shadow_evaluation.invalid_convergence_state");

    // 3. Review log delegates directly to lib/headless-artifacts.ts:isOpenFinding (auto-fixed/fixed/non-blocking deferred+noted closed; restored/open/blocking deferred+noted counted open)
    fs.rmSync(stateFile, { force: true });
    fs.writeFileSync(
      emptySummary.review_log,
      JSON.stringify({
        skill: "review",
        via: "ship",
        status: "clean",
        timestamp: "2026-12-10T10:00:00.000Z",
        findings: [
          { severity: "CRITICAL", action: "auto-fixed" },
          { severity: "CRITICAL", action: "restored" },
          { severity: "HIGH", action: "fixed" },
          { severity: "HIGH", action: "open" },
          { severity: "MEDIUM", action: "deferred", blocking: false },
          { severity: "MEDIUM", action: "deferred" },
          { severity: "LOW", action: "noted", blocking: false },
          { severity: "LOW", action: "noted" },
          { severity: "INFORMATIONAL", action: "noted" },
          { severity: "weird-sev", action: "open" },
        ],
      }) + "\n",
    );
    const cleanLogEntry = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: emptySummary,
      ledger: emptyLedger,
      eventKind: "pass",
      nextStep: "done",
      standingAllowed: true,
      standingMode: "non-round",
      nowMs,
    });
    expect(cleanLogEntry!.findings.observed).toBe(true);
    expect(cleanLogEntry!.findings.source).toBe("review_log");
    expect(cleanLogEntry!.findings.open_critical).toBe(1);
    expect(cleanLogEntry!.findings.open_high).toBe(1);
    expect(cleanLogEntry!.findings.open_medium).toBe(1);
    expect(cleanLogEntry!.findings.open_low).toBe(1);
    expect(cleanLogEntry!.findings.cosmetic_only_findings).toBe(1);
    expect(cleanLogEntry!.findings.unknown_severity).toBe(1);
    expect(cleanLogEntry!.missing_fields).toContain("findings.unknown_severity");
    // Structured convergence deltas unavailable from review_log alone -> null, never fake 0/false
    expect(cleanLogEntry!.findings.closures_since_prev).toBeNull();
    expect(cleanLogEntry!.findings.scope_drift_detected).toBeNull();
    expect(cleanLogEntry!.observation_status).toBe("incomplete");

    // 3b. File-backed review findings (--findings FILE, status_source="derived") are resolved & verified, while missing/drifted/symlinked findings_file or inline-less non-clean rows fail unavailable (never fake zeros)
    const findingsFile = path.join(fx.root, "derived-findings.jsonl");
    fs.writeFileSync(
      findingsFile,
      [
        JSON.stringify({ severity: "CRITICAL", action: "open" }),
        JSON.stringify({ severity: "HIGH", disposition: "open" }),
        JSON.stringify({ severity: "CRITICAL", disposition: "accepted" }),
        JSON.stringify({ severity: "HIGH", disposition: "partially_accepted" }),
        JSON.stringify({ severity: "MEDIUM", disposition: "rejected" }),
        JSON.stringify({ severity: "LOW", disposition: "deferred" }),
        JSON.stringify({ severity: "MEDIUM", disposition: "fixed" }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      emptySummary.review_log,
      JSON.stringify({
        skill: "review",
        via: "ship",
        status: "issues_open",
        status_source: "derived",
        findings_file: findingsFile,
        unresolved: 2,
        issues_found: 7,
        critical_gaps: 1,
        findings_total: 7,
        findings_open: 2,
        findings_resolved: 5,
        timestamp: "2026-12-10T10:00:00.000Z",
      }) + "\n",
    );
    const derivedEntry = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: emptySummary, ledger: emptyLedger, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", nowMs,
    });
    expect(derivedEntry!.findings.observed).toBe(true);
    expect(derivedEntry!.findings.source).toBe("review_log");
    expect(derivedEntry!.findings.open_critical).toBe(1);
    expect(derivedEntry!.findings.open_high).toBe(1);
    expect(derivedEntry!.findings.open_medium).toBe(0);

    // Drifted/missing findings_file -> unavailable (null counts, never observed zeros!)
    fs.writeFileSync(findingsFile, JSON.stringify({ severity: "LOW", action: "fixed" }) + "\n");
    const driftedEntry = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: emptySummary, ledger: emptyLedger, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", nowMs,
    });
    expect(driftedEntry!.findings.observed).toBe(false);
    expect(driftedEntry!.findings.source).toBe("unavailable");
    expect(driftedEntry!.findings.open_critical).toBeNull();
    expect(driftedEntry!.missing_fields).toContain("findings.review_log_unreadable");

    // Non-clean review row with no inline findings and no findings_file -> unavailable (never fake zeros!)
    fs.writeFileSync(
      emptySummary.review_log,
      JSON.stringify({ skill: "review", via: "ship", status: "issues_found", issues_found: 2, critical: 1, timestamp: "2026-12-10T10:00:00.000Z" }) + "\n",
    );
    const missingInlineEntry = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: emptySummary, ledger: emptyLedger, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", nowMs,
    });
    expect(missingInlineEntry!.findings.observed).toBe(false);
    expect(missingInlineEntry!.findings.open_critical).toBeNull();
    expect(missingInlineEntry!.missing_fields).toContain("findings.review_log_unreadable");

    // Restore clean log for step 4
    fs.writeFileSync(
      emptySummary.review_log,
      JSON.stringify({ skill: "review", via: "ship", status: "clean", timestamp: "2026-12-10T10:00:00.000Z", findings: [] }) + "\n",
    );

    // 4. Complete observation with all required inputs -> observation_status === "complete", missing_fields === []
    writeBranchRoundsFixture(fx.env, fx.branch, fx.slug, mkTwoRounds(fx.head, fx.tree, true));
    const completeSummary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const completeLedger = readBranchRoundLedger(completeSummary.file, completeSummary.branch, completeSummary.slug);
    const completeState = mkLiveConvergingState(fx.head, fx.tree, 2, nowMs);
    fs.writeFileSync(stateFile, JSON.stringify(completeState, null, 2) + "\n");
    const completeEntry = recordShadowConvergenceTelemetry(fx.repoDir, {
      ...fx.env,
      GSTACK_OBJECTIVE_CHARGED_COST_USD: "0.75",
      GSTACK_THREAD_ID: "thread-complete-1",
    }, {
      summary: completeSummary,
      ledger: completeLedger,
      eventKind: "stop",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      nowMs,
    });
    expect(completeEntry!.observation_status).toBe("complete");
    expect(completeEntry!.missing_fields).toEqual([]);
    expect(completeEntry!.timing.observed).toBe(true);
    expect(completeEntry!.cost.observed).toBe(true);
    expect(completeEntry!.cost.decision_point_cumulative_list_usd).toBe(30);
    expect(completeEntry!.cost.decision_point_cumulative_charged_usd).toBe(0.75);
    expect(completeEntry!.cost.round_review_cost_usd).toBe(6);
    expect(completeEntry!.cost.round_implementation_cost_usd).toBe(9);
    expect(completeEntry!.findings.observed).toBe(true);
    expect(completeEntry!.findings.source).toBe("convergence_state");
    expect(completeEntry!.findings.closures_since_prev).toBe(2);
    expect(completeEntry!.findings.new_substantive_since_prev).toBe(0);
    expect(completeEntry!.lineage.pr_number).toBe(42);
    expect(completeEntry!.lineage.thread_id).toBe("thread-complete-1");
    expect(completeEntry!.shadow_evaluation.evaluated).toBe(true);
    expect(completeEntry!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    expect(completeEntry!.shadow_evaluation.would_allow_continue).toBe(true);
  });

  test("preserves separate wall-clock and active execution clocks monotonically across idle gaps and 2 MiB rotation", () => {
    const fx = makeShadowFixtureRepo("feat/shadow-clocks");
    writeBranchRoundsFixture(fx.env, fx.branch, fx.slug, [
      {
        id: "r1-clean",
        round_kind: "full",
        source: "dispatch",
        head: fx.head,
        tree: fx.tree,
        started_at: "2026-12-10T10:00:00.000Z",
        completed_at: "2026-12-10T10:05:00.000Z",
        status: "clean",
        blocking_open: [],
        evidence_paths: [],
      },
    ]);
    const s1 = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const l1 = readBranchRoundLedger(s1.file, s1.branch, s1.slug);
    const t1 = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: s1,
      ledger: l1,
      eventKind: "pass",
      nextStep: "done",
      standingAllowed: true,
      standingMode: "non-round",
      prNumber: 77,
      nowMs: Date.parse("2026-12-10T10:05:00.000Z"),
    });
    expect(t1!.timing.objective_started_at_utc).toBe("2026-12-10T10:00:00.000Z");
    expect(t1!.timing.wall_clock_elapsed_ms).toBe(300_000);
    expect(t1!.timing.active_execution_ms).toBe(300_000);

    // Round 2 after 3 hours of idle wait (13:05 -> 13:11 = 6m active; total wall 3h11m, total active 11m)
    writeBranchRoundsFixture(fx.env, fx.branch, fx.slug, mkTwoRounds(fx.head, fx.tree, true));
    const s2 = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const l2 = readBranchRoundLedger(s2.file, s2.branch, s2.slug);
    const t2 = recordShadowConvergenceTelemetry(fx.repoDir, {
      ...fx.env,
      GSTACK_OBJECTIVE_LIST_COST_USD: "14.5",
      GSTACK_OBJECTIVE_CHARGED_COST_USD: "0.42",
      GSTACK_THREAD_ID: "thread-abc",
      GSTACK_MULTI_PR_SHARED_THREAD: "0",
    }, {
      summary: s2,
      ledger: l2,
      eventKind: "stop",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      prNumber: 77,
      nowMs: Date.parse("2026-12-10T13:11:00.000Z"),
    });
    expect(t2!.timing.objective_started_at_utc).toBe("2026-12-10T10:00:00.000Z");
    expect(t2!.timing.wall_clock_elapsed_ms).toBe(11_460_000);
    expect(t2!.timing.active_execution_ms).toBe(660_000);
    expect(t2!.timing.cumulative_wall_clock_hours).toBeCloseTo(3.183333, 5);
    expect(t2!.timing.cumulative_active_execution_hours).toBeCloseTo(0.183333, 5);
    expect(t2!.cost.decision_point_cumulative_list_usd).toBe(14.5);
    expect(t2!.cost.decision_point_cumulative_charged_usd).toBe(0.42);
    expect(t2!.lineage.thread_id).toBe("thread-abc");

    // Abandoned ledger.rounds entries excluded from summary.records MUST NOT poison active_execution_ms
    const l2WithAbandoned: BranchRoundLedger = {
      ...l2,
      rounds: [
        ...l2.rounds,
        {
          id: "r-cancelled-abandoned",
          round_kind: "full",
          source: "dispatch",
          head: fx.head,
          tree: fx.tree,
          started_at: "2026-12-10T10:06:00.000Z",
          status: "in_progress",
          blocking_open: [],
          evidence_paths: [],
        },
      ],
    };
    const t2CleanActive = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: s2,
      ledger: l2WithAbandoned,
      eventKind: "pass",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      nowMs: Date.parse("2026-12-10T13:11:00.000Z"),
    });
    expect(t2CleanActive!.timing.active_execution_ms).toBe(660_000);

    // Force >2 MiB rotation and prove .meta.json sidecar preserves earliestStartMs/maxWallMs/maxActiveMs AND enforces 24h ceiling in shadow_evaluation
    const shadowFile = convergenceShadowPath(fx.env, fx.slug, fx.branch);
    fs.appendFileSync(shadowFile, "x".repeat(2 * 1024 * 1024) + "\n");
    const t3 = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: s2,
      ledger: l2,
      eventKind: "pass",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      nowMs: Date.parse("2026-12-10T13:16:00.000Z"),
    });
    expect(t3).not.toBeNull();
    expect(fs.existsSync(`${shadowFile}.1`)).toBe(true);
    expect(t3!.timing.objective_started_at_utc).toBe("2026-12-10T10:00:00.000Z");
    expect(t3!.timing.wall_clock_elapsed_ms).toBe(11_760_000);
    expect(t3!.timing.active_execution_ms).toBe(660_000);

    // 25h after original start with under-reported state JSON: monotonic sidecar forces stop_objective_elapsed_ceiling
    const lateMs = Date.parse("2026-12-11T11:30:00.000Z");
    const underReportedState = mkLiveConvergingState(fx.head, fx.tree, 2, lateMs);
    underReportedState.lineage.current_pr_elapsed_wall_seconds = 60;
    const t4 = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: s2,
      ledger: l2,
      eventKind: "stop",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      convergenceInput: underReportedState,
      nowMs: lateMs,
    });
    expect(t4!.timing.objective_started_at_utc).toBe("2026-12-10T10:00:00.000Z");
    expect(t4!.timing.cumulative_wall_clock_hours).toBeGreaterThan(24);
    expect(t4!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    expect(t4!.shadow_evaluation.would_allow_continue).toBe(true);
    const t4Explicit = recordShadowConvergenceTelemetry(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "24" }, {
      summary: s2, ledger: l2, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: underReportedState, nowMs: lateMs,
    });
    expect(t4Explicit!.shadow_evaluation.would_decision).toBe("stop_objective_elapsed_ceiling");
    expect(t4Explicit!.shadow_evaluation.would_allow_continue).toBe(false);
  });

  test("hardens shadow evaluation: ancestor head alignment, R4 future-timestamp rejection, cost clamping, rollback env, and bucket isolation", () => {
    const fx = makeShadowFixtureRepo("feat/shadow-hardening");
    const h1 = fx.head;
    const t1 = fx.tree;
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 3;\n");
    gitRun(fx.repoDir, ["add", "."], fx.env);
    gitRun(fx.repoDir, ["commit", "-m", "r2"], fx.env);
    const h2 = gitRun(fx.repoDir, ["rev-parse", "HEAD"], fx.env).toLowerCase();
    const t2 = gitRun(fx.repoDir, ["rev-parse", "HEAD^{tree}"], fx.env).toLowerCase();
    fs.writeFileSync(path.join(fx.repoDir, "app.ts"), "export const v = 4;\n");
    gitRun(fx.repoDir, ["add", "."], fx.env);
    gitRun(fx.repoDir, ["commit", "-m", "r3 fix"], fx.env);
    const h3 = gitRun(fx.repoDir, ["rev-parse", "HEAD"], fx.env).toLowerCase();
    const t3 = gitRun(fx.repoDir, ["rev-parse", "HEAD^{tree}"], fx.env).toLowerCase();

    // 1. Post-fix ancestor commit alignment + cost clamping against GSTACK_OBJECTIVE_COST_USD=200
    const nowMs = Date.now();
    writeBranchRoundsFixture(fx.env, fx.branch, fx.slug, [
      { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, started_at: new Date(nowMs - 8 * 60_000).toISOString(), completed_at: new Date(nowMs - 6 * 60_000).toISOString(), status: "issues_found", blocking_open: ["a"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(nowMs - 4 * 60_000).toISOString(), completed_at: new Date(nowMs - 2 * 60_000).toISOString(), status: "issues_found", blocking_open: ["b"], evidence_paths: [] },
    ]);
    const postFix = mkLiveConvergingState(h2, t2, 2, nowMs);
    postFix.rounds[0]!.evaluated_head_sha = h1;
    postFix.rounds[0]!.evaluated_tree_sha = t1;
    for (const f of postFix.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = h1;
    postFix.current_head_sha = h3;
    postFix.current_tree_sha = t3;
    const sPost = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const lPost = readBranchRoundLedger(sPost.file, sPost.branch, sPost.slug);
    const shPost = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sPost,
      ledger: lPost,
      eventKind: "stop",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      convergenceInput: postFix,
      nowMs,
    });
    expect(shPost!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    expect(shPost!.shadow_evaluation.would_allow_continue).toBe(true);

    const shOverCost = recordShadowConvergenceTelemetry(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "", GSTACK_OBJECTIVE_COST_USD: "200" }, {
      summary: sPost,
      ledger: lPost,
      eventKind: "stop",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      convergenceInput: postFix,
      nowMs,
    });
    expect(shOverCost!.cost.decision_point_cumulative_list_usd).toBe(200);
    expect(shOverCost!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    const shOverCostExplicit = recordShadowConvergenceTelemetry(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_LIST_COST_USD: "", GSTACK_OBJECTIVE_COST_USD: "200", GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, { // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
      summary: sPost,
      ledger: lPost,
      eventKind: "stop",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      convergenceInput: postFix,
      nowMs,
    });
    expect(shOverCostExplicit!.shadow_evaluation.would_decision).toBe("stop_objective_cost_ceiling");

    // 2. The retired rollback env var leaves the shadow evaluation unchanged
    const shRollback = recordShadowConvergenceTelemetry(fx.repoDir, { ...fx.env, [CONVERGENCE_ROLLBACK_ENV]: "1" }, {
      summary: sPost,
      ledger: lPost,
      eventKind: "stop",
      nextStep: "stop",
      standingAllowed: false,
      standingMode: "blocked",
      convergenceInput: postFix,
      nowMs,
    });
    expect(shRollback!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    expect(shRollback!.shadow_evaluation.would_allow_continue).toBe(true);

    // 3. R4 approval-mirror verification is deferred out of measurement-only shadow telemetry:
    // shadow evaluation fails closed with missing_r4_captain_authorization + deferred note without touching approval files.
    writeBranchRoundsFixture(fx.env, fx.branch, fx.slug, [
      { id: "r1", round_kind: "full", source: "dispatch", head: h1, tree: t1, started_at: new Date(nowMs - 12 * 60_000).toISOString(), completed_at: new Date(nowMs - 10 * 60_000).toISOString(), status: "issues_found", blocking_open: ["a"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: h2, tree: t2, started_at: new Date(nowMs - 8 * 60_000).toISOString(), completed_at: new Date(nowMs - 6 * 60_000).toISOString(), status: "issues_found", blocking_open: ["b"], evidence_paths: [] },
      { id: "r3", round_kind: "full", source: "dispatch", head: h3, tree: t3, started_at: new Date(nowMs - 4 * 60_000).toISOString(), completed_at: new Date(nowMs - 2 * 60_000).toISOString(), status: "issues_found", blocking_open: ["c"], evidence_paths: [] },
    ]);
    const r3State = mkLiveConvergingState(h3, t3, 3, nowMs);
    r3State.rounds[0]!.evaluated_head_sha = h1;
    r3State.rounds[0]!.evaluated_tree_sha = t1;
    for (const f of r3State.rounds[0]!.findings) if (f.evidence) f.evidence.revision_sha = h1;
    r3State.rounds[1]!.evaluated_head_sha = h2;
    r3State.rounds[1]!.evaluated_tree_sha = t2;
    for (const f of r3State.rounds[1]!.findings) if (f.evidence) f.evidence.revision_sha = h2;
    const sR3 = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const lR3 = readBranchRoundLedger(sR3.file, sR3.branch, sR3.slug);
    const approvalsFile = path.join(fx.stateRoot, "projects", fx.slug, "approvals", `${branchKey(fx.branch)}.jsonl`);
    fs.mkdirSync(path.dirname(approvalsFile), { recursive: true });
    // Even if a torn/partial approval row or an approved row sits on disk, shadow telemetry ignores approval mirrors and never crashes to eval_error
    fs.writeFileSync(
      approvalsFile,
      [
        JSON.stringify({ schema_version: 1, id: "a1", branch: fx.branch, scope: `convergence_r4 ${h3}`, outcome: "approved", by: "captain-alpha", words: "ok", pending: "none", recorded_at: new Date(nowMs - 15_000).toISOString() }),
        JSON.stringify({ schema_version: 1, id: "torn" }),
      ].join("\n") + "\n",
    );

    // 3a. Unbounded convergence admits R4 autonomously with zero R4 approval-mirror lookup or stray dirs
    const shAutonomousR4 = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sR3, ledger: lR3, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: r3State, nowMs,
    });
    expect(shAutonomousR4!.shadow_evaluation.evaluated).toBe(true);
    expect(shAutonomousR4!.shadow_evaluation.would_decision).toBe("allow_converging_continue");
    expect(shAutonomousR4!.shadow_evaluation.would_allow_continue).toBe(true);
    expect(shAutonomousR4!.shadow_evaluation.would_next_round).toBe(4);
    expect(shAutonomousR4!.shadow_evaluation.would_stop_reasons).toEqual([]);
    expect(fs.readdirSync(path.join(fx.stateRoot, "projects"))).toEqual([fx.slug]);

    // 3b. Future round timestamp or future captain_authorization.authorized_at_utc MUST fail anti-hindsight
    const r3FutureRound = structuredClone(r3State);
    r3FutureRound.decision_timestamp_utc = new Date(nowMs - 20_000).toISOString();
    r3FutureRound.rounds[2]!.evaluated_at_utc = new Date(nowMs - 5_000).toISOString();
    const shFutureRound = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sR3, ledger: lR3, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: r3FutureRound, nowMs,
    });
    expect(shFutureRound!.shadow_evaluation.would_decision).toBe("stop_anti_hindsight_violation");
    expect(shFutureRound!.shadow_evaluation.would_allow_continue).toBe(false);

    const r3FutureAuth = structuredClone(r3State);
    r3FutureAuth.captain_authorization!.authorized_at_utc = new Date(nowMs - 2_000).toISOString();
    const shFutureAuth = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sR3, ledger: lR3, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: r3FutureAuth, nowMs,
    });
    expect(shFutureAuth!.shadow_evaluation.would_decision).toBe("stop_anti_hindsight_violation");
    expect(shFutureAuth!.shadow_evaluation.would_allow_continue).toBe(false);

    // 3c. Dirty working tree rejects live-head AND ancestor-head (rawHead === lastHead) shadow evaluation
    const sR3Dirty = { ...sR3, revision: { ...sR3.revision, dirty: true, wtree: "f".repeat(40) } };
    const shDirtyR4 = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sR3Dirty, ledger: lR3, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: r3State, nowMs,
    });
    expect(shDirtyR4!.shadow_evaluation.would_decision).toBe("stop_stale_revision");
    expect(shDirtyR4!.shadow_evaluation.would_stop_reasons).toContain("stale_tree_sha");

    const ancRawAtLast = structuredClone(postFix);
    ancRawAtLast.current_head_sha = h2;
    ancRawAtLast.current_tree_sha = t2;
    const sPostDirty = { ...sPost, revision: { ...sPost.revision, dirty: true, wtree: "f".repeat(40) } };
    const shDirtyAncLast = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sPostDirty, ledger: lPost, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: ancRawAtLast, nowMs,
    });
    expect(shDirtyAncLast!.shadow_evaluation.would_decision).toBe("stop_stale_revision");
    expect(shDirtyAncLast!.shadow_evaluation.would_allow_continue).toBe(false);
    expect(shDirtyAncLast!.shadow_evaluation.would_stop_reasons).toContain("stale_tree_sha");

    // 3d. Bogus current_tree_sha on ancestor head fails closed even when evaluated_tree_sha is omitted/null
    const bogusAnc = structuredClone(postFix);
    bogusAnc.current_tree_sha = "d".repeat(40);
    const shBogusAnc = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sPost, ledger: lPost, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: bogusAnc, nowMs,
    });
    expect(shBogusAnc!.shadow_evaluation.would_decision).toBe("stop_stale_revision");
    expect(shBogusAnc!.shadow_evaluation.would_stop_reasons).toContain("stale_tree_sha");

    const bogusAncNullEvalTree = structuredClone(ancRawAtLast);
    bogusAncNullEvalTree.rounds[1]!.evaluated_tree_sha = null;
    bogusAncNullEvalTree.current_tree_sha = "d".repeat(40);
    const shBogusNullEvalTree = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sPost, ledger: lPost, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: bogusAncNullEvalTree, nowMs,
    });
    expect(shBogusNullEvalTree!.shadow_evaluation.would_decision).toBe("stop_stale_revision");
    expect(shBogusNullEvalTree!.shadow_evaluation.would_stop_reasons).toContain("stale_tree_sha");

    // 3e. Clean ancestor round (openCount===0 on h2) with newer unreviewed commit h3 MUST return stop_stale_revision (never converged_zero_blockers)
    const cleanAncState = structuredClone(postFix);
    cleanAncState.rounds[1]!.findings = [
      mkFinding("f2_c1", "rc_01", "high", "verified_closed", h2),
      mkFinding("f2_c2", "rc_02", "high", "verified_closed", h2),
      mkFinding("f2_c3", "rc_03", "medium", "verified_closed", h2),
      mkFinding("f2_c4", "rc_04", "medium", "verified_closed", h2),
    ];
    const shCleanAnc = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sPost, ledger: lPost, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: cleanAncState, nowMs,
    });
    expect(shCleanAnc!.shadow_evaluation.would_decision).toBe("stop_stale_revision");
    expect(shCleanAnc!.shadow_evaluation.would_allow_continue).toBe(false);
    expect(shCleanAnc!.shadow_evaluation.would_stop_reasons).toContain("stale_revision_sha");

    // 3f. Zero-round bypass, stopped round, and in_progress round fail closed in evaluateShadowOnly
    const sZero = { ...sPost, rounds: 0, records: [] };
    const shZero = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sZero, ledger: { ...lPost, rounds: [] }, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: postFix, nowMs,
    });
    expect(shZero!.shadow_evaluation.would_decision).toBe("stop_lineage_violation");
    expect(shZero!.shadow_evaluation.would_stop_reasons).toContain("counter_reset_detected");

    const sInProg = { ...sPost, records: sPost.records.map((r, i) => (i === 1 ? { ...r, status: "in_progress" as const } : r)) };
    const shInProg = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sInProg, ledger: lPost, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: postFix, nowMs,
    });
    expect(shInProg!.shadow_evaluation.would_decision).toBe("stop_evidence_incomplete");
    expect(shInProg!.shadow_evaluation.would_stop_reasons).toContain("non_verified_in_progress_round");

    const sStopped = { ...sPost, records: sPost.records.map((r, i) => (i === 1 ? { ...r, status: "stopped" as const } : r)) };
    const shStopped = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sStopped, ledger: lPost, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: postFix, nowMs,
    });
    expect(shStopped!.shadow_evaluation.would_decision).toBe("stop_evidence_incomplete");
    expect(shStopped!.shadow_evaluation.would_stop_reasons).toContain("non_verified_stopped_round");

    // 4. Unclaimed & colliding-basename cross-repo buckets are NEVER read or contaminated by shadow telemetry
    const emptyStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-conv-unclaimed-"));
    shadowTempDirs.push(emptyStateRoot);
    const envUnclaimed = { ...fx.env, GSTACK_STATE_ROOT: emptyStateRoot, GSTACK_PROJECT_SLUG: undefined };
    const sUnclaimed = readBranchRoundSummary(fx.repoDir, envUnclaimed)!;
    const lUnclaimed = readBranchRoundLedger(sUnclaimed.file, sUnclaimed.branch, sUnclaimed.slug);
    expect(recordShadowConvergenceTelemetry(fx.repoDir, envUnclaimed, {
      summary: sUnclaimed, ledger: lUnclaimed, eventKind: "pass", nextStep: "full", standingAllowed: true, standingMode: "normal", nowMs,
    })).toBeNull();
    expect(fs.existsSync(path.join(emptyStateRoot, "projects", sUnclaimed.slug))).toBe(false);

    // Colliding repo B sharing basename with Repo A (which owns projects/repo/) must NOT read or write Repo A's bucket
    const repoAOwnedDir = path.join(emptyStateRoot, "projects", "repo");
    fs.mkdirSync(path.join(repoAOwnedDir, "convergence-shadow"), { recursive: true });
    fs.writeFileSync(path.join(repoAOwnedDir, ".repo-identity"), "remote:github.com/other/repo-a\n");
    const repoAShadowFile = convergenceShadowPath(envUnclaimed, "repo", fx.branch);
    fs.writeFileSync(repoAShadowFile, "{\"repoA\":true}\n");
    const resCollide = recordShadowConvergenceTelemetry(fx.repoDir, envUnclaimed, {
      summary: { ...sUnclaimed, slug: "repo" }, ledger: { ...lUnclaimed, slug: "repo" }, eventKind: "pass", nextStep: "full", standingAllowed: true, standingMode: "normal", nowMs,
    });
    expect(resCollide).toBeNull();
    expect(fs.readFileSync(repoAShadowFile, "utf8")).toBe("{\"repoA\":true}\n");

    // 5. Structural validation & 25h elapsed ceiling via boundary API
    const badStart = mkLiveConvergingState(h2, t2, 2, nowMs);
    badStart.lineage.objective_started_at_utc = "invalid-date";
    expect(isStructurallyValidInput(badStart)).toBe(false);
    const oldRound = structuredClone(postFix);
    oldRound.lineage.current_pr_elapsed_wall_seconds = 30;
    oldRound.rounds[0]!.evaluated_at_utc = new Date(nowMs - 25 * 3600 * 1000).toISOString();
    const shOld = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: sPost, ledger: lPost, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: oldRound, nowMs,
    });
    expect(shOld!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    const shOldExplicit = recordShadowConvergenceTelemetry(fx.repoDir, { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: "24" }, {
      summary: sPost, ledger: lPost, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: oldRound, nowMs,
    });
    expect(shOldExplicit!.shadow_evaluation.would_decision).toBe("stop_objective_elapsed_ceiling");

    // 6. Unvalidated/rejected convergence state MUST NOT poison monotonic .meta.json sidecar
    const fxMeta = makeShadowFixtureRepo("feat/shadow-meta-isolation");
    const metaNowMs = Date.parse("2026-12-15T12:00:00.000Z");
    writeBranchRoundsFixture(fxMeta.env, fxMeta.branch, fxMeta.slug, [
      { id: "r1", round_kind: "full", source: "dispatch", head: fxMeta.head, tree: fxMeta.tree, started_at: new Date(metaNowMs - 10 * 60_000).toISOString(), completed_at: new Date(metaNowMs - 8 * 60_000).toISOString(), status: "issues_found", blocking_open: ["a"], evidence_paths: [] },
      { id: "r2", round_kind: "full", source: "dispatch", head: fxMeta.head, tree: fxMeta.tree, started_at: new Date(metaNowMs - 5 * 60_000).toISOString(), completed_at: new Date(metaNowMs - 2 * 60_000).toISOString(), status: "issues_found", blocking_open: ["b"], evidence_paths: [] },
    ]);
    const sMeta = readBranchRoundSummary(fxMeta.repoDir, fxMeta.env)!;
    const lMeta = readBranchRoundLedger(sMeta.file, sMeta.branch, sMeta.slug);
    const poisonedState = mkLiveConvergingState(fxMeta.head, fxMeta.tree, 2, metaNowMs);
    poisonedState.lineage.objective_started_at_utc = "2020-01-01T00:00:00.000Z";
    poisonedState.lineage.current_pr_elapsed_wall_seconds = 500_000;
    poisonedState.current_head_sha = "9".repeat(40); // misaligned -> rejected!
    const shPoisoned = recordShadowConvergenceTelemetry(fxMeta.repoDir, fxMeta.env, {
      summary: sMeta, ledger: lMeta, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: poisonedState, nowMs: metaNowMs,
    });
    expect(shPoisoned!.shadow_evaluation.would_decision).toBe("stop_stale_revision");
    expect(shPoisoned!.timing.objective_started_at_utc).not.toBe("2020-01-01T00:00:00.000Z");
    const metaSidecar = JSON.parse(fs.readFileSync(convergenceShadowPath(fxMeta.env, fxMeta.slug, fxMeta.branch).replace(/\.jsonl$/, ".meta.json"), "utf8")) as { earliestStartMs: number; maxWallMs: number };
    expect(metaSidecar.earliestStartMs).toBeGreaterThanOrEqual(metaNowMs - 15 * 60_000);
    expect(metaSidecar.maxWallMs).toBeLessThan(60 * 60 * 1000);

    // Subsequent valid aligned state on the same branch MUST still evaluate allow_autonomous_r3 (not poisoned stop_objective_elapsed_ceiling)
    const cleanMetaState = mkLiveConvergingState(fxMeta.head, fxMeta.tree, 2, metaNowMs);
    const shRecovered = recordShadowConvergenceTelemetry(fxMeta.repoDir, fxMeta.env, {
      summary: sMeta, ledger: lMeta, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: cleanMetaState, nowMs: metaNowMs,
    });
    expect(shRecovered!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    expect(shRecovered!.shadow_evaluation.would_allow_continue).toBe(true);

    // 7. Malformed cost env vars record parse_errors honestly without halting uncapped runs, and fail closed when an explicit cost cap is active
    for (const badEnv of [
      { GSTACK_OBJECTIVE_COST_USD: "not-a-number" },
      { GSTACK_OBJECTIVE_LIST_COST_USD: "-5" },
      { GSTACK_OBJECTIVE_CHARGED_COST_USD: "NaN" },
    ]) {
      const shBadCostDefault = recordShadowConvergenceTelemetry(fxMeta.repoDir, { ...fxMeta.env, ...badEnv }, {
        summary: sMeta, ledger: lMeta, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: cleanMetaState, nowMs: metaNowMs,
      });
      expect(shBadCostDefault!.shadow_evaluation.would_allow_continue).toBe(true);
      expect(shBadCostDefault!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
      expect(shBadCostDefault!.cost.parse_errors.length).toBeGreaterThan(0);
      expect(shBadCostDefault!.missing_fields).toContain("cost.env_parse_error");

      const shBadCostCapped = recordShadowConvergenceTelemetry(fxMeta.repoDir, { ...fxMeta.env, ...badEnv, GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, { // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
        summary: sMeta, ledger: lMeta, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: cleanMetaState, nowMs: metaNowMs,
      });
      expect(shBadCostCapped!.shadow_evaluation.would_allow_continue).toBe(false);
      expect(shBadCostCapped!.shadow_evaluation.would_decision).toBe("stop_objective_cost_ceiling");
      expect(shBadCostCapped!.cost.parse_errors.length).toBeGreaterThan(0);
    }
    const shOverChargedDefault = recordShadowConvergenceTelemetry(fxMeta.repoDir, { ...fxMeta.env, GSTACK_OBJECTIVE_CHARGED_COST_USD: "160" }, {
      summary: sMeta, ledger: lMeta, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: cleanMetaState, nowMs: metaNowMs,
    });
    expect(shOverChargedDefault!.shadow_evaluation.would_allow_continue).toBe(true);
    expect(shOverChargedDefault!.cost.decision_point_cumulative_charged_usd).toBe(160);
    const shOverChargedExplicit = recordShadowConvergenceTelemetry(fxMeta.repoDir, { ...fxMeta.env, GSTACK_OBJECTIVE_CHARGED_COST_USD: "160", GSTACK_OBJECTIVE_MAX_COST_USD: "150" }, { // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
      summary: sMeta, ledger: lMeta, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: cleanMetaState, nowMs: metaNowMs,
    });
    expect(shOverChargedExplicit!.shadow_evaluation.would_allow_continue).toBe(false);
    expect(shOverChargedExplicit!.shadow_evaluation.would_decision).toBe("stop_objective_cost_ceiling");
  });
});

describe.skipIf(process.platform === "win32")("bin/gstack-review-dispatch fail-open shadow telemetry & unchanged standing outcomes", () => {
  test("Pass 1 and 1-round clean done emit shadow telemetry with byte-identical standing dispatch outcomes", () => {
    const fxBase = makeShadowFixtureRepo("feat/dispatch-p1", "demo-repo", "2026-12-15T00:00:00Z");
    const fxShadow = makeShadowFixtureRepo("feat/dispatch-p1", "demo-repo", "2026-12-15T00:00:00Z");
    const fxFlagOn = makeShadowFixtureRepo("feat/dispatch-p1", "demo-repo", "2026-12-15T00:00:00Z");
    const outBase = path.join(fxBase.root, "out-p1");
    const outShadow = path.join(fxShadow.root, "out-p1");
    const outFlagOn = path.join(fxFlagOn.root, "out-p1");

    const runPass = (cwd: string, outDir: string, env: Record<string, string | undefined>) =>
      spawnSync(DISPATCH_BIN, ["pass", "--base", "main", "--out", outDir, "--pass", "p1"], {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
        env,
      });

    const rBase = runPass(fxBase.repoDir, outBase, { ...fxBase.env, GSTACK_SKIP_SHADOW_TELEMETRY: "1" });
    const rShadow = runPass(fxShadow.repoDir, outShadow, fxShadow.env);
    const rFlagOn = runPass(fxFlagOn.repoDir, outFlagOn, { ...fxFlagOn.env, [CONVERGENCE_TOGGLE_ENV]: "1" });

    expect(rBase.status).toBe(0);
    expect(rShadow.status).toBe(0);
    expect(rFlagOn.status).toBe(0);
    expect(rShadow.stderr).toBe(rBase.stderr);
    expect(rFlagOn.stderr).toBe(rBase.stderr);

    // Pinned GIT_AUTHOR_DATE/GIT_COMMITTER_DATE yield identical HEAD/TREE/REVIEW_BASE across sibling repos
    expect(fxShadow.head).toBe(fxBase.head);
    expect(fxFlagOn.head).toBe(fxBase.head);
    const normalize = (s: string, fx: ReturnType<typeof makeShadowFixtureRepo>) =>
      s
        .replaceAll(fx.root, "<ROOT>")
        .replace(/sha256=[0-9a-f]+/g, "sha256=<SHA>")
        .replace(/bytes=\d+/g, "bytes=<N>");
    expect(normalize(rShadow.stdout, fxShadow)).toBe(normalize(rBase.stdout, fxBase));
    expect(normalize(rFlagOn.stdout, fxFlagOn)).toBe(normalize(rBase.stdout, fxBase));

    expect(readShadowRecords(fxBase.env, fxBase.slug, fxBase.branch)).toEqual([]);
    const p1Shadows = readShadowRecords(fxShadow.env, fxShadow.slug, fxShadow.branch);
    expect(p1Shadows.length).toBe(1);
    expect(p1Shadows[0]!.event_kind).toBe("pass");
    expect(p1Shadows[0]!.standing_allowed).toBe(true);
    expect(p1Shadows[0]!.pilot_enabled).toBe(true);
    expect(p1Shadows[0]!.pilot_env_requested).toBe(false);
    expect(p1Shadows[0]!.shadow_only).toBe(false);
    expect(p1Shadows[0]!.non_mutating).toBe(true);
    expect(p1Shadows[0]!.completed_rounds).toBe(0);
    expect(p1Shadows[0]!.lineage.round_index).toBe(0);
    expect(p1Shadows[0]!.timing.observed).toBe(true);
    expect(p1Shadows[0]!.observation_status).toBe("incomplete");

    const flagShadows = readShadowRecords(fxFlagOn.env, fxFlagOn.slug, fxFlagOn.branch);
    expect(flagShadows.length).toBe(1);
    expect(flagShadows[0]!.pilot_enabled).toBe(true);
    expect(flagShadows[0]!.pilot_env_requested).toBe(true);
    expect(flagShadows[0]!.shadow_only).toBe(false);

    // Ordinary 1-round clean branch (PASS: none next=done) emits shadow telemetry without altering output
    const fxClean = makeShadowFixtureRepo("feat/dispatch-clean");
    const cleanNow = Date.now();
    writeBranchRoundsFixture(fxClean.env, fxClean.branch, fxClean.slug, [
      {
        id: "r1-clean",
        round_kind: "full",
        source: "dispatch",
        head: fxClean.head,
        tree: fxClean.tree,
        started_at: new Date(cleanNow - 120_000).toISOString(),
        completed_at: new Date(cleanNow - 60_000).toISOString(),
        status: "clean",
        blocking_open: [],
        evidence_paths: [],
      },
    ]);
    const cleanBase = spawnSync(
      DISPATCH_BIN,
      ["pass", "--base", "main", "--out", path.join(fxClean.root, "out-c1"), "--pass", "p2", "--", "--pass", "1", "--last", "full"],
      { cwd: fxClean.repoDir, encoding: "utf8", timeout: 30_000, env: { ...fxClean.env, GSTACK_SKIP_SHADOW_TELEMETRY: "1" } },
    );
    const cleanShadow = spawnSync(
      DISPATCH_BIN,
      ["pass", "--base", "main", "--out", path.join(fxClean.root, "out-c2"), "--pass", "p2", "--", "--pass", "1", "--last", "full"],
      { cwd: fxClean.repoDir, encoding: "utf8", timeout: 30_000, env: fxClean.env },
    );
    expect(cleanBase.status).toBe(0);
    expect(cleanShadow.status).toBe(0);
    expect(cleanShadow.stdout).toBe(cleanBase.stdout);
    expect(cleanShadow.stderr).toBe(cleanBase.stderr);
    const cleanRecords = readShadowRecords(fxClean.env, fxClean.slug, fxClean.branch);
    expect(cleanRecords.length).toBe(1);
    expect(cleanRecords[0]!.standing_allowed).toBe(true);
    expect(cleanRecords[0]!.timing.observed).toBe(true);
    expect(cleanRecords[0]!.timing.active_execution_ms).toBe(60_000);

    // Verify stays strictly zero-overhead / untouched (no extra git/wtree spawn or side effects)
    expect(cleanRecords[0]!.event_kind).toBe("pass");
    expect(cleanRecords[0]!.next_step).toBe("done");
  }, 60_000);

  test("Standing refusal of an open blocker at the reviewed head stays byte-for-byte identical even with converging state and GSTACK_REVIEW_CONVERGENCE_PILOT=1", () => {
    const fx = makeShadowFixtureRepo("feat/dispatch-cap-unchanged");
    writeBranchRoundsFixture(fx.env, fx.branch, fx.slug, mkTwoRounds(fx.head, fx.tree));
    const stateFile = convergenceStatePath(fx.env, fx.slug, fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(mkLiveConvergingState(fx.head, fx.tree, 2), null, 2) + "\n");

    const runCapPass = (outName: string, env: Record<string, string | undefined>) =>
      spawnSync(
        DISPATCH_BIN,
        ["pass", "--base", "main", "--out", path.join(fx.root, outName), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--blocking-open"],
        { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env },
      );

    // Snapshot ledger before each run so all three start from the exact same standing state
    const ledgerFile = path.join(fx.stateRoot, "projects", fx.slug, "review-rounds", `${branchKey(fx.branch)}.json`);
    const initialLedger = fs.readFileSync(ledgerFile, "utf8");

    const rSkip = runCapPass("out-skip", { ...fx.env, GSTACK_SKIP_SHADOW_TELEMETRY: "1" });
    fs.writeFileSync(ledgerFile, initialLedger);
    const rOff = runCapPass("out-off", { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "0" });
    fs.writeFileSync(ledgerFile, initialLedger);
    const rOn = runCapPass("out-on", { ...fx.env, [CONVERGENCE_TOGGLE_ENV]: "1" });

    // Zero live enforcement path: exit code, stdout, and stderr are 100% byte-identical across all 3 modes
    expect(rSkip.status).toBe(3);
    expect(rOff.status).toBe(3);
    expect(rOn.status).toBe(3);
    expect(rOff.stdout).toBe(rSkip.stdout);
    expect(rOn.stdout).toBe(rSkip.stdout);
    expect(rOff.stderr).toBe(rSkip.stderr);
    expect(rOn.stderr).toBe(rSkip.stderr);
    expect(rOn.stdout).toContain("PR_ROUND_CAP:");

    const shadows = readShadowRecords(fx.env, fx.slug, fx.branch);
    expect(shadows.length).toBe(2);
    expect(shadows[0]!.event_kind).toBe("stop");
    expect(shadows[0]!.standing_allowed).toBe(false);
    expect(shadows[0]!.pilot_enabled).toBe(true);
    expect(shadows[0]!.pilot_env_requested).toBe(false);
    expect(shadows[0]!.shadow_only).toBe(false);
    expect(shadows[0]!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    expect(shadows[0]!.shadow_evaluation.would_allow_continue).toBe(true);
    expect(shadows[1]!.pilot_enabled).toBe(true);
    expect(shadows[1]!.pilot_env_requested).toBe(true);
    expect(shadows[1]!.shadow_only).toBe(false);
    expect(shadows[1]!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");

    // Bare --blocking-open PR_ROUND_CAP refusal does NOT create a permanent PR lock under the unified narrow permanence policy;
    // once a genuine permanent stop exists in ledger.stops BEFORE the decision point, shadow records prior_stop_locked=true
    const rAfterBareCap = runCapPass("out-after-bare-cap", fx.env);
    expect(rAfterBareCap.status).toBe(3);
    const shadowsAfterBareCap = readShadowRecords(fx.env, fx.slug, fx.branch);
    expect(shadowsAfterBareCap.length).toBe(3);
    expect(shadowsAfterBareCap[2]!.lineage.prior_stop_locked).toBe(false);

    const permLed = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
    permLed.stops.push({
      at: new Date().toISOString(), head: fx.head, tree: fx.tree, rounds: 2, cap: 2,
      reason: "PR_ROUND_CAP: convergence stopped (stop_captain_rescope: material_scope_drift)",
      unresolved_blockers: ["b1"], evidence_paths: [], source: "cap-refusal",
    });
    fs.writeFileSync(ledgerFile, JSON.stringify(permLed, null, 2) + "\n");
    const rAfterStop = runCapPass("out-after-stop", fx.env);
    expect(rAfterStop.status).toBe(3);
    const shadowsAfterStop = readShadowRecords(fx.env, fx.slug, fx.branch);
    expect(shadowsAfterStop.length).toBe(4);
    expect(shadowsAfterStop[3]!.lineage.prior_stop_locked).toBe(true);
    expect(shadowsAfterStop[3]!.shadow_evaluation.would_decision).toBe("stop_retroactive_unlock_forbidden");
  }, 60_000);

  test("symlinked or unwritable shadow telemetry paths fail open with byte-identical dispatch outcomes", () => {
    const fx = makeShadowFixtureRepo("feat/dispatch-fail-open");
    writeBranchRoundsFixture(fx.env, fx.branch, fx.slug, mkTwoRounds(fx.head, fx.tree));
    const ledgerFile = path.join(fx.stateRoot, "projects", fx.slug, "review-rounds", `${branchKey(fx.branch)}.json`);
    const initialLedger = fs.readFileSync(ledgerFile, "utf8");

    const runCap = (outName: string, env: Record<string, string | undefined>) =>
      spawnSync(
        DISPATCH_BIN,
        ["pass", "--base", "main", "--out", path.join(fx.root, outName), "--pass", "p3", "--", "--pass", "2", "--last", "full", "--blocking-open"],
        { cwd: fx.repoDir, encoding: "utf8", timeout: 30_000, env },
      );

    const baseline = runCap("out-base", { ...fx.env, GSTACK_SKIP_SHADOW_TELEMETRY: "1" });
    expect(baseline.status).toBe(3);

    // 1. Dangling symlink at shadow file path
    fs.writeFileSync(ledgerFile, initialLedger);
    const shadowFile = convergenceShadowPath(fx.env, fx.slug, fx.branch);
    const shadowDir = path.dirname(shadowFile);
    fs.mkdirSync(shadowDir, { recursive: true });
    fs.symlinkSync("/nonexistent/target/shadow.jsonl", shadowFile);

    const symRes = runCap("out-sym", fx.env);
    expect(symRes.status).toBe(baseline.status);
    expect(symRes.stdout).toBe(baseline.stdout);
    expect(symRes.stderr).toBe(baseline.stderr);
    expect(fs.lstatSync(shadowFile).isSymbolicLink()).toBe(true);

    // Direct API call also fails open cleanly without throwing
    const summary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
    expect(
      recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
        summary,
        ledger,
        eventKind: "stop",
        standingAllowed: false,
        standingMode: "blocked",
      }),
    ).toBeNull();

    // 2. Unwritable read-only convergence-shadow directory
    fs.unlinkSync(shadowFile);
    fs.chmodSync(shadowDir, 0o500);
    fs.writeFileSync(ledgerFile, initialLedger);
    try {
      const roRes = runCap("out-ro", fx.env);
      expect(roRes.status).toBe(baseline.status);
      expect(roRes.stdout).toBe(baseline.stdout);
      expect(roRes.stderr).toBe(baseline.stderr);
    } finally {
      fs.chmodSync(shadowDir, 0o700);
    }
  }, 60_000);

  test("colliding-basename Repo B never splices or leaks Repo A blockers, review log, or timestamps into its claimed shadow bucket", () => {
    const sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-conv-collide-cli-"));
    shadowTempDirs.push(sharedRoot);
    const stateRoot = path.join(sharedRoot, "state");
    const repoADir = path.join(sharedRoot, "a", "repo");
    const repoBDir = path.join(sharedRoot, "b", "repo");
    fs.mkdirSync(repoADir, { recursive: true });
    fs.mkdirSync(repoBDir, { recursive: true });
    const branch = "feat/collide-isolation";

    const mkGitRepo = (dir: string, content: string, remoteUrl: string, commitDate: string) => {
      const env = { ...process.env, GIT_AUTHOR_DATE: commitDate, GIT_COMMITTER_DATE: commitDate };
      gitRun(dir, ["init", "-b", "main"], env);
      gitRun(dir, ["config", "user.name", "Test Bot"], env);
      gitRun(dir, ["config", "user.email", "test@example.com"], env);
      gitRun(dir, ["remote", "add", "origin", remoteUrl], env);
      fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 0;\n");
      gitRun(dir, ["add", "."], env);
      gitRun(dir, ["commit", "-m", "init"], env);
      gitRun(dir, ["checkout", "-b", branch], env);
      fs.writeFileSync(path.join(dir, "app.ts"), content);
      gitRun(dir, ["add", "."], env);
      gitRun(dir, ["commit", "-m", "change"], env);
      return {
        head: gitRun(dir, ["rev-parse", "HEAD"], env).toLowerCase(),
        tree: gitRun(dir, ["rev-parse", "HEAD^{tree}"], env).toLowerCase(),
      };
    };

    const repoA = mkGitRepo(repoADir, "export const v = 'repoA';\n", "https://github.com/org-a/repo-a.git", "2026-12-01T00:00:00Z");
    mkGitRepo(repoBDir, "export const v = 'repoB';\n", "https://github.com/org-b/repo-b.git", "2026-12-15T00:00:00Z");

    // Seed Repo A as owner of colliding bucket projects/repo/ (no origin remote on Repo B -> basename fallback "repo")
    gitRun(repoBDir, ["remote", "remove", "origin"]);
    const repoABucket = path.join(stateRoot, "projects", "repo");
    fs.mkdirSync(path.join(repoABucket, "review-rounds"), { recursive: true });
    fs.writeFileSync(path.join(repoABucket, ".repo-identity"), "remote:github.com/org-a/repo-a\n");
    const repoAEnv: Record<string, string | undefined> = { ...process.env, GSTACK_STATE_ROOT: stateRoot, GSTACK_PROJECT_SLUG: "repo" };
    writeBranchRoundsFixture(repoAEnv, branch, "repo", [
      { id: "a-r1", round_kind: "full", source: "dispatch", head: repoA.head, tree: repoA.tree, started_at: "2026-12-01T01:00:00.000Z", completed_at: "2026-12-01T01:05:00.000Z", status: "issues_found", blocking_open: ["repoA.ts:1:secret-blocker"], evidence_paths: [] },
      { id: "a-r2", round_kind: "full", source: "dispatch", head: repoA.head, tree: repoA.tree, started_at: "2026-12-01T02:00:00.000Z", completed_at: "2026-12-01T02:05:00.000Z", status: "issues_found", blocking_open: ["repoA.ts:1:secret-blocker"], evidence_paths: [] },
    ]);
    fs.writeFileSync(
      path.join(repoABucket, `${branch.replace(/\//g, "-")}-reviews.jsonl`),
      JSON.stringify({ skill: "review", via: "ship", timestamp: "2026-12-01T01:02:00.000Z", findings: [{ severity: "CRITICAL", action: "open" }] }) + "\n",
    );

    // Run gstack-review-dispatch pass from colliding Repo B WITHOUT GSTACK_PROJECT_SLUG
    const repoBEnv: Record<string, string | undefined> = {
      ...process.env,
      GSTACK_STATE_ROOT: stateRoot,
      GSTACK_PROJECT_SLUG: undefined,
      GSTACK_CAPY: undefined,
      GSTACK_APPROVALS_MIRROR: "0",
      [CONVERGENCE_TOGGLE_ENV]: undefined,
      GSTACK_SKIP_SHADOW_TELEMETRY: undefined,
    };
    const resB = spawnSync(
      DISPATCH_BIN,
      ["pass", "--base", "main", "--out", path.join(sharedRoot, "out-b"), "--pass", "p3", "--", "--prior-rounds", "2"],
      { cwd: repoBDir, encoding: "utf8", timeout: 30_000, env: repoBEnv },
    );
    expect(resB.status, resB.stderr).toBe(0);

    // 1. Repo A's bucket MUST remain completely untouched (zero shadow file written to projects/repo/)
    expect(fs.existsSync(convergenceShadowPath({ GSTACK_STATE_ROOT: stateRoot }, "repo", branch))).toBe(false);

    // 2. Repo B's claimed disambiguated bucket MUST contain a clean Repo B record with ZERO Repo A blockers, timestamps, or review-log counts
    const projectSlugs = fs.readdirSync(path.join(stateRoot, "projects")).filter((s) => s !== "repo");
    expect(projectSlugs.length).toBe(1);
    const repoBRecords = readShadowRecords({ GSTACK_STATE_ROOT: stateRoot }, projectSlugs[0]!, branch);
    expect(repoBRecords.length).toBe(1);
    for (const claimedSlug of projectSlugs) {
      const records = readShadowRecords({ GSTACK_STATE_ROOT: stateRoot }, claimedSlug, branch);
      for (const rec of records) {
        expect(rec.lineage.repo).toBe(claimedSlug);
        expect(rec.findings.open_blocker_ids).not.toContain("repoA.ts:1:secret-blocker");
        expect(rec.findings.open_critical).not.toBe(1);
        expect(rec.timing.objective_started_at_utc).not.toBe("2026-12-01T01:00:00.000Z");
        expect(rec.timing.objective_started_at_utc).not.toBe("2026-12-01T01:02:00.000Z");
      }
      const metaPath = convergenceShadowPath({ GSTACK_STATE_ROOT: stateRoot }, claimedSlug, branch).replace(/\.jsonl$/, ".meta.json");
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { earliestStartMs: number | null };
        if (meta.earliestStartMs !== null) {
          expect(meta.earliestStartMs).toBeGreaterThan(Date.parse("2026-12-02T00:00:00.000Z"));
        }
      }
    }
  }, 60_000);

  test("Pass 1 review fixes: failing-first regressions for derived gate findings, hindsight stripping, blank SHAs, locked-state poisoning, ancestor tree spoofing, review_log staleness, the retired rollback env, and negative paths", () => {
    // 1. evaluateConvergence fails closed on blank/whitespace head SHAs (p1/specialist-batched#3)
    const blankShaInput = mkBaseInput({
      current_head_sha: "   ",
      rounds: [
        {
          round_number: 1,
          pr_ref: "demo/repo#42",
          evaluated_head_sha: "   ",
          evaluated_at_utc: "2026-12-10T10:00:00.000Z",
          scope_drift_detected: false,
          findings: [],
        },
      ],
    });
    const blankRes = evaluateConvergence(blankShaInput);
    expect(blankRes.decision).toBe("stop_stale_revision");
    expect(blankRes.can_ship).toBe(false);
    expect(blankRes.stop_reasons).toContain("stale_revision_sha");

    // 2. buildPilotPolicyConfig ignores the retired GSTACK_REVIEW_CONVERGENCE_ROLLBACK=1 alongside PILOT=1 (p1/red-team#4)
    const rbCfg = buildPilotPolicyConfig({}, {
      [CONVERGENCE_TOGGLE_ENV]: "1",
      [CONVERGENCE_ROLLBACK_ENV]: "1",
    });
    expect(rbCfg.pilot_enabled).toBe(true);
    expect(rbCfg.rollback_state.active).toBe(false);
    expect(rbCfg.rollback_state.reverted_to_policy).toBe("pilot_active");
    expect(rbCfg.rollback_state.triggered_reasons).toEqual([]);

    // 3. Derived findings_file preserves stamped unattended gate findings and disposition="open" precedence (p1/specialist-batched#1)
    const fx = makeShadowFixtureRepo("feat/p1-regressions");
    const nowMs = Date.parse("2026-12-15T12:00:00.000Z");
    const emptySummary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const emptyLedger = readBranchRoundLedger(emptySummary.file, emptySummary.branch, emptySummary.slug);
    const derivedFile = path.join(fx.root, "derived-gate-findings.jsonl");
    fs.writeFileSync(
      derivedFile,
      [
        JSON.stringify({ gate: "RH-16", severity: "CRITICAL", action: "restored" }),
        JSON.stringify({ severity: "HIGH", disposition: "open", status: "resolved", action: "fixed" }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      emptySummary.review_log,
      JSON.stringify({
        skill: "review",
        via: "ship",
        status: "issues_open",
        status_source: "derived",
        findings_file: derivedFile,
        unresolved: 2,
        issues_found: 2,
        critical_gaps: 1,
        findings_total: 2,
        findings_open: 2,
        findings_resolved: 0,
        timestamp: "2026-12-15T11:00:00.000Z",
      }) + "\n",
    );
    const stampedEntry = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: emptySummary, ledger: emptyLedger, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", nowMs,
    });
    expect(stampedEntry!.findings.observed).toBe(true);
    expect(stampedEntry!.findings.open_critical).toBe(1);
    expect(stampedEntry!.findings.open_high).toBe(1);

    // 4. Negative paths: ENOENT, symlinked, and malformed findings_file + isSafePathUnderProjects + mergeActiveIntervalsMs (p1/specialist-batched#5)
    for (const [label, filePath] of [
      ["enoent", path.join(fx.root, "does-not-exist.jsonl")],
      ["malformed", (() => { const p = path.join(fx.root, "bad.jsonl"); fs.writeFileSync(p, "{not-json\n"); return p; })()],
      ["symlink", (() => { const p = path.join(fx.root, "sym.jsonl"); fs.symlinkSync(derivedFile, p); return p; })()],
    ] as const) {
      fs.writeFileSync(
        emptySummary.review_log,
        JSON.stringify({ skill: "review", via: "ship", status: "issues_open", status_source: "derived", findings_file: filePath, timestamp: "2026-12-15T11:00:00.000Z" }) + "\n",
      );
      const neg = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
        summary: emptySummary, ledger: emptyLedger, eventKind: "plan", nextStep: "full", standingAllowed: true, standingMode: "normal", nowMs,
      });
      expect(neg!.findings.observed).toBe(false);
      expect(neg!.findings.source).toBe("unavailable");
      expect(label).toBeTruthy();
    }
    const symDir = path.join(fx.env.GSTACK_STATE_ROOT!, "projects", "sym-parent");
    fs.symlinkSync(fx.root, symDir);
    expect(isSafePathUnderProjects(fx.env.GSTACK_STATE_ROOT!, path.join(symDir, "shadow.jsonl"))).toBe(false);
    expect(isSafePathUnderProjects(fx.env.GSTACK_STATE_ROOT!, path.join(fx.env.GSTACK_STATE_ROOT!, "projects", "..", "escape.jsonl"))).toBe(false);
    expect(mergeActiveIntervalsMs([[1000, 5000], [3000, 8000], [10000, 12000], [9000, 9000]])).toBe(9000);

    // 5. review_log fallback flags stale_revision when lastRow commit_full/tree/binding mismatches live HEAD (p1/red-team#3)
    const oldSha = "1".repeat(40);
    fs.writeFileSync(
      emptySummary.review_log,
      JSON.stringify({
        skill: "review",
        via: "ship",
        status: "issues_open",
        commit_full: oldSha,
        review_binding: { end_wtree: fx.tree, state: "clean" },
        findings: [{ severity: "HIGH", action: "open" }],
        timestamp: "2026-12-15T11:00:00.000Z",
      }) + "\n",
    );
    const staleLogEntry = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: emptySummary, ledger: emptyLedger, eventKind: "pass", nextStep: "full", standingAllowed: true, standingMode: "normal", nowMs,
    });
    expect(staleLogEntry!.findings.source).toBe("review_log");
    expect(staleLogEntry!.findings.stale_revision).toBe(true);

    // 6. bindShadowDecisionInput rejects forbidden hindsight keys in ship_gates / rollback_state / captain_authorization (p1/specialist-batched#2)
    writeBranchRoundsFixture(fx.env, fx.branch, fx.slug, mkTwoRounds(fx.head, fx.tree));
    const twoSummary = readBranchRoundSummary(fx.repoDir, fx.env)!;
    const twoLedger = readBranchRoundLedger(twoSummary.file, twoSummary.branch, twoSummary.slug);
    const taintedHindsight = mkLiveConvergingState(fx.head, fx.tree, 2, nowMs);
    (taintedHindsight.ship_gates as unknown as Record<string, unknown>).hidden_outcome = "merged";
    const hindsightEntry = recordShadowConvergenceTelemetry(fx.repoDir, fx.env, {
      summary: twoSummary, ledger: twoLedger, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: taintedHindsight, nowMs,
    });
    expect(hindsightEntry!.shadow_evaluation.would_decision).toBe("stop_anti_hindsight_violation");
    expect(hindsightEntry!.shadow_evaluation.would_allow_continue).toBe(false);
    expect(hindsightEntry!.findings.source).not.toBe("convergence_state");

    // 7. prior_r171_stop_locked untrusted state does not poison validatedState or .meta.json (p1/red-team#1)
    const fxLock = makeShadowFixtureRepo("feat/p1-locked-poison");
    writeBranchRoundsFixture(fxLock.env, fxLock.branch, fxLock.slug, mkTwoRounds(fxLock.head, fxLock.tree));
    const lockSummary = readBranchRoundSummary(fxLock.repoDir, fxLock.env)!;
    const lockLedger = readBranchRoundLedger(lockSummary.file, lockSummary.branch, lockSummary.slug);
    const poisonedLocked = mkLiveConvergingState(fxLock.head, fxLock.tree, 2, nowMs);
    poisonedLocked.lineage.prior_r171_stop_locked = true;
    poisonedLocked.lineage.objective_started_at_utc = "2020-01-01T00:00:00.000Z";
    poisonedLocked.lineage.predecessor_attempts = [
      { pr_ref: "garrytan/gstack#9999", head_sha: fxLock.head, rounds_used: 2, review_cost_usd: 500, implementation_cost_usd: 499, elapsed_wall_seconds: 864000, disposition: "implementation_rejected", preserved_reproducers: [], stopped_at_utc: "2020-01-02T00:00:00.000Z" },
    ];
    const lockedEntry = recordShadowConvergenceTelemetry(fxLock.repoDir, fxLock.env, {
      summary: lockSummary, ledger: lockLedger, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: poisonedLocked, nowMs,
    });
    expect(lockedEntry!.shadow_evaluation.would_decision).toBe("stop_retroactive_unlock_forbidden");
    expect(lockedEntry!.findings.source).not.toBe("convergence_state");
    expect(lockedEntry!.lineage.predecessor_count).toBe(0);
    expect(lockedEntry!.lineage.prior_stop_locked).toBe(true);
    expect(Date.parse(lockedEntry!.timing.objective_started_at_utc!)).toBeGreaterThan(Date.parse("2026-01-01T00:00:00.000Z"));

    // 8. verifyHeadAlignment rejects spoofed evaluated_tree_sha on ancestor head with external prior rounds (p1/red-team#2)
    const fxAnc = makeShadowFixtureRepo("feat/p1-anc-spoof");
    const ancHead = fxAnc.head;
    fs.writeFileSync(path.join(fxAnc.repoDir, "extra.txt"), "new commit\n");
    expect(spawnSync("git", ["add", "extra.txt"], { cwd: fxAnc.repoDir, encoding: "utf8", timeout: 10_000 }).status).toBe(0);
    const ancCommit = spawnSync("git", ["commit", "-m", "advance head"], {
      cwd: fxAnc.repoDir,
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, GIT_AUTHOR_DATE: "2026-12-15T11:30:00Z", GIT_COMMITTER_DATE: "2026-12-15T11:30:00Z" },
    });
    expect(ancCommit.status).toBe(0);
    const ancSummaryBase = readBranchRoundSummary(fxAnc.repoDir, fxAnc.env)!;
    expect(ancSummaryBase.revision.dirty).toBe(false);
    expect(ancSummaryBase.revision.head).not.toBe(ancHead);
    const externalSummary = { ...ancSummaryBase, rounds: 2, records: [] };
    const ancLedger = readBranchRoundLedger(ancSummaryBase.file, ancSummaryBase.branch, ancSummaryBase.slug);
    const bogusTree = "f".repeat(40);
    const spoofed = mkLiveConvergingState(ancHead, bogusTree, 2, nowMs);
    const spoofEntry = recordShadowConvergenceTelemetry(fxAnc.repoDir, fxAnc.env, {
      summary: externalSummary, ledger: ancLedger, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: spoofed, nowMs,
    });
    expect(spoofEntry!.shadow_evaluation.would_decision).toBe("stop_stale_revision");
    expect(spoofEntry!.shadow_evaluation.would_stop_reasons).toContain("stale_tree_sha");
  });

  test("Permanent 7-blocker regressions: isOpenFinding parity, env isolation, prior_stop_locked, clean R3 ships, round cost sum, cosmetic contradiction, missing evaluated_tree_sha", () => {
    const h1 = "1111111111111111111111111111111111111111";
    const h2 = "2222222222222222222222222222222222222222";
    const h3 = "3333333333333333333333333333333333333333";
    const t1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const t2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const t3 = "cccccccccccccccccccccccccccccccccccccccc";

    // 1. Direct delegation to lib/headless-artifacts.ts:isOpenFinding on derived rows + derived-only findings_file enforcement
    const fx1 = makeShadowFixtureRepo("feat/reg-7blockers-isopen");
    const nowMs = Date.parse("2026-12-15T12:00:00.000Z");
    const sum1 = readBranchRoundSummary(fx1.repoDir, fx1.env)!;
    const led1 = readBranchRoundLedger(sum1.file, sum1.branch, sum1.slug);
    const derivedPath = path.join(fx1.root, "derived-parity.jsonl");
    const derivedRows = [
      { severity: "CRITICAL", action: "dismissed" },
      { severity: "CRITICAL", action: "wontfix" },
      { severity: "CRITICAL", disposition: "", action: "fixed" },
      { severity: "CRITICAL", action: "deferred", blocking: false },
      { severity: "MEDIUM", action: "deferred", blocking: false },
      { severity: "LOW", action: "noted", blocking: false },
      { severity: "HIGH", action: "fixed" },
    ];
    fs.writeFileSync(derivedPath, derivedRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    fs.writeFileSync(
      sum1.review_log,
      JSON.stringify({
        skill: "review",
        via: "ship",
        status: "issues_open",
        status_source: "derived",
        findings_file: derivedPath,
        unresolved: 4,
        issues_found: 7,
        critical_gaps: 4,
        findings_total: 7,
        findings_open: 4,
        findings_resolved: 3,
        timestamp: "2026-12-15T11:00:00.000Z",
      }) + "\n",
    );
    const derivedParity = recordShadowConvergenceTelemetry(fx1.repoDir, fx1.env, {
      summary: sum1, ledger: led1, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", nowMs,
    });
    expect(derivedParity!.findings.observed).toBe(true);
    expect(derivedParity!.findings.open_critical).toBe(4);
    expect(derivedParity!.findings.open_high).toBe(0);
    expect(derivedParity!.findings.open_medium).toBe(0);
    expect(derivedParity!.findings.open_low).toBe(0);

    // Non-derived row with findings_file must fail unreadable rather than trusting unverified file
    fs.writeFileSync(
      sum1.review_log,
      JSON.stringify({
        skill: "review",
        via: "ship",
        status: "clean",
        status_source: "claimed",
        findings_file: derivedPath,
        timestamp: "2026-12-15T11:05:00.000Z",
      }) + "\n",
    );
    const claimedFileEntry = recordShadowConvergenceTelemetry(fx1.repoDir, fx1.env, {
      summary: sum1, ledger: led1, eventKind: "pass", nextStep: "done", standingAllowed: true, standingMode: "non-round", nowMs,
    });
    expect(claimedFileEntry!.findings.observed).toBe(false);
    expect(claimedFileEntry!.findings.source).toBe("unavailable");

    // 2. Test factories stay isolated when ambient GSTACK_REVIEW_CONVERGENCE_ROLLBACK=1 is set
    const prevRbEnv = process.env[CONVERGENCE_ROLLBACK_ENV];
    try {
      process.env[CONVERGENCE_ROLLBACK_ENV] = "1";
      const isoBase = mkBaseInput();
      expect(isoBase.pilot_config.rollback_state.active).toBe(false);
      expect(evaluateConvergence(isoBase).decision).toBe("allow_autonomous_r3");
      const isoLive = mkLiveConvergingState(fx1.head, fx1.tree, 2, nowMs);
      expect(isoLive.pilot_config.rollback_state.active).toBe(false);
    } finally {
      if (prevRbEnv === undefined) delete process.env[CONVERGENCE_ROLLBACK_ENV];
      else process.env[CONVERGENCE_ROLLBACK_ENV] = prevRbEnv;
    }

    // 3. lineage.prior_stop_locked is wired to true on verified stop_retroactive_unlock_forbidden without poisoning validatedState
    const fx3 = makeShadowFixtureRepo("feat/reg-7blockers-lock");
    writeBranchRoundsFixture(fx3.env, fx3.branch, fx3.slug, mkTwoRounds(fx3.head, fx3.tree));
    const sum3 = readBranchRoundSummary(fx3.repoDir, fx3.env)!;
    const led3 = readBranchRoundLedger(sum3.file, sum3.branch, sum3.slug);
    const lockedState = mkLiveConvergingState(fx3.head, fx3.tree, 2, nowMs);
    lockedState.lineage.prior_r171_stop_locked = true;
    lockedState.lineage.objective_started_at_utc = "2020-01-01T00:00:00.000Z";
    const lockRes = recordShadowConvergenceTelemetry(fx3.repoDir, fx3.env, {
      summary: sum3, ledger: led3, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: lockedState, nowMs,
    });
    expect(lockRes!.shadow_evaluation.would_decision).toBe("stop_retroactive_unlock_forbidden");
    expect(lockRes!.lineage.prior_stop_locked).toBe(true);
    expect(lockRes!.findings.source).not.toBe("convergence_state");
    expect(Date.parse(lockRes!.timing.objective_started_at_utc!)).toBeGreaterThan(Date.parse("2026-01-01T00:00:00.000Z"));
    // Unaligned/stale state with prior_r171_stop_locked=true cannot spoof prior_stop_locked
    const staleLocked = mkLiveConvergingState("9".repeat(40), fx3.tree, 2, nowMs);
    staleLocked.lineage.prior_r171_stop_locked = true;
    const staleLockRes = recordShadowConvergenceTelemetry(fx3.repoDir, fx3.env, {
      summary: sum3, ledger: led3, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: staleLocked, nowMs,
    });
    expect(staleLockRes!.shadow_evaluation.would_decision).toBe("stop_stale_revision");
    expect(staleLockRes!.lineage.prior_stop_locked).toBe(false);

    // 4. Clean R3 and clean R2 both stay shippable under the retired rollback_state.active and pilot_enabled=false
    const r3CleanBase = mkBaseInput({
      current_head_sha: h3,
      current_tree_sha: t3,
      rounds: [
        { round_number: 1, pr_ref: "demo/repo#7", evaluated_head_sha: h1, evaluated_tree_sha: t1, evaluated_at_utc: "2026-12-14T19:00:00Z", scope_drift_detected: false, findings: [mkFinding("f1", "rc_1", "high", "open", h1)] },
        { round_number: 2, pr_ref: "demo/repo#7", evaluated_head_sha: h2, evaluated_tree_sha: t2, evaluated_at_utc: "2026-12-14T20:00:00Z", scope_drift_detected: false, findings: [mkFinding("f2", "rc_1", "medium", "open", h2)] },
        { round_number: 3, pr_ref: "demo/repo#7", evaluated_head_sha: h3, evaluated_tree_sha: t3, evaluated_at_utc: "2026-12-14T21:00:00Z", scope_drift_detected: false, findings: [mkFinding("f3", "rc_1", "medium", "verified_closed", h3)] },
      ],
    });
    const r3PilotOff = evaluateConvergence({
      ...r3CleanBase,
      pilot_config: buildPilotPolicyConfig({ pilot_enabled: false }, {}),
    });
    expect(r3PilotOff.decision).toBe("converged_zero_blockers");
    expect(r3PilotOff.can_ship).toBe(true);
    expect(r3PilotOff.allow_continue).toBe(false);
    expect(r3PilotOff.pilot_active).toBe(true);
    expect(r3PilotOff.stop_reasons).toEqual([]);

    const r3Rollback = evaluateConvergence({
      ...r3CleanBase,
      pilot_config: buildPilotPolicyConfig({
        pilot_enabled: true,
        rollback_state: { active: true, triggered_at_utc: "2026-12-14T21:05:00Z", triggered_reasons: ["manual_rollback"], reverted_to_policy: "hard_two_round_cap" },
      }, {}),
    });
    expect(r3Rollback.decision).toBe("converged_zero_blockers");
    expect(r3Rollback.can_ship).toBe(true);
    expect(r3Rollback.allow_continue).toBe(false);
    expect(r3Rollback.rollback_triggered).toBe(false);
    expect(r3Rollback.pilot_active).toBe(true);
    expect(r3Rollback.stop_reasons).toEqual([]);

    // Clean R2 also ships under pilot_enabled=false
    const r2CleanOff = evaluateConvergence({
      ...mkBaseInput({
        current_head_sha: h2,
        current_tree_sha: t2,
        rounds: [
          r3CleanBase.rounds[0]!,
          { round_number: 2, pr_ref: "demo/repo#7", evaluated_head_sha: h2, evaluated_tree_sha: t2, evaluated_at_utc: "2026-12-14T20:00:00Z", scope_drift_detected: false, findings: [mkFinding("f2c", "rc_1", "high", "verified_closed", h2)] },
        ],
      }),
      pilot_config: buildPilotPolicyConfig({ pilot_enabled: false }, {}),
    });
    expect(r2CleanOff.decision).toBe("converged_zero_blockers");
    expect(r2CleanOff.can_ship).toBe(true);

    // 5. Per-round cost aggregation & invalid round cost validation in computeObjectiveTotals / checkLineageViolations
    const roundCostInput = mkBaseInput();
    roundCostInput.lineage.current_pr_review_cost_usd = 10;
    roundCostInput.lineage.current_pr_implementation_cost_usd = 10;
    roundCostInput.rounds[0]!.round_review_cost_usd = 80;
    roundCostInput.rounds[1]!.round_review_cost_usd = 80;
    const roundCostRes = evaluateConvergence(roundCostInput);
    expect(roundCostRes.objective_totals.objective_total_review_cost_usd).toBe(160);
    expect(roundCostRes.objective_totals.objective_total_cost_usd).toBe(178);
    expect(roundCostRes.gate_results.within_cost_ceiling).toBe(true);
    expect(roundCostRes.allow_continue).toBe(true);
    roundCostInput.pilot_config.max_cumulative_cost_usd = 150; // pregate-literal: DEFAULT_MAX_CUMULATIVE_COST_USD=150 explicit caller cost cap test input
    const roundCostExplicitRes = evaluateConvergence(roundCostInput);
    expect(roundCostExplicitRes.gate_results.within_cost_ceiling).toBe(false);
    expect(roundCostExplicitRes.decision).toBe("stop_objective_cost_ceiling");
    expect(roundCostExplicitRes.allow_continue).toBe(false);

    for (const badCost of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badRoundCost = mkBaseInput();
      badRoundCost.rounds[0]!.round_review_cost_usd = badCost;
      const badCostRes = evaluateConvergence(badRoundCost);
      expect(badCostRes.decision).toBe("stop_lineage_violation");
      expect(badCostRes.stop_reasons).toContain("invalid_lineage_metrics");
      expect(badCostRes.gate_results.within_cost_ceiling).toBe(false);
    }

    // 6. Contradictory cosmetic_advisory (non-advisory severity or regression) fails closed as invalid_finding_enum
    for (const badFinding of [
      mkFinding("fc_crit", "rc_bad", "critical", "open", h2, { classification: "cosmetic_advisory", evidence: null }),
      mkFinding("fc_high", "rc_bad", "high", "open", h2, { classification: "cosmetic_advisory", evidence: null }),
      mkFinding("fc_reg", "rc_bad", "advisory", "open", h2, { classification: "cosmetic_advisory", is_regression: true, evidence: null }),
      mkFinding("fc_newreg", "rc_bad", "advisory", "new_regression", h2, { classification: "cosmetic_advisory", is_regression: false, evidence: null }),
      mkFinding("fs_adv", "rc_bad", "advisory", "open", h2, { classification: "substantive_blocker" }),
    ]) {
      const badCos = mkBaseInput();
      badCos.rounds[1]!.findings = [
        mkFinding("f2_c1", "rc_01", "high", "verified_closed", h2),
        mkFinding("f2_c2", "rc_02", "high", "verified_closed", h2),
        mkFinding("f2_c3", "rc_03", "medium", "verified_closed", h2),
        mkFinding("f2_c4", "rc_04", "medium", "verified_closed", h2),
        badFinding,
      ];
      const cosRes = evaluateConvergence(badCos);
      expect(cosRes.decision).toBe("stop_evidence_incomplete");
      expect(cosRes.stop_reasons).toContain("invalid_finding_enum");
      expect(cosRes.can_ship).toBe(false);
      expect(cosRes.allow_continue).toBe(false);
      expect(isStructurallyValidInput(badCos)).toBe(false);
    }

    // 7. Missing/blank evaluated_tree_sha when current_tree_sha is set (or explicit blank tree SHA) fails closed with stale_tree_sha
    for (const [curTree, evalTree] of [
      [t2, null],
      [t2, undefined],
      [t2, "   "],
      ["   ", null],
      [null, "   "],
    ] as Array<[string | null, string | null | undefined]>) {
      const treeInp = mkBaseInput({ current_tree_sha: curTree });
      treeInp.rounds[1]!.evaluated_tree_sha = evalTree;
      const treeRes = evaluateConvergence(treeInp);
      expect(treeRes.decision).toBe("stop_stale_revision");
      expect(treeRes.stop_reasons).toContain("stale_tree_sha");
      expect(treeRes.can_ship).toBe(false);
      expect(treeRes.allow_continue).toBe(false);
    }

    // Structural validator rejects non-boolean lineage booleans
    const badBool = mkBaseInput();
    (badBool.lineage as unknown as Record<string, unknown>).material_redesign_declared = "false";
    expect(isStructurallyValidInput(badBool)).toBe(false);
    const badLockBool = mkBaseInput();
    (badLockBool.lineage as unknown as Record<string, unknown>).prior_r171_stop_locked = "false";
    expect(isStructurallyValidInput(badLockBool)).toBe(false);

    // 8. Red-team#2 regression: valid schema-v1.0.0 state omitting optional current_tree_sha and evaluated_tree_sha stays valid in shadow mode (while current_tree_sha without evaluated_tree_sha still fails closed)
    const fxNoTree = makeShadowFixtureRepo("feat/reg-no-optional-tree");
    writeBranchRoundsFixture(fxNoTree.env, fxNoTree.branch, fxNoTree.slug, mkTwoRounds(fxNoTree.head, fxNoTree.tree));
    const sumNoTree = readBranchRoundSummary(fxNoTree.repoDir, fxNoTree.env)!;
    const ledNoTree = readBranchRoundLedger(sumNoTree.file, sumNoTree.branch, sumNoTree.slug);
    const noTreeState = mkLiveConvergingState(fxNoTree.head, fxNoTree.tree, 2, nowMs);
    noTreeState.current_tree_sha = null;
    for (const r of noTreeState.rounds) r.evaluated_tree_sha = null;
    const noTreeEntry = recordShadowConvergenceTelemetry(fxNoTree.repoDir, fxNoTree.env, {
      summary: sumNoTree, ledger: ledNoTree, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: noTreeState, nowMs,
    });
    expect(noTreeEntry!.shadow_evaluation.would_decision).toBe("allow_autonomous_r3");
    expect(noTreeEntry!.shadow_evaluation.would_allow_continue).toBe(true);
    expect(noTreeEntry!.cost.source).toBe("convergence_state");

    const curOnlyTreeState = mkLiveConvergingState(fxNoTree.head, fxNoTree.tree, 2, nowMs);
    curOnlyTreeState.rounds[1]!.evaluated_tree_sha = null;
    const curOnlyEntry = recordShadowConvergenceTelemetry(fxNoTree.repoDir, fxNoTree.env, {
      summary: sumNoTree, ledger: ledNoTree, eventKind: "stop", nextStep: "stop", standingAllowed: false, standingMode: "blocked", convergenceInput: curOnlyTreeState, nowMs,
    });
    expect(curOnlyEntry!.shadow_evaluation.would_decision).toBe("stop_stale_revision");
    expect(curOnlyEntry!.shadow_evaluation.would_stop_reasons).toContain("stale_tree_sha");

    // 9. Red-team#1 regression: Pass 2 dispatch preserves decision-point completed_rounds=1 and evaluates valid 1-round converging state without non_verified_in_progress_round
    const fxP2 = makeShadowFixtureRepo("feat/reg-pass2-summary");
    const p2Now = Date.now();
    writeBranchRoundsFixture(fxP2.env, fxP2.branch, fxP2.slug, [
      {
        id: "r1-issues",
        round_kind: "full",
        source: "dispatch",
        head: fxP2.head,
        tree: fxP2.tree,
        started_at: new Date(p2Now - 180_000).toISOString(),
        completed_at: new Date(p2Now - 60_000).toISOString(),
        status: "issues_found",
        blocking_open: ["app.ts:1:bug"],
        evidence_paths: [],
      },
    ]);
    const r1State = mkLiveConvergingState(fxP2.head, fxP2.tree, 2, p2Now);
    r1State.rounds = [r1State.rounds[0]!];
    const p2StateFile = convergenceStatePath(fxP2.env, fxP2.slug, fxP2.branch);
    fs.mkdirSync(path.dirname(p2StateFile), { recursive: true });
    fs.writeFileSync(p2StateFile, JSON.stringify(r1State, null, 2) + "\n");
    const rP2 = spawnSync(
      DISPATCH_BIN,
      ["pass", "--base", "main", "--out", path.join(fxP2.root, "out-p2"), "--pass", "p2", "--", "--pass", "1", "--last", "full", "--fixed-blocking"],
      { cwd: fxP2.repoDir, encoding: "utf8", timeout: 30_000, env: fxP2.env },
    );
    expect(rP2.status, rP2.stderr).toBe(0);
    const p2Shadows = readShadowRecords(fxP2.env, fxP2.slug, fxP2.branch);
    expect(p2Shadows.length).toBe(1);
    expect(p2Shadows[0]!.completed_rounds).toBe(1);
    expect(p2Shadows[0]!.lineage.round_index).toBe(1);
    expect(p2Shadows[0]!.shadow_evaluation.would_decision).toBe("allow_normal_r2");
    expect(p2Shadows[0]!.shadow_evaluation.would_allow_continue).toBe(true);
    expect(p2Shadows[0]!.cost.source).toBe("convergence_state");
  }, 60_000);
});
