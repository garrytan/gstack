import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildPilotPolicyConfig,
  CONVERGENCE_TOGGLE_ENV,
  evaluateConvergence,
  evaluateRollback,
  isConvergencePilotEnabled,
  type DecisionPointInput,
  type Finding,
  type RoundSnapshot,
  type RollbackDecision,
  type RollbackEvaluationInput,
} from "../lib/review-convergence.ts";

const FIXTURE_PATH = resolve(import.meta.dir, "fixtures/review-convergence-vectors-v1.json");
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
    pilot_config: buildPilotPolicyConfig({ pilot_enabled: true }),
    ...overrides,
  };
}

describe("review-convergence CI-hermetic parity suite (30/30 vectors, SHA-256 pinned)", () => {
  const rawText = readFileSync(FIXTURE_PATH, "utf8");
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

  test("matches 25/25 decision vectors bit-for-bit across all 7 parity fields", () => {
    for (const vec of suite.decision_vectors) {
      const actual = evaluateConvergence(vec.input) as unknown as Record<string, unknown>;
      for (const field of suite.parity_fields) {
        expect(actual[field], `${vec.vector_id}.${field}`).toEqual(vec.expected[field]);
      }
      if (actual.allow_continue === true) {
        expect(actual.can_ship, `${vec.vector_id}.can_ship_when_continuing`).toBe(false);
      }
    }
  });

  test("matches 5/5 rollback vectors bit-for-bit", () => {
    for (const vec of suite.rollback_vectors) {
      const actual = evaluateRollback(vec.input);
      expect(actual, vec.vector_id).toEqual(vec.expected);
    }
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

  test("Scenario 2: diverging, flat, and recurring resolved defects classify as churning and stop", () => {
    const h1 = "1111111111111111111111111111111111111111";
    const h2 = "2222222222222222222222222222222222222222";
    const h3 = "3333333333333333333333333333333333333333";

    // Flat 2 -> 2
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
    expect(flat.decision).toBe("stop_captain_rescope");
    expect(flat.trajectory).toBe("churning");
    expect(flat.allow_continue).toBe(false);
    expect(flat.stop_reasons).toContain("closures_not_greater_than_new");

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
    expect(recur.stop_reasons).toContain("resolved_defect_recurred");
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
    expect(res.decision).toBe("stop_severe_regression");
    expect(res.trajectory).toBe("architecturally_blocked");
    expect(res.allow_continue).toBe(false);
    expect(res.can_ship).toBe(false);
    expect(res.stop_reasons).toEqual(["serious_regression_detected"]);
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
    expect(res.decision).toBe("stop_captain_rescope");
    expect(res.trajectory).toBe("churning");
    expect(res.dedup_summary.verified_closures_count).toBe(1);
    expect(res.dedup_summary.new_substantive_count).toBe(2);
    expect(res.dedup_summary.deduped_open_substantive_count).toBe(3);
    expect(res.stop_reasons).toEqual(["closures_not_greater_than_new", "severity_not_falling"]);
  });

  test("Scenario 6: missing evidence/reproducer or silently omitted prior blocker fails closed", () => {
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
    expect(resOmitted.decision).toBe("stop_evidence_incomplete");
    expect(resOmitted.stop_reasons).toContain("unaccounted_prior_blocker");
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

  test("Scenario 9: R4 requires explicit Captain rationale + authority + fresh head; hard stop after R4 (zero R5)", () => {
    const h3 = "3333333333333333333333333333333333333333";
    const h4 = "4444444444444444444444444444444444444444";
    const base = mkBaseInput();
    // Converging R2 -> R3: 2 open at R2 -> 1 open at R3
    base.rounds[1].findings = [
      mkFinding("f2_c1", "rc_01", "high", "verified_closed", base.rounds[1].evaluated_head_sha),
      mkFinding("f2_c2", "rc_02", "high", "verified_closed", base.rounds[1].evaluated_head_sha),
      mkFinding("f2_o3", "rc_03", "medium", "open", base.rounds[1].evaluated_head_sha),
      mkFinding("f2_o4", "rc_04", "medium", "open", base.rounds[1].evaluated_head_sha),
    ];
    const r3Round: RoundSnapshot = {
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

    // Missing rationale -> stop
    const noAuth = evaluateConvergence({
      ...base,
      current_head_sha: h3,
      current_tree_sha: null,
      rounds: [...base.rounds, r3Round],
      captain_authorization: null,
    });
    expect(noAuth.decision).toBe("stop_captain_rescope");
    expect(noAuth.stop_reasons).toEqual(["missing_r4_captain_authorization"]);

    // Outside existing authority -> stop
    const outOfAuth = evaluateConvergence({
      ...base,
      current_head_sha: h3,
      current_tree_sha: null,
      rounds: [...base.rounds, r3Round],
      captain_authorization: {
        captain_id: "maintainer-alpha",
        authorized_for_round: 4,
        rationale: "Would exceed scope",
        authorized_at_utc: "2026-12-14T21:30:00Z",
        within_existing_authority: false,
        target_head_sha: h3,
      },
    });
    expect(outOfAuth.decision).toBe("stop_captain_rescope");
    expect(outOfAuth.stop_reasons).toEqual(["r4_outside_existing_authority"]);

    // Valid Captain R4 -> allow_captain_r4 (can_ship=false)
    const validR4 = evaluateConvergence({
      ...base,
      current_head_sha: h3,
      current_tree_sha: null,
      rounds: [...base.rounds, r3Round],
      captain_authorization: {
        captain_id: "maintainer-alpha",
        authorized_for_round: 4,
        rationale: "4->2->1 converging with 1 isolated low blocker",
        authorized_at_utc: "2026-12-14T21:30:00Z",
        within_existing_authority: true,
        target_head_sha: h3,
      },
    });
    expect(validR4.decision).toBe("allow_captain_r4");
    expect(validR4.allow_continue).toBe(true);
    expect(validR4.can_ship).toBe(false);
    expect(validR4.next_allowed_round).toBe(4);
    expect(validR4.requires_captain_rationale).toBe(true);

    // After R4 still open -> unconditional hard_stop_after_r4 even with R5 auth
    const afterR4 = evaluateConvergence({
      ...base,
      current_head_sha: h4,
      current_tree_sha: null,
      rounds: [
        ...base.rounds,
        r3Round,
        {
          round_number: 4,
          pr_ref: "synthetic/demo#101",
          evaluated_head_sha: h4,
          evaluated_tree_sha: null,
          evaluated_at_utc: "2026-12-14T22:00:00Z",
          scope_drift_detected: false,
          findings: [mkFinding("f4_o4", "rc_04", "low", "open", h4)],
        },
      ],
      captain_authorization: {
        captain_id: "maintainer-alpha",
        authorized_for_round: 5,
        rationale: "Attempted R5 loop",
        authorized_at_utc: "2026-12-14T22:10:00Z",
        within_existing_authority: true,
        target_head_sha: h4,
      },
    });
    expect(afterR4.decision).toBe("hard_stop_after_r4");
    expect(afterR4.trajectory).toBe("architecturally_blocked");
    expect(afterR4.allow_continue).toBe(false);
    expect(afterR4.stop_reasons).toEqual(["hard_stop_after_r4_no_r5_loop", "r5_loop_prohibited"]);
  });

  test("Scenario 10: default-OFF GSTACK_REVIEW_CONVERGENCE_PILOT toggle & instant rollback", () => {
    expect(isConvergencePilotEnabled({})).toBe(false);
    expect(isConvergencePilotEnabled({ [CONVERGENCE_TOGGLE_ENV]: "0" })).toBe(false);
    expect(isConvergencePilotEnabled({ [CONVERGENCE_TOGGLE_ENV]: "true" })).toBe(false);
    expect(isConvergencePilotEnabled({ [CONVERGENCE_TOGGLE_ENV]: "1" })).toBe(true);

    const base = mkBaseInput();
    const snapshotBefore = JSON.stringify(base);

    // Toggle OFF -> immediate hard 2-round cap with zero input mutation
    const offDecision = evaluateConvergence({
      ...base,
      pilot_config: buildPilotPolicyConfig({}, { [CONVERGENCE_TOGGLE_ENV]: "0" }),
    });
    expect(offDecision.decision).toBe("stop_hard_two_round_cap");
    expect(offDecision.allow_continue).toBe(false);
    expect(offDecision.pilot_active).toBe(false);
    expect(offDecision.stop_reasons).toEqual(["pilot_disabled_hard_two_round_cap"]);
    expect(JSON.stringify(base)).toBe(snapshotBefore);

    // Toggle ON -> converging R2 allowed; then flip rollback active -> immediate stop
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
    expect(rolledBack.decision).toBe("stop_rollback_active");
    expect(rolledBack.rollback_triggered).toBe(true);
    expect(rolledBack.allow_continue).toBe(false);
    expect(rolledBack.pilot_active).toBe(false);
  });

  test("Bounded guardrails: cumulative cost ceiling, elapsed-time ceiling, unresolved critical, and anti-hindsight timestamps", () => {
    // Cumulative cost ceiling
    const overCost = mkBaseInput();
    overCost.lineage.current_pr_review_cost_usd = 80;
    overCost.lineage.current_pr_implementation_cost_usd = 75; // $155 >= $150
    const resCost = evaluateConvergence(overCost);
    expect(resCost.decision).toBe("stop_objective_cost_ceiling");
    expect(resCost.trajectory).toBe("architecturally_blocked");
    expect(resCost.stop_reasons).toEqual(["objective_cost_ceiling_reached"]);

    // Cumulative elapsed-time ceiling
    const overTime = mkBaseInput();
    overTime.lineage.current_pr_elapsed_wall_seconds = 24.5 * 3600;
    const resTime = evaluateConvergence(overTime);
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

  test("Hardening: strict enum validation, undefined reproducer_type, lineage/predecessor timestamps, max_rounds clamp, and NaN rollback fail closed", () => {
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

    // 4. Direct caller inflating max_rounds=10 is clamped to 4 (zero R5 bypass)
    const h3 = "3333333333333333333333333333333333333333";
    const h4 = "4444444444444444444444444444444444444444";
    const inflatedCap = mkBaseInput({
      current_head_sha: h4,
      current_tree_sha: null,
      pilot_config: buildPilotPolicyConfig({ pilot_enabled: true, max_rounds: 10 }),
    });
    inflatedCap.rounds.push(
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
    expect(evaluateConvergence(inflatedCap).decision).toBe("hard_stop_after_r4");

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
    expect(nanRollback.triggered_reasons).toContain("invalid_rollback_metric");
  });
});
